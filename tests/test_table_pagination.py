import re
import shutil
import subprocess
import unittest

from tests.support import REPO_ROOT


STYLE_PATH = REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'
APP_JS_PATH = REPO_ROOT / 'app' / 'static' / 'js' / 'app.js'
MONITOR_JS_PATH = REPO_ROOT / 'app' / 'static' / 'js' / 'monitor.js'
FILES_JS_PATH = REPO_ROOT / 'app' / 'static' / 'js' / 'files.js'
MONITOR_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'monitor' / 'index.html'
FILES_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'files' / 'files.html'
PAGINATION_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'partials' / 'pagination.html'


def _rule_block(css, selector):
    normalized_selector = ' '.join(selector.split())
    css = re.sub(r'/\*.*?\*/', '', css, flags=re.DOTALL)
    for prelude, body in re.findall(r'([^{}]+)\{([^{}]*)\}', css, re.DOTALL):
        if ' '.join(prelude.split()) == normalized_selector:
            return body
    raise AssertionError(f'missing CSS rule: {selector}')


class TablePaginationStructureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.css = STYLE_PATH.read_text(encoding='utf-8')
        cls.app_js = APP_JS_PATH.read_text(encoding='utf-8')
        cls.monitor_js = MONITOR_JS_PATH.read_text(encoding='utf-8')
        cls.files_js = FILES_JS_PATH.read_text(encoding='utf-8')
        cls.monitor_template = MONITOR_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.files_template = FILES_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.pagination_template = PAGINATION_TEMPLATE_PATH.read_text(encoding='utf-8')

    def test_pagination_partial_exposes_shared_controls(self):
        for token in (
            '{% macro table_pagination(',
            'data-pagination',
            'data-page-size',
            'data-pagination-summary',
            'data-page-action="first"',
            'data-page-action="prev"',
            'data-page-action="next"',
            'data-page-action="last"',
        ):
            self.assertIn(token, self.pagination_template, token)

    def test_monitor_template_has_fixed_table_and_pagination_mount(self):
        for token in (
            'data-table data-table--monitor',
            '<colgroup>',
            'class="cell-folder"',
            'class="cell-interval"',
            'class="cell-offset"',
            'class="cell-blacklist"',
            'class="cell-next-run"',
            "table_pagination(\n        'folder'",
            "[('10', '10'), ('20', '20'), ('50', '50'), ('all', '全部')]",
            'id="folder-table-body"',
        ):
            self.assertIn(token, self.monitor_template, token)
        self.assertLess(
            self.monitor_template.index('class="table-wrap"'),
            self.monitor_template.index("table_pagination(\n        'folder'"),
        )

    def test_files_template_has_six_columns_and_pagination_mount(self):
        for token in (
            'data-table data-table--files',
            '<th class="cell-index">序号</th>',
            '<th class="cell-name">名称</th>',
            '<th class="cell-mtime">修改时间</th>',
            '<th class="cell-dbtime">缓存 mtime</th>',
            '<th class="cell-status">状态</th>',
            '<th class="cell-actions">操作</th>',
            'data-pagination-pending',
            "<td class=\"cell-index mono-cell\">{{ file_meta.sort_index }}</td>",
            "table_pagination(\n        'file'",
            "[('10', '10'), ('50', '50'), ('100', '100'), ('all', '全部')]",
        ):
            self.assertIn(token, self.files_template, token)
        self.assertLess(
            self.files_template.index('class="table-wrap"'),
            self.files_template.index("table_pagination(\n        'file'"),
        )

    def test_table_css_has_fixed_height_sticky_header_and_no_desktop_overflow(self):
        table_wrap = _rule_block(self.css, '.table-wrap')
        table = _rule_block(self.css, '.data-table')
        table_head = _rule_block(self.css, '.data-table thead')
        table_header_cell = _rule_block(self.css, '.data-table th')

        self.assertIn('height: clamp(360px, calc(100vh - 300px), 580px);', table_wrap)
        self.assertIn('overflow-x: hidden;', table_wrap)
        self.assertIn('overflow-y: auto;', table_wrap)
        self.assertIn('scrollbar-width: thin;', table_wrap)
        self.assertIn('scrollbar-color:', table_wrap)
        self.assertIn('table-layout: fixed;', table)
        self.assertIn('min-width: 0;', table)
        self.assertNotIn('min-width: 880px', self.css)
        self.assertIn('position: sticky;', table_head)
        self.assertIn('top: 0;', table_head)
        self.assertIn('background: #f7faf7;', table_header_cell)
        self.assertIn('tbody[data-pagination-pending] .file-row', self.css)
        self.assertIn('display: none;', _rule_block(self.css, '.data-table tbody[data-pagination-pending] .file-row'))
        self.assertIn('.table-wrap::-webkit-scrollbar-thumb', self.css)
        self.assertIn('.pagination-button:disabled', self.css)
        self.assertIn('@media (min-width: 961px) and (max-width: 1180px)', self.css)
        self.assertIn('overflow-x: auto;', self.css[self.css.index('@media (max-width: 960px)'):])

    def test_js_uses_shared_paginator_and_cleans_up_on_unmount(self):
        for token in (
            'function createTablePagination(',
            'createTablePagination,',
            'localStorage',
            'pageSizes',
            'setPageSize',
            'getSlice',
            'destroy()',
        ):
            self.assertIn(token, self.app_js, token)

        for script, key, sizes in (
            (self.monitor_js, 'pps.monitor.pageSize', "[10, 20, 50, 'all']"),
            (self.files_js, 'pps.files.pageSize', "[10, 50, 100, 'all']"),
        ):
            self.assertIn('App.createTablePagination(', script)
            self.assertIn(key, script)
            self.assertIn(sizes, script)
            self.assertIn('pagination.destroy()', script)
            self.assertIn('pagination.resetPage()', script)
        self.assertIn('pagination.getSlice(visible)', self.monitor_js)
        self.assertIn('data-pagination-pending', self.files_js)
        self.assertIn('pagination.setVisible(matches.length > 0)', self.files_js)

    def test_refactoring_docs_describe_table_pagination(self):
        docs = (REPO_ROOT / 'docs' / 'REFACTORING.md').read_text(encoding='utf-8')
        self.assertIn('pps.monitor.pageSize', docs)
        self.assertIn('pps.files.pageSize', docs)
        self.assertIn('吸顶表头', docs)


class TablePaginationJavaScriptTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which('node'), 'node is not installed')
    def test_runtime_harness(self):
        script = REPO_ROOT / 'tests' / 'table_pagination_runtime.test.js'
        result = subprocess.run(
            [shutil.which('node'), str(script)],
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


if __name__ == '__main__':
    unittest.main()
