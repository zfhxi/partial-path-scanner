import logging
from pathlib import Path


LOG_DIR = Path(__file__).resolve().parents[2] / 'log'
LOG_DIR.mkdir(parents=True, exist_ok=True)
FORMAT = '[%(levelname)s] [%(asctime)s] [%(filename)s:%(lineno)d] %(message)s'


class FileHandlerFilter(logging.Filter):
    def filter(self, record):
        return "internal.py" not in record.getMessage()


def _file_handler(path):
    handler = logging.FileHandler(path, encoding='utf-8')
    handler.setFormatter(logging.Formatter(FORMAT))
    handler.addFilter(FileHandlerFilter())
    return handler


def _configure_root_logger():
    root = logging.getLogger()
    if getattr(root, '_pps_logging_configured', False):
        return

    root.setLevel(logging.INFO)
    console_handler = logging.StreamHandler()
    console_handler.setFormatter(logging.Formatter(FORMAT))
    console_handler.addFilter(FileHandlerFilter())
    root.addHandler(console_handler)
    root.addHandler(_file_handler(LOG_DIR / 'app.log'))
    root._pps_logging_configured = True


_configure_root_logger()


def getLogger(name):
    return logging.getLogger(name)


def setLogger(_logger, name=None):
    if name == 'celery':
        target = str(LOG_DIR / 'celery_task.log')
        if not any(getattr(handler, 'baseFilename', None) == target for handler in _logger.handlers):
            _logger.addHandler(_file_handler(target))
        _logger.addFilter(FileHandlerFilter())
    return _logger
