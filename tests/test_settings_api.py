import copy
import json
import os
import signal
import sqlite3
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

import app.utils.config_service as config_service_module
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
            STORAGE_PROVIDER='clouddrive2',
            MEDIA_SERVERS=copy.deepcopy(make_api_config()['media_servers']),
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
            ('POST', '/settings/restart/', None),
            (
                'POST',
                '/settings/test-connection/',
                {'target': 'redis', 'values': {}, 'clear_secrets': []},
            ),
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
            ('POST', '/settings/restart/', None),
            (
                'POST',
                '/settings/test-connection/',
                {'target': 'redis', 'values': {}, 'clear_secrets': []},
            ),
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

    def test_test_connection_dispatches_all_targets_and_maps_probe_results(self):
        client = self._client()
        handlers = {
            'clouddrive2': '_probe_clouddrive2',
            'openlist': '_probe_openlist',
            'redis': '_probe_redis',
            'sqlite': '_probe_sqlite',
            'plex': '_probe_plex',
            'emby': '_probe_emby',
            'embystrm': '_probe_embystrm',
        }
        for target, handler_name in handlers.items():
            with self.subTest(target=target), patch.object(
                config_service_module,
                handler_name,
                side_effect=[
                    (True, f'{target} 连接正常'),
                    (False, f'{target} 认证失败'),
                ],
            ) as probe:
                success = client.post(
                    '/settings/test-connection/',
                    json={
                        'target': target,
                        'values': {},
                        'clear_secrets': [],
                    },
                    headers={
                        'Origin': 'https://localhost',
                        'X-Forwarded-Proto': 'https',
                    },
                )
                failure = client.post(
                    '/settings/test-connection/',
                    json={
                        'target': target,
                        'values': {},
                        'clear_secrets': [],
                    },
                )

                self.assertEqual(success.status_code, 200)
                success_body = success.get_json()
                self.assertEqual(success_body['status'], 'success')
                self.assertRegex(
                    success_body['message'],
                    r'^连接成功（\d+ ms）$',
                )
                self.assertEqual(
                    set(success_body['data']),
                    {'target', 'ok', 'latency_ms', 'detail'},
                )
                self.assertEqual(success_body['data']['target'], target)
                self.assertTrue(success_body['data']['ok'])
                self.assertIsInstance(
                    success_body['data']['latency_ms'],
                    int,
                )
                self.assertEqual(
                    success_body['data']['detail'],
                    f'{target} 连接正常',
                )

                self.assertEqual(failure.status_code, 200)
                failure_body = failure.get_json()
                self.assertEqual(failure_body['status'], 'error')
                self.assertEqual(
                    failure_body['message'],
                    f'{target} 认证失败',
                )
                self.assertFalse(failure_body['data']['ok'])
                self.assertEqual(
                    failure_body['data']['detail'],
                    f'{target} 认证失败',
                )
                self.assertEqual(probe.call_count, 2)

    def test_test_connection_rejects_invalid_target_and_connection_values(self):
        client = self._client()
        cases = (
            (
                {'target': 'unknown', 'values': {}},
                'target',
            ),
            (
                {
                    'target': 'clouddrive2',
                    'values': {'storage_providers.clouddrive2.host': ''},
                },
                'storage_providers.clouddrive2.host',
            ),
            (
                {
                    'target': 'openlist',
                    'values': {
                        'storage_providers.openlist.host': 'ftp://openlist',
                    },
                },
                'storage_providers.openlist.host',
            ),
            (
                {
                    'target': 'redis',
                    'values': {'databases.redis.port': 70000},
                },
                'databases.redis.port',
            ),
            (
                {
                    'target': 'sqlite',
                    'values': {'databases.sqlite.path': '  '},
                },
                'databases.sqlite.path',
            ),
            (
                {'target': 'redis', 'values': 'not-an-object'},
                'values',
            ),
            (
                {
                    'target': 'redis',
                    'values': {},
                    'clear_secrets': ['media_servers.plex.token'],
                },
                'clear_secrets',
            ),
            (
                {
                    'target': 'redis',
                    'values': {'databases.redis.unknown': 1},
                },
                'databases.redis.unknown',
            ),
        )
        for payload, error_field in cases:
            with self.subTest(error_field=error_field), patch.object(
                config_service_module,
                '_probe_redis',
            ) as probe:
                response = client.post(
                    '/settings/test-connection/',
                    json=payload,
                    headers={'Origin': 'http://localhost'},
                )
                self.assertEqual(response.status_code, 400)
                body = response.get_json()
                self.assertEqual(body['status'], 'error')
                self.assertEqual(body['message'], '配置校验失败')
                self.assertIn(error_field, body['data']['errors'])
                probe.assert_not_called()

    def test_test_connection_inherits_or_clears_disk_secret_without_echo(self):
        client = self._client()
        with patch.object(
            config_service_module,
            '_probe_redis',
            side_effect=[
                (True, 'Redis PING 正常'),
                (True, 'Redis PING 正常'),
            ],
        ) as probe:
            inherited = client.post(
                '/settings/test-connection/',
                json={
                    'target': 'redis',
                    'values': {
                        'databases.redis.host': 'redis-new',
                        'databases.redis.port': 6380,
                        'databases.redis.username': 'new-user',
                        'databases.redis.password': '',
                        'databases.redis.db': 2,
                        'databases.redis.socket_timeout': 12,
                    },
                    'clear_secrets': [],
                },
                headers={'Origin': 'http://localhost'},
            )
            cleared = client.post(
                '/settings/test-connection/',
                json={
                    'target': 'redis',
                    'values': {
                        'databases.redis.host': 'redis-new',
                        'databases.redis.password': 'ignored-secret',
                    },
                    'clear_secrets': ['databases.redis.password'],
                },
                headers={'Origin': 'http://localhost'},
            )

        self.assertEqual(inherited.status_code, 200)
        self.assertEqual(cleared.status_code, 200)
        inherited_config = probe.call_args_list[0].args[0]
        cleared_config = probe.call_args_list[1].args[0]
        self.assertEqual(
            inherited_config['databases']['redis']['password'],
            'redis-secret',
        )
        self.assertEqual(
            inherited_config['databases']['redis']['host'],
            'redis-new',
        )
        self.assertEqual(
            cleared_config['databases']['redis']['password'],
            '',
        )
        for response in (inherited, cleared):
            text = response.get_data(as_text=True)
            self.assertNotIn('redis-secret', text)
            self.assertNotIn('ignored-secret', text)

    def test_test_connection_redacts_secrets_urls_and_exception_messages(self):
        client = self._client()
        leaked_detail = (
            'Plex 失败：http://admin:plex-secret@plex.local/'
            '?token=plex-secret'
        )
        with patch.object(
            config_service_module,
            '_probe_plex',
            return_value=(False, leaked_detail),
        ):
            response = client.post(
                '/settings/test-connection/',
                json={'target': 'plex', 'values': {}},
                headers={'Origin': 'http://localhost'},
            )
        self.assertEqual(response.status_code, 200)
        text = response.get_data(as_text=True)
        self.assertNotIn('plex-secret', text)
        self.assertNotIn('admin:', text)
        self.assertIn('***', text)

        with patch.object(
            config_service_module,
            '_probe_plex',
            side_effect=RuntimeError(
                'http://admin:plex-secret@plex.local/?token=plex-secret',
            ),
        ), patch.object(
            config_service_module.logger,
            'warning',
        ) as warning:
            response = client.post(
                '/settings/test-connection/',
                json={'target': 'plex', 'values': {}},
                headers={'Origin': 'http://localhost'},
            )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn('plex-secret', response.get_data(as_text=True))
        warning.assert_called_once()
        self.assertNotIn(
            'plex-secret',
            ' '.join(str(part) for part in warning.call_args.args),
        )

    def test_seven_probe_implementations_return_safe_success_and_failure_details(self):
        _, config, _ = self.service._load_state()
        config_path = self.config_path

        class FakeCloudDriveClient:
            closed = []

            def __init__(self, origin, username, password, timeout):
                self.timeout = timeout

            def login(self, username, password):
                self.credentials = (username, password)

            def close(self):
                self.closed.append(True)

        class FakeCloudDriveFS:
            def __init__(self, client):
                self.client = client

            def attr(self, path):
                if getattr(self.client, 'fail_auth', False):
                    import grpc

                    class FakeRpcError(grpc.RpcError):
                        def code(self):
                            return grpc.StatusCode.UNAUTHENTICATED

                    raise FakeRpcError()
                return {'isDirectory': True, 'path': path}

        import app.utils.extra_extensions as extra_extensions_module

        with patch.object(
            extra_extensions_module,
            '_TimeoutCloudDriveClient',
            FakeCloudDriveClient,
        ), patch('clouddrive.CloudDriveFileSystem', FakeCloudDriveFS):
            self.assertEqual(
                config_service_module._probe_clouddrive2(
                    config,
                    config_path,
                ),
                (True, 'CloudDrive2 gRPC 连接正常'),
            )
            self.assertTrue(FakeCloudDriveClient.closed)

        class AuthFailCloudDriveClient(FakeCloudDriveClient):
            fail_auth = True

        with patch.object(
            extra_extensions_module,
            '_TimeoutCloudDriveClient',
            AuthFailCloudDriveClient,
        ), patch('clouddrive.CloudDriveFileSystem', FakeCloudDriveFS):
            ok, detail = config_service_module._probe_clouddrive2(
                config,
                config_path,
            )
            self.assertFalse(ok)
            self.assertIn('认证失败', detail)

        class FakeSession:
            def __init__(self, **kwargs):
                self.kwargs = kwargs
                self.closed = False

            def close(self):
                self.closed = True

        class FakeOpenlistClient:
            def __init__(self, base_url):
                self.base_url = base_url

            def login(self, **kwargs):
                self.login_kwargs = kwargs

            def me(self, **kwargs):
                return {'code': 200}

            def ping(self, **kwargs):
                return 'pong'

        sessions = []

        def make_session(**kwargs):
            session = FakeSession(**kwargs)
            sessions.append(session)
            return session

        with patch('httpx.Client', side_effect=make_session), patch(
            'openlist.OpenlistClient',
            FakeOpenlistClient,
        ):
            self.assertEqual(
                config_service_module._probe_openlist(config, config_path),
                (True, 'OpenList 登录与服务可达性正常'),
            )
        self.assertTrue(sessions[-1].closed)
        self.assertEqual(
            sessions[-1].kwargs['timeout'],
            config_service_module.CONNECTION_PROBE_TIMEOUT_SECONDS,
        )

        class AuthFailOpenlistClient(FakeOpenlistClient):
            def login(self, **kwargs):
                raise OSError(22, {'code': 401})

        with patch('httpx.Client', side_effect=make_session), patch(
            'openlist.OpenlistClient',
            AuthFailOpenlistClient,
        ):
            ok, detail = config_service_module._probe_openlist(
                config,
                config_path,
            )
            self.assertFalse(ok)
            self.assertIn('认证失败', detail)
        self.assertTrue(sessions[-1].closed)

        import redis

        redis_client = SimpleNamespace(
            ping=lambda: True,
            close=lambda: None,
        )
        with patch('redis.Redis', return_value=redis_client) as redis_ctor:
            self.assertEqual(
                config_service_module._probe_redis(config, config_path),
                (True, 'Redis PING 正常'),
            )
        redis_kwargs = redis_ctor.call_args.kwargs
        self.assertEqual(redis_kwargs['socket_connect_timeout'], 5.0)
        self.assertEqual(redis_kwargs['socket_timeout'], 5.0)

        auth_error = redis.exceptions.AuthenticationError('bad')
        redis_auth_client = SimpleNamespace(
            ping=lambda: (_ for _ in ()).throw(auth_error),
            close=lambda: None,
        )
        with patch('redis.Redis', return_value=redis_auth_client):
            ok, detail = config_service_module._probe_redis(
                config,
                config_path,
            )
        self.assertFalse(ok)
        self.assertIn('认证失败', detail)

        sqlite_path = self.root / 'probe.sqlite'
        connection = sqlite3.connect(sqlite_path)
        connection.execute('CREATE TABLE probe_rows (id INTEGER)')
        connection.execute('INSERT INTO probe_rows VALUES (1)')
        connection.commit()
        connection.close()
        sqlite_config = copy.deepcopy(config)
        sqlite_config['databases']['sqlite']['path'] = str(sqlite_path)
        self.assertEqual(
            config_service_module._probe_sqlite(
                sqlite_config,
                config_path,
            ),
            (True, 'SQLite 只读查询正常'),
        )
        connection = sqlite3.connect(sqlite_path)
        self.assertEqual(
            connection.execute('SELECT COUNT(*) FROM probe_rows').fetchone()[0],
            1,
        )
        connection.close()

        missing_sqlite_config = copy.deepcopy(config)
        missing_sqlite_config['databases']['sqlite']['path'] = str(
            self.root / 'missing.sqlite'
        )
        ok, detail = config_service_module._probe_sqlite(
            missing_sqlite_config,
            config_path,
        )
        self.assertFalse(ok)
        self.assertIn('不存在', detail)

        plex_payload = json.dumps(
            {'MediaContainer': {'size': 3, 'Directory': []}}
        ).encode('utf-8')
        with patch.object(
            config_service_module,
            '_probe_http_get',
            return_value={'status': 200, 'data': plex_payload, 'error': ''},
        ) as http_get:
            ok, detail = config_service_module._probe_plex(
                config,
                config_path,
            )
        self.assertTrue(ok)
        self.assertIn('3 个媒体库', detail)
        self.assertEqual(
            http_get.call_args.args[1]['X-Plex-Token'],
            config['media_servers']['plex']['token'],
        )

        with patch.object(
            config_service_module,
            '_probe_http_get',
            return_value={'status': 401, 'data': b'', 'error': ''},
        ):
            ok, detail = config_service_module._probe_plex(
                config,
                config_path,
            )
        self.assertFalse(ok)
        self.assertIn('Token 无效', detail)

        emby_payload = json.dumps({'Version': '4.8.10.0'}).encode('utf-8')
        for target in ('emby', 'embystrm'):
            with self.subTest(media_target=target), patch.object(
                config_service_module,
                '_probe_http_get',
                return_value={
                    'status': 200,
                    'data': emby_payload,
                    'error': '',
                },
            ) as http_get:
                probe = getattr(
                    config_service_module,
                    f'_probe_{target}',
                )
                ok, detail = probe(config, config_path)
                self.assertTrue(ok)
                self.assertIn('4.8.10.0', detail)
                expected_key = config['media_servers'][target]['api_key']
                self.assertEqual(
                    http_get.call_args.args[1]['X-Emby-Token'],
                    expected_key,
                )

            with patch.object(
                config_service_module,
                '_probe_http_get',
                return_value={'status': 403, 'data': b'', 'error': ''},
            ):
                ok, detail = getattr(
                    config_service_module,
                    f'_probe_{target}',
                )(config, config_path)
            self.assertFalse(ok)
            self.assertIn('API Key 无效', detail)

    def test_restart_schedules_custom_executor_after_flushing_logs(self):
        client = self._client()
        events = []
        scheduled = []
        executed = []
        self.app.config.update(
            RESTART_EXECUTOR=lambda: executed.append('executed'),
            RESTART_SCHEDULER=lambda executor, delay: (
                events.append('schedule'),
                scheduled.append((executor, delay)),
            ),
        )
        log_handler = SimpleNamespace(flush=lambda: events.append('flush'))

        with patch.object(
            config_service_module,
            'get_log_store_handler',
            return_value=log_handler,
        ):
            response = client.post(
                '/settings/restart/',
                headers={
                    'Origin': 'https://localhost',
                    'X-Forwarded-Proto': 'https',
                },
            )

        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(body['status'], 'success')
        self.assertEqual(body['message'], '服务正在重启，预计数秒内恢复...')
        self.assertEqual(
            set(body['data']),
            {'strategy', 'delay_seconds', 'previous_loaded_version'},
        )
        self.assertEqual(body['data']['strategy'], 'custom')
        self.assertEqual(body['data']['delay_seconds'], 0.8)
        self.assertEqual(
            body['data']['previous_loaded_version'],
            self.service._loaded_version,
        )
        self.assertEqual(events, ['flush', 'schedule'])
        self.assertEqual(executed, [])
        executor, delay = scheduled[0]
        self.assertEqual(delay, 0.8)
        executor()
        self.assertEqual(executed, ['executed'])

    def test_restart_returns_503_when_no_safe_strategy_is_available(self):
        client = self._client()
        with patch.object(
            config_service_module,
            '_container_supervisord_available',
            return_value=False,
        ), patch.object(
            config_service_module,
            '_find_supervisor_control',
            return_value=None,
        ), patch.object(
            config_service_module,
            'schedule_restart',
        ) as schedule_restart:
            response = client.post('/settings/restart/')

        self.assertEqual(response.status_code, 503)
        body = response.get_json()
        self.assertEqual(body['status'], 'error')
        self.assertIn('不支持安全重启服务', body['message'])
        schedule_restart.assert_not_called()

    def test_restart_strategy_detection_and_default_executors(self):
        with patch.object(
            config_service_module,
            '_container_supervisord_available',
            return_value=True,
        ), patch.object(
            config_service_module,
            '_find_supervisor_control',
            return_value=None,
        ), patch.object(
            config_service_module.os,
            'kill',
        ) as kill:
            strategy, executor = config_service_module.resolve_restart_plan(self.app)
            self.assertEqual(strategy, 'container_sigterm')
            executor()
            kill.assert_called_once_with(1, signal.SIGTERM)

        config_path = Path('/etc/supervisord.conf')
        with patch.object(
            config_service_module,
            '_container_supervisord_available',
            return_value=False,
        ), patch.object(
            config_service_module,
            '_find_supervisor_control',
            return_value=('/usr/local/bin/supervisorctl', config_path),
        ), patch.object(
            config_service_module.subprocess,
            'Popen',
        ) as popen:
            strategy, executor = config_service_module.resolve_restart_plan(self.app)
            self.assertEqual(strategy, 'supervisorctl')
            executor()

        popen.assert_called_once()
        args, kwargs = popen.call_args
        self.assertEqual(
            args[0],
            [
                '/usr/local/bin/supervisorctl',
                '-c',
                '/etc/supervisord.conf',
                'restart',
                'all',
            ],
        )
        self.assertTrue(kwargs['start_new_session'])

    def test_restart_scheduler_uses_native_thread_and_delay(self):
        events = []

        class FakeThread:
            def __init__(self, target, name='', daemon=True):
                events.append(('thread', name, daemon))
                self.target = target

            def start(self):
                events.append('start')
                self.target()

        with patch.object(
            config_service_module,
            '_NativeThread',
            FakeThread,
        ), patch.object(
            config_service_module,
            '_native_sleep',
            side_effect=lambda delay: events.append(('sleep', delay)),
        ):
            config_service_module.schedule_restart(
                self.app,
                lambda: events.append('executor'),
                0.8,
            )

        self.assertEqual(
            events,
            [
                ('thread', 'settings-restart', True),
                'start',
                ('sleep', 0.8),
                'executor',
            ],
        )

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
            'service_status_text',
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
                'service_status_text',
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

    def test_service_status_text_tracks_runtime_hot_save_reset_and_restore(self):
        client = self._client()
        initial = client.get('/settings/config/').get_json()['data']
        self.assertEqual(initial['service_status_text'], 'CloudDrive2·EmbyStrm')

        media_saved = client.put(
            '/settings/config/',
            json={
                'section': 'media',
                'values': {
                    'media_servers.plex.enabled': True,
                    'media_servers.emby.enabled': True,
                },
            },
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(media_saved.status_code, 200)
        self.assertEqual(
            media_saved.get_json()['data']['service_status_text'],
            'CloudDrive2·Plex&Emby&EmbyStrm',
        )

        provider_saved = client.put(
            '/settings/config/',
            json={
                'section': 'storage',
                'values': {'storage_providers.provider': 'openlist'},
            },
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(provider_saved.status_code, 200)
        self.assertEqual(
            provider_saved.get_json()['data']['service_status_text'],
            'CloudDrive2·Plex&Emby&EmbyStrm',
        )

        self.app.config['STORAGE_PROVIDER'] = 'openlist'
        restarted = client.get('/settings/config/').get_json()['data']
        self.assertEqual(
            restarted['service_status_text'],
            'OpenList·Plex&Emby&EmbyStrm',
        )

        backup_name = client.post(
            '/settings/backups/',
            json={'note': 'before media reset'},
            headers={'Origin': 'http://localhost'},
        ).get_json()['data']['backup']['name']
        reset = client.post(
            '/settings/reset-defaults/',
            json={'section': 'media', 'preview': False},
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(reset.status_code, 200)
        reset_data = reset.get_json()['data']
        self.assertEqual(
            reset_data['service_status_text'],
            'OpenList·EmbyStrm',
        )

        restored = client.post(
            f'/settings/backups/{backup_name}/restore/',
            headers={'Origin': 'http://localhost'},
        )
        self.assertEqual(restored.status_code, 200)
        restored_data = restored.get_json()['data']
        self.assertEqual(
            restored_data['service_status_text'],
            'OpenList·Plex&Emby&EmbyStrm',
        )
        self.assertEqual(
            client.get('/settings/config/').get_json()['data'][
                'service_status_text'
            ],
            'OpenList·Plex&Emby&EmbyStrm',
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
            self.assertEqual(
                html.count('data-settings-action="restart-service"'),
                1,
            )
            if section != 'backup':
                self.assertLess(
                    html.index('data-settings-action="restart-service"'),
                    html.index('data-settings-action="reset-default"'),
                )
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
