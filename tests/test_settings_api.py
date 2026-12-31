import copy
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import yaml
from flask import Blueprint, Flask
from flask_login import LoginManager, UserMixin

from tests.support import install_app_package

install_app_package()

from app.utils.config_service import DEFAULT_CONFIG, ConfigService
from app.views import index as index_module
from app.views import settings as settings_module


class FakeUser(UserMixin):
    def __init__(self, user_id='1'):
        self.id = user_id


class FakeClock:
    def __init__(self):
        self.value = datetime(2026, 2, 1, 10, 0, 0)

    def __call__(self):
        result = self.value
        self.value += timedelta(seconds=1)
        return result


class FakeFileHandler:
    def __init__(self):
        self.reconfigured = []

    def reconfigure(self, **kwargs):
        self.reconfigured.append(kwargs)


def make_api_config():
    config = copy.deepcopy(DEFAULT_CONFIG)
    config['flask']['password'] = 'admin-secret'
    config['flask']['secret_key'] = 'session-secret'
    config['flask']['port'] = 2025
    config['flask']['scheduler']['default_interval'] = '30m'
    config['flask']['filechangehandler']['allowed_exts'] = ['.mkv', 'ssa']
    config['databases']['redis']['password'] = 'redis-secret'
    config['storage_providers']['clouddrive2']['password'] = 'cloud-secret'
    config['storage_providers']['openlist']['password'] = 'open-secret'
    config['media_servers']['plex']['token'] = 'plex-secret'
    config['media_servers']['emby']['api_key'] = 'emby-secret'
    config['media_servers']['embystrm']['api_key'] = 'embystrm-secret'
    config['MONITORED_FOLDERS'] = {'/legacy': {'keep': True}}
    return config


class SettingsApiTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.root = Path(self.temp_dir.name)
        self.config_path = self.root / 'config.yaml'
        self.config_path.write_text(
            yaml.safe_dump(make_api_config(), allow_unicode=True, sort_keys=False),
            encoding='utf-8',
        )

        self.app = Flask(
            'settings-api-test',
            template_folder=str(Path(__file__).resolve().parents[1] / 'app' / 'templates'),
        )
        self.app.config.update(
            TESTING=True,
            SECRET_KEY='test-secret',
            CONFIG_YAML_PATH=str(self.config_path),
            LOG_DB_PATH=str(self.root / 'logs.db'),
            SCHEDULER_DEFAULT_INTERVAL='30m',
            FLASK_USERNAME='admin',
        )
        self.login_manager = LoginManager()
        self.login_manager.init_app(self.app)
        self.login_manager.login_view = 'auth.login'
        self.login_manager.user_loader(lambda user_id: FakeUser(user_id))
        self.index_login_patch = patch.object(
            index_module,
            'login_manager',
            self.login_manager,
        )
        self.index_login_patch.start()
        self.addCleanup(self.index_login_patch.stop)

        auth_bp = Blueprint('auth', __name__, url_prefix='/auth')
        auth_bp.add_url_rule('/login/', 'login', lambda: 'login')
        auth_bp.add_url_rule('/logout/', 'logout', lambda: 'logout')
        self.app.register_blueprint(auth_bp)
        self.app.register_blueprint(settings_module.settings_bp)
        self.app.register_blueprint(index_module.index_bp)

        self.file_handler = FakeFileHandler()
        rebuilt = []
        self.rebuilt_media = rebuilt
        self.app.extensions['filechangehandler'] = self.file_handler
        self.app.extensions['config_monitor_job_rebuilder'] = lambda config: (
            rebuilt.append(copy.deepcopy(config))
        )
        self.clock = FakeClock()
        self.service = ConfigService(
            self.app,
            config_path=str(self.config_path),
            clock=self.clock,
        )
        self.app.extensions['config_service'] = self.service

    def _client(self, authenticated=True):
        client = self.app.test_client()
        if authenticated:
            with client.session_transaction() as session:
                session['_user_id'] = '1'
                session['_fresh'] = True
        return client

    def _raw_config(self):
        return yaml.safe_load(self.config_path.read_text(encoding='utf-8'))

    def test_all_settings_api_endpoints_require_login(self):
        client = self._client(authenticated=False)
        requests_to_check = (
            ('GET', '/settings/config/', None),
            ('PUT', '/settings/config/', {'section': 'general', 'values': {}}),
            ('POST', '/settings/reset-defaults/', {'section': 'general', 'preview': True}),
            ('GET', '/settings/backups/', None),
            ('POST', '/settings/backups/', {'note': ''}),
            ('POST', '/settings/backups/manual-missing.yaml/restore/', None),
            ('DELETE', '/settings/backups/manual-missing.yaml/', None),
            ('GET', '/settings/export/', None),
            ('POST', '/settings/export/full/', {'password': 'wrong'}),
        )
        for method, path, payload in requests_to_check:
            response = client.open(path, method=method, json=payload)
            self.assertEqual(response.status_code, 302, (method, path))
            self.assertIn('/auth/login/', response.headers['Location'])

    def test_cross_origin_write_requests_are_rejected(self):
        client = self._client()
        requests_to_check = (
            ('PUT', '/settings/config/', {'section': 'general', 'values': {}}),
            ('POST', '/settings/reset-defaults/', {'section': 'general', 'preview': True}),
            ('POST', '/settings/backups/', {'note': ''}),
            ('POST', '/settings/backups/manual-test.yaml/restore/', None),
            ('DELETE', '/settings/backups/manual-test.yaml/', None),
            ('POST', '/settings/export/full/', {'password': 'admin-secret'}),
        )
        for method, path, payload in requests_to_check:
            response = client.open(
                path,
                method=method,
                json=payload,
                headers={'Origin': 'https://evil.example'},
            )
            self.assertEqual(response.status_code, 403, (method, path))
            self.assertEqual(response.get_json()['message'], '拒绝跨源写请求')

        referer_response = client.put(
            '/settings/config/',
            json={'section': 'general', 'values': {}},
            headers={'Referer': 'https://evil.example/settings'},
        )
        self.assertEqual(referer_response.status_code, 403)

    def test_same_origin_accepts_browser_forwarded_and_test_client_requests(self):
        client = self._client()
        payload = {
            'section': 'scheduler',
            'values': {'flask.scheduler.default_interval': '2h'},
        }

        no_header = client.put('/settings/config/', json=payload)
        self.assertEqual(no_header.status_code, 200)

        origin_response = client.put(
            '/settings/config/',
            json=payload,
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(origin_response.status_code, 200)

        referer_response = client.put(
            '/settings/config/',
            json=payload,
            headers={'Referer': 'http://localhost/?page=settings&section=scheduler'},
        )
        self.assertEqual(referer_response.status_code, 200)

        forwarded_response = client.put(
            '/settings/config/',
            json=payload,
            headers={
                'Origin': 'https://localhost',
                'X-Forwarded-Proto': 'https',
            },
        )
        self.assertEqual(forwarded_response.status_code, 200)

        forwarded_cross_origin = client.put(
            '/settings/config/',
            json=payload,
            headers={
                'Origin': 'https://evil.example',
                'X-Forwarded-Proto': 'https',
            },
        )
        self.assertEqual(forwarded_cross_origin.status_code, 403)

    def test_config_get_and_put_contract_validation_and_snapshot(self):
        client = self._client()
        response = client.get('/settings/config/')
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(body['status'], 'success')
        self.assertEqual(set(body['data']), {
            'config',
            'secrets_status',
            'env_overrides',
            'env_readonly',
            'pending_restart',
            'pending_restart_fields',
            'config_writable',
            'config_path',
            'loaded_version',
            'disk_version',
        })
        self.assertEqual(body['data']['config']['flask']['password'], '')
        self.assertEqual(body['data']['config']['flask']['secret_key'], '')
        self.assertTrue(all(body['data']['secrets_status'].values()))

        invalid = client.put(
            '/settings/config/',
            json={'section': 'general', 'values': {'flask.port': 70000}},
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(invalid.status_code, 400)
        invalid_body = invalid.get_json()
        self.assertEqual(invalid_body['status'], 'error')
        self.assertIn('flask.port', invalid_body['data']['errors'])
        self.assertFalse((self.root / 'backups').exists())

        saved = client.put(
            '/settings/config/',
            json={
                'section': 'scheduler',
                'values': {
                    'flask.scheduler.default_interval': '2h',
                    'flask.filechangehandler.allowed_exts': ['SSA', 'sup'],
                },
                'clear_secrets': [],
            },
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(saved.status_code, 200)
        saved_body = saved.get_json()
        self.assertEqual(
            set(saved_body['data']),
            {
                'applied_hot',
                'requires_restart',
                'pending_restart',
                'pending_restart_fields',
                'backup_created',
                'warnings',
                'config_snapshot',
            },
        )
        self.assertIn(
            'flask.filechangehandler.allowed_exts',
            saved_body['data']['applied_hot'],
        )
        self.assertEqual(
            self._raw_config()['flask']['filechangehandler']['allowed_exts'],
            ['.ssa', '.sup'],
        )
        self.assertTrue(saved_body['data']['backup_created']['name'].startswith('auto-save-'))
        self.assertEqual(
            saved_body['data']['config_snapshot']['flask']['password'],
            '',
        )

    def test_reset_defaults_preview_and_apply_contract(self):
        client = self._client()
        preview = client.post(
            '/settings/reset-defaults/',
            json={'section': 'scheduler', 'preview': True},
        )
        self.assertEqual(preview.status_code, 200)
        preview_body = preview.get_json()
        self.assertEqual(set(preview_body['data']), {'changes'})
        self.assertIn(
            'flask.scheduler.default_interval',
            [item['field'] for item in preview_body['data']['changes']],
        )
        self.assertFalse((self.root / 'backups').exists())

        with patch('app.utils.config_service.configure_logging'):
            applied = client.post(
                '/settings/reset-defaults/',
                json={'section': 'general', 'preview': False},
                headers={'Origin': 'http://localhost'},
            )
        self.assertEqual(applied.status_code, 200)
        applied_body = applied.get_json()
        self.assertIn('changes', applied_body['data'])
        self.assertIn('config_snapshot', applied_body['data'])
        self.assertTrue(
            applied_body['data']['backup_created']['name'].startswith(
                'auto-reset-defaults-'
            )
        )
        raw = self._raw_config()
        self.assertEqual(raw['flask']['port'], 2024)
        self.assertEqual(raw['flask']['password'], 'admin-secret')
        self.assertEqual(raw['flask']['username'], 'admin')

    def test_backup_crud_restore_and_delete_contract(self):
        client = self._client()
        created = client.post(
            '/settings/backups/',
            json={'note': 'before change'},
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(created.status_code, 200)
        created_body = created.get_json()
        backup = created_body['data']['backup']
        backup_name = backup['name']
        self.assertEqual(backup['note'], 'before change')
        listed = client.get('/settings/backups/').get_json()['data']
        self.assertEqual(listed['max_auto_backups'], 20)
        self.assertEqual(listed['backup_dir'], str(self.root / 'backups'))
        self.assertEqual(listed['backups'][0]['name'], backup_name)

        changed = client.put(
            '/settings/config/',
            json={'section': 'general', 'values': {'flask.port': 3030}},
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(changed.status_code, 200)

        restored = client.post(
            f'/settings/backups/{backup_name}/restore/',
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(restored.status_code, 200)
        restored_body = restored.get_json()['data']
        self.assertEqual(restored_body['restored_from'], backup_name)
        self.assertIn('config_snapshot', restored_body)
        self.assertEqual(self._raw_config()['flask']['port'], 2025)

        deleted = client.delete(
            f'/settings/backups/{backup_name}/',
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(deleted.get_json()['data']['deleted'], backup_name)
        names = [
            item['name']
            for item in client.get('/settings/backups/').get_json()['data']['backups']
        ]
        self.assertNotIn(backup_name, names)

    def test_redacted_export_and_password_protected_full_export(self):
        client = self._client()
        redacted = client.get('/settings/export/')
        self.assertEqual(redacted.status_code, 200)
        self.assertIn('application/x-yaml', redacted.content_type)
        self.assertEqual(redacted.headers['Cache-Control'], 'no-store')
        self.assertRegex(
            redacted.headers['Content-Disposition'],
            r'^attachment; filename="pps-config-redacted-\d{8}-\d{6}\.yaml"$',
        )
        redacted_text = redacted.get_data(as_text=True)
        self.assertIn('<REDACTED>', redacted_text)
        self.assertNotIn('admin-secret', redacted_text)
        self.assertNotIn('redis-secret', redacted_text)
        self.assertIn('MONITORED_FOLDERS', redacted_text)

        db_user = SimpleNamespace(
            check_password=lambda password: password == 'admin-secret'
        )
        fake_database = SimpleNamespace(
            session=SimpleNamespace(
                get=lambda _model, user_id: db_user if user_id == 1 else None
            )
        )
        with patch.object(settings_module, 'sqlite_db', fake_database):
            wrong = client.post(
                '/settings/export/full/',
                json={'password': 'wrong-password'},
                headers={'Origin': 'http://localhost'},
            )
            self.assertEqual(wrong.status_code, 403)
            self.assertEqual(
                wrong.get_json(),
                {'status': 'error', 'message': '管理员密码校验失败'},
            )
            self.assertNotIn('wrong-password', wrong.get_data(as_text=True))

            full = client.post(
                '/settings/export/full/',
                json={'password': 'admin-secret'},
                headers={'Origin': 'http://localhost'},
            )
        self.assertEqual(full.status_code, 200)
        self.assertEqual(full.headers['Cache-Control'], 'no-store')
        self.assertRegex(
            full.headers['Content-Disposition'],
            r'^attachment; filename="pps-config-full-\d{8}-\d{6}\.yaml"$',
        )
        full_text = full.get_data(as_text=True)
        self.assertIn('admin-secret', full_text)
        self.assertIn('redis-secret', full_text)
        self.assertNotIn('admin-secret', str(full.headers))

    def test_settings_page_section_dispatch_redirect_and_invalid_section(self):
        client = self._client()
        default_page = client.get('/?page=settings')
        self.assertEqual(default_page.status_code, 200)

        for section in ('general', 'scheduler', 'storage', 'media', 'backup'):
            response = client.get(
                '/',
                query_string={'page': 'settings', 'section': section},
            )
            self.assertEqual(response.status_code, 200, section)
            html = response.get_data(as_text=True)
            self.assertIn('data-page="settings"', html)
            self.assertIn(f'data-current-section="{section}"', html)
            self.assertIn('nav-group nav-group--settings is-expanded', html)
            self.assertRegex(
                html,
                rf'class="nav-subitem is-active"\s+data-settings-section="{section}"',
            )
            self.assertRegex(
                html,
                rf'class="settings-tab is-active"\s+data-settings-section="{section}"',
            )
            self.assertEqual(html.count('class="nav-subitem is-active"'), 1)
            self.assertEqual(html.count('class="settings-tab is-active"'), 1)
            self.assertEqual(html.count('data-setting="'), 64)
            for panel in ('general', 'scheduler', 'storage', 'media', 'backup'):
                self.assertIn(f'data-settings-panel="{panel}"', html)

        invalid = client.get('/?page=settings&section=unknown')
        self.assertEqual(invalid.status_code, 404)

        redirect_response = self.app.test_client().get('/settings/')
        self.assertEqual(redirect_response.status_code, 302)
        self.assertEqual(
            redirect_response.headers['Location'],
            '/?page=settings&section=general',
        )

        anonymous = self.app.test_client().get('/?page=settings')
        self.assertEqual(anonymous.status_code, 302)
        self.assertIn('/auth/login/', anonymous.headers['Location'])


if __name__ == '__main__':
    unittest.main()
