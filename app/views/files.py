import errno
import posixpath
from urllib.parse import quote

from flask import Blueprint, abort, current_app, redirect, render_template
from redis.exceptions import RedisError

from app.extensions import redis_db, storage_client
from app.utils import getLogger, sort_list_mixedversion, timestamp_to_file_datetime
from app.utils.extra_extensions import (
    STORAGE_UPSTREAM_ERRORS,
    find_grpc_error,
    is_storage_timeout_error,
    metadata_is_directory,
)

logger = getLogger(__name__)
files_bp = Blueprint('files', __name__, url_prefix='/files')
_UPSTREAM_ERRORS = STORAGE_UPSTREAM_ERRORS


def _normalize_path(raw_path, *, reject_parent=False):
    raw_value = str(raw_path or '/')
    if '\x00' in raw_value:
        abort(400, description='目录路径无效')
    if reject_parent and '..' in raw_value.split('/'):
        abort(400, description='目录路径不能包含上级目录标记')
    normalized = posixpath.normpath('/' + raw_value.lstrip('/'))
    return normalized if normalized.startswith('/') else f'/{normalized}'


def _metadata_is_dir(metadata, path):
    return metadata_is_directory(storage_client, metadata, path)


def _is_timeout_exception(exc):
    return is_storage_timeout_error(exc)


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
        not isinstance(exc, STORAGE_UPSTREAM_ERRORS)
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
        return '/?page=files'
    return f'/?page=files&path={quote(normalized, safe="")}'


def render_files(raw_path, sidebar_active='files'):
    req_path = _normalize_path(raw_path, reject_parent=True)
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
    path_unit_links = [('主页', _files_link('/'))]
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
        sidebar_active=sidebar_active,
    )


@files_bp.route('/', defaults={'req_path': '/'})
@files_bp.route('/<path:req_path>/')
def files(req_path):
    normalized = _normalize_path(req_path, reject_parent=True)
    return redirect(_files_link(normalized), code=302)
