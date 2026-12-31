import re
import unittest

from jinja2 import Environment, FileSystemLoader

from tests.support import REPO_ROOT


TEMPLATE_ROOT = REPO_ROOT / 'app' / 'templates'
SETTINGS_TEMPLATE_PATH = TEMPLATE_ROOT / 'settings' / 'settings.html'
SIDEBAR_TEMPLATE_PATH = TEMPLATE_ROOT / 'sidebar.html'
BASE_TEMPLATE_PATH = TEMPLATE_ROOT / 'base.html'
APP_JS_PATH = REPO_ROOT / 'app' / 'static' / 'js' / 'app.js'
SETTINGS_JS_PATH = REPO_ROOT / 'app' / 'static' / 'js' / 'settings.js'
STYLE_PATH = REPO_ROOT / 'app' / 'static' / 'css' / 'style.css'
ENTRYPOINT_PATH = REPO_ROOT / 'entrypoint'


def _rule_blocks(css, selector):
    normalized_selector = ' '.join(selector.split())
    css = re.sub(r'/\*.*?\*/', '', css, flags=re.DOTALL)
    return [
        body
        for prelude, body in re.findall(r'([^{}]+)\{([^{}]*)\}', css, re.DOTALL)
        if ' '.join(prelude.split()) == normalized_selector
    ]


def _single_rule(css, selector):
    blocks = _rule_blocks(css, selector)
    if not blocks:
        raise AssertionError(f'missing CSS rule: {selector}')
    return blocks[0]


def _rule_containing(css, *selectors):
    css = re.sub(r'/\*.*?\*/', '', css, flags=re.DOTALL)
    expected = {' '.join(selector.split()) for selector in selectors}
    for prelude, body in re.findall(r'([^{}]+)\{([^{}]*)\}', css, re.DOTALL):
        actual = {
            ' '.join(part.split())
            for part in prelude.split(',')
            if part.strip()
        }
        if expected.issubset(actual):
            return body
    raise AssertionError(f'missing CSS rule containing: {sorted(expected)}')


def _media_block(css, query, last=False):
    matches = [match.start() for match in re.finditer(re.escape(query), css)]
    if not matches:
        raise AssertionError(f'missing media query: {query}')
    start = matches[-1] if last else matches[0]
    opening = css.index('{', start)
    depth = 0
    for index in range(opening, len(css)):
        if css[index] == '{':
            depth += 1
        elif css[index] == '}':
            depth -= 1
            if depth == 0:
                return css[opening + 1:index]
    raise AssertionError(f'unclosed media query: {query}')


class SettingsUiTemplateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = SETTINGS_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.sidebar = SIDEBAR_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.base = BASE_TEMPLATE_PATH.read_text(encoding='utf-8')
        cls.app_js = APP_JS_PATH.read_text(encoding='utf-8')
        cls.settings_js = SETTINGS_JS_PATH.read_text(encoding='utf-8')
        cls.css = STYLE_PATH.read_text(encoding='utf-8')

    def test_settings_template_parses_and_uses_shared_shell(self):
        environment = Environment(
            loader=FileSystemLoader(str(TEMPLATE_ROOT)),
            autoescape=True,
        )
        for name in ('settings/settings.html', 'sidebar.html', 'base.html'):
            environment.parse(
                (TEMPLATE_ROOT / name).read_text(encoding='utf-8'),
            )

        self.assertIn('{% extends "base.html" %}', self.template)
        self.assertIn('{% block page_id %}settings{% endblock %}', self.template)
        self.assertIn("sidebar_active='settings'", self.template)
        self.assertIn('settings_section=current_section', self.template)
        self.assertIn('{% include "sidebar.html" %}', self.template)
        self.assertIn('{% include "message.html" %}', self.template)
        self.assertIn('<section class="panel-card settings-card"', self.template)
        self.assertIn('data-settings-root', self.template)
        self.assertIn(
            '<footer class="settings-action-bar" data-settings-footer hidden>',
            self.template,
        )

    def test_sidebar_renders_grove_tree_and_all_five_sections(self):
        self.assertIn('data-nav="settings"', self.sidebar)
        self.assertIn('data-settings-nav-group', self.sidebar)
        self.assertIn('data-settings-subnav', self.sidebar)
        self.assertIn('id="settings-subnav"', self.sidebar)
        self.assertIn('<use href="#icon-sliders"></use>', self.sidebar)
        self.assertIn('class="icon nav-item__chevron"', self.sidebar)
        self.assertIn('aria-expanded=', self.sidebar)
        self.assertIn('<div class="nav-tree__inner">', self.sidebar)
        self.assertEqual(self.sidebar.count('class="nav-subitem '), 5)

        expected = (
            ('general', '基础与安全'),
            ('scheduler', '调度与 Webhook'),
            ('storage', '存储与数据库'),
            ('media', '媒体服务'),
            ('backup', '备份与恢复'),
        )
        for section, label in expected:
            self.assertIn(f'data-settings-section="{section}"', self.sidebar)
            self.assertIn(f"section='{section}'", self.sidebar)
            self.assertIn(f'<span>{label}</span>', self.sidebar)

    def test_base_loads_settings_runtime_once_outside_main_panel(self):
        script = "filename='js/settings.js'"
        self.assertEqual(self.base.count(script), 1)
        self.assertLess(
            self.base.index("filename='js/app.js'"),
            self.base.index(script),
        )
        self.assertLess(
            self.base.index('</main>'),
            self.base.index(script),
        )

    def test_all_five_panels_and_yaml_field_hooks_are_present(self):
        for section in ('general', 'scheduler', 'storage', 'media', 'backup'):
            self.assertIn(f'data-settings-panel="{section}"', self.template)
            self.assertIn(f'data-settings-section="{section}"', self.template)

        expected_fields = {
            'flask.host',
            'flask.port',
            'flask.username',
            'flask.password',
            'flask.secret_key',
            'logging.level',
            'logging.retention_days',
            'logging.max_entries',
            'logging.max_db_mb',
            'flask.scheduler.timezone',
            'flask.scheduler.default_interval',
            'flask.filechangehandler.timer_interval',
            'flask.filechangehandler.allowed_exts',
            'flask.filechangehandler.allowed_path_keywords',
            'flask.filechangehandler.sync_other_device_enabled',
            'flask.filechangehandler.sync_other_device_url',
            'storage_providers.provider',
            'storage_providers.clouddrive2.host',
            'storage_providers.clouddrive2.username',
            'storage_providers.clouddrive2.password',
            'storage_providers.clouddrive2.timeout',
            'storage_providers.openlist.host',
            'storage_providers.openlist.username',
            'storage_providers.openlist.password',
            'storage_providers.openlist.timeout',
            'databases.redis.host',
            'databases.redis.port',
            'databases.redis.username',
            'databases.redis.password',
            'databases.redis.db',
            'databases.redis.socket_timeout',
            'databases.redis.pool_enabled',
            'databases.redis.celery_broker_db',
            'databases.redis.celery_result_db',
            'databases.redis.celery_worker_concurrency',
            'databases.sqlite.path',
            'databases.sqlite.pool_timeout',
            'databases.sqlite.pool_size',
            'media_servers.plex.enabled',
            'media_servers.plex.host',
            'media_servers.plex.token',
            'media_servers.plex.isfile_based_scanning',
            'media_servers.plex.path_mapping.enabled',
            'media_servers.plex.path_mapping.rules',
            'media_servers.emby.enabled',
            'media_servers.emby.host',
            'media_servers.emby.api_key',
            'media_servers.emby.isfile_based_scanning',
            'media_servers.emby.path_mapping.enabled',
            'media_servers.emby.path_mapping.rules',
            'media_servers.embystrm.enabled',
            'media_servers.embystrm.host',
            'media_servers.embystrm.api_key',
            'media_servers.embystrm.isfile_based_scanning',
            'media_servers.embystrm.path_mapping.enabled',
            'media_servers.embystrm.path_mapping.rules',
            'media_servers.embystrm.strm.root_mapping',
            'media_servers.embystrm.strm.video_exts',
            'media_servers.embystrm.strm.metadata_exts',
            'media_servers.embystrm.strm.max_workers',
            'media_servers.embystrm.strm.enable_copy_metadata',
            'media_servers.embystrm.strm.enable_clean_invalid_strm',
            'media_servers.embystrm.strm.enable_clean_invalid_folders',
            'media_servers.embystrm.strm.enable_clean_invalid_metadata',
        }
        for field in expected_fields:
            self.assertIn(f'data-setting="{field}"', self.template, field)

    def test_sensitive_fields_never_render_values_and_support_explicit_clear(self):
        for field in (
            'flask.password',
            'flask.secret_key',
            'storage_providers.clouddrive2.password',
            'storage_providers.openlist.password',
            'databases.redis.password',
            'media_servers.plex.token',
            'media_servers.emby.api_key',
            'media_servers.embystrm.api_key',
        ):
            match = re.search(
                rf'<input[^>]*data-setting="{re.escape(field)}"[^>]*>',
                self.template,
                re.DOTALL,
            )
            self.assertIsNotNone(match, field)
            self.assertIn('data-secret', match.group(0), field)
            self.assertNotIn('value=', match.group(0), field)

        for field in (
            'storage_providers.clouddrive2.password',
            'storage_providers.openlist.password',
            'databases.redis.password',
            'media_servers.plex.token',
            'media_servers.emby.api_key',
            'media_servers.embystrm.api_key',
        ):
            self.assertIn(f'data-clear-secret="{field}"', self.template)
        self.assertIn('留空保持不变', self.template)
        self.assertIn('修改后现有登录会话将失效', self.template)
        self.assertIn('不可清空', self.template)
        for field in (
            'flask.password',
            'storage_providers.clouddrive2.password',
            'storage_providers.openlist.password',
            'databases.redis.password',
            'media_servers.plex.token',
            'media_servers.emby.api_key',
            'media_servers.embystrm.api_key',
        ):
            self.assertNotIn(
                f'<label class="form-field" data-field="{field}">',
                self.template,
            )

    def test_dynamic_editors_cover_extensions_keywords_and_mapping_rows(self):
        for field in (
            'flask.filechangehandler.allowed_exts',
            'flask.filechangehandler.allowed_path_keywords',
            'media_servers.embystrm.strm.video_exts',
            'media_servers.embystrm.strm.metadata_exts',
        ):
            self.assertIn(f'data-token-editor', self.template)
            self.assertIn(f'data-setting="{field}"', self.template)

        for field in (
            'media_servers.plex.path_mapping.rules',
            'media_servers.emby.path_mapping.rules',
            'media_servers.embystrm.path_mapping.rules',
        ):
            self.assertIn(f'data-setting="{field}"', self.template)
            self.assertIn('data-row-columns="from,to"', self.template)
        self.assertIn('data-setting="media_servers.embystrm.strm.root_mapping"', self.template)
        self.assertIn('data-row-columns="src,dest,mount"', self.template)
        self.assertIn('data-row-add', self.template)
        self.assertIn('添加映射规则', self.template)
        self.assertIn('添加根目录映射', self.template)

    def test_effect_badges_env_locks_and_emby_conflict_notice_are_present(self):
        for token in (
            '需重启',
            'Web 热生效',
            '保存即热生效',
            '环境变量锁定',
            'OpenList 超时目前仅写入配置',
            'data-emby-conflict',
            'Emby 与 EmbyStrm 同时启用',
            'destructive',
            '破坏性清理',
        ):
            self.assertIn(token, self.template, token)
        self.assertGreaterEqual(self.template.count('data-env-lock'), 4)

    def test_backup_reset_export_and_restart_ui_use_frozen_endpoints(self):
        self.assertIn('href="/settings/export/"', self.template)
        self.assertGreaterEqual(self.template.count('data-no-pjax'), 2)
        self.assertIn('data-settings-action="full-export"', self.template)
        self.assertIn('校验密码导出完整 YAML', self.template)
        self.assertIn('id="settings-password-dialog"', self.template)
        self.assertIn('id="settings-reset-dialog"', self.template)
        self.assertIn('恢复默认预览', self.template)
        self.assertIn('敏感凭据、Token、API Key 与管理员用户名受保护', self.template)
        self.assertIn('data-reset-section="general"', self.template)
        self.assertIn('data-reset-section="media"', self.template)
        self.assertIn('data-backup-list', self.template)
        self.assertIn('data-backup-note', self.template)
        self.assertIn('立即创建备份', self.template)
        self.assertIn('data-pending-fields', self.template)
        self.assertIn('data-env-readonly', self.template)
        self.assertIn('data-config-path', self.template)

    def test_restart_button_precedes_reset_and_is_available_on_all_sections(self):
        actions_start = self.template.index(
            '<div class="page-actions settings-page-actions">'
        )
        restart_index = self.template.index(
            'data-settings-action="restart-service"',
            actions_start,
        )
        backup_branch = self.template.index(
            "{% if current_section == 'backup' %}",
            actions_start,
        )
        reset_index = self.template.index(
            'data-settings-action="reset-default"',
            actions_start,
        )

        self.assertLess(restart_index, backup_branch)
        self.assertLess(restart_index, reset_index)
        self.assertEqual(
            self.template.count('data-settings-action="restart-service"'),
            1,
        )
        self.assertIn('data-restart-button', self.template)
        self.assertIn('data-restart-label', self.template)
        self.assertIn('data-restart-status', self.template)
        self.assertIn('服务正在重启，等待重新连接…', self.template)
        self.assertIn('>重启服务</span>', self.template)
        self.assertIn('href="#icon-power"', self.template)

    def test_connection_test_controls_cover_all_seven_service_cards(self):
        targets = (
            'clouddrive2',
            'openlist',
            'redis',
            'sqlite',
            'plex',
            'emby',
            'embystrm',
        )
        for target in targets:
            self.assertEqual(
                self.template.count(
                    f'data-connection-scope="{target}"'
                ),
                1,
                target,
            )
            self.assertEqual(
                self.template.count(
                    f'data-connection-test="{target}"'
                ),
                1,
                target,
            )
            self.assertEqual(
                self.template.count(
                    f'data-connection-result="{target}"'
                ),
                1,
                target,
            )
        self.assertEqual(
            self.template.count('data-connection-test="'),
            7,
        )
        self.assertEqual(
            self.template.count('data-connection-result="'),
            7,
        )
        self.assertEqual(
            self.template.count('data-connection-test-label>测试连通性</span>'),
            7,
        )
        self.assertEqual(self.template.count('settings-card-head-tools'), 7)

    def test_entrypoint_execs_supervisord_as_pid_one(self):
        entrypoint = ENTRYPOINT_PATH.read_text(encoding='utf-8')
        self.assertIn(
            'exec /usr/local/bin/supervisord -c /etc/supervisord.conf',
            entrypoint,
        )
        self.assertNotIn(
            '\ncd /app && /usr/local/bin/supervisord -c /etc/supervisord.conf',
            entrypoint,
        )

    def test_settings_js_mounts_with_abortable_cleanup_and_frozen_requests(self):
        for token in (
            "App.registerPage('settings'",
            'new AbortController()',
            'controller.abort()',
            'cleanups.forEach',
            "App.api('/settings/config/'",
            'method: \'PUT\'',
            "App.api('/settings/reset-defaults/'",
            "App.api('/settings/backups/'",
            '/settings/backups/${encodeURIComponent(name)}/restore/',
            '/settings/backups/${encodeURIComponent(name)}/',
            "fetch('/settings/export/full/'",
            'response.status === 403',
            'createObjectURL',
            'clear_secrets',
            'data-clear-secret',
            '回滚恢复',
            "fetch('/settings/restart/'",
            'RESTART_POLL_TIMEOUT_MS = 45000',
            'restartPollController.abort()',
            '当前表单存在未保存改动，重启不会自动保存',
            '服务已重启，新配置已生效',
            '服务已重启，请重新登录',
            '等待重连超时；如刚修改了监听地址或端口，请刷新或访问新地址',
            'CONNECTION_TARGET_FIELDS',
            "'/settings/test-connection/'",
            'collectConnectionPayload',
            "App.setButtonBusy(button, true, '测试中…')",
            'renderConnectionResult',
            'cancelConnectionTest',
            'connectionControllers.forEach',
        ):
            self.assertIn(token, self.settings_js, token)

    def test_pjax_routes_settings_sections_and_sidebar_notch(self):
        for token in (
            "['monitor', 'files', 'logs', 'settings']",
            'data-settings-nav-group',
            'data-settings-section',
            'settingsSubmenu',
            'ResizeObserver',
            'syncUrl',
            "setSettingsExpanded(true",
            "setSettingsExpanded(false",
        ):
            self.assertIn(token, self.app_js, token)
        self.assertIn('pageNameForUrl', self.app_js)
        self.assertIn('syncSidebarForUrl', self.app_js)
        self.assertIn('settings.js', self.base)


class SettingsUiStylesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.css = STYLE_PATH.read_text(encoding='utf-8')
        cls.css_without_comments = re.sub(
            r'/\*.*?\*/',
            '',
            cls.css,
            flags=re.DOTALL,
        )

    def test_sidebar_tree_uses_soft_connector_lines_and_grove_active_state(self):
        nav = _single_rule(self.css, '.sidebar__nav')
        tree = _single_rule(self.css, '.nav-tree')
        inner = _single_rule(self.css, '.nav-tree__inner')
        vertical = _single_rule(self.css, '.nav-tree__inner::before')
        branch = _single_rule(self.css, '.nav-subitem::before')
        active = _single_rule(self.css, '.nav-subitem.is-active')
        expanded = _single_rule(self.css, '.nav-group.is-expanded .nav-tree')
        chevron = _single_rule(
            self.css,
            '.nav-group.is-expanded .nav-item__chevron',
        )

        self.assertIn('overflow-y: auto;', nav)
        self.assertIn('min-height: 0;', nav)
        self.assertIn('grid-template-rows: 0fr;', tree)
        self.assertIn('grid-template-rows: 1fr;', expanded)
        self.assertIn('overflow: hidden;', inner)
        self.assertIn('width: 1px;', vertical)
        self.assertIn('background: linear-gradient(', vertical)
        self.assertIn('height: 1px;', branch)
        self.assertIn('background: linear-gradient(', active)
        self.assertIn('transform: rotate(90deg);', chevron)

    def test_settings_desktop_card_scroll_and_docked_action_bar(self):
        card = _single_rule(self.css, '.settings-card')
        scroll = _single_rule(self.css, '.settings-card__scroll')
        bar = _single_rule(self.css, '.settings-action-bar')
        self.assertIn('flex: 1 1 auto;', card)
        self.assertIn('min-height: 0;', card)
        self.assertIn('flex-direction: column;', card)
        self.assertIn('overflow-y: auto;', scroll)
        self.assertIn('flex: 1 1 auto;', scroll)
        self.assertIn('scrollbar-width: thin;', scroll)
        self.assertIn('flex: 0 0 auto;', bar)
        self.assertIn('justify-content: space-between;', bar)

    def test_mobile_shows_section_tabs_and_hides_tree(self):
        mobile = _media_block(self.css, '@media (max-width: 960px)', last=True)
        tabs = _single_rule(mobile, '.settings-tabs')
        active_tab = _single_rule(mobile, '.settings-tab.is-active')
        self.assertIn('display: flex;', tabs)
        self.assertIn('overflow-x: auto;', tabs)
        self.assertIn('display: none;', _single_rule(mobile, '.nav-tree'))
        self.assertIn('linear-gradient(', active_tab)
        self.assertIn('position: sticky;', _single_rule(mobile, '.settings-action-bar'))

    def test_settings_styles_have_balanced_braces(self):
        opening = self.css_without_comments.count('{')
        closing = self.css_without_comments.count('}')
        self.assertEqual(opening, closing)

    def test_restart_button_pending_and_waiting_states_are_styled(self):
        pending = _single_rule(
            self.css,
            '.settings-restart-button.is-restart-pending',
        )
        dot = _single_rule(
            self.css,
            '.settings-restart-button.is-restart-pending .settings-restart-button__dot',
        )
        status = _single_rule(self.css, '.settings-restart-status')

        self.assertIn('background: #fff7e4;', pending)
        self.assertIn('border-color: #e8c77d;', pending)
        self.assertIn('display: inline-block;', dot)
        self.assertIn('white-space: nowrap;', status)

    def test_parallel_form_fields_share_fixed_label_header_height(self):
        header = _rule_containing(
            self.css,
            '.settings-form-grid .form-field > .form-label',
            '.settings-form-grid .form-field > .form-label-row',
        )
        label_row = _single_rule(
            self.css,
            '.settings-form-grid .form-field > .form-label-row',
        )
        label_row_badge = _rule_containing(
            self.css,
            '.settings-form-grid .form-field > .form-label-row > .badge',
            '.settings-form-grid .form-field > .form-label-row > .setting-effect',
        )

        self.assertIn('display: flex;', header)
        self.assertIn('align-items: center;', header)
        self.assertIn('min-height: 24px;', header)
        self.assertIn('line-height: 1.25;', header)
        self.assertIn('flex-wrap: nowrap;', label_row)
        self.assertIn('gap: 6px;', label_row)
        self.assertIn('flex: 0 0 auto;', label_row_badge)
        self.assertIn('min-height: 22px;', label_row_badge)
        self.assertIn('line-height: 1.2;', label_row_badge)

    def test_connection_test_controls_and_result_badges_are_styled(self):
        header = _single_rule(self.css, '.settings-section-card__head')
        tools = _single_rule(self.css, '.settings-card-head-tools')
        result = _single_rule(self.css, '.settings-connection-result')
        loading = _single_rule(
            self.css,
            '.settings-connection-result.is-loading',
        )
        error = _single_rule(
            self.css,
            '.settings-connection-result.is-error',
        )

        self.assertIn('flex-wrap: wrap;', header)
        self.assertIn('justify-content: flex-end;', tools)
        self.assertIn('gap: 8px;', tools)
        self.assertIn('max-width: 58%;', tools)
        self.assertIn('background: var(--mint-soft);', result)
        self.assertIn('border-radius: 999px;', result)
        self.assertIn('background: #f2f5f2;', loading)
        self.assertIn('background: var(--danger-soft);', error)


if __name__ == '__main__':
    unittest.main()
