import errno
import unittest
from unittest.mock import Mock, patch

import grpc

from tests.support import install_app_package

install_app_package()

from app.utils import extra_extensions


class FakeRpcError(grpc.RpcError):
    def __init__(self, code):
        super().__init__(str(code))
        self._code = code

    def code(self):
        return self._code


class FakeStub:
    def __init__(self):
        self.calls = []

    def FindFileByPath(self, request, **kwargs):
        self.calls.append(('FindFileByPath', request, kwargs))
        return 'attr-result'

    def GetSubFiles(self, request, **kwargs):
        self.calls.append(('GetSubFiles', request, kwargs))
        return ['file-result']


class FakeChannel:
    def close(self):
        return None


class FakeFileSystem:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = []

    def _run(self, method, *args):
        self.calls.append((method, args))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def attr(self, *args):
        return self._run('attr', *args)

    def exists(self, *args):
        return self._run('exists', *args)

    def is_dir(self, *args):
        return self._run('is_dir', *args)

    def listdir_attr(self, *args):
        return self._run('listdir_attr', *args)


class StorageWrapperTest(unittest.TestCase):
    def _wrapper(self, file_system, provider='clouddrive2'):
        wrapper = extra_extensions.FlaskStorageClientWrapper()
        wrapper.provider = provider
        wrapper.timeout = 15.0
        wrapper.fs = file_system
        return wrapper

    def test_stub_injects_default_timeout(self):
        raw_stub = FakeStub()
        stub = extra_extensions._TimeoutGrpcStub(raw_stub, 15.0)

        self.assertEqual(stub.FindFileByPath('request'), 'attr-result')
        self.assertEqual(stub.GetSubFiles('request'), ['file-result'])
        self.assertEqual(
            [call[2] for call in raw_stub.calls],
            [{'timeout': 15.0}, {'timeout': 15.0}],
        )

    def test_stub_preserves_explicit_timeout(self):
        raw_stub = FakeStub()
        stub = extra_extensions._TimeoutGrpcStub(raw_stub, 15.0)

        stub.FindFileByPath('request', timeout=2.5)

        self.assertEqual(raw_stub.calls[0][2], {'timeout': 2.5})

    def test_clouddrive_client_wraps_its_stub(self):
        raw_stub = FakeStub()
        client = object.__new__(extra_extensions._TimeoutCloudDriveClient)
        client.__dict__['_rpc_timeout'] = 15.0
        client.__dict__['channel'] = FakeChannel()

        with patch(
            'clouddrive.client.CloudDrive_pb2_grpc.CloudDriveFileSrvStub',
            return_value=raw_stub,
        ):
            wrapped_stub = client.stub
            self.assertIsInstance(wrapped_stub, extra_extensions._TimeoutGrpcStub)
            self.assertEqual(wrapped_stub.FindFileByPath('request'), 'attr-result')

        self.assertEqual(raw_stub.calls[0][2], {'timeout': 15.0})

    def test_init_app_uses_configured_timeout(self):
        class FakeApp:
            def __init__(self, timeout):
                self.config = {
                    'STORAGE_PROVIDER': 'clouddrive2',
                    'STORAGE_HOST': 'http://storage',
                    'STORAGE_USERNAME': 'user',
                    'STORAGE_PASSWORD': 'password',
                }
                if timeout is not None:
                    self.config['STORAGE_TIMEOUT'] = timeout
                self.extensions = {}

        wrapper = extra_extensions.FlaskStorageClientWrapper()
        wrapper.connect_fs = Mock()
        wrapper.init_app(FakeApp(None))
        self.assertEqual(wrapper.timeout, extra_extensions.DEFAULT_CLOUDDRIVE_RPC_TIMEOUT)

        wrapper = extra_extensions.FlaskStorageClientWrapper()
        wrapper.connect_fs = Mock()
        wrapper.init_app(FakeApp(4.5))
        self.assertEqual(wrapper.timeout, 4.5)

    def test_wrapper_does_not_pass_unsupported_timeout_to_file_system(self):
        file_system = FakeFileSystem([{'isDirectory': True}])
        wrapper = self._wrapper(file_system)

        self.assertEqual(wrapper.attr('/root'), {'isDirectory': True})
        self.assertEqual(file_system.calls, [('attr', ('/root',))])

    def test_grpc_deadline_becomes_storage_timeout(self):
        rpc_error = FakeRpcError(grpc.StatusCode.DEADLINE_EXCEEDED)
        wrapper = self._wrapper(FakeFileSystem([rpc_error]))

        with self.assertRaises(extra_extensions.StorageTimeoutError):
            wrapper.attr('/root')

    def test_grpc_rpc_error_becomes_storage_upstream_error(self):
        rpc_error = FakeRpcError(grpc.StatusCode.UNAVAILABLE)
        wrapper = self._wrapper(FakeFileSystem([rpc_error]))

        with self.assertRaises(extra_extensions.StorageUpstreamError):
            wrapper.attr('/root')

    def test_oserror_with_deadline_cause_becomes_storage_timeout(self):
        rpc_error = FakeRpcError(grpc.StatusCode.DEADLINE_EXCEEDED)
        os_error = OSError(errno.EIO, 'deadline exceeded')
        os_error.__cause__ = rpc_error
        wrapper = self._wrapper(FakeFileSystem([os_error]))

        with self.assertRaises(extra_extensions.StorageTimeoutError):
            wrapper.attr('/root')

    def test_file_not_found_is_preserved(self):
        rpc_error = FakeRpcError(grpc.StatusCode.NOT_FOUND)
        missing = FileNotFoundError(errno.ENOENT, 'missing', '/missing')
        missing.__cause__ = rpc_error
        wrapper = self._wrapper(FakeFileSystem([missing]))

        with self.assertRaises(FileNotFoundError):
            wrapper.attr('/missing')

    def test_existing_reconnect_behavior_is_preserved(self):
        first_error = OSError(errno.EIO, 'Failed to connect to remote host')
        wrapper = self._wrapper(FakeFileSystem([first_error]))
        good_file_system = FakeFileSystem([{'isDirectory': True}])
        wrapper.connect_fs = Mock(
            side_effect=lambda: setattr(wrapper, 'fs', good_file_system)
        )

        self.assertEqual(wrapper.attr('/root'), {'isDirectory': True})
        wrapper.connect_fs.assert_called_once_with()
        self.assertEqual(good_file_system.calls, [('attr', ('/root',))])

    def test_openlist_exception_type_is_not_changed(self):
        wrapper = self._wrapper(FakeFileSystem([TimeoutError('slow')]), provider='openlist')

        with self.assertRaises(TimeoutError):
            wrapper.attr('/root')


if __name__ == '__main__':
    unittest.main()
