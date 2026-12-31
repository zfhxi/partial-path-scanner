import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from flask import Blueprint, Flask
from flask_login import LoginManager, UserMixin

from tests.support import install_app_package

install_app_package()

from app.utils.log_store import LogStore
from app.views import logs as logs_module


class FakeUser(UserMixin):
    def __init__(self, user_id):
        self.id = user_id


class LogsApiTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.now = 2_000_000_000.0
        self.store = LogStore(
            Path(self.temp_dir.name) / 'logs.db',
            retention_days=5,
            max_entries=123,
            max_db_mb=2,
            clock=lambda: self.now,
        )
        self.store_patch = patch.object(logs_module, 'get_log_store', side_effect=lambda: self.store)
        self.store_patch.start()
        self.addCleanup(self.store_patch.stop)

        self.app = Flask(__name__)
        self.app.config.update(SECRET_KEY='test-secret', TESTING=True)
        auth_bp = Blueprint('auth', __name__)
        auth_bp.add_url_rule('/auth/login/', 'login', lambda: 'login')
        self.app.register_blueprint(auth_bp)
        self.login_manager = LoginManager()
        self.login_manager.init_app(self.app)
        self.login_manager.login_view = 'auth.login'
        self.login_manager.user_loader(lambda user_id: FakeUser(user_id))
        self.app.register_blueprint(logs_module.logs_bp)

    def _client(self, authenticated=True):
        client = self.app.test_client()
        if authenticated:
            with client.session_transaction() as session:
                session['_user_id'] = 'tester'
                session['_fresh'] = True
        return client

    def _insert(
        self,
        level,
        source,
        module,
        logger_name,
        message,
        *,
        ts=None,
        exception='',
        pid=100,
    ):
        return self.store.insert_entry(
            ts=self.now if ts is None else ts,
            level=level,
            source=source,
            logger_name=logger_name,
            module=module,
            pid=pid,
            message=message,
            exception=exception,
        )

    def _seed_query_entries(self):
        return [
            self._insert(
                'INFO',
                'web',
                'folder_monitor.py:11',
                'app.folder',
                '首次扫描',
                ts=self.now - 7200,
            ),
            self._insert(
                'WARNING',
                'celery',
                'scanner.py:22',
                'app.tasks',
                '任务开始',
                ts=self.now - 5000,
            ),
            self._insert(
                'ERROR',
                'web',
                'folder_monitor.py:33',
                'app.folder',
                '保存失败',
                ts=self.now - 1800,
                exception='Traceback\nTraceSecret: boom',
            ),
            self._insert(
                'DEBUG',
                'scheduler',
                'scanner.py:44',
                'apscheduler.executors',
                '选择模块',
                ts=self.now - 1200,
            ),
            self._insert(
                'INFO',
                'web',
                'scanner.py:55',
                'app.files',
                '目录列表 ready',
                ts=self.now - 60,
            ),
            self._insert(
                'CRITICAL',
                'system',
                'folder_monitor.py:66',
                'system.health',
                '磁盘告警',
                ts=self.now - 1,
            ),
        ]

    def _get_json(self, path, query=None):
        response = self._client().get(path, query_string=query or {})
        return response, response.get_json()

    def test_entries_ordering_pagination_and_filters(self):
        ids = self._seed_query_entries()
        client = self._client()

        response = client.get('/logs/entries/', query_string={'limit': 3})
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(body['status'], 'success')
        data = body['data']
        self.assertEqual([entry['id'] for entry in data['entries']], ids[3:])
        self.assertTrue(data['has_more_before'])
        self.assertEqual(data['oldest_id'], ids[3])
        self.assertEqual(data['newest_id'], ids[5])
        self.assertEqual(data['latest_global_id'], ids[5])
        self.assertEqual(data['matched_total'], 6)
        self.assertEqual(
            set(data['entries'][0]),
            {
                'id',
                'ts',
                'time',
                'full_time',
                'level',
                'source',
                'logger',
                'module',
                'pid',
                'message',
                'exception',
            },
        )
        self.assertRegex(data['entries'][0]['time'], r'^\d{2}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}$')
        self.assertRegex(
            data['entries'][0]['full_time'],
            r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$',
        )

        before = client.get(
            '/logs/entries/',
            query_string={'before_id': ids[3], 'limit': 2},
        ).get_json()['data']
        self.assertEqual([entry['id'] for entry in before['entries']], ids[1:3])
        self.assertTrue(before['has_more_before'])

        after = client.get(
            '/logs/entries/',
            query_string={'after_id': ids[3], 'limit': 10},
        ).get_json()['data']
        self.assertEqual([entry['id'] for entry in after['entries']], ids[4:])
        self.assertFalse(after['has_more_before'])

        tail = client.get(
            '/logs/entries/',
            query_string={'after_id': ids[3], 'limit': 1},
        ).get_json()['data']
        self.assertEqual([entry['id'] for entry in tail['entries']], [ids[4]])
        self.assertEqual(tail['oldest_id'], ids[4])
        self.assertEqual(tail['newest_id'], ids[4])

        levels = client.get(
            '/logs/entries/',
            query_string={'levels': 'INFO,CRITICAL'},
        ).get_json()['data']
        self.assertEqual([entry['id'] for entry in levels['entries']], [ids[0], ids[4], ids[5]])

        source = client.get('/logs/entries/', query_string={'source': 'celery'}).get_json()['data']
        self.assertEqual([entry['id'] for entry in source['entries']], [ids[1]])

        module = client.get('/logs/entries/', query_string={'module': 'sCaNnEr'}).get_json()['data']
        self.assertEqual([entry['id'] for entry in module['entries']], [ids[1], ids[3], ids[4]])

        keyword = client.get('/logs/entries/', query_string={'q': 'tracesecret'}).get_json()['data']
        self.assertEqual([entry['id'] for entry in keyword['entries']], [ids[2]])
        for term, expected_ids in (
            ('首次', [ids[0]]),
            ('folder_monitor', [ids[0], ids[2], ids[5]]),
            ('app.files', [ids[4]]),
        ):
            with self.subTest(q=term):
                result = client.get(
                    '/logs/entries/',
                    query_string={'q': term},
                ).get_json()['data']
                self.assertEqual([entry['id'] for entry in result['entries']], expected_ids)

        since_relative = client.get('/logs/entries/', query_string={'since': '1h'}).get_json()['data']
        self.assertEqual(
            [entry['id'] for entry in since_relative['entries']],
            [ids[2], ids[3], ids[4], ids[5]],
        )
        since_epoch = client.get(
            '/logs/entries/',
            query_string={'since': str(self.now - 1300)},
        ).get_json()['data']
        self.assertEqual(
            [entry['id'] for entry in since_epoch['entries']],
            [ids[3], ids[4], ids[5]],
        )
        since_iso = client.get(
            '/logs/entries/',
            query_string={'since': '2034-01-01T00:00:00Z'},
        ).get_json()['data']
        self.assertEqual(since_iso['entries'], [])
        self.assertIsNone(since_iso['oldest_id'])
        self.assertIsNone(since_iso['newest_id'])
        self.assertEqual(since_iso['matched_total'], 0)
        self.assertEqual(since_iso['latest_global_id'], ids[5])

    def test_entries_invalid_parameters_return_400_envelope(self):
        invalid_queries = [
            {'limit': '0'},
            {'limit': '501'},
            {'limit': 'abc'},
            {'before_id': '-1'},
            {'after_id': '1.5'},
            {'before_id': '5', 'after_id': '1'},
            {'levels': 'INFO,UNKNOWN'},
            {'levels': 'INFO,,ERROR'},
            {'source': 'database'},
            {'since': '2d'},
            {'since': 'NaN'},
            {'since': 'not-a-date'},
        ]
        client = self._client()
        for query in invalid_queries:
            with self.subTest(query=query):
                response = client.get('/logs/entries/', query_string=query)
                self.assertEqual(response.status_code, 400)
                body = response.get_json()
                self.assertEqual(body['status'], 'error')
                self.assertEqual(body['data'], {})
                self.assertTrue(body['message'])

    def test_meta_and_clear_reclaim(self):
        self._seed_query_entries()
        response = self._client().get('/logs/meta/')
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(body['status'], 'success')
        data = body['data']
        self.assertEqual(data['total_entries'], 6)
        self.assertEqual(
            data['counts_by_level'],
            {'DEBUG': 1, 'INFO': 2, 'WARNING': 1, 'ERROR': 1, 'CRITICAL': 1},
        )
        self.assertEqual(
            data['counts_by_source'],
            {'celery': 1, 'scheduler': 1, 'system': 1, 'web': 3},
        )
        self.assertEqual(data['sources'], ['celery', 'scheduler', 'system', 'web'])
        self.assertEqual(
            data['modules'],
            ['folder_monitor.py', 'scanner.py'],
        )
        self.assertEqual(data['retention_days'], 5)
        self.assertEqual(data['max_entries'], 123)
        self.assertEqual(data['max_db_mb'], 2)
        self.assertGreater(data['db_size_bytes'], 0)
        self.assertRegex(data['db_size_display'], r'^\d+(?:\.\d+)? (?:B|KiB|MiB)$')

        self.store.clear('all')
        self._insert('INFO', 'web', 'a.py:1', 'app.a', 'remove-web-1')
        self._insert('INFO', 'web', 'a.py:2', 'app.a', 'remove-web-2')
        self._insert('INFO', 'celery', 'tasks.py:3', 'app.tasks', 'keep-celery')
        client = self._client()
        cleared = client.post('/logs/clear/', json={'source': 'web'})
        self.assertEqual(cleared.status_code, 200)
        clear_body = cleared.get_json()
        self.assertEqual(clear_body['status'], 'success')
        self.assertEqual(
            set(clear_body['data']),
            {'deleted', 'db_size_bytes', 'db_size_display'},
        )
        self.assertEqual(clear_body['data']['deleted'], 2)
        self.assertGreaterEqual(clear_body['data']['db_size_bytes'], 0)
        remaining = self.store.query_entries(limit=10)['entries']
        self.assertEqual([entry['message'] for entry in remaining], ['keep-celery'])

        for response in (
            client.post('/logs/clear/', json={'source': 'redis'}),
            client.post('/logs/clear/', json=['web']),
            client.post('/logs/clear/', data='{', content_type='application/json'),
        ):
            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.get_json()['status'], 'error')
            self.assertEqual(response.get_json()['data'], {})

        all_cleared = client.post('/logs/clear/')
        self.assertEqual(all_cleared.status_code, 200)
        self.assertEqual(all_cleared.get_json()['data']['deleted'], 1)
        self.assertEqual(self.store.count_entries(), 0)

    def test_download_streams_text_and_jsonl_with_filters(self):
        first_id = self._insert(
            'INFO',
            'web',
            'folder_monitor.py:11',
            'app.folder',
            '第一行',
            ts=self.now - 30,
        )
        second_id = self._insert(
            'ERROR',
            'celery',
            'scanner.py:22',
            'app.tasks',
            '扫描故障',
            ts=self.now - 20,
            exception='Traceback\nValueError: bad',
        )
        third_id = self._insert(
            'WARNING',
            'scheduler',
            'scanner.py:33',
            'apscheduler.job',
            '准备重试',
            ts=self.now - 10,
        )
        client = self._client()

        text_response = client.get(
            '/logs/download/',
            query_string={'levels': 'INFO,ERROR'},
        )
        self.assertEqual(text_response.status_code, 200)
        self.assertTrue(text_response.is_streamed)
        self.assertEqual(text_response.mimetype, 'text/plain')
        self.assertRegex(
            text_response.headers['Content-Disposition'],
            r'^attachment; filename="pps-logs-\d{8}-\d{6}\.log"$',
        )
        text = text_response.get_data(as_text=True)
        self.assertIn('第一行', text)
        self.assertIn('扫描故障', text)
        self.assertIn('ValueError: bad', text)
        self.assertNotIn('准备重试', text)
        self.assertLess(text.index('第一行'), text.index('扫描故障'))

        jsonl_response = client.get(
            '/logs/download/',
            query_string={'format': 'jsonl', 'q': '重试'},
        )
        self.assertEqual(jsonl_response.status_code, 200)
        self.assertTrue(jsonl_response.is_streamed)
        self.assertEqual(jsonl_response.mimetype, 'application/x-ndjson')
        self.assertRegex(
            jsonl_response.headers['Content-Disposition'],
            r'^attachment; filename="pps-logs-\d{8}-\d{6}\.jsonl"$',
        )
        lines = [
            json.loads(line)
            for line in jsonl_response.get_data(as_text=True).splitlines()
            if line
        ]
        self.assertEqual([entry['id'] for entry in lines], [third_id])

        unfiltered = client.get('/logs/download/', query_string={'format': 'jsonl'})
        entries = [
            json.loads(line)
            for line in unfiltered.get_data(as_text=True).splitlines()
            if line
        ]
        self.assertEqual([entry['id'] for entry in entries], [first_id, second_id, third_id])

        invalid = client.get('/logs/download/', query_string={'format': 'xml'})
        self.assertEqual(invalid.status_code, 400)
        self.assertEqual(invalid.get_json()['status'], 'error')
        self.assertEqual(invalid.get_json()['data'], {})

    def test_legacy_content_uses_after_id_and_returns_text(self):
        first_id = self._insert('INFO', 'web', 'a.py:1', 'app.a', 'one')
        self._insert('WARNING', 'web', 'a.py:2', 'app.a', 'two')
        third_id = self._insert('ERROR', 'web', 'a.py:3', 'app.a', 'three')
        client = self._client()

        initial = client.get('/logs/content/')
        self.assertEqual(initial.status_code, 200)
        initial_body = initial.get_json()
        self.assertEqual(set(initial_body), {'content', 'next_offset', 'reset'})
        self.assertTrue(initial_body['reset'])
        self.assertEqual(initial_body['next_offset'], third_id)
        self.assertLess(initial_body['content'].index('one'), initial_body['content'].index('three'))

        after = client.get('/logs/content/', query_string={'offset': first_id}).get_json()
        self.assertFalse(after['reset'])
        self.assertEqual(after['next_offset'], third_id)
        self.assertNotIn('one', after['content'])
        self.assertIn('two', after['content'])
        self.assertIn('three', after['content'])

        unchanged = client.get('/logs/content/', query_string={'offset': third_id}).get_json()
        self.assertEqual(unchanged['content'], '')
        self.assertEqual(unchanged['next_offset'], third_id)
        self.assertFalse(unchanged['reset'])

        invalid = client.get('/logs/content/', query_string={'offset': 'bad'})
        self.assertEqual(invalid.status_code, 400)
        self.assertEqual(invalid.get_json()['status'], 'error')

    def test_all_log_endpoints_require_login(self):
        client = self._client(authenticated=False)
        for method, path in (
            ('get', '/logs/entries/'),
            ('get', '/logs/meta/'),
            ('post', '/logs/clear/'),
            ('get', '/logs/download/'),
            ('get', '/logs/content/'),
        ):
            with self.subTest(method=method, path=path):
                response = getattr(client, method)(path)
                self.assertEqual(response.status_code, 302)
                self.assertIn('/auth/login/', response.headers['Location'])


if __name__ == '__main__':
    unittest.main()
