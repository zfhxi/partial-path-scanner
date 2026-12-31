import posixpath
from urllib.parse import quote

from flask import Blueprint, abort, current_app, render_template
from flask_login import login_required
from redis.exceptions import RedisError

from app.extensions import redis_db, storage_client
from app.utils import getLogger, sort_list_mixedversion, timestamp_to_datetime

logger = getLogger(__name__)
files_bp = Blueprint('files', __name__, url_prefix='/files')


def _normalize_path(raw_path):
    normalized = posixpath.normpath('/' + str(raw_path or '').lstrip('/'))
    return normalized if normalized.startswith('/') else f'/{normalized}'


def _metadata_is_dir(metadata, path):
    for key in ('isDirectory', 'is_dir', 'isdir'):
        if key in metadata:
            return bool(metadata[key])
    return storage_client.is_dir(path)


def _files_link(path):
    link = f'/files{quote(path, safe="/")}'
    return link if link.endswith('/') else f'{link}/'


@files_bp.route('/', defaults={'req_path': '/'})
@files_bp.route('/<path:req_path>/')
@login_required
def files(req_path):
    req_path = _normalize_path(req_path)
    if not storage_client.exists(req_path) or not storage_client.is_dir(req_path):
        abort(404)

    metadata_list = storage_client.listdir_attr(req_path)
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
        is_dir = _metadata_is_dir(metadata, path)
        mtime = metadata.get('mtime')
        if mtime is None:
            mtime = storage_client.get_mtime(path)
        db_mtime = db_mtime_by_path.get(path)
        try:
            need_update = db_mtime is None or float(db_mtime) < float(mtime)
        except (TypeError, ValueError):
            need_update = True

        entries.append(
            {
                'name': name,
                'path': path,
                'isdir': is_dir,
                'mtime': timestamp_to_datetime(mtime),
                'dbtime': timestamp_to_datetime(db_mtime),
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
