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


def timestamp_to_file_datetime(timestamp):
    """Return compact and full display strings for file browser times."""
    if timestamp in (None, '', '-'):
        return '-', '-'
    try:
        timestamp = float(timestamp)
        if timestamp == 0:
            return '-', '-'
        local_time = time.localtime(timestamp)
    except (TypeError, ValueError, OverflowError, OSError):
        return '-', '-'
    return (
        time.strftime("%y/%m/%d %H:%M", local_time),
        time.strftime("%Y-%m-%d %H:%M:%S", local_time),
    )
