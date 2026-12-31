from flask import jsonify


def api_error(message, status=400):
    return jsonify(status='error', message=message), status


def api_success(message, status=200, **payload):
    return jsonify(status='success', message=message, **payload), status
