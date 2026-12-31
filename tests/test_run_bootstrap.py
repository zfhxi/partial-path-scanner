import runpy
import sys
import types
import unittest
from unittest.mock import patch

from tests.support import REPO_ROOT


class RunBootstrapTest(unittest.TestCase):
    def test_gevent_and_grpc_initialize_before_app_import(self):
        events = []

        gevent_module = types.ModuleType('gevent')
        gevent_module.__path__ = []
        monkey_module = types.ModuleType('gevent.monkey')
        monkey_module.patch_all = lambda *args, **kwargs: events.append('patch_all')
        pywsgi_module = types.ModuleType('gevent.pywsgi')
        pywsgi_module.WSGIServer = object
        gevent_module.monkey = monkey_module
        gevent_module.pywsgi = pywsgi_module

        grpc_module = types.ModuleType('grpc')
        grpc_module.__path__ = []
        experimental_module = types.ModuleType('grpc.experimental')
        experimental_module.__path__ = []
        grpc_gevent_module = types.ModuleType('grpc.experimental.gevent')
        grpc_gevent_module.init_gevent = lambda: events.append('init_gevent')
        experimental_module.gevent = grpc_gevent_module
        grpc_module.experimental = experimental_module

        app_module = types.ModuleType('app')

        def app_getattr(name):
            if name == 'app':
                events.append('import_app')
                return object()
            if name == 'FLASK_DEBUG':
                return False
            raise AttributeError(name)

        app_module.__getattr__ = app_getattr

        modules = {
            'gevent': gevent_module,
            'gevent.monkey': monkey_module,
            'gevent.pywsgi': pywsgi_module,
            'grpc': grpc_module,
            'grpc.experimental': experimental_module,
            'grpc.experimental.gevent': grpc_gevent_module,
            'app': app_module,
        }
        with patch.dict(sys.modules, modules):
            runpy.run_path(str(REPO_ROOT / 'run.py'), run_name='test_run')

        self.assertEqual(events, ['patch_all', 'init_gevent', 'import_app'])


if __name__ == '__main__':
    unittest.main()
