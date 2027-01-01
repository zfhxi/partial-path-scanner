import errno
import re
import unittest
from urllib.parse import quote
from unittest.mock import patch

from flask import Flask
from flask_login import UserMixin

from tests.support import REPO_ROOT, install_app_package

install_app_package()

from app.extensions import login_manager
from app.utils.config_service import service_status_context
from app.utils.extra_extensions import StorageTimeoutError, StorageUpstreamError
from app.views import auth as auth_module
from app.views import files as files_module
from app.views import index as index_module
from app.views import logs as logs_module
from app.views import settings as settings_module


class FakeUser(UserMixin):
    def __init__(self, user_id):
        self.id = user_id


class FakeRedis:
    def mget(self, paths):
        return [None] * len(paths)


class FakeStorage:
    def __init__(
        self,
        *,
        attr_map=None,
        list_map=None,
        attr_error=None,
        list_error=None,
    ):
        self.attr_map = attr_map or {}
        self.list_map = list_map or {}
        self.attr_error = attr_error
        self.list_error = list_error

    def attr(self, path):
        if self.attr_error is not None:
            raise self.attr_error
        if path not in self.attr_map:
            raise FileNotFoundError(errno.ENOENT, path)
        return self.attr_map[path]

    def listdir_attr(self, path):
        if self.list_error is not None:
            raise self.list_error
        return self.list_map.get(path, [])


class PageRouteTest(unittest.TestCase):
    def setUp(self):
        self.app = Flask(
            __name__,
            template_folder=str(REPO_ROOT / 'app' / 'templates'),
            static_folder=str(REPO_ROOT / 'app' / 'static'),
        )
        self.app.config.update(
            SECRET_KEY='test',
            SCHEDULER_DEFAULT_INTERVAL='1d',
            STORAGE_PROVIDER='openlist',
            MEDIA_SERVERS={
                'plex': {'enabled': True},
                'emby': {'enabled': True},
                'embystrm': {'enabled': True},
            },
        )
        self.app.context_processor(lambda: service_status_context(self.app))
        login_manager.init_app(self.app)
        login_manager.login_view = 'auth.login'
        login_manager.user_loader(lambda user_id: FakeUser(user_id))
        for blueprint in (
            auth_module.auth_bp,
            files_module.files_bp,
            index_module.index_bp,
            logs_module.logs_bp,
            settings_module.settings_bp,
        ):
            self.app.register_blueprint(blueprint)
        self.client = self.app.test_client()
        with self.client.session_transaction() as session:
            session['_user_id'] = 'tester'
            session['_fresh'] = True

    def _get_files(self, storage, path=None):
        query = {'page': 'files'}
        if path is not None:
            query['path'] = path
        with patch.object(files_module, 'storage_client', storage):
            with patch.object(files_module, 'redis_db', FakeRedis()):
                return self.client.get('/', query_string=query)

    def test_root_and_query_pages_dispatch_to_workspace_templates(self):
        root_response = self.client.get('/')
        monitor_response = self.client.get('/?page=monitor')
        logs_response = self.client.get('/?page=logs')

        self.assertEqual(root_response.status_code, 200)
        self.assertEqual(monitor_response.status_code, 200)
        self.assertEqual(logs_response.status_code, 200)
        monitor_html = monitor_response.get_data(as_text=True)
        self.assertIn('data-page="monitor"', monitor_html)
        self.assertIn('href="/?page=monitor"', monitor_html)
        self.assertIn('href="/?page=files"', monitor_html)
        self.assertIn('href="/?page=logs"', monitor_html)
        self.assertIn('href="/?page=settings&amp;section=general"', monitor_html)
        self.assertIn('data-page="logs"', logs_response.get_data(as_text=True))

    def test_all_workspace_pages_render_runtime_service_status_in_sidebar(self):
        expected = 'OpenList·Plex&amp;Emby&amp;EmbyStrm'
        for query in (
            {},
            {'page': 'files'},
            {'page': 'logs'},
            {'page': 'settings', 'section': 'general'},
        ):
            with self.subTest(query=query):
                if query.get('page') == 'files':
                    response = self._get_files(
                        FakeStorage(
                            attr_map={'/': {'path': '/', 'isDirectory': True}},
                            list_map={'/': []},
                        )
                    )
                else:
                    response = self.client.get('/', query_string=query)
                self.assertEqual(response.status_code, 200)
                html = response.get_data(as_text=True)
                self.assertIn('id="sidebar-service-status"', html)
                self.assertIn(f'title="{expected}"', html)
                self.assertRegex(
                    html,
                    r'id="sidebar-service-status"[^>]*>'
                    + re.escape(expected)
                    + r'</small>',
                )

    def test_settings_query_sections_render_complete_authenticated_shell(self):
        for section in ('general', 'scheduler', 'storage', 'media', 'backup'):
            response = self.client.get(
                '/',
                query_string={'page': 'settings', 'section': section},
            )
            self.assertEqual(response.status_code, 200, section)
            html = response.get_data(as_text=True)
            self.assertIn('data-page="settings"', html)
            self.assertIn(
                f'<section class="panel-card settings-card" '
                f'data-settings-root data-current-section="{section}">',
                html,
            )
            self.assertRegex(
                html,
                rf'class="nav-subitem is-active"\s+data-settings-section="{section}"',
            )

        self.assertEqual(
            self.client.get(
                '/',
                query_string={'page': 'settings', 'section': 'unknown'},
            ).status_code,
            404,
        )

    def test_files_query_route_renders_encoded_breadcrumb_and_child_links(self):
        path = '/115open/Public/短剧 第1集'
        child_path = f'{path}/100%#?'
        storage = FakeStorage(
            attr_map={path: {'path': path, 'isDirectory': True}},
            list_map={
                path: [
                    {
                        'name': '100%#?',
                        'path': child_path,
                        'isDirectory': True,
                        'mtime': 0,
                    }
                ]
            },
        )

        response = self._get_files(storage, path)

        self.assertEqual(response.status_code, 200)
        html = response.get_data(as_text=True)
        parent_path = '/115open/Public'
        encoded_child = quote(child_path, safe='')
        self.assertIn(
            f'href="/?page=files&amp;path={quote(parent_path, safe="")}"',
            html,
        )
        self.assertIn(
            f'href="/?page=files&amp;path={encoded_child}"',
            html,
        )
        self.assertIn('data-page="files"', html)

    def test_files_query_route_rejects_parent_traversal(self):
        response = self._get_files(FakeStorage(), '/115open/../etc')

        self.assertEqual(response.status_code, 400)

    def test_files_query_route_maps_missing_non_directory_and_upstream_errors(self):
        missing = self._get_files(FakeStorage(), '/missing')
        self.assertEqual(missing.status_code, 404)

        file_storage = FakeStorage(
            attr_map={'/file.txt': {'path': '/file.txt', 'isDirectory': False}},
        )
        file_response = self._get_files(file_storage, '/file.txt')
        self.assertEqual(file_response.status_code, 404)

        timeout_storage = FakeStorage(attr_error=StorageTimeoutError('secret timeout'))
        timeout_response = self._get_files(timeout_storage, '/slow')
        self.assertEqual(timeout_response.status_code, 504)
        self.assertNotIn('secret', timeout_response.get_data(as_text=True))

        upstream_storage = FakeStorage(attr_error=StorageUpstreamError('secret upstream'))
        upstream_response = self._get_files(upstream_storage, '/broken')
        self.assertEqual(upstream_response.status_code, 502)
        self.assertNotIn('secret', upstream_response.get_data(as_text=True))

    def test_unknown_page_is_404(self):
        response = self.client.get('/?page=unknown')

        self.assertEqual(response.status_code, 404)

    def test_legacy_page_routes_redirect_to_query_urls(self):
        files_root = self.client.get('/files/')
        files_nested = self.client.get('/files/115open/Public/')
        logs = self.client.get('/logs/')
        anonymous_files = self.app.test_client().get('/files/115open/')

        self.assertEqual(files_root.status_code, 302)
        self.assertEqual(files_root.headers['Location'], '/?page=files')
        self.assertEqual(files_nested.status_code, 302)
        self.assertEqual(
            files_nested.headers['Location'],
            '/?page=files&path=%2F115open%2FPublic',
        )
        self.assertEqual(logs.status_code, 302)
        self.assertEqual(logs.headers['Location'], '/?page=logs')
        self.assertEqual(anonymous_files.status_code, 302)
        self.assertEqual(
            anonymous_files.headers['Location'],
            '/?page=files&path=%2F115open',
        )

    def test_login_page_is_available_at_query_route_and_keeps_form_post_target(self):
        anonymous = self.app.test_client()

        response = anonymous.get('/?page=login')

        self.assertEqual(response.status_code, 200)
        html = response.get_data(as_text=True)
        self.assertIn('data-page="login"', html)
        self.assertIn('action="/auth/login/"', html)

        authenticated = self.client.get('/?page=login')
        self.assertEqual(authenticated.status_code, 302)
        self.assertEqual(authenticated.headers['Location'], '/?page=monitor')

    def test_anonymous_workspace_request_redirects_to_existing_login_route(self):
        anonymous = self.app.test_client()

        response = anonymous.get('/?page=files')

        self.assertEqual(response.status_code, 302)
        self.assertIn('/auth/login/', response.headers['Location'])

    def test_favicon_links_are_present_on_workspace_and_login_pages(self):
        anonymous = self.app.test_client()
        login_response = anonymous.get('/?page=login')
        monitor_response = self.client.get('/')

        self.assertEqual(login_response.status_code, 200)
        self.assertEqual(monitor_response.status_code, 200)
        for response in (login_response, monitor_response):
            html = response.get_data(as_text=True)
            self.assertIn(
                '<link rel="icon" type="image/png" href="/static/ppscanner.png">',
                html,
            )
            self.assertIn(
                '<link rel="apple-touch-icon" href="/static/ppscanner.png">',
                html,
            )

    def test_favicon_route_serves_png_for_anonymous_and_authenticated_requests(self):
        expected = (REPO_ROOT / 'app' / 'static' / 'ppscanner.png').read_bytes()
        anonymous = self.app.test_client()

        for client in (anonymous, self.client):
            response = client.get('/favicon.ico')
            try:
                self.assertEqual(response.status_code, 200)
                self.assertTrue(
                    response.headers['Content-Type'].startswith('image/png')
                )
                self.assertEqual(response.get_data(), expected)
            finally:
                response.close()


if __name__ == '__main__':
    unittest.main()
