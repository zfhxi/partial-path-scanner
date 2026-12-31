import re
import unittest

from tests.support import REPO_ROOT


STYLE_PATH = REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'
MONITOR_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'monitor' / 'index.html'
FILES_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'files' / 'files.html'
LOGS_TEMPLATE_PATH = REPO_ROOT / 'app' / 'templates' / 'logs' / 'logs.html'


def _rule_block(css, selector):
    normalized_selector = ' '.join(selector.split())
    css = re.sub(r'/\*.*?\*/', '', css, flags=re.DOTALL)
    for prelude, body in re.findall(r'([^{}]+)\{([^{}]*)\}', css, re.DOTALL):
        if ' '.join(prelude.split()) == normalized_selector:
            return body
    raise AssertionError(f'missing CSS rule: {selector}')


class CompactHeaderLayoutTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.css = STYLE_PATH.read_text(encoding='utf-8')
        cls.monitor_template = MONITOR_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.files_template = FILES_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.logs_template = LOGS_TEMPLATE_PATH.read_text(encoding='utf-8')

    def test_only_monitor_and_files_remove_page_subtitles(self):
        self.assertNotIn('page-subtitle', self.monitor_template)
        self.assertNotIn('page-subtitle', self.files_template)
        self.assertNotIn('维护需要周期性检查的目录', self.monitor_template)
        self.assertNotIn('查看云端目录与 mtime 缓存状态', self.files_template)

        self.assertIn('page-subtitle', self.logs_template)
        self.assertIn('实时查看扫描、mtime 更新与 Webhook 处理记录', self.logs_template)
        self.assertIn('.page-subtitle {', self.css)

    def test_monitor_keeps_live_stat_nodes_in_compact_single_line_cards(self):
        self.assertIn('class="page-header page-header--compact"', self.monitor_template)
        self.assertEqual(self.monitor_template.count('<article class="stat-card"'), 3)
        for stat_id in ('stat-total', 'stat-enabled', 'stat-disabled'):
            self.assertIn(f'id="{stat_id}"', self.monitor_template, stat_id)
        for title in ('已保存的目录规则', '已创建定时任务', '保留配置但不执行'):
            self.assertIn(f'title="{title}"', self.monitor_template, title)
        self.assertNotIn('<small>', self.monitor_template)

    def test_files_keeps_breadcrumb_and_compact_counts(self):
        self.assertIn('class="page-header page-header--compact"', self.files_template)
        self.assertEqual(self.files_template.count('<article class="stat-card"'), 3)
        self.assertIn('<nav class="breadcrumb" aria-label="当前路径">', self.files_template)
        self.assertIn('href="{{ link }}"', self.files_template)
        for count in ('{{ counts[0] }}', '{{ counts[1] }}', '{{ counts[2] }}'):
            self.assertIn(f'<strong>{count}</strong>', self.files_template, count)
        for title in ('当前层级的子目录数量', '当前层级的文件数量', '当前层级的全部条目数量'):
            self.assertIn(f'title="{title}"', self.files_template, title)
        self.assertNotIn('<small>', self.files_template)

    def test_compact_css_uses_single_line_metric_cards_and_tight_spacing(self):
        compact_header = _rule_block(self.css, '.page-header--compact')
        stats_grid = _rule_block(self.css, '.stats-grid')
        stat_card = _rule_block(self.css, '.stat-card')
        stat_body = _rule_block(self.css, '.stat-card div')
        stat_label = _rule_block(self.css, '.stat-card p')
        stat_value = _rule_block(self.css, '.stat-card strong')
        breadcrumb = _rule_block(self.css, '.breadcrumb')

        self.assertIn('align-items: center;', compact_header)
        self.assertIn('margin-bottom: 14px;', compact_header)
        self.assertIn('gap: 10px;', stats_grid)
        self.assertIn('margin-bottom: 12px;', stats_grid)
        self.assertIn('min-height: 42px;', stat_card)
        self.assertIn('padding: 7px 12px;', stat_card)
        self.assertIn('border-radius: 13px;', stat_card)
        self.assertIn('gap: 9px;', stat_card)
        self.assertIn('display: flex;', stat_body)
        self.assertIn('justify-content: space-between;', stat_body)
        self.assertIn('white-space: nowrap;', stat_label)
        self.assertIn('font-size: 20px;', stat_value)
        self.assertNotIn('.stat-card small', self.css)
        self.assertIn('margin: 0 0 10px;', breadcrumb)

    def test_table_viewport_uses_freed_vertical_space(self):
        table_wrap = _rule_block(self.css, '.table-wrap')
        self.assertIn('height: clamp(360px, calc(100vh - 300px), 580px);', table_wrap)

    def test_mobile_keeps_three_compact_cards_then_stacks_on_phones(self):
        tablet_css = self.css[
            self.css.index('@media (max-width: 720px)'):self.css.index('@media (max-width: 520px)')
        ]
        phone_css = self.css[self.css.index('@media (max-width: 520px)'):]

        self.assertIn('grid-template-columns: repeat(3, minmax(0, 1fr));', tablet_css)
        self.assertIn('display: none;', _rule_block(tablet_css, '.stat-card__icon'))
        self.assertIn('grid-template-columns: 1fr;', phone_css)
        self.assertIn('min-height: 40px;', _rule_block(phone_css, '.stat-card'))


if __name__ == '__main__':
    unittest.main()
