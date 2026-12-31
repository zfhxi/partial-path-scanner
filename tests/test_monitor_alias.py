import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from flask import Flask
from flask_login import UserMixin
from sqlalchemy import create_engine, text

from tests.support import REPO_ROOT, install_app_package

install_app_package()

from app.database import MonitoredFolder, ensure_monitored_folder_alias_column
from app.extensions import login_manager, sqlite_db
from app.utils.validation import ValidationError, validate_folder_payload
from app.views import monitor as monitor_module


class FakeUser(UserMixin):
    def __init__(self, user_id):
        self.id = user_id


def folder_payload(folder='/115/Public/影视', **overrides):
    payload = {
        'folder': folder,
        'enabled': True,
        'interval': '1d',
        'offset': 0.1,
        'blacklist': '',
        'mtime_update_strategy': 'disabled',
    }
    payload.update(overrides)
    return payload


class AliasValidationTest(unittest.TestCase):
    def test_alias_is_optional_and_trimmed(self):
        self.assertEqual(validate_folder_payload(folder_payload())['alias'], '')
        self.assertEqual(
            validate_folder_payload(folder_payload(alias='  影视库  '))['alias'],
            '影视库',
        )
        self.assertEqual(validate_folder_payload(folder_payload(alias=None))['alias'], '')

    def test_alias_rejects_non_string_values(self):
        for value in (123, ['影视库'], {'name': '影视库'}):
            with self.subTest(value=value):
                with self.assertRaises(ValidationError):
                    validate_folder_payload(folder_payload(alias=value))


class AliasMigrationTest(unittest.TestCase):
    def test_existing_database_gains_alias_and_keeps_legacy_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            database_path = Path(directory) / 'legacy.sqlite'
            with sqlite3.connect(database_path) as connection:
                connection.execute(
                    """
                    CREATE TABLE monitored_folder (
                        folder VARCHAR(100) NOT NULL PRIMARY KEY,
                        enabled BOOLEAN,
                        blacklist JSON,
                        interval VARCHAR(100),
                        offset FLOAT
                    )
                    """
                )
                connection.execute(
                    """
                    INSERT INTO monitored_folder (folder, enabled, blacklist, interval, offset)
                    VALUES ('/115/Public/旧目录', 1, '[]', '1d', 0.1)
                    """
                )

            engine = create_engine(f'sqlite:///{database_path}')
            try:
                self.assertTrue(ensure_monitored_folder_alias_column(engine))
                self.assertFalse(ensure_monitored_folder_alias_column(engine))
                with engine.connect() as connection:
                    row = connection.execute(
                        text(
                            'SELECT folder, alias FROM monitored_folder '
                            "WHERE folder = '/115/Public/旧目录'"
                        )
                    ).one()
                self.assertEqual(row.folder, '/115/Public/旧目录')
                self.assertEqual(row.alias, '')
            finally:
                engine.dispose()

    def test_migration_is_a_noop_without_monitored_folder_table(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = create_engine(f"sqlite:///{Path(directory) / 'empty.sqlite'}")
            try:
                self.assertFalse(ensure_monitored_folder_alias_column(engine))
            finally:
                engine.dispose()


class MonitorAliasRouteTest(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)
        self.app.config.update(
            SECRET_KEY='test',
            SQLALCHEMY_DATABASE_URI='sqlite:///:memory:',
            SQLALCHEMY_TRACK_MODIFICATIONS=False,
        )
        sqlite_db.init_app(self.app)
        login_manager.init_app(self.app)
        login_manager.user_loader(lambda user_id: FakeUser(user_id))
        self.app.register_blueprint(monitor_module.monitor_bp)
        self.app_context = self.app.app_context()
        self.app_context.push()
        sqlite_db.create_all()
        self.client = self.app.test_client()
        with self.client.session_transaction() as session:
            session['_user_id'] = 'tester'
            session['_fresh'] = True

    def tearDown(self):
        sqlite_db.session.remove()
        sqlite_db.drop_all()
        self.app_context.pop()

    def _patched_monitor_routes(self):
        return (
            patch.object(monitor_module, '_create_scheduler'),
            patch.object(monitor_module, '_schedule_mtime_task', return_value=(None, '')),
            patch.object(monitor_module.scheduler, 'get_job', return_value=None),
        )

    def test_add_edit_clear_alias_and_list_round_trip(self):
        create_scheduler, schedule_task, get_job = self._patched_monitor_routes()
        with create_scheduler, schedule_task, get_job:
            added = self.client.post(
                '/monitor/add/',
                json=folder_payload(alias='  影视库  '),
            )
            self.assertEqual(added.status_code, 200)
            record = sqlite_db.session.get(MonitoredFolder, '/115/Public/影视')
            self.assertEqual(record.alias, '影视库')

            edited = self.client.put(
                '/monitor/edit/',
                json=folder_payload(alias='  新影视库  '),
            )
            self.assertEqual(edited.status_code, 200)
            sqlite_db.session.expire_all()
            record = sqlite_db.session.get(MonitoredFolder, '/115/Public/影视')
            self.assertEqual(record.alias, '新影视库')

            cleared = self.client.put(
                '/monitor/edit/',
                json=folder_payload(alias='   '),
            )
            self.assertEqual(cleared.status_code, 200)
            sqlite_db.session.expire_all()
            record = sqlite_db.session.get(MonitoredFolder, '/115/Public/影视')
            self.assertEqual(record.alias, '')

            listed = self.client.get('/monitor/list/')
            self.assertEqual(listed.status_code, 200)
            self.assertEqual(listed.get_json()[0]['alias'], '')
            self.assertEqual(listed.get_json()[0]['name'], '/115/Public/影视')

    def test_rename_keeps_scheduler_identity_on_real_folder(self):
        create_scheduler, schedule_task, get_job = self._patched_monitor_routes()
        with create_scheduler as create_mock, schedule_task, get_job:
            added = self.client.post(
                '/monitor/add/',
                json=folder_payload('/115/Public/旧目录', alias='旧别名'),
            )
            self.assertEqual(added.status_code, 200)
            create_mock.reset_mock()

            renamed = self.client.put(
                '/monitor/edit/',
                json=folder_payload(
                    '/115/Public/旧目录',
                    new_folder='/115/Public/新目录',
                    alias='新别名',
                ),
            )
            self.assertEqual(renamed.status_code, 200)
            sqlite_db.session.expire_all()
            self.assertIsNone(sqlite_db.session.get(MonitoredFolder, '/115/Public/旧目录'))
            record = sqlite_db.session.get(MonitoredFolder, '/115/Public/新目录')
            self.assertEqual(record.alias, '新别名')
            scheduled_record = create_mock.call_args.args[0]
            self.assertEqual(scheduled_record.folder, '/115/Public/新目录')
            self.assertEqual(scheduled_record.alias, '新别名')


class AliasTemplateAndDocsTest(unittest.TestCase):
    def test_shared_dialog_places_alias_below_folder_and_above_enabled(self):
        template = (
            REPO_ROOT / 'app' / 'templates' / 'partials' / 'dialogs.html'
        ).read_text(encoding='utf-8')
        self.assertIn('目录别名', template)
        self.assertIn('name="alias"', template)
        self.assertIn('placeholder="可选，留空则显示目录路径"', template)
        self.assertLess(template.index('name="folder"'), template.index('name="alias"'))
        self.assertLess(template.index('name="alias"'), template.index('name="enabled"'))

    def test_both_pages_reuse_alias_enabled_dialog_and_compact_folder_cell(self):
        monitor_template = (
            REPO_ROOT / 'app' / 'templates' / 'monitor' / 'index.html'
        ).read_text(encoding='utf-8')
        files_template = (
            REPO_ROOT / 'app' / 'templates' / 'files' / 'files.html'
        ).read_text(encoding='utf-8')
        self.assertIn("folder_dialog('monitor'", monitor_template)
        self.assertIn("folder_dialog('files'", files_template)

        monitor_js = (
            REPO_ROOT / 'app' / 'static' / 'js' / 'monitor.js'
        ).read_text(encoding='utf-8')
        self.assertIn('const alias = String(folder.alias || \'\').trim()', monitor_js)
        self.assertIn('const displayName = alias || folderPath', monitor_js)
        self.assertNotIn('path-cell__icon', monitor_js)
        self.assertNotIn('path-cell__meta', monitor_js)
        self.assertNotIn('#${App.escapeHtml(folder.sort_index)} ·', monitor_js)

        style = (
            REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'
        ).read_text(encoding='utf-8')
        self.assertIn('.path-cell__name {', style)
        self.assertNotIn('.path-cell__icon {', style)
        self.assertNotIn('.path-cell__meta {', style)

    def test_api_docs_document_alias_in_examples_and_fields(self):
        docs = (REPO_ROOT / 'docs' / 'API.md').read_text(encoding='utf-8')
        self.assertGreaterEqual(docs.count('"alias":'), 3)
        self.assertIn('`alias`：可选字符串，默认 `""`', docs)
        self.assertIn('仅用于界面展示', docs)
        self.assertIn('真实 `folder` 路径为准', docs)


if __name__ == '__main__':
    unittest.main()
