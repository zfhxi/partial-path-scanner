import redis
from flask_sqlalchemy import SQLAlchemy
from flask_login import LoginManager
from flask_apscheduler import APScheduler
from flask_limiter import Limiter
from flask_limiter.util import get_remote_address

from app.utils import FlaskStorageClientWrapper, FlaskFileChangeHandlerWrapper


class RedisStore:
    """Thin redis-py adapter that keeps extension-style initialization."""

    def __init__(self):
        self._client = None

    def init_app(self, app):
        pool_size = 32 if app.config.get('REDIS_CONNECTION_POOL', True) else 2
        self._client = redis.Redis.from_url(
            app.config['REDIS_URL'],
            decode_responses=True,
            socket_timeout=app.config['REDIS_SOCKET_TIMEOUT'],
            socket_connect_timeout=app.config['REDIS_SOCKET_TIMEOUT'],
            health_check_interval=30,
            max_connections=pool_size,
        )
        app.extensions['redis'] = self

    def __getattr__(self, name):
        if self._client is None:
            raise RuntimeError('RedisStore has not been initialized')
        return getattr(self._client, name)


sqlite_db = SQLAlchemy()
redis_db = RedisStore()
login_manager = LoginManager()
scheduler = APScheduler()
storage_client = FlaskStorageClientWrapper()
fc_handler = FlaskFileChangeHandlerWrapper()
limiter = Limiter(key_func=get_remote_address)
