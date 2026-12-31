from app.extensions import sqlite_db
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
    enabled = sqlite_db.Column(sqlite_db.Boolean, default=True)
    blacklist = sqlite_db.Column(sqlite_db.JSON, default=list)
    interval = sqlite_db.Column(sqlite_db.String(100), default='1 day')
    offset = sqlite_db.Column(sqlite_db.Float, default=0)
