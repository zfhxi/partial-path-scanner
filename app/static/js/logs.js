(function () {
    'use strict';

    const ENTRIES_URL = '/logs/entries/';
    const META_URL = '/logs/meta/';
    const CLEAR_URL = '/logs/clear/';
    const DOWNLOAD_URL = '/logs/download/';
    const POLL_INTERVAL_MS = 2000;
    const META_REFRESH_TICKS = 5;
    const SEARCH_DEBOUNCE_MS = 250;
    const MAX_RENDERED_ENTRIES = 1500;
    const BOTTOM_THRESHOLD = 40;
    const REQUEST_LIMIT = 200;
    const LEVEL_ORDER = ['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'];
    const SOURCE_LABELS = {
        web: 'Web',
        celery: 'Celery',
        scheduler: 'Scheduler',
        system: '系统',
    };

    function numberOrNull(value) {
        if (value === null || value === undefined || value === '') return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }

    function normalizeLevel(value) {
        const level = String(value || 'INFO').toUpperCase();
        return LEVEL_ORDER.includes(level) ? level : 'INFO';
    }

    function normalizeSource(value) {
        const source = String(value || 'system').toLowerCase();
        return Object.prototype.hasOwnProperty.call(SOURCE_LABELS, source)
            ? source
            : 'system';
    }

    function moduleName(value) {
        const text = String(value || '').trim();
        if (!text) return '';
        const colonIndex = text.indexOf(':');
        return (colonIndex > 0 ? text.slice(0, colonIndex) : text).trim();
    }

    function normalizeEntry(raw) {
        if (!raw || typeof raw !== 'object') return null;
        const id = numberOrNull(raw.id);
        if (id === null) return null;
        const level = normalizeLevel(raw.level);
        const source = normalizeSource(raw.source);
        const time = String(raw.time || raw.full_time || '');
        const fullTime = String(raw.full_time || time);
        return {
            id,
            ts: numberOrNull(raw.ts),
            time,
            full_time: fullTime,
            level,
            source,
            logger: String(raw.logger || ''),
            module: String(raw.module || ''),
            pid: numberOrNull(raw.pid),
            message: String(raw.message ?? ''),
            exception: String(raw.exception ?? ''),
        };
    }

    function normalizeEntries(rawEntries) {
        if (!Array.isArray(rawEntries)) return [];
        const seen = new Set();
        const entries = [];
        rawEntries.forEach((raw) => {
            const entry = normalizeEntry(raw);
            if (!entry || seen.has(entry.id)) return;
            seen.add(entry.id);
            entries.push(entry);
        });
        entries.sort((left, right) => left.id - right.id);
        return entries;
    }

    function normalizeFilters(filters) {
        const levels = Array.isArray(filters && filters.levels)
            ? LEVEL_ORDER.filter((level) => filters.levels.includes(level))
            : [];
        const source = String((filters && filters.source) || 'all').toLowerCase();
        return {
            levels,
            source: source === 'all' || SOURCE_LABELS[source] ? source : 'all',
            module: String((filters && filters.module) || '').trim(),
            q: String((filters && filters.q) || '').trim(),
            since: String((filters && filters.since) || ''),
        };
    }

    function hasActiveFilters(filters) {
        const normalized = normalizeFilters(filters);
        return Boolean(
            normalized.levels.length ||
                normalized.source !== 'all' ||
                normalized.module ||
                normalized.q ||
                normalized.since,
        );
    }

    function sourceLabel(source) {
        return SOURCE_LABELS[source] || '系统';
    }

    function unwrapPayload(result) {
        if (!result || typeof result !== 'object') {
            throw new Error('日志接口返回格式无效');
        }
        if (result.status === 'error') {
            throw new Error(result.message || '日志请求失败');
        }
        if (!result.data || typeof result.data !== 'object') {
            throw new Error(result.message || '日志接口返回格式无效');
        }
        return result.data;
    }

    function isAbortOrAuthError(error) {
        return Boolean(
            error &&
                (error.name === 'AbortError' ||
                    error.isAuthRedirect ||
                    error.name === 'AuthRedirectError'),
        );
    }

    function clearElement(element) {
        if (!element) return;
        element.textContent = '';
    }

    function createTextElement(tagName, className, text) {
        const element = document.createElement(tagName);
        if (className) element.className = className;
        element.textContent = text;
        return element;
    }

    function createLogsPage(root) {
        const viewer = root.querySelector('#log-viewer');
        const entriesContainer = root.querySelector('#log-entries');
        if (!viewer || !entriesContainer) return null;

        const emptyState = root.querySelector('#log-empty');
        const loadOlder = root.querySelector('#log-load-older');
        const loadOlderButton = root.querySelector('#log-load-older-button');
        const unread = root.querySelector('#log-unread');
        const unreadCount = root.querySelector('#log-unread-count');
        const unreadButton = root.querySelector('#log-unread-button');
        const backButton = root.querySelector('#log-back-to-bottom');
        const followButton = root.querySelector('#log-follow');
        const followLabel = root.querySelector('#log-follow-label');
        const followIcon = followButton ? followButton.querySelector('use') : null;
        const clearButton = root.querySelector('#log-clear');
        const resetFiltersButton = root.querySelector('#log-reset-filters');
        const searchInput = root.querySelector('#log-search');
        const searchClear = root.querySelector('#log-search-clear');
        const sourceSelect = root.querySelector('#log-source-filter');
        const timeSelect = root.querySelector('#log-time-filter');
        const moduleFilter = root.querySelector('#log-module-filter');
        const moduleFilterValue = root.querySelector('#log-module-filter-value');
        const moduleFilterClear = root.querySelector('#log-module-filter-clear');
        const connection = root.querySelector('#log-connection');
        const connectionLabel = root.querySelector('#log-connection-label');
        const countLabel = root.querySelector('#log-count-label');
        const totalLabel = root.querySelector('#logs-total');
        const budgetLabel = root.querySelector('#logs-budget');
        const retentionLabel = root.querySelector('#logs-retention');
        const errorCount = root.querySelector('#logs-error-count');
        const warningCount = root.querySelector('#logs-warning-count');
        const exportText = root.querySelector('#log-export-text');
        const exportJsonl = root.querySelector('#log-export-jsonl');
        const levelButtons = Array.from(root.querySelectorAll('[data-log-level]'));
        const levelCountBadges = Array.from(root.querySelectorAll('[data-level-count]'));
        const shortcutButtons = Array.from(
            root.querySelectorAll('[data-level-shortcut]'),
        );

        const cleanups = [];
        const requests = new Set();
        const state = {
            disposed: false,
            filters: normalizeFilters({}),
            requestFilters: normalizeFilters({}),
            highlightQuery: '',
            entries: [],
            nodes: [],
            entryMap: new Map(),
            oldestId: null,
            newestId: null,
            latestGlobalId: null,
            hasMoreBefore: false,
            matchedTotal: 0,
            generation: 0,
            loadingInitial: false,
            loadingOlder: false,
            loadingNewer: false,
            metaLoading: false,
            metaSequence: 0,
            tracking: true,
            autoFollow: true,
            pendingNewCount: 0,
            intervalId: null,
            metaTicks: 0,
            lastScrollTop: 0,
            clearing: false,
        };

        function listen(target, type, handler, options) {
            if (!target || typeof target.addEventListener !== 'function') return;
            target.addEventListener(type, handler, options);
            cleanups.push(() => target.removeEventListener(type, handler, options));
        }

        function showToast(message, type) {
            if (typeof App.toast === 'function') {
                App.toast(message, type || 'success');
            }
        }

        function abortRequests(kind) {
            requests.forEach((request) => {
                if (kind && request.kind !== kind) return;
                request.controller.abort();
                requests.delete(request);
            });
        }

        async function requestJson(url, options, kind) {
            const controller = new AbortController();
            const request = {
                controller,
                kind: kind || 'entries',
            };
            requests.add(request);
            try {
                return await App.api(
                    url,
                    Object.assign({}, options || {}, {
                        signal: controller.signal,
                    }),
                );
            } finally {
                requests.delete(request);
            }
        }

        function buildParams(filters, extras, format) {
            const params = new URLSearchParams();
            const normalized = normalizeFilters(filters);
            if (normalized.levels.length) {
                params.set('levels', normalized.levels.join(','));
            }
            params.set('source', normalized.source);
            if (normalized.module) params.set('module', normalized.module);
            if (normalized.q) params.set('q', normalized.q);
            if (normalized.since) params.set('since', normalized.since);

            const extra = extras || {};
            if (extra.before_id !== undefined && extra.before_id !== null) {
                params.set('before_id', String(extra.before_id));
            }
            if (extra.after_id !== undefined && extra.after_id !== null) {
                params.set('after_id', String(extra.after_id));
            }
            if (extra.limit !== undefined && extra.limit !== null) {
                params.set('limit', String(extra.limit));
            }
            if (format) params.set('format', format);
            return params;
        }

        function entriesUrl(filters, extras) {
            return `${ENTRIES_URL}?${buildParams(filters, extras).toString()}`;
        }

        function downloadUrl(format) {
            const effectiveFilters = normalizeFilters(state.filters);
            if (searchInput) effectiveFilters.q = searchInput.value.trim();
            return `${DOWNLOAD_URL}?${buildParams(
                effectiveFilters,
                null,
                format,
            ).toString()}`;
        }

        function updateExportLinks() {
            if (exportText) {
                exportText.setAttribute('href', downloadUrl('text'));
                exportText.setAttribute('download', '');
            }
            if (exportJsonl) {
                exportJsonl.setAttribute('href', downloadUrl('jsonl'));
                exportJsonl.setAttribute('download', '');
            }
        }

        function updateResetVisibility() {
            if (!resetFiltersButton) return;
            const effective = normalizeFilters(state.filters);
            if (searchInput) effective.q = searchInput.value.trim();
            resetFiltersButton.hidden = !hasActiveFilters(effective);
        }

        function updateFilterControlState() {
            const activeLevels = state.filters.levels;
            levelButtons.forEach((button) => {
                const level = String(
                    button.dataset.logLevel ||
                        button.getAttribute('data-log-level') ||
                        '',
                ).toUpperCase();
                const active =
                    level === 'ALL'
                        ? activeLevels.length === 0
                        : activeLevels.includes(level);
                button.classList.toggle('is-active', active);
                button.setAttribute('aria-pressed', String(active));
            });

            shortcutButtons.forEach((button) => {
                const level = String(
                    button.dataset.levelShortcut ||
                        button.getAttribute('data-level-shortcut') ||
                        '',
                ).toUpperCase();
                const active =
                    activeLevels.length === 1 && activeLevels[0] === level;
                button.classList.toggle('is-active', active);
                button.setAttribute('aria-pressed', String(active));
            });

            if (sourceSelect) sourceSelect.value = state.filters.source;
            if (timeSelect) timeSelect.value = state.filters.since;
            if (searchClear) searchClear.hidden = !(searchInput && searchInput.value);
            if (moduleFilter) moduleFilter.hidden = !state.filters.module;
            if (moduleFilterValue) {
                moduleFilterValue.textContent = state.filters.module || '';
            }
            updateResetVisibility();
            updateExportLinks();
        }

        function setConnection(stateName, label) {
            if (!connection) return;
            connection.classList.remove(
                'is-connected',
                'is-paused',
                'is-error',
            );
            if (stateName === 'connected') {
                connection.classList.add('is-connected');
            } else if (stateName === 'paused') {
                connection.classList.add('is-paused');
            } else if (stateName === 'error') {
                connection.classList.add('is-error');
            }
            if (connectionLabel) connectionLabel.textContent = label;
        }

        function refreshTrackingStatus() {
            if (state.loadingInitial) {
                setConnection('loading', '正在加载…');
            } else if (state.tracking) {
                setConnection('connected', '实时追踪中');
            } else {
                setConnection('paused', '追踪已暂停');
            }
        }

        function updateTrackingButton() {
            if (!followButton) return;
            followButton.setAttribute('aria-pressed', String(state.tracking));
            followButton.setAttribute(
                'title',
                state.tracking ? '暂停实时追踪' : '继续实时追踪',
            );
            if (followLabel) {
                followLabel.textContent = state.tracking ? '暂停追踪' : '继续追踪';
            }
            if (followIcon) {
                followIcon.setAttribute(
                    'href',
                    state.tracking ? '#icon-pause' : '#icon-play',
                );
            }
        }

        function updateUnreadState() {
            if (unread) {
                unread.hidden = state.pendingNewCount <= 0 || state.autoFollow;
            }
            if (unreadCount) unreadCount.textContent = String(state.pendingNewCount);
        }

        function updateOlderControl() {
            if (!loadOlder) return;
            const visible =
                state.hasMoreBefore &&
                state.oldestId !== null &&
                !state.loadingInitial;
            loadOlder.hidden = !visible;
        }

        function updateStatus() {
            updateOlderControl();
            updateUnreadState();
            if (countLabel) {
                countLabel.textContent = `视图 ${state.entries.length} 条 / 总匹配 ${state.matchedTotal} 条`;
            }
        }

        function renderLoadingState(message) {
            if (!emptyState) return;
            emptyState.className = 'log-empty';
            emptyState.hidden = false;
            clearElement(emptyState);
            const spinner = createTextElement('span', 'spinner', '');
            emptyState.appendChild(spinner);
            emptyState.appendChild(
                createTextElement(
                    'span',
                    'log-empty__label',
                    message || '正在加载日志…',
                ),
            );
            entriesContainer.hidden = true;
        }

        function createStateAction(label, action) {
            const button = createTextElement(
                'button',
                'btn btn-secondary btn--sm',
                label,
            );
            button.setAttribute('type', 'button');
            button.setAttribute('data-action', action);
            return button;
        }

        function renderEmptyState() {
            if (!emptyState) return;
            const filtered = hasActiveFilters(state.requestFilters);
            emptyState.className = `log-empty${filtered ? ' is-filtered' : ''}`;
            emptyState.hidden = false;
            clearElement(emptyState);

            const icon = createTextElement('span', 'log-empty__icon', filtered ? '∅' : '≡');
            icon.setAttribute('aria-hidden', 'true');
            emptyState.appendChild(icon);
            emptyState.appendChild(
                createTextElement(
                    'h2',
                    '',
                    filtered ? '当前筛选条件无匹配日志' : '暂无日志',
                ),
            );
            emptyState.appendChild(
                createTextElement(
                    'p',
                    '',
                    filtered
                        ? '请调整级别、来源、时间范围或关键词，也可以重置全部筛选。'
                        : '新的运行日志写入后会实时显示在这里。',
                ),
            );
            if (filtered) {
                const actions = createTextElement('div', 'log-empty__actions', '');
                actions.appendChild(createStateAction('重置筛选', 'reset-filters'));
                emptyState.appendChild(actions);
            }
            entriesContainer.hidden = true;
        }

        function renderErrorState(error) {
            if (!emptyState) return;
            emptyState.className = 'log-empty is-error';
            emptyState.hidden = false;
            clearElement(emptyState);

            const icon = createTextElement('span', 'log-empty__icon', '!');
            icon.setAttribute('aria-hidden', 'true');
            emptyState.appendChild(icon);
            emptyState.appendChild(createTextElement('h2', '', '日志加载失败'));
            emptyState.appendChild(
                createTextElement(
                    'p',
                    '',
                    (error && error.message) || '暂时无法读取日志，请稍后重试。',
                ),
            );
            const actions = createTextElement('div', 'log-empty__actions', '');
            actions.appendChild(createStateAction('重新加载', 'retry'));
            emptyState.appendChild(actions);
            entriesContainer.hidden = true;
        }

        function appendHighlightedText(element, text, query) {
            const source = String(text ?? '');
            const needle = String(query ?? '').trim();
            if (!needle) {
                element.appendChild(document.createTextNode(source));
                return;
            }

            const lowerSource = source.toLowerCase();
            const lowerNeedle = needle.toLowerCase();
            let cursor = 0;
            let matchIndex = lowerSource.indexOf(lowerNeedle);
            while (matchIndex !== -1) {
                if (matchIndex > cursor) {
                    element.appendChild(
                        document.createTextNode(source.slice(cursor, matchIndex)),
                    );
                }
                const mark = document.createElement('mark');
                mark.appendChild(
                    document.createTextNode(
                        source.slice(matchIndex, matchIndex + needle.length),
                    ),
                );
                element.appendChild(mark);
                cursor = matchIndex + needle.length;
                matchIndex = lowerSource.indexOf(lowerNeedle, cursor);
            }
            if (cursor < source.length || source.length === 0) {
                element.appendChild(document.createTextNode(source.slice(cursor)));
            }
        }

        function createEntryRow(entry) {
            const row = document.createElement('article');
            row.className = `log-entry log-entry--${entry.level}`;
            row.setAttribute('role', 'listitem');
            row.dataset.entryId = String(entry.id);
            row.dataset.level = entry.level;
            row.dataset.source = entry.source;

            const main = createTextElement('div', 'log-entry__main', '');
            const time = createTextElement(
                'time',
                'log-entry__time',
                entry.time || entry.full_time,
            );
            if (entry.full_time) time.setAttribute('title', entry.full_time);

            const level = createTextElement(
                'span',
                `log-level log-level--${entry.level}`,
                entry.level,
            );
            const source = createTextElement(
                'span',
                `log-source log-source--${entry.source}`,
                sourceLabel(entry.source),
            );

            const moduleText = entry.module || entry.logger || '';
            let module;
            if (moduleText) {
                module = createTextElement('button', 'log-module', moduleText);
                module.setAttribute('type', 'button');
                module.setAttribute('data-action', 'filter-module');
                module.dataset.module = moduleName(moduleText);
                module.setAttribute(
                    'title',
                    `按模块 ${moduleName(moduleText)} 筛选`,
                );
                module.setAttribute('aria-label', `按模块 ${moduleName(moduleText)} 筛选`);
            } else {
                module = createTextElement(
                    'span',
                    'log-module log-module--empty',
                    '—',
                );
            }

            const message = createTextElement('span', 'log-message', '');
            appendHighlightedText(message, entry.message, state.highlightQuery);

            const copyButton = createTextElement('button', 'log-copy', '复制');
            copyButton.setAttribute('type', 'button');
            copyButton.setAttribute('data-action', 'copy');
            copyButton.dataset.entryId = String(entry.id);
            copyButton.setAttribute('title', '复制日志消息及异常堆栈');
            copyButton.setAttribute('aria-label', `复制日志 ${entry.id}`);

            main.appendChild(time);
            main.appendChild(level);
            main.appendChild(source);
            main.appendChild(module);
            main.appendChild(message);
            main.appendChild(copyButton);
            row.appendChild(main);

            if (entry.exception) {
                const exception = createTextElement(
                    'div',
                    'log-entry__exception',
                    '',
                );
                const toggle = createTextElement(
                    'button',
                    'log-exception-toggle',
                    '查看异常堆栈',
                );
                toggle.setAttribute('type', 'button');
                toggle.setAttribute('data-action', 'toggle-exception');
                toggle.setAttribute('aria-expanded', 'false');
                toggle.setAttribute(
                    'aria-controls',
                    `log-exception-${entry.id}`,
                );

                const codeBlock = document.createElement('pre');
                codeBlock.className = 'log-exception-code';
                codeBlock.id = `log-exception-${entry.id}`;
                codeBlock.hidden = true;
                const code = document.createElement('code');
                code.appendChild(document.createTextNode(entry.exception));
                codeBlock.appendChild(code);

                exception.appendChild(toggle);
                exception.appendChild(codeBlock);
                row.appendChild(exception);
            }
            return row;
        }

        function createRowsFragment(entries) {
            const fragment = document.createDocumentFragment();
            const rows = [];
            entries.forEach((entry) => {
                const row = createEntryRow(entry);
                rows.push(row);
                fragment.appendChild(row);
            });
            return { fragment, rows };
        }

        function clearRenderedEntries() {
            state.entries = [];
            state.nodes = [];
            state.entryMap.clear();
            clearElement(entriesContainer);
        }

        function trimRenderedWindow() {
            const overflow = state.entries.length - MAX_RENDERED_ENTRIES;
            if (overflow <= 0) return 0;

            const removedEntries = state.entries.splice(0, overflow);
            const removedNodes = state.nodes.splice(0, overflow);
            removedEntries.forEach((entry) => state.entryMap.delete(entry.id));
            removedNodes.forEach((node) => node.remove());

            state.oldestId = state.entries.length ? state.entries[0].id : null;
            if (state.entries.length) state.hasMoreBefore = true;
            return overflow;
        }

        function resetRenderedState(loadingMessage) {
            clearRenderedEntries();
            state.oldestId = null;
            state.newestId = null;
            state.latestGlobalId = null;
            state.hasMoreBefore = false;
            state.matchedTotal = 0;
            state.loadingOlder = false;
            state.loadingNewer = false;
            state.autoFollow = true;
            state.pendingNewCount = 0;
            state.lastScrollTop = 0;
            if (loadOlderButton) loadOlderButton.disabled = false;
            if (loadOlderButton) loadOlderButton.textContent = '加载更早日志';
            updateOlderControl();
            updateUnreadState();
            renderLoadingState(loadingMessage || '正在加载日志…');
            updateStatus();
        }

        function isNearBottom() {
            const scrollHeight = Number(viewer.scrollHeight) || 0;
            const scrollTop = Number(viewer.scrollTop) || 0;
            const clientHeight = Number(viewer.clientHeight) || 0;
            return scrollHeight - scrollTop - clientHeight <= BOTTOM_THRESHOLD;
        }

        function scrollToBottom(smooth) {
            state.autoFollow = true;
            state.pendingNewCount = 0;
            updateUnreadState();
            const target = Number(viewer.scrollHeight) || 0;
            if (smooth && typeof viewer.scrollTo === 'function') {
                viewer.scrollTo({ top: target, behavior: 'smooth' });
            } else {
                viewer.scrollTop = target;
            }
            state.lastScrollTop = Number(viewer.scrollTop) || 0;
        }

        function handleScroll() {
            if (state.disposed) return;
            const scrollTop = Number(viewer.scrollTop) || 0;
            if (isNearBottom()) {
                state.lastScrollTop = scrollTop;
                if (!state.autoFollow) {
                    state.autoFollow = true;
                    state.pendingNewCount = 0;
                    updateUnreadState();
                }
                return;
            }
            if (state.autoFollow && scrollTop < state.lastScrollTop - 1) {
                state.autoFollow = false;
                updateUnreadState();
            }
            state.lastScrollTop = scrollTop;
        }

        function ingestReplacement(data) {
            const entries = normalizeEntries(data.entries);
            clearRenderedEntries();
            state.entries = entries;
            state.entryMap = new Map(entries.map((entry) => [entry.id, entry]));

            const { fragment, rows } = createRowsFragment(entries);
            state.nodes = rows;
            entriesContainer.appendChild(fragment);

            const first = entries.length ? entries[0] : null;
            const last = entries.length ? entries[entries.length - 1] : null;
            state.oldestId =
                numberOrNull(data.oldest_id) ?? (first ? first.id : null);
            state.newestId =
                numberOrNull(data.newest_id) ?? (last ? last.id : null);
            state.latestGlobalId =
                numberOrNull(data.latest_global_id) ?? state.newestId;
            state.hasMoreBefore = Boolean(data.has_more_before);
            const matchedTotal = numberOrNull(data.matched_total);
            state.matchedTotal = matchedTotal === null ? entries.length : matchedTotal;

            trimRenderedWindow();
            if (state.entries.length) {
                if (emptyState) emptyState.hidden = true;
                entriesContainer.hidden = false;
            } else {
                renderEmptyState();
            }
            refreshTrackingStatus();
            updateStatus();
            scrollToBottom(false);
        }

        function ingestTail(data) {
            const incoming = normalizeEntries(data.entries).filter((entry) => {
                if (state.entryMap.has(entry.id)) return false;
                return state.newestId === null || entry.id > state.newestId;
            });
            const matchedTotal = numberOrNull(data.matched_total);
            if (matchedTotal !== null) state.matchedTotal = matchedTotal;

            if (!incoming.length) {
                updateStatus();
                return 0;
            }

            const { fragment, rows } = createRowsFragment(incoming);
            entriesContainer.appendChild(fragment);
            incoming.forEach((entry) => {
                state.entryMap.set(entry.id, entry);
            });
            state.entries.push(...incoming);
            state.nodes.push(...rows);

            state.newestId = Math.max(
                state.newestId === null ? incoming[0].id : state.newestId,
                incoming[incoming.length - 1].id,
            );
            if (state.oldestId === null) state.oldestId = incoming[0].id;
            if (data.latest_global_id !== undefined) {
                state.latestGlobalId =
                    numberOrNull(data.latest_global_id) ?? state.latestGlobalId;
            }

            trimRenderedWindow();
            if (emptyState) emptyState.hidden = true;
            entriesContainer.hidden = false;
            updateStatus();
            return incoming.length;
        }

        function ingestOlder(data) {
            const incoming = normalizeEntries(data.entries).filter((entry) => {
                if (state.entryMap.has(entry.id)) return false;
                return state.oldestId === null || entry.id < state.oldestId;
            });

            const previousHeight = Number(viewer.scrollHeight) || 0;
            const previousTop = Number(viewer.scrollTop) || 0;
            const { fragment, rows } = createRowsFragment(incoming);
            const firstNode = entriesContainer.firstChild || null;
            entriesContainer.insertBefore(fragment, firstNode);

            if (incoming.length) {
                incoming.forEach((entry) => {
                    state.entryMap.set(entry.id, entry);
                });
                state.entries = incoming.concat(state.entries);
                state.nodes = rows.concat(state.nodes);
                state.oldestId = incoming[0].id;
            }

            const responseOldest = numberOrNull(data.oldest_id);
            if (
                responseOldest !== null &&
                (state.oldestId === null || responseOldest < state.oldestId)
            ) {
                state.oldestId = responseOldest;
            }
            state.hasMoreBefore = Boolean(data.has_more_before);
            const matchedTotal = numberOrNull(data.matched_total);
            if (matchedTotal !== null) state.matchedTotal = matchedTotal;
            if (data.latest_global_id !== undefined) {
                state.latestGlobalId =
                    numberOrNull(data.latest_global_id) ?? state.latestGlobalId;
            }

            trimRenderedWindow();
            const nextHeight = Number(viewer.scrollHeight) || 0;
            viewer.scrollTop = previousTop + (nextHeight - previousHeight);
            state.lastScrollTop = Number(viewer.scrollTop) || 0;
            if (emptyState) emptyState.hidden = state.entries.length > 0;
            entriesContainer.hidden = state.entries.length === 0;
            updateStatus();
            return incoming.length;
        }

        async function loadFirstPage(generation) {
            if (state.disposed || generation !== state.generation) return;
            state.loadingInitial = true;
            setConnection('loading', '正在加载…');
            try {
                const result = await requestJson(
                    entriesUrl(state.requestFilters, { limit: REQUEST_LIMIT }),
                    null,
                    'entries',
                );
                if (state.disposed || generation !== state.generation) return;
                const data = unwrapPayload(result);
                ingestReplacement(data);
            } catch (error) {
                if (
                    state.disposed ||
                    generation !== state.generation ||
                    isAbortOrAuthError(error)
                ) {
                    return;
                }
                renderErrorState(error);
                setConnection('error', '日志加载失败');
                updateStatus();
            } finally {
                if (generation === state.generation) {
                    state.loadingInitial = false;
                    if (state.entries.length) refreshTrackingStatus();
                    updateOlderControl();
                }
            }
        }

        function reloadFirstScreen(loadingMessage) {
            if (state.disposed) return;
            abortRequests('entries');
            state.generation += 1;
            state.requestFilters = normalizeFilters(state.filters);
            state.highlightQuery = state.requestFilters.q;
            resetRenderedState(loadingMessage);
            updateFilterControlState();
            loadFirstPage(state.generation);
        }

        function applyFiltersFromControls() {
            if (state.disposed) return;
            if (searchInput) state.filters.q = searchInput.value.trim();
            searchDebounced.cancel();
            updateFilterControlState();
            reloadFirstScreen();
        }

        function resetFilters() {
            if (state.disposed) return;
            state.filters = normalizeFilters({});
            if (searchInput) searchInput.value = '';
            if (sourceSelect) sourceSelect.value = 'all';
            if (timeSelect) timeSelect.value = '';
            searchDebounced.cancel();
            updateFilterControlState();
            reloadFirstScreen();
        }

        function toggleTracking() {
            if (state.disposed) return;
            state.tracking = !state.tracking;
            updateTrackingButton();
            if (state.tracking) {
                refreshTrackingStatus();
                startPolling();
                pollNew();
            } else {
                stopPolling();
                setConnection('paused', '追踪已暂停');
            }
        }

        function startPolling() {
            if (
                state.disposed ||
                !state.tracking ||
                document.hidden ||
                state.intervalId !== null
            ) {
                return;
            }
            state.intervalId = window.setInterval(() => {
                if (state.disposed) return;
                if (!state.tracking || document.hidden) {
                    stopPolling();
                    return;
                }
                pollNew();
            }, POLL_INTERVAL_MS);
        }

        function stopPolling() {
            if (state.intervalId !== null) {
                const intervalId = state.intervalId;
                window.clearInterval(intervalId);
                state.intervalId = null;
            }
        }

        async function reloadAfterExternalReset() {
            if (state.disposed) return;
            abortRequests('entries');
            state.generation += 1;
            state.requestFilters = normalizeFilters(state.filters);
            state.highlightQuery = state.requestFilters.q;
            resetRenderedState('日志已重置，正在重新加载…');
            updateFilterControlState();
            await loadFirstPage(state.generation);
            loadMeta(true);
        }

        async function pollNew() {
            if (
                state.disposed ||
                !state.tracking ||
                document.hidden ||
                state.loadingInitial ||
                state.loadingNewer
            ) {
                return;
            }

            state.metaTicks += 1;
            if (state.metaTicks % META_REFRESH_TICKS === 0) {
                loadMeta();
            }

            const generation = state.generation;
            const fetchingFirstScreen = state.newestId === null;
            const url = fetchingFirstScreen
                ? entriesUrl(state.requestFilters, { limit: REQUEST_LIMIT })
                : entriesUrl(state.requestFilters, {
                      after_id: state.newestId,
                      limit: REQUEST_LIMIT,
                  });
            state.loadingNewer = true;
            try {
                const result = await requestJson(url, null, 'entries');
                if (state.disposed || generation !== state.generation) return;
                const data = unwrapPayload(result);

                const latestGlobalId = numberOrNull(data.latest_global_id);
                if (
                    latestGlobalId !== null &&
                    state.newestId !== null &&
                    latestGlobalId < state.newestId
                ) {
                    await reloadAfterExternalReset();
                    return;
                }

                if (fetchingFirstScreen) {
                    ingestReplacement(data);
                    return;
                }

                const appended = ingestTail(data);
                if (appended > 0) {
                    if (state.autoFollow) {
                        scrollToBottom(true);
                    } else {
                        state.pendingNewCount += appended;
                        updateUnreadState();
                    }
                }
                if (!state.loadingInitial && state.tracking) {
                    refreshTrackingStatus();
                }
            } catch (error) {
                if (
                    state.disposed ||
                    generation !== state.generation ||
                    isAbortOrAuthError(error)
                ) {
                    return;
                }
                if (state.tracking) {
                    setConnection('error', '连接中断，稍后重试');
                }
            } finally {
                if (generation === state.generation) {
                    state.loadingNewer = false;
                }
            }
        }

        async function loadOlderEntries() {
            if (
                state.disposed ||
                state.loadingOlder ||
                !state.hasMoreBefore ||
                state.oldestId === null
            ) {
                return;
            }

            state.autoFollow = false;
            updateUnreadState();
            state.loadingOlder = true;
            if (loadOlderButton) {
                loadOlderButton.disabled = true;
                loadOlderButton.textContent = '正在加载更早日志…';
            }

            const generation = state.generation;
            try {
                const result = await requestJson(
                    entriesUrl(state.requestFilters, {
                        before_id: state.oldestId,
                        limit: REQUEST_LIMIT,
                    }),
                    null,
                    'entries',
                );
                if (state.disposed || generation !== state.generation) return;
                ingestOlder(unwrapPayload(result));
            } catch (error) {
                if (
                    state.disposed ||
                    generation !== state.generation ||
                    isAbortOrAuthError(error)
                ) {
                    return;
                }
                showToast(error.message || '加载更早日志失败', 'error');
            } finally {
                if (generation === state.generation) {
                    state.loadingOlder = false;
                    if (loadOlderButton) {
                        loadOlderButton.disabled = false;
                        loadOlderButton.textContent = '加载更早日志';
                    }
                    updateOlderControl();
                }
            }
        }

        function formatCount(value, fallback) {
            const numeric = numberOrNull(value);
            return numeric === null ? fallback : String(Math.max(0, numeric));
        }

        function formatMegabytes(value) {
            const numeric = numberOrNull(value);
            if (numeric === null) return '—';
            return Number.isInteger(numeric)
                ? String(numeric)
                : String(Number(numeric.toFixed(2)));
        }

        function updateMeta(data) {
            if (totalLabel) {
                totalLabel.textContent = formatCount(data.total_entries, '—');
            }
            if (budgetLabel) {
                const used =
                    data.db_size_display ||
                    (numberOrNull(data.db_size_bytes) !== null
                        ? `${(
                              Number(data.db_size_bytes) /
                              (1024 * 1024)
                          ).toFixed(2)} MiB`
                        : '—');
                budgetLabel.textContent = `${used} / ${formatMegabytes(
                    data.max_db_mb,
                )} MiB`;
            }
            if (retentionLabel) {
                retentionLabel.textContent = formatCount(
                    data.retention_days,
                    '—',
                );
            }

            const counts =
                data.counts_by_level && typeof data.counts_by_level === 'object'
                    ? data.counts_by_level
                    : {};
            levelCountBadges.forEach((badge) => {
                const key = String(
                    badge.dataset.levelCount ||
                        badge.getAttribute('data-level-count') ||
                        '',
                ).toUpperCase();
                badge.textContent =
                    key === 'ALL'
                        ? formatCount(data.total_entries, '—')
                        : formatCount(counts[key], '0');
            });
            if (errorCount) {
                errorCount.textContent = formatCount(counts.ERROR, '0');
            }
            if (warningCount) {
                warningCount.textContent = formatCount(counts.WARNING, '0');
            }
        }

        async function loadMeta(force) {
            if (state.disposed || (state.metaLoading && !force)) return;
            const sequence = ++state.metaSequence;
            state.metaLoading = true;
            try {
                const result = await requestJson(META_URL, null, 'meta');
                if (state.disposed || sequence !== state.metaSequence) return;
                updateMeta(unwrapPayload(result));
            } catch (error) {
                if (
                    state.disposed ||
                    sequence !== state.metaSequence ||
                    isAbortOrAuthError(error)
                ) {
                    return;
                }
            } finally {
                if (sequence === state.metaSequence) state.metaLoading = false;
            }
        }

        function fallbackCopy(text) {
            if (!document.body || typeof document.execCommand !== 'function') {
                throw new Error('当前浏览器不支持自动复制');
            }
            const helper = document.createElement('textarea');
            helper.value = text;
            helper.setAttribute('readonly', '');
            if (helper.style) {
                helper.style.position = 'fixed';
                helper.style.opacity = '0';
                helper.style.pointerEvents = 'none';
            }
            document.body.appendChild(helper);
            if (typeof helper.select === 'function') helper.select();
            const copied = document.execCommand('copy');
            helper.remove();
            if (!copied) throw new Error('当前浏览器不支持自动复制');
        }

        async function copyEntry(button) {
            const entryId = numberOrNull(
                button.dataset.entryId || button.getAttribute('data-entry-id'),
            );
            const entry = entryId === null ? null : state.entryMap.get(entryId);
            if (!entry) return;
            const text = entry.exception
                ? `${entry.message}\n${entry.exception}`
                : entry.message;
            try {
                if (
                    window.navigator &&
                    window.navigator.clipboard &&
                    typeof window.navigator.clipboard.writeText === 'function'
                ) {
                    await window.navigator.clipboard.writeText(text);
                } else {
                    fallbackCopy(text);
                }
                if (!state.disposed) showToast('已复制日志消息');
            } catch (error) {
                if (!state.disposed) {
                    showToast(error.message || '复制失败，请手动选择文本', 'error');
                }
            }
        }

        function toggleException(button) {
            const controls = button.getAttribute('aria-controls');
            const codeBlock = controls ? document.getElementById(controls) : null;
            if (!codeBlock) return;
            const expanded = button.getAttribute('aria-expanded') === 'true';
            const next = !expanded;
            button.setAttribute('aria-expanded', String(next));
            button.textContent = next ? '收起异常堆栈' : '查看异常堆栈';
            codeBlock.hidden = !next;
        }

        async function handleViewerClick(event) {
            if (state.disposed) return;
            const target =
                event.target && typeof event.target.closest === 'function'
                    ? event.target.closest('[data-action]')
                    : null;
            if (!target) return;
            const action =
                target.dataset.action || target.getAttribute('data-action');

            if (action === 'copy') {
                await copyEntry(target);
                return;
            }
            if (action === 'toggle-exception') {
                toggleException(target);
                return;
            }
            if (action === 'filter-module') {
                const value = moduleName(
                    target.dataset.module || target.getAttribute('data-module'),
                );
                if (!value) return;
                state.filters.module = value;
                applyFiltersFromControls();
                return;
            }
            if (action === 'reset-filters') {
                resetFilters();
                return;
            }
            if (action === 'retry') {
                updateFilterControlState();
                reloadFirstScreen();
            }
        }

        function handleKeydown(event) {
            if (state.disposed || event.key !== '/') return;
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            const target = event.target;
            const tagName = String((target && target.tagName) || '').toUpperCase();
            if (
                tagName === 'INPUT' ||
                tagName === 'TEXTAREA' ||
                tagName === 'SELECT' ||
                (target && target.isContentEditable)
            ) {
                return;
            }
            if (document.querySelector('dialog[open]')) return;
            if (!searchInput) return;
            event.preventDefault();
            searchInput.focus();
        }

        function handleVisibilityChange() {
            if (state.disposed) return;
            if (document.hidden) {
                stopPolling();
                return;
            }
            startPolling();
            if (state.tracking) pollNew();
        }

        async function clearLogs() {
            if (state.disposed || state.clearing) return;
            const source = state.filters.source || 'all';
            const sourceText = source === 'all' ? '全部来源' : sourceLabel(source);
            let confirmed = false;
            if (typeof App.confirm === 'function') {
                confirmed = await App.confirm({
                    title: '清空运行日志',
                    message: `将永久清空${sourceText}的日志，且无法恢复。`,
                    confirmText: '确认清空',
                    danger: true,
                });
            } else {
                confirmed = Boolean(
                    window.confirm(
                        `将永久清空${sourceText}的日志，且无法恢复。是否继续？`,
                    ),
                );
            }
            if (!confirmed || state.disposed) return;

            state.clearing = true;
            if (typeof App.setButtonBusy === 'function') {
                App.setButtonBusy(clearButton, true, '正在清空…');
            } else if (clearButton) {
                clearButton.disabled = true;
            }

            try {
                const result = await requestJson(
                    CLEAR_URL,
                    {
                        method: 'POST',
                        body: { source },
                    },
                    'clear',
                );
                if (state.disposed) return;
                const data = unwrapPayload(result);
                const deleted = Math.max(0, numberOrNull(data.deleted) ?? 0);
                showToast(`已清空 ${deleted} 条日志`);
                reloadFirstScreen('正在刷新日志…');
                await loadMeta(true);
            } catch (error) {
                if (state.disposed || isAbortOrAuthError(error)) return;
                showToast(error.message || '清空日志失败', 'error');
            } finally {
                state.clearing = false;
                if (!state.disposed) {
                    if (typeof App.setButtonBusy === 'function') {
                        App.setButtonBusy(clearButton, false);
                    } else if (clearButton) {
                        clearButton.disabled = false;
                    }
                }
            }
        }

        const searchDebounced = App.debounce(() => {
            if (state.disposed) return;
            state.filters.q = searchInput ? searchInput.value.trim() : '';
            updateFilterControlState();
            reloadFirstScreen();
        }, SEARCH_DEBOUNCE_MS);

        levelButtons.forEach((button) => {
            listen(button, 'click', () => {
                if (state.disposed) return;
                const level = String(
                    button.dataset.logLevel ||
                        button.getAttribute('data-log-level') ||
                        '',
                ).toUpperCase();
                if (level === 'ALL') {
                    state.filters.levels = [];
                } else if (LEVEL_ORDER.includes(level)) {
                    if (state.filters.levels.includes(level)) {
                        state.filters.levels = state.filters.levels.filter(
                            (candidate) => candidate !== level,
                        );
                    } else {
                        state.filters.levels = LEVEL_ORDER.filter(
                            (candidate) =>
                                candidate === level ||
                                state.filters.levels.includes(candidate),
                        );
                    }
                }
                applyFiltersFromControls();
            });
        });

        shortcutButtons.forEach((button) => {
            listen(button, 'click', () => {
                if (state.disposed) return;
                const level = String(
                    button.dataset.levelShortcut ||
                        button.getAttribute('data-level-shortcut') ||
                        '',
                ).toUpperCase();
                if (!LEVEL_ORDER.includes(level)) return;
                const alreadyOnly =
                    state.filters.levels.length === 1 &&
                    state.filters.levels[0] === level;
                state.filters.levels = alreadyOnly ? [] : [level];
                applyFiltersFromControls();
            });
        });

        listen(sourceSelect, 'change', () => {
            state.filters.source = String(sourceSelect.value || 'all').toLowerCase();
            applyFiltersFromControls();
        });

        listen(timeSelect, 'change', () => {
            state.filters.since = String(timeSelect.value || '');
            applyFiltersFromControls();
        });

        listen(searchInput, 'input', () => {
            if (state.disposed) return;
            if (searchClear) searchClear.hidden = !searchInput.value;
            updateResetVisibility();
            updateExportLinks();
            searchDebounced();
        });

        listen(searchClear, 'click', () => {
            if (state.disposed || !searchInput) return;
            searchDebounced.cancel();
            searchInput.value = '';
            state.filters.q = '';
            applyFiltersFromControls();
            searchInput.focus();
        });

        listen(resetFiltersButton, 'click', resetFilters);
        listen(moduleFilterClear, 'click', () => {
            state.filters.module = '';
            applyFiltersFromControls();
        });
        listen(followButton, 'click', toggleTracking);
        listen(clearButton, 'click', clearLogs);
        listen(loadOlderButton, 'click', loadOlderEntries);
        listen(unreadButton, 'click', () => scrollToBottom(true));
        listen(backButton, 'click', () => scrollToBottom(true));
        listen(viewer, 'click', handleViewerClick);
        listen(viewer, 'scroll', handleScroll, { passive: true });

        document.addEventListener('visibilitychange', handleVisibilityChange);
        document.addEventListener('keydown', handleKeydown);

        updateTrackingButton();
        updateFilterControlState();
        updateStatus();
        renderLoadingState('正在加载日志…');
        reloadFirstScreen('正在加载日志…');
        loadMeta();
        startPolling();

        return {
            destroy() {
                if (state.disposed) return;
                state.disposed = true;
                stopPolling();
                searchDebounced.cancel();
                document.removeEventListener('visibilitychange', handleVisibilityChange);
                document.removeEventListener('keydown', handleKeydown);
                cleanups.forEach((cleanup) => cleanup());
                cleanups.length = 0;
                abortRequests();
                state.entries = [];
                state.nodes = [];
                state.entryMap.clear();
            },
        };
    }

    let instance = null;
    App.registerPage('logs', {
        mount(root) {
            if (instance) instance.destroy();
            instance = createLogsPage(root);
        },
        unmount() {
            if (instance) {
                instance.destroy();
                instance = null;
            }
        },
    });
})();
