import shutil
import subprocess
import unittest

from tests.support import REPO_ROOT


APP_JS_PATH = REPO_ROOT / 'app' / 'static' / 'js' / 'app.js'
BASE_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'base.html'
SIDEBAR_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'sidebar.html'
STYLE_PATH = REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'
PAGE_SCRIPTS = (
    REPO_ROOT / 'app' / 'static' / 'js' / 'monitor.js',
    REPO_ROOT / 'app' / 'static' / 'js' / 'files.js',
    REPO_ROOT / 'app' / 'static' / 'js' / 'logs.js',
    REPO_ROOT / 'app' / 'static' / 'js' / 'settings.js',
)
PAGE_TEMPLATES = (
    REPO_ROOT / 'app' / 'templates' / 'monitor' / 'index.html',
    REPO_ROOT / 'app' / 'templates' / 'files' / 'files.html',
    REPO_ROOT / 'app' / 'templates' / 'logs' / 'logs.html',
    REPO_ROOT / 'app' / 'templates' / 'settings' / 'settings.html',
)


class PjaxStructureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app_js = APP_JS_PATH.read_text(encoding='utf-8')
        cls.base_template = BASE_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.sidebar_template = SIDEBAR_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.style = STYLE_PATH.read_text(encoding='utf-8')

    def test_base_keeps_shell_and_loads_all_page_scripts_once(self):
        self.assertIn('<main class="main-panel" data-page="{{ self.page_id() }}">', self.base_template)
        self.assertIn('id="pjax-progress"', self.base_template)
        self.assertIn('id="toast-region"', self.base_template)
        self.assertIn('{% include \'icons.html\' %}', self.base_template)
        self.assertNotIn('{% block javascript %}', self.base_template)

        for script_name in ('monitor.js', 'files.js', 'logs.js', 'settings.js'):
            self.assertEqual(
                self.base_template.count(f"filename='js/{script_name}'"),
                1,
                script_name,
            )
        self.assertLess(
            self.base_template.index("filename='js/app.js'"),
            self.base_template.index("filename='js/monitor.js'"),
        )

    def test_pages_declare_page_ids_and_flash_partial(self):
        for path in PAGE_TEMPLATES:
            template = path.read_text(encoding='utf-8')
            self.assertIn('{% block page_id %}', template, path)
            self.assertIn('{% include "sidebar.html" %}', template, path)
        self.assertIn('{% include "message.html" %}', PAGE_TEMPLATES[0].read_text(encoding='utf-8'))
        self.assertIn('{% include "message.html" %}', PAGE_TEMPLATES[1].read_text(encoding='utf-8'))
        self.assertIn('{% include "message.html" %}', PAGE_TEMPLATES[2].read_text(encoding='utf-8'))
        self.assertIn('{% include "message.html" %}', PAGE_TEMPLATES[3].read_text(encoding='utf-8'))

    def test_sidebar_and_download_links_are_explicitly_excluded(self):
        self.assertIn('class="nav-notch"', self.sidebar_template)
        self.assertIn('data-nav="monitor"', self.sidebar_template)
        self.assertIn('data-nav="files"', self.sidebar_template)
        self.assertIn('data-nav="logs"', self.sidebar_template)
        self.assertIn('data-nav="settings"', self.sidebar_template)
        self.assertIn("url_for('index_bp.index', page='monitor')", self.sidebar_template)
        self.assertIn("url_for('index_bp.index', page='files')", self.sidebar_template)
        self.assertIn("url_for('index_bp.index', page='logs')", self.sidebar_template)
        self.assertIn("url_for('index_bp.index', page='settings'", self.sidebar_template)
        self.assertIn('data-settings-nav-group', self.sidebar_template)
        self.assertIn('data-settings-subnav', self.sidebar_template)
        self.assertIn('href="{{ url_for(\'auth.logout\') }}" data-no-pjax', self.sidebar_template)
        self.assertIn(
            'href="{{ url_for(\'logs.logs_download\') }}" data-no-pjax',
            PAGE_TEMPLATES[2].read_text(encoding='utf-8'),
        )

    def test_pjax_layer_has_cancellation_history_and_auth_guards(self):
        required_tokens = (
            'PJAX_PROGRESS_DELAY = 120',
            'new AbortController()',
            'navigationController.abort()',
            'history.pushState',
            "addEventListener('popstate'",
            'response.url',
            'response.redirected',
            'isAuthUrl(finalUrl)',
            "doc.querySelector('.app-frame--auth')",
            'window.location.assign',
            'data-no-pjax',
            'isDownloadUrl',
            'searchParams.get(\'page\')',
            'syncSidebarForUrl',
            'settingsSubmenu',
        )
        for token in required_tokens:
            self.assertIn(token, self.app_js, token)
        self.assertNotIn('sessionStorage', self.app_js)
        self.assertNotIn('NAV_TRANSITION_KEY', self.app_js)
        self.assertNotIn('setTimeout(() => {\n            window.location.href', self.app_js)

    def test_page_scripts_register_mount_and_unmount_lifecycles(self):
        for path in PAGE_SCRIPTS:
            script = path.read_text(encoding='utf-8')
            self.assertIn('App.registerPage(', script, path)
            self.assertIn('mount(root)', script, path)
            self.assertIn('unmount()', script, path)
            self.assertIn('controller.abort()', script, path)
            self.assertIn('cleanups.forEach', script, path)

        logs_js = PAGE_SCRIPTS[2].read_text(encoding='utf-8')
        self.assertIn('window.clearInterval(intervalId)', logs_js)
        self.assertIn("document.removeEventListener('visibilitychange'", logs_js)
        monitor_js = PAGE_SCRIPTS[0].read_text(encoding='utf-8')
        self.assertIn("App.api('/monitor/list/'", monitor_js)
        self.assertIn('renderDebounced.cancel()', monitor_js)
        files_js = PAGE_SCRIPTS[1].read_text(encoding='utf-8')
        self.assertIn("tbody.querySelectorAll('.file-row')", files_js)
        self.assertIn('App.reloadCurrentPage()', files_js)

    def test_progress_bar_and_motion_preferences_are_styled(self):
        self.assertIn('.pjax-progress {', self.style)
        self.assertIn('.pjax-progress.is-loading::before', self.style)
        self.assertIn('@keyframes pjax-progress', self.style)
        reduced_motion = self.style[self.style.index('@media (prefers-reduced-motion: reduce)'):]
        self.assertIn('.pjax-progress.is-loading::before', reduced_motion)

    def test_refactoring_docs_describe_pjax_instead_of_old_transition_hack(self):
        docs = (REPO_ROOT / 'docs' / 'REFACTORING.md').read_text(encoding='utf-8')
        self.assertIn('PJAX', docs)
        self.assertIn('AbortController', docs)
        self.assertIn('history.pushState', docs)
        self.assertNotIn('sessionStorage', docs)
        self.assertNotIn('390 ms', docs)


class PjaxJavaScriptTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which('node'), 'node is not installed')
    def test_runtime_harness(self):
        script = REPO_ROOT / 'tests' / 'pjax_runtime.test.js'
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
