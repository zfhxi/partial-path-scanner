import os
import sys
from flask import Flask
from app.models import LoginUser
from app.extensions import redis_db, sqlite_db, login_manager, scheduler, storage_client, fc_handler, limiter
from app.views import auth_bp, monitor_bp, files_bp, index_bp, logs_bp
from app.views.settings import settings_bp
from app.database import MonitoredFolder, User, ensure_monitored_folder_alias_column
from app.utils import folder_scan, create_folder_scheduler, getLogger, setLogger
from app.utils.logger import configure_logging, get_log_store
from celery import Celery, Task
from celery.signals import after_setup_logger, after_setup_task_logger
from app.config import DevConfig, ProductionConfig
from app.utils.config_service import ConfigService, service_status_context

FLASK_DEBUG = os.getenv('FLASK_DEBUG', '0') == '1'
if FLASK_DEBUG:
    cfg = DevConfig()
else:
    cfg = ProductionConfig()

configure_logging(
    level=cfg.LOG_LEVEL,
    retention_days=cfg.LOG_RETENTION_DAYS,
    max_entries=cfg.LOG_MAX_ENTRIES,
    max_db_mb=cfg.LOG_MAX_DB_MB,
    db_path=cfg.LOG_DB_PATH,
)
logger = getLogger("app_init")

CELERY_WORKER = (
    os.getenv('CELERY_WORKER', '0') == '1'
    or 'celery' in os.path.basename(sys.argv[0]).lower()
)


def create_app():
    flask_app = Flask(
        __name__,
        template_folder=os.path.join(cfg.APP_DIR, 'templates'),
        static_folder=os.path.join(cfg.APP_DIR, 'static'),
    )
    flask_app.config.from_object(cfg)
    flask_app.json.ensure_ascii = False
    flask_app.extensions['log_store'] = get_log_store()
    flask_app.extensions['config_service'] = ConfigService(
        flask_app,
        flask_app.config['CONFIG_YAML_PATH'],
    )

    @flask_app.context_processor
    def inject_service_status():
        return service_status_context(flask_app)

    register_extensions(flask_app)
    register_blueprints(flask_app)

    celery_app = celery_init_app(flask_app)

    if not CELERY_WORKER:
        with flask_app.app_context():
            sync_default_user(flask_app)
            init_launch(flask_app)

    logger.info(">>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>")
    logger.warning("程序启动中......")
    logger.info("<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<<")
    return flask_app, celery_app


def register_extensions(app):
    login_manager.init_app(app)
    login_manager.login_view = 'auth.login'

    sqlite_db.init_app(app)
    with app.app_context():
        sqlite_db.create_all()
        ensure_monitored_folder_alias_column(sqlite_db.engine)
    redis_db.init_app(app)

    if not CELERY_WORKER:
        scheduler.init_app(app)
        scheduler.start()
    storage_client.init_app(app)
    fc_handler.init_app(app)
    limiter.init_app(app)


def register_blueprints(app):
    app.register_blueprint(auth_bp)
    app.register_blueprint(monitor_bp)
    app.register_blueprint(files_bp)
    app.register_blueprint(index_bp)
    app.register_blueprint(logs_bp)
    app.register_blueprint(settings_bp)


def sync_default_user(app):
    username = app.config['FLASK_USERNAME']
    password = app.config['FLASK_PASSWORD']
    changed = False
    for stale_user in User.query.filter(User.username != username).all():
        sqlite_db.session.delete(stale_user)
        changed = True

    user = User.query.filter_by(username=username).first()
    if user is None:
        sqlite_db.session.add(User(username=username, password=password))
        changed = True
    elif not user.check_password(password):
        user.set_password(password)
        changed = True

    if changed:
        sqlite_db.session.commit()


def init_launch(app):
    fetch_mtime_only = app.config['UPDATE_MTIME_ON_STARTUP']
    fetch_all_mode = app.config['UPDATE_MTIME_OF_ALL']
    monitored_folders = MonitoredFolder.query.all()
    if fetch_mtime_only and not fetch_all_mode:
        logger.warning("正在获取缺失的目录mtime...")
    elif fetch_mtime_only and fetch_all_mode:
        logger.warning("正在刷新所有目录的mtime...")
    servers_cfg = app.config['MEDIA_SERVERS']
    for _monitor in monitored_folders:
        if fetch_mtime_only:
            folder_scan(
                _monitor.folder,
                _monitor.blacklist,
                servers_cfg=servers_cfg,
                storage_client=storage_client,
                db=redis_db,
                fetch_mtime_only=fetch_mtime_only,
                fetch_all_mode=fetch_all_mode,
            )
        create_folder_scheduler(
            _monitor,
            servers_cfg=servers_cfg,
            scheduler=scheduler,
            storage_client=storage_client,
            db=redis_db,
            fetch_mtime_only=fetch_mtime_only,
            fetch_all_mode=fetch_all_mode,
        )


@login_manager.user_loader
def load_user(user_id):
    return LoginUser(user_id)


def celery_init_app(app: Flask) -> Celery:
    class FlaskTask(Task):
        def __call__(self, *args: object, **kwargs: object) -> object:
            with app.app_context():
                return self.run(*args, **kwargs)

    celery_app = Celery(app.name, task_cls=FlaskTask)
    celery_app.conf.update(app.config["CELERY"])
    celery_app.conf.update(
        broker_transport_options={
            'max_retries': 5,
            'interval_start': 0,
            'interval_step': 10,
            'interval_max': 30,
        },
    )
    celery_app.autodiscover_tasks()
    celery_app.set_default()
    app.extensions["celery"] = celery_app
    return celery_app


@after_setup_logger.connect
def setup_loggers(logger, *args, **kwargs):
    logger = setLogger(logger, name="celery")
    logger.setLevel(cfg.LOG_LEVEL)


@after_setup_task_logger.connect
def setup_task_loggers(logger, *args, **kwargs):
    logger = setLogger(logger, name="celery")
    logger.setLevel(cfg.LOG_LEVEL)


app, celery_app = create_app()
