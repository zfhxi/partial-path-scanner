import json
import math
from datetime import datetime

from flask import Blueprint, Response, jsonify, redirect, render_template, request, stream_with_context, url_for
from flask_login import login_required

from app.utils.log_store import VALID_LEVELS, format_entry_times, validate_source
from app.utils.logger import getLogger, get_log_store


logger = getLogger(__name__)
logs_bp = Blueprint('logs', __name__, url_prefix='/logs')

RELATIVE_WINDOWS = {
    '15m': 15 * 60,
    '1h': 60 * 60,
    '6h': 6 * 60 * 60,
    '24h': 24 * 60 * 60,
    '7d': 7 * 24 * 60 * 60,
}


def _success(data, message='操作成功'):
    return jsonify({'status': 'success', 'message': message, 'data': data})


def _error(message, status_code=400):
    return (
        jsonify({'status': 'error', 'message': str(message), 'data': {}}),
        status_code,
    )


def _parse_levels(raw_value):
    if raw_value is None or not raw_value.strip():
        return None
    levels = []
    for item in raw_value.split(','):
        value = item.strip().upper()
        if not value or value not in VALID_LEVELS:
            raise ValueError(f'levels 包含无效级别：{item.strip() or value}')
        if value not in levels:
            levels.append(value)
    return levels


def _parse_source(raw_value):
    if raw_value is None or not raw_value.strip() or raw_value.strip().lower() == 'all':
        return 'all'
    return validate_source(raw_value)


def _parse_integer(raw_value, name, minimum=0, maximum=None):
    if raw_value is None:
        return None
    value = raw_value.strip()
    if not value:
        raise ValueError(f'{name} 必须是整数')
    try:
        parsed = int(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(f'{name} 必须是整数') from exc
    if parsed < minimum:
        raise ValueError(f'{name} 不能小于 {minimum}')
    if maximum is not None and parsed > maximum:
        raise ValueError(f'{name} 不能大于 {maximum}')
    return parsed


def _parse_since(raw_value, store):
    if raw_value is None or not raw_value.strip():
        return None
    value = raw_value.strip()
    if value in RELATIVE_WINDOWS:
        return store.now() - RELATIVE_WINDOWS[value]

    try:
        timestamp = float(value)
    except (TypeError, ValueError, OverflowError):
        timestamp = None
    if timestamp is not None:
        if not math.isfinite(timestamp) or timestamp < 0:
            raise ValueError('since 时间戳必须是非负有限数字')
        return timestamp

    normalized = value.replace('Z', '+00:00') if value.endswith('Z') else value
    try:
        parsed = datetime.fromisoformat(normalized)
        return float(parsed.timestamp())
    except (TypeError, ValueError, OverflowError, OSError) as exc:
        raise ValueError('since 必须为 15m、1h、6h、24h、7d、Unix 秒或 ISO-8601 时间') from exc


def _entry_filters(args, store):
    return {
        'levels': _parse_levels(args.get('levels')),
        'source': _parse_source(args.get('source')),
        'module': args.get('module') or None,
        'q': args.get('q') or None,
        'since_ts': _parse_since(args.get('since'), store),
    }


def _serialize_entry(entry):
    short_time, full_time = format_entry_times(entry['ts'])
    return {
        'id': int(entry['id']),
        'ts': float(entry['ts']),
        'time': short_time,
        'full_time': full_time,
        'level': entry['level'],
        'source': entry['source'],
        'logger': entry['logger_name'],
        'module': entry['module'],
        'pid': int(entry['pid']),
        'message': entry['message'],
        'exception': entry['exception'],
    }


def _format_entry_text(entry):
    _short_time, full_time = format_entry_times(entry['ts'])
    line = (
        f"[{entry['level']}] [{full_time}] [{entry['source']}] "
        f"[{entry['module']}] [{entry['logger_name']}] pid={entry['pid']} "
        f"{entry['message']}"
    )
    if entry['exception']:
        line = f"{line}\n{entry['exception']}"
    return line


def _export_chunks(store, filters, output_format):
    try:
        for entry in store.iter_entries(**filters):
            if output_format == 'jsonl':
                line = json.dumps(_serialize_entry(entry), ensure_ascii=False, separators=(',', ':'))
            else:
                line = _format_entry_text(entry)
            yield f'{line}\n'.encode('utf-8')
    except Exception:
        logger.exception('日志导出过程中断')


def render_logs_page():
    return render_template('logs/logs.html', sidebar_active='logs')


@logs_bp.route('/', methods=['GET'])
def logs_index():
    return redirect(url_for('index_bp.index', page='logs'), code=302)


@logs_bp.route('/entries/', methods=['GET'])
@login_required
def logs_entries():
    try:
        store = get_log_store()
        filters = _entry_filters(request.args, store)
        before_id = _parse_integer(request.args.get('before_id'), 'before_id', minimum=0)
        after_id = _parse_integer(request.args.get('after_id'), 'after_id', minimum=0)
        if before_id is not None and after_id is not None:
            raise ValueError('before_id 与 after_id 不能同时使用')
        limit_value = request.args.get('limit')
        limit = 200 if limit_value is None else _parse_integer(limit_value, 'limit', 1, 500)
        result = store.query_entries(
            before_id=before_id,
            after_id=after_id,
            limit=limit,
            **filters,
        )
        data = {
            'entries': [_serialize_entry(entry) for entry in result['entries']],
            'has_more_before': bool(result['has_more_before']),
            'oldest_id': result['oldest_id'],
            'newest_id': result['newest_id'],
            'latest_global_id': int(result['latest_global_id']),
            'matched_total': int(result['matched_total']),
        }
        return _success(data, '日志查询成功')
    except ValueError as exc:
        return _error(exc, 400)
    except Exception:
        logger.exception('日志查询失败')
        return _error('日志查询失败', 500)


@logs_bp.route('/meta/', methods=['GET'])
@login_required
def logs_meta():
    try:
        data = get_log_store().get_meta()
        return _success(data, '日志元信息获取成功')
    except Exception:
        logger.exception('日志元信息获取失败')
        return _error('日志元信息获取失败', 500)


@logs_bp.route('/clear/', methods=['POST'])
@login_required
def logs_clear():
    try:
        raw_body = request.get_data(cache=True)
        if raw_body and raw_body.strip():
            payload = request.get_json(silent=True)
            if not isinstance(payload, dict):
                raise ValueError('请求体必须是 JSON 对象')
        else:
            payload = {}

        if 'source' not in payload or payload.get('source') is None:
            source = 'all'
        else:
            candidate = payload.get('source')
            if not isinstance(candidate, str):
                raise ValueError('source 必须是 all、web、celery、scheduler 或 system')
            source = (
                'all'
                if candidate.strip().lower() == 'all'
                else validate_source(candidate)
            )
        data = get_log_store().clear(source)
        return _success(data, '日志清空成功')
    except ValueError as exc:
        return _error(exc, 400)
    except Exception:
        logger.exception('日志清空失败')
        return _error('日志清空失败', 500)


@logs_bp.route('/download/', methods=['GET'])
@login_required
def logs_download():
    try:
        store = get_log_store()
        filters = _entry_filters(request.args, store)
        output_format = (request.args.get('format') or 'text').strip().lower()
        if output_format not in ('text', 'jsonl'):
            raise ValueError('format 必须是 text 或 jsonl')
    except ValueError as exc:
        return _error(exc, 400)
    except Exception:
        logger.exception('日志导出参数解析失败')
        return _error('日志导出失败', 500)

    timestamp = datetime.now().strftime('%Y%m%d-%H%M%S')
    extension = 'jsonl' if output_format == 'jsonl' else 'log'
    filename = f'pps-logs-{timestamp}.{extension}'
    content_type = (
        'application/x-ndjson; charset=utf-8'
        if output_format == 'jsonl'
        else 'text/plain; charset=utf-8'
    )
    response = Response(
        stream_with_context(_export_chunks(store, filters, output_format)),
        content_type=content_type,
    )
    response.headers['Content-Disposition'] = f'attachment; filename="{filename}"'
    return response


@logs_bp.route('/content/', methods=['GET'])
@login_required
def logs_content():
    try:
        store = get_log_store()
        raw_offset = request.args.get('offset')
        reset = raw_offset is None or not raw_offset.strip()
        offset = 0 if reset else _parse_integer(raw_offset, 'offset', 0)
        if reset:
            result = store.query_entries(limit=200)
        else:
            result = store.query_entries(after_id=offset, limit=200)
        content = '\n'.join(_format_entry_text(entry) for entry in result['entries'])
        next_offset = result['newest_id'] if result['newest_id'] is not None else offset
        return jsonify(
            {
                'content': content,
                'next_offset': int(next_offset),
                'reset': bool(reset),
            }
        )
    except ValueError as exc:
        return _error(exc, 400)
    except Exception:
        logger.exception('兼容日志内容读取失败')
        return _error('日志内容读取失败', 500)
