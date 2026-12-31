import math
import os
import sqlite3
import time
import unicodedata
from datetime import datetime
from pathlib import Path


VALID_LEVELS = ('DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL')
VALID_SOURCES = ('web', 'celery', 'scheduler', 'system')
LEVEL_NUMBERS = {
    'DEBUG': 10,
    'INFO': 20,
    'WARNING': 30,
    'ERROR': 40,
    'CRITICAL': 50,
}

MESSAGE_MAX_LENGTH = 4096
EXCEPTION_MAX_LENGTH = 8192
TRUNCATION_MARKER = '…'

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS log_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    level TEXT NOT NULL,
    level_no INTEGER NOT NULL,
    source TEXT NOT NULL,
    logger_name TEXT NOT NULL,
    module TEXT NOT NULL,
    pid INTEGER NOT NULL,
    message TEXT NOT NULL,
    exception TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_log_entries_ts
    ON log_entries (ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_log_entries_level_id
    ON log_entries (level, id DESC);
CREATE INDEX IF NOT EXISTS idx_log_entries_source_id
    ON log_entries (source, id DESC);
"""

INSERT_SQL = """
INSERT INTO log_entries (
    ts, level, level_no, source, logger_name, module, pid, message, exception
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
"""

SELECT_COLUMNS = """
id, ts, level, level_no, source, logger_name, module, pid, message, exception
"""


def default_db_path():
    return Path(__file__).resolve().parents[2] / 'log' / 'logs.db'


def _validate_integer(value, name, minimum):
    if isinstance(value, bool):
        raise ValueError(f'{name} 必须是整数')
    if isinstance(value, float) and not value.is_integer():
        raise ValueError(f'{name} 必须是整数')
    try:
        result = int(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(f'{name} 必须是整数') from exc
    if result < minimum:
        raise ValueError(f'{name} 不能小于 {minimum}')
    return result


def validate_level(value):
    if not isinstance(value, str):
        raise ValueError(f'日志级别必须是 {"、".join(VALID_LEVELS)} 之一')
    level = value.strip().upper()
    if level not in VALID_LEVELS:
        raise ValueError(f'日志级别必须是 {"、".join(VALID_LEVELS)} 之一')
    return level


def validate_source(value):
    if not isinstance(value, str):
        raise ValueError(f'日志来源必须是 {"、".join(VALID_SOURCES)} 之一')
    source = value.strip().lower()
    if source not in VALID_SOURCES:
        raise ValueError(f'日志来源必须是 {"、".join(VALID_SOURCES)} 之一')
    return source


def _truncate(text, limit):
    if len(text) <= limit:
        return text
    return f'{text[: limit - len(TRUNCATION_MARKER)]}{TRUNCATION_MARKER}'


def sanitize_message(value, limit=MESSAGE_MAX_LENGTH):
    text = '' if value is None else str(value)
    cleaned = []
    for char in text:
        category = unicodedata.category(char)
        if category in ('Cc', 'Cf') or char in ('\u2028', '\u2029'):
            cleaned.append(' ')
        else:
            cleaned.append(char)
    text = ' '.join(''.join(cleaned).split())
    return _truncate(text, limit)


def sanitize_exception(value, limit=EXCEPTION_MAX_LENGTH):
    text = '' if value is None else str(value)
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    cleaned = []
    for char in text:
        category = unicodedata.category(char)
        if category == 'Cc' and char not in ('\n', '\t'):
            if char != '\x00':
                cleaned.append(' ')
        elif category == 'Cf' or char in ('\u2028', '\u2029'):
            cleaned.append(' ')
        else:
            cleaned.append(char)
    return _truncate(''.join(cleaned), limit)


def format_size(size_bytes):
    size = max(0, int(size_bytes))
    if size >= 1024 * 1024:
        return f'{size / (1024 * 1024):.2f} MiB'
    if size >= 1024:
        return f'{size / 1024:.2f} KiB'
    return f'{size} B'


def format_entry_times(timestamp):
    value = datetime.fromtimestamp(float(timestamp))
    return (
        value.strftime('%y/%m/%d %H:%M:%S'),
        value.strftime('%Y-%m-%d %H:%M:%S.%f')[:-3],
    )


class LogStore:
    """Process-safe ring buffer backed by one independent SQLite connection per operation."""

    def __init__(
        self,
        db_path=None,
        retention_days=7,
        max_entries=20000,
        max_db_mb=10,
        clock=None,
        initialize=True,
    ):
        self.db_path = Path(db_path or default_db_path()).expanduser()
        self.retention_days = _validate_integer(retention_days, 'retention_days', 1)
        self.max_entries = _validate_integer(max_entries, 'max_entries', 100)
        self.max_db_mb = _validate_integer(max_db_mb, 'max_db_mb', 1)
        self.max_db_bytes = self.max_db_mb * 1024 * 1024
        self._clock = clock or time.time
        self._initialized = False

        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        if initialize:
            self.initialize()

    def now(self):
        return float(self._clock())

    @property
    def wal_path(self):
        return Path(f'{self.db_path}-wal')

    def _open_connection(self):
        connection = sqlite3.connect(
            str(self.db_path),
            timeout=5.0,
            isolation_level=None,
        )
        connection.row_factory = sqlite3.Row
        try:
            connection.execute('PRAGMA auto_vacuum=INCREMENTAL')
            connection.execute('PRAGMA journal_mode=WAL')
            connection.execute('PRAGMA synchronous=NORMAL')
            connection.execute('PRAGMA busy_timeout=5000')
            connection.execute('PRAGMA temp_store=MEMORY')
        except Exception:
            connection.close()
            raise
        return connection

    def initialize(self):
        if self._initialized:
            return self

        def initialize_once():
            connection = self._open_connection()
            try:
                if connection.execute('PRAGMA auto_vacuum').fetchone()[0] != 2:
                    connection.execute('VACUUM')
                connection.executescript(SCHEMA_SQL)
            finally:
                connection.close()

        self._retry(initialize_once)
        self._initialized = True
        return self

    def _ensure_initialized(self):
        if not self._initialized:
            self.initialize()

    @staticmethod
    def _is_locked_error(exc):
        message = str(exc).lower()
        return 'locked' in message or 'busy' in message

    def _retry(self, operation, attempts=5):
        for attempt in range(attempts):
            try:
                return operation()
            except sqlite3.OperationalError as exc:
                if not self._is_locked_error(exc) or attempt == attempts - 1:
                    raise
                delay = min(0.05 * (2 ** attempt), 1.0)
                time.sleep(delay)

    def _normalize_entry(self, entry):
        if not isinstance(entry, dict):
            raise ValueError('日志条目必须是字典')
        level = validate_level(entry.get('level', 'INFO'))
        source = validate_source(entry.get('source', 'system'))
        try:
            timestamp = float(entry.get('ts', self.now()))
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError('ts 必须是数字') from exc
        if not math.isfinite(timestamp):
            raise ValueError('ts 必须是有限数字')

        pid = _validate_integer(entry.get('pid', os.getpid()), 'pid', 0)
        logger_name = '' if entry.get('logger_name') is None else str(entry.get('logger_name'))
        module = '' if entry.get('module') is None else str(entry.get('module'))
        message = sanitize_message(entry.get('message', ''))
        exception = sanitize_exception(entry.get('exception', ''))
        return (
            timestamp,
            level,
            LEVEL_NUMBERS[level],
            source,
            logger_name,
            module,
            pid,
            message,
            exception,
        )

    def insert_entry(self, entry=None, **kwargs):
        if entry is None:
            entry = kwargs
        elif kwargs:
            merged = dict(entry)
            merged.update(kwargs)
            entry = merged
        row = self._normalize_entry(entry)
        self._ensure_initialized()

        def write_once():
            connection = self._open_connection()
            try:
                connection.execute('BEGIN IMMEDIATE')
                cursor = connection.execute(INSERT_SQL, row)
                entry_id = int(cursor.lastrowid)
                connection.execute('COMMIT')
                return entry_id
            except Exception:
                if connection.in_transaction:
                    connection.execute('ROLLBACK')
                raise
            finally:
                connection.close()

        return self._retry(write_once)

    append = insert_entry

    def insert_entries(self, entries):
        rows = [self._normalize_entry(entry) for entry in entries]
        if not rows:
            return 0
        self._ensure_initialized()

        def write_once():
            connection = self._open_connection()
            try:
                connection.execute('BEGIN IMMEDIATE')
                connection.executemany(INSERT_SQL, rows)
                connection.execute('COMMIT')
                return len(rows)
            except Exception:
                if connection.in_transaction:
                    connection.execute('ROLLBACK')
                raise
            finally:
                connection.close()

        return self._retry(write_once)

    write_batch = insert_entries

    def _filter_sql(self, levels=None, source=None, module=None, q=None, since_ts=None):
        clauses = []
        params = []
        if levels:
            if isinstance(levels, str):
                levels = levels.split(',')
            normalized = [validate_level(level) for level in levels]
            placeholders = ', '.join('?' for _level in normalized)
            clauses.append(f'level IN ({placeholders})')
            params.extend(normalized)
        normalized_source = None if source is None else str(source).strip().lower()
        if normalized_source not in (None, '', 'all'):
            clauses.append('source = ?')
            params.append(validate_source(normalized_source))
        if module:
            clauses.append('instr(lower(module), lower(?)) > 0')
            params.append(str(module))
        if q:
            pattern = str(q)
            clauses.append(
                '('
                'instr(lower(message), lower(?)) > 0 OR '
                'instr(lower(module), lower(?)) > 0 OR '
                'instr(lower(logger_name), lower(?)) > 0 OR '
                'instr(lower(exception), lower(?)) > 0'
                ')'
            )
            params.extend([pattern, pattern, pattern, pattern])
        if since_ts is not None:
            clauses.append('ts >= ?')
            params.append(float(since_ts))
        if not clauses:
            return '1 = 1', []
        return ' AND '.join(clauses), params

    @staticmethod
    def _row_dict(row):
        return dict(row)

    def _scalar(self, sql, params=()):
        def read_once():
            connection = self._open_connection()
            try:
                row = connection.execute(sql, params).fetchone()
                return row[0] if row is not None else None
            finally:
                connection.close()

        return self._retry(read_once)

    def query_entries(
        self,
        levels=None,
        source=None,
        module=None,
        q=None,
        since_ts=None,
        before_id=None,
        after_id=None,
        limit=200,
    ):
        limit = _validate_integer(limit, 'limit', 1)
        if limit > 500:
            raise ValueError('limit 不能大于 500')
        if before_id is not None:
            before_id = _validate_integer(before_id, 'before_id', 0)
        if after_id is not None:
            after_id = _validate_integer(after_id, 'after_id', 0)
        self._ensure_initialized()

        base_where, base_params = self._filter_sql(levels, source, module, q, since_ts)

        def read_once():
            connection = self._open_connection()
            try:
                matched_total = connection.execute(
                    f'SELECT COUNT(*) FROM log_entries WHERE {base_where}',
                    base_params,
                ).fetchone()[0]
                latest_global_id = connection.execute(
                    'SELECT COALESCE(MAX(id), 0) FROM log_entries'
                ).fetchone()[0]

                clauses = [base_where]
                params = list(base_params)
                if before_id is not None:
                    clauses.append('id < ?')
                    params.append(before_id)
                if after_id is not None:
                    clauses.append('id > ?')
                    params.append(after_id)
                scoped_where = ' AND '.join(clauses)

                incremental_only = after_id is not None and before_id is None
                order = 'ASC' if incremental_only else 'DESC'
                rows = connection.execute(
                    f'SELECT {SELECT_COLUMNS} FROM log_entries '
                    f'WHERE {scoped_where} ORDER BY id {order} LIMIT ?',
                    [*params, limit],
                ).fetchall()
                entries = [self._row_dict(row) for row in rows]
                if not incremental_only:
                    entries.reverse()

                has_more_before = False
                if entries and not incremental_only:
                    oldest_id = entries[0]['id']
                    older_clauses = [base_where, 'id < ?']
                    older_params = [*base_params, oldest_id]
                    if after_id is not None:
                        older_clauses.append('id > ?')
                        older_params.append(after_id)
                    has_more_before = connection.execute(
                        f'SELECT 1 FROM log_entries '
                        f'WHERE {" AND ".join(older_clauses)} LIMIT 1',
                        older_params,
                    ).fetchone() is not None

                oldest_id = entries[0]['id'] if entries else None
                newest_id = entries[-1]['id'] if entries else None
                return {
                    'entries': entries,
                    'has_more_before': has_more_before,
                    'oldest_id': oldest_id,
                    'newest_id': newest_id,
                    'latest_global_id': int(latest_global_id or 0),
                    'matched_total': int(matched_total),
                }
            finally:
                connection.close()

        return self._retry(read_once)

    query = query_entries

    def iter_entries(self, levels=None, source=None, module=None, q=None, since_ts=None, batch_size=500):
        batch_size = _validate_integer(batch_size, 'batch_size', 1)
        self._ensure_initialized()
        base_where, base_params = self._filter_sql(levels, source, module, q, since_ts)

        def open_reader():
            return self._open_connection()

        connection = self._retry(open_reader)
        last_id = 0
        try:
            while True:
                def fetch_once():
                    return connection.execute(
                        f'SELECT {SELECT_COLUMNS} FROM log_entries '
                        f'WHERE {base_where} AND id > ? ORDER BY id ASC LIMIT ?',
                        [*base_params, last_id, batch_size],
                    ).fetchall()

                rows = self._retry(fetch_once)
                if not rows:
                    break
                for row in rows:
                    entry = self._row_dict(row)
                    last_id = entry['id']
                    yield entry
        finally:
            connection.close()

    def count_entries(self):
        self._ensure_initialized()
        return int(self._scalar('SELECT COUNT(*) FROM log_entries') or 0)

    def _delete_where(self, where, params=()):
        self._ensure_initialized()

        def delete_once():
            connection = self._open_connection()
            try:
                connection.execute('BEGIN IMMEDIATE')
                cursor = connection.execute(f'DELETE FROM log_entries WHERE {where}', params)
                deleted = max(0, int(cursor.rowcount))
                connection.execute('COMMIT')
                return deleted
            except Exception:
                if connection.in_transaction:
                    connection.execute('ROLLBACK')
                raise
            finally:
                connection.close()

        return self._retry(delete_once)

    def _delete_oldest(self, count):
        count = max(0, int(count))
        if count == 0:
            return 0
        self._ensure_initialized()

        def delete_once():
            connection = self._open_connection()
            try:
                connection.execute('BEGIN IMMEDIATE')
                cursor = connection.execute(
                    'DELETE FROM log_entries WHERE id IN ('
                    'SELECT id FROM log_entries ORDER BY ts ASC, id ASC LIMIT ?'
                    ')',
                    (count,),
                )
                deleted = max(0, int(cursor.rowcount))
                connection.execute('COMMIT')
                return deleted
            except Exception:
                if connection.in_transaction:
                    connection.execute('ROLLBACK')
                raise
            finally:
                connection.close()

        return self._retry(delete_once)

    def _checkpoint(self):
        self._ensure_initialized()

        def checkpoint_once():
            connection = self._open_connection()
            try:
                return connection.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
            finally:
                connection.close()

        return self._retry(checkpoint_once)

    def _incremental_vacuum(self):
        self._ensure_initialized()

        def vacuum_once():
            connection = self._open_connection()
            try:
                for _attempt in range(128):
                    free_pages = connection.execute('PRAGMA freelist_count').fetchone()[0]
                    if not free_pages:
                        break
                    connection.execute('PRAGMA incremental_vacuum(256)')
                    remaining = connection.execute('PRAGMA freelist_count').fetchone()[0]
                    if remaining >= free_pages:
                        break
            finally:
                connection.close()

        self._retry(vacuum_once)

    def _vacuum(self):
        self._ensure_initialized()

        def vacuum_once():
            connection = self._open_connection()
            try:
                connection.execute('VACUUM')
            finally:
                connection.close()

        self._retry(vacuum_once)

    def _reclaim_space(self, full_vacuum=False):
        if full_vacuum:
            self._vacuum()
        else:
            self._incremental_vacuum()
        self._checkpoint()
        if not full_vacuum:
            self._incremental_vacuum()
            self._checkpoint()

    def size_bytes(self):
        total = 0
        for path in (self.db_path, self.wal_path):
            try:
                total += path.stat().st_size
            except FileNotFoundError:
                pass
        return total

    db_size_bytes = size_bytes

    def db_size_display(self):
        return format_size(self.size_bytes())

    def clear(self, source='all'):
        if source is None or str(source).strip().lower() in ('', 'all'):
            normalized_source = 'all'
        else:
            normalized_source = validate_source(source)
        if normalized_source == 'all':
            deleted = self._delete_where('1 = 1')
        else:
            deleted = self._delete_where('source = ?', (normalized_source,))
        self._reclaim_space(full_vacuum=True)
        size = self.size_bytes()
        return {
            'deleted': int(deleted),
            'db_size_bytes': int(size),
            'db_size_display': format_size(size),
        }

    def prune(self, now=None):
        self._ensure_initialized()
        now = self.now() if now is None else float(now)
        size_before = self.size_bytes()
        cutoff = now - self.retention_days * 86400

        deleted_expired = self._delete_where('ts < ?', (cutoff,))
        count = self.count_entries()
        deleted_max_entries = 0
        if count > self.max_entries:
            deleted_max_entries = self._delete_oldest(count - self.max_entries)

        deleted_for_size = 0
        if deleted_expired or deleted_max_entries:
            self._reclaim_space(full_vacuum=self.count_entries() == 0)

        for _attempt in range(64):
            if self.size_bytes() <= self.max_db_bytes:
                break
            count = self.count_entries()
            if count == 0:
                self._reclaim_space(full_vacuum=True)
                break
            batch = max(1, math.ceil(count * 0.2))
            deleted = self._delete_oldest(batch)
            deleted_for_size += deleted
            if deleted == 0:
                break
            self._reclaim_space(full_vacuum=self.count_entries() == 0)

        size_after = self.size_bytes()
        return {
            'deleted_expired': int(deleted_expired),
            'deleted_max_entries': int(deleted_max_entries),
            'deleted_for_size': int(deleted_for_size),
            'deleted_total': int(deleted_expired + deleted_max_entries + deleted_for_size),
            'size_before': int(size_before),
            'size_after': int(size_after),
        }

    def _module_names(self, connection):
        rows = connection.execute('SELECT DISTINCT module FROM log_entries ORDER BY module').fetchall()
        modules = []
        seen = set()
        for row in rows:
            value = row[0]
            prefix, separator, suffix = value.rpartition(':')
            name = prefix if separator and suffix.isdigit() else value
            if name and name not in seen:
                seen.add(name)
                modules.append(name)
        return modules

    def get_meta(self):
        self._ensure_initialized()

        def read_once():
            connection = self._open_connection()
            try:
                total = connection.execute('SELECT COUNT(*) FROM log_entries').fetchone()[0]
                counts_by_level = {level: 0 for level in VALID_LEVELS}
                for row in connection.execute(
                    'SELECT level, COUNT(*) FROM log_entries GROUP BY level'
                ).fetchall():
                    if row[0] in counts_by_level:
                        counts_by_level[row[0]] = int(row[1])
                counts_by_source = {
                    row[0]: int(row[1])
                    for row in connection.execute(
                        'SELECT source, COUNT(*) FROM log_entries GROUP BY source ORDER BY source'
                    ).fetchall()
                }
                modules = self._module_names(connection)
                return {
                    'total_entries': int(total),
                    'counts_by_level': counts_by_level,
                    'counts_by_source': counts_by_source,
                    'sources': sorted(counts_by_source),
                    'modules': modules,
                }
            finally:
                connection.close()

        data = self._retry(read_once)
        size = self.size_bytes()
        data.update(
            {
                'db_size_bytes': int(size),
                'db_size_display': format_size(size),
                'retention_days': self.retention_days,
                'max_entries': self.max_entries,
                'max_db_mb': self.max_db_mb,
            }
        )
        return data
