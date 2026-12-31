from clouddrive import CloudDriveClient, CloudDriveFileSystem
from openlist import OpenlistClient, OpenlistFileSystem
import json
import os
from threading import RLock, Timer

import urllib3

from .logger import getLogger

logger = getLogger(__name__)


class FlaskStorageClientWrapper:
    def __init__(self, app=None):
        self.app = app
        if app is not None:
            self.init_app(app)

    def connect_fs(self):
        if self.provider == 'clouddrive2':
            self.client = CloudDriveClient(self.host, self.username, self.password)
            self.fs = CloudDriveFileSystem(self.client)
        elif self.provider == 'openlist':
            self.client = OpenlistClient(self.host, self.username, self.password)
            self.fs = OpenlistFileSystem(self.client)
        else:
            raise NotImplementedError(f"The function connect_fs not implemented for provider {self.provider}")
        logger.info(f"已连接到{self.provider}[{self.host}]！")

    def init_app(self, app):
        self.provider = app.config['STORAGE_PROVIDER']
        self.host = app.config['STORAGE_HOST']
        self.username = app.config['STORAGE_USERNAME']
        self.password = app.config['STORAGE_PASSWORD']
        self.connect_fs()
        app.extensions['storage_client'] = self

    def _call(self, method, *args, **kwargs):
        try:
            return getattr(self.fs, method)(*args, **kwargs)
        except OSError as exc:
            if "Failed to connect to remote host" in str(exc):
                self.connect_fs()
                return getattr(self.fs, method)(*args, **kwargs)
            raise

    def attr(self, *args, **kwargs):
        return self._call('attr', *args, **kwargs)

    def is_dir(self, *args, **kwargs):
        metadata = self.attr(*args, **kwargs)
        if self.provider == 'clouddrive2':
            return bool(metadata.get('isDirectory', False))
        if self.provider == 'openlist':
            return bool(metadata.get('is_dir', False))
        raise NotImplementedError(f"The function is_dir not implemented for provider {self.provider}")

    def get_mtime(self, *args, **kwargs):
        value = self.attr(*args, **kwargs).get('mtime')
        return str(value) if value is not None else '0'

    def walk_attr(self, *args, **kwargs):
        return self._call('walk_attr', *args, **kwargs)

    def listdir_attr(self, *args, **kwargs):
        return self._call('listdir_attr', *args, **kwargs)

    def exists(self, *args, **kwargs):
        return self._call('exists', *args, **kwargs)


# cd2 webhook变动处理
# refer to https://github.com/tanlidoushen/CloudDriveAlistEmbyScripts/blob/main/webhook_strm/webhook%E7%9B%91%E6%8E%A7-strm.py
class FlaskFileChangeHandlerWrapper:
    def __init__(self, app=None):
        self.app = app
        if app is not None:
            self.init_app(app)

    def init_app(self, app):
        self.init_handler(app)
        app.extensions['filechangehandler'] = self

    def init_handler(self, app):
        self.wait_time = int(app.config['FC_HANDLER_TIMER_INTERVAL'])
        self.dest_filepool = []
        self.src_filepool = []
        self.dest_timer = None
        self.src_timer = None
        self._lock = RLock()

        self.allowed_extensions = {str(ext).lower() for ext in app.config['FC_HANDLER_ALLOWED_EXTS']}
        self.allowed_keywords = app.config['FC_HANDLER_ALLOWED_PATH_KEYWORDS']
        self.sync_other_device_enabled = app.config['FC_HANDLER_SYNC_OTHER_DEVICE_ENABLED']
        self.http = None
        if self.sync_other_device_enabled:
            self.sync_other_device_url = app.config['FC_HANDLER_SYNC_OTHER_DEVICE_URL']
            self.sync_other_device_headers = {"Content-Type": "application/json; charset=UTF-8"}
            self.http = urllib3.PoolManager(timeout=urllib3.Timeout(connect=5, read=15))

    def reset_dest_timer(self, _func):
        with self._lock:
            if self.dest_timer:
                self.dest_timer.cancel()
            self.dest_timer = Timer(self.wait_time, self._drain_pool, ('dest', _func))
            self.dest_timer.daemon = True
            self.dest_timer.start()

    def reset_src_timer(self, _func):
        with self._lock:
            if self.src_timer:
                self.src_timer.cancel()
            self.src_timer = Timer(self.wait_time, self._drain_pool, ('src', _func))
            self.src_timer.daemon = True
            self.src_timer.start()

    def add_change(self, path, _func, src_file_flag=False, is_directory=False):
        if not self._is_valid_file(path, is_directory=is_directory):
            return

        with self._lock:
            if src_file_flag:
                if path not in self.src_filepool:
                    self.src_filepool.append(path)
                self.reset_src_timer(_func)
            else:
                if path not in self.dest_filepool:
                    self.dest_filepool.append(path)
                self.reset_dest_timer(_func)

    def _drain_pool(self, pool_name, _func):
        with self._lock:
            if pool_name == 'src':
                paths = list(self.src_filepool)
                self.src_filepool.clear()
                self.src_timer = None
            else:
                paths = list(self.dest_filepool)
                self.dest_filepool.clear()
                self.dest_timer = None
        if paths:
            _func(paths)

    def _is_valid_file(self, path, is_directory=False):
        """
        判断路径是否满足后缀和关键词要求
        """
        if not any(keyword in path for keyword in self.allowed_keywords):
            return False
        if is_directory:
            return True
        ext = os.path.splitext(path)[1].lower()
        return ext == '' or ext in self.allowed_extensions

    def sync_filechange_to_other_device(self, upstream_url, payload):
        if self.sync_other_device_enabled:
            try:
                response = self.http.request(
                    'POST',
                    self.sync_other_device_url,
                    body=json.dumps(payload).encode('utf-8'),
                    headers=self.sync_other_device_headers,
                )
                if response.status >= 400:
                    return (
                        f"同步请求到其他设备失败，url: {self.sync_other_device_url}！ "
                        f"HTTP {response.status}"
                    )
                return f"已同步请求到其他设备：{self.sync_other_device_url}！"
            except urllib3.exceptions.HTTPError as e:
                return f"同步请求到其他设备失败，url: {self.sync_other_device_url}！ Error: {e}"
        return None

    @staticmethod
    def translate_action(action, source_file, destination_file):
        """
        翻译文件操作类型，并区分“移动”和“重命名”
        """
        if action == "rename":
            source_dir = os.path.dirname(source_file)
            dest_dir = os.path.dirname(destination_file)
            if source_dir != dest_dir:
                return "移动"
            else:
                return "重命名"
        translations = {"create": "创建", "delete": "删除"}
        return translations.get(action, "未知操作")
