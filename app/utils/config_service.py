from __future__ import annotations

import copy
import hashlib
import json
import logging
import math
import os
import re
import stat
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import yaml

from .logger import configure_logging
from .others import str2bool
from .pytimeparse import timeparse


logger = logging.getLogger(__name__)

SETTINGS_SECTIONS = (
    ('general', '基础与安全'),
    ('scheduler', '调度与 Webhook'),
    ('storage', '存储与数据库'),
    ('media', '媒体服务'),
    ('backup', '备份与恢复'),
)
EDITABLE_SECTIONS = ('general', 'scheduler', 'storage', 'media')

SECTION_FIELDS = {
    'general': (
        'flask.host',
        'flask.port',
        'flask.username',
        'flask.password',
        'flask.secret_key',
        'logging.level',
        'logging.retention_days',
        'logging.max_entries',
        'logging.max_db_mb',
    ),
    'scheduler': (
        'flask.scheduler.timezone',
        'flask.scheduler.default_interval',
        'flask.filechangehandler.timer_interval',
        'flask.filechangehandler.allowed_exts',
        'flask.filechangehandler.allowed_path_keywords',
        'flask.filechangehandler.sync_other_device_enabled',
        'flask.filechangehandler.sync_other_device_url',
    ),
    'storage': (
        'storage_providers.provider',
        'storage_providers.clouddrive2.host',
        'storage_providers.clouddrive2.username',
        'storage_providers.clouddrive2.password',
        'storage_providers.clouddrive2.timeout',
        'storage_providers.openlist.host',
        'storage_providers.openlist.username',
        'storage_providers.openlist.password',
        'storage_providers.openlist.timeout',
        'databases.redis.host',
        'databases.redis.port',
        'databases.redis.username',
        'databases.redis.password',
        'databases.redis.db',
        'databases.redis.socket_timeout',
        'databases.redis.pool_enabled',
        'databases.redis.celery_broker_db',
        'databases.redis.celery_result_db',
        'databases.redis.celery_worker_concurrency',
        'databases.sqlite.path',
        'databases.sqlite.pool_timeout',
        'databases.sqlite.pool_size',
    ),
    'media': (
        'media_servers.plex.enabled',
        'media_servers.plex.host',
        'media_servers.plex.token',
        'media_servers.plex.isfile_based_scanning',
        'media_servers.plex.path_mapping.enabled',
        'media_servers.plex.path_mapping.rules',
        'media_servers.emby.enabled',
        'media_servers.emby.host',
        'media_servers.emby.api_key',
        'media_servers.emby.isfile_based_scanning',
        'media_servers.emby.path_mapping.enabled',
        'media_servers.emby.path_mapping.rules',
        'media_servers.embystrm.enabled',
        'media_servers.embystrm.host',
        'media_servers.embystrm.api_key',
        'media_servers.embystrm.isfile_based_scanning',
        'media_servers.embystrm.strm.root_mapping',
        'media_servers.embystrm.strm.video_exts',
        'media_servers.embystrm.strm.metadata_exts',
        'media_servers.embystrm.strm.max_workers',
        'media_servers.embystrm.strm.enable_copy_metadata',
        'media_servers.embystrm.strm.enable_clean_invalid_strm',
        'media_servers.embystrm.strm.enable_clean_invalid_folders',
        'media_servers.embystrm.strm.enable_clean_invalid_metadata',
        'media_servers.embystrm.path_mapping.enabled',
        'media_servers.embystrm.path_mapping.rules',
    ),
}

ALL_MANAGED_FIELDS = tuple(
    field
    for section in EDITABLE_SECTIONS
    for field in SECTION_FIELDS[section]
)

SENSITIVE_FIELDS = (
    'flask.password',
    'flask.secret_key',
    'databases.redis.password',
    'storage_providers.clouddrive2.password',
    'storage_providers.openlist.password',
    'media_servers.plex.token',
    'media_servers.emby.api_key',
    'media_servers.embystrm.api_key',
)
REQUIRED_SECRETS = {'flask.password', 'flask.secret_key'}
RESET_PROTECTED_FIELDS = set(SENSITIVE_FIELDS) | {'flask.username'}

MEDIA_EXTENSIONS = (
    '.mkv',
    '.mp4',
    '.avi',
    '.rmvb',
    '.ts',
    '.flv',
    '.jpg',
    '.jpeg',
    '.png',
    '.ass',
    '.srt',
    '.ssa',
    '.sup',
)
VIDEO_EXTENSIONS = ('.mkv', '.mp4', '.avi', '.rmvb', '.ts', '.flv')
METADATA_EXTENSIONS = ('.nfo', '.jpg', '.jpeg', '.png', '.ass', '.srt', '.ssa', '.sup')

DEFAULT_CONFIG = {
    'logging': {
        'level': 'INFO',
        'retention_days': 7,
        'max_entries': 20000,
        'max_db_mb': 10,
    },
    'flask': {
        'host': '0.0.0.0',
        'port': 2024,
        'secret_key': '',
        'username': 'admin',
        'password': '',
        'scheduler': {
            'timezone': 'Asia/Shanghai',
            'default_interval': '1d',
        },
        'filechangehandler': {
            'timer_interval': 10,
            'allowed_exts': list(MEDIA_EXTENSIONS),
            'allowed_path_keywords': ['/115/Public'],
            'sync_other_device_enabled': False,
            'sync_other_device_url': '',
        },
    },
    'databases': {
        'redis': {
            'host': '127.0.0.1',
            'port': 6379,
            'username': 'default',
            'password': '',
            'db': 0,
            'socket_timeout': 10,
            'pool_enabled': True,
            'celery_broker_db': 1,
            'celery_result_db': 1,
            'celery_worker_concurrency': 0,
        },
        'sqlite': {
            'path': 'app.sqlite',
            'pool_timeout': 10,
            'pool_size': 5,
        },
    },
    'storage_providers': {
        'provider': 'clouddrive2',
        'clouddrive2': {
            'host': 'http://xxx.xxx.xxx.xxx:19798',
            'username': 'xxx@mail.com',
            'password': '',
            'timeout': 15,
        },
        'openlist': {
            'host': 'http://xxx.xxx.xxx.xxx:5244',
            'username': 'admin',
            'password': '',
            'timeout': 15,
        },
    },
    'media_servers': {
        'plex': {
            'enabled': False,
            'host': 'http://xxx.xxxx.xxx.xxx:32400',
            'token': '',
            'isfile_based_scanning': False,
            'path_mapping': {
                'enabled': True,
                'rules': [{'from': '/115/Public', 'to': '/share/SSD1T/03cd2/115'}],
            },
        },
        'emby': {
            'enabled': False,
            'host': 'https://emby.example.com',
            'api_key': '',
            'isfile_based_scanning': True,
            'path_mapping': {
                'enabled': True,
                'rules': [{'from': '/115/Public', 'to': '/mnt/user/CloudDrive/115'}],
            },
        },
        'embystrm': {
            'enabled': True,
            'host': 'https://emby.example.com',
            'api_key': '',
            'isfile_based_scanning': True,
            'strm': {
                'root_mapping': [
                    {
                        'src': '/115/Public',
                        'dest': '/mnt/user/00Media/STRM/115',
                        'mount': '/mnt/user/CloudDrive/115',
                    }
                ],
                'video_exts': list(VIDEO_EXTENSIONS),
                'metadata_exts': list(METADATA_EXTENSIONS),
                'max_workers': 4,
                'enable_copy_metadata': True,
                'enable_clean_invalid_strm': True,
                'enable_clean_invalid_folders': True,
                'enable_clean_invalid_metadata': False,
            },
            'path_mapping': {
                'enabled': True,
                'rules': [{'from': '/115/Public', 'to': '/mnt/user/00Media/STRM/115'}],
            },
        },
    },
}

RESTART_FIELDS = tuple(
    field
    for field in ALL_MANAGED_FIELDS
    if field in {
        'flask.host',
        'flask.port',
        'flask.username',
        'flask.password',
        'flask.secret_key',
        'flask.scheduler.timezone',
        'flask.filechangehandler.sync_other_device_enabled',
        'flask.filechangehandler.sync_other_device_url',
    }
    or field.startswith('databases.')
    or field.startswith('storage_providers.')
)

HOT_FIELDS = set(
    field
    for field in ALL_MANAGED_FIELDS
    if field.startswith('media_servers.')
    or field.startswith('logging.')
    or field
    in {
        'flask.scheduler.default_interval',
        'flask.filechangehandler.timer_interval',
        'flask.filechangehandler.allowed_exts',
        'flask.filechangehandler.allowed_path_keywords',
    }
)

LOG_ENV_OVERRIDES = {
    'logging.level': 'LOG_LEVEL',
    'logging.retention_days': 'LOG_RETENTION_DAYS',
    'logging.max_entries': 'LOG_MAX_ENTRIES',
    'logging.max_db_mb': 'LOG_MAX_DB_MB',
}
READONLY_ENV_VARS = (
    'FLASK_DEBUG',
    'UPDATE_MTIME_ON_STARTUP',
    'UPDATE_MTIME_OF_ALL',
    'RATELIMIT_STORAGE_URI',
)

BACKUP_NAME_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.yaml$')
EXTENSION_RE = re.compile(r'^\.[a-zA-Z0-9][a-zA-Z0-9._+-]*$')
MAX_AUTO_BACKUPS = 20
MAX_BACKUP_NOTE_LENGTH = 200
_MISSING = object()


class ConfigServiceError(RuntimeError):
    """Base error for configuration service failures."""


class ConfigValidationError(ConfigServiceError):
    def __init__(self, errors):
        self.errors = dict(errors)
        super().__init__('配置校验失败')


class ConfigReadError(ConfigServiceError):
    pass


class ConfigWriteError(ConfigServiceError):
    pass


class ConfigNotFoundError(ConfigServiceError):
    pass


class InvalidBackupNameError(ConfigServiceError):
    pass


def _deep_copy(value):
    return copy.deepcopy(value)


def _deep_merge(base, overlay):
    result = _deep_copy(base) if isinstance(base, dict) else {}
    if not isinstance(overlay, dict):
        return result
    for key, value in overlay.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], value)
        else:
            result[key] = _deep_copy(value)
    return result


def _get_path(data, path, default=_MISSING):
    current = data
    for part in path.split('.'):
        if not isinstance(current, dict) or part not in current:
            return default
        current = current[part]
    return current


def _has_path(data, path):
    return _get_path(data, path, _MISSING) is not _MISSING


def _set_path(data, path, value):
    parts = path.split('.')
    current = data
    for part in parts[:-1]:
        child = current.get(part)
        if not isinstance(child, dict):
            child = {}
            current[part] = child
        current = child
    current[parts[-1]] = _deep_copy(value)


def _canonical_version(config):
    serialized = yaml.safe_dump(
        config,
        allow_unicode=True,
        sort_keys=True,
        default_flow_style=False,
    ).encode('utf-8')
    return hashlib.sha256(serialized).hexdigest()


def _dump_yaml(config):
    return yaml.safe_dump(
        config,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
    )


def _read_yaml(path, *, missing_ok=True, error_type=ConfigReadError):
    path = Path(path)
    if not path.exists():
        if missing_ok:
            return {}
        raise ConfigNotFoundError('配置文件不存在')
    try:
        with path.open('r', encoding='utf-8') as file:
            data = yaml.safe_load(file)
    except (OSError, UnicodeError) as exc:
        raise error_type(f'无法读取配置文件：{exc}') from exc
    except yaml.YAMLError as exc:
        raise error_type('配置文件不是有效的 YAML') from exc
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise error_type('配置文件顶层必须是映射')
    return data


def _flatten_payload(values, allowed_fields):
    errors = {}
    result = {}
    allowed = set(allowed_fields)

    def add(path, value):
        if path in result:
            errors[path] = '字段重复'
            return
        result[path] = value

    def walk(node, prefix):
        if not isinstance(node, dict):
            errors[prefix or '_form'] = '字段值必须是映射'
            return
        for key, value in node.items():
            if not isinstance(key, str) or not key:
                errors[prefix or '_form'] = '字段名必须是非空字符串'
                continue
            path = f'{prefix}.{key}' if prefix else key
            if path in allowed:
                add(path, value)
                continue
            if any(field.startswith(f'{path}.') for field in allowed):
                walk(value, path)
                continue
            errors[path] = '未知配置字段'

    walk(values, '')
    return result, errors


def _is_integer(value, path, minimum, maximum, label='整数'):
    if isinstance(value, bool):
        raise ValueError(f'{path} 必须是{label}')
    if isinstance(value, float):
        if not value.is_integer():
            raise ValueError(f'{path} 必须是{label}')
        number = int(value)
    elif isinstance(value, str):
        text = value.strip()
        if not re.fullmatch(r'[+-]?\d+', text):
            raise ValueError(f'{path} 必须是{label}')
        number = int(text)
    elif isinstance(value, int):
        number = value
    else:
        raise ValueError(f'{path} 必须是{label}')
    if number < minimum or number > maximum:
        raise ValueError(f'{path} 必须在 {minimum} 到 {maximum} 之间')
    return number


def _is_number(value, path, minimum, maximum):
    if isinstance(value, bool):
        raise ValueError(f'{path} 必须是数字')
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(f'{path} 必须是数字') from exc
    if not math.isfinite(number):
        raise ValueError(f'{path} 必须是有限数字')
    if number < minimum or number > maximum:
        raise ValueError(f'{path} 必须在 {minimum:g} 到 {maximum:g} 之间')
    return int(number) if number.is_integer() else number


def _as_bool(value, path):
    try:
        return str2bool(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f'{path} 必须是布尔值') from exc


def _as_string(value, path, *, nonempty=False):
    if not isinstance(value, str):
        raise ValueError(f'{path} 必须是字符串')
    normalized = value.strip()
    if nonempty and not normalized:
        raise ValueError(f'{path} 不能为空')
    return normalized


def _as_extension_list(value, path):
    if isinstance(value, str):
        text = value.strip()
        if text.startswith('[') and text.endswith(']'):
            text = text[1:-1]
        items = [item.strip() for item in text.replace('，', ',').split(',') if item.strip()]
    elif isinstance(value, (list, tuple)):
        items = value
    else:
        raise ValueError(f'{path} 必须是字符串数组')

    result = []
    for item in items:
        if not isinstance(item, str):
            raise ValueError(f'{path} 中的每一项都必须是字符串')
        extension = item.strip().lower()
        if not extension:
            raise ValueError(f'{path} 不能包含空扩展名')
        if not extension.startswith('.'):
            extension = f'.{extension}'
        if not EXTENSION_RE.fullmatch(extension):
            raise ValueError(f'{path} 包含无效扩展名：{item}')
        if extension not in result:
            result.append(extension)
    return result


def _as_keyword_list(value, path):
    if value is None:
        return []
    if isinstance(value, str):
        items = value.replace('，', ',').split(',')
    elif isinstance(value, (list, tuple)):
        items = value
    else:
        raise ValueError(f'{path} 必须是字符串数组')
    result = []
    for item in items:
        if not isinstance(item, str):
            raise ValueError(f'{path} 中的每一项都必须是字符串')
        keyword = item.strip()
        if keyword and keyword not in result:
            result.append(keyword)
    return result


def _as_path_mapping_rules(value, path):
    if not isinstance(value, (list, tuple)):
        raise ValueError(f'{path} 必须是数组')
    result = []
    for index, rule in enumerate(value):
        item_path = f'{path}[{index}]'
        if not isinstance(rule, dict):
            raise ValueError(f'{item_path} 必须是映射')
        if set(rule) != {'from', 'to'}:
            raise ValueError(f'{item_path} 只能包含 from 和 to')
        source = _as_mapping_path(rule.get('from'), f'{item_path}.from')
        target = _as_mapping_path(rule.get('to'), f'{item_path}.to')
        result.append({'from': source, 'to': target})
    return result


def _as_mapping_path(value, path):
    normalized = _as_string(value, path, nonempty=True)
    if (
        not normalized.startswith('/')
        or '\x00' in normalized
        or '\n' in normalized
        or '\r' in normalized
        or '..' in normalized.split('/')
    ):
        raise ValueError(f'{path} 必须是规范化的绝对路径且不能包含 ..')
    return normalized


def _as_root_mapping(value, path):
    if not isinstance(value, (list, tuple)):
        raise ValueError(f'{path} 必须是数组')
    result = []
    for index, rule in enumerate(value):
        item_path = f'{path}[{index}]'
        if not isinstance(rule, dict):
            raise ValueError(f'{item_path} 必须是映射')
        if set(rule) != {'src', 'dest', 'mount'}:
            raise ValueError(f'{item_path} 只能包含 src、dest 和 mount')
        normalized = {}
        for key in ('src', 'dest', 'mount'):
            normalized[key] = _as_mapping_path(rule.get(key), f'{item_path}.{key}')
        result.append(normalized)
    return result


def _valid_url(value):
    if not isinstance(value, str) or not value.strip():
        return False
    if any(character in value for character in ('\r', '\n', '\x00')):
        return False
    try:
        parsed = urlsplit(value.strip())
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme.lower() not in {'http', 'https'} or not parsed.hostname:
        return False
    return port is None or 1 <= port <= 65535


def _normalize_leaf(path, value):
    if path in SENSITIVE_FIELDS:
        if not isinstance(value, str):
            raise ValueError(f'{path} 必须是字符串')
        return value

    if path == 'flask.host':
        return _as_string(value, path, nonempty=True)
    if path == 'flask.port':
        return _is_integer(value, path, 1, 65535)
    if path == 'flask.username':
        return _as_string(value, path, nonempty=True)
    if path == 'flask.secret_key':
        return value
    if path == 'logging.level':
        level = _as_string(value, path, nonempty=True).upper()
        if level not in logging._nameToLevel or level not in {
            'DEBUG',
            'INFO',
            'WARNING',
            'ERROR',
            'CRITICAL',
        }:
            raise ValueError(f'{path} 必须是 DEBUG、INFO、WARNING、ERROR、CRITICAL 之一')
        return level
    if path == 'logging.retention_days':
        return _is_integer(value, path, 1, 3650)
    if path == 'logging.max_entries':
        return _is_integer(value, path, 100, 10_000_000)
    if path == 'logging.max_db_mb':
        return _is_integer(value, path, 1, 65536)

    if path == 'flask.scheduler.timezone':
        timezone_name = _as_string(value, path, nonempty=True)
        try:
            ZoneInfo(timezone_name)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise ValueError(f'{path} 不是有效时区') from exc
        return timezone_name
    if path == 'flask.scheduler.default_interval':
        interval = _as_string(value, path, nonempty=True)
        seconds = timeparse(interval)
        if seconds is None or seconds <= 0:
            raise ValueError(f'{path} 格式无效，例如 30m、12h、1d')
        return interval
    if path == 'flask.filechangehandler.timer_interval':
        return _is_integer(value, path, 1, 3600)
    if path in {
        'flask.filechangehandler.allowed_exts',
        'media_servers.embystrm.strm.video_exts',
        'media_servers.embystrm.strm.metadata_exts',
    }:
        return _as_extension_list(value, path)
    if path == 'flask.filechangehandler.allowed_path_keywords':
        return _as_keyword_list(value, path)
    if path in {
        'flask.filechangehandler.sync_other_device_enabled',
        'databases.redis.pool_enabled',
        'media_servers.plex.enabled',
        'media_servers.plex.isfile_based_scanning',
        'media_servers.plex.path_mapping.enabled',
        'media_servers.emby.enabled',
        'media_servers.emby.isfile_based_scanning',
        'media_servers.emby.path_mapping.enabled',
        'media_servers.embystrm.enabled',
        'media_servers.embystrm.isfile_based_scanning',
        'media_servers.embystrm.strm.enable_copy_metadata',
        'media_servers.embystrm.strm.enable_clean_invalid_strm',
        'media_servers.embystrm.strm.enable_clean_invalid_folders',
        'media_servers.embystrm.strm.enable_clean_invalid_metadata',
        'media_servers.embystrm.path_mapping.enabled',
    }:
        return _as_bool(value, path)

    if path in {
        'flask.filechangehandler.sync_other_device_url',
        'storage_providers.clouddrive2.host',
        'storage_providers.openlist.host',
        'storage_providers.clouddrive2.username',
        'storage_providers.openlist.username',
        'databases.redis.host',
        'databases.redis.username',
        'databases.sqlite.path',
        'media_servers.plex.host',
        'media_servers.emby.host',
        'media_servers.embystrm.host',
    }:
        return _as_string(value, path)

    if path == 'storage_providers.provider':
        provider = _as_string(value, path, nonempty=True)
        if provider not in {'clouddrive2', 'openlist'}:
            raise ValueError(f'{path} 必须是 clouddrive2 或 openlist')
        return provider
    if path.endswith('.timeout'):
        return _is_number(value, path, 0.1, 3600)
    if path in {'databases.redis.port'}:
        return _is_integer(value, path, 1, 65535)
    if path in {'databases.redis.socket_timeout', 'databases.sqlite.pool_timeout'}:
        return _is_integer(value, path, 1, 3600)
    if path in {
        'databases.redis.db',
        'databases.redis.celery_broker_db',
        'databases.redis.celery_result_db',
    }:
        return _is_integer(value, path, 0, 65535)
    if path == 'databases.redis.celery_worker_concurrency':
        return _is_integer(value, path, 0, 256)
    if path == 'databases.sqlite.pool_size':
        return _is_integer(value, path, 1, 256)
    if path.endswith('.path_mapping.rules'):
        return _as_path_mapping_rules(value, path)
    if path == 'media_servers.embystrm.strm.root_mapping':
        return _as_root_mapping(value, path)
    if path == 'media_servers.embystrm.strm.max_workers':
        return _is_integer(value, path, 1, 256)

    raise ValueError(f'{path} 暂不支持校验')


def _cross_validate(config, errors):
    sync_config = _get_path(config, 'flask.filechangehandler', {})
    if isinstance(sync_config, dict) and _as_safe_bool(
        sync_config.get('sync_other_device_enabled', False)
    ):
        url = sync_config.get('sync_other_device_url', '')
        if not _valid_url(url):
            errors['flask.filechangehandler.sync_other_device_url'] = (
                '启用跨设备同步时必须是有效的 HTTP(S) URL'
            )

    storage = _get_path(config, 'storage_providers', {})
    provider = storage.get('provider') if isinstance(storage, dict) else None
    if provider in {'clouddrive2', 'openlist'}:
        provider_config = storage.get(provider, {})
        host = provider_config.get('host', '') if isinstance(provider_config, dict) else ''
        if not _valid_url(host):
            errors[f'storage_providers.{provider}.host'] = '当前存储提供者的地址必须是有效的 HTTP(S) URL'

    media = _get_path(config, 'media_servers', {})
    if isinstance(media, dict):
        for server in ('plex', 'emby', 'embystrm'):
            server_config = media.get(server, {})
            if not isinstance(server_config, dict):
                continue
            if _as_safe_bool(server_config.get('enabled', False)):
                if not _valid_url(server_config.get('host', '')):
                    errors[f'media_servers.{server}.host'] = (
                        '启用媒体服务时地址必须是有效的 HTTP(S) URL'
                    )


def _as_safe_bool(value):
    try:
        return str2bool(value)
    except (TypeError, ValueError):
        return False


def _runtime_warnings(config, *, changed_fields=(), section=None, include_all=False):
    warnings = []
    storage_changed = include_all or section == 'storage' or any(
        field.startswith('storage_providers.')
        or field.startswith('databases.')
        or field == 'storage_providers.provider'
        for field in changed_fields
    )
    if storage_changed:
        redis = _get_path(config, 'databases.redis', {})
        if isinstance(redis, dict):
            database = redis.get('db')
            celery_broker = redis.get('celery_broker_db')
            celery_result = redis.get('celery_result_db')
            if database in {celery_broker, celery_result}:
                warnings.append(
                    'databases.redis.db 与 Celery Broker/Result DB 相同，可能共享数据并产生冲突。'
                )

    media_changed = include_all or section == 'media' or any(
        field.startswith('media_servers.') for field in changed_fields
    )
    if media_changed:
        media = _get_path(config, 'media_servers', {})
        emby = media.get('emby', {}) if isinstance(media, dict) else {}
        embystrm = media.get('embystrm', {}) if isinstance(media, dict) else {}
        if (
            isinstance(emby, dict)
            and isinstance(embystrm, dict)
            and _as_safe_bool(emby.get('enabled', False))
            and _as_safe_bool(embystrm.get('enabled', False))
            and str(emby.get('host', '')).strip().rstrip('/').lower()
            == str(embystrm.get('host', '')).strip().rstrip('/').lower()
            and str(emby.get('host', '')).strip()
        ):
            warnings.append(
                'Emby 与 EmbyStrm 当前启用且使用相同 host，请确认二者不会互相干扰。'
            )

    return warnings


def _logging_warnings(config, changed_fields):
    if not any(field.startswith('logging.') for field in changed_fields):
        return []
    warnings = ['日志设置在 Web 进程即时生效，但 Celery worker 需重启后才能同步。']
    env_overrides = {
        field: env_name
        for field, env_name in LOG_ENV_OVERRIDES.items()
        if env_name in os.environ
    }
    if env_overrides:
        names = '、'.join(sorted(set(env_overrides.values())))
        warnings.append(f'检测到环境变量覆写（{names}），其优先级高于 YAML 日志配置。')
    return warnings


def _redact_uri(value):
    if not value:
        return value
    try:
        parsed = urlsplit(value)
    except ValueError:
        return '<REDACTED>' if '@' in str(value) else value
    try:
        port = parsed.port
    except ValueError:
        sensitive_hint = '@' in parsed.netloc or any(
            marker in value.lower()
            for marker in ('password', 'passwd', 'token', 'secret', 'api_key')
        )
        return '<REDACTED>' if sensitive_hint else value
    netloc = parsed.netloc
    if (
        parsed.scheme
        and netloc
        and (parsed.username is not None or parsed.password is not None)
    ):
        hostname = parsed.hostname or ''
        if ':' in hostname and not hostname.startswith('['):
            hostname = f'[{hostname}]'
        port_text = f':{port}' if port is not None else ''
        netloc = f'***@{hostname}{port_text}'
    query_items = parse_qsl(parsed.query, keep_blank_values=True)
    safe_query_items = []
    for key, item_value in query_items:
        lowered = key.lower()
        if any(
            marker in lowered
            for marker in (
                'password',
                'passwd',
                'token',
                'secret',
                'api_key',
                'credential',
            )
        ):
            item_value = '***'
        safe_query_items.append((key, item_value))
    query = urlencode(safe_query_items) if query_items else parsed.query
    return urlunsplit(
        (
            parsed.scheme,
            netloc,
            parsed.path,
            query,
            parsed.fragment,
        )
    )


def _format_size(size):
    if size < 1024:
        return f'{size} B'
    if size < 1024 * 1024:
        return f'{size / 1024:.1f} KB'
    if size < 1024 * 1024 * 1024:
        return f'{size / (1024 * 1024):.1f} MB'
    return f'{size / (1024 * 1024 * 1024):.1f} GB'


def _safe_secret_status(value):
    return value is not None and value != ''


def _has_write_permission_bits(path, *, require_execute=False):
    try:
        mode = stat.S_IMODE(path.stat().st_mode)
    except OSError:
        return False
    write_bits = stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH
    access = os.W_OK | (os.X_OK if require_execute else 0)
    return bool(mode & write_bits) and os.access(path, access)


class ConfigService:
    """Read, validate, persist and apply PPS YAML configuration."""

    def __init__(self, app=None, config_path=None, clock=None):
        if config_path is None and isinstance(app, (str, os.PathLike)):
            config_path = app
            app = None
        self.app = app
        if config_path is None and app is not None:
            config_path = app.config.get('CONFIG_YAML_PATH')
        if config_path is None:
            raise ValueError('必须提供 config_path 或应用 CONFIG_YAML_PATH')
        self.config_path = Path(config_path).expanduser().absolute()
        self.backup_dir = self.config_path.parent / 'backups'
        self._clock = clock
        self._lock = threading.RLock()

        raw = _read_yaml(self.config_path, missing_ok=True)
        startup = _deep_merge(DEFAULT_CONFIG, raw)
        self._startup_config = startup
        self._loaded_version = _canonical_version(startup)

    def _now(self):
        if self._clock is None:
            return datetime.now()
        value = self._clock()
        if isinstance(value, datetime):
            return value
        return datetime.fromtimestamp(float(value))

    def _timestamp(self):
        return self._now().strftime('%Y%m%d-%H%M%S')

    def _load_state(self):
        exists = self.config_path.exists()
        raw = _read_yaml(self.config_path, missing_ok=True)
        if not exists:
            raw = _deep_copy(DEFAULT_CONFIG)
        effective = _deep_merge(DEFAULT_CONFIG, raw)
        return raw, effective, _canonical_version(effective)

    def _is_config_writable(self):
        parent = self.config_path.parent
        if not parent.exists() or not parent.is_dir():
            return False
        if not _has_write_permission_bits(parent, require_execute=True):
            return False
        if self.config_path.exists():
            if self.config_path.is_dir():
                return False
            if not _has_write_permission_bits(self.config_path):
                return False
        return True

    def _assert_config_writable(self):
        if not self._is_config_writable():
            raise ConfigWriteError('配置文件或所在目录不可写，请检查文件权限')

    def _atomic_write_bytes(self, path, content, mode):
        path = Path(path)
        parent = path.parent
        temp_path = None
        try:
            fd, temp_name = tempfile.mkstemp(
                prefix=f'.{path.name}.',
                suffix='.tmp',
                dir=str(parent),
            )
            temp_path = Path(temp_name)
            with os.fdopen(fd, 'wb') as file:
                file.write(content)
                file.flush()
                os.fchmod(file.fileno(), mode)
                os.fsync(file.fileno())
            os.replace(temp_path, path)
            temp_path = None
            try:
                directory_fd = os.open(str(parent), os.O_RDONLY)
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
            except OSError:
                pass
        except OSError as exc:
            raise ConfigWriteError(f'写入配置文件失败：{exc.strerror or "I/O 错误"}') from exc
        finally:
            if temp_path is not None:
                try:
                    temp_path.unlink()
                except OSError:
                    pass

    def _atomic_write_config(self, raw):
        mode = 0o600
        try:
            if self.config_path.exists():
                mode = stat.S_IMODE(self.config_path.stat().st_mode)
        except OSError:
            mode = 0o600
        self._atomic_write_bytes(
            self.config_path,
            _dump_yaml(raw).encode('utf-8'),
            mode,
        )

    def _ensure_backup_dir(self):
        if self.backup_dir.exists():
            if self.backup_dir.is_symlink() or not self.backup_dir.is_dir():
                raise ConfigWriteError('备份目录不可用或不是普通目录')
            if not _has_write_permission_bits(
                self.backup_dir,
                require_execute=True,
            ):
                raise ConfigWriteError('备份目录不可写，请检查配置目录权限')
            try:
                os.chmod(self.backup_dir, 0o700)
            except OSError as exc:
                raise ConfigWriteError('备份目录不可写，请检查配置目录权限') from exc
            return self.backup_dir
        try:
            self.backup_dir.mkdir(mode=0o700, parents=False, exist_ok=False)
            os.chmod(self.backup_dir, 0o700)
        except OSError as exc:
            raise ConfigWriteError('无法创建备份目录，请检查配置目录权限') from exc
        return self.backup_dir

    def _notes_path(self):
        return self.backup_dir / '.pps-backup-notes.json'

    def _load_notes(self):
        path = self._notes_path()
        if not path.exists() or path.is_symlink():
            return {}
        try:
            with path.open('r', encoding='utf-8') as file:
                data = json.load(file)
        except (OSError, ValueError):
            return {}
        if not isinstance(data, dict):
            return {}
        return {
            name: note
            for name, note in data.items()
            if isinstance(name, str) and isinstance(note, str)
        }

    def _save_notes(self, notes):
        path = self._notes_path()
        if not notes:
            try:
                path.unlink()
            except FileNotFoundError:
                pass
            except OSError:
                pass
            return
        content = json.dumps(notes, ensure_ascii=False, sort_keys=True).encode('utf-8')
        self._atomic_write_bytes(path, content, 0o600)

    def _validate_backup_name(self, name):
        if (
            not isinstance(name, str)
            or '..' in name
            or '/' in name
            or '\\' in name
            or not BACKUP_NAME_RE.fullmatch(name)
        ):
            raise InvalidBackupNameError('备份文件名无效')
        return name

    def _backup_path(self, name, *, must_exist=True):
        self._validate_backup_name(name)
        if not self.backup_dir.exists() or self.backup_dir.is_symlink() or not self.backup_dir.is_dir():
            if must_exist:
                raise ConfigNotFoundError('备份不存在')
            raise ConfigWriteError('备份目录不可用')
        candidate = self.backup_dir / name
        try:
            link_stat = candidate.lstat()
        except FileNotFoundError as exc:
            if must_exist:
                raise ConfigNotFoundError('备份不存在') from exc
            return candidate
        except OSError as exc:
            raise ConfigNotFoundError('备份不存在') from exc
        if stat.S_ISLNK(link_stat.st_mode):
            raise InvalidBackupNameError('不允许访问符号链接备份')
        if not stat.S_ISREG(link_stat.st_mode):
            raise InvalidBackupNameError('备份必须是普通文件')
        try:
            resolved = candidate.resolve(strict=True)
            backup_root = self.backup_dir.resolve(strict=True)
        except OSError as exc:
            raise ConfigNotFoundError('备份不存在') from exc
        if resolved.parent != backup_root:
            raise InvalidBackupNameError('备份路径超出备份目录')
        return candidate

    def _unique_backup_name(self, kind):
        prefix = f'{kind}-{self._timestamp()}'
        candidate = f'{prefix}.yaml'
        if not (self.backup_dir / candidate).exists():
            return candidate
        for index in range(1, 10_000):
            candidate = f'{prefix}-{index}.yaml'
            if not (self.backup_dir / candidate).exists():
                return candidate
        raise ConfigWriteError('无法生成唯一备份文件名')

    def _record_for_backup(self, name, notes=None):
        path = self._backup_path(name)
        file_stat = path.lstat()
        if name.startswith('auto-'):
            kind = 'auto'
        elif name.startswith('manual-'):
            kind = 'manual'
        else:
            kind = 'other'
        created = datetime.fromtimestamp(file_stat.st_mtime, tz=timezone.utc).isoformat(
            timespec='seconds'
        ).replace('+00:00', 'Z')
        notes = self._load_notes() if notes is None else notes
        return {
            'name': name,
            'kind': kind,
            'size_bytes': file_stat.st_size,
            'size_display': _format_size(file_stat.st_size),
            'created_at': created,
            'note': notes.get(name, ''),
        }

    def _current_bytes(self):
        if self.config_path.exists():
            try:
                return self.config_path.read_bytes()
            except OSError as exc:
                raise ConfigReadError('无法读取当前配置文件') from exc
        raw, _, _ = self._load_state()
        return _dump_yaml(raw).encode('utf-8')

    def _create_auto_backup(self, action, protected=()):
        backup_dir = self._ensure_backup_dir()
        content = self._current_bytes()
        name = self._unique_backup_name(f'auto-{action}')
        path = backup_dir / name
        self._atomic_write_bytes(path, content, 0o600)
        self._prune_auto_backups(keep=name, protected=protected)
        return self._record_for_backup(name)

    def _prune_auto_backups(self, keep=None, protected=()):
        try:
            entries = []
            for path in self.backup_dir.iterdir():
                if not path.name.startswith('auto-') or not self._is_listable_backup_name(path.name):
                    continue
                try:
                    info = path.lstat()
                except OSError:
                    continue
                if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
                    continue
                entries.append((info.st_mtime_ns, path.name, path))
            if len(entries) <= MAX_AUTO_BACKUPS:
                return
            entries.sort(key=lambda item: (item[0], item[1]))
            preserved = {keep, *protected}
            removable = [item for item in entries if item[1] not in preserved]
            remove_count = len(entries) - MAX_AUTO_BACKUPS
            for _, _, path in removable[:remove_count]:
                try:
                    path.unlink()
                except OSError:
                    logger.warning('自动备份淘汰失败：%s', path.name)
        except OSError:
            logger.warning('自动备份目录扫描失败')

    @staticmethod
    def _is_listable_backup_name(name):
        return (
            bool(BACKUP_NAME_RE.fullmatch(name))
            and '..' not in name
        )

    def list_backups(self):
        if not self.backup_dir.exists():
            return []
        if self.backup_dir.is_symlink() or not self.backup_dir.is_dir():
            raise ConfigWriteError('备份目录不可用或不是普通目录')
        notes = self._load_notes()
        records = []
        try:
            paths = list(self.backup_dir.iterdir())
        except OSError as exc:
            raise ConfigReadError('无法读取备份目录') from exc
        for path in paths:
            if not self._is_listable_backup_name(path.name):
                continue
            try:
                info = path.lstat()
            except OSError:
                continue
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                continue
            records.append((info.st_mtime_ns, path.name, self._record_for_backup(path.name, notes)))
        records.sort(key=lambda item: (item[0], item[1]), reverse=True)
        return [record for _, _, record in records]

    def _prepare_updates(self, section, values, clear_secrets=None, current=None):
        if section not in EDITABLE_SECTIONS:
            raise ConfigValidationError({'section': '不支持的设置分组'})
        if not isinstance(values, dict):
            raise ConfigValidationError({'values': '必须是 JSON 对象'})
        if clear_secrets is None:
            clear_secrets = []
        if not isinstance(clear_secrets, (list, tuple)):
            raise ConfigValidationError({'clear_secrets': '必须是字符串数组'})

        flattened, errors = _flatten_payload(values, SECTION_FIELDS[section])
        clear = []
        for path in clear_secrets:
            if not isinstance(path, str) or path not in SENSITIVE_FIELDS:
                errors['clear_secrets'] = '只能清除敏感凭据字段'
                continue
            if path in REQUIRED_SECRETS:
                errors[path] = '必填凭据不能清除'
                continue
            if path not in clear:
                clear.append(path)

        updates = {}
        current = current or {}
        for path, value in flattened.items():
            if path in SENSITIVE_FIELDS:
                if path in clear:
                    updates[path] = ''
                elif value is None or value == '':
                    continue
                elif not isinstance(value, str):
                    errors[path] = '必须是字符串'
                else:
                    updates[path] = value
                continue
            try:
                updates[path] = _normalize_leaf(path, value)
            except ValueError as exc:
                errors[path] = str(exc)

        for path in clear:
            if path not in REQUIRED_SECRETS:
                updates[path] = ''

        return updates, errors

    def _candidate_from_updates(self, raw, effective, updates):
        candidate_raw = _deep_merge({}, raw)
        candidate_effective = _deep_merge({}, effective)
        for path, value in updates.items():
            _set_path(candidate_raw, path, value)
            _set_path(candidate_effective, path, value)
        return candidate_raw, candidate_effective

    @staticmethod
    def _changed_fields(before, after, fields=ALL_MANAGED_FIELDS):
        return [
            field
            for field in fields
            if _get_path(before, field, _MISSING) != _get_path(after, field, _MISSING)
        ]

    def _pending_fields(self, config):
        return [
            field
            for field in RESTART_FIELDS
            if _get_path(self._startup_config, field, _MISSING)
            != _get_path(config, field, _MISSING)
        ]

    def _env_overrides(self):
        return {
            field: {'env': env_name, 'value': os.environ[env_name]}
            for field, env_name in LOG_ENV_OVERRIDES.items()
            if env_name in os.environ
        }

    def _env_readonly(self):
        values = {}
        for env_name in READONLY_ENV_VARS:
            value = os.environ.get(env_name, '')
            if env_name == 'RATELIMIT_STORAGE_URI':
                value = _redact_uri(value)
            values[env_name] = value
        return values

    def _sanitized_config(self, config):
        sanitized = _deep_copy(config)
        for field in SENSITIVE_FIELDS:
            _set_path(sanitized, field, '')
        return sanitized

    def _secrets_status(self, config):
        return {
            field: _safe_secret_status(_get_path(config, field, ''))
            for field in SENSITIVE_FIELDS
        }

    def get_snapshot(self):
        with self._lock:
            _, effective, disk_version = self._load_state()
            pending_fields = self._pending_fields(effective)
            return {
                'config': self._sanitized_config(effective),
                'secrets_status': self._secrets_status(effective),
                'env_overrides': self._env_overrides(),
                'env_readonly': self._env_readonly(),
                'pending_restart': bool(pending_fields),
                'pending_restart_fields': pending_fields,
                'config_writable': self._is_config_writable(),
                'config_path': str(self.config_path),
                'loaded_version': self._loaded_version,
                'disk_version': disk_version,
            }

    def _logging_effective_values(self, config, app_config=None):
        values = {}
        for field, env_name in LOG_ENV_OVERRIDES.items():
            key = field.split('.', 1)[1]
            raw_value = os.environ.get(env_name, _get_path(config, field))
            values[key] = raw_value
        values['level'] = str(values['level']).strip().upper()
        for key in ('retention_days', 'max_entries', 'max_db_mb'):
            values[key] = int(values[key])
        if app_config is not None:
            values['db_path'] = app_config.get('LOG_DB_PATH')
        return values

    def _rebuild_monitor_jobs(self, media_config):
        if self.app is None:
            return
        rebuilder = self.app.extensions.get('config_monitor_job_rebuilder')
        if callable(rebuilder):
            rebuilder(_deep_copy(media_config))
            return

        from app.database import MonitoredFolder
        from app.extensions import redis_db, scheduler, storage_client
        from app.utils.folder_monitor import create_folder_scheduler

        folders = MonitoredFolder.query.all()
        enabled = []
        for monitored_folder in folders:
            if monitored_folder.enabled:
                enabled.append(monitored_folder)
            else:
                job = scheduler.get_job(monitored_folder.folder)
                if job is not None:
                    scheduler.remove_job(monitored_folder.folder)
        for monitored_folder in enabled:
            create_folder_scheduler(
                monitored_folder,
                servers_cfg=_deep_copy(media_config),
                scheduler=scheduler,
                storage_client=storage_client,
                db=redis_db,
                fetch_mtime_only=bool(
                    self.app.config.get('UPDATE_MTIME_ON_STARTUP', False)
                ),
                fetch_all_mode=bool(self.app.config.get('UPDATE_MTIME_OF_ALL', False)),
            )

    def _apply_hot(self, changed_fields, config):
        if self.app is None:
            return []
        changed = set(changed_fields)
        applied = []

        media_fields = [field for field in changed_fields if field.startswith('media_servers.')]
        if media_fields:
            self.app.config['MEDIA_SERVERS'] = _deep_copy(config['media_servers'])
            self._rebuild_monitor_jobs(config['media_servers'])
            applied.extend(media_fields)

        if 'flask.scheduler.default_interval' in changed:
            interval = _get_path(config, 'flask.scheduler.default_interval')
            self.app.config['DEFAULT_INTERVAL'] = interval
            self.app.config['SCHEDULER_DEFAULT_INTERVAL'] = interval
            applied.append('flask.scheduler.default_interval')

        handler_fields = [
            field
            for field in changed_fields
            if field
            in {
                'flask.filechangehandler.timer_interval',
                'flask.filechangehandler.allowed_exts',
                'flask.filechangehandler.allowed_path_keywords',
            }
        ]
        if handler_fields:
            timer_interval = _get_path(config, 'flask.filechangehandler.timer_interval')
            allowed_exts = _get_path(config, 'flask.filechangehandler.allowed_exts')
            allowed_keywords = _get_path(
                config,
                'flask.filechangehandler.allowed_path_keywords',
            )
            self.app.config['FC_HANDLER_TIMER_INTERVAL'] = timer_interval
            self.app.config['FC_HANDLER_ALLOWED_EXTS'] = _deep_copy(allowed_exts)
            self.app.config['FC_HANDLER_ALLOWED_PATH_KEYWORDS'] = _deep_copy(
                allowed_keywords
            )
            handler = self.app.extensions.get('filechangehandler')
            if handler is not None:
                handler.reconfigure(
                    timer_interval=timer_interval,
                    allowed_exts=allowed_exts,
                    allowed_path_keywords=allowed_keywords,
                )
            applied.extend(handler_fields)

        logging_fields = [field for field in changed_fields if field.startswith('logging.')]
        if logging_fields:
            values = self._logging_effective_values(config, self.app.config)
            configure_logging(**values)
            self.app.config['LOG_LEVEL'] = values['level']
            self.app.config['LOG_RETENTION_DAYS'] = values['retention_days']
            self.app.config['LOG_MAX_ENTRIES'] = values['max_entries']
            self.app.config['LOG_MAX_DB_MB'] = values['max_db_mb']
            applied.extend(logging_fields)

        order = {field: index for index, field in enumerate(ALL_MANAGED_FIELDS)}
        return sorted(set(applied), key=lambda field: order.get(field, len(order)))

    def _operation_result(
        self,
        *,
        changed_fields,
        backup_created,
        warnings,
        config,
        extra=None,
    ):
        pending_fields = self._pending_fields(config)
        result = {
            'applied_hot': [field for field in changed_fields if field in HOT_FIELDS],
            'requires_restart': any(field in RESTART_FIELDS for field in changed_fields),
            'pending_restart': bool(pending_fields),
            'pending_restart_fields': pending_fields,
            'backup_created': backup_created,
            'warnings': warnings,
            'config_snapshot': self._sanitized_config(config),
        }
        if extra:
            result.update(extra)
        return result

    def apply_section(self, section, values, clear_secrets=None):
        with self._lock:
            raw, effective, _ = self._load_state()
            updates, errors = self._prepare_updates(
                section,
                values,
                clear_secrets,
                current=effective,
            )
            candidate_raw, candidate = self._candidate_from_updates(
                raw,
                effective,
                updates,
            )
            _cross_validate(candidate, errors)
            if errors:
                raise ConfigValidationError(errors)

            self._assert_config_writable()
            backup = self._create_auto_backup('save')
            self._atomic_write_config(candidate_raw)

            changed = self._changed_fields(effective, candidate)
            try:
                self._apply_hot(changed, candidate)
            except Exception as exc:
                logger.error('热应用配置失败：fields=%s error_type=%s', changed, type(exc).__name__)
                raise ConfigWriteError('配置已保存，但热应用失败，请检查服务状态后重试') from exc

            warnings = _runtime_warnings(candidate, changed_fields=changed, section=section)
            warnings.extend(_logging_warnings(candidate, changed))
            return self._operation_result(
                changed_fields=changed,
                backup_created=backup,
                warnings=warnings,
                config=candidate,
            )

    def preview_reset_defaults(self, section):
        with self._lock:
            if section not in EDITABLE_SECTIONS:
                raise ConfigValidationError({'section': '不支持的设置分组'})
            _, effective, _ = self._load_state()
            changes = []
            for field in SECTION_FIELDS[section]:
                if field in RESET_PROTECTED_FIELDS:
                    continue
                current = _get_path(effective, field, _MISSING)
                default = _get_path(DEFAULT_CONFIG, field, _MISSING)
                if current != default:
                    changes.append(
                        {
                            'field': field,
                            'current': _deep_copy(current),
                            'default': _deep_copy(default),
                            'requires_restart': field in RESTART_FIELDS,
                        }
                    )
            return {'changes': changes}

    def reset_defaults(self, section, preview=False):
        if preview:
            return self.preview_reset_defaults(section)
        with self._lock:
            if section not in EDITABLE_SECTIONS:
                raise ConfigValidationError({'section': '不支持的设置分组'})
            raw, effective, _ = self._load_state()
            updates = {}
            changes = []
            for field in SECTION_FIELDS[section]:
                if field in RESET_PROTECTED_FIELDS:
                    continue
                current = _get_path(effective, field, _MISSING)
                default = _get_path(DEFAULT_CONFIG, field, _MISSING)
                if current != default:
                    normalized = _normalize_leaf(field, default)
                    updates[field] = normalized
                    changes.append(
                        {
                            'field': field,
                            'current': _deep_copy(current),
                            'default': _deep_copy(normalized),
                            'requires_restart': field in RESTART_FIELDS,
                        }
                    )

            candidate_raw, candidate = self._candidate_from_updates(
                raw,
                effective,
                updates,
            )
            errors = {}
            _cross_validate(candidate, errors)
            if errors:
                raise ConfigValidationError(errors)

            self._assert_config_writable()
            backup = self._create_auto_backup('reset-defaults')
            self._atomic_write_config(candidate_raw)
            changed = self._changed_fields(effective, candidate)
            try:
                self._apply_hot(changed, candidate)
            except Exception as exc:
                logger.error('恢复默认配置后热应用失败：error_type=%s', type(exc).__name__)
                raise ConfigWriteError('默认配置已恢复，但热应用失败，请检查服务状态') from exc

            warnings = _runtime_warnings(candidate, changed_fields=changed, section=section)
            warnings.extend(_logging_warnings(candidate, changed))
            return self._operation_result(
                changed_fields=changed,
                backup_created=backup,
                warnings=warnings,
                config=candidate,
                extra={'changes': changes},
            )

    def create_manual_backup(self, note=''):
        if note is None:
            note = ''
        if not isinstance(note, str):
            raise ConfigValidationError({'note': '备份备注必须是字符串'})
        note = note.strip()
        if len(note) > MAX_BACKUP_NOTE_LENGTH:
            raise ConfigValidationError(
                {'note': f'备份备注不能超过 {MAX_BACKUP_NOTE_LENGTH} 个字符'}
            )
        with self._lock:
            backup_dir = self._ensure_backup_dir()
            name = self._unique_backup_name('manual')
            path = backup_dir / name
            self._atomic_write_bytes(path, self._current_bytes(), 0o600)
            if note:
                notes = self._load_notes()
                notes[name] = note
                self._save_notes(notes)
            backup = self._record_for_backup(name)
            return {
                'backup': backup,
                'backups': self.list_backups(),
            }

    def delete_backup(self, name):
        with self._lock:
            path = self._backup_path(name, must_exist=True)
            try:
                path.unlink()
            except FileNotFoundError as exc:
                raise ConfigNotFoundError('备份不存在') from exc
            except OSError as exc:
                raise ConfigWriteError('删除备份失败，请检查备份目录权限') from exc
            notes = self._load_notes()
            if name in notes:
                notes.pop(name, None)
                self._save_notes(notes)
            return {
                'deleted': name,
                'backups': self.list_backups(),
            }

    def _fully_validate_config(self, raw):
        effective = _deep_merge(DEFAULT_CONFIG, raw)
        normalized_effective = _deep_copy(DEFAULT_CONFIG)
        errors = {}
        for field in ALL_MANAGED_FIELDS:
            value = _get_path(effective, field, _MISSING)
            if field in SENSITIVE_FIELDS:
                if not isinstance(value, str):
                    errors[field] = '必须是字符串'
                    continue
                if value == '<REDACTED>':
                    errors[field] = '脱敏占位符不能用于恢复'
                    continue
                if field in REQUIRED_SECRETS and value == '':
                    errors[field] = '必填凭据不能为空'
                    continue
                normalized = value
            else:
                try:
                    normalized = _normalize_leaf(field, value)
                except ValueError as exc:
                    errors[field] = str(exc)
                    continue
            _set_path(normalized_effective, field, normalized)
        _cross_validate(normalized_effective, errors)
        if errors:
            raise ConfigValidationError(errors)
        restored_raw = _deep_merge({}, raw)
        for field in ALL_MANAGED_FIELDS:
            _set_path(restored_raw, field, _get_path(normalized_effective, field))
        return restored_raw, normalized_effective

    def restore_backup(self, name):
        with self._lock:
            backup_path = self._backup_path(name, must_exist=True)
            self._assert_config_writable()
            backup = self._create_auto_backup('restore', protected=(name,))
            try:
                backup_raw = _read_yaml(backup_path, missing_ok=False)
            except ConfigReadError as exc:
                raise ConfigValidationError({'_file': str(exc)}) from exc
            restored_raw, restored = self._fully_validate_config(backup_raw)

            try:
                _, old_effective, _ = self._load_state()
            except ConfigReadError:
                old_effective = _deep_copy(self._startup_config)
            self._atomic_write_config(restored_raw)
            changed = self._changed_fields(old_effective, restored)
            try:
                self._apply_hot(changed, restored)
            except Exception as exc:
                logger.error('回滚配置后热应用失败：error_type=%s', type(exc).__name__)
                raise ConfigWriteError('备份已恢复，但热应用失败，请检查服务状态') from exc

            warnings = _runtime_warnings(
                restored,
                changed_fields=changed,
                include_all=True,
            )
            warnings.extend(_logging_warnings(restored, changed))
            return self._operation_result(
                changed_fields=changed,
                backup_created=backup,
                warnings=warnings,
                config=restored,
                extra={'restored_from': name},
            )

    def export_yaml(self, *, redacted=True):
        with self._lock:
            _, effective, _ = self._load_state()
            exported = self._sanitized_config(effective) if redacted else _deep_copy(effective)
            if redacted:
                for field in SENSITIVE_FIELDS:
                    _set_path(exported, field, '<REDACTED>')
            return _dump_yaml(exported)


def get_config_service(app):
    path = app.config.get('CONFIG_YAML_PATH')
    if path is None:
        raise ConfigReadError('应用未配置 CONFIG_YAML_PATH')
    service = app.extensions.get('config_service')
    if service is not None and Path(service.config_path) == Path(path).expanduser().absolute():
        return service
    service = ConfigService(app=app, config_path=path)
    app.extensions['config_service'] = service
    return service
