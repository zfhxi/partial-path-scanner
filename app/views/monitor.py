import posixpath
from datetime import datetime

from flask import Blueprint, current_app, jsonify, request
from flask_login import login_required

from app.database import MonitoredFolder
from app.extensions import redis_db, scheduler, sqlite_db, storage_client
from app.tasks import manual_scan_bg, mtime_clearing, mtime_updating
from app.utils import (
    ValidationError,
    create_folder_scheduler,
    getLogger,
    sort_list_by_pinyin,
    validate_folder_only_payload,
    validate_folder_payload,
    validate_folder_status_payload,
    validate_mtime_payload,
    validate_scan_payload,
)
from app.utils.extra_extensions import (
    STORAGE_UPSTREAM_ERRORS,
    is_storage_timeout_error,
    metadata_is_directory,
)
from ._helpers import api_error, api_success

monitor_bp = Blueprint('monitor', __name__, url_prefix='/monitor')
logger = getLogger(__name__)


def _record(folder):
    return sqlite_db.session.get(MonitoredFolder, folder)


def _record_alias(record):
    value = getattr(record, 'alias', '') or ''
    return value.strip() if isinstance(value, str) else ''


def _normalize_cloud_path(raw_path):
    value = '' if raw_path is None else str(raw_path).strip()
    if '\x00' in value:
        raise ValidationError('path 包含非法字符')
    segments = []
    for segment in value.split('/'):
        if segment in ('', '.'):
            continue
        if segment == '..':
            raise ValidationError('path 不能包含 .. 路径穿越')
        segments.append(segment)
    return '/' + '/'.join(segments) if segments else '/'


def _dir_breadcrumbs(path):
    breadcrumbs = [{'name': '根目录', 'path': '/'}]
    current = ''
    for segment in path.split('/'):
        if not segment:
            continue
        current = f'{current}/{segment}' if current else f'/{segment}'
        breadcrumbs.append({'name': segment, 'path': current})
    return breadcrumbs


def _is_missing_path_error(exc):
    return isinstance(exc, (FileNotFoundError, NotADirectoryError))


def _dir_storage_error(exc, path):
    if _is_missing_path_error(exc):
        return api_error('目录不存在或不是目录', 404)
    if is_storage_timeout_error(exc):
        logger.warning(
            "监控目录浏览上游请求超时：path=%s error=%s",
            path,
            type(exc).__name__,
        )
        return api_error('上游存储服务响应超时，请稍后重试', 504)
    logger.error(
        "监控目录浏览上游请求失败：path=%s error=%s",
        path,
        type(exc).__name__,
    )
    return api_error('上游存储服务请求失败，请稍后重试', 502)


def _schedule_mtime_task(strategy, folder, blacklist):
    servers_cfg = current_app.config['MEDIA_SERVERS']
    if strategy == 'partial':
        task = mtime_updating.apply_async(args=[folder, blacklist, servers_cfg, True, False])
        return task, f"后台增量更新目录[{folder}]缺失的 mtime..."
    if strategy == 'full':
        task = mtime_updating.apply_async(args=[folder, blacklist, servers_cfg, True, True])
        return task, f"后台全量更新目录[{folder}]的 mtime..."
    if strategy == 'reset':
        task = mtime_clearing.apply_async(args=[folder])
        return task, f"后台清空目录[{folder}]的 mtime 缓存..."
    return None, ""


def _create_scheduler(record):
    create_folder_scheduler(
        monitored_folder=record,
        servers_cfg=current_app.config['MEDIA_SERVERS'],
        scheduler=scheduler,
        storage_client=storage_client,
        db=redis_db,
    )


@monitor_bp.route('/add/', methods=['POST'])
@login_required
def monitored_folder_add():
    try:
        data = validate_folder_payload(request.get_json(silent=True))
    except ValidationError as exc:
        return api_error(str(exc))

    folder = data['folder']
    if _record(folder):
        return api_error(f"监控目录[{folder}]已存在！", 409)

    record = MonitoredFolder(
        folder=folder,
        alias=data['alias'],
        enabled=data['enabled'],
        blacklist=data['blacklist'],
        interval=data['interval'],
        offset=data['offset'],
    )
    try:
        sqlite_db.session.add(record)
        sqlite_db.session.commit()
        _create_scheduler(record)
        _, task_message = _schedule_mtime_task(data['mtime_update_strategy'], folder, data['blacklist'])
    except Exception as exc:
        sqlite_db.session.rollback()
        logger.exception("添加监控目录失败")
        return api_error(f"添加监控目录[{folder}]失败：{exc}", 500)

    message = f"监控目录[{folder}]已添加！{task_message}"
    logger.info(message)
    return api_success(message)


@monitor_bp.route('/edit/', methods=['PUT'])
@login_required
def monitored_folder_edit():
    try:
        data = validate_folder_payload(request.get_json(silent=True), include_new_folder=True)
    except ValidationError as exc:
        return api_error(str(exc))

    folder = data['folder']
    new_folder = data['new_folder']
    record = _record(folder)
    if record is None:
        return api_error(f"监控目录[{folder}]不存在！", 404)
    if new_folder != folder and _record(new_folder):
        return api_error(f"监控目录[{new_folder}]已存在！", 409)

    try:
        if new_folder == folder:
            record.alias = data['alias']
            record.enabled = data['enabled']
            record.blacklist = data['blacklist']
            record.interval = data['interval']
            record.offset = data['offset']
            target_record = record
        else:
            sqlite_db.session.delete(record)
            target_record = MonitoredFolder(
                folder=new_folder,
                alias=data['alias'],
                enabled=data['enabled'],
                blacklist=data['blacklist'],
                interval=data['interval'],
                offset=data['offset'],
            )
            sqlite_db.session.add(target_record)
        sqlite_db.session.commit()

        if scheduler.get_job(folder):
            scheduler.remove_job(folder)
        _create_scheduler(target_record)
    except Exception as exc:
        sqlite_db.session.rollback()
        logger.exception("修改监控目录失败")
        return api_error(f"修改监控目录[{folder}]失败：{exc}", 500)

    message = (
        f"监控目录[{folder}]已修改！"
        if new_folder == folder
        else f"监控目录[{folder}] -> [{new_folder}]已修改！"
    )
    logger.info(message)
    return api_success(message)


@monitor_bp.route('/edit_status/', methods=['PUT'])
@login_required
def monitored_folder_edit_status():
    try:
        data = validate_folder_status_payload(request.get_json(silent=True))
    except ValidationError as exc:
        return api_error(str(exc))

    folder = data['folder']
    record = _record(folder)
    if record is None:
        return api_error(f"监控目录[{folder}]不存在！", 404)

    try:
        record.enabled = data['enabled']
        sqlite_db.session.commit()
        if data['enabled']:
            if scheduler.get_job(folder) is None:
                _create_scheduler(record)
        elif scheduler.get_job(folder):
            scheduler.remove_job(folder)
    except Exception as exc:
        sqlite_db.session.rollback()
        logger.exception("修改监控目录状态失败")
        return api_error(f"修改监控目录[{folder}]状态失败：{exc}", 500)

    message = f"监控目录[{folder}]已{'启用' if data['enabled'] else '禁用'}！"
    logger.info(message)
    return api_success(message)


@monitor_bp.route('/delete/', methods=['DELETE'])
@login_required
def monitored_folder_delete():
    try:
        data = validate_folder_only_payload(request.get_json(silent=True))
    except ValidationError as exc:
        return api_error(str(exc))

    folder = data['folder']
    record = _record(folder)
    if record is None:
        return api_error(f"监控目录[{folder}]不存在！", 404)

    try:
        sqlite_db.session.delete(record)
        sqlite_db.session.commit()
        if scheduler.get_job(folder):
            scheduler.remove_job(folder)
    except Exception as exc:
        sqlite_db.session.rollback()
        logger.exception("删除监控目录失败")
        return api_error(f"删除监控目录[{folder}]失败：{exc}", 500)

    message = f"监控目录[{folder}]已删除！"
    logger.warning(message)
    return api_success(message)


@monitor_bp.route('/list/', methods=['GET'])
@login_required
def monitored_folder_list():
    records = MonitoredFolder.query.all()
    names = [record.folder for record in records]
    sorted_names = sort_list_by_pinyin(names)
    width = max(1, len(str(len(sorted_names))))
    sort_index = {name: str(index + 1).zfill(width) for index, name in enumerate(sorted_names)}

    folders = []
    for record in records:
        job = scheduler.get_job(record.folder)
        next_run_time = '-'
        if job and job.next_run_time:
            next_run_time = job.next_run_time.strftime('%m-%d %H:%M:%S')
        folders.append(
            {
                'name': record.folder,
                'alias': _record_alias(record),
                'enabled': bool(record.enabled),
                'blacklist': ','.join(record.blacklist or []),
                'interval': record.interval,
                'offset': record.offset,
                'next_run_time': next_run_time,
                'sort_index': sort_index[record.folder],
            }
        )
    folders.sort(key=lambda item: item['sort_index'])
    return jsonify(folders)


@monitor_bp.route('/dirs/', methods=['GET'])
@login_required
def monitored_folder_dirs():
    try:
        path = _normalize_cloud_path(request.args.get('path', '/'))
    except ValidationError as exc:
        return api_error(str(exc), 400)

    try:
        metadata = storage_client.attr(path)
    except STORAGE_UPSTREAM_ERRORS as exc:
        return _dir_storage_error(exc, path)
    if not metadata:
        return api_error('目录不存在或不是目录', 404)

    try:
        is_directory = metadata_is_directory(storage_client, metadata, path)
    except STORAGE_UPSTREAM_ERRORS as exc:
        return _dir_storage_error(exc, path)
    if not is_directory:
        return api_error('目录不存在或不是目录', 404)

    try:
        metadata_list = storage_client.listdir_attr(path) or []
    except STORAGE_UPSTREAM_ERRORS as exc:
        return _dir_storage_error(exc, path)

    dirs = []
    for entry in metadata_list:
        if entry is None or not hasattr(entry, 'get'):
            continue
        name = entry.get('name')
        if not isinstance(name, str) or not name:
            continue
        child_path = entry.get('path') or posixpath.join(path, name)
        try:
            child_path = _normalize_cloud_path(child_path)
        except ValidationError:
            continue
        try:
            child_is_dir = metadata_is_directory(storage_client, entry, child_path)
        except (FileNotFoundError, NotADirectoryError):
            continue
        except STORAGE_UPSTREAM_ERRORS as exc:
            return _dir_storage_error(exc, child_path)
        if child_is_dir:
            dirs.append({'name': name, 'path': child_path})

    sorted_names = sort_list_by_pinyin([item['name'] for item in dirs])
    order = {name: index for index, name in enumerate(sorted_names)}
    dirs.sort(key=lambda item: order[item['name']])

    data = {
        'path': path,
        'parent': None if path == '/' else (posixpath.dirname(path) or '/'),
        'breadcrumbs': _dir_breadcrumbs(path),
        'dirs': dirs,
    }
    return api_success('目录读取成功', data=data)


@monitor_bp.route('/scan/', methods=['POST'])
@login_required
def monitored_folder_scan():
    try:
        data = validate_scan_payload(request.get_json(silent=True))
    except ValidationError as exc:
        return api_error(str(exc))

    folder = data['folder']
    job = scheduler.get_job(folder)
    try:
        if job and not data['force']:
            job.modify(next_run_time=datetime.now())
            message = f"已触发目录[{folder}]的定时遍历任务！"
        else:
            task = manual_scan_bg.apply_async(args=[folder, current_app.config['MEDIA_SERVERS']])
            message = f"已提交目录[{folder}]的后台扫描任务，任务 ID：{task.id}"
    except Exception as exc:
        logger.exception("提交扫描任务失败")
        return api_error(f"提交目录[{folder}]扫描任务失败：{exc}", 500)

    logger.info(message)
    return api_success(message)


@monitor_bp.route('/mtime/', methods=['PUT'])
@login_required
def monitored_folder_mtime_update():
    try:
        data = validate_mtime_payload(request.get_json(silent=True))
    except ValidationError as exc:
        return api_error(str(exc))

    folder = data['folder']
    record = _record(folder)
    blacklist = record.blacklist if record else []
    try:
        task, message = _schedule_mtime_task(data['mtime_update_strategy'], folder, blacklist)
        if task is None:
            return api_error("请选择有效的 mtime 更新策略")
        message = f"{message} 任务 ID：{task.id}"
    except Exception as exc:
        logger.exception("提交 mtime 更新任务失败")
        return api_error(f"更新目录[{folder}]的 mtime 失败：{exc}", 500)

    logger.info(message)
    return api_success(message)
