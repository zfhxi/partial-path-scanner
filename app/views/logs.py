import os

from flask import Blueprint, abort, current_app, jsonify, redirect, render_template, request, send_file, url_for
from flask_login import login_required

logs_bp = Blueprint('logs', __name__, url_prefix='/logs')

INITIAL_TAIL_BYTES = 512 * 1024
MAX_READ_BYTES = 1024 * 1024


def _log_path():
    return os.path.join(current_app.config['LOG_DIR'], 'app.log')


def _read_log(offset_value):
    path = _log_path()
    try:
        size = os.path.getsize(path)
    except OSError:
        return '', 0, True

    reset = offset_value is None
    try:
        offset = 0 if reset else max(0, int(offset_value))
    except (TypeError, ValueError):
        reset = True
        offset = 0

    if reset or offset > size:
        reset = True
        start = max(0, size - INITIAL_TAIL_BYTES)
    else:
        start = offset

    with open(path, 'rb') as log_file:
        log_file.seek(start)
        data = log_file.read(MAX_READ_BYTES)

    skipped = 0
    if reset and start > 0:
        first_newline = data.find(b'\n')
        if first_newline >= 0:
            skipped = first_newline + 1
            data = data[skipped:]

    if start + skipped + len(data) < size:
        last_newline = data.rfind(b'\n')
        if last_newline >= 0:
            data = data[: last_newline + 1]

    next_offset = start + skipped + len(data)
    return data.decode('utf-8', errors='replace'), next_offset, reset


def render_logs_page():
    return render_template('logs/logs.html', sidebar_active='logs')


@logs_bp.route('/', methods=['GET'])
def logs_index():
    return redirect(url_for('index_bp.index', page='logs'), code=302)


@logs_bp.route('/content/', methods=['GET'])
@login_required
def logs_content():
    content, next_offset, reset = _read_log(request.args.get('offset'))
    return jsonify({'content': content, 'next_offset': next_offset, 'reset': reset})


@logs_bp.route('/download/', methods=['GET'])
@login_required
def logs_download():
    path = _log_path()
    if not os.path.isfile(path):
        abort(404)
    return send_file(path, as_attachment=True, download_name='app.log', mimetype='text/plain')
