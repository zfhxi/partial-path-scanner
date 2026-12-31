FROM python:3.12-alpine

ENV LANG="C.UTF-8" \
    TZ="Asia/Shanghai" \
    FLASK_DEBUG=0

WORKDIR /app

COPY requirements.txt /tmp/requirements.txt
RUN apk add --no-cache logrotate \
    && pip install --no-cache-dir -r /tmp/requirements.txt \
    && mkdir -p /app/config /app/template /app/log

COPY template/logrotate.conf /etc/logrotate.d/partialpathscanner
COPY template/config.yaml /app/template/config.yaml
COPY template/supervisord.conf /etc/supervisord.conf
COPY entrypoint /app/entrypoint
COPY app /app/app
COPY run.py /app/run.py
RUN chmod +x /app/entrypoint \
    && chmod 644 /etc/logrotate.d/partialpathscanner

ENTRYPOINT ["/bin/sh", "/app/entrypoint"]
