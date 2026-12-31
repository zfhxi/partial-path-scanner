from functools import wraps
from urllib.parse import urlsplit

from flask import Blueprint, Response, abort, current_app, jsonify, redirect, render_template, request
from flask_login import current_user, login_required
from sqlalchemy.exc import SQLAlchemyError

from app.database import User
from app.extensions import sqlite_db
from app.utils.config_service import (
    SETTINGS_SECTIONS,
    ConfigNotFoundError,
    ConfigReadError,
    ConfigServiceError,
    ConfigValidationError,
    ConfigWriteError,
    InvalidBackupNameError,
    MAX_AUTO_BACKUPS,
    RESTART_DELAY_SECONDS,
    RestartUnsupportedError,
    flush_logs_for_restart,
    get_config_service,
    resolve_restart_plan,
    schedule_restart,
)


settings_bp = Blueprint('settings_bp', __name__, url_prefix='/settings')
SETTINGS_PAGE_SECTIONS = [
    {'key': key, 'label': label}
    for key, label in SETTINGS_SECTIONS
]


def _error(message, status=400, *, errors=None):
    payload = {'status': 'error', 'message': message}
    if errors is not None:
        payload['data'] = {'errors': errors}
    return jsonify(payload), status


def _success(message, data, status=200):
    return jsonify(status='success', message=message, data=data), status


def _request_scheme():
    forwarded = request.headers.get('X-Forwarded-Proto', '')
    forwarded_scheme = forwarded.split(',', 1)[0].strip().lower()
    if forwarded_scheme in {'http', 'https'}:
        return forwarded_scheme
    return request.scheme.lower()


def _same_origin():
    origin = request.headers.get('Origin')
    referer = request.headers.get('Referer')
    source = origin if origin is not None else referer
    if source is None:
        return True
    if not source or source.strip().lower() == 'null':
        return False
    try:
        actual = urlsplit(request.host_url)
        candidate = urlsplit(source.strip())
        actual_scheme = _request_scheme()
        actual_port = actual.port or (443 if actual_scheme == 'https' else 80)
        candidate_port = candidate.port or (
            443 if candidate.scheme.lower() == 'https' else 80
        )
    except ValueError:
        return False
    if candidate.username is not None or candidate.password is not None:
        return False
    if origin is not None and (
        candidate.path not in {'', '/'}
        or candidate.query
        or candidate.fragment
    ):
        return False
    return (
        candidate.scheme.lower() == actual_scheme
        and (candidate.hostname or '').lower() == (actual.hostname or '').lower()
        and candidate_port == actual_port
    )


def same_origin_required(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        if not _same_origin():
            return _error('拒绝跨源写请求', 403, errors={})
        return view(*args, **kwargs)

    return wrapped


def _json_body():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        raise ConfigValidationError({'body': '请求体必须是 JSON 对象'})
    return payload


def _service():
    return get_config_service(current_app)


def _handle_service_error(exc):
    if isinstance(exc, ConfigValidationError):
        return _error('配置校验失败', 400, errors=exc.errors)
    if isinstance(exc, InvalidBackupNameError):
        return _error('备份文件名无效', 400, errors={'name': str(exc)})
    if isinstance(exc, ConfigNotFoundError):
        return _error('备份不存在', 404, errors={})
    if isinstance(exc, ConfigWriteError):
        return _error(str(exc), 500, errors={})
    if isinstance(exc, ConfigReadError):
        return _error(str(exc), 500, errors={})
    if isinstance(exc, ConfigServiceError):
        return _error(str(exc), 500, errors={})
    raise exc


def _service_call(callback):
    try:
        return callback()
    except ConfigServiceError as exc:
        return _handle_service_error(exc)


def _verify_admin_password(password):
    verifier = current_app.extensions.get('admin_password_verifier')
    if callable(verifier):
        return bool(verifier(password))

    user = None
    user_id = current_user.get_id()
    try:
        user = sqlite_db.session.get(User, int(user_id))
    except (TypeError, ValueError, RuntimeError, SQLAlchemyError):
        user = None
    return bool(user and user.check_password(password))


def _yaml_response(content, filename):
    response = Response(content, mimetype='application/x-yaml')
    response.headers['Cache-Control'] = 'no-store'
    response.headers['Content-Disposition'] = f'attachment; filename="{filename}"'
    return response


@settings_bp.route('/', methods=['GET'])
def settings_redirect():
    return redirect('/?page=settings&section=general', code=302)


@login_required
def render_settings_page(section='general'):
    valid_sections = {key for key, _label in SETTINGS_SECTIONS}
    if section not in valid_sections:
        abort(404)
    return render_template(
        'settings/settings.html',
        active_section=section,
        settings_section=section,
        settings_sections=SETTINGS_PAGE_SECTIONS,
    )


@settings_bp.route('/config/', methods=['GET'])
@login_required
def get_config():
    return _service_call(
        lambda: _success('配置读取成功', _service().get_snapshot())
    )


@settings_bp.route('/config/', methods=['PUT'])
@login_required
@same_origin_required
def update_config():
    def perform():
        payload = _json_body()
        result = _service().apply_section(
            payload.get('section'),
            payload.get('values'),
            payload.get('clear_secrets', []),
        )
        return _success('配置保存成功', result)

    return _service_call(perform)


@settings_bp.route('/reset-defaults/', methods=['POST'])
@login_required
@same_origin_required
def reset_defaults():
    def perform():
        payload = _json_body()
        preview = payload.get('preview', True)
        if not isinstance(preview, bool):
            raise ConfigValidationError({'preview': '必须是布尔值'})
        service = _service()
        if preview:
            result = service.reset_defaults(payload.get('section'), preview=True)
            return _success('默认配置预览生成成功', result)
        result = service.reset_defaults(payload.get('section'), preview=False)
        return _success('已恢复默认配置', result)

    return _service_call(perform)


@settings_bp.route('/restart/', methods=['POST'])
@login_required
@same_origin_required
def restart_service():
    app = current_app._get_current_object()
    try:
        snapshot = _service().get_snapshot()
        strategy, executor = resolve_restart_plan(app)
        try:
            flush_logs_for_restart()
        except Exception:
            app.logger.warning(
                '刷新日志队列失败，继续调度服务重启',
                exc_info=True,
            )
        schedule_restart(app, executor, RESTART_DELAY_SECONDS)
    except RestartUnsupportedError as exc:
        return _error(str(exc), 503)
    except ConfigServiceError as exc:
        return _handle_service_error(exc)
    except Exception:
        app.logger.exception('调度服务重启失败')
        return _error('调度服务重启失败，请稍后重试', 500)

    return _success(
        '服务正在重启，预计数秒内恢复...',
        {
            'strategy': strategy,
            'delay_seconds': RESTART_DELAY_SECONDS,
            'previous_loaded_version': snapshot.get('loaded_version'),
        },
    )


@settings_bp.route('/test-connection/', methods=['POST'])
@login_required
@same_origin_required
def test_connection():
    def perform():
        payload = _json_body()
        result = _service().test_connection(
            payload.get('target'),
            payload.get('values', {}),
            payload.get('clear_secrets', []),
        )
        if result['ok']:
            return _success(
                f'连接成功（{result["latency_ms"]} ms）',
                result,
            )
        return (
            jsonify(
                status='error',
                message=result['detail'],
                data=result,
            ),
            200,
        )

    return _service_call(perform)


@settings_bp.route('/backups/', methods=['GET'])
@login_required
def list_backups():
    def perform():
        service = _service()
        return _success(
            '备份列表读取成功',
            {
                'backups': service.list_backups(),
                'backup_dir': str(service.backup_dir),
                'max_auto_backups': MAX_AUTO_BACKUPS,
            },
        )

    return _service_call(perform)


@settings_bp.route('/backups/', methods=['POST'])
@login_required
@same_origin_required
def create_backup():
    def perform():
        payload = _json_body()
        result = _service().create_manual_backup(payload.get('note', ''))
        return _success('手动备份创建成功', result)

    return _service_call(perform)


@settings_bp.route('/backups/<name>/restore/', methods=['POST'])
@login_required
@same_origin_required
def restore_backup(name):
    def perform():
        result = _service().restore_backup(name)
        return _success('配置恢复成功', result)

    return _service_call(perform)


@settings_bp.route('/backups/<name>/', methods=['DELETE'])
@login_required
@same_origin_required
def delete_backup(name):
    return _service_call(
        lambda: _success('备份删除成功', _service().delete_backup(name))
    )


@settings_bp.route('/export/', methods=['GET'])
@login_required
def export_redacted():
    def perform():
        filename = f'pps-config-redacted-{_timestamp()}.yaml'
        return _yaml_response(_service().export_yaml(redacted=True), filename)

    return _service_call(perform)


@settings_bp.route('/export/full/', methods=['POST'])
@login_required
@same_origin_required
def export_full():
    def perform():
        payload = _json_body()
        password = payload.get('password')
        if not isinstance(password, str) or not _verify_admin_password(password):
            return jsonify({'status': 'error', 'message': '管理员密码校验失败'}), 403
        filename = f'pps-config-full-{_timestamp()}.yaml'
        return _yaml_response(_service().export_yaml(redacted=False), filename)

    return _service_call(perform)


def _timestamp():
    from datetime import datetime

    return datetime.now().strftime('%Y%m%d-%H%M%S')
