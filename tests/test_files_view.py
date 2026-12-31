import errno
import time
import unittest
from urllib.parse import quote
from unittest.mock import patch

import grpc
from flask import Blueprint, Flask, render_template
from flask_login import UserMixin
from werkzeug.exceptions import HTTPException

from tests.support import REPO_ROOT, install_app_package

install_app_package()

from app.views import files as files_module
from app.extensions import login_manager
from app.utils.others import timestamp_to_file_datetime


class FakeRpcError(grpc.RpcError):
    def __init__(self, code):
        super().__init__(str(code))
        self._code = code

    def code(self):
        return self._code


class FakeRedis:
    def __init__(self, values=None):
        self.values = values
        self.paths = []

    def mget(self, paths):
        self.paths.append(list(paths))
        if self.values is not None:
            return list(self.values)
        return [None] * len(paths)


class FakeUser(UserMixin):
    def __init__(self, user_id):
        self.id = user_id


class FakeStorage:
    def __init__(
        self,
        attr_result=None,
        attr_error=None,
        list_result=None,
        list_error=None,
        is_dir_result=True,
        is_dir_error=None,
        mtime_result=0,
        mtime_error=None,
    ):
        self.attr_result = attr_result
        self.attr_error = attr_error
        self.list_result = list_result or []
        self.list_error = list_error
        self.is_dir_result = is_dir_result
        self.is_dir_error = is_dir_error
        self.mtime_result = mtime_result
        self.mtime_error = mtime_error
        self.attr_calls = []
        self.exists_calls = []
        self.is_dir_calls = []
        self.listdir_attr_calls = []
        self.get_mtime_calls = []

    def attr(self, path):
        self.attr_calls.append(path)
        if self.attr_error is not None:
            raise self.attr_error
        return self.attr_result

    def exists(self, path):
        self.exists_calls.append(path)
        raise AssertionError('exists() should not be called by /files/')

    def is_dir(self, path):
        self.is_dir_calls.append(path)
        if self.is_dir_error is not None:
            raise self.is_dir_error
        return self.is_dir_result

    def listdir_attr(self, path):
        self.listdir_attr_calls.append(path)
        if self.list_error is not None:
            raise self.list_error
        return self.list_result

    def get_mtime(self, path):
        self.get_mtime_calls.append(path)
        if self.mtime_error is not None:
            raise self.mtime_error
        return self.mtime_result


class FilesViewTest(unittest.TestCase):
    def _call_files(self, path, storage, redis=None):
        test_app = Flask(__name__)
        test_app.config['SCHEDULER_DEFAULT_INTERVAL'] = '1d'
        redis = redis or FakeRedis()
        with test_app.test_request_context('/?page=files'):
            with patch.object(files_module, 'storage_client', storage):
                with patch.object(files_module, 'redis_db', redis):
                    with patch.object(
                        files_module,
                        'render_template',
                        side_effect=lambda template, **kwargs: {
                            'template': template,
                            **kwargs,
                        },
                    ):
                        return files_module.render_files(path)

    def _assert_http_error(self, path, storage, expected_code):
        with self.assertRaises(HTTPException) as context:
            self._call_files(path, storage)
        self.assertEqual(context.exception.code, expected_code)
        return context.exception

    def _route_response(self, path, storage):
        test_app = Flask(__name__)
        test_app.config.update(
            SECRET_KEY='test',
            SCHEDULER_DEFAULT_INTERVAL='1d',
        )
        login_manager.init_app(test_app)
        login_manager.user_loader(lambda user_id: FakeUser(user_id))
        test_app.register_blueprint(files_module.files_bp)
        from app.views import index as index_module

        test_app.register_blueprint(index_module.index_bp)
        client = test_app.test_client()
        with client.session_transaction() as session:
            session['_user_id'] = 'tester'
            session['_fresh'] = True
        with patch.object(files_module, 'storage_client', storage):
            with patch.object(files_module, 'redis_db', FakeRedis()):
                with patch.object(files_module, 'render_template', return_value='ok'):
                    return client.get(
                        '/',
                        query_string={'page': 'files', 'path': path},
                    )

    def _render_files_template(self, **context):
        test_app = Flask(
            __name__,
            template_folder=str(REPO_ROOT / 'app' / 'templates'),
            static_folder=str(REPO_ROOT / 'app' / 'static'),
        )
        test_app.config['SCHEDULER_DEFAULT_INTERVAL'] = '1d'
        for blueprint_name, endpoint, path in (
            ('index_bp', 'index', '/dummy-index'),
            ('logs', 'logs_index', '/dummy-logs'),
            ('auth', 'logout', '/dummy-logout'),
        ):
            blueprint = Blueprint(blueprint_name, __name__)
            blueprint.add_url_rule(path, endpoint, lambda: '')
            test_app.register_blueprint(blueprint)
        test_app.register_blueprint(files_module.files_bp)
        with test_app.test_request_context('/files/'):
            return render_template('files/files.html', **context)

    def test_files_link_normalizes_root_and_missing_leading_slash(self):
        self.assertEqual(files_module._files_link('/'), '/?page=files')
        self.assertEqual(files_module._files_link(''), '/?page=files')
        self.assertEqual(
            files_module._files_link('115open/Public'),
            '/?page=files&path=%2F115open%2FPublic',
        )
        self.assertEqual(
            files_module._files_link('/115open//Public/'),
            '/?page=files&path=%2F115open%2FPublic',
        )
        self.assertNotIn('//', files_module._files_link('/115open/Public'))

    def test_breadcrumb_links_cover_root_and_nested_unicode_paths(self):
        root_storage = FakeStorage(
            attr_result={'path': '/', 'isDirectory': True},
            list_result=[],
        )
        root_result = self._call_files('/', root_storage)
        self.assertEqual(root_result['path_unit_links'], [('主页', '/?page=files')])

        nested_path = '/115open/Public/短剧'
        storage = FakeStorage(
            attr_result={'path': nested_path, 'isDirectory': True},
            list_result=[],
        )
        result = self._call_files(nested_path, storage)

        self.assertEqual(
            result['path_unit_links'],
            [
                ('主页', '/?page=files'),
                ('115open', '/?page=files&path=%2F115open'),
                ('Public', '/?page=files&path=%2F115open%2FPublic'),
                (
                    '短剧',
                    '/?page=files&path='
                    + quote('/115open/Public/短剧', safe=''),
                ),
            ],
        )
        for _, link in result['path_unit_links']:
            self.assertTrue(link.startswith('/?page=files'))
            self.assertNotIn('//', link)

    def test_breadcrumb_and_child_links_encode_special_characters(self):
        parent_path = '/115open/Public/短剧 第1集'
        child_path = f'{parent_path}/100%#?'
        storage = FakeStorage(
            attr_result={'path': parent_path, 'isDirectory': True},
            list_result=[
                {
                    'name': '100%#?',
                    'path': child_path,
                    'isDirectory': True,
                    'mtime': 0,
                }
            ],
        )

        result = self._call_files(parent_path, storage)

        self.assertEqual(
            result['path_unit_links'][-1],
            (
                '短剧 第1集',
                '/?page=files&path=' + quote(parent_path, safe=''),
            ),
        )
        self.assertEqual(
            result['files'][0]['link'],
            '/?page=files&path=' + quote(child_path, safe=''),
        )
        self.assertNotIn('//', result['files'][0]['link'])

    def test_file_times_use_compact_format_with_full_title(self):
        timestamp = time.mktime((2026, 12, 30, 3, 15, 55, 0, 0, -1))
        storage = FakeStorage(
            attr_result={'path': '/root', 'isDirectory': True},
            list_result=[
                {
                    'name': 'movie.mkv',
                    'path': '/root/movie.mkv',
                    'isDirectory': False,
                    'mtime': timestamp,
                }
            ],
        )

        result = self._call_files(
            '/root',
            storage,
            redis=FakeRedis(values=[str(timestamp)]),
        )
        entry = result['files'][0]

        self.assertEqual(entry['mtime'], '26/12/30 03:15')
        self.assertEqual(entry['mtime_title'], '2026-12-30 03:15:55')
        self.assertEqual(entry['dbtime'], '26/12/30 03:15')
        self.assertEqual(entry['dbtime_title'], '2026-12-30 03:15:55')

    def test_file_times_use_placeholder_for_empty_and_zero_values(self):
        storage = FakeStorage(
            attr_result={'path': '/root', 'isDirectory': True},
            list_result=[
                {
                    'name': 'empty',
                    'path': '/root/empty',
                    'isDirectory': False,
                    'mtime': None,
                },
                {
                    'name': 'zero',
                    'path': '/root/zero',
                    'isDirectory': False,
                    'mtime': 0,
                },
            ],
            mtime_result=0,
        )

        result = self._call_files(
            '/root',
            storage,
            redis=FakeRedis(values=[None, 0]),
        )

        for entry in result['files']:
            self.assertEqual(entry['mtime'], '-')
            self.assertEqual(entry['mtime_title'], '-')
            self.assertEqual(entry['dbtime'], '-')
            self.assertEqual(entry['dbtime_title'], '-')

    def test_timestamp_helper_handles_invalid_values(self):
        for value in (None, '', '-', 0, '0', 'invalid'):
            with self.subTest(value=value):
                self.assertEqual(timestamp_to_file_datetime(value), ('-', '-'))

    def test_rendered_template_contains_breadcrumb_href_and_time_titles(self):
        html = self._render_files_template(
            path_unit_links=[
                ('主页', '/?page=files'),
                ('115open', '/?page=files&path=%2F115open'),
                ('Public', '/?page=files&path=%2F115open%2FPublic'),
                (
                    '短剧',
                    '/?page=files&path='
                    '%2F115open%2FPublic%2F%E7%9F%AD%E5%89%A7',
                ),
            ],
            req_path='/115open/Public/短剧',
            files=[
                {
                    'name': 'movie.mkv',
                    'path': '/115open/Public/短剧/movie.mkv',
                    'isdir': False,
                    'mtime': '26/12/30 03:15',
                    'mtime_title': '2026-12-30 03:15:55',
                    'dbtime': '26/12/30 03:15',
                    'dbtime_title': '2026-12-30 03:15:55',
                    'need_update': False,
                    'link': '/?page=files&path='
                    '%2F115open%2FPublic%2F%E7%9F%AD%E5%89%A7%2Fmovie.mkv',
                    'sort_index': '1',
                }
            ],
            counts=(0, 1, 1),
            scheduler_default_interval='1d',
        )

        self.assertIn('href="/?page=files&amp;path=%2F115open%2FPublic"', html)
        self.assertIn('title="2026-12-30 03:15:55"', html)
        self.assertIn('>26/12/30 03:15</td>', html)

    def test_clouddrive_directory_uses_one_attr_call(self):
        storage = FakeStorage(
            attr_result={'path': '/root', 'isDirectory': True},
            list_result=[
                {
                    'name': 'a.txt',
                    'path': '/root/a.txt',
                    'isDirectory': False,
                    'mtime': 100,
                },
                {
                    'name': 'sub',
                    'path': '/root/sub',
                    'isDirectory': True,
                    'mtime': 200,
                },
            ],
        )

        result = self._call_files('/root', storage)

        self.assertEqual(result['template'], 'files/files.html')
        self.assertEqual(storage.attr_calls, ['/root'])
        self.assertEqual(storage.exists_calls, [])
        self.assertEqual(storage.is_dir_calls, [])
        self.assertEqual(storage.listdir_attr_calls, ['/root'])
        self.assertEqual(storage.get_mtime_calls, [])
        self.assertEqual(result['counts'], (1, 1, 2))
        self.assertEqual([entry['name'] for entry in result['files']], ['a.txt', 'sub'])

    def test_openlist_directory_uses_single_attr_result(self):
        storage = FakeStorage(
            attr_result={'path': '/root', 'is_dir': True},
            list_result=[
                {
                    'name': 'sub',
                    'path': '/root/sub',
                    'is_dir': True,
                    'mtime': 200,
                }
            ],
        )

        result = self._call_files('/root', storage)

        self.assertEqual(storage.attr_calls, ['/root'])
        self.assertEqual(storage.is_dir_calls, [])
        self.assertEqual(result['counts'], (1, 0, 1))

    def test_openlist_prefers_is_dir_when_both_fields_exist(self):
        storage = FakeStorage(
            attr_result={
                'path': '/root',
                'isDirectory': False,
                'is_dir': True,
            },
            list_result=[
                {
                    'name': 'child',
                    'path': '/root/child',
                    'isDirectory': False,
                    'is_dir': True,
                    'mtime': 0,
                }
            ],
        )
        storage.provider = 'openlist'

        result = self._call_files('/root', storage)

        self.assertEqual(result['counts'], (1, 0, 1))
        self.assertEqual(storage.is_dir_calls, [])

    def test_metadata_without_dir_flag_falls_back_to_is_dir(self):
        storage = FakeStorage(
            attr_result={'path': '/root'},
            list_result=[],
            is_dir_result=True,
        )

        self._call_files('/root', storage)

        self.assertEqual(storage.attr_calls, ['/root'])
        self.assertEqual(storage.is_dir_calls, ['/root'])
        self.assertEqual(storage.exists_calls, [])

    def test_file_target_returns_404(self):
        storage = FakeStorage(attr_result={'path': '/file', 'isDirectory': False})

        self._assert_http_error('/file', storage, 404)
        self.assertEqual(storage.listdir_attr_calls, [])

    def test_missing_path_returns_404(self):
        storage = FakeStorage(attr_error=FileNotFoundError(errno.ENOENT, 'missing'))

        self._assert_http_error('/missing', storage, 404)

    def test_permission_error_is_preserved(self):
        permission_error = PermissionError(errno.EACCES, 'denied')
        permission_error.__cause__ = FakeRpcError(grpc.StatusCode.PERMISSION_DENIED)
        storage = FakeStorage(attr_error=permission_error)

        with self.assertRaises(PermissionError):
            self._call_files('/private', storage)

    def test_timeout_returns_504(self):
        storage = FakeStorage(attr_error=TimeoutError('slow upstream'))

        exception = self._assert_http_error('/root', storage, 504)
        self.assertNotIn('slow upstream', exception.description)

    def test_flask_route_returns_504_page(self):
        storage = FakeStorage(attr_error=TimeoutError('slow upstream'))

        response = self._route_response('/root', storage)

        self.assertEqual(response.status_code, 504)
        self.assertIn('上游存储服务响应超时', response.get_data(as_text=True))

    def test_flask_route_returns_502_page(self):
        storage = FakeStorage(
            attr_error=FakeRpcError(grpc.StatusCode.UNAVAILABLE)
        )

        response = self._route_response('/root', storage)

        self.assertEqual(response.status_code, 502)
        self.assertIn('上游存储服务请求失败', response.get_data(as_text=True))

    def test_grpc_deadline_returns_504(self):
        rpc_error = FakeRpcError(grpc.StatusCode.DEADLINE_EXCEEDED)
        storage = FakeStorage(attr_error=rpc_error)

        self._assert_http_error('/root', storage, 504)

    def test_grpc_failure_returns_502(self):
        rpc_error = FakeRpcError(grpc.StatusCode.UNAVAILABLE)
        storage = FakeStorage(attr_error=rpc_error)

        self._assert_http_error('/root', storage, 502)

    def test_oserror_with_grpc_cause_is_mapped(self):
        rpc_error = FakeRpcError(grpc.StatusCode.DEADLINE_EXCEEDED)
        os_error = OSError(errno.EIO, 'upstream failed')
        os_error.__cause__ = rpc_error
        storage = FakeStorage(attr_error=os_error)

        self._assert_http_error('/root', storage, 504)

    def test_listdir_timeout_returns_504(self):
        storage = FakeStorage(
            attr_result={'path': '/root', 'isDirectory': True},
            list_error=TimeoutError('slow listing'),
        )

        self._assert_http_error('/root', storage, 504)

    def test_is_dir_fallback_timeout_returns_504(self):
        storage = FakeStorage(
            attr_result={'path': '/root'},
            is_dir_error=TimeoutError('slow is_dir'),
        )

        self._assert_http_error('/root', storage, 504)

    def test_child_mtime_timeout_returns_504(self):
        storage = FakeStorage(
            attr_result={'path': '/root', 'isDirectory': True},
            list_result=[
                {
                    'name': 'a.txt',
                    'path': '/root/a.txt',
                    'isDirectory': False,
                }
            ],
            mtime_error=TimeoutError('slow mtime'),
        )

        self._assert_http_error('/root', storage, 504)


if __name__ == '__main__':
    unittest.main()
