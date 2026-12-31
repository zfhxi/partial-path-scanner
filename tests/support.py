import sys
import types
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]


def install_app_package():
    existing = sys.modules.get('app')
    if existing is not None and getattr(existing, '__path__', None):
        return
    package = types.ModuleType('app')
    package.__package__ = 'app'
    package.__path__ = [str(REPO_ROOT / 'app')]
    sys.modules['app'] = package
