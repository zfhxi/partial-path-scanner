import copy
import os
import stat
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import yaml
from flask import Flask

from tests.support import install_app_package

install_app_package()

from app.utils import config_service as config_service_module
from app.utils.config_service import (
    ConfigService,
    ConfigValidationError,
    ConfigWriteError,
    InvalidBackupNameError,
    format_service_status_summary,
)
from app.utils.extra_extensions import FlaskFileChangeHandlerWrapper


class FakeClock:
    def __init__(self):
        self.value = datetime(2026, 1, 1, 0, 0, 0)

    def __call__(self):
        result = self.value
        self.value += timedelta(seconds=1)
        return result


def make_config():
    return {
        'logging': {
            'level': 'DEBUG',
            'retention_days': 3,
            'max_entries': 500,
            'max_db_mb': 5,
        },
        'flask': {
            'host': '127.0.0.1',
            'port': 2025,
            'username': 'custom-admin',
            'password': 'admin-secret',
            'secret_key': 'session-secret',
            'scheduler': {
                'timezone': 'UTC',
                'default_interval': '30m',
                'api_enabled': True,
            },
            'filechangehandler': {
                'timer_interval': 5,
                'allowed_exts': ['.mkv', 'ssa'],
                'allowed_path_keywords': ['/115/Public'],
                'sync_other_device_enabled': False,
                'sync_other_device_url': '',
            },
        },
        'databases': {
            'redis': {
                'host': '127.0.0.1',
                'port': 6379,
                'username': 'default',
                'password': 'redis-secret',
                'db': 0,
                'socket_timeout': 10,
                'pool_enabled': True,
                'celery_broker_db': 1,
                'celery_result_db': 2,
                'celery_worker_concurrency': 0,
            },
            'sqlite': {
                'path': 'app.sqlite',
                'pool_timeout': 10,
                'pool_size': 5,
            },
        },
        'storage_providers': {
            'provider': 'clouddrive2',
            'clouddrive2': {
                'host': 'http://clouddrive.local:19798',
                'username': 'cloud-user',
                'password': 'cloud-secret',
                'timeout': 15,
            },
            'openlist': {
                'host': 'http://openlist.local:5244',
                'username': 'open-user',
                'password': 'open-secret',
                'timeout': 15,
            },
        },
        'media_servers': {
            'plex': {
                'enabled': False,
                'host': 'http://plex.local:32400',
                'token': 'plex-secret',
                'isfile_based_scanning': False,
                'path_mapping': {
                    'enabled': True,
                    'rules': [{'from': '/115/Public', 'to': '/plex/115'}],
                },
            },
            'emby': {
                'enabled': False,
                'host': 'https://emby.example.com',
                'api_key': 'emby-secret',
                'isfile_based_scanning': True,
                'path_mapping': {
                    'enabled': True,
                    'rules': [{'from': '/115/Public', 'to': '/emby/115'}],
                },
            },
            'embystrm': {
                'enabled': True,
                'host': 'https://emby.example.com',
                'api_key': 'embystrm-secret',
                'isfile_based_scanning': True,
                'strm': {
                    'root_mapping': [
                        {
                            'src': '/115/Public',
                            'dest': '/strm/115',
                            'mount': '/mounted/115',
                        }
                    ],
                    'video_exts': ['.mkv', '.mp4'],
                    'metadata_exts': ['.nfo', 'ssa'],
                    'max_workers': 4,
                    'enable_copy_metadata': True,
                    'enable_clean_invalid_strm': True,
                    'enable_clean_invalid_folders': True,
                    'enable_clean_invalid_metadata': False,
                },
                'path_mapping': {
                    'enabled': True,
                    'rules': [{'from': '/115/Public', 'to': '/strm/115'}],
                },
            },
        },
        'MONITORED_FOLDERS': {'/legacy': {'keep': True}},
    }


class ConfigServiceTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.root = Path(self.temp_dir.name)
        self.config_path = self.root / 'config.yaml'
        self.config_path.write_text(
            yaml.safe_dump(make_config(), allow_unicode=True, sort_keys=False),
            encoding='utf-8',
        )
        self.app = Flask('config-service-test')
        self.app.config.update(
            CONFIG_YAML_PATH=str(self.config_path),
            LOG_DB_PATH=str(self.root / 'logs.db'),
            STORAGE_PROVIDER='clouddrive2',
            MEDIA_SERVERS=copy.deepcopy(make_config()['media_servers']),
            DEFAULT_INTERVAL='30m',
            SCHEDULER_DEFAULT_INTERVAL='30m',
            LOG_LEVEL='DEBUG',
            LOG_RETENTION_DAYS=3,
            LOG_MAX_ENTRIES=500,
            LOG_MAX_DB_MB=5,
            FC_HANDLER_TIMER_INTERVAL=5,
            FC_HANDLER_ALLOWED_EXTS=['.mkv', 'ssa'],
            FC_HANDLER_ALLOWED_PATH_KEYWORDS=['/115/Public'],
            FC_HANDLER_SYNC_OTHER_DEVICE_ENABLED=False,
            FC_HANDLER_SYNC_OTHER_DEVICE_URL='',
        )
        self.file_handler = FlaskFileChangeHandlerWrapper()
        self.file_handler.init_handler(self.app)
        self.rebuilt_media = []
        self.app.extensions['filechangehandler'] = self.file_handler
        self.app.extensions['config_monitor_job_rebuilder'] = lambda config: (
            self.rebuilt_media.append(copy.deepcopy(config))
        )
        self.clock = FakeClock()
        self.service = ConfigService(
            self.app,
            config_path=str(self.config_path),
            clock=self.clock,
        )

    def _raw_config(self):
        return yaml.safe_load(self.config_path.read_text(encoding='utf-8'))

    def _auto_names(self):
        backup_dir = self.root / 'backups'
        if not backup_dir.exists():
            return []
        return sorted(path.name for path in backup_dir.glob('auto-*.yaml'))

    def test_service_status_summary_formats_provider_and_enabled_media(self):
        all_enabled = {
            'plex': {'enabled': True},
            'emby': {'enabled': True},
            'embystrm': {'enabled': True},
        }
        only_embystrm = {
            'plex': {'enabled': False},
            'emby': {'enabled': False},
            'embystrm': {'enabled': True},
        }
        plex_and_emby = {
            'plex': {'enabled': True},
            'emby': {'enabled': 'true'},
            'embystrm': {'enabled': False},
        }
        all_disabled = {
            'plex': {'enabled': False},
            'emby': {'enabled': False},
            'embystrm': {'enabled': False},
        }

        self.assertEqual(
            format_service_status_summary('openlist', all_enabled),
            'OpenList·Plex&Emby&EmbyStrm',
        )
        self.assertEqual(
            format_service_status_summary('clouddrive2', only_embystrm),
            'CloudDrive2·EmbyStrm',
        )
        self.assertEqual(
            format_service_status_summary('clouddrive2', plex_and_emby),
            'CloudDrive2·Plex&Emby',
        )
        self.assertEqual(
            format_service_status_summary('clouddrive2', all_disabled),
            'CloudDrive2·未启用媒体服务',
        )
        self.assertEqual(
            format_service_status_summary(
                'minio',
                {'plex': {'enabled': True}},
            ),
            'Minio·Plex',
        )
        self.assertEqual(
            format_service_status_summary('', {}),
            '未知存储·未启用媒体服务',
        )

    def test_service_status_tracks_hot_media_and_runtime_provider(self):
        initial = self.service.get_snapshot()
        self.assertEqual(initial['service_status_text'], 'CloudDrive2·EmbyStrm')

        media_result = self.service.apply_section(
            'media',
            {
                'media_servers.plex.enabled': True,
                'media_servers.emby.enabled': True,
            },
        )
        self.assertEqual(
            media_result['service_status_text'],
            'CloudDrive2·Plex&Emby&EmbyStrm',
        )
        self.assertEqual(
            self.service.get_snapshot()['service_status_text'],
            'CloudDrive2·Plex&Emby&EmbyStrm',
        )

        provider_result = self.service.apply_section(
            'storage',
            {'storage_providers.provider': 'openlist'},
        )
        self.assertEqual(
            provider_result['service_status_text'],
            'CloudDrive2·Plex&Emby&EmbyStrm',
        )
        self.assertEqual(
            self.service.get_snapshot()['service_status_text'],
            'CloudDrive2·Plex&Emby&EmbyStrm',
        )

        self.app.config['STORAGE_PROVIDER'] = 'openlist'
        self.assertEqual(
            self.service.get_snapshot()['service_status_text'],
            'OpenList·Plex&Emby&EmbyStrm',
        )

        disabled_result = self.service.apply_section(
            'media',
            {
                'media_servers.plex.enabled': False,
                'media_servers.emby.enabled': False,
                'media_servers.embystrm.enabled': False,
            },
        )
        self.assertEqual(
            disabled_result['service_status_text'],
            'OpenList·未启用媒体服务',
        )

    def test_snapshot_redacts_secrets_preserves_unknown_and_reports_environment(self):
        with patch.dict(
            os.environ,
            {
                'LOG_LEVEL': 'WARNING',
                'LOG_RETENTION_DAYS': '9',
                'FLASK_DEBUG': '1',
                'UPDATE_MTIME_ON_STARTUP': 'true',
                'RATELIMIT_STORAGE_URI': (
                    'redis://rate-user:rate-password@redis.example:6380/4'
                ),
            },
            clear=True,
        ):
            snapshot = self.service.get_snapshot()

        self.assertEqual(snapshot['config']['flask']['password'], '')
        self.assertEqual(snapshot['config']['flask']['secret_key'], '')
        self.assertEqual(
            snapshot['config']['databases']['redis']['password'],
            '',
        )
        self.assertEqual(
            snapshot['config']['storage_providers']['clouddrive2']['password'],
            '',
        )
        self.assertEqual(snapshot['config']['media_servers']['plex']['token'], '')
        self.assertTrue(all(snapshot['secrets_status'].values()))
        self.assertEqual(
            snapshot['env_overrides']['logging.level'],
            {'env': 'LOG_LEVEL', 'value': 'WARNING'},
        )
        self.assertIn('logging.retention_days', snapshot['env_overrides'])
        self.assertNotIn('logging.max_entries', snapshot['env_overrides'])
        self.assertEqual(snapshot['env_readonly']['FLASK_DEBUG'], '1')
        readonly_uri = snapshot['env_readonly']['RATELIMIT_STORAGE_URI']
        self.assertNotIn('rate-user', readonly_uri)
        self.assertNotIn('rate-password', readonly_uri)
        self.assertIn('***@redis.example:6380/4', readonly_uri)
        self.assertEqual(snapshot['config']['MONITORED_FOLDERS'], {'/legacy': {'keep': True}})
        self.assertTrue(snapshot['config']['flask']['scheduler']['api_enabled'])
        self.assertEqual(snapshot['loaded_version'], snapshot['disk_version'])
        self.assertRegex(snapshot['loaded_version'], r'^[0-9a-f]{64}$')
        self.assertEqual(snapshot['config_path'], str(self.config_path))
        self.assertTrue(snapshot['config_writable'])

    def test_validation_normalizes_extensions_and_preserves_unknown_keys(self):
        with self.assertRaises(ConfigValidationError) as raised:
            self.service.apply_section('general', {'flask.port': 0})
        self.assertIn('flask.port', raised.exception.errors)
        self.assertFalse((self.root / 'backups').exists())

        with self.assertRaises(ConfigValidationError) as raised:
            self.service.apply_section(
                'scheduler',
                {'flask.scheduler.timezone': 'Not/A_Timezone'},
            )
        self.assertIn('flask.scheduler.timezone', raised.exception.errors)

        with self.assertRaises(ConfigValidationError) as raised:
            self.service.apply_section(
                'storage',
                {
                    'storage_providers.provider': 'openlist',
                    'storage_providers.openlist.host': 'not-a-url',
                },
            )
        self.assertIn('storage_providers.openlist.host', raised.exception.errors)

        with self.assertRaises(ConfigValidationError) as raised:
            self.service.apply_section(
                'media',
                {'media_servers.plex.path_mapping.rules': [{'from': '/a', 'to': ''}]},
            )
        self.assertTrue(raised.exception.errors)

        result = self.service.apply_section(
            'scheduler',
            {
                'flask.filechangehandler.allowed_exts': ['SSA', 'sup', '.MKV'],
                'flask.scheduler.default_interval': '2h',
            },
        )
        raw = self._raw_config()
        self.assertEqual(
            raw['flask']['filechangehandler']['allowed_exts'],
            ['.ssa', '.sup', '.mkv'],
        )
        self.assertTrue(raw['flask']['scheduler']['api_enabled'])
        self.assertEqual(raw['MONITORED_FOLDERS'], {'/legacy': {'keep': True}})
        self.assertIn('flask.filechangehandler.allowed_exts', result['applied_hot'])

    def test_secret_preserve_replace_clear_and_required_clear_protection(self):
        self.service.apply_section(
            'general',
            {'flask.password': '', 'flask.secret_key': None},
        )
        raw = self._raw_config()
        self.assertEqual(raw['flask']['password'], 'admin-secret')
        self.assertEqual(raw['flask']['secret_key'], 'session-secret')

        self.service.apply_section(
            'storage',
            {'databases.redis.password': 'new-redis-secret'},
        )
        self.assertEqual(
            self._raw_config()['databases']['redis']['password'],
            'new-redis-secret',
        )
        self.assertNotIn(
            'new-redis-secret',
            str(self.service.get_snapshot()['config']),
        )

        self.service.apply_section(
            'storage',
            {},
            clear_secrets=['storage_providers.openlist.password'],
        )
        raw = self._raw_config()
        self.assertEqual(raw['storage_providers']['openlist']['password'], '')
        status = self.service.get_snapshot()['secrets_status']
        self.assertFalse(status['storage_providers.openlist.password'])

        before = len(self._auto_names())
        for required in ('flask.password', 'flask.secret_key'):
            with self.assertRaises(ConfigValidationError) as raised:
                self.service.apply_section(
                    'general',
                    {},
                    clear_secrets=[required],
                )
            self.assertIn(required, raised.exception.errors)
        self.assertEqual(len(self._auto_names()), before)
        self.assertEqual(self._raw_config()['flask']['password'], 'admin-secret')

    def test_hot_reload_updates_file_handler_logging_interval_and_media_jobs(self):
        handler_result = self.service.apply_section(
            'scheduler',
            {
                'flask.scheduler.default_interval': '3h',
                'flask.filechangehandler.timer_interval': 2,
                'flask.filechangehandler.allowed_exts': ['AVI'],
                'flask.filechangehandler.allowed_path_keywords': ['/new/path'],
            },
        )
        self.assertEqual(self.app.config['DEFAULT_INTERVAL'], '3h')
        self.assertEqual(self.app.config['SCHEDULER_DEFAULT_INTERVAL'], '3h')
        self.assertEqual(self.file_handler.wait_time, 2)
        self.assertEqual(
            self.file_handler.allowed_extensions,
            {'.avi'},
        )
        self.assertEqual(self.file_handler.allowed_keywords, ['/new/path'])
        self.assertIn('flask.filechangehandler.timer_interval', handler_result['applied_hot'])

        with patch.object(config_service_module, 'configure_logging') as configure:
            with patch.dict(os.environ, {'LOG_LEVEL': 'ERROR'}, clear=True):
                log_result = self.service.apply_section(
                    'general',
                    {
                        'logging.level': 'INFO',
                        'logging.retention_days': 11,
                        'logging.max_entries': 2000,
                        'logging.max_db_mb': 20,
                    },
                )
        configure.assert_called_once_with(
            level='ERROR',
            retention_days=11,
            max_entries=2000,
            max_db_mb=20,
            db_path=str(self.root / 'logs.db'),
        )
        self.assertEqual(self.app.config['LOG_LEVEL'], 'ERROR')
        self.assertEqual(self.app.config['LOG_RETENTION_DAYS'], 11)
        self.assertIn('logging.level', log_result['applied_hot'])
        self.assertTrue(any('Celery worker' in warning for warning in log_result['warnings']))
        self.assertTrue(any('LOG_LEVEL' in warning for warning in log_result['warnings']))

        self.rebuilt_media.clear()
        media_result = self.service.apply_section(
            'media',
            {
                'media_servers.plex.host': 'https://plex-new.example.com',
                'media_servers.plex.token': 'new-plex-token',
            },
        )
        self.assertEqual(len(self.rebuilt_media), 1)
        self.assertEqual(
            self.app.config['MEDIA_SERVERS']['plex']['token'],
            'new-plex-token',
        )
        self.assertEqual(
            self.rebuilt_media[0]['plex']['host'],
            'https://plex-new.example.com',
        )
        self.assertIn('media_servers.plex.host', media_result['applied_hot'])

    def test_pending_restart_tracks_b_fields_and_clears_when_reverted_or_restored(self):
        original_port = int(self._raw_config()['flask']['port'])
        initial_snapshot = self.service.get_snapshot()

        changed = self.service.apply_section('general', {'flask.port': 3000})
        self.assertTrue(changed['requires_restart'])
        self.assertTrue(changed['pending_restart'])
        self.assertEqual(changed['pending_restart_fields'], ['flask.port'])
        self.assertEqual(
            changed['config_snapshot']['flask']['port'],
            3000,
        )
        self.assertEqual(changed['config_snapshot']['flask']['password'], '')
        self.assertNotEqual(
            self.service.get_snapshot()['disk_version'],
            initial_snapshot['disk_version'],
        )

        reverted = self.service.apply_section('general', {'flask.port': original_port})
        self.assertTrue(reverted['requires_restart'])
        self.assertFalse(reverted['pending_restart'])
        self.assertEqual(reverted['pending_restart_fields'], [])

        manual = self.service.create_manual_backup('before restart fields')
        manual_name = manual['backup']['name']
        self.service.apply_section('general', {'flask.port': 4000})
        self.assertTrue(self.service.get_snapshot()['pending_restart'])

        restored = self.service.restore_backup(manual_name)
        self.assertEqual(restored['restored_from'], manual_name)
        self.assertFalse(restored['pending_restart'])
        self.assertEqual(restored['pending_restart_fields'], [])
        self.assertEqual(self.service.get_snapshot()['config']['flask']['port'], original_port)

    def test_reset_defaults_previews_and_applies_without_touching_protected_fields(self):
        preview = self.service.reset_defaults('general', preview=True)
        fields = [change['field'] for change in preview['changes']]
        self.assertIn('flask.port', fields)
        self.assertIn('logging.level', fields)
        self.assertNotIn('flask.username', fields)
        self.assertNotIn('flask.password', fields)
        self.assertNotIn('flask.secret_key', fields)
        self.assertEqual(self._auto_names(), [])

        with patch.object(config_service_module, 'configure_logging'):
            applied = self.service.reset_defaults('general', preview=False)
        raw = self._raw_config()
        self.assertEqual(raw['flask']['port'], 2024)
        self.assertEqual(raw['logging']['level'], 'INFO')
        self.assertEqual(raw['flask']['username'], 'custom-admin')
        self.assertEqual(raw['flask']['password'], 'admin-secret')
        self.assertEqual(raw['flask']['secret_key'], 'session-secret')
        self.assertIn('flask.port', [item['field'] for item in applied['changes']])
        self.assertTrue(applied['backup_created']['name'].startswith('auto-reset-defaults-'))

        media_preview = self.service.reset_defaults('media', preview=True)
        media_fields = [change['field'] for change in media_preview['changes']]
        self.assertNotIn('media_servers.plex.token', media_fields)
        self.assertNotIn('media_servers.emby.api_key', media_fields)
        self.assertNotIn('media_servers.embystrm.api_key', media_fields)
        media_applied = self.service.reset_defaults('media', preview=False)
        self.assertIn('media_servers.plex.host', [
            item['field'] for item in media_applied['changes']
        ])
        raw = self._raw_config()
        self.assertEqual(raw['media_servers']['plex']['token'], 'plex-secret')
        self.assertEqual(raw['media_servers']['emby']['api_key'], 'emby-secret')
        self.assertEqual(
            raw['media_servers']['embystrm']['api_key'],
            'embystrm-secret',
        )

    def test_manual_and_automatic_backups_notes_permissions_and_retention(self):
        manual = self.service.create_manual_backup('升级前')
        manual_name = manual['backup']['name']
        self.assertEqual(manual['backup']['note'], '升级前')
        self.assertTrue(manual_name.startswith('manual-'))

        auto_names = []
        for _index in range(25):
            result = self.service.apply_section('scheduler', {})
            auto_names.append(result['backup_created']['name'])

        backup_dir = self.root / 'backups'
        self.assertEqual(stat.S_IMODE(backup_dir.stat().st_mode), 0o700)
        self.assertEqual(len(list(backup_dir.glob('auto-*.yaml'))), 20)
        self.assertTrue((backup_dir / manual_name).exists())
        self.assertFalse((backup_dir / auto_names[0]).exists())
        remaining_autos = {path.name for path in backup_dir.glob('auto-*.yaml')}
        self.assertEqual(remaining_autos, set(auto_names[-20:]))
        for path in backup_dir.glob('*.yaml'):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

        listed = self.service.list_backups()
        manual_record = next(item for item in listed if item['name'] == manual_name)
        self.assertEqual(manual_record['kind'], 'manual')
        self.assertEqual(manual_record['note'], '升级前')

    def test_restore_delete_validation_and_path_traversal_defense(self):
        manual = self.service.create_manual_backup('safe point')['backup']
        manual_name = manual['name']
        self.service.apply_section('general', {'flask.port': 3010})

        restored = self.service.restore_backup(manual_name)
        self.assertEqual(restored['restored_from'], manual_name)
        self.assertEqual(self._raw_config()['flask']['port'], 2025)
        self.assertTrue(restored['backup_created']['name'].startswith('auto-restore-'))

        deleted = self.service.delete_backup(manual_name)
        self.assertEqual(deleted['deleted'], manual_name)
        self.assertFalse((self.root / 'backups' / manual_name).exists())

        for bad_name in (
            '../config.yaml',
            'manual-../config.yaml',
            '/tmp/manual-test.yaml',
            'manual-test.yml',
        ):
            with self.assertRaises(InvalidBackupNameError):
                self.service.delete_backup(bad_name)
            with self.assertRaises(InvalidBackupNameError):
                self.service.restore_backup(bad_name)

        symlink_name = 'manual-symlink.yaml'
        (self.root / 'backups' / symlink_name).symlink_to(self.config_path)
        with self.assertRaises(InvalidBackupNameError):
            self.service.restore_backup(symlink_name)
        with self.assertRaises(InvalidBackupNameError):
            self.service.delete_backup(symlink_name)

        invalid_name = 'manual-invalid.yaml'
        invalid_data = make_config()
        invalid_data['flask']['port'] = 70000
        (self.root / 'backups' / invalid_name).write_text(
            yaml.safe_dump(invalid_data, sort_keys=False),
            encoding='utf-8',
        )
        before = self.config_path.read_text(encoding='utf-8')
        with self.assertRaises(ConfigValidationError) as raised:
            self.service.restore_backup(invalid_name)
        self.assertIn('flask.port', raised.exception.errors)
        self.assertEqual(self.config_path.read_text(encoding='utf-8'), before)

        redacted_name = 'manual-redacted.yaml'
        (self.root / 'backups' / redacted_name).write_text(
            self.service.export_yaml(redacted=True),
            encoding='utf-8',
        )
        with self.assertRaises(ConfigValidationError) as raised:
            self.service.restore_backup(redacted_name)
        self.assertIn('flask.password', raised.exception.errors)
        self.assertEqual(self.config_path.read_text(encoding='utf-8'), before)

        recovery = self.service.create_manual_backup('recover invalid yaml')['backup']
        self.config_path.write_text('flask: [broken yaml', encoding='utf-8')
        recovered = self.service.restore_backup(recovery['name'])
        self.assertEqual(recovered['restored_from'], recovery['name'])
        self.assertEqual(self._raw_config()['flask']['port'], 2025)

    def test_redacted_and_full_exports_use_normalized_yaml(self):
        self.service.apply_section(
            'scheduler',
            {'flask.filechangehandler.allowed_exts': ['ssa']},
        )
        redacted = self.service.export_yaml(redacted=True)
        redacted_data = yaml.safe_load(redacted)
        self.assertEqual(redacted_data['flask']['password'], '<REDACTED>')
        self.assertEqual(redacted_data['flask']['secret_key'], '<REDACTED>')
        self.assertEqual(redacted_data['media_servers']['plex']['token'], '<REDACTED>')
        self.assertNotIn('admin-secret', redacted)
        self.assertNotIn('redis-secret', redacted)
        self.assertEqual(redacted_data['flask']['filechangehandler']['allowed_exts'][-1], '.ssa')

        full = self.service.export_yaml(redacted=False)
        full_data = yaml.safe_load(full)
        self.assertEqual(full_data['flask']['password'], 'admin-secret')
        self.assertEqual(full_data['databases']['redis']['password'], 'redis-secret')
        self.assertEqual(full_data['MONITORED_FOLDERS'], {'/legacy': {'keep': True}})

    def test_relative_input_mapping_and_cross_field_warnings(self):
        result = self.service.apply_section(
            'storage',
            {
                'databases.redis.db': 1,
                'databases.redis.celery_broker_db': 1,
            },
        )
        self.assertTrue(any('Celery' in warning for warning in result['warnings']))

        media_result = self.service.apply_section(
            'media',
            {
                'media_servers.emby.enabled': True,
                'media_servers.emby.host': 'https://emby.example.com/',
            },
        )
        self.assertTrue(any('EmbyStrm' in warning for warning in media_result['warnings']))

    def test_unwritable_file_or_directory_is_rejected(self):
        original_file_mode = stat.S_IMODE(self.config_path.stat().st_mode)
        original_dir_mode = stat.S_IMODE(self.root.stat().st_mode)
        backup_dir = self.root / 'backups'
        original_backup_mode = None
        try:
            self.config_path.chmod(0o400)
            self.assertFalse(self.service.get_snapshot()['config_writable'])
            with self.assertRaises(ConfigWriteError):
                self.service.apply_section('general', {'flask.port': 3001})
            self.assertFalse((self.root / 'backups').exists())

            self.config_path.chmod(original_file_mode)
            self.root.chmod(0o500)
            self.assertFalse(self.service.get_snapshot()['config_writable'])
            with self.assertRaises(ConfigWriteError):
                self.service.apply_section('general', {'flask.port': 3001})
            self.assertFalse((self.root / 'backups').exists())

            self.root.chmod(original_dir_mode)
            self.service.create_manual_backup('permission check')
            original_backup_mode = stat.S_IMODE(backup_dir.stat().st_mode)
            backup_dir.chmod(0o500)
            with self.assertRaises(ConfigWriteError):
                self.service.apply_section('general', {'flask.port': 3001})
        finally:
            self.config_path.chmod(original_file_mode)
            self.root.chmod(original_dir_mode)
            if backup_dir.exists():
                backup_dir.chmod(original_backup_mode or 0o700)

    def test_media_hot_reload_rebuilds_enabled_jobs_without_test_hook(self):
        from types import SimpleNamespace

        import app.extensions as app_extensions
        from app.utils import folder_monitor

        self.app.extensions.pop('config_monitor_job_rebuilder')
        self.app.config['UPDATE_MTIME_ON_STARTUP'] = True
        self.app.config['UPDATE_MTIME_OF_ALL'] = False
        folders = [
            SimpleNamespace(folder='/enabled', enabled=True),
            SimpleNamespace(folder='/disabled', enabled=False),
        ]

        class FakeScheduler:
            def __init__(self):
                self.jobs = {'/disabled': object()}
                self.removed = []

            def get_job(self, job_id):
                return self.jobs.get(job_id)

            def remove_job(self, job_id):
                self.removed.append(job_id)
                self.jobs.pop(job_id, None)

        fake_scheduler = FakeScheduler()
        fake_storage = object()
        fake_redis = object()
        calls = []

        def fake_create(monitored_folder, **kwargs):
            calls.append((monitored_folder.folder, kwargs))

        class FakeMonitoredFolder:
            query = SimpleNamespace(all=lambda: folders)

        with (
            patch('app.database.MonitoredFolder', FakeMonitoredFolder),
            patch.object(app_extensions, 'scheduler', fake_scheduler),
            patch.object(app_extensions, 'storage_client', fake_storage),
            patch.object(app_extensions, 'redis_db', fake_redis),
            patch.object(
                folder_monitor,
                'create_folder_scheduler',
                side_effect=fake_create,
            ),
        ):
            media = copy.deepcopy(make_config()['media_servers'])
            self.service._rebuild_monitor_jobs(media)

        self.assertEqual(fake_scheduler.removed, ['/disabled'])
        self.assertEqual(len(calls), 1)
        folder_name, kwargs = calls[0]
        self.assertEqual(folder_name, '/enabled')
        self.assertEqual(kwargs['servers_cfg'], media)
        self.assertIs(kwargs['scheduler'], fake_scheduler)
        self.assertIs(kwargs['storage_client'], fake_storage)
        self.assertIs(kwargs['db'], fake_redis)
        self.assertTrue(kwargs['fetch_mtime_only'])
        self.assertFalse(kwargs['fetch_all_mode'])


if __name__ == '__main__':
    unittest.main()
