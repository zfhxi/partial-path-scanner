import os

from flask import Blueprint, abort, current_app, jsonify, render_template, request, send_from_directory
from flask_login import current_user

from app.extensions import fc_handler, storage_client, redis_db, limiter, login_manager
from app.tasks import async_filechange_to_other_device
from app.utils import getLogger, manual_scan_dest_pathlist, manual_scan_deleted_pathlist

logger = getLogger(__name__)
index_bp = Blueprint('index_bp', __name__, url_prefix='/')


@index_bp.route('/favicon.ico', methods=['GET'])
def favicon():
    return send_from_directory(
        current_app.static_folder,
        'ppscanner.png',
        mimetype='image/png',
    )


@index_bp.route('/', methods=['GET'])
def index():
    page = request.args.get('page', 'monitor')
    if page == 'login':
        from app.views.auth import login

        return login()
    if page not in {'monitor', 'files', 'logs', 'settings'}:
        abort(404)
    if not current_user.is_authenticated:
        return login_manager.unauthorized()

    if page == 'settings':
        from app.views.settings import render_settings_page

        return render_settings_page(request.args.get('section', 'general'))
    if page == 'files':
        from app.views.files import render_files

        return render_files(request.args.get('path', '/'))
    if page == 'logs':
        from app.views.logs import render_logs_page

        return render_logs_page()

    scheduler_default_interval = current_app.config['SCHEDULER_DEFAULT_INTERVAL']
    return render_template(
        'monitor/index.html',
        scheduler_default_interval=scheduler_default_interval,
        sidebar_active='monitor',
    )


def _register_change(
    action_cn,
    source_file,
    destination_file,
    delete_scan,
    create_scan,
    is_directory,
):
    if action_cn in {"移动", "重命名"}:
        fc_handler.add_change(
            source_file,
            _func=delete_scan,
            src_file_flag=True,
            is_directory=is_directory,
        )
        fc_handler.add_change(
            destination_file,
            _func=create_scan,
            is_directory=is_directory,
        )
    elif action_cn == "创建":
        created_path = source_file if source_file not in {'', '未知路径'} else destination_file
        fc_handler.add_change(
            created_path,
            _func=create_scan,
            is_directory=is_directory,
        )
    elif action_cn == "删除":
        fc_handler.add_change(
            source_file,
            _func=delete_scan,
            src_file_flag=True,
            is_directory=is_directory,
        )


@index_bp.route('/file_notify', methods=['POST'])
@limiter.limit("1/second")
def file_notify():
    """接收 CloudDrive/OpenList 文件系统监听器的 webhook 请求。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or not isinstance(data.get('data'), list):
        return jsonify({"状态": "错误", "消息": "无效的 JSON 数据"}), 400

    servers_cfg = current_app.config['MEDIA_SERVERS']

    def delete_scan(paths):
        manual_scan_deleted_pathlist(
            paths,
            servers_cfg=servers_cfg,
            storage_client=storage_client,
            db=redis_db,
        )

    def create_scan(paths):
        manual_scan_dest_pathlist(
            paths,
            servers_cfg=servers_cfg,
            storage_client=storage_client,
            db=redis_db,
        )

    notifications = []
    for item in data['data']:
        if not isinstance(item, dict):
            continue
        source_file = str(item.get('source_file') or '未知路径')
        destination_file = str(item.get('destination_file') or '无')
        source_ext = os.path.splitext(source_file)[1].lower()
        action_cn = fc_handler.translate_action(item.get('action', '未知'), source_file, destination_file)
        is_directory = str(item.get('is_dir', '')).lower() == 'true'
        is_dir_cn = "目录" if is_directory else "文件"

        allowed_path = any(
            keyword in source_file or keyword in destination_file
            for keyword in fc_handler.allowed_keywords
        )
        if not allowed_path:
            continue
        if not is_directory and source_ext not in fc_handler.allowed_extensions:
            continue

        notifications.append(
            {"动作": action_cn, "类型": is_dir_cn, "源路径": source_file, "目标路径": destination_file}
        )
        _register_change(
            action_cn,
            source_file,
            destination_file,
            delete_scan,
            create_scan,
            is_directory,
        )

    if notifications:
        logger.warning(f"收到文件变更通知： {notifications}")

    if fc_handler.sync_other_device_enabled:
        async_filechange_to_other_device.apply_async(args=[request.url, data])

    return jsonify({"状态": "成功", "消息": "已接收文件系统通知"}), 200
