from .others import str2bool
from .pytimeparse import timeparse


class ValidationError(ValueError):
    pass


def _payload_dict(payload):
    if not isinstance(payload, dict):
        raise ValidationError('请求体必须是 JSON 对象')
    return payload


def _folder(payload, key='folder'):
    value = payload.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f'{key} 不能为空')
    value = value.strip()
    if value != '/' and value.endswith('/'):
        value = value.rstrip('/')
    return value


def _alias(payload):
    value = payload.get('alias', '')
    if value is None:
        return ''
    if not isinstance(value, str):
        raise ValidationError('alias 必须是字符串')
    return value.strip()


def _enabled(payload, default=True):
    value = payload.get('enabled', default)
    try:
        return str2bool(value)
    except (TypeError, ValueError) as exc:
        raise ValidationError('enabled 必须是布尔值') from exc


def _interval(payload, default='1 day'):
    value = payload.get('interval', default)
    if not isinstance(value, str) or not value.strip():
        raise ValidationError('interval 不能为空')
    value = value.strip()
    seconds = timeparse(value)
    if seconds is None or seconds <= 0:
        raise ValidationError('interval 格式无效，例如 30m、12h、1d')
    return value, seconds


def _offset(payload, default=0.0):
    value = payload.get('offset', default)
    try:
        offset = float(value)
    except (TypeError, ValueError) as exc:
        raise ValidationError('offset 必须是数字') from exc
    if offset < 0:
        raise ValidationError('offset 不能小于 0')
    return offset


def _blacklist(payload):
    value = payload.get('blacklist', [])
    if value is None:
        return []
    if isinstance(value, str):
        items = value.replace('，', ',').split(',')
    elif isinstance(value, (list, tuple)):
        items = value
    else:
        raise ValidationError('blacklist 必须是字符串或字符串数组')

    result = []
    for item in items:
        if not isinstance(item, str):
            raise ValidationError('blacklist 中的每一项都必须是字符串')
        item = item.strip()
        if item and item not in result:
            result.append(item)
    return result


def _strategy(payload, allowed, default, field_name='mtime_update_strategy'):
    value = payload.get(field_name, default)
    if value not in allowed:
        raise ValidationError(f'{field_name} 必须是 {", ".join(sorted(allowed))} 之一')
    return value


def validate_folder_payload(payload, *, include_new_folder=False):
    payload = _payload_dict(payload)
    folder = _folder(payload)
    interval, interval_seconds = _interval(payload)
    result = {
        'folder': folder,
        'alias': _alias(payload),
        'enabled': _enabled(payload),
        'interval': interval,
        'interval_seconds': interval_seconds,
        'offset': _offset(payload),
        'blacklist': _blacklist(payload),
        'mtime_update_strategy': _strategy(payload, {'disabled', 'partial', 'full'}, 'disabled'),
    }
    if include_new_folder:
        result['new_folder'] = _folder(payload, 'new_folder') if 'new_folder' in payload else folder
    return result


def validate_folder_status_payload(payload):
    payload = _payload_dict(payload)
    return {'folder': _folder(payload), 'enabled': _enabled(payload)}


def validate_folder_only_payload(payload):
    payload = _payload_dict(payload)
    return {'folder': _folder(payload)}


def validate_scan_payload(payload):
    payload = _payload_dict(payload)
    try:
        force = str2bool(payload.get('force', False))
    except (TypeError, ValueError) as exc:
        raise ValidationError('force 必须是布尔值') from exc
    return {'folder': _folder(payload), 'force': force}


def validate_mtime_payload(payload):
    payload = _payload_dict(payload)
    return {
        'folder': _folder(payload),
        'mtime_update_strategy': _strategy(payload, {'partial', 'full', 'reset'}, 'partial'),
    }
