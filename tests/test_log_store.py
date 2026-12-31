import logging
import multiprocessing
import os
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.support import REPO_ROOT, install_app_package

install_app_package()

from app.config import BaseConfig
from app.utils.log_store import (
    EXCEPTION_MAX_LENGTH,
    MESSAGE_MAX_LENGTH,
    LogStore,
)
from app.utils.logger import SQLiteLogHandler, getLogger, sanitize_exception, sanitize_message


def _record(level, message, created=None, name='app.test'):
    record = logging.LogRecord(
        name,
        level,
        'test_module.py',
        42,
        message,
        (),
        None,
    )
    record.created = time.time() if created is None else created
    record.process = os.getpid()
    return record


def _process_bulk_insert(db_path, prefix, count, start_ts):
    store = LogStore(db_path=db_path, initialize=True)
    store.insert_entries(
        [
            {
                'ts': start_ts + index,
                'level': 'INFO',
                'source': 'celery',
                'logger_name': f'app.worker.{prefix}',
                'module': 'tasks.py:12',
                'pid': os.getpid(),
                'message': f'{prefix}-{index}',
            }
            for index in range(count)
        ]
    )


def _fork_handler_child(handler, connection):
    try:
        handler.emit(_record(logging.WARNING, 'child-after-fork'))
        handler.flush()
        connection.send(handler.store.count_entries())
    except BaseException as exc:
        connection.send(exc)
    finally:
        connection.close()


def _minimal_config(logging_block=''):
    base_config = textwrap.dedent(
        """
        flask:
          host: 127.0.0.1
          port: 2024
          secret_key: test
          username: admin
          password: admin
          scheduler:
            timezone: UTC
            default_interval: 1d
          filechangehandler:
            allowed_exts: ['.mkv']
            allowed_path_keywords: ['/media']
            timer_interval: 10
            sync_other_device_enabled: false
            sync_other_device_url: ''
        databases:
          redis:
            host: 127.0.0.1
            port: 6379
            username: default
            password: password
            db: 0
            socket_timeout: 10
            pool_enabled: true
            celery_broker_db: 1
            celery_result_db: 1
          sqlite:
            path: app.sqlite
            pool_timeout: 10
            pool_size: 5
        storage_providers:
          provider: fake
          fake:
            host: http://127.0.0.1
            username: user
            password: password
        media_servers: {}
        """
    ).lstrip()
    if logging_block.strip():
        return f"{textwrap.dedent(logging_block).strip()}\n{base_config}"
    return base_config


class LogStoreTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.db_path = Path(self.temp_dir.name) / 'nested' / 'logs.db'

    def test_schema_pragmas_and_sanitization(self):
        store = LogStore(self.db_path)
        connection = store._open_connection()
        try:
            self.assertEqual(connection.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
            self.assertEqual(connection.execute('PRAGMA synchronous').fetchone()[0], 1)
            self.assertEqual(connection.execute('PRAGMA auto_vacuum').fetchone()[0], 2)
            self.assertEqual(connection.execute('PRAGMA busy_timeout').fetchone()[0], 5000)
            self.assertEqual(connection.execute('PRAGMA temp_store').fetchone()[0], 2)

            columns = connection.execute('PRAGMA table_info(log_entries)').fetchall()
            self.assertEqual(
                [column['name'] for column in columns],
                [
                    'id',
                    'ts',
                    'level',
                    'level_no',
                    'source',
                    'logger_name',
                    'module',
                    'pid',
                    'message',
                    'exception',
                ],
            )
            indexes = {
                row[1]
                for row in connection.execute('PRAGMA index_list(log_entries)').fetchall()
            }
            self.assertIn('idx_log_entries_ts', indexes)
            self.assertIn('idx_log_entries_level_id', indexes)
            self.assertIn('idx_log_entries_source_id', indexes)
        finally:
            connection.close()

        message = 'line one\nline two\x00\x1b[31m'
        exception = ('trace line\r\n' + 'x' * (EXCEPTION_MAX_LENGTH + 100))
        entry_id = store.insert_entry(
            ts=1700000000.25,
            level='ERROR',
            source='web',
            logger_name='app.demo',
            module='demo.py:9',
            pid=123,
            message=message,
            exception=exception,
        )
        entry = store.query_entries(limit=10)['entries'][0]
        self.assertEqual(entry['id'], entry_id)
        self.assertEqual(entry['level_no'], logging.ERROR)
        self.assertEqual(entry['message'], 'line one line two [31m')
        self.assertNotIn('\n', entry['message'])
        self.assertEqual(len(entry['exception']), EXCEPTION_MAX_LENGTH)
        self.assertTrue(entry['exception'].endswith('…'))

        long_message = 'a' * (MESSAGE_MAX_LENGTH + 1000)
        self.assertEqual(len(sanitize_message(long_message)), MESSAGE_MAX_LENGTH)
        self.assertTrue(sanitize_message(long_message).endswith('…'))
        self.assertEqual(
            len(sanitize_exception('y' * 9000)),
            EXCEPTION_MAX_LENGTH,
        )
        self.assertTrue(sanitize_exception('y' * 9000).endswith('…'))

    def test_handler_drops_oldest_when_full_and_flushes_in_background(self):
        handler = SQLiteLogHandler(
            db_path=self.db_path,
            maxsize=3,
            batch_size=2,
            auto_start=False,
        )
        self.addCleanup(handler.close)
        for index in range(4):
            handler.emit(_record(logging.INFO, f'queued-{index}'))
        self.assertEqual(handler.queue.qsize(), 3)
        self.assertEqual(handler.dropped_count, 1)

        handler.flush()
        messages = [entry['message'] for entry in handler.store.query_entries(limit=10)['entries']]
        self.assertEqual(messages, ['queued-1', 'queued-2', 'queued-3'])

        error_handler = SQLiteLogHandler(
            db_path=Path(self.temp_dir.name) / 'error-wake.db',
            flush_interval=5.0,
            auto_start=True,
        )
        self.addCleanup(error_handler.close)
        error_handler.emit(_record(logging.INFO, 'waiting'))
        time.sleep(0.1)
        self.assertEqual(error_handler.store.count_entries(), 0)
        error_handler.emit(_record(logging.ERROR, 'wake-now'))
        deadline = time.time() + 1.5
        while time.time() < deadline and error_handler.store.count_entries() < 2:
            time.sleep(0.02)
        entries = error_handler.store.query_entries(limit=10)['entries']
        self.assertEqual([entry['message'] for entry in entries], ['waiting', 'wake-now'])

    def test_handler_persists_exception_and_sanitizes_multiline_message(self):
        handler = SQLiteLogHandler(
            db_path=self.db_path,
            batch_size=2,
            auto_start=False,
        )
        self.addCleanup(handler.close)
        try:
            raise RuntimeError('secret-stack')
        except RuntimeError:
            record = logging.LogRecord(
                'app.exception',
                logging.ERROR,
                'exception_test.py',
                12,
                'first line\nsecond line',
                (),
                sys.exc_info(),
            )
            handler.emit(record)
        handler.flush()

        entries = handler.store.query_entries(limit=10)['entries']
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['message'], 'first line second line')
        self.assertIn('Traceback', entries[0]['exception'])
        self.assertIn('RuntimeError: secret-stack', entries[0]['exception'])
        self.assertEqual(entries[0]['level'], 'ERROR')

    def test_handler_uses_native_flusher_under_gevent(self):
        script = textwrap.dedent(
            """
            from gevent import monkey
            monkey.patch_all()

            import grpc.experimental.gevent as grpc_gevent
            grpc_gevent.init_gevent()

            import logging
            import tempfile
            import time
            from pathlib import Path

            from tests.support import install_app_package
            install_app_package()

            import gevent
            from app.utils.logger import SQLiteLogHandler

            with tempfile.TemporaryDirectory() as tmp:
                handler = SQLiteLogHandler(
                    db_path=Path(tmp) / 'logs.db',
                    flush_interval=0.02,
                    batch_size=20,
                )
                ticks = 0
                running = True

                def ticker():
                    global ticks
                    while running:
                        gevent.sleep(0.005)
                        ticks += 1

                tick_greenlet = gevent.spawn(ticker)
                for index in range(200):
                    record = logging.LogRecord(
                        'app.gevent',
                        logging.INFO,
                        'gevent_test.py',
                        1,
                        f'queued-{index}-' + 'x' * 256,
                        (),
                        None,
                    )
                    record.source = 'web'
                    handler.emit(record)

                started = time.monotonic()
                gevent.sleep(0.15)
                elapsed = time.monotonic() - started
                ticks_before_stop = ticks
                running = False
                tick_greenlet.get(timeout=2)
                handler.flush()

                assert handler._thread.ident != monkey.get_original('_thread', 'get_ident')()
                assert ticks_before_stop >= 5, ticks_before_stop
                assert elapsed < 1.0, elapsed
                assert handler.store.count_entries() == 200
                handler.close()
            """
        )
        result = subprocess.run(
            [sys.executable, '-c', script],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            result.returncode,
            0,
            f'stdout:\n{result.stdout}\nstderr:\n{result.stderr}',
        )

    def test_thread_and_process_concurrent_writes(self):
        store = LogStore(self.db_path)
        failures = []

        def thread_worker(prefix):
            try:
                for index in range(30):
                    store.insert_entry(
                        ts=1700000000 + index,
                        level='INFO',
                        source='web',
                        logger_name=f'app.thread.{prefix}',
                        module='thread.py:1',
                        pid=os.getpid(),
                        message=f'{prefix}-{index}',
                    )
            except Exception as exc:
                failures.append(exc)

        threads = [threading.Thread(target=thread_worker, args=(f't{index}',)) for index in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)
            self.assertFalse(thread.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(store.count_entries(), 120)

        context = multiprocessing.get_context('fork')
        processes = [
            context.Process(
                target=_process_bulk_insert,
                args=(str(self.db_path), f'p{index}', 40, 1700001000 + index * 100),
            )
            for index in range(3)
        ]
        for process in processes:
            process.start()
        for process in processes:
            process.join(timeout=15)
            self.assertEqual(process.exitcode, 0)
        self.assertEqual(store.count_entries(), 240)

    def test_handler_resets_safely_after_fork(self):
        handler = SQLiteLogHandler(
            db_path=self.db_path,
            auto_start=True,
            flush_interval=0.05,
        )
        self.addCleanup(handler.close)
        handler.emit(_record(logging.INFO, 'parent-before-fork'))
        handler.flush()

        context = multiprocessing.get_context('fork')
        parent_connection, child_connection = context.Pipe(duplex=False)
        process = context.Process(
            target=_fork_handler_child,
            args=(handler, child_connection),
        )
        process.start()
        child_connection.close()
        try:
            self.assertTrue(parent_connection.poll(8), '子进程刷盘超时')
            child_result = parent_connection.recv()
        finally:
            parent_connection.close()
        process.join(timeout=8)
        self.assertEqual(process.exitcode, 0)
        self.assertEqual(child_result, 2)

        handler.emit(_record(logging.INFO, 'parent-after-fork'))
        handler.flush()
        self.assertEqual(handler.store.count_entries(), 3)

    def test_handler_flushes_pending_records_at_process_exit(self):
        script = textwrap.dedent(
            """
            import logging
            import os
            import sys

            from tests.support import install_app_package

            install_app_package()
            from app.utils.logger import SQLiteLogHandler

            handler = SQLiteLogHandler(
                db_path=sys.argv[1],
                flush_interval=60,
                batch_size=50,
                auto_start=True,
            )
            record = logging.LogRecord(
                'app.atexit', logging.INFO, 'atexit_test.py', 7, 'pending-at-exit', (), None
            )
            record.created = 1700000000.5
            record.process = os.getpid()
            handler.emit(record)
            """
        )
        result = subprocess.run(
            [sys.executable, '-c', script, str(self.db_path)],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        store = LogStore(self.db_path)
        entries = store.query_entries(limit=10)['entries']
        self.assertEqual([entry['message'] for entry in entries], ['pending-at-exit'])

    def test_handler_identifies_web_celery_scheduler_and_system_sources(self):
        handler = SQLiteLogHandler(
            db_path=Path(self.temp_dir.name) / 'sources.db',
            auto_start=False,
            default_source='web',
        )
        self.addCleanup(handler.close)
        handler.emit(_record(logging.INFO, 'web-record', name='app.views.test'))
        handler.emit(
            _record(logging.WARNING, 'scheduler-record', name='apscheduler.executors.default')
        )
        handler.emit(_record(logging.INFO, 'system-record', name='system.health'))

        task_logger = getLogger('app.source_test_tasks', source='celery')
        task_logger.addHandler(handler)
        task_logger.propagate = False
        task_logger.setLevel(logging.INFO)
        task_record = logging.LogRecord(
            task_logger.name,
            logging.INFO,
            'tasks.py',
            20,
            'celery-record',
            (),
            None,
        )
        task_record.created = time.time()
        task_record.process = os.getpid()
        task_logger.handle(task_record)
        task_logger.removeHandler(handler)
        handler.flush()

        entries = handler.store.query_entries(limit=10)['entries']
        self.assertEqual(
            [entry['source'] for entry in entries],
            ['web', 'scheduler', 'system', 'celery'],
        )

    def test_prune_by_time_entries_and_database_size(self):
        now = 2_000_000_000.0

        retention_store = LogStore(
            Path(self.temp_dir.name) / 'retention.db',
            retention_days=1,
            max_entries=1000,
            clock=lambda: now,
        )
        retention_store.insert_entries(
            [
                {
                    'ts': now - 2 * 86400,
                    'level': 'INFO',
                    'source': 'web',
                    'logger_name': 'app.old',
                    'module': 'old.py:1',
                    'pid': 1,
                    'message': 'expired',
                },
                {
                    'ts': now - 60,
                    'level': 'INFO',
                    'source': 'web',
                    'logger_name': 'app.new',
                    'module': 'new.py:1',
                    'pid': 1,
                    'message': 'kept',
                },
            ]
        )
        stats = retention_store.prune(now)
        self.assertEqual(stats['deleted_expired'], 1)
        self.assertEqual(retention_store.count_entries(), 1)

        entries_store = LogStore(
            Path(self.temp_dir.name) / 'entries.db',
            retention_days=30,
            max_entries=100,
            clock=lambda: now,
        )
        entries_store.insert_entries(
            [
                {
                    'ts': now - (105 - index),
                    'level': 'INFO',
                    'source': 'web',
                    'logger_name': 'app.count',
                    'module': 'count.py:1',
                    'pid': 1,
                    'message': f'entry-{index}',
                }
                for index in range(105)
            ]
        )
        stats = entries_store.prune(now)
        self.assertEqual(stats['deleted_max_entries'], 5)
        remaining = entries_store.query_entries(limit=500)['entries']
        self.assertEqual(len(remaining), 100)
        self.assertEqual(remaining[0]['message'], 'entry-5')
        self.assertEqual(remaining[-1]['message'], 'entry-104')

        size_store = LogStore(
            Path(self.temp_dir.name) / 'size.db',
            retention_days=30,
            max_entries=100000,
            max_db_mb=1,
            clock=lambda: now,
        )
        payload = 's' * 4000
        size_store.insert_entries(
            [
                {
                    'ts': now - index,
                    'level': 'INFO',
                    'source': 'web',
                    'logger_name': 'app.size',
                    'module': 'size.py:1',
                    'pid': 1,
                    'message': payload,
                }
                for index in range(420)
            ]
        )
        size_before = size_store.size_bytes()
        self.assertGreater(size_before, size_store.max_db_bytes)
        stats = size_store.prune(now)
        self.assertGreater(stats['deleted_for_size'], 0)
        self.assertLess(size_store.count_entries(), 420)
        self.assertLess(size_store.size_bytes(), size_before)
        self.assertLessEqual(size_store.size_bytes(), size_store.max_db_bytes)

    def test_logging_config_defaults_env_overrides_and_validation(self):
        old_config = Path(self.temp_dir.name) / 'old-config.yaml'
        old_config.write_text(_minimal_config(), encoding='utf-8')
        with patch.dict(os.environ, {}, clear=True):
            config = BaseConfig(str(old_config))
        self.assertEqual(config.LOG_LEVEL, 'INFO')
        self.assertEqual(config.LOG_RETENTION_DAYS, 7)
        self.assertEqual(config.LOG_MAX_ENTRIES, 20000)
        self.assertEqual(config.LOG_MAX_DB_MB, 10)

        logging_block = textwrap.dedent(
            """
            logging:
              level: WARNING
              retention_days: 9
              max_entries: 300
              max_db_mb: 2
            """
        )
        new_config = Path(self.temp_dir.name) / 'new-config.yaml'
        new_config.write_text(_minimal_config(logging_block), encoding='utf-8')
        with patch.dict(
            os.environ,
            {
                'LOG_LEVEL': 'debug',
                'LOG_RETENTION_DAYS': '11',
                'LOG_MAX_ENTRIES': '400',
                'LOG_MAX_DB_MB': '3',
            },
            clear=True,
        ):
            config = BaseConfig(str(new_config))
        self.assertEqual(config.LOG_LEVEL, 'DEBUG')
        self.assertEqual(config.LOG_RETENTION_DAYS, 11)
        self.assertEqual(config.LOG_MAX_ENTRIES, 400)
        self.assertEqual(config.LOG_MAX_DB_MB, 3)

        invalid_config = Path(self.temp_dir.name) / 'invalid-config.yaml'
        invalid_config.write_text(
            _minimal_config(
                textwrap.dedent(
                    """
                    logging:
                      level: INFO
                      retention_days: 0
                      max_entries: 99
                      max_db_mb: 0
                    """
                )
            ),
            encoding='utf-8',
        )
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(ValueError):
                BaseConfig(str(invalid_config))


if __name__ == '__main__':
    unittest.main()
