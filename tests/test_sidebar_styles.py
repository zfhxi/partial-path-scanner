import re
import unittest

from tests.support import REPO_ROOT


STYLE_PATH = REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'
SIDEBAR_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'sidebar.html'
APP_INIT_PATH = REPO_ROOT / 'app' / '__init__.py'


def _rule_blocks(css, selector):
    normalized_selector = ' '.join(selector.split())
    css = re.sub(r'/\*.*?\*/', '', css, flags=re.DOTALL)
    return [
        body
        for prelude, body in re.findall(r'([^{}]+)\{([^{}]*)\}', css, re.DOTALL)
        if ' '.join(prelude.split()) == normalized_selector
    ]


def _combined_rule_block(css, selectors):
    blocks = _rule_blocks(css, ', '.join(selectors))
    if not blocks:
        raise AssertionError(f'missing combined rule: {selectors}')
    return blocks[0]


class SidebarStylesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.css = STYLE_PATH.read_text(encoding='utf-8')

    def _single_rule(self, selector):
        blocks = _rule_blocks(self.css, selector)
        self.assertTrue(blocks, f'missing rule: {selector}')
        return blocks[0]

    def test_main_panel_and_notch_share_content_background(self):
        root = self._single_rule(':root')
        main_panel = self._single_rule('.main-panel')
        notch = self._single_rule('.nav-notch')

        self.assertIn('--content-bg: var(--surface);', root)
        self.assertIn('background: var(--content-bg);', main_panel)
        self.assertNotIn('linear-gradient', main_panel)
        self.assertIn('background: var(--content-bg);', notch)

    def test_notch_is_flush_and_uses_concave_radial_fillets(self):
        notch = self._single_rule('.nav-notch')
        pseudo_base = _combined_rule_block(
            self.css,
            ('.nav-notch::before', '.nav-notch::after'),
        )
        before = self._single_rule('.nav-notch::before')
        after = self._single_rule('.nav-notch::after')

        self.assertIn('right: 0;', notch)
        self.assertIn('left: 0;', notch)
        self.assertNotIn('width: calc(100% + 52px);', notch)
        self.assertNotIn('box-shadow', notch)
        self.assertIn('border-radius: 999px 0 0 999px;', notch)
        self.assertIn('pointer-events: none;', notch)

        self.assertIn('right: 0;', pseudo_base)
        self.assertIn('width: var(--nav-notch-radius);', pseudo_base)
        self.assertIn('height: var(--nav-notch-radius);', pseudo_base)
        self.assertIn('pointer-events: none;', pseudo_base)

        self.assertIn('bottom: calc(100% - 0.5px);', before)
        self.assertIn('top: calc(100% - 0.5px);', after)
        self.assertIn('circle at 0 0', before)
        self.assertIn('circle at 0 100%', after)
        for block in (before, after):
            self.assertIn(
                'transparent calc(var(--nav-notch-radius) - 0.5px)',
                block,
            )
            self.assertIn(
                'var(--content-bg) calc(var(--nav-notch-radius) + 0.5px)',
                block,
            )

    def test_sidebar_removes_seam_and_mobile_uses_solid_pill(self):
        sidebar = self._single_rule('.sidebar')
        main_panel = self._single_rule('.main-panel')
        nav = self._single_rule('.sidebar__nav')

        self.assertIn('border-right: 0;', sidebar)
        self.assertIn(
            'box-shadow: -16px 22px 28px -34px rgba(5, 48, 37, 0.28);',
            sidebar,
        )
        self.assertIn('margin: 18px 18px 18px -1px;', main_panel)
        self.assertIn('padding-right: 20px;', nav)

        mobile_start = self.css.index('@media (max-width: 960px)')
        mobile_end = self.css.index('@media (max-width: 720px)', mobile_start)
        mobile_css = self.css[mobile_start:mobile_end]
        mobile_notch = _rule_blocks(mobile_css, '.nav-notch')[0]
        mobile_nav = _rule_blocks(mobile_css, '.sidebar__nav')[0]
        mobile_active = _rule_blocks(mobile_css, '.nav-item.is-active')[0]

        self.assertIn('display: none;', mobile_notch)
        self.assertIn('padding-right: 0;', mobile_nav)
        self.assertIn('background: var(--content-bg);', mobile_active)

    def test_all_workspace_pages_share_the_active_sidebar(self):
        sidebar_template = SIDEBAR_TEMPLATE_PATH.read_text(encoding='utf-8')
        self.assertIn('class="nav-notch"', sidebar_template)
        for active in ('monitor', 'files', 'logs', 'settings'):
            self.assertIn(f"sidebar_active == '{active}'", sidebar_template)
        self.assertIn('data-settings-nav-group', sidebar_template)
        self.assertIn('data-settings-subnav', sidebar_template)
        for section in ('general', 'scheduler', 'storage', 'media', 'backup'):
            self.assertIn(
                f"data-settings-section=\"{section}\"",
                sidebar_template,
            )

        for relative_path in (
            'app/templates/monitor/index.html',
            'app/templates/files/files.html',
            'app/templates/logs/logs.html',
            'app/templates/settings/settings.html',
        ):
            template = (REPO_ROOT / relative_path).read_text(encoding='utf-8')
            self.assertIn('include "sidebar.html"', template)
            self.assertIn('sidebar_active=', template)

    def test_service_status_is_bound_to_runtime_template_context(self):
        sidebar_template = SIDEBAR_TEMPLATE_PATH.read_text(encoding='utf-8')
        app_init = APP_INIT_PATH.read_text(encoding='utf-8')
        self.assertIn('id="sidebar-service-status"', sidebar_template)
        self.assertIn('data-service-status', sidebar_template)
        self.assertIn('title="{{ service_status_text }}"', sidebar_template)
        self.assertIn('>{{ service_status_text }}</small>', sidebar_template)
        self.assertNotIn('CloudDrive · Plex / Emby', sidebar_template)
        self.assertIn('@flask_app.context_processor', app_init)
        self.assertIn('return service_status_context(flask_app)', app_init)

    def test_service_status_text_has_ellipsis_overflow_protection(self):
        container = self._single_rule('.service-status div')
        summary = self._single_rule('.service-status small')
        self.assertIn('min-width: 0;', container)
        self.assertIn('overflow: hidden;', container)
        self.assertIn('min-width: 0;', summary)
        self.assertIn('overflow: hidden;', summary)
        self.assertIn('text-overflow: ellipsis;', summary)
        self.assertIn('white-space: nowrap;', summary)


if __name__ == '__main__':
    unittest.main()
