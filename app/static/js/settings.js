(function () {
    'use strict';

    const SECTIONS = ['general', 'scheduler', 'storage', 'media', 'backup'];
    const CONFIG_SECTIONS = ['general', 'scheduler', 'storage', 'media'];
    const SECTION_LABELS = {
        general: '基础与安全',
        scheduler: '调度与 Webhook',
        storage: '存储与数据库',
        media: '媒体服务',
        backup: '备份与恢复',
    };
    const ENV_NAMES_BY_FIELD = {
        'logging.level': ['LOG_LEVEL'],
        'logging.retention_days': ['LOG_RETENTION_DAYS'],
        'logging.max_entries': ['LOG_MAX_ENTRIES'],
        'logging.max_db_mb': ['LOG_MAX_DB_MB'],
    };
    const ROW_COLUMN_LABELS = {
        from: '源路径',
        to: '目标路径',
        src: '网盘根路径',
        dest: 'STRM 存放路径',
        mount: '本地挂载根路径',
    };
    const SERVICE_PROVIDER_LABELS = {
        clouddrive2: 'CloudDrive2',
        openlist: 'OpenList',
    };
    const SERVICE_MEDIA_LABELS = [
        ['plex', 'Plex'],
        ['emby', 'Emby'],
        ['embystrm', 'EmbyStrm'],
    ];
    const RESTART_POLL_START_DELAY_MS = 1500;
    const RESTART_POLL_INTERVAL_MS = 1000;
    const RESTART_POLL_TIMEOUT_MS = 45000;
    const RESTART_TIMEOUT_MESSAGE =
        '等待重连超时；如刚修改了监听地址或端口，请刷新或访问新地址';
    const CONNECTION_TARGET_FIELDS = {
        clouddrive2: [
            'storage_providers.clouddrive2.host',
            'storage_providers.clouddrive2.username',
            'storage_providers.clouddrive2.password',
            'storage_providers.clouddrive2.timeout',
        ],
        openlist: [
            'storage_providers.openlist.host',
            'storage_providers.openlist.username',
            'storage_providers.openlist.password',
            'storage_providers.openlist.timeout',
        ],
        redis: [
            'databases.redis.host',
            'databases.redis.port',
            'databases.redis.username',
            'databases.redis.password',
            'databases.redis.db',
            'databases.redis.socket_timeout',
        ],
        sqlite: ['databases.sqlite.path'],
        plex: ['media_servers.plex.host', 'media_servers.plex.token'],
        emby: ['media_servers.emby.host', 'media_servers.emby.api_key'],
        embystrm: [
            'media_servers.embystrm.host',
            'media_servers.embystrm.api_key',
        ],
    };

    function resolveUrl(value) {
        try {
            return new URL(value, window.location.href);
        } catch (error) {
            return null;
        }
    }

    function isLoginUrl(url) {
        if (!url) return false;
        const pathname = String(url.pathname || '').replace(/\/+$/, '') || '/';
        return (
            pathname === '/auth' ||
            pathname.startsWith('/auth/') ||
            (pathname === '/' && url.searchParams.get('page') === 'login')
        );
    }

    function responseHeader(response, name) {
        const headers = response && response.headers;
        if (!headers) return '';
        if (typeof headers.get === 'function') {
            return String(headers.get(name) || '');
        }
        return String(
            headers[name] ||
                headers[String(name).toLowerCase()] ||
                headers[String(name).toUpperCase()] ||
                '',
        );
    }

    function responseIsOk(response) {
        if (!response) return false;
        if (typeof response.ok === 'boolean') return response.ok;
        const status = Number(response.status);
        return Number.isFinite(status) && status >= 200 && status < 300;
    }

    function restartLoginTarget(response) {
        if (!response) return null;
        if (response.status === 401) return resolveUrl('/auth/login/');
        const location = responseHeader(response, 'Location');
        if (response.status >= 300 && response.status < 400 && location) {
            const target = resolveUrl(location);
            if (isLoginUrl(target)) return target;
        }
        if (response.url) {
            const target = resolveUrl(response.url);
            if (isLoginUrl(target)) return target;
        }
        return null;
    }

    function isAbortError(error) {
        return Boolean(error && error.name === 'AbortError');
    }

    function hasOwn(object, key) {
        return Boolean(
            object &&
                typeof object === 'object' &&
                Object.prototype.hasOwnProperty.call(object, key),
        );
    }

    function normalizeSection(value, fallback = 'general') {
        const section = String(value ?? '')
            .trim()
            .toLowerCase();
        return SECTIONS.includes(section) ? section : fallback;
    }

    function getPath(source, path) {
        if (!source || typeof source !== 'object') return undefined;
        if (hasOwn(source, path)) return source[path];
        const parts = String(path || '').split('.');
        let cursor = source;
        for (const part of parts) {
            if (!cursor || typeof cursor !== 'object' || !hasOwn(cursor, part)) {
                return undefined;
            }
            cursor = cursor[part];
        }
        return cursor;
    }

    function setPath(target, path, value) {
        if (!target || typeof target !== 'object') return;
        if (hasOwn(target, path)) {
            target[path] = value;
            return;
        }
        const parts = String(path || '').split('.');
        let cursor = target;
        for (let index = 0; index < parts.length - 1; index += 1) {
            const part = parts[index];
            if (!cursor[part] || typeof cursor[part] !== 'object') {
                cursor[part] = {};
            }
            cursor = cursor[part];
        }
        cursor[parts[parts.length - 1]] = value;
    }

    function toBoolean(value) {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return value !== 0;
        return ['1', 'true', 'yes', 'on', 'enabled'].includes(
            String(value ?? '').trim().toLowerCase(),
        );
    }

    function formatServiceStatusSummary(provider, mediaServers) {
        const rawProvider = String(provider ?? '').trim();
        let providerLabel = SERVICE_PROVIDER_LABELS[rawProvider.toLowerCase()];
        if (!providerLabel) {
            providerLabel = rawProvider
                ? `${rawProvider[0].toUpperCase()}${rawProvider.slice(1)}`
                : '未知存储';
        }
        const enabledMedia =
            mediaServers && typeof mediaServers === 'object'
                ? SERVICE_MEDIA_LABELS.filter(([key]) =>
                      toBoolean(getPath(mediaServers, `${key}.enabled`)),
                  ).map(([, label]) => label)
                : [];
        const mediaSummary = enabledMedia.length
            ? enabledMedia.join('&')
            : '未启用媒体服务';
        return `${providerLabel}·${mediaSummary}`;
    }

    function serviceStatusFromData(data) {
        if (!data || typeof data !== 'object') return '';
        const direct = String(data.service_status_text ?? '').trim();
        if (direct) return direct;
        const config =
            data.config_snapshot &&
            typeof data.config_snapshot === 'object' &&
            !Array.isArray(data.config_snapshot)
                ? data.config_snapshot
                : data.config &&
                    typeof data.config === 'object' &&
                    !Array.isArray(data.config)
                  ? data.config
                  : null;
        if (!config) return '';
        return formatServiceStatusSummary(
            getPath(config, 'storage_providers.provider'),
            getPath(config, 'media_servers'),
        );
    }

    function normalizeStringList(value) {
        if (Array.isArray(value)) {
            return value
                .map((item) => String(item ?? '').trim())
                .filter(Boolean);
        }
        if (typeof value === 'string') {
            return value
                .split(/[,\n\r，]+/)
                .map((item) => item.trim())
                .filter(Boolean);
        }
        return [];
    }

    function splitTokenInput(value) {
        return String(value ?? '')
            .split(/[,\n\r，]+/)
            .map((item) => item.trim())
            .filter(Boolean);
    }

    function normalizeToken(mode, value) {
        const raw = String(value ?? '').trim();
        if (!raw) return '';
        if (mode !== 'extension') return raw;
        const extension = raw.toLowerCase().replace(/^\.+/, '');
        return extension ? `.${extension}` : '';
    }

    function deduplicateTokens(tokens, mode) {
        const result = [];
        const seen = new Set();
        tokens.forEach((token) => {
            const normalized = normalizeToken(mode, token);
            if (!normalized) return;
            const key = mode === 'extension' ? normalized.toLowerCase() : normalized;
            if (seen.has(key)) return;
            seen.add(key);
            result.push(normalized);
        });
        return result;
    }

    function normalizeFieldNames(value) {
        if (Array.isArray(value)) {
            return value
                .map((item) => {
                    if (typeof item === 'string') return item.trim();
                    if (item && typeof item === 'object') {
                        return String(item.field || item.name || item.key || '').trim();
                    }
                    return String(item ?? '').trim();
                })
                .filter(Boolean);
        }
        if (value && typeof value === 'object') {
            return Object.keys(value).filter(Boolean);
        }
        if (typeof value === 'string' && value.trim()) return [value.trim()];
        return [];
    }

    function normalizeEnvironmentEntries(value) {
        if (!value) return [];
        if (Array.isArray(value)) {
            return value
                .map((item) => {
                    if (typeof item === 'string') {
                        return { key: item.trim(), value: undefined, field: '' };
                    }
                    if (!item || typeof item !== 'object') return null;
                    const key = String(
                        item.key || item.name || item.env || item.env_name || item.field || '',
                    ).trim();
                    if (!key) return null;
                    return {
                        key,
                        value: item.value ?? item.current ?? item.effective,
                        field: String(item.field || '').trim(),
                    };
                })
                .filter(Boolean);
        }
        if (typeof value === 'object') {
            return Object.entries(value)
                .map(([key, entry]) => {
                    if (entry === false || entry === null || entry === undefined) return null;
                    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                        return {
                            key,
                            value:
                                entry.value ??
                                entry.current ??
                                entry.effective ??
                                entry.override,
                            field: String(entry.field || '').trim(),
                        };
                    }
                    return { key, value: entry, field: '' };
                })
                .filter(Boolean);
        }
        return [];
    }

    function countItems(value) {
        if (Array.isArray(value)) return value.length;
        if (value && typeof value === 'object') return Object.keys(value).length;
        if (typeof value === 'number' && Number.isFinite(value)) {
            return Math.max(0, Math.floor(value));
        }
        return value ? 1 : 0;
    }

    function secretIsConfigured(status, path) {
        if (!status) return false;
        const direct = getPath(status, path);
        if (direct !== undefined) {
            if (typeof direct === 'string') {
                return !['', '0', 'false', 'none', 'missing', 'unset'].includes(
                    direct.trim().toLowerCase(),
                );
            }
            return Boolean(direct);
        }
        if (Array.isArray(status)) {
            return status.includes(path) || status.includes(String(path).split('.').pop());
        }
        return false;
    }

    function formatValueForDisplay(value) {
        if (value === undefined) return '—';
        if (value === null) return 'null';
        if (typeof value === 'boolean') return value ? 'true' : 'false';
        if (typeof value === 'object') {
            try {
                return JSON.stringify(value);
            } catch (error) {
                return String(value);
            }
        }
        const text = String(value);
        return text === '' ? '""' : text;
    }

    function isSensitiveField(field) {
        const normalized = String(field || '').toLowerCase();
        return (
            normalized.includes('password') ||
            normalized.includes('secret') ||
            normalized.includes('token') ||
            normalized.includes('api_key') ||
            normalized.endsWith('.key')
        );
    }

    function filenameFromDisposition(header) {
        const value = String(header || '');
        const encoded = value.match(/filename\*=UTF-8''([^;]+)/i);
        if (encoded && encoded[1]) {
            try {
                return decodeURIComponent(encoded[1].replace(/["']/g, ''));
            } catch (error) {
                return encoded[1].replace(/["']/g, '');
            }
        }
        const plain = value.match(/filename="?([^";]+)"?/i);
        return plain && plain[1] ? plain[1].trim() : '';
    }

    function buildFallbackExportName() {
        const timestamp = new Date()
            .toISOString()
            .replace(/[-:T]/g, '')
            .replace(/\.\d+Z$/, 'Z');
        return `partial-scanner-settings-full-${timestamp}.yaml`;
    }

    function collectDomSectionPayload(root, section) {
        const panel = root ? root.querySelector(`[data-settings-panel="${section}"]`) : null;
        const values = {};
        const clearSecrets = [];
        if (!panel) return { section, values, clear_secrets: clearSecrets };
        const cleared = new Set();
        panel.querySelectorAll('[data-clear-secret]').forEach((checkbox) => {
            const field =
                (checkbox.dataset && checkbox.dataset.clearSecret) ||
                checkbox.getAttribute('data-clear-secret');
            if (checkbox.checked && field && !checkbox.closest('[hidden]')) {
                cleared.add(field);
                clearSecrets.push(field);
            }
        });
        panel
            .querySelectorAll('input[data-setting], select[data-setting], textarea[data-setting]')
            .forEach((control) => {
                const field =
                    (control.dataset && control.dataset.setting) ||
                    control.getAttribute('data-setting');
                if (
                    !field ||
                    control.disabled ||
                    cleared.has(field) ||
                    control.closest('[hidden]')
                ) {
                    return;
                }
                if (control.hasAttribute('data-secret')) {
                    const value = String(control.value || '');
                    if (value !== '') values[field] = value;
                    return;
                }
                if (control.type === 'checkbox') {
                    values[field] = Boolean(control.checked);
                } else if (control.type === 'number') {
                    const raw = String(control.value ?? '').trim();
                    values[field] = raw === '' ? '' : Number(raw);
                } else {
                    values[field] = String(control.value ?? '').trim();
                }
            });
        panel.querySelectorAll('[data-token-editor]').forEach((editor) => {
            const field =
                (editor.dataset && editor.dataset.setting) ||
                editor.getAttribute('data-setting');
            if (field) {
                values[field] = Array.from(
                    editor.querySelectorAll('.settings-token > span'),
                )
                    .map((element) => String(element.textContent || '').trim())
                    .filter(Boolean);
            }
        });
        panel.querySelectorAll('[data-rows-editor]').forEach((editor) => {
            const field =
                (editor.dataset && editor.dataset.setting) ||
                editor.getAttribute('data-setting');
            if (!field) return;
            const columns = String(
                (editor.dataset && editor.dataset.rowColumns) ||
                    editor.getAttribute('data-row-columns') ||
                    'from,to',
            )
                .split(',')
                .map((column) => column.trim())
                .filter(Boolean);
            const rows = Array.from(editor.querySelectorAll('.settings-row'))
                .map((row) => {
                    const item = {};
                    let hasValue = false;
                    columns.forEach((column) => {
                        const input = row.querySelector(`[data-row-field="${column}"]`);
                        const value = input ? String(input.value || '').trim() : '';
                        item[column] = value;
                        if (value) hasValue = true;
                    });
                    return hasValue ? item : null;
                })
                .filter(Boolean);
            values[field] = rows;
        });
        return { section, values, clear_secrets: clearSecrets };
    }

    function createSettingsPage(root) {
        const initialSection = normalizeSection(
            (root.dataset && root.dataset.currentSection) ||
                new URL(window.location.href).searchParams.get('section'),
        );
        const loadingElement = root.querySelector('[data-settings-loading]');
        const loadErrorElement = root.querySelector('[data-settings-load-error]');
        const loadErrorText = root.querySelector('[data-settings-load-error-text]');
        const scrollElement = root.querySelector('[data-settings-scroll]');
        const form = root.querySelector('[data-settings-form]');
        const formError = root.querySelector('[data-settings-form-error]');
        const footer = root.querySelector('[data-settings-footer]');
        const dirtyLabel = root.querySelector('[data-dirty-label]');
        const saveResult = root.querySelector('[data-settings-save-result]');
        const pendingBanner = root.querySelector('[data-pending-banner]');
        const pendingCount = root.querySelector('[data-pending-count]');
        const effectBadge = root.querySelector('[data-settings-effect-badge]');
        const passwordDialog = root.querySelector('#settings-password-dialog');
        const passwordForm = root.querySelector('#settings-password-form');
        const passwordInput = root.querySelector('[data-export-password]');
        const passwordError = root.querySelector('[data-export-password-error]');
        const passwordSubmit = root.querySelector('[data-export-password-submit]');
        const resetDialog = root.querySelector('#settings-reset-dialog');
        const resetSummary = root.querySelector('[data-reset-summary]');
        const resetChanges = root.querySelector('[data-reset-changes]');
        const resetError = root.querySelector('[data-reset-error]');
        const resetConfirm = root.querySelector('[data-reset-confirm]');
        const restartButton = root.querySelector('[data-restart-button]');
        const restartStatus = root.querySelector('[data-restart-status]');
        const restartLabel = root.querySelector('[data-restart-label]');

        const controller = new AbortController();
        const cleanups = [];
        const tokenValues = new Map();
        const rowValues = new Map();
        const secretOverrides = new Map();
        const objectUrls = new Set();
        const revokeTimers = new Set();
        let disposed = false;
        let hydrating = false;
        let dirty = false;
        let saving = false;
        let configData = null;
        let backups = [];
        let backupMeta = null;
        let loadSequence = 0;
        let resetSequence = 0;
        let resetState = null;
        let focusTimer = null;
        let restarting = false;
        let restartPollController = null;
        let restartPollTimer = null;
        let restartTimeoutTimer = null;
        const connectionControllers = new Map();
        const connectionSequences = new Map();

        const listen = (target, type, handler, options) => {
            if (!target || typeof target.addEventListener !== 'function') return;
            target.addEventListener(type, handler, options);
            cleanups.push(() => target.removeEventListener(type, handler, options));
        };

        function updateSidebarServiceStatus(data = configData) {
            const element =
                document.getElementById('sidebar-service-status') ||
                document.querySelector('[data-service-status]');
            if (!element) return;
            const text =
                serviceStatusFromData(data) ||
                serviceStatusFromData(configData);
            if (!text) return;
            element.textContent = text;
            element.setAttribute('title', text);
            if (element.dataset) element.dataset.serviceStatus = text;
        }

        const querySettingControls = (scope = root) =>
            Array.from(scope.querySelectorAll('input[data-setting], select[data-setting], textarea[data-setting]'));

        const queryTokenEditors = (scope = root) =>
            Array.from(scope.querySelectorAll('[data-token-editor]'));

        const queryRowsEditors = (scope = root) =>
            Array.from(scope.querySelectorAll('[data-rows-editor]'));

        function connectionScopeFor(target, button = null) {
            if (button && typeof button.closest === 'function') {
                const scoped = button.closest('[data-connection-scope]');
                if (scoped) return scoped;
            }
            return root.querySelector(`[data-connection-scope="${target}"]`);
        }

        function connectionResultFor(target, scope = null) {
            const container = scope || connectionScopeFor(target);
            return container
                ? container.querySelector(
                      `[data-connection-result="${target}"]`,
                  )
                : null;
        }

        function renderConnectionResult(target, state, main, detail = '') {
            const badge = connectionResultFor(target);
            if (!badge) return;
            badge.classList.remove('is-loading', 'is-error', 'is-success');
            if (state) badge.classList.add(`is-${state}`);
            const text = [main, detail]
                .map((part) => String(part || '').trim())
                .filter(Boolean)
                .join(' · ');
            badge.textContent = text;
            badge.title = text;
            badge.hidden = false;
        }

        function clearConnectionResult(target, scope = null) {
            const badge = connectionResultFor(target, scope);
            if (!badge) return;
            badge.classList.remove('is-loading', 'is-error', 'is-success');
            badge.textContent = '';
            badge.removeAttribute('title');
            badge.hidden = true;
        }

        function releaseConnectionButton(target, scope = null) {
            const container = scope || connectionScopeFor(target);
            const button = container
                ? container.querySelector(
                      `[data-connection-test="${target}"]`,
                  )
                : null;
            if (!button) return;
            App.setButtonBusy(button, false);
            button.setAttribute('aria-busy', 'false');
        }

        function cancelConnectionTest(target, options = {}) {
            const scope = options.scope || connectionScopeFor(target);
            const active = connectionControllers.get(target);
            if (active) {
                active.abort();
                connectionControllers.delete(target);
            }
            connectionSequences.set(
                target,
                (connectionSequences.get(target) || 0) + 1,
            );
            releaseConnectionButton(target, scope);
            if (options.clearResult !== false) {
                clearConnectionResult(target, scope);
            }
        }

        function collectConnectionPayload(scope, target) {
            const allowed = new Set(CONNECTION_TARGET_FIELDS[target] || []);
            const values = {};
            const clearSecrets = [];
            const cleared = new Set();
            scope.querySelectorAll('[data-clear-secret]').forEach((checkbox) => {
                const field =
                    (checkbox.dataset && checkbox.dataset.clearSecret) ||
                    checkbox.getAttribute('data-clear-secret');
                if (
                    checkbox.checked &&
                    field &&
                    allowed.has(field) &&
                    !checkbox.closest('[hidden]')
                ) {
                    cleared.add(field);
                    clearSecrets.push(field);
                }
            });
            querySettingControls(scope).forEach((control) => {
                const field =
                    (control.dataset && control.dataset.setting) ||
                    control.getAttribute('data-setting');
                if (
                    !field ||
                    !allowed.has(field) ||
                    control.disabled ||
                    cleared.has(field) ||
                    control.closest('[hidden]')
                ) {
                    return;
                }
                if (control.hasAttribute('data-secret')) {
                    const value = String(control.value || '');
                    if (value !== '') values[field] = value;
                    return;
                }
                if (control.type === 'checkbox') {
                    values[field] = Boolean(control.checked);
                } else if (control.type === 'number') {
                    const raw = String(control.value ?? '').trim();
                    values[field] = raw === '' ? '' : Number(raw);
                } else {
                    values[field] = String(control.value ?? '').trim();
                }
            });
            return {
                target,
                values,
                clear_secrets: clearSecrets,
            };
        }

        function connectionLatency(data) {
            const value = Number(data && data.latency_ms);
            return Number.isFinite(value) && value >= 0
                ? Math.round(value)
                : null;
        }

        function connectionFailureReason(error) {
            const errors =
                error &&
                error.payload &&
                error.payload.data &&
                error.payload.data.errors;
            if (errors && typeof errors === 'object') {
                const detail = Object.values(errors).find(
                    (value) =>
                        typeof value === 'string' && value.trim() !== '',
                );
                if (detail) return detail.trim();
            }
            return String(
                (error && error.message) ||
                    '连接测试失败，请稍后重试',
            );
        }

        async function testConnection(button) {
            const target =
                (button.dataset && button.dataset.connectionTest) ||
                button.getAttribute('data-connection-test');
            if (
                disposed ||
                !target ||
                connectionControllers.has(target)
            ) {
                return;
            }
            const scope = connectionScopeFor(target, button);
            if (!scope) return;

            const payload = collectConnectionPayload(scope, target);
            cancelConnectionTest(target, { scope });
            const sequence = (connectionSequences.get(target) || 0) + 1;
            connectionSequences.set(target, sequence);
            const requestController = new AbortController();
            connectionControllers.set(target, requestController);
            App.setButtonBusy(button, true, '测试中…');
            button.setAttribute('aria-busy', 'true');
            renderConnectionResult(
                target,
                'loading',
                '正在测试连通性…',
            );

            try {
                const result = await App.api(
                    '/settings/test-connection/',
                    {
                        method: 'POST',
                        body: payload,
                        signal: requestController.signal,
                    },
                );
                if (
                    disposed ||
                    connectionSequences.get(target) !== sequence
                ) {
                    return;
                }
                const data = result && result.data;
                const latency = connectionLatency(data);
                if (
                    !result ||
                    result.status !== 'success' ||
                    !data ||
                    !data.ok
                ) {
                    const reason = String(
                        (data && data.detail) ||
                            (result && result.message) ||
                            '连接测试失败',
                    );
                    renderConnectionResult(
                        target,
                        'error',
                        latency === null
                            ? '连接失败'
                            : `连接失败 · ${latency} ms`,
                        reason,
                    );
                    App.toast(reason, 'error');
                    return;
                }
                const main =
                    latency === null
                        ? '连接正常'
                        : `连接正常 · ${latency} ms`;
                renderConnectionResult(
                    target,
                    'success',
                    main,
                    String(data.detail || ''),
                );
                App.toast(
                    result.message ||
                        (latency === null
                            ? '连接成功'
                            : `连接成功（${latency} ms）`),
                );
            } catch (error) {
                if (
                    disposed ||
                    isAbortError(error) ||
                    connectionSequences.get(target) !== sequence
                ) {
                    return;
                }
                const reason = connectionFailureReason(error);
                renderConnectionResult(
                    target,
                    'error',
                    '连接测试失败',
                    reason,
                );
                App.toast(reason, 'error');
            } finally {
                if (
                    !disposed &&
                    connectionSequences.get(target) === sequence
                ) {
                    connectionControllers.delete(target);
                    releaseConnectionButton(target, scope);
                }
            }
        }

        function currentPanel() {
            return root.querySelector(`[data-settings-panel="${initialSection}"]`);
        }

        function findFieldWrappers(field) {
            const direct = Array.from(root.querySelectorAll('[data-field]')).filter(
                (element) =>
                    (element.dataset && element.dataset.field) === field ||
                    element.getAttribute('data-field') === field,
            );
            if (direct.length) return direct;
            const settings = Array.from(root.querySelectorAll('[data-setting]'));
            const exact = settings.filter(
                (element) =>
                    (element.dataset && element.dataset.setting) === field ||
                    element.getAttribute('data-setting') === field,
            );
            if (exact.length) return exact;
            return settings.filter((element) => {
                const path =
                    (element.dataset && element.dataset.setting) ||
                    element.getAttribute('data-setting') ||
                    '';
                return path.endsWith(`.${field}`) || path.split('.').pop() === field;
            });
        }

        function clearFieldError(wrapper) {
            if (!wrapper) return;
            wrapper.classList.remove('is-invalid');
            wrapper.querySelectorAll('[data-field-error]').forEach((element) => {
                element.hidden = true;
                element.textContent = '';
            });
        }

        function clearErrors() {
            root.querySelectorAll('.is-invalid').forEach((element) => {
                element.classList.remove('is-invalid');
            });
            root.querySelectorAll('[data-field-error]').forEach((element) => {
                element.hidden = true;
                element.textContent = '';
            });
            if (formError) {
                formError.hidden = true;
                formError.textContent = '';
            }
        }

        function setDirty(nextDirty) {
            dirty = Boolean(nextDirty);
            if (footer) footer.classList.toggle('is-dirty', dirty);
            if (dirtyLabel) {
                dirtyLabel.textContent = dirty ? '有未保存的更改' : '当前配置已同步';
            }
            root.querySelectorAll('[data-settings-action="discard"]').forEach((button) => {
                button.disabled = !dirty || saving;
            });
        }

        function setSaving(nextSaving) {
            saving = Boolean(nextSaving);
            root.querySelectorAll('[data-settings-action="save"]').forEach((button) => {
                App.setButtonBusy(button, saving, '保存中…');
                if (!saving) button.disabled = false;
            });
            root.querySelectorAll('[data-settings-action="discard"]').forEach((button) => {
                button.disabled = saving || !dirty;
            });
        }

        function renderRestartState() {
            if (!restartButton) return;
            const pending = Boolean(configData && configData.pending_restart);
            restartButton.classList.toggle(
                'is-restart-pending',
                pending && !restarting,
            );
            restartButton.classList.toggle('is-restarting', restarting);
            restartButton.disabled = restarting;
            restartButton.setAttribute('aria-busy', restarting ? 'true' : 'false');
            if (restartLabel) {
                restartLabel.textContent = restarting ? '等待重连…' : '重启服务';
            }
            restartButton.setAttribute(
                'aria-label',
                restarting
                    ? '服务正在重启，等待重新连接'
                    : pending
                      ? '重启服务（有待重启配置）'
                      : '重启服务',
            );
            restartButton.setAttribute(
                'title',
                restarting
                    ? '服务正在重启，等待重新连接…'
                    : pending
                      ? '有配置待重启，点击重启服务使其生效'
                      : '重启服务',
            );
            if (restartStatus) restartStatus.hidden = !restarting;
        }

        function hideSaveResult() {
            if (!saveResult) return;
            saveResult.hidden = true;
            saveResult.textContent = '';
            saveResult.className = 'settings-save-result';
        }

        function renderSecretStatus() {
            root.querySelectorAll('[data-secret-status]').forEach((badge) => {
                const path =
                    (badge.dataset && badge.dataset.secretStatus) ||
                    badge.getAttribute('data-secret-status');
                let configured = secretOverrides.has(path)
                    ? secretOverrides.get(path)
                    : secretIsConfigured(configData && configData.secrets_status, path);
                badge.textContent = configured ? '已配置，留空保持不变' : '尚未配置，请输入';
                badge.classList.toggle('badge--muted', configured);
                badge.classList.toggle('badge--warning', !configured);
                const field = findFieldWrappers(path)[0];
                const input = field
                    ? field.querySelector(`[data-setting="${path}"]`)
                    : null;
                if (input) {
                    input.placeholder = configured ? '留空保持不变' : '请输入新凭据';
                }
            });
        }

        function environmentMatch(field) {
            const knownNames = ENV_NAMES_BY_FIELD[field] || [];
            const candidates = [field, ...knownNames];
            const readonlyEntries = normalizeEnvironmentEntries(
                configData && configData.env_readonly,
            );
            const overrideEntries = normalizeEnvironmentEntries(
                configData && configData.env_overrides,
            );
            const findMatch = (entries) => {
                for (const entry of entries) {
                    const key = String(entry.key || '').trim();
                    const entryField = String(entry.field || '').trim();
                    if (
                        candidates.includes(key) ||
                        candidates.includes(entryField) ||
                        (entryField && entryField === field)
                    ) {
                        return {
                            entry,
                            value: entry.value,
                        };
                    }
                }
                return null;
            };
            const override = findMatch(overrideEntries);
            if (override) return override;
            return findMatch(readonlyEntries);
        }

        function renderEnvironmentLocks() {
            querySettingControls().forEach((control) => {
                const field =
                    (control.dataset && control.dataset.setting) ||
                    control.getAttribute('data-setting');
                if (!field || control.hasAttribute('data-secret')) return;
                const wrapper = control.closest('.form-field');
                if (!wrapper) return;
                const badge = wrapper.querySelector('[data-env-lock]');
                const match = environmentMatch(field);
                wrapper.classList.toggle('is-env-locked', Boolean(match));
                if (badge) badge.hidden = !match;
                control.disabled = Boolean(match);
                if (match && match.value !== undefined && match.value !== null) {
                    if (control.type === 'checkbox') {
                        control.checked = toBoolean(match.value);
                    } else {
                        control.value = String(match.value);
                    }
                }
            });
        }

        function renderControlValues() {
            const config = configData && configData.config;
            hydrating = true;
            root.querySelectorAll('[data-clear-secret]').forEach((checkbox) => {
                checkbox.checked = false;
            });
            root.querySelectorAll('[data-secret]').forEach((control) => {
                control.disabled = false;
            });
            querySettingControls().forEach((control) => {
                const field =
                    (control.dataset && control.dataset.setting) ||
                    control.getAttribute('data-setting');
                if (!field) return;
                if (control.hasAttribute('data-secret')) {
                    control.value = '';
                    return;
                }
                const value = getPath(config, field);
                if (control.type === 'checkbox') {
                    control.checked = toBoolean(value);
                } else {
                    control.value = value === undefined || value === null ? '' : String(value);
                }
            });

            queryTokenEditors().forEach((editor) => {
                const field =
                    (editor.dataset && editor.dataset.setting) ||
                    editor.getAttribute('data-setting');
                const mode =
                    (editor.dataset && editor.dataset.tokenMode) ||
                    editor.getAttribute('data-token-mode') ||
                    'text';
                tokenValues.set(
                    editor,
                    deduplicateTokens(normalizeStringList(getPath(config, field)), mode),
                );
                renderTokenEditor(editor);
            });

            queryRowsEditors().forEach((editor) => {
                const field =
                    (editor.dataset && editor.dataset.setting) ||
                    editor.getAttribute('data-setting');
                const value = getPath(config, field);
                const rows = Array.isArray(value)
                    ? value.filter((row) => row && typeof row === 'object')
                    : [];
                rowValues.set(editor, rows.map((row) => ({ ...row })));
                renderRowsEditor(editor);
            });

            hydrating = false;
            renderEnvironmentLocks();
            renderProviderPanels();
            renderSecretStatus();
            renderEmbyConflict();
        }

        function renderProviderPanels() {
            const select = root.querySelector('[data-provider-select]');
            if (!select) return;
            const selected = String(select.value || 'clouddrive2');
            root.querySelectorAll('[data-provider-panel]').forEach((panel) => {
                const provider =
                    (panel.dataset && panel.dataset.providerPanel) ||
                    panel.getAttribute('data-provider-panel');
                panel.hidden = provider !== selected;
            });
        }

        function renderEmbyConflict() {
            const alert = root.querySelector('[data-emby-conflict]');
            if (!alert) return;
            const enabledSelector = (name) =>
                root.querySelector(`[data-setting="media_servers.${name}.enabled"]`);
            const hostSelector = (name) =>
                root.querySelector(`[data-setting="media_servers.${name}.host"]`);
            const embyEnabled = Boolean(enabledSelector('emby') && enabledSelector('emby').checked);
            const strmEnabled = Boolean(
                enabledSelector('embystrm') && enabledSelector('embystrm').checked,
            );
            const embyHost = String(hostSelector('emby')?.value || '')
                .trim()
                .replace(/\/+$/, '')
                .toLowerCase();
            const strmHost = String(hostSelector('embystrm')?.value || '')
                .trim()
                .replace(/\/+$/, '')
                .toLowerCase();
            alert.hidden = !(embyEnabled && strmEnabled && embyHost && embyHost === strmHost);
        }

        function renderTokenEditor(editor) {
            const list = editor.querySelector('[data-token-list]');
            if (!list) return;
            const values = tokenValues.get(editor) || [];
            list.innerHTML = values
                .map((token, index) => {
                    const safe = App.escapeHtml(token);
                    return (
                        '<span class="settings-token">' +
                        `<span title="${safe}">${safe}</span>` +
                        `<button type="button" data-token-remove="${index}" ` +
                        `aria-label="移除 ${safe}" title="移除 ${safe}">` +
                        '<svg class="icon"><use href="#icon-x"></use></svg>' +
                        '</button>' +
                        '</span>'
                    );
                })
                .join('');
        }

        function rowColumns(editor) {
            return String(
                (editor.dataset && editor.dataset.rowColumns) ||
                    editor.getAttribute('data-row-columns') ||
                    'from,to',
            )
                .split(',')
                .map((column) => column.trim())
                .filter(Boolean);
        }

        function renderRowsEditor(editor) {
            const container = editor.querySelector('[data-rows]');
            if (!container) return;
            const rows = rowValues.get(editor) || [];
            const columns = rowColumns(editor);
            const threeColumn = columns.length === 3;
            container.innerHTML = rows
                .map((row, index) => {
                    const fields = columns
                        .map((column) => {
                            const value = App.escapeHtml(row[column] ?? '');
                            const label = ROW_COLUMN_LABELS[column] || column;
                            return (
                                '<span class="input-shell">' +
                                `<input type="text" data-row-field="${App.escapeHtml(column)}" ` +
                                `value="${value}" aria-label="${App.escapeHtml(label)}" ` +
                                `placeholder="${App.escapeHtml(label)}">` +
                                '</span>'
                            );
                        })
                        .join('');
                    return (
                        `<div class="${threeColumn ? 'settings-row settings-row--three' : 'settings-row'}" ` +
                        `data-row-index="${index}">` +
                        fields +
                        '<button type="button" class="icon-button icon-button--danger settings-row__remove" ' +
                        'data-row-remove aria-label="删除此映射行" title="删除此映射行">' +
                        '<svg class="icon"><use href="#icon-trash"></use></svg>' +
                        '</button>' +
                        '</div>'
                    );
                })
                .join('');
        }

        function readRowsEditor(editor, includeEmpty = false) {
            const columns = rowColumns(editor);
            return Array.from(editor.querySelectorAll('.settings-row'))
                .map((row) => {
                    const item = {};
                    let hasValue = false;
                    columns.forEach((column) => {
                        const input = row.querySelector(`[data-row-field="${column}"]`);
                        const value = input ? String(input.value || '').trim() : '';
                        item[column] = value;
                        if (value) hasValue = true;
                    });
                    return includeEmpty || hasValue ? item : null;
                })
                .filter(Boolean);
        }

        function readTokenEditor(editor) {
            return (tokenValues.get(editor) || []).slice();
        }

        function collectSectionPayload(section) {
            const panel = root.querySelector(`[data-settings-panel="${section}"]`);
            const values = {};
            const clearSecrets = [];
            if (!panel) return { section, values, clear_secrets: clearSecrets };
            const cleared = new Set();
            panel.querySelectorAll('[data-clear-secret]').forEach((checkbox) => {
                const field =
                    (checkbox.dataset && checkbox.dataset.clearSecret) ||
                    checkbox.getAttribute('data-clear-secret');
                if (checkbox.checked && field && !checkbox.closest('[hidden]')) {
                    cleared.add(field);
                    clearSecrets.push(field);
                }
            });

            querySettingControls(panel).forEach((control) => {
                const field =
                    (control.dataset && control.dataset.setting) ||
                    control.getAttribute('data-setting');
                if (
                    !field ||
                    control.disabled ||
                    cleared.has(field) ||
                    control.closest('[hidden]')
                ) {
                    return;
                }
                if (control.hasAttribute('data-secret')) {
                    const value = String(control.value || '');
                    if (value !== '') values[field] = value;
                    return;
                }
                if (control.type === 'checkbox') {
                    values[field] = Boolean(control.checked);
                } else if (control.type === 'number') {
                    const raw = String(control.value ?? '').trim();
                    values[field] = raw === '' ? '' : Number(raw);
                } else {
                    values[field] = String(control.value ?? '').trim();
                }
            });

            queryTokenEditors(panel).forEach((editor) => {
                const field =
                    (editor.dataset && editor.dataset.setting) ||
                    editor.getAttribute('data-setting');
                if (field) values[field] = readTokenEditor(editor);
            });

            queryRowsEditors(panel).forEach((editor) => {
                const field =
                    (editor.dataset && editor.dataset.setting) ||
                    editor.getAttribute('data-setting');
                if (field) values[field] = readRowsEditor(editor);
            });

            return { section, values, clear_secrets: clearSecrets };
        }

        function applyFieldErrors(errors) {
            let count = 0;
            const entries = [];
            const collectObject = (value, prefix = '') => {
                if (!value || typeof value !== 'object' || Array.isArray(value)) return;
                Object.entries(value).forEach(([key, message]) => {
                    const field = prefix ? `${prefix}.${key}` : key;
                    if (
                        message &&
                        typeof message === 'object' &&
                        !Array.isArray(message) &&
                        !hasOwn(message, 'message') &&
                        !hasOwn(message, 'msg')
                    ) {
                        collectObject(message, field);
                        return;
                    }
                    entries.push([
                        field,
                        Array.isArray(message)
                            ? message.join('；')
                            : String(message ?? ''),
                    ]);
                });
            };
            if (Array.isArray(errors)) {
                errors.forEach((error) => {
                    if (typeof error === 'string') {
                        entries.push(['', error]);
                    } else if (error && typeof error === 'object') {
                        entries.push([
                            String(error.field || error.name || '').trim(),
                            String(error.message || error.msg || error.error || '').trim(),
                        ]);
                    }
                });
            } else if (errors && typeof errors === 'object') {
                collectObject(errors);
            }

            entries.forEach(([field, message]) => {
                const wrappers = field ? findFieldWrappers(field) : [];
                if (!wrappers.length) return;
                wrappers.forEach((wrapper) => {
                    const container = wrapper.closest('.form-field') || wrapper;
                    container.classList.add('is-invalid');
                    let slot = container.querySelector('[data-field-error]');
                    if (!slot) {
                        slot = document.createElement('span');
                        slot.className = 'field-error';
                        slot.setAttribute('data-field-error', '');
                        container.appendChild(slot);
                    }
                    slot.textContent = message || '该字段校验失败';
                    slot.hidden = false;
                    count += 1;
                });
            });
            return count;
        }

        function showSaveFailure(error) {
            if (disposed || isAbortError(error)) return;
            const data = error && error.payload && error.payload.data;
            const errors = data && data.errors;
            const count = applyFieldErrors(errors);
            const message =
                (error && error.message) ||
                '配置保存失败，请检查标记的字段后重试。';
            if (formError) {
                formError.textContent = count
                    ? `${message}（${count} 个字段需要修正）`
                    : message;
                formError.hidden = false;
            }
            App.toast(message, 'error');
        }

        function updateRuntimeViews() {
            const pendingFields = normalizeFieldNames(
                configData && configData.pending_restart_fields,
            );
            const envEntries = normalizeEnvironmentEntries(
                configData && configData.env_readonly,
            );
            const envOverrides = normalizeEnvironmentEntries(
                configData && configData.env_overrides,
            );
            const pending = Boolean(configData && configData.pending_restart);
            const pendingCountValue = pendingFields.length || (pending ? 1 : 0);

            if (pendingBanner) pendingBanner.hidden = pendingCountValue <= 0;
            if (pendingCount) pendingCount.textContent = String(pendingCountValue);

            const pendingList = root.querySelector('[data-pending-fields]');
            if (pendingList) {
                pendingList.innerHTML = pendingFields.length
                    ? pendingFields.map((field) => `<li>${App.escapeHtml(field)}</li>`).join('')
                    : '<li class="muted">当前没有待重启变更</li>';
            }

            const envList = root.querySelector('[data-env-readonly]');
            if (envList) {
                const mergedEnvEntries = envEntries.map((entry) => {
                    if (entry.value !== undefined && entry.value !== null) return entry;
                    const override = envOverrides.find(
                        (candidate) =>
                            candidate.key === entry.key ||
                            (entry.field && candidate.field === entry.field),
                    );
                    return override
                        ? { ...entry, value: override.value }
                        : entry;
                });
                const displayEntries = mergedEnvEntries.length
                    ? mergedEnvEntries
                    : envOverrides;
                envList.innerHTML = displayEntries.length
                    ? displayEntries
                          .map((entry) => {
                              const suffix =
                                  entry.value === undefined || entry.value === null
                                      ? ''
                                      : ` = ${formatValueForDisplay(entry.value)}`;
                              return `<li>${App.escapeHtml(`${entry.key}${suffix}`)}</li>`;
                          })
                          .join('')
                    : '<li class="muted">当前没有环境变量覆盖</li>';
            }

            const metaValues = {
                '[data-config-path]': configData && configData.config_path,
                '[data-config-writable]': configData && configData.config_writable,
                '[data-loaded-version]': configData && configData.loaded_version,
                '[data-disk-version]': configData && configData.disk_version,
            };
            Object.entries(metaValues).forEach(([selector, value]) => {
                const element = root.querySelector(selector);
                if (!element) return;
                if (selector === '[data-config-writable]') {
                    element.textContent = value ? '可写' : '不可写';
                } else {
                    element.textContent =
                        value === undefined || value === null || value === ''
                            ? '—'
                            : String(value);
                }
            });
            updateSidebarServiceStatus(configData);
            renderRestartState();
        }

        function renderConfigData(data) {
            configData = { ...data };
            if (configData.config && typeof configData.config === 'object') {
                configData.config = { ...configData.config };
            }
            renderControlValues();
            updateRuntimeViews();
            clearErrors();
            setDirty(false);
        }

        function mergeRuntimeData(data) {
            if (!data || typeof data !== 'object') return;
            configData = configData || {};
            [
                'secrets_status',
                'env_overrides',
                'env_readonly',
                'pending_restart',
                'pending_restart_fields',
                'config_writable',
                'config_path',
                'loaded_version',
                'disk_version',
                'service_status_text',
            ].forEach((key) => {
                if (hasOwn(data, key)) configData[key] = data[key];
            });
            updateRuntimeViews();
        }

        function applySavedSnapshot(payload) {
            if (!configData) configData = {};
            if (
                payload.config_snapshot &&
                typeof payload.config_snapshot === 'object' &&
                !Array.isArray(payload.config_snapshot)
            ) {
                configData.config = { ...payload.config_snapshot };
            } else if (configData.config && typeof configData.config === 'object') {
                Object.entries(payload.values || {}).forEach(([field, value]) => {
                    setPath(
                        configData.config,
                        field,
                        isSensitiveField(field) ? '' : value,
                    );
                });
                (payload.clear_secrets || []).forEach((field) => {
                    setPath(configData.config, field, '');
                });
            }
            const cleared = new Set(payload.clear_secrets || []);
            cleared.forEach((field) => secretOverrides.set(field, false));
            Object.keys(payload.values || {}).forEach((field) => {
                if (isSensitiveField(field)) secretOverrides.set(field, true);
            });
            mergeRuntimeData(payload);
            renderControlValues();
            clearErrors();
            setDirty(false);
        }

        function showSaveResult(payload) {
            if (!saveResult || !payload) return;
            const hotCount = countItems(payload.applied_hot);
            const restartCount = countItems(payload.requires_restart);
            const pendingFields = normalizeFieldNames(payload.pending_restart_fields);
            const pendingCountValue = pendingFields.length;
            const warnings = normalizeStringList(payload.warnings);
            const parts = [];
            if (payload.restored_from) {
                parts.push(`已从 ${payload.restored_from} 回滚`);
            }
            if (hotCount) parts.push(`${hotCount} 项热生效`);
            if (restartCount || pendingCountValue) {
                parts.push(`${Math.max(restartCount, pendingCountValue)} 项需重启`);
            }
            if (payload.backup_created) {
                const backupName =
                    typeof payload.backup_created === 'string'
                        ? payload.backup_created
                        : String(payload.backup_created.name || '');
                parts.push(backupName ? `已创建备份 ${backupName}` : '已创建版本备份');
            }
            if (!parts.length) parts.push('配置已更新');

            const chunks = [
                `<strong>${App.escapeHtml(parts.join(' · '))}</strong>`,
            ];
            if (warnings.length) {
                chunks.push(`<span>${App.escapeHtml(warnings.join('；'))}</span>`);
            }
            saveResult.innerHTML = chunks.join(' ');
            saveResult.className = 'settings-save-result';
            if (warnings.length) saveResult.classList.add('is-warning');
            saveResult.hidden = false;

            if (effectBadge) {
                if (restartCount || pendingCountValue || payload.pending_restart) {
                    effectBadge.className = 'badge badge--warning';
                    effectBadge.textContent = `有 ${Math.max(
                        restartCount,
                        pendingCountValue,
                        1,
                    )} 项待重启`;
                } else if (hotCount) {
                    effectBadge.className = 'badge badge--success';
                    effectBadge.textContent = `${hotCount} 项已热生效`;
                }
            }
        }

        function renderBackups(payload) {
            backupMeta = payload || {};
            backups = Array.isArray(payload && payload.backups) ? payload.backups : [];
            const tbody = root.querySelector('[data-backup-list]');
            const dir = root.querySelector('[data-backup-dir]');
            const meta = root.querySelector('[data-backup-meta]');
            if (dir) dir.textContent = payload?.backup_dir || '—';
            if (meta) {
                const limit = payload?.max_auto_backups;
                meta.textContent =
                    limit === undefined || limit === null
                        ? '自动备份上限 —'
                        : `自动备份上限 ${limit}`;
            }
            if (!tbody) return;
            if (!backups.length) {
                tbody.innerHTML =
                    '<tr><td colspan="6"><div class="settings-reset-empty">还没有可用备份，点击上方按钮创建第一份手动备份。</div></td></tr>';
                return;
            }
            tbody.innerHTML = backups
                .map((backup) => {
                    const name = String(backup.name || '');
                    const safeName = App.escapeHtml(name);
                    const kindRaw = String(backup.kind || '').toLowerCase();
                    const manual = kindRaw === 'manual' || kindRaw === '手动';
                    const automatic = kindRaw === 'auto' || kindRaw === '自动';
                    const kindLabel = manual ? '手动' : automatic ? '自动' : '其他';
                    const kindClass = manual
                        ? 'badge--info'
                        : automatic
                          ? 'badge--muted'
                          : 'badge--warning';
                    return (
                        `<tr data-backup-name="${safeName}">` +
                        `<td><span class="settings-backup-name">${safeName}</span></td>` +
                        `<td><span class="badge ${kindClass}">${kindLabel}</span></td>` +
                        `<td class="mono-cell">${App.escapeHtml(backup.created_at || '—')}</td>` +
                        `<td class="mono-cell">${App.escapeHtml(backup.size_display || '—')}</td>` +
                        `<td>${App.escapeHtml(backup.note || '—')}</td>` +
                        '<td class="cell-actions"><div class="settings-backup-actions">' +
                        `<button type="button" class="btn btn-secondary btn--sm" data-backup-action="restore" ` +
                        `data-backup="${safeName}">回滚恢复</button>` +
                        `<button type="button" class="btn btn-ghost btn--sm" data-backup-action="delete" ` +
                        `data-backup="${safeName}">删除</button>` +
                        '</div></td>' +
                        '</tr>'
                    );
                })
                .join('');
        }

        function showLoadingState() {
            if (loadingElement) loadingElement.hidden = false;
            if (loadErrorElement) loadErrorElement.hidden = true;
            if (scrollElement) scrollElement.hidden = true;
            if (footer) footer.hidden = true;
        }

        function showLoadError(error) {
            if (loadingElement) loadingElement.hidden = true;
            if (scrollElement) scrollElement.hidden = true;
            if (loadErrorElement) loadErrorElement.hidden = false;
            if (footer) footer.hidden = true;
            if (loadErrorText) {
                loadErrorText.textContent =
                    (error && error.message) || '请检查服务状态后重试。';
            }
        }

        function showLoadedState() {
            if (loadingElement) loadingElement.hidden = true;
            if (loadErrorElement) loadErrorElement.hidden = true;
            if (scrollElement) scrollElement.hidden = false;
            if (footer) footer.hidden = initialSection === 'backup';
        }

        async function loadPageData(showLoading = true) {
            const sequence = ++loadSequence;
            if (showLoading) showLoadingState();
            try {
                const configPromise = App.api('/settings/config/', {
                    signal: controller.signal,
                    cache: 'no-store',
                });
                const backupPromise =
                    initialSection === 'backup'
                        ? App.api('/settings/backups/', {
                              signal: controller.signal,
                              cache: 'no-store',
                          })
                        : Promise.resolve(null);
                const [configResult, backupResult] = await Promise.all([
                    configPromise,
                    backupPromise,
                ]);
                if (disposed || sequence !== loadSequence) return;
                if (!configResult || configResult.status !== 'success' || !configResult.data) {
                    throw new Error('配置数据格式无效');
                }
                renderConfigData(configResult.data);
                if (backupResult) {
                    if (backupResult.status !== 'success' || !backupResult.data) {
                        throw new Error('备份数据格式无效');
                    }
                    renderBackups(backupResult.data);
                }
                showLoadedState();
            } catch (error) {
                if (disposed || isAbortError(error) || sequence !== loadSequence) return;
                showLoadError(error);
            }
        }

        async function refreshAfterMutation() {
            try {
                const configResult = await App.api('/settings/config/', {
                    signal: controller.signal,
                    cache: 'no-store',
                });
                if (disposed) return;
                if (!configResult || configResult.status !== 'success' || !configResult.data) {
                    throw new Error('刷新配置失败');
                }
                secretOverrides.clear();
                renderConfigData(configResult.data);
                if (initialSection === 'backup') {
                    const backupResult = await App.api('/settings/backups/', {
                        signal: controller.signal,
                        cache: 'no-store',
                    });
                    if (disposed) return;
                    if (!backupResult || backupResult.status !== 'success' || !backupResult.data) {
                        throw new Error('刷新备份列表失败');
                    }
                    renderBackups(backupResult.data);
                }
            } catch (error) {
                if (disposed || isAbortError(error)) return;
                App.toast('操作已完成，但刷新最新状态失败，请重试', 'error');
            }
        }

        async function saveSettings() {
            if (disposed || saving || !CONFIG_SECTIONS.includes(initialSection)) return;
            clearErrors();
            hideSaveResult();
            const panel = currentPanel();
            const invalidControl =
                panel &&
                Array.from(panel.querySelectorAll('input, select, textarea')).find(
                    (control) =>
                        !control.disabled &&
                        !control.closest('[hidden]') &&
                        typeof control.reportValidity === 'function' &&
                        !control.checkValidity(),
                );
            if (invalidControl) {
                invalidControl.reportValidity();
                return;
            }
            const payload = collectSectionPayload(initialSection);
            if (!Object.keys(payload.values).length && !payload.clear_secrets.length) {
                App.toast('当前没有可保存的配置更改');
                return;
            }
            setSaving(true);
            try {
                const result = await App.api('/settings/config/', {
                    method: 'PUT',
                    body: payload,
                    signal: controller.signal,
                });
                if (!result || result.status !== 'success') {
                    const error = new Error(
                        (result && result.message) || '配置保存失败，请检查字段后重试。',
                    );
                    error.payload = result;
                    throw error;
                }
                if (disposed) return;
                applySavedSnapshot({ ...(result.data || {}), ...payload });
                showSaveResult(result.data || {});
                App.toast(result.message || '配置已保存');
            } catch (error) {
                showSaveFailure(error);
            } finally {
                if (!disposed) setSaving(false);
            }
        }

        function discardChanges() {
            if (disposed || saving) return;
            renderControlValues();
            clearErrors();
            hideSaveResult();
            setDirty(false);
            App.toast('已放弃未保存的更改');
        }

        function addTokenFromInput(editor, input) {
            if (!editor || !input) return false;
            const mode =
                (editor.dataset && editor.dataset.tokenMode) ||
                editor.getAttribute('data-token-mode') ||
                'text';
            const incoming = deduplicateTokens(splitTokenInput(input.value), mode);
            if (!incoming.length) return false;
            const next = deduplicateTokens(
                [...(tokenValues.get(editor) || []), ...incoming],
                mode,
            );
            tokenValues.set(editor, next);
            input.value = '';
            renderTokenEditor(editor);
            clearFieldError(editor);
            setDirty(true);
            return true;
        }

        function addRow(editor) {
            if (!editor) return;
            const rows = readRowsEditor(editor, true);
            rows.push({});
            rowValues.set(editor, rows);
            renderRowsEditor(editor);
            const inputs = editor.querySelectorAll('[data-row-field]');
            if (inputs.length) inputs[inputs.length - rowColumns(editor).length]?.focus();
            clearFieldError(editor);
            setDirty(true);
        }

        function removeRow(button) {
            const row = button && button.closest('.settings-row');
            const editor = button && button.closest('[data-rows-editor]');
            if (!row || !editor) return;
            const rows = readRowsEditor(editor, true);
            const rowIndex = Number(row.dataset && row.dataset.rowIndex);
            if (Number.isInteger(rowIndex) && rowIndex >= 0) {
                rows.splice(rowIndex, 1);
            }
            rowValues.set(editor, rows);
            renderRowsEditor(editor);
            clearFieldError(editor);
            setDirty(true);
        }

        function closeDialog(dialog, returnValue = 'cancel') {
            if (!dialog) return;
            if (dialog.open && typeof dialog.close === 'function') {
                dialog.close(returnValue);
            }
        }

        function openPasswordDialog() {
            if (!passwordDialog || disposed) return;
            if (passwordError) {
                passwordError.hidden = true;
                passwordError.textContent = '';
            }
            if (passwordInput) passwordInput.value = '';
            if (!passwordDialog.open) {
                if (typeof passwordDialog.showModal === 'function') passwordDialog.showModal();
                else passwordDialog.setAttribute('open', '');
            }
            if (passwordInput) {
                window.clearTimeout(focusTimer);
                focusTimer = window.setTimeout(() => {
                    focusTimer = null;
                    passwordInput.focus();
                }, 0);
            }
        }

        function resetPasswordDialog() {
            window.clearTimeout(focusTimer);
            focusTimer = null;
            if (passwordInput) passwordInput.value = '';
            if (passwordError) {
                passwordError.hidden = true;
                passwordError.textContent = '';
            }
            if (passwordSubmit) App.setButtonBusy(passwordSubmit, false);
        }

        function showPasswordError(message) {
            if (!passwordError) return;
            passwordError.textContent = message;
            passwordError.hidden = false;
            if (passwordInput) {
                passwordInput.focus();
                if (typeof passwordInput.select === 'function') passwordInput.select();
            }
        }

        function triggerBlobDownload(blob, filename) {
            const UrlClass = window.URL || URL;
            if (!UrlClass || typeof UrlClass.createObjectURL !== 'function') {
                throw new Error('当前浏览器不支持创建下载文件');
            }
            const objectUrl = UrlClass.createObjectURL(blob);
            objectUrls.add(objectUrl);
            const link = document.createElement('a');
            link.href = objectUrl;
            link.download = filename;
            link.style.display = 'none';
            document.body.appendChild(link);
            link.click();
            link.remove();
            const timer = window.setTimeout(() => {
                UrlClass.revokeObjectURL(objectUrl);
                objectUrls.delete(objectUrl);
                revokeTimers.delete(timer);
            }, 1000);
            revokeTimers.add(timer);
        }

        async function readExportError(response) {
            const contentType = response.headers.get('content-type') || '';
            try {
                if (contentType.includes('application/json')) {
                    const payload = await response.json();
                    return payload && payload.message
                        ? String(payload.message)
                        : '完整配置导出失败';
                }
                const text = await response.text();
                return String(text || '').trim() || '完整配置导出失败';
            } catch (error) {
                return '完整配置导出失败';
            }
        }

        async function submitFullExport(event) {
            if (event) event.preventDefault();
            if (disposed || !passwordInput || !passwordInput.value) {
                showPasswordError('请输入当前管理员密码。');
                return;
            }
            if (passwordSubmit) App.setButtonBusy(passwordSubmit, true, '校验中…');
            if (passwordError) passwordError.hidden = true;
            try {
                const response = await fetch('/settings/export/full/', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        Accept: 'application/yaml, application/json, text/plain',
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ password: passwordInput.value }),
                    signal: controller.signal,
                });
                if (disposed) return;
                let finalUrl = null;
                try {
                    finalUrl = new URL(response.url || window.location.href);
                } catch (error) {
                    finalUrl = null;
                }
                if (
                    response.redirected &&
                    finalUrl &&
                    App.pjax &&
                    typeof App.pjax.isAuthUrl === 'function' &&
                    App.pjax.isAuthUrl(finalUrl)
                ) {
                    window.location.assign(finalUrl.href);
                    return;
                }
                if (response.status === 403) {
                    showPasswordError('管理员密码错误，请重新输入。');
                    return;
                }
                if (!responseIsOk(response)) {
                    if (response.status === 401) {
                        window.location.assign('/auth/login/');
                        return;
                    }
                    const message = await readExportError(response);
                    showPasswordError(message);
                    return;
                }
                const blob =
                    typeof response.blob === 'function'
                        ? await response.blob()
                        : new Blob([await response.text()], {
                              type: 'application/yaml;charset=utf-8',
                          });
                if (disposed) return;
                const filename =
                    filenameFromDisposition(
                        response.headers.get('content-disposition'),
                    ) || buildFallbackExportName();
                triggerBlobDownload(blob, filename);
                closeDialog(passwordDialog, 'exported');
                App.toast('完整配置已开始下载');
            } catch (error) {
                if (disposed || isAbortError(error)) return;
                showPasswordError(error.message || '完整配置导出失败，请稍后重试。');
            } finally {
                if (!disposed && passwordSubmit) {
                    App.setButtonBusy(passwordSubmit, false);
                }
            }
        }

        function resetCardHtml(text = '正在生成变更预览…', loading = true) {
            if (!resetChanges) return;
            resetChanges.innerHTML = loading
                ? '<div class="table-loading"><span class="spinner"></span>' +
                  `${App.escapeHtml(text)}</div>`
                : `<div class="settings-reset-empty">${App.escapeHtml(text)}</div>`;
        }

        function normalizeResetChanges(payload) {
            if (Array.isArray(payload && payload.changes)) return payload.changes;
            if (Array.isArray(payload)) return payload;
            return [];
        }

        function renderResetPreview(payload) {
            const changes = normalizeResetChanges(payload);
            const sectionLabel = SECTION_LABELS[resetState && resetState.section] || '当前模块';
            if (resetSummary) {
                resetSummary.textContent = changes.length
                    ? `${sectionLabel}共有 ${changes.length} 个字段将恢复默认。请核对下方差异后确认。`
                    : `${sectionLabel}没有需要恢复默认的字段。`;
            }
            if (!changes.length) {
                resetCardHtml('所有字段均已与默认值一致', false);
                if (resetConfirm) resetConfirm.disabled = true;
                return;
            }
            const rows = changes
                .map((change) => {
                    const field = String(change.field || change.name || '');
                    const protectedField =
                        isSensitiveField(field) || field === 'flask.username';
                    const current = protectedField
                        ? '••••••••'
                        : formatValueForDisplay(change.current);
                    const fallback = protectedField
                        ? '受保护，不重置'
                        : formatValueForDisplay(change.default);
                    const restart = change.requires_restart
                        ? '<span class="badge badge--warning">需重启</span>'
                        : '<span class="badge badge--success">热生效</span>';
                    return (
                        '<tr>' +
                        `<td><code>${App.escapeHtml(field || '—')}</code></td>` +
                        `<td><code>${App.escapeHtml(current)}</code></td>` +
                        `<td><code>${App.escapeHtml(fallback)}</code></td>` +
                        `<td>${restart}</td>` +
                        '</tr>'
                    );
                })
                .join('');
            if (resetChanges) {
                resetChanges.innerHTML =
                    '<table class="settings-reset-table">' +
                    '<thead><tr><th>字段</th><th>当前值</th><th>默认值</th><th>生效方式</th></tr></thead>' +
                    `<tbody>${rows}</tbody></table>`;
            }
            if (resetConfirm) resetConfirm.disabled = false;
        }

        async function openResetPreview(section) {
            if (disposed || !resetDialog) return;
            const normalized = normalizeSection(section);
            if (!CONFIG_SECTIONS.includes(normalized)) return;
            const sequence = ++resetSequence;
            resetState = { section: normalized, changes: [] };
            if (resetSummary) resetSummary.textContent = '正在检查可恢复的配置项…';
            resetCardHtml();
            if (resetError) {
                resetError.hidden = true;
                resetError.textContent = '';
            }
            if (resetConfirm) {
                App.setButtonBusy(resetConfirm, false);
                resetConfirm.disabled = true;
            }
            if (!resetDialog.open) {
                if (typeof resetDialog.showModal === 'function') resetDialog.showModal();
                else resetDialog.setAttribute('open', '');
            }
            try {
                const result = await App.api('/settings/reset-defaults/', {
                    method: 'POST',
                    body: { section: normalized, preview: true },
                    signal: controller.signal,
                });
                if (disposed || sequence !== resetSequence) return;
                if (!result || result.status !== 'success') {
                    throw new Error((result && result.message) || '恢复默认预览失败');
                }
                resetState.changes = normalizeResetChanges(result.data);
                renderResetPreview(result.data);
            } catch (error) {
                if (disposed || isAbortError(error) || sequence !== resetSequence) return;
                if (resetSummary) resetSummary.textContent = '无法生成恢复默认预览。';
                resetCardHtml((error && error.message) || '恢复默认预览失败', false);
                if (resetError) {
                    resetError.textContent = (error && error.message) || '恢复默认预览失败';
                    resetError.hidden = false;
                }
                if (resetConfirm) resetConfirm.disabled = true;
            }
        }

        async function confirmResetDefaults() {
            if (disposed || !resetState || !resetState.changes.length) return;
            const section = resetState.section;
            const sequence = resetSequence;
            if (resetError) resetError.hidden = true;
            if (resetConfirm) App.setButtonBusy(resetConfirm, true, '正在恢复…');
            try {
                const result = await App.api('/settings/reset-defaults/', {
                    method: 'POST',
                    body: { section, preview: false },
                    signal: controller.signal,
                });
                if (disposed || sequence !== resetSequence) return;
                if (!result || result.status !== 'success') {
                    throw new Error((result && result.message) || '恢复默认配置失败');
                }
                closeDialog(resetDialog, 'confirmed');
                App.toast(result.message || `${SECTION_LABELS[section]}已恢复默认配置`);
                if (result.data) showSaveResult(result.data);
                updateSidebarServiceStatus(result.data);
                await refreshAfterMutation();
            } catch (error) {
                if (disposed || isAbortError(error)) return;
                if (resetError) {
                    resetError.textContent =
                        (error && error.message) || '恢复默认配置失败，请稍后重试';
                    resetError.hidden = false;
                }
                App.toast(
                    (error && error.message) || '恢复默认配置失败，请稍后重试',
                    'error',
                );
            } finally {
                if (!disposed && resetConfirm) {
                    App.setButtonBusy(resetConfirm, false);
                    if (!resetState || !resetState.changes.length) {
                        resetConfirm.disabled = true;
                    }
                }
            }
        }

        function clearRestartTimers() {
            if (restartPollTimer !== null) {
                window.clearTimeout(restartPollTimer);
                restartPollTimer = null;
            }
            if (restartTimeoutTimer !== null) {
                window.clearTimeout(restartTimeoutTimer);
                restartTimeoutTimer = null;
            }
            if (restartPollController) {
                restartPollController.abort();
                restartPollController = null;
            }
        }

        function scheduleRestartPoll(delay) {
            if (disposed || !restarting) return;
            if (restartPollTimer !== null) {
                window.clearTimeout(restartPollTimer);
            }
            restartPollTimer = window.setTimeout(() => {
                restartPollTimer = null;
                pollRestartState();
            }, delay);
        }

        function handleRestartTimeout() {
            if (disposed) return;
            restartTimeoutTimer = null;
            clearRestartTimers();
            restarting = false;
            renderRestartState();
            App.toast(RESTART_TIMEOUT_MESSAGE, 'error');
        }

        async function pollRestartState() {
            if (disposed || !restarting || !restartPollController) return;
            try {
                const response = await fetch('/settings/config/', {
                    method: 'GET',
                    credentials: 'same-origin',
                    headers: { Accept: 'application/json' },
                    cache: 'no-store',
                    signal: restartPollController.signal,
                });
                if (disposed || !restarting) return;

                const loginTarget = restartLoginTarget(response);
                if (loginTarget) {
                    clearRestartTimers();
                    restarting = false;
                    renderRestartState();
                    App.toast('服务已重启，请重新登录');
                    if (
                        window.location &&
                        typeof window.location.assign === 'function'
                    ) {
                        window.location.assign(loginTarget.href);
                    }
                    return;
                }

                if (!response.ok) {
                    scheduleRestartPoll(RESTART_POLL_INTERVAL_MS);
                    return;
                }

                let payload = null;
                try {
                    payload = await response.json();
                } catch (error) {
                    scheduleRestartPoll(RESTART_POLL_INTERVAL_MS);
                    return;
                }
                if (disposed || !restarting) return;
                if (
                    !payload ||
                    payload.status !== 'success' ||
                    !payload.data
                ) {
                    scheduleRestartPoll(RESTART_POLL_INTERVAL_MS);
                    return;
                }

                clearRestartTimers();
                restarting = false;
                renderConfigData(payload.data);
                App.toast('服务已重启，新配置已生效');
            } catch (error) {
                if (disposed || !restarting || isAbortError(error)) return;
                scheduleRestartPoll(RESTART_POLL_INTERVAL_MS);
            }
        }

        function startRestartPolling() {
            clearRestartTimers();
            restartPollController = new AbortController();
            restartTimeoutTimer = window.setTimeout(() => {
                restartTimeoutTimer = null;
                handleRestartTimeout();
            }, RESTART_POLL_TIMEOUT_MS);
            scheduleRestartPoll(RESTART_POLL_START_DELAY_MS);
        }

        async function restartService() {
            if (disposed || restarting) return;
            const dirtyWarning = dirty
                ? '【未保存提醒】当前表单存在未保存改动，重启不会自动保存。\n\n'
                : '';
            const confirmed = await App.confirm({
                title: '重启服务',
                message: `${dirtyWarning}重启服务会短暂中断 Web 服务与正在执行的任务，确认继续吗？`,
                confirmText: '确认重启',
            });
            if (!confirmed || disposed || restarting) return;

            clearRestartTimers();
            restarting = true;
            renderRestartState();
            try {
                const response = await fetch('/settings/restart/', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { Accept: 'application/json' },
                    signal: controller.signal,
                });
                if (disposed) return;
                let payload = null;
                try {
                    payload = await response.json();
                } catch (error) {
                    payload = null;
                }
                if (
                    !responseIsOk(response) ||
                    !payload ||
                    payload.status !== 'success'
                ) {
                    throw new Error(
                        (payload && payload.message) ||
                            `重启请求失败（HTTP ${response.status}）`,
                    );
                }
                if (!restarting) return;
                startRestartPolling();
            } catch (error) {
                if (disposed || isAbortError(error)) return;
                clearRestartTimers();
                restarting = false;
                renderRestartState();
                App.toast(
                    (error && error.message) || '重启请求失败，请稍后重试',
                    'error',
                );
            }
        }

        async function createBackup(button) {
            if (disposed) return;
            const noteInput = root.querySelector('[data-backup-note]');
            const note = noteInput ? String(noteInput.value || '').trim() : '';
            if (button) App.setButtonBusy(button, true, '创建中…');
            try {
                const result = await App.api('/settings/backups/', {
                    method: 'POST',
                    body: { note },
                    signal: controller.signal,
                });
                if (disposed) return;
                if (!result || result.status !== 'success' || !result.data) {
                    throw new Error((result && result.message) || '创建备份失败');
                }
                if (Array.isArray(result.data.backups)) {
                    renderBackups({
                        ...(backupMeta || {}),
                        ...result.data,
                        backups: result.data.backups,
                    });
                }
                if (noteInput) noteInput.value = '';
                App.toast(result.message || '手动备份已创建');
            } catch (error) {
                if (disposed || isAbortError(error)) return;
                App.toast((error && error.message) || '创建备份失败', 'error');
            } finally {
                if (!disposed && button) App.setButtonBusy(button, false);
            }
        }

        async function restoreBackup(button, name) {
            if (disposed || !name) return;
            const confirmed = await App.confirm({
                title: '回滚配置',
                message: `确定从备份“${name}”回滚配置吗？当前配置会先自动保存一份新备份。`,
                confirmText: '回滚恢复',
            });
            if (!confirmed || disposed) return;
            if (button) App.setButtonBusy(button, true, '恢复中…');
            try {
                const result = await App.api(
                    `/settings/backups/${encodeURIComponent(name)}/restore/`,
                    {
                        method: 'POST',
                        body: {},
                        signal: controller.signal,
                    },
                );
                if (disposed) return;
                if (!result || result.status !== 'success') {
                    throw new Error((result && result.message) || '回滚配置失败');
                }
                App.toast(result.message || `已从 ${name} 恢复配置`);
                if (result.data) showSaveResult(result.data);
                updateSidebarServiceStatus(result.data);
                await refreshAfterMutation();
            } catch (error) {
                if (disposed || isAbortError(error)) return;
                App.toast((error && error.message) || '回滚配置失败', 'error');
            } finally {
                if (!disposed && button) App.setButtonBusy(button, false);
            }
        }

        async function deleteBackup(button, name) {
            if (disposed || !name) return;
            const confirmed = await App.confirm({
                title: '删除备份',
                message: `确定永久删除备份“${name}”吗？此操作无法撤销。`,
                confirmText: '删除备份',
            });
            if (!confirmed || disposed) return;
            if (button) App.setButtonBusy(button, true, '删除中…');
            try {
                const result = await App.api(
                    `/settings/backups/${encodeURIComponent(name)}/`,
                    {
                        method: 'DELETE',
                        signal: controller.signal,
                    },
                );
                if (disposed) return;
                if (!result || result.status !== 'success' || !result.data) {
                    throw new Error((result && result.message) || '删除备份失败');
                }
                renderBackups({
                    ...(backupMeta || {}),
                    ...result.data,
                    backups: result.data.backups || [],
                });
                App.toast(result.message || `已删除备份 ${name}`);
            } catch (error) {
                if (disposed || isAbortError(error)) return;
                App.toast((error && error.message) || '删除备份失败', 'error');
            } finally {
                if (!disposed && button) App.setButtonBusy(button, false);
            }
        }

        function handleFieldInteraction(event) {
            if (disposed || hydrating) return;
            const target = event.target;
            if (!target || typeof target.closest !== 'function') return;

            if (event.type === 'change' && target.matches('[data-clear-secret]')) {
                const field =
                    (target.dataset && target.dataset.clearSecret) ||
                    target.getAttribute('data-clear-secret');
                const secretInput = findFieldWrappers(field)
                    .map((wrapper) => wrapper.querySelector(`[data-setting="${field}"]`))
                    .find(Boolean);
                if (secretInput) {
                    if (target.checked) secretInput.value = '';
                    secretInput.disabled = Boolean(target.checked);
                }
            }

            if (event.type === 'change' && target.matches('[data-provider-select]')) {
                renderProviderPanels();
            }

            if (
                event.type === 'change' &&
                target.matches('[data-token-editor] [data-token-input]')
            ) {
                addTokenFromInput(target.closest('[data-token-editor]'), target);
            }

            const fieldWrapper = target.closest('[data-field], [data-setting]');
            if (fieldWrapper) {
                clearFieldError(
                    fieldWrapper.closest('.form-field') || fieldWrapper,
                );
            }
            const connectionScope = target.closest(
                '[data-connection-scope]',
            );
            if (connectionScope) {
                const connectionTarget =
                    (connectionScope.dataset &&
                        connectionScope.dataset.connectionScope) ||
                    connectionScope.getAttribute(
                        'data-connection-scope',
                    );
                if (connectionTarget) {
                    cancelConnectionTest(connectionTarget, {
                        scope: connectionScope,
                    });
                }
            }
            renderEmbyConflict();
            setDirty(true);
        }

        function handleFormKeydown(event) {
            const target = event.target;
            if (!target || !target.matches('[data-token-input]')) return;
            if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
                event.preventDefault();
                addTokenFromInput(target.closest('[data-token-editor]'), target);
            }
        }

        function handleRootClick(event) {
            if (disposed) return;
            const target =
                event.target && typeof event.target.closest === 'function'
                    ? event.target
                    : null;
            if (!target) return;

            const tokenRemove = target.closest('[data-token-remove]');
            if (tokenRemove) {
                const editor = tokenRemove.closest('[data-token-editor]');
                const index = Number(
                    tokenRemove.getAttribute('data-token-remove') ||
                        (tokenRemove.dataset && tokenRemove.dataset.tokenRemove),
                );
                if (editor && Number.isInteger(index)) {
                    const tokens = (tokenValues.get(editor) || []).slice();
                    tokens.splice(index, 1);
                    tokenValues.set(editor, tokens);
                    renderTokenEditor(editor);
                    clearFieldError(editor);
                    setDirty(true);
                }
                return;
            }

            const tokenAdd = target.closest('[data-token-add]');
            if (tokenAdd) {
                const editor = tokenAdd.closest('[data-token-editor]');
                const input = editor && editor.querySelector('[data-token-input]');
                addTokenFromInput(editor, input);
                return;
            }

            const rowAdd = target.closest('[data-row-add]');
            if (rowAdd) {
                addRow(rowAdd.closest('[data-rows-editor]'));
                return;
            }

            const rowRemove = target.closest('[data-row-remove]');
            if (rowRemove) {
                removeRow(rowRemove);
                return;
            }

            const resetButton = target.closest('[data-reset-section]');
            if (resetButton) {
                openResetPreview(
                    (resetButton.dataset && resetButton.dataset.resetSection) ||
                        resetButton.getAttribute('data-reset-section'),
                );
                return;
            }

            const connectionButton = target.closest(
                '[data-connection-test]',
            );
            if (connectionButton) {
                testConnection(connectionButton);
                return;
            }

            const backupAction = target.closest('[data-backup-action]');
            if (backupAction) {
                const name =
                    (backupAction.dataset && backupAction.dataset.backup) ||
                    backupAction.getAttribute('data-backup');
                const action =
                    (backupAction.dataset && backupAction.dataset.backupAction) ||
                    backupAction.getAttribute('data-backup-action');
                if (action === 'restore') restoreBackup(backupAction, name);
                else if (action === 'delete') deleteBackup(backupAction, name);
                return;
            }

            const actionButton = target.closest('[data-settings-action]');
            if (!actionButton) return;
            const action =
                (actionButton.dataset && actionButton.dataset.settingsAction) ||
                actionButton.getAttribute('data-settings-action');
            if (action === 'save') saveSettings();
            else if (action === 'discard') discardChanges();
            else if (action === 'retry') loadPageData(true);
            else if (action === 'reset-default') openResetPreview(initialSection);
            else if (action === 'full-export') openPasswordDialog();
            else if (action === 'create-backup') createBackup(actionButton);
            else if (action === 'restart-service') restartService();
        }

        function handleFormSubmit(event) {
            event.preventDefault();
            saveSettings();
        }

        function handlePasswordDialogClose() {
            resetPasswordDialog();
        }

        function handleResetDialogClose() {
            resetSequence += 1;
            resetState = null;
            if (resetConfirm) {
                App.setButtonBusy(resetConfirm, false);
                resetConfirm.disabled = true;
            }
            if (resetError) {
                resetError.hidden = true;
                resetError.textContent = '';
            }
        }

        listen(root, 'click', handleRootClick);
        listen(form, 'input', handleFieldInteraction);
        listen(form, 'change', handleFieldInteraction);
        listen(form, 'keydown', handleFormKeydown);
        listen(form, 'submit', handleFormSubmit);
        listen(passwordForm, 'submit', submitFullExport);
        listen(passwordDialog, 'close', handlePasswordDialogClose);
        listen(resetDialog, 'close', handleResetDialogClose);
        listen(resetConfirm, 'click', confirmResetDefaults);

        showLoadingState();
        loadPageData(true);

        return {
            destroy() {
                if (disposed) return;
                disposed = true;
                clearRestartTimers();
                restarting = false;
                connectionControllers.forEach((requestController) => {
                    requestController.abort();
                });
                connectionControllers.clear();
                connectionSequences.clear();
                controller.abort();
                window.clearTimeout(focusTimer);
                focusTimer = null;
                revokeTimers.forEach((timer) => window.clearTimeout(timer));
                revokeTimers.clear();
                const UrlClass = window.URL || URL;
                objectUrls.forEach((url) => {
                    if (UrlClass && typeof UrlClass.revokeObjectURL === 'function') {
                        UrlClass.revokeObjectURL(url);
                    }
                });
                objectUrls.clear();
                cleanups.forEach((cleanup) => cleanup());
                cleanups.length = 0;
                closeDialog(passwordDialog, 'cancel');
                closeDialog(resetDialog, 'cancel');
                resetPasswordDialog();
                handleResetDialogClose();
            },
        };
    }

    let instance = null;

    window.SettingsPage = {
        createSettingsPage,
        collectSectionPayload(root, section) {
            return collectDomSectionPayload(root, section);
        },
    };

    App.registerPage('settings', {
        mount(root) {
            if (instance) instance.destroy();
            instance = createSettingsPage(root);
        },
        unmount() {
            if (instance) {
                instance.destroy();
                instance = null;
            }
        },
    });
})();
