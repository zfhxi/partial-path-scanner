import unittest

from tests.support import REPO_ROOT


STYLE_PATH = REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'
MONITOR_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'monitor' / 'index.html'
FILES_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'files' / 'files.html'
LOGS_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'logs' / 'logs.html'
SETTINGS_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'settings' / 'settings.html'


def _media_block(css, query):
    start = css.index(query)
    opening = css.index('{', start)
    depth = 0
    for index in range(opening, len(css)):
        if css[index] == '{':
            depth += 1
        elif css[index] == '}':
            depth -= 1
            if depth == 0:
                return css[opening + 1:index]
    raise AssertionError(f'unclosed media block: {query}')


class UnifiedPageHeightTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.css = STYLE_PATH.read_text(encoding='utf-8')
        cls.monitor_template = MONITOR_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.files_template = FILES_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.logs_template = LOGS_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.settings_template = SETTINGS_TEMPLATE_PATH.read_text(encoding='utf-8')

    def test_workspace_pages_share_the_same_panel_card_structure(self):
        self.assertIn('<section class="panel-card table-card">', self.monitor_template)
        self.assertIn('<section class="panel-card table-card">', self.files_template)
        self.assertIn('<section class="panel-card log-card">', self.logs_template)
        self.assertIn('<section class="panel-card settings-card"', self.settings_template)
        for template in (
            self.monitor_template,
            self.files_template,
            self.logs_template,
            self.settings_template,
        ):
            self.assertIn('{% extends "base.html" %}', template)

    def test_desktop_layout_locks_viewport_and_flexes_content_cards(self):
        desktop = _media_block(self.css, '@media (min-width: 961px)')
        for token in (
            'body:not(.auth-page)',
            'overflow: hidden;',
            '.app-frame:not(.app-frame--auth)',
            'height: 100vh;',
            '.app-frame:not(.app-frame--auth) .sidebar',
            'height: calc(100vh - 36px);',
            '.app-frame:not(.app-frame--auth) .main-panel',
            'display: flex;',
            'flex-direction: column;',
            'min-height: 0;',
            '.app-frame:not(.app-frame--auth) .main-panel > .panel-card',
            'flex: 1 1 auto;',
            '.app-frame:not(.app-frame--auth) .table-wrap',
            'height: auto;',
            '.app-frame:not(.app-frame--auth) .log-viewer',
            'max-height: none;',
            '.app-frame:not(.app-frame--auth) .table-pagination',
            '.app-frame:not(.app-frame--auth) .log-meta',
        ):
            self.assertIn(token, desktop, token)

    def test_mobile_keeps_document_flow_scrolling(self):
        mobile = _media_block(self.css, '@media (max-width: 960px)')
        self.assertIn('.main-panel', mobile)
        self.assertIn('min-height: 0;', mobile)
        self.assertIn('.table-wrap', mobile)
        self.assertIn('height: clamp(320px, 58vh, 520px);', mobile)
        self.assertIn('overflow-x: auto;', mobile)


if __name__ == '__main__':
    unittest.main()
