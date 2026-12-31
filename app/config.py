import os
from datetime import timedelta

from app.utils import YAMLLoader, read_deepvalue, str2bool


app_dir = os.path.dirname(os.path.abspath(__file__))
config_dir = os.path.join(app_dir, '../config/')
log_dir = os.path.join(app_dir, '../log/')

LOG_LEVELS = ('DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL')


def _logging_value(logging_config, key, env_name, default):
    if env_name in os.environ:
        return os.environ[env_name]
    return logging_config.get(key, default)


def _logging_integer(value, name, minimum):
    if isinstance(value, bool):
        raise ValueError(f'logging.{name} 必须是整数')
    if isinstance(value, float) and not value.is_integer():
        raise ValueError(f'logging.{name} 必须是整数')
    try:
        result = int(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(f'logging.{name} 必须是整数') from exc
    if result < minimum:
        raise ValueError(f'logging.{name} 不能小于 {minimum}')
    return result


class BaseConfig(object):
    def __init__(self, yaml_path=None):
        self.APP_DIR = app_dir
        self.LOG_DIR = log_dir
        self.CONFIG_YAML_PATH = os.path.abspath(
            yaml_path if yaml_path is not None else os.path.join(config_dir, 'config.yaml')
        )
        self.CONFIG_DIR = os.path.dirname(self.CONFIG_YAML_PATH)
        YAML_LOADER = YAMLLoader(self.CONFIG_YAML_PATH)
        self._config = YAML_LOADER.get()
        # 配置加载
        self.DEBUG = False
        self.TESTING = False
        logging_config = self._config.get('logging') or {}
        if not isinstance(logging_config, dict):
            raise ValueError('logging 配置必须是映射')
        log_level = _logging_value(logging_config, 'level', 'LOG_LEVEL', 'INFO')
        self.LOG_LEVEL = str(log_level).strip().upper()
        if self.LOG_LEVEL not in LOG_LEVELS:
            raise ValueError(f'logging.level 必须是 {"、".join(LOG_LEVELS)} 之一')
        self.LOG_RETENTION_DAYS = _logging_integer(
            _logging_value(logging_config, 'retention_days', 'LOG_RETENTION_DAYS', 7),
            'retention_days',
            1,
        )
        self.LOG_MAX_ENTRIES = _logging_integer(
            _logging_value(logging_config, 'max_entries', 'LOG_MAX_ENTRIES', 20000),
            'max_entries',
            100,
        )
        self.LOG_MAX_DB_MB = _logging_integer(
            _logging_value(logging_config, 'max_db_mb', 'LOG_MAX_DB_MB', 10),
            'max_db_mb',
            1,
        )
        self.LOG_DB_PATH = os.path.join(self.LOG_DIR, 'logs.db')

        self.FLASK_HOST = read_deepvalue(self._config, 'flask', 'host')
        self.FLASK_PORT = int(read_deepvalue(self._config, 'flask', 'port'))
        self.SECRET_KEY = read_deepvalue(self._config, 'flask', 'secret_key')
        self.FLASK_USERNAME = read_deepvalue(self._config, 'flask', 'username')
        self.FLASK_PASSWORD = read_deepvalue(self._config, 'flask', 'password')
        self.PERMANENT_SESSION_LIFETIME = timedelta(days=7)
        self.SESSION_COOKIE_HTTPONLY = True
        self.SESSION_COOKIE_SAMESITE = 'Lax'
        self.MAX_CONTENT_LENGTH = 1024 * 1024
        # 数据库
        # Redis
        redis_host = read_deepvalue(self._config, 'databases', 'redis', 'host')
        redis_port = read_deepvalue(self._config, 'databases', 'redis', 'port')
        redis_username = read_deepvalue(self._config, 'databases', 'redis', 'username')
        redis_password = read_deepvalue(self._config, 'databases', 'redis', 'password')
        redis_db = read_deepvalue(self._config, 'databases', 'redis', 'db')
        self.REDIS_URL = f'redis://{redis_username}:{redis_password}@{redis_host}:{redis_port}/{redis_db}'
        self.REDIS_SOCKET_TIMEOUT = int(read_deepvalue(self._config, 'databases', 'redis', 'socket_timeout'))
        redis_cfg = read_deepvalue(self._config, 'databases', 'redis')
        self.REDIS_CONNECTION_POOL = str2bool(redis_cfg.get('pool_enabled', True))
        self.RATELIMIT_STORAGE_URI = os.getenv('RATELIMIT_STORAGE_URI', self.REDIS_URL)
        # Celery
        celery_broker_db = read_deepvalue(self._config, 'databases', 'redis', 'celery_broker_db')
        celery_result_db = read_deepvalue(self._config, 'databases', 'redis', 'celery_result_db')
        celery_worker_concurrency = max(
            0, int(read_deepvalue(self._config, 'databases', 'redis', 'celery_worker_concurrency') or 0)
        )
        self.CELERY_BROKER_URL = (
            f'redis://{redis_username}:{redis_password}@{redis_host}:{redis_port}/{celery_broker_db}'
        )
        self.CELERY_RESULT_BACKEND = (
            f'redis://{redis_username}:{redis_password}@{redis_host}:{redis_port}/{celery_result_db}'
        )
        self.CELERY = dict(
            broker_url=self.CELERY_BROKER_URL,
            result_backend=self.CELERY_RESULT_BACKEND,
            broker_connection_retry_on_startup=True,
            task_ignore_result=False,
            task_track_started=True,
            worker_concurrency=None if celery_worker_concurrency == 0 else celery_worker_concurrency,
            worker_pool_restarts=True,
            broker_heartbeat=10,
            broker_connection_timeout=15,
            broker_connection_retry=True,
            broker_connection_max_retries=200,
            worker_cancel_long_running_tasks_on_connection_loss=True,
            result_backend_always_retry=True,
            redis_backend_health_check_interval=10,
            timezone=read_deepvalue(self._config, 'flask', 'scheduler', 'timezone'),
        )
        # SQLAlchemy
        self.SQLALCHEMY_DATABASE_URI = "sqlite:///" + os.path.join(
            self.CONFIG_DIR, read_deepvalue(self._config, 'databases', 'sqlite', 'path')
        )
        self.SQLALCHEMY_TRACK_MODIFICATIONS = False  # 如果设置True,会消耗额外内存空间，它用于追踪对象修改并发送信号
        self.SQLALCHEMY_ECHO = False  # 调试设置为True
        self.SQLALCHEMY_POOL_TIMEOUT = int(read_deepvalue(self._config, 'databases', 'sqlite', 'pool_timeout'))
        self.SQLALCHEMY_POOL_SIZE = int(read_deepvalue(self._config, 'databases', 'sqlite', 'pool_size'))
        # 调度器
        self.SCHEDULER_TIMEZONE = read_deepvalue(self._config, 'flask', 'scheduler', 'timezone')
        # 不暴露 APScheduler 自带的 HTTP 管理接口。
        self.SCHEDULER_API_ENABLED = False
        self.SCHEDULER_DEFAULT_INTERVAL = read_deepvalue(self._config, 'flask', 'scheduler', 'default_interval')
        # 文件存储
        storage_providers = read_deepvalue(self._config, 'storage_providers')
        self.STORAGE_PROVIDER = storage_providers.get('provider', None)
        if self.STORAGE_PROVIDER is None:
            raise ValueError('请设置 storage_providers.provider')
        self.STORAGE_HOST = read_deepvalue(storage_providers, self.STORAGE_PROVIDER, 'host')
        self.STORAGE_USERNAME = read_deepvalue(storage_providers, self.STORAGE_PROVIDER, 'username')
        self.STORAGE_PASSWORD = read_deepvalue(storage_providers, self.STORAGE_PROVIDER, 'password')
        provider_config = storage_providers.get(self.STORAGE_PROVIDER)
        storage_timeout = (
            provider_config.get('timeout', 15)
            if isinstance(provider_config, dict)
            else 15
        )
        self.STORAGE_TIMEOUT = float(storage_timeout)
        if self.STORAGE_TIMEOUT <= 0:
            raise ValueError('storage_providers.<provider>.timeout 必须大于 0')
        self.MEDIA_SERVERS = read_deepvalue(self._config, 'media_servers')
        self.UPDATE_MTIME_ON_STARTUP = str2bool(os.getenv('UPDATE_MTIME_ON_STARTUP', 'False'))
        self.UPDATE_MTIME_OF_ALL = str2bool(os.getenv('UPDATE_MTIME_OF_ALL', 'False'))
        # 文件变更处理器的配置
        fc_cfg = read_deepvalue(self._config, 'flask', 'filechangehandler')
        self.FC_HANDLER_ALLOWED_EXTS = fc_cfg.get('allowed_exts', [])
        self.FC_HANDLER_ALLOWED_PATH_KEYWORDS = fc_cfg.get('allowed_path_keywords', [])
        self.FC_HANDLER_TIMER_INTERVAL = fc_cfg.get('timer_interval', 10)
        self.FC_HANDLER_SYNC_OTHER_DEVICE_ENABLED = str2bool(
            fc_cfg.get('sync_other_device_enabled', False)
        )
        self.FC_HANDLER_SYNC_OTHER_DEVICE_URL = fc_cfg.get('sync_other_device_url', '')


class DevConfig(BaseConfig):
    def __init__(self, yaml_path=None):
        super().__init__(
            yaml_path if yaml_path is not None else os.path.join(config_dir, 'config_dev.yaml')
        )
        self.DEBUG = True
        self.ENV = 'development'
        self.ASSETS_DEBUG = True
        self.WTF_CSRF_ENABLED = False


class ProductionConfig(BaseConfig):
    """生产环境"""

    def __init__(self, yaml_path=None):
        super().__init__(yaml_path)
        self.ENV = 'production'
