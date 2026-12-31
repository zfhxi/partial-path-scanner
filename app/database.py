from app.extensions import sqlite_db
from sqlalchemy import inspect, text
from sqlalchemy.exc import OperationalError
from werkzeug.security import check_password_hash, generate_password_hash


class User(sqlite_db.Model):
    __tablename__ = "user"
    id = sqlite_db.Column(sqlite_db.Integer, primary_key=True, autoincrement=True)
    username = sqlite_db.Column(sqlite_db.String(100), nullable=False, unique=True)
    password_hash = sqlite_db.Column(sqlite_db.String(255), nullable=False)

    def __init__(self, username, password, is_active=True):
        self.username = username
        self.set_password(password)
        self.is_active = is_active

    def set_password(self, password):
        self.password_hash = generate_password_hash(password)

    def check_password(self, password) -> bool:
        try:
            return check_password_hash(self.password_hash, password)
        except (TypeError, ValueError):
            return False


class MonitoredFolder(sqlite_db.Model):
    __tablename__ = "monitored_folder"
    folder = sqlite_db.Column(sqlite_db.String(100), primary_key=True)
    alias = sqlite_db.Column(sqlite_db.String(255), nullable=False, default='', server_default='')
    enabled = sqlite_db.Column(sqlite_db.Boolean, default=True)
    blacklist = sqlite_db.Column(sqlite_db.JSON, default=list)
    interval = sqlite_db.Column(sqlite_db.String(100), default='1 day')
    offset = sqlite_db.Column(sqlite_db.Float, default=0)


def ensure_monitored_folder_alias_column(engine):
    """Add alias to existing SQLite databases without requiring a migration tool."""
    inspector = inspect(engine)
    if 'monitored_folder' not in inspector.get_table_names():
        return False
    if any(column['name'] == 'alias' for column in inspector.get_columns('monitored_folder')):
        return False

    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "ALTER TABLE monitored_folder "
                    "ADD COLUMN alias VARCHAR(255) NOT NULL DEFAULT ''"
                )
            )
    except OperationalError:
        inspector = inspect(engine)
        if 'monitored_folder' in inspector.get_table_names() and any(
            column['name'] == 'alias' for column in inspector.get_columns('monitored_folder')
        ):
            return False
        raise
    return True
