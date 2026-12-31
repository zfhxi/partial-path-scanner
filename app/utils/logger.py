import atexit
import _thread
import logging
import os
import sys
import time
from collections import deque

from .log_store import (
    LEVEL_NUMBERS,
    VALID_SOURCES,
    LogStore,
    sanitize_exception,
    sanitize_message,
    validate_source,
)


LOG_FORMAT = '[%(levelname)s] [%(asctime)s] [%(filename)s:%(lineno)d] %(message)s'
DATE_FORMAT = '%Y-%m-%d %H:%M:%S'
EXCEPTION_FORMATTER = logging.Formatter()
DEFAULT_MAXSIZE = 4096
DEFAULT_BATCH_SIZE = 50
DEFAULT_FLUSH_INTERVAL = 0.2
DEFAULT_PRUNE_EVERY_ENTRIES = 200
DEFAULT_PRUNE_INTERVAL = 60.0


def _native_thread_attr(name):
    if 'gevent.monkey' in sys.modules:
        try:
            from gevent import monkey

            if monkey.is_module_patched('threading'):
                return monkey.get_original('_thread', name)
        except Exception:
            pass
    return getattr(_thread, name)


def _raw_lock():
    return _native_thread_attr('allocate_lock')()


class _NativeEvent:
    """A coalescing binary event backed only by native OS thread primitives."""

    def __init__(self):
        self._state_lock = _raw_lock()
        self._event_lock = _raw_lock()
        self._event_lock.acquire()
        self._signaled = False

    def set(self):
        with self._state_lock:
            if self._signaled:
                return False
            self._signaled = True
            self._event_lock.release()
            return True

    def wait(self, timeout=None):
        if timeout is None:
            acquired = self._event_lock.acquire()
        else:
            acquired = self._event_lock.acquire(True, max(0.0, float(timeout)))
        if not acquired:
            return False
        with self._state_lock:
            self._signaled = False
        return True

    def is_set(self):
        with self._state_lock:
            return self._signaled


class _NativeThread:
    """Minimal OS-thread wrapper that uses the unpatched _thread primitives."""

    def __init__(self, target, name='', daemon=True):
        self._target = target
        self._name = name
        self.daemon = bool(daemon)
        self._done = _NativeEvent()
        self._started = False
        self._ident = None

    @property
    def name(self):
        return self._name

    @property
    def ident(self):
        return self._ident

    def start(self):
        if self._started:
            raise RuntimeError('thread already started')
        self._started = True

        def run():
            try:
                self._target()
            finally:
                self._done.set()

        self._ident = _native_thread_attr('start_new_thread')(run, ())

    def join(self, timeout=None):
        if not self._started:
            raise RuntimeError('cannot join thread before it is started')
        if timeout is None:
            while not self._done.is_set():
                time.sleep(0.01)
            return
        deadline = time.monotonic() + max(0.0, float(timeout))
        while not self._done.is_set():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            time.sleep(min(0.01, remaining))

    def is_alive(self):
        return self._started and not self._done.is_set()


class _BoundedQueue:
    """A bounded deque using native OS-thread synchronization under gevent."""

    def __init__(self, maxsize):
        self.maxsize = max(1, int(maxsize))
        self._reset()

    def _reset(self):
        self._items = deque()
        self._lock = _raw_lock()
        self._wake = _NativeEvent()
        self._stopped = False
        self._dropped = 0

    def reset_after_fork(self):
        self._reset()

    def put_nowait(self, item, wake=False):
        with self._lock:
            dropped = 0
            if len(self._items) >= self.maxsize:
                self._items.popleft()
                self._dropped += 1
                dropped = 1
            self._items.append(item)
            size = len(self._items)
        if wake or size >= self.maxsize:
            self._wake.set()
        return dropped, size

    def wait_for_work(self, timeout, on_wait=None):
        while True:
            with self._lock:
                if self._items or self._stopped:
                    return True
            if on_wait is not None:
                on_wait()
            signaled = self._wake.wait(timeout)
            with self._lock:
                if self._items or self._stopped:
                    return True
            if not signaled:
                return False

    def take_batch(self, max_items):
        with self._lock:
            count = min(len(self._items), max(1, int(max_items)))
            return [self._items.popleft() for _index in range(count)]

    def stop(self):
        with self._lock:
            self._stopped = True
        self._wake.set()

    def wake(self):
        self._wake.set()

    @property
    def stopped(self):
        return self._stopped

    def qsize(self):
        with self._lock:
            return len(self._items)

    def empty(self):
        return self.qsize() == 0

    @property
    def dropped_count(self):
        with self._lock:
            return self._dropped


class _SourceFilter(logging.Filter):
    def __init__(self, source):
        super().__init__()
        self.source = validate_source(source)
        self._pps_source_filter = True

    def filter(self, record):
        record.source = self.source
        return True


def _process_source():
    if os.getenv('CELERY_WORKER', '0') == '1':
        return 'celery'
    if 'celery' in os.path.basename(sys.argv[0]).lower():
        return 'celery'
    return 'web'


def _record_level(record):
    level_no = int(getattr(record, 'levelno', 20))
    if level_no >= 50:
        return 'CRITICAL'
    if level_no >= 40:
        return 'ERROR'
    if level_no >= 30:
        return 'WARNING'
    if level_no >= 20:
        return 'INFO'
    return 'DEBUG'


class SQLiteLogHandler(logging.Handler):
    """Queue structured records and batch-write them to a SQLite WAL ring store."""

    def __init__(
        self,
        db_path=None,
        retention_days=7,
        max_entries=20000,
        max_db_mb=10,
        store=None,
        maxsize=DEFAULT_MAXSIZE,
        batch_size=DEFAULT_BATCH_SIZE,
        flush_interval=DEFAULT_FLUSH_INTERVAL,
        prune_every_entries=DEFAULT_PRUNE_EVERY_ENTRIES,
        prune_interval=DEFAULT_PRUNE_INTERVAL,
        clock=None,
        monotonic=None,
        auto_start=True,
        default_source=None,
    ):
        super().__init__()
        self.store = store or LogStore(
            db_path=db_path,
            retention_days=retention_days,
            max_entries=max_entries,
            max_db_mb=max_db_mb,
            clock=clock,
            initialize=False,
        )
        self._queue = _BoundedQueue(maxsize)
        self.batch_size = max(1, int(batch_size))
        self.flush_interval = max(0.01, float(flush_interval))
        self.prune_every_entries = max(1, int(prune_every_entries))
        self.prune_interval = max(0.0, float(prune_interval))
        self._clock = clock or time.time
        self._monotonic = monotonic or time.monotonic
        self._default_source = validate_source(default_source or _process_source())
        self._auto_start = bool(auto_start)
        self._flush_lock = _raw_lock()
        self._thread_lock = _raw_lock()
        self._thread = None
        self._closed = False
        self._inserted_since_prune = 0
        self._last_prune_at = self._monotonic()
        _HANDLERS.append(self)
        if self._auto_start:
            self._start_worker()

    @property
    def queue(self):
        return self._queue

    @property
    def dropped_count(self):
        return self._queue.dropped_count

    def set_default_source(self, source):
        self._default_source = validate_source(source)

    def _infer_source(self, record):
        explicit = getattr(record, 'source', None)
        if explicit in VALID_SOURCES:
            return explicit

        name = (getattr(record, 'name', '') or '').lower()
        import threading

        thread_name = threading.current_thread().name.lower()
        if 'celery' in name:
            return 'celery'
        if 'apscheduler' in name or 'flask_apscheduler' in name:
            return 'scheduler'
        if 'scheduler' in thread_name:
            return 'scheduler'
        if name == 'system' or name.startswith('system.'):
            return 'system'
        if name in ('root', '__main__'):
            return 'system'
        return self._default_source

    def _format_exception(self, record):
        if record.exc_info:
            return sanitize_exception(EXCEPTION_FORMATTER.formatException(record.exc_info))
        if record.exc_text:
            return sanitize_exception(record.exc_text)
        return ''

    def _build_entry(self, record):
        message = sanitize_message(record.getMessage())
        module = f'{record.filename}:{record.lineno}' if record.filename else ''
        return {
            'ts': float(record.created),
            'level': _record_level(record),
            'source': self._infer_source(record),
            'logger_name': str(record.name),
            'module': module,
            'pid': int(record.process or os.getpid()),
            'message': message,
            'exception': self._format_exception(record),
        }

    def emit(self, record):
        try:
            if self._closed:
                return
            entry = self._build_entry(record)
            immediate = LEVEL_NUMBERS[entry['level']] >= LEVEL_NUMBERS['ERROR']
            dropped, size = self._queue.put_nowait(entry, wake=immediate)
            if dropped:
                return
            if size >= self.batch_size:
                self._queue.wake()
            if self._thread is None and self._auto_start and not self._closed:
                self._start_worker()
        except Exception:
            self.handleError(record)

    def _start_worker(self):
        with self._thread_lock:
            if self._thread is not None or self._closed:
                return
            ready = _NativeEvent()
            thread = _NativeThread(
                target=lambda: self._run(ready),
                name='sqlite-log-flusher',
                daemon=True,
            )
            thread.start()
            deadline = time.monotonic() + 1.0
            while (
                not ready.is_set()
                and thread.is_alive()
                and time.monotonic() < deadline
            ):
                time.sleep(0.001)
            self._thread = thread

    def _stop_worker(self):
        self._queue.stop()
        self._queue.wake()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=2.0)
        self._thread = None

    def _write_batch(self, batch):
        if not batch:
            return
        try:
            self.store.insert_entries(batch)
            self._inserted_since_prune += len(batch)
            now_monotonic = self._monotonic()
            should_prune = (
                self._inserted_since_prune >= self.prune_every_entries
                or now_monotonic - self._last_prune_at >= self.prune_interval
            )
            if should_prune:
                self.store.prune(now=self._clock())
                self._inserted_since_prune = 0
                self._last_prune_at = now_monotonic
        except Exception:
            error_record = logging.makeLogRecord(
                {
                    'name': __name__,
                    'levelno': logging.ERROR,
                    'levelname': 'ERROR',
                    'msg': 'SQLite 日志写入失败',
                    'exc_info': sys.exc_info(),
                }
            )
            self.handleError(error_record)

    def _run(self, ready=None):
        try:
            while True:
                self._queue.wait_for_work(
                    self.flush_interval,
                    ready.set if ready is not None else None,
                )
                with self._flush_lock:
                    batch = self._queue.take_batch(self.batch_size)
                    if batch:
                        self._write_batch(batch)
                if self._queue.stopped and self._queue.empty():
                    break
        except Exception:
            error_record = logging.makeLogRecord(
                {
                    'name': __name__,
                    'levelno': logging.ERROR,
                    'levelname': 'ERROR',
                    'msg': 'SQLite 日志刷盘线程异常退出',
                    'exc_info': sys.exc_info(),
                }
            )
            self.handleError(error_record)

    def flush(self):
        if self._closed and self._queue.empty():
            return
        with self._flush_lock:
            while True:
                batch = self._queue.take_batch(self.batch_size)
                if not batch:
                    break
                self._write_batch(batch)

    def prune(self, now=None):
        self.flush()
        return self.store.prune(now=now)

    def reconfigure(
        self,
        *,
        db_path=None,
        retention_days=7,
        max_entries=20000,
        max_db_mb=10,
    ):
        self._stop_worker()
        self.flush()
        self.store = LogStore(
            db_path=db_path,
            retention_days=retention_days,
            max_entries=max_entries,
            max_db_mb=max_db_mb,
            clock=self._clock,
            initialize=False,
        )
        self._queue.reset_after_fork()
        self._flush_lock = _raw_lock()
        self._thread_lock = _raw_lock()
        self._inserted_since_prune = 0
        self._last_prune_at = self._monotonic()
        if self._auto_start and not self._closed:
            self._start_worker()
        return self

    def close(self):
        if self._closed:
            return
        self._closed = True
        self._stop_worker()
        self.flush()
        super().close()

    def _reset_after_fork(self):
        logging.Handler._at_fork_reinit(self)
        self._queue.reset_after_fork()
        self._flush_lock = _raw_lock()
        self._thread_lock = _raw_lock()
        self._thread = None
        self._inserted_since_prune = 0
        self._last_prune_at = self._monotonic()
        if self._auto_start and not self._closed:
            self._start_worker()


_HANDLERS = []
_STORE_HANDLER = None


def _reset_handlers_after_fork():
    for handler in list(_HANDLERS):
        try:
            handler._reset_after_fork()
        except Exception:
            pass


if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_reset_handlers_after_fork)


def _console_handler():
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter(LOG_FORMAT, datefmt=DATE_FORMAT))
    handler._pps_console_handler = True
    return handler


def _reachable_handlers(logger):
    handlers = []
    current = logger
    while current is not None:
        handlers.extend(current.handlers)
        if not current.propagate:
            break
        current = current.parent
    return handlers


def _configure_root_logger():
    global _STORE_HANDLER
    root = logging.getLogger()
    if _STORE_HANDLER is None:
        _STORE_HANDLER = SQLiteLogHandler()
    if not getattr(root, '_pps_logging_configured', False):
        root.addHandler(_console_handler())
        root.addHandler(_STORE_HANDLER)
        root.setLevel(logging.INFO)
        root._pps_logging_configured = True
    elif _STORE_HANDLER not in _reachable_handlers(root):
        root.addHandler(_STORE_HANDLER)
    return root


def _handler_in_chain(logger, handler):
    return handler in _reachable_handlers(logger)


def configure_logging(
    level='INFO',
    retention_days=7,
    max_entries=20000,
    max_db_mb=10,
    db_path=None,
):
    root = _configure_root_logger()
    normalized_level = str(level).strip().upper()
    if normalized_level not in LEVEL_NUMBERS:
        raise ValueError('level 必须是 DEBUG、INFO、WARNING、ERROR、CRITICAL 之一')
    _STORE_HANDLER.reconfigure(
        db_path=db_path,
        retention_days=retention_days,
        max_entries=max_entries,
        max_db_mb=max_db_mb,
    )
    root.setLevel(getattr(logging, normalized_level))
    return _STORE_HANDLER


def getLogStore():
    _configure_root_logger()
    return _STORE_HANDLER.store


def get_log_store():
    return getLogStore()


def get_log_store_handler():
    _configure_root_logger()
    return _STORE_HANDLER


def getLogger(name, source=None):
    _configure_root_logger()
    logger = logging.getLogger(name)
    if source is not None:
        source = validate_source(source)
        if not any(
            getattr(item, '_pps_source_filter', False) and item.source == source
            for item in logger.filters
        ):
            logger.addFilter(_SourceFilter(source))
    return logger


def setLogger(_logger, name=None):
    _configure_root_logger()
    source = validate_source(name) if name in VALID_SOURCES else None
    if source is not None:
        _STORE_HANDLER.set_default_source(source)
        if not any(
            getattr(item, '_pps_source_filter', False) and item.source == source
            for item in _logger.filters
        ):
            _logger.addFilter(_SourceFilter(source))
    if not _handler_in_chain(_logger, _STORE_HANDLER):
        _logger.addHandler(_STORE_HANDLER)
    return _logger


def _atexit_flush_all():
    for handler in list(_HANDLERS):
        try:
            handler.flush()
        except Exception:
            pass


atexit.register(_atexit_flush_all)
