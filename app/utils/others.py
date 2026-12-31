import time


def read_deepvalue(data, *keys):
    """
    :param data: dict
    :param keys: multiple keys
    """
    _data = data
    for k in keys:
        _data = _data.get(k, {})
    return _data


def str2bool(v):
    if isinstance(v, bool):
        return v
    if v is None:
        return False
    normalized = str(v).strip().lower()
    if normalized in {"true", "1", "yes", "on"}:
        return True
    if normalized in {"false", "0", "no", "off", ""}:
        return False
    raise ValueError("Boolean value expected.")


def timestamp_to_datetime(timestamp):
    if timestamp in (None, '', '-'):
        return '-'
    try:
        timestamp = float(timestamp)
    except (TypeError, ValueError):
        return '-'
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(timestamp))
