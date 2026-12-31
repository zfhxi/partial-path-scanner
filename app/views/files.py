import errno
import posixpath
from urllib.parse import quote

import grpc
from flask import Blueprint, abort, current_app, render_template
from flask_login import login_required
from redis.exceptions import RedisError

from app.extensions import redis_db, storage_client
from app.utils import getLogger, sort_list_mixedversion, timestamp_to_file_datetime
from app.utils.extra_extensions import (
    StorageTimeoutError,
    StorageUpstreamError,
    find_grpc_error,
)

logger = getLogger(__name__)
files_bp = Blueprint('files', __name__, url_prefix='/files')
_UPSTREAM_ERRORS = (
    StorageTimeoutError,
    StorageUpstreamError,
    TimeoutError,
    grpc.RpcError,
    grpc.FutureTimeoutError,
    OSError,
)


def _normalize_path(raw_path):
    normalized = posixpath.normpath('/' + str(raw_path or '').lstrip('/'))
    return normalized if normalized.startswith('/') else f'/{normalized}'


def _metadata_is_dir(metadata, path):
    preferred_key = {
        'clouddrive2': 'isDirectory',
        'openlist': 'is_dir',
    }.get(getattr(storage_client, 'provider', None))
    if preferred_key and preferred_key in metadata:
        return bool(metadata[preferred_key])
    for key in ('isDirectory', 'is_dir', 'isdir'):
        if key in metadata:
            return bool(metadata[key])
    return storage_client.is_dir(path)


def _is_timeout_exception(exc):
    rpc_error = find_grpc_error(exc)
    if isinstance(exc, (StorageTimeoutError, TimeoutError, grpc.FutureTimeoutError)):
        return True
    if rpc_error is not None:
        try:
            return rpc_error.code() == grpc.StatusCode.DEADLINE_EXCEEDED
        except Exception:
            return False
    return getattr(exc, 'errno', None) == errno.ETIMEDOUT


def _abort_storage_error(exc, req_path):
    if isinstance(
        exc,
        (FileNotFoundError, PermissionError, FileExistsError, IsADirectoryError, NotADirectoryError),
    ):
        raise exc
    if isinstance(exc, OSError) and exc.errno not in (None, errno.EIO, errno.ETIMEDOUT):
        raise exc
    is_timeout = _is_timeout_exception(exc)
    if (
        not isinstance(exc, (StorageTimeoutError, StorageUpstreamError, TimeoutError, grpc.RpcError))
        and not isinstance(exc, grpc.FutureTimeoutError)
        and not is_timeout
        and find_grpc_error(exc) is None
    ):
        raise exc
    if is_timeout:
        logger.warning(
            "目录浏览上游请求超时：path=%s error=%s",
            req_path,
            type(exc).__name__,
        )
        abort(504, description='上游存储服务响应超时，请稍后重试')
    logger.error(
        "目录浏览上游请求失败：path=%s error=%s",
        req_path,
        type(exc).__name__,
    )
    abort(502, description='上游存储服务请求失败，请稍后重试')


def _files_link(path):
    normalized = _normalize_path(path)
    if normalized == '/':
        return '/files/'
    return f'/files{quote(normalized, safe="/")}/'


@files_bp.route('/', defaults={'req_path': '/'})
@files_bp.route('/<path:req_path>/')
@login_required
def files(req_path):
    req_path = _normalize_path(req_path)
    try:
        metadata = storage_client.attr(req_path)
    except FileNotFoundError:
        abort(404)
    except _UPSTREAM_ERRORS as exc:
        _abort_storage_error(exc, req_path)
    try:
        is_directory = _metadata_is_dir(metadata, req_path)
    except _UPSTREAM_ERRORS as exc:
        _abort_storage_error(exc, req_path)
    if not is_directory:
        abort(404)

    try:
        metadata_list = storage_client.listdir_attr(req_path)
    except _UPSTREAM_ERRORS as exc:
        _abort_storage_error(exc, req_path)
    paths = [item['path'] for item in metadata_list if item.get('path')]
    try:
        db_mtimes = redis_db.mget(paths) if paths else []
    except RedisError as exc:
        logger.warning(f"读取 mtime 缓存失败，将按未缓存展示：{exc}")
        db_mtimes = [None] * len(paths)
    db_mtime_by_path = dict(zip(paths, db_mtimes))

    names = [item['name'] for item in metadata_list]
    sorted_names = sort_list_mixedversion(names)
    width = max(1, len(str(len(sorted_names))))
    sort_index = {name: str(index + 1).zfill(width) for index, name in enumerate(sorted_names)}

    entries = []
    file_count = 0
    dir_count = 0
    for metadata in metadata_list:
        name = metadata['name']
        path = metadata.get('path') or posixpath.join(req_path, name)
        try:
            is_dir = _metadata_is_dir(metadata, path)
        except _UPSTREAM_ERRORS as exc:
            _abort_storage_error(exc, req_path)
        mtime = metadata.get('mtime')
        if mtime is None:
            try:
                mtime = storage_client.get_mtime(path)
            except _UPSTREAM_ERRORS as exc:
                _abort_storage_error(exc, req_path)
        db_mtime = db_mtime_by_path.get(path)
        try:
            mtime_value = float(mtime)
            db_mtime_value = float(db_mtime)
            need_update = (
                mtime_value == 0
                or db_mtime is None
                or db_mtime_value < mtime_value
            )
        except (TypeError, ValueError):
            need_update = True
        mtime_text, mtime_title = timestamp_to_file_datetime(mtime)
        dbtime_text, dbtime_title = timestamp_to_file_datetime(db_mtime)

        entries.append(
            {
                'name': name,
                'path': path,
                'isdir': is_dir,
                'mtime': mtime_text,
                'mtime_title': mtime_title,
                'dbtime': dbtime_text,
                'dbtime_title': dbtime_title,
                'need_update': need_update,
                'link': _files_link(path),
                'sort_index': sort_index[name],
            }
        )
        if is_dir:
            dir_count += 1
        else:
            file_count += 1

    entries.sort(key=lambda entry: entry['sort_index'])
    path_units = [unit for unit in req_path.split('/') if unit]
    path_unit_links = [('主页', '/files/')]
    current_path = ''
    for unit in path_units:
        current_path = posixpath.join(current_path, unit)
        path_unit_links.append((unit, _files_link(current_path)))

    return render_template(
        'files/files.html',
        path_unit_links=path_unit_links,
        req_path=req_path,
        files=entries,
        counts=(dir_count, file_count, dir_count + file_count),
        scheduler_default_interval=current_app.config['SCHEDULER_DEFAULT_INTERVAL'],
    )
