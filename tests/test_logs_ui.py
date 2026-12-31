import re
import unittest

from jinja2 import Environment, FileSystemLoader

from tests.support import REPO_ROOT


TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'logs' / 'logs.html'
STYLE_PATH = REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'


def _rule_block(css, selector):
    normalized_selector = ' '.join(selector.split())
    css = re.sub(r'/\*.*?\*/', '', css, flags=re.DOTALL)
    for prelude, body in re.findall(r'([^{}]+)\{([^{}]*)\}', css, re.DOTALL):
        selectors = {
            ' '.join(candidate.split())
            for candidate in prelude.split(',')
        }
        if normalized_selector in selectors:
            return body
    raise AssertionError(f'missing CSS rule: {selector}')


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


class LogsUiTemplateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.css = STYLE_PATH.read_text(encoding='utf-8')

    def test_logs_template_parses_as_jinja(self):
        environment = Environment(
            loader=FileSystemLoader(str(REPO_ROOT / 'app' / 'templates')),
            autoescape=True,
        )
        environment.parse(self.template)

    def test_page_uses_shared_shell_and_logs_lifecycle(self):
        self.assertIn('{% extends "base.html" %}', self.template)
        self.assertIn('{% block page_id %}logs{% endblock %}', self.template)
        self.assertIn("sidebar_active='logs'", self.template)
        self.assertIn('{% include "sidebar.html" %}', self.template)
        self.assertIn('{% include "message.html" %}', self.template)
        self.assertIn('<section class="panel-card log-card"', self.template)
        self.assertNotIn('/logs/get', self.template)
        self.assertNotIn('new EventSource', self.template)

    def test_compact_header_has_storage_budget_and_alert_shortcuts(self):
        self.assertIn('page-header page-header--compact log-page-header', self.template)
        self.assertIn('<h1 class="page-title">运行日志</h1>', self.template)
        self.assertIn('实时查看扫描、mtime 更新与 Webhook 处理记录', self.template)
        for element_id in (
            'logs-total',
            'logs-budget',
            'logs-retention',
            'logs-error-count',
            'logs-warning-count',
            'log-follow',
            'log-follow-label',
            'log-clear',
            'log-export-text',
            'log-export-jsonl',
        ):
            self.assertIn(f'id="{element_id}"', self.template, element_id)
        self.assertIn('data-level-shortcut="ERROR"', self.template)
        self.assertIn('data-level-shortcut="WARNING"', self.template)
        self.assertIn('aria-pressed="true"', self.template)
        self.assertIn('暂停追踪', self.template)
        self.assertIn('清空日志', self.template)
        self.assertIn('导出下载', self.template)

    def test_export_links_bypass_pjax_for_both_formats(self):
        expected_link = (
            "href=\"{{ url_for('logs.logs_download') }}\" data-no-pjax"
        )
        self.assertIn(expected_link, self.template)
        self.assertIn('?format=jsonl', self.template)
        self.assertGreaterEqual(self.template.count('data-no-pjax'), 2)
        self.assertIn('id="log-export-text"', self.template)
        self.assertIn('id="log-export-jsonl"', self.template)
        self.assertIn('.log · 按当前筛选导出', self.template)
        self.assertIn('.jsonl', self.template)

    def test_multi_dimensional_filters_are_present(self):
        self.assertIn('id="log-level-filters"', self.template)
        for level in ('ALL', 'DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'):
            self.assertIn(f'data-log-level="{level}"', self.template, level)
            if level != 'ALL':
                self.assertIn(f'data-level-count="{level}"', self.template, level)
        self.assertIn('data-level-count="ALL"', self.template)

        self.assertIn('id="log-source-filter"', self.template)
        for source in ('all', 'web', 'celery', 'scheduler', 'system'):
            self.assertIn(f'<option value="{source}"', self.template, source)
        self.assertIn('全部来源', self.template)
        self.assertIn('调度器', self.template)

        self.assertIn('id="log-time-filter"', self.template)
        for value, label in (
            ('15m', '近 15 分钟'),
            ('1h', '近 1 小时'),
            ('6h', '近 6 小时'),
            ('24h', '近 24 小时'),
            ('7d', '近 7 天'),
        ):
            self.assertIn(f'<option value="{value}">{label}</option>', self.template)

        self.assertIn('id="log-search"', self.template)
        self.assertIn('id="log-search-clear"', self.template)
        self.assertIn('class="log-search-kbd"', self.template)
        self.assertIn('id="log-reset-filters"', self.template)
        self.assertIn('id="log-module-filter"', self.template)
        self.assertIn('id="log-module-filter-clear"', self.template)

    def test_viewer_history_unread_and_status_regions_are_present(self):
        self.assertIn('id="log-viewer"', self.template)
        self.assertIn('id="log-load-older"', self.template)
        self.assertIn('id="log-load-older-button"', self.template)
        self.assertIn('加载更早日志', self.template)
        self.assertIn('id="log-empty"', self.template)
        self.assertIn('id="log-entries"', self.template)
        self.assertIn('id="log-unread"', self.template)
        self.assertIn('id="log-unread-button"', self.template)
        self.assertIn('id="log-unread-count"', self.template)
        self.assertIn('条新日志 · 回到底部', self.template)
        self.assertIn('<footer class="log-meta"', self.template)
        self.assertIn('id="log-connection"', self.template)
        self.assertIn('id="log-connection-label"', self.template)
        self.assertIn('id="log-count-label"', self.template)
        self.assertIn('id="log-back-to-bottom"', self.template)

    def test_template_keeps_compact_three_page_height_classes(self):
        self.assertIn('class="log-toolbar"', self.template)
        self.assertIn('class="log-viewer"', self.template)
        self.assertIn('class="log-meta"', self.template)

        desktop = _media_block(self.css, '@media (min-width: 961px)')
        for token in (
            '.app-frame:not(.app-frame--auth) .main-panel > .panel-card',
            'flex: 1 1 auto;',
            '.app-frame:not(.app-frame--auth) .log-toolbar',
            '.app-frame:not(.app-frame--auth) .log-meta',
            '.app-frame:not(.app-frame--auth) .log-viewer',
            'max-height: none;',
        ):
            self.assertIn(token, desktop, token)


class LogsUiStylesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.css = STYLE_PATH.read_text(encoding='utf-8')
        start = cls.css.index('/* Logs */')
        end = cls.css.index('/* Login */', start)
        cls.logs_css = cls.css[start:end]

    def test_logs_styles_are_confined_to_the_dedicated_logs_region(self):
        for selector in (
            '.log-page-header',
            '.log-summary',
            '.log-card',
            '.log-toolbar',
            '.log-filter-row',
            '.log-level-chip',
            '.log-search-box',
            '.log-select-shell',
            '.log-viewer',
            '.log-entry',
            '.log-exception-code',
            '.log-unread',
            '.log-meta',
        ):
            self.assertIn(f'{selector} {{', self.logs_css, selector)
        self.assertIn('@media screen and (max-width: 720px)', self.logs_css)

    def test_storage_budget_alerts_and_level_filters_are_semantic(self):
        header = _rule_block(self.logs_css, '.log-page-header')
        self.assertIn('align-items: center;', header)
        self.assertIn('margin-bottom: 12px;', header)

        summary = _rule_block(self.logs_css, '.log-summary')
        self.assertIn('display: flex;', summary)
        self.assertIn('flex-wrap: wrap;', summary)

        error_alert = _rule_block(self.logs_css, '.log-summary__alert--error')
        warning_alert = _rule_block(self.logs_css, '.log-summary__alert--warning')
        self.assertIn('var(--danger)', error_alert)
        self.assertIn('var(--warning)', warning_alert)

        chip = _rule_block(self.logs_css, '.log-level-chip')
        self.assertIn('border-radius: 999px;', chip)
        self.assertIn('min-height: 28px;', chip)
        self.assertIn('var(--emerald)', _rule_block(
            self.logs_css,
            '.log-level-chip--info',
        ))
        self.assertIn('var(--warning)', _rule_block(
            self.logs_css,
            '.log-level-chip--warning',
        ))
        self.assertIn('var(--danger)', _rule_block(
            self.logs_css,
            '.log-level-chip--error',
        ))
        self.assertIn('#9f2f48', _rule_block(
            self.logs_css,
            '.log-level-chip--critical',
        ))

    def test_log_card_is_viewport_flex_with_internal_scrolling(self):
        card = _rule_block(self.logs_css, '.log-card')
        toolbar = _rule_block(self.logs_css, '.log-toolbar')
        viewer = _rule_block(self.logs_css, '.log-viewer')
        footer = _rule_block(self.logs_css, '.log-meta')

        self.assertIn('display: flex;', card)
        self.assertIn('flex-direction: column;', card)
        self.assertIn('min-height: 0;', card)
        self.assertIn('overflow: hidden;', card)
        self.assertIn('flex: 0 0 auto;', toolbar)
        self.assertIn('flex: 1 1 auto;', viewer)
        self.assertIn('min-height: 0;', viewer)
        self.assertIn('overflow-y: auto;', viewer)
        self.assertIn('overscroll-behavior: contain;', viewer)
        self.assertIn('flex: 0 0 auto;', footer)

    def test_structured_rows_highlights_copy_and_exceptions_are_styled(self):
        entry = _rule_block(self.logs_css, '.log-entry')
        self.assertIn('border-left: 3px solid var(--level-color);', entry)
        self.assertIn('var(--level-color)', entry)

        for selector in (
            '.log-entry--DEBUG',
            '.log-entry--INFO',
            '.log-entry--WARNING',
            '.log-entry--ERROR',
            '.log-entry--CRITICAL',
            '.log-source--web',
            '.log-source--celery',
            '.log-source--scheduler',
        ):
            self.assertIn(f'{selector} {{', self.logs_css, selector)

        message = _rule_block(self.logs_css, '.log-message')
        self.assertIn('overflow-wrap: anywhere;', message)
        self.assertIn('white-space: pre-wrap;', message)
        mark = _rule_block(self.logs_css, '.log-message mark')
        self.assertIn('background: #ffe5a0;', mark)

        copy_button = _rule_block(self.logs_css, '.log-copy')
        self.assertIn('opacity: 0;', copy_button)
        hover = _rule_block(self.logs_css, '.log-entry:hover .log-copy')
        self.assertIn('opacity: 1;', hover)

        exception = _rule_block(self.logs_css, '.log-exception-code')
        self.assertIn('max-height: 230px;', exception)
        self.assertIn('overflow: auto;', exception)
        self.assertIn('font-family: var(--font-mono);', exception)

    def test_unread_prompt_is_overlayed_and_mobile_wraps_rows(self):
        unread = _rule_block(self.logs_css, '.log-unread')
        self.assertIn('position: absolute;', unread)
        self.assertIn('z-index: 8;', unread)

        mobile_logs_css = self.logs_css[
            self.logs_css.index('@media screen and (max-width: 720px)'):
        ]
        self.assertIn('.log-page-header {', mobile_logs_css)
        self.assertIn('.log-entry__main {', mobile_logs_css)
        self.assertIn('flex-wrap: wrap;', _rule_block(
            mobile_logs_css,
            '.log-entry__main',
        ))
        self.assertIn('opacity: 1;', _rule_block(
            mobile_logs_css,
            '.log-copy',
        ))

        responsive = _media_block(self.css, '@media (max-width: 960px)')
        self.assertIn('.main-panel', responsive)
        self.assertIn('min-height: 0;', responsive)
        self.assertIn('.table-wrap', responsive)


if __name__ == '__main__':
    unittest.main()
