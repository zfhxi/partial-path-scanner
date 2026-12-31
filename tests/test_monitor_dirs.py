import unittest
from urllib.parse import quote
from unittest.mock import patch

from flask import Blueprint, Flask
from flask_login import UserMixin

from tests.support import REPO_ROOT, install_app_package

install_app_package()

from app.extensions import login_manager
from app.utils.extra_extensions import StorageTimeoutError, StorageUpstreamError
from app.views import monitor as monitor_module


class FakeUser(UserMixin):
    def __init__(self, user_id):
        self.id = user_id


class FakeStorage:
    def __init__(
        self,
        *,
        provider='clouddrive2',
        attr_map=None,
        list_map=None,
        attr_error=None,
        list_error=None,
    ):
        self.provider = provider
        self.attr_map = attr_map or {}
        self.list_map = list_map or {}
        self.attr_error = attr_error
        self.list_error = list_error
        self.attr_calls = []
        self.list_calls = []

    def attr(self, path):
        self.attr_calls.append(path)
        if self.attr_error is not None:
            raise self.attr_error
        if path not in self.attr_map:
            raise FileNotFoundError(path)
        return self.attr_map[path]

    def listdir_attr(self, path):
        self.list_calls.append(path)
        if self.list_error is not None:
            raise self.list_error
        return self.list_map.get(path, [])

    def is_dir(self, path):
        metadata = self.attr(path)
        if self.provider == 'clouddrive2':
            return bool(metadata.get('isDirectory', False))
        return bool(metadata.get('is_dir', False))


class MonitorDirsRouteTest(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)
        self.app.config.update(SECRET_KEY='test')
        login_manager.init_app(self.app)
        login_manager.login_view = 'auth.login'
        login_manager.user_loader(lambda user_id: FakeUser(user_id))

        auth_bp = Blueprint('auth', __name__)
        auth_bp.add_url_rule('/auth/login/', 'login', lambda: 'login')
        self.app.register_blueprint(auth_bp)
        self.app.register_blueprint(monitor_module.monitor_bp)
        self.client = self.app.test_client()
        with self.client.session_transaction() as session:
            session['_user_id'] = 'tester'
            session['_fresh'] = True

    def _get_dirs(self, storage, path=None):
        url = '/monitor/dirs/'
        if path is not None:
            url += f'?path={quote(path, safe="/")}'
        with patch.object(monitor_module, 'storage_client', storage):
            return self.client.get(url)

    def test_root_lists_only_directories_with_root_breadcrumb(self):
        storage = FakeStorage(
            attr_map={'/': {'isDirectory': True}},
            list_map={
                '/': [
                    {'name': 'zeta', 'path': '/zeta', 'isDirectory': True},
                    {'name': 'alpha', 'path': '/alpha', 'isDirectory': True},
                    {'name': 'readme.txt', 'path': '/readme.txt', 'isDirectory': False},
                ]
            },
        )

        response = self._get_dirs(storage)

        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        self.assertEqual(payload['status'], 'success')
        self.assertEqual(payload['message'], '目录读取成功')
        self.assertEqual(
            payload['data'],
            {
                'path': '/',
                'parent': None,
                'breadcrumbs': [{'name': '根目录', 'path': '/'}],
                'dirs': [
                    {'name': 'alpha', 'path': '/alpha'},
                    {'name': 'zeta', 'path': '/zeta'},
                ],
            },
        )
        self.assertEqual(storage.attr_calls, ['/'])
        self.assertEqual(storage.list_calls, ['/'])

    def test_nested_unicode_path_is_normalized_and_has_full_breadcrumbs(self):
        storage = FakeStorage(
            attr_map={
                '/115open/Public/短剧': {'isDirectory': True},
            },
            list_map={
                '/115open/Public/短剧': [
                    {'name': '第二季', 'path': '/115open/Public/短剧/第二季', 'isDirectory': True},
                ]
            },
        )

        response = self._get_dirs(storage, '115open//Public/短剧/')

        self.assertEqual(response.status_code, 200)
        data = response.get_json()['data']
        self.assertEqual(data['path'], '/115open/Public/短剧')
        self.assertEqual(data['parent'], '/115open/Public')
        self.assertEqual(
            data['breadcrumbs'],
            [
                {'name': '根目录', 'path': '/'},
                {'name': '115open', 'path': '/115open'},
                {'name': 'Public', 'path': '/115open/Public'},
                {'name': '短剧', 'path': '/115open/Public/短剧'},
            ],
        )
        self.assertEqual(
            data['dirs'],
            [{'name': '第二季', 'path': '/115open/Public/短剧/第二季'}],
        )
        self.assertEqual(storage.attr_calls, ['/115open/Public/短剧'])

    def test_openlist_uses_is_dir_and_excludes_files(self):
        storage = FakeStorage(
            provider='openlist',
            attr_map={'/OpenList': {'is_dir': True}},
            list_map={
                '/OpenList': [
                    {'name': '文件.mkv', 'path': '/OpenList/文件.mkv', 'is_dir': False},
                    {'name': '目录', 'path': '/OpenList/目录', 'is_dir': True},
                ]
            },
        )

        response = self._get_dirs(storage, '/OpenList')

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.get_json()['data']['dirs'],
            [{'name': '目录', 'path': '/OpenList/目录'}],
        )
        self.assertEqual(storage.attr_calls, ['/OpenList'])

    def test_parent_traversal_returns_400_without_calling_storage(self):
        storage = FakeStorage()

        response = self._get_dirs(storage, '/115open/../etc')

        self.assertEqual(response.status_code, 400)
        payload = response.get_json()
        self.assertEqual(payload['status'], 'error')
        self.assertIn('..', payload['message'])
        self.assertEqual(storage.attr_calls, [])

    def test_missing_or_non_directory_path_returns_404(self):
        missing = FakeStorage()
        missing_response = self._get_dirs(missing, '/missing')
        self.assertEqual(missing_response.status_code, 404)
        self.assertEqual(missing_response.get_json()['status'], 'error')

        file_storage = FakeStorage(attr_map={'/file.txt': {'isDirectory': False}})
        file_response = self._get_dirs(file_storage, '/file.txt')
        self.assertEqual(file_response.status_code, 404)
        self.assertEqual(file_response.get_json()['status'], 'error')

    def test_timeout_and_upstream_errors_map_to_504_and_502(self):
        timeout_storage = FakeStorage(
            attr_map={'/': {'isDirectory': True}},
            list_error=StorageTimeoutError('secret timeout detail'),
        )
        timeout_response = self._get_dirs(timeout_storage)
        self.assertEqual(timeout_response.status_code, 504)
        self.assertNotIn('secret', timeout_response.get_json()['message'])

        upstream_storage = FakeStorage(
            attr_map={'/': {'isDirectory': True}},
            list_error=StorageUpstreamError('secret rpc detail'),
        )
        upstream_response = self._get_dirs(upstream_storage)
        self.assertEqual(upstream_response.status_code, 502)
        self.assertNotIn('secret', upstream_response.get_json()['message'])

        attr_timeout = FakeStorage(attr_error=StorageTimeoutError('secret attr timeout'))
        attr_timeout_response = self._get_dirs(attr_timeout)
        self.assertEqual(attr_timeout_response.status_code, 504)
        self.assertNotIn('secret', attr_timeout_response.get_json()['message'])

        attr_upstream = FakeStorage(attr_error=StorageUpstreamError('secret attr rpc'))
        attr_upstream_response = self._get_dirs(attr_upstream)
        self.assertEqual(attr_upstream_response.status_code, 502)
        self.assertNotIn('secret', attr_upstream_response.get_json()['message'])

    def test_login_is_required(self):
        anonymous = self.app.test_client()
        with patch.object(monitor_module, 'storage_client', FakeStorage()):
            response = anonymous.get('/monitor/dirs/')

        self.assertEqual(response.status_code, 302)
        self.assertIn('/auth/login/', response.headers['Location'])


class FolderPickerStructureTest(unittest.TestCase):
    def test_shared_dialog_contains_readonly_folder_and_picker_controls(self):
        template = (
            REPO_ROOT / 'app' / 'templates' / 'partials' / 'dialogs.html'
        ).read_text(encoding='utf-8')
        self.assertIn('id="{{ prefix }}-folder"', template)
        self.assertIn('placeholder="点击选择 CloudDrive / OpenList 目录"', template)
        self.assertIn('aria-controls="{{ prefix }}-folder-picker-dialog"', template)
        self.assertIn(
            '点击输入框在目录选择窗口中浏览并选择 CloudDrive / OpenList 目录',
            template,
        )
        self.assertIn('readonly', template)
        self.assertIn('id="{{ prefix }}-folder-picker-dialog"', template)
        self.assertIn('app-dialog--picker', template)
        self.assertEqual(template.count('data-folder-picker'), 1)
        self.assertGreater(
            template.index('id="{{ prefix }}-folder-picker-dialog"'),
            template.index('</dialog>'),
        )
        for token in (
            'data-folder-picker',
            'data-picker-breadcrumbs',
            'data-picker-action="up"',
            'data-picker-action="select-current"',
            'data-picker-action="refresh"',
            'data-picker-filter',
            'data-picker-list',
            'data-picker-error',
            'data-picker-action="retry"',
            'data-picker-action="confirm"',
            'data-picker-action="cancel"',
            'data-picker-selection',
        ):
            self.assertIn(token, template, token)
        self.assertIn("folder_dialog('monitor'", (
            REPO_ROOT / 'app' / 'templates' / 'monitor' / 'index.html'
        ).read_text(encoding='utf-8'))
        self.assertIn("folder_dialog('files'", (
            REPO_ROOT / 'app' / 'templates' / 'files' / 'files.html'
        ).read_text(encoding='utf-8'))

    def test_picker_javascript_and_styles_cover_navigation_and_states(self):
        app_js = (
            REPO_ROOT / 'app' / 'static' / 'js' / 'app.js'
        ).read_text(encoding='utf-8')
        for token in (
            'loadPickerPath(',
            'handlePickerClick(',
            'handlePickerDoubleClick(',
            'new AbortController()',
            'data-picker-action',
            'data-picker-action="confirm"',
            'data-picker-action="cancel"',
            'openPicker(',
            'confirmPicker(',
            'closePicker(',
            '当前目录下无子目录，可直接点击上方“选择当前目录”',
            '没有匹配的子目录',
            'isAuthRedirect',
        ):
            self.assertIn(token, app_js, token)
        style = (
            REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'
        ).read_text(encoding='utf-8')
        for token in (
            '.folder-picker__list {',
            'height: 216px;',
            'overflow-y: auto;',
            '.folder-picker__item.is-selected {',
            '.folder-picker__error {',
            '.folder-picker__breadcrumbs {',
            '.app-dialog--picker {',
            '.folder-picker__footer {',
            '.folder-trigger-shell {',
            'z-index: 30;',
        ):
            self.assertIn(token, style, token)


if __name__ == '__main__':
    unittest.main()
