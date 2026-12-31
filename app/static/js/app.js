(function () {
    'use strict';

    const PJAX_PROGRESS_DELAY = 120;
    const pageRegistry = new Map();
    let activePage = null;
    let sidebarController = null;
    let navigationController = null;
    let navigationSequence = 0;
    let progressTimer = null;
    let progressElement = null;
    let busyElement = null;
    let pjaxEnabled = false;
    let shellInitialized = false;
    let renderedUrl = null;

    function createIcon(symbolId) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'icon');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `#${symbolId}`);
        svg.appendChild(use);
        return svg;
    }

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, (character) => {
            const entities = {
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#039;',
            };
            return entities[character];
        });
    }

    function debounce(callback, delay = 180) {
        let timer = null;
        function debounced(...args) {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => callback.apply(this, args), delay);
        }
        debounced.cancel = () => {
            if (timer !== null) {
                window.clearTimeout(timer);
                timer = null;
            }
        };
        return debounced;
    }

    function isAbortError(error) {
        return Boolean(error && error.name === 'AbortError');
    }

    function readStoredPageSize(key) {
        try {
            const storage = window.localStorage;
            return storage ? storage.getItem(key) : null;
        } catch (error) {
            return null;
        }
    }

    function writeStoredPageSize(key, value) {
        try {
            const storage = window.localStorage;
            if (storage) storage.setItem(key, String(value));
        } catch (error) {
            return;
        }
    }

    function normalizePageSize(value, pageSizes, fallback) {
        const candidate = String(value);
        for (const size of pageSizes) {
            if (String(size) === candidate) return size;
        }
        return fallback;
    }

    function createTablePagination(options = {}) {
        const root = options.root || document;
        let container = null;
        if (typeof options.container === 'string') {
            container =
                root && typeof root.querySelector === 'function'
                    ? root.querySelector(options.container)
                    : null;
        } else if (options.container && typeof options.container.querySelector === 'function') {
            container = options.container;
        }

        const allowedSizes = [];
        const suppliedSizes = Array.isArray(options.pageSizes) ? options.pageSizes : [10];
        suppliedSizes.forEach((size) => {
            const normalized =
                String(size).toLowerCase() === 'all' ? 'all' : Number(size);
            const valid =
                normalized === 'all' ||
                (Number.isInteger(normalized) && normalized > 0);
            if (
                valid &&
                !allowedSizes.some((existing) => String(existing) === String(normalized))
            ) {
                allowedSizes.push(normalized);
            }
        });
        if (!allowedSizes.length) allowedSizes.push(10);

        const fallbackSize = normalizePageSize(
            options.defaultPageSize ?? 10,
            allowedSizes,
            allowedSizes[0],
        );
        const storageKey =
            typeof options.storageKey === 'string' ? options.storageKey : '';
        const onChange =
            typeof options.onChange === 'function' ? options.onChange : () => {};

        const storedSize = storageKey ? readStoredPageSize(storageKey) : null;
        let pageSize = normalizePageSize(storedSize, allowedSizes, fallbackSize);
        if (
            storageKey &&
            storedSize !== null &&
            String(storedSize) !== String(pageSize)
        ) {
            writeStoredPageSize(storageKey, pageSize);
        }
        let page = 1;
        let total = 0;
        let destroyed = false;
        const cleanups = [];

        const select = container ? container.querySelector('[data-page-size]') : null;
        const summary = container
            ? container.querySelector('[data-pagination-summary]')
            : null;
        const buttons = container
            ? Array.from(container.querySelectorAll('[data-page-action]'))
            : [];

        function getPageCount() {
            if (pageSize === 'all' || total <= 0) return 1;
            return Math.max(1, Math.ceil(total / Number(pageSize)));
        }

        function clampPage() {
            page = Math.min(Math.max(1, Number(page) || 1), getPageCount());
            return page;
        }

        function state() {
            return {
                page,
                pageSize,
                total,
                pageCount: getPageCount(),
            };
        }

        function notify() {
            if (!destroyed) onChange(state());
        }

        function render() {
            if (destroyed || !container) return;
            clampPage();
            const count = getPageCount();
            if (select && select.value !== String(pageSize)) {
                select.value = String(pageSize);
            }
            if (summary) {
                summary.textContent = `第 ${page} / ${count} 页 · 共 ${total} 条`;
            }
            const atFirst = page <= 1 || pageSize === 'all' || count <= 1;
            const atLast = page >= count || pageSize === 'all' || count <= 1;
            buttons.forEach((button) => {
                const action =
                    button.getAttribute('data-page-action') ||
                    (button.dataset && button.dataset.pageAction);
                if (action === 'first' || action === 'prev') {
                    button.disabled = atFirst;
                } else {
                    button.disabled = atLast;
                }
            });
        }

        function setTotal(nextTotal) {
            const numeric = Number(nextTotal);
            total = Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
            clampPage();
            render();
            return total;
        }

        function getSlice(items) {
            const list = Array.isArray(items) ? items : Array.from(items || []);
            setTotal(list.length);
            if (pageSize === 'all') return list.slice();
            const numericSize = Number(pageSize);
            const start = (page - 1) * numericSize;
            return list.slice(start, start + numericSize);
        }

        function setPage(nextPage) {
            const numeric = Number(nextPage);
            const requested = Number.isFinite(numeric) ? Math.trunc(numeric) : 1;
            const next = Math.min(Math.max(1, requested), getPageCount());
            const changed = next !== page;
            page = next;
            render();
            if (changed) notify();
            return page;
        }

        function resetPage() {
            page = 1;
            render();
            return page;
        }

        function setPageSize(nextSize) {
            const normalized = normalizePageSize(nextSize, allowedSizes, pageSize);
            if (String(normalized) === String(pageSize)) return pageSize;
            pageSize = normalized;
            page = 1;
            if (storageKey) writeStoredPageSize(storageKey, pageSize);
            render();
            notify();
            return pageSize;
        }

        function setVisible(visible) {
            if (container) container.hidden = !visible;
        }

        if (select) {
            const handleChange = () => {
                if (!destroyed) setPageSize(select.value);
            };
            select.addEventListener('change', handleChange);
            cleanups.push(() => select.removeEventListener('change', handleChange));
        }

        buttons.forEach((button) => {
            const handleClick = () => {
                if (destroyed || button.disabled) return;
                const action =
                    button.getAttribute('data-page-action') ||
                    (button.dataset && button.dataset.pageAction);
                if (action === 'first') setPage(1);
                else if (action === 'prev') setPage(page - 1);
                else if (action === 'next') setPage(page + 1);
                else if (action === 'last') setPage(getPageCount());
            };
            button.addEventListener('click', handleClick);
            cleanups.push(() => button.removeEventListener('click', handleClick));
        });

        render();

        return {
            setTotal,
            getTotal: () => total,
            getSlice,
            setPage,
            resetPage,
            getPage: () => page,
            setPageSize,
            getPageSize: () => pageSize,
            getPageCount,
            setVisible,
            render,
            destroy() {
                if (destroyed) return;
                destroyed = true;
                cleanups.forEach((cleanup) => cleanup());
                cleanups.length = 0;
            },
        };
    }

    async function api(url, options = {}) {
        const headers = new Headers(options.headers || {});
        headers.set('Accept', 'application/json');
        let body = options.body;
        if (body !== undefined && body !== null && !(body instanceof FormData) && typeof body !== 'string') {
            headers.set('Content-Type', 'application/json');
            body = JSON.stringify(body);
        }

        let response;
        try {
            response = await fetch(url, {
                credentials: 'same-origin',
                ...options,
                headers,
                body,
            });
        } catch (error) {
            if (isAbortError(error)) throw error;
            throw new Error('网络连接失败，请检查服务是否正在运行');
        }

        if (response.redirected && response.url) {
            let finalUrl = null;
            try {
                finalUrl = new URL(response.url, window.location.href);
            } catch (error) {
                finalUrl = null;
            }
            if (finalUrl && isAuthUrl(finalUrl)) {
                if (typeof window.location.assign === 'function') {
                    window.location.assign(finalUrl.href);
                }
                const error = new Error('登录已过期，正在跳转登录页');
                error.name = 'AuthRedirectError';
                error.isAuthRedirect = true;
                throw error;
            }
        }

        const contentType = response.headers.get('content-type') || '';
        let payload = null;
        if (contentType.includes('application/json')) {
            payload = await response.json();
        } else {
            payload = await response.text();
        }

        if (!response.ok) {
            const message =
                (payload && payload.message) ||
                (typeof payload === 'string' && payload.trim()) ||
                `请求失败（HTTP ${response.status}）`;
            const error = new Error(message);
            error.status = response.status;
            error.payload = payload;
            throw error;
        }
        return payload;
    }

    function toast(message, type = 'success') {
        const region = document.getElementById('toast-region');
        if (!region) return;

        const element = document.createElement('div');
        element.className = `toast${type === 'error' ? ' toast--error' : ''}`;
        element.setAttribute('role', type === 'error' ? 'alert' : 'status');
        element.appendChild(createIcon(type === 'error' ? 'icon-alert' : 'icon-check'));
        const text = document.createElement('span');
        text.textContent = message;
        element.appendChild(text);
        region.appendChild(element);

        window.setTimeout(() => {
            element.classList.add('is-leaving');
            window.setTimeout(() => element.remove(), 190);
        }, 3600);
    }

    function confirmAction({ title = '确认操作', message = '', confirmText = '确认', danger = true } = {}) {
        const dialog = document.getElementById('app-confirm');
        if (!dialog || typeof dialog.showModal !== 'function') {
            return Promise.resolve(window.confirm(message));
        }
        if (dialog.open) dialog.close('cancel');

        document.getElementById('app-confirm-title').textContent = title;
        document.getElementById('app-confirm-message').textContent = message;
        const confirmButton = document.getElementById('app-confirm-ok');
        confirmButton.textContent = confirmText;
        confirmButton.className = danger ? 'btn btn-danger' : 'btn btn-primary';

        return new Promise((resolve) => {
            const handleClose = () => {
                dialog.removeEventListener('close', handleClose);
                resolve(dialog.returnValue === 'confirm');
            };
            dialog.returnValue = 'cancel';
            dialog.addEventListener('close', handleClose);
            dialog.showModal();
        });
    }

    function setButtonBusy(button, busy, busyText = '处理中…') {
        if (!button) return;
        if (busy) {
            button.dataset.originalHtml = button.innerHTML;
            button.disabled = true;
            button.textContent = busyText;
        } else {
            button.disabled = false;
            if (button.dataset.originalHtml) {
                button.innerHTML = button.dataset.originalHtml;
                delete button.dataset.originalHtml;
            }
        }
    }

    function initSidebarNotch() {
        const nav = document.getElementById('sidebar-nav');
        if (!nav) return null;
        const notch = nav.querySelector('.nav-notch');
        if (!notch) return null;
        const items = Array.from(nav.querySelectorAll('.nav-item'));
        const settingsGroup = nav.querySelector('[data-settings-nav-group]');
        const settingsTrigger = settingsGroup
            ? nav.querySelector('.nav-item[data-nav="settings"]')
            : null;
        const settingsSubmenu = settingsGroup
            ? nav.querySelector('[data-settings-subnav]')
            : null;
        const settingsLinks = settingsGroup
            ? Array.from(nav.querySelectorAll('[data-settings-section]'))
            : [];
        const settingsSections = ['general', 'scheduler', 'storage', 'media', 'backup'];
        let resizeObserver = null;

        function normalizeSettingsSection(value) {
            const section = String(value ?? '').trim().toLowerCase();
            return settingsSections.includes(section) ? section : 'general';
        }

        const place = (item, immediate = false) => {
            if (!item) return;
            if (immediate) notch.style.transition = 'none';
            notch.style.transform = `translateY(${item.offsetTop}px)`;
            notch.style.height = `${item.offsetHeight}px`;
            if (immediate) {
                void notch.offsetHeight;
                notch.style.transition = '';
            }
        };

        const setActive = (name, immediate = false) => {
            const target = items.find((item) => item.dataset.nav === name);
            if (!target) return false;
            items.forEach((item) => {
                const isActive = item === target;
                item.classList.toggle('is-active', isActive);
                if (isActive) item.setAttribute('aria-current', 'page');
                else item.removeAttribute('aria-current');
            });
            place(target, immediate);
            return true;
        };

        const setSettingsExpanded = (expanded, immediate = false) => {
            if (!settingsGroup) return;
            const nextExpanded = Boolean(expanded);
            settingsGroup.classList.toggle('is-expanded', nextExpanded);
            if (settingsTrigger) {
                settingsTrigger.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');
            }
            if (settingsSubmenu) {
                settingsSubmenu.setAttribute('aria-hidden', nextExpanded ? 'false' : 'true');
            }
            settingsLinks.forEach((link) => {
                if (nextExpanded) link.removeAttribute('tabindex');
                else link.setAttribute('tabindex', '-1');
            });
            if (immediate) sync(true);
        };

        const setSettingsSection = (section, immediate = false) => {
            if (!settingsGroup) return;
            const normalized =
                section === null || section === undefined || section === ''
                    ? ''
                    : normalizeSettingsSection(section);
            settingsLinks.forEach((link) => {
                const name =
                    (link.dataset && link.dataset.settingsSection) ||
                    link.getAttribute('data-settings-section') ||
                    '';
                const isActive = normalized !== '' && name === normalized;
                link.classList.toggle('is-active', isActive);
                if (isActive) link.setAttribute('aria-current', 'page');
                else link.removeAttribute('aria-current');
            });
            if (immediate) sync(true);
        };

        const sync = (immediate = false) => {
            const active = nav.querySelector('.nav-item.is-active');
            if (active) place(active, immediate);
        };

        const syncUrl = (url, immediate = false) => {
            const name = pageNameForUrl(url);
            if (!name) return false;
            setActive(name, immediate);
            if (name === 'settings') {
                setSettingsSection(url.searchParams.get('section') || 'general', immediate);
                setSettingsExpanded(true, immediate);
            } else {
                setSettingsSection('', immediate);
                setSettingsExpanded(false, immediate);
            }
            sync(immediate);
            return true;
        };

        window.addEventListener('resize', debounce(() => sync(true), 120));
        if (settingsSubmenu) {
            settingsSubmenu.addEventListener('transitionend', debounce(() => sync(true), 20));
        }
        if (settingsTrigger && settingsGroup) {
            settingsTrigger.addEventListener('click', (event) => {
                const currentUrl = new URL(window.location.href);
                if (pageNameForUrl(currentUrl) !== 'settings') return;
                const compactViewport =
                    typeof window.matchMedia === 'function' &&
                    window.matchMedia('(max-width: 960px)').matches;
                if (compactViewport) return;
                event.preventDefault();
                event.stopPropagation();
                const expanded = settingsGroup.classList.contains('is-expanded');
                setSettingsExpanded(!expanded, false);
                if (typeof window.requestAnimationFrame === 'function') {
                    window.requestAnimationFrame(() => sync(true));
                } else {
                    window.setTimeout(() => sync(true), 0);
                }
            });
        }

        const ResizeObserverConstructor =
            window.ResizeObserver ||
            (typeof ResizeObserver === 'function' ? ResizeObserver : null);
        if (ResizeObserverConstructor) {
            resizeObserver = new ResizeObserverConstructor(() => sync(true));
            resizeObserver.observe(nav);
            if (settingsGroup) resizeObserver.observe(settingsGroup);
        }

        place(nav.querySelector('.nav-item.is-active'), true);
        notch.classList.add('is-ready');
        return {
            setActive,
            setSettingsExpanded,
            setSettingsSection,
            sync,
            syncUrl,
            destroy() {
                if (resizeObserver) resizeObserver.disconnect();
            },
        };
    }

    function initDialogs() {
        document.addEventListener('click', (event) => {
            const target =
                event.target && typeof event.target.closest === 'function' ? event.target : null;
            if (!target) return;

            const closeButton = target.closest('[data-dialog-close]');
            if (closeButton) {
                const dialog = closeButton.closest('dialog');
                if (dialog) dialog.close('cancel');
                return;
            }

            if (target instanceof HTMLDialogElement) {
                const bounds = target.getBoundingClientRect();
                const outside =
                    event.clientX < bounds.left ||
                    event.clientX > bounds.right ||
                    event.clientY < bounds.top ||
                    event.clientY > bounds.bottom;
                if (outside) target.close('cancel');
            }

            const flashClose = target.closest('[data-dismiss-flash]');
            if (flashClose) {
                const flash = flashClose.closest('.flash');
                if (flash) flash.remove();
            }
        });
    }

    class FolderDialog {
        constructor(prefix, options = {}) {
            this.prefix = prefix;
            this.onSaved = options.onSaved || (() => {});
            this.controller = new AbortController();
            this.destroyed = false;
            this.focusTimer = null;
            this.pickerController = null;
            this.picker = null;
            this.pickerDialog = null;
            this.pickerPath = '/';
            this.pickerParent = null;
            this.pickerBreadcrumbs = [];
            this.pickerDirs = [];
            this.pickerSelectedPath = '';
            this.pickerRequestPath = '/';
            this.pickerLoading = false;
            this.pickerError = '';
            this._handleSubmit = (event) => this.submit(event);
            this._handleClose = () => {
                this.editingFolder = null;
                if (this.aliasInput) this.aliasInput.value = '';
                this.closePicker('cancel');
                this.cancelPickerRequest();
            };
            this._handleFolderTrigger = () => this.openPicker();
            this._handleFolderTriggerKeydown = (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                this.openPicker();
            };
            this._handlePickerClose = () => {
                this.cancelPickerRequest();
                this.updatePickerButtons(false);
            };

            const container = options.root || document;
            this.dialog = container.querySelector(`#${prefix}-folder-dialog`);
            this.form = container.querySelector(`#${prefix}-folder-form`);
            if (!this.dialog || !this.form) return;

            this.title = container.querySelector(`#${prefix}-folder-title`);
            this.folderInput = container.querySelector(`#${prefix}-folder`);
            this.aliasInput = container.querySelector(`#${prefix}-alias`);
            this.enabledInput = container.querySelector(`#${prefix}-enabled`);
            this.intervalInput = container.querySelector(`#${prefix}-interval`);
            this.offsetInput = container.querySelector(`#${prefix}-offset`);
            this.blacklistInput = container.querySelector(`#${prefix}-blacklist`);
            this.strategyInput = container.querySelector(`#${prefix}-strategy`);
            this.strategyField = this.form.querySelector('[data-strategy-field]');
            this.errorElement = container.querySelector(`#${prefix}-folder-error`);
            this.submitButton = container.querySelector(`#${prefix}-folder-submit`);
            this.editingFolder = null;

            this.pickerDialog = container.querySelector(
                `#${prefix}-folder-picker-dialog`,
            );
            this.picker = this.pickerDialog
                ? this.pickerDialog.querySelector('[data-folder-picker]')
                : null;
            if (this.picker) {
                this.pickerBreadcrumbsElement = this.picker.querySelector(
                    '[data-picker-breadcrumbs]',
                );
                this.pickerList = this.picker.querySelector('[data-picker-list]');
                this.pickerErrorElement = this.picker.querySelector('[data-picker-error]');
                this.pickerErrorText = this.picker.querySelector('[data-picker-error-text]');
                this.pickerFilter = this.picker.querySelector('[data-picker-filter]');
                this.pickerUp = this.picker.querySelector('[data-picker-action="up"]');
                this.pickerSelectCurrent = this.picker.querySelector(
                    '[data-picker-action="select-current"]',
                );
                this.pickerRefresh = this.picker.querySelector('[data-picker-action="refresh"]');
                this.pickerConfirm = this.picker.querySelector(
                    '[data-picker-action="confirm"]',
                );
                this.pickerCancel = this.picker.querySelector(
                    '[data-picker-action="cancel"]',
                );
                this.pickerSelection = this.picker.querySelector(
                    '[data-picker-selection]',
                );
                this._handlePickerClick = (event) => this.handlePickerClick(event);
                this._handlePickerDoubleClick = (event) =>
                    this.handlePickerDoubleClick(event);
                this._handlePickerKeydown = (event) => this.handlePickerKeydown(event);
                this._handlePickerFilter = () => this.renderPickerList();
                this.picker.addEventListener('click', this._handlePickerClick);
                this.picker.addEventListener('dblclick', this._handlePickerDoubleClick);
                this.picker.addEventListener('keydown', this._handlePickerKeydown);
                if (this.pickerFilter) {
                    this.pickerFilter.addEventListener('input', this._handlePickerFilter);
                }
            }

            if (this.folderInput) {
                this.folderInput.addEventListener('click', this._handleFolderTrigger);
                this.folderInput.addEventListener('keydown', this._handleFolderTriggerKeydown);
            }
            this.form.addEventListener('submit', this._handleSubmit);
            this.dialog.addEventListener('close', this._handleClose);
            if (this.pickerDialog) {
                this.pickerDialog.addEventListener('close', this._handlePickerClose);
            }
        }

        reset() {
            if (this.pickerDialog && this.pickerDialog.open) {
                this.pickerDialog.close('cancel');
            }
            this.form.reset();
            this.enabledInput.checked = true;
            this.folderInput.value = '';
            if (this.aliasInput) this.aliasInput.value = '';
            this.errorElement.hidden = true;
            this.errorElement.textContent = '';
            this.folderInput.readOnly = true;
            if (this.strategyField) this.strategyField.hidden = false;
            this.resetPickerState();
        }

        focusFolderInput() {
            window.clearTimeout(this.focusTimer);
            this.focusTimer = window.setTimeout(() => {
                if (!this.destroyed) this.folderInput.focus();
            }, 50);
        }

        openCreate(folder = '') {
            if (!this.dialog || this.destroyed) return;
            this.reset();
            this.editingFolder = null;
            this.title.textContent = '添加监控目录';
            const targetPath = String(folder || '').trim();
            if (targetPath) this.folderInput.value = targetPath;
            this.dialog.showModal();
            this.focusFolderInput();
        }

        openEdit(record) {
            if (!this.dialog || this.destroyed) return;
            this.reset();
            this.editingFolder = record.name;
            this.title.textContent = '编辑监控目录';
            this.folderInput.value = record.name;
            if (this.aliasInput) this.aliasInput.value = record.alias || '';
            this.enabledInput.checked = Boolean(record.enabled);
            this.intervalInput.value = record.interval;
            this.offsetInput.value = record.offset;
            this.blacklistInput.value = record.blacklist || '';
            if (this.strategyField) this.strategyField.hidden = true;
            this.dialog.showModal();
            this.focusFolderInput();
        }

        openPicker() {
            if (!this.pickerDialog || this.destroyed) return;
            if (this.pickerDialog.open) return;
            const targetPath = this.folderInput.value.trim();
            this.resetPickerState();
            this.pickerDialog.showModal();
            this.loadPickerPath(targetPath || '/', {
                selectTarget: Boolean(targetPath),
            });
        }

        closePicker(returnValue = 'cancel') {
            this.cancelPickerRequest();
            if (this.pickerDialog && this.pickerDialog.open) {
                this.pickerDialog.close(returnValue);
                return;
            }
            this.updatePickerButtons(false);
        }

        confirmPicker() {
            const selected = this.pickerSelectedPath.trim();
            if (!selected) return;
            this.folderInput.value = selected;
            this.errorElement.hidden = true;
            this.errorElement.textContent = '';
            this.closePicker('confirm');
        }

        cancelPickerRequest() {
            if (this.pickerController) {
                this.pickerController.abort();
                this.pickerController = null;
            }
            this.pickerLoading = false;
        }

        resetPickerState() {
            this.cancelPickerRequest();
            this.pickerPath = '/';
            this.pickerParent = null;
            this.pickerBreadcrumbs = [];
            this.pickerDirs = [];
            this.pickerSelectedPath = '';
            this.pickerRequestPath = '/';
            this.pickerLoading = false;
            this.pickerError = '';
            if (this.pickerFilter) this.pickerFilter.value = '';
            if (this.pickerBreadcrumbsElement) this.pickerBreadcrumbsElement.innerHTML = '';
            if (this.pickerList) {
                this.pickerList.innerHTML = `
                    <div class="folder-picker__state">
                        <span class="spinner"></span>
                        <span>正在加载目录…</span>
                    </div>
                `;
            }
            if (this.pickerErrorElement) this.pickerErrorElement.hidden = true;
            if (this.pickerErrorText) this.pickerErrorText.textContent = '';
            this.updatePickerButtons(true);
        }

        updatePickerButtons(busy = this.pickerLoading) {
            if (this.pickerUp) {
                this.pickerUp.disabled = busy || !this.pickerParent;
            }
            if (this.pickerSelectCurrent) {
                this.pickerSelectCurrent.disabled = busy || !this.pickerPath;
            }
            if (this.pickerRefresh) {
                this.pickerRefresh.disabled = busy;
            }
            if (this.pickerConfirm) {
                this.pickerConfirm.disabled = busy || !this.pickerSelectedPath;
            }
            if (this.pickerSelection) {
                this.pickerSelection.textContent = this.pickerSelectedPath
                    ? this.pickerSelectedPath
                    : '尚未选择';
            }
        }

        renderPickerLoading() {
            if (!this.picker) return;
            if (this.pickerBreadcrumbsElement) this.pickerBreadcrumbsElement.innerHTML = '';
            if (this.pickerList) {
                this.pickerList.innerHTML = `
                    <div class="folder-picker__state">
                        <span class="spinner"></span>
                        <span>正在加载目录…</span>
                    </div>
                `;
            }
            if (this.pickerErrorElement) this.pickerErrorElement.hidden = true;
            if (this.pickerErrorText) this.pickerErrorText.textContent = '';
            this.updatePickerButtons(true);
        }

        renderPickerBreadcrumbs() {
            if (!this.pickerBreadcrumbsElement) return;
            this.pickerBreadcrumbsElement.innerHTML = this.pickerBreadcrumbs
                .map((crumb, index) => {
                    const name = escapeHtml(crumb.name);
                    const path = escapeHtml(crumb.path);
                    const current = index === this.pickerBreadcrumbs.length - 1
                        ? ' aria-current="page"'
                        : '';
                    const selected = crumb.path === this.pickerSelectedPath
                        ? ' is-selected'
                        : '';
                    const button = `
                        <button type="button" class="folder-picker__crumb${selected}"
                            data-picker-action="breadcrumb" data-path="${path}"${current}>
                            ${name}
                        </button>
                    `;
                    return index
                        ? `<span class="folder-picker__sep" aria-hidden="true">/</span>${button}`
                        : button;
                })
                .join('');
        }

        renderPickerList() {
            if (!this.pickerList || this.pickerLoading) return;
            if (!this.pickerDirs.length) {
                this.pickerList.innerHTML = `
                    <div class="folder-picker__state">
                        当前目录下无子目录，可直接点击上方“选择当前目录”
                    </div>
                `;
                return;
            }
            const query = this.pickerFilter
                ? this.pickerFilter.value.trim().toLowerCase()
                : '';
            const dirs = this.pickerDirs.filter(
                (dir) => !query || String(dir.name || '').toLowerCase().includes(query),
            );
            if (!dirs.length) {
                this.pickerList.innerHTML = `
                    <div class="folder-picker__state">没有匹配的子目录</div>
                `;
                return;
            }
            this.pickerList.innerHTML = dirs
                .map((dir) => {
                    const name = escapeHtml(dir.name);
                    const path = escapeHtml(dir.path);
                    const selected = this.pickerSelectedPath === dir.path;
                    return `
                        <div class="folder-picker__item${selected ? ' is-selected' : ''}"
                            role="option" tabindex="0" aria-selected="${selected ? 'true' : 'false'}"
                            data-picker-item data-path="${path}">
                            <span class="folder-picker__item-icon" aria-hidden="true">
                                <svg class="icon"><use href="#icon-folder"></use></svg>
                            </span>
                            <span class="folder-picker__item-name" title="${name}">${name}</span>
                            <button type="button" class="folder-picker__enter"
                                data-picker-action="enter" aria-label="进入 ${name}">进入</button>
                        </div>
                    `;
                })
                .join('');
        }

        renderPicker() {
            if (!this.picker) return;
            this.renderPickerBreadcrumbs();
            this.renderPickerList();
            if (this.pickerErrorElement) this.pickerErrorElement.hidden = true;
            if (this.pickerErrorText) this.pickerErrorText.textContent = '';
            this.updatePickerButtons(false);
        }

        renderPickerError() {
            if (!this.picker) return;
            if (this.pickerBreadcrumbsElement) this.pickerBreadcrumbsElement.innerHTML = '';
            if (this.pickerList) {
                this.pickerList.innerHTML = `
                    <div class="folder-picker__state">目录加载失败，请重试</div>
                `;
            }
            if (this.pickerErrorText) {
                this.pickerErrorText.textContent = this.pickerError || '目录加载失败，请稍后重试';
            }
            if (this.pickerErrorElement) this.pickerErrorElement.hidden = false;
            this.updatePickerButtons(false);
        }

        async loadPickerPath(path, options = {}) {
            if (!this.picker || this.destroyed) return;
            const requestedPath = String(path || '/').trim() || '/';
            const {
                selectTarget = false,
                preserveFilter = false,
                preserveSelection = false,
            } = options;
            if (this.pickerController) this.pickerController.abort();
            const controller = new AbortController();
            this.pickerController = controller;
            this.pickerRequestPath = requestedPath;
            this.pickerPath = requestedPath;
            this.pickerParent = null;
            this.pickerBreadcrumbs = [];
            this.pickerDirs = [];
            if (!preserveSelection) this.pickerSelectedPath = '';
            this.pickerLoading = true;
            this.pickerError = '';
            if (!preserveFilter && this.pickerFilter) {
                this.pickerFilter.value = '';
            }
            this.renderPickerLoading();

            try {
                const result = await api(
                    `/monitor/dirs/?path=${encodeURIComponent(requestedPath)}`,
                    { signal: controller.signal },
                );
                if (this.destroyed || this.pickerController !== controller) return;
                if (!result || result.status !== 'success' || !result.data) {
                    throw new Error('目录数据格式无效');
                }
                const data = result.data;
                this.pickerPath = data.path || requestedPath;
                this.pickerParent = data.parent || null;
                this.pickerBreadcrumbs = Array.isArray(data.breadcrumbs)
                    ? data.breadcrumbs
                    : [];
                this.pickerDirs = Array.isArray(data.dirs) ? data.dirs : [];
                this.pickerLoading = false;
                this.renderPicker();
                if (selectTarget) {
                    this.selectPickerPath(this.pickerPath);
                } else {
                    this.updatePickerButtons(false);
                }
            } catch (error) {
                if (
                    isAbortError(error) ||
                    this.destroyed ||
                    this.pickerController !== controller ||
                    error.isAuthRedirect
                ) {
                    return;
                }
                this.pickerError = error.message || '目录加载失败，请稍后重试';
                this.pickerLoading = false;
                this.renderPickerError();
            } finally {
                if (this.pickerController === controller) {
                    this.pickerController = null;
                    this.pickerLoading = false;
                }
            }
        }

        selectPickerPath(path) {
            const selected = String(path || '').trim();
            if (!selected) return;
            this.pickerSelectedPath = selected;
            this.renderPickerBreadcrumbs();
            this.updatePickerButtons(false);
            const items = this.pickerList
                ? Array.from(this.pickerList.querySelectorAll('[data-picker-item]'))
                : [];
            if (!items.length) {
                this.renderPickerList();
                return;
            }
            items.forEach((item) => {
                const itemPath =
                    (item.dataset && item.dataset.path) ||
                    (typeof item.getAttribute === 'function'
                        ? item.getAttribute('data-path')
                        : '');
                const isSelected = itemPath === selected;
                if (item.classList && typeof item.classList.toggle === 'function') {
                    item.classList.toggle('is-selected', isSelected);
                }
                if (typeof item.setAttribute === 'function') {
                    item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
                }
            });
        }

        handlePickerClick(event) {
            const target =
                event.target && typeof event.target.closest === 'function' ? event.target : null;
            if (!target) return;
            const actionElement = target.closest('[data-picker-action]');
            if (actionElement) {
                const action =
                    actionElement.dataset.pickerAction ||
                    actionElement.getAttribute('data-picker-action');
                if (action === 'up') {
                    if (this.pickerParent) {
                        this.loadPickerPath(this.pickerParent);
                    }
                    return;
                }
                if (action === 'select-current') {
                    this.selectPickerPath(this.pickerPath);
                    return;
                }
                if (action === 'refresh') {
                    this.loadPickerPath(this.pickerPath, {
                        preserveFilter: true,
                        preserveSelection: true,
                    });
                    return;
                }
                if (action === 'retry') {
                    this.loadPickerPath(this.pickerRequestPath || this.pickerPath, {
                        preserveFilter: true,
                        preserveSelection: true,
                    });
                    return;
                }
                if (action === 'breadcrumb') {
                    const path =
                        actionElement.dataset.path || actionElement.getAttribute('data-path');
                    if (path) this.loadPickerPath(path);
                    return;
                }
                if (action === 'enter') {
                    const item = actionElement.closest('[data-picker-item]');
                    const path = item
                        ? item.dataset.path || item.getAttribute('data-path')
                        : '';
                    if (path) this.loadPickerPath(path);
                    return;
                }
                if (action === 'confirm') {
                    this.confirmPicker();
                    return;
                }
                if (action === 'cancel') {
                    this.closePicker('cancel');
                    return;
                }
            }
            const item = target.closest('[data-picker-item]');
            if (item) {
                const path = item.dataset.path || item.getAttribute('data-path');
                if (path) this.selectPickerPath(path);
            }
        }

        handlePickerDoubleClick(event) {
            const target =
                event.target && typeof event.target.closest === 'function' ? event.target : null;
            if (!target || target.closest('[data-picker-action="enter"]')) return;
            const item = target.closest('[data-picker-item]');
            if (!item) return;
            const path = item.dataset.path || item.getAttribute('data-path');
            if (path) this.loadPickerPath(path);
        }

        handlePickerKeydown(event) {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const target =
                event.target && typeof event.target.closest === 'function' ? event.target : null;
            if (!target || target.closest('input, button')) return;
            const item = target.closest('[data-picker-item]');
            if (!item) return;
            event.preventDefault();
            const path = item.dataset.path || item.getAttribute('data-path');
            if (path) this.selectPickerPath(path);
        }

        showError(message) {
            this.errorElement.textContent = message;
            this.errorElement.hidden = false;
        }

        async submit(event) {
            event.preventDefault();
            const folder = this.folderInput.value.trim();
            if (!folder) {
                this.showError('请先点击监控目录输入框，在目录选择窗口中选择监控目录');
                return;
            }
            if (this.destroyed || !this.form.reportValidity()) return;
            const payload = {
                folder: this.editingFolder || folder,
                alias: this.aliasInput ? this.aliasInput.value.trim() : '',
                enabled: this.enabledInput.checked,
                interval: this.intervalInput.value.trim(),
                offset: this.offsetInput.value.trim(),
                blacklist: this.blacklistInput.value.trim(),
                mtime_update_strategy: this.strategyInput ? this.strategyInput.value : 'disabled',
            };
            let url = '/monitor/add/';
            let method = 'POST';
            if (this.editingFolder) {
                payload.new_folder = folder;
                url = '/monitor/edit/';
                method = 'PUT';
            }

            this.errorElement.hidden = true;
            setButtonBusy(this.submitButton, true, '保存中…');
            try {
                const result = await api(url, {
                    method,
                    body: payload,
                    signal: this.controller.signal,
                });
                if (this.destroyed) return;
                toast(result.message || '保存成功');
                this.dialog.close('saved');
                this.onSaved(result);
            } catch (error) {
                if (this.destroyed || isAbortError(error)) return;
                this.showError(error.message);
            } finally {
                if (!this.destroyed) setButtonBusy(this.submitButton, false);
            }
        }

        destroy() {
            if (this.destroyed) return;
            this.destroyed = true;
            window.clearTimeout(this.focusTimer);
            this.cancelPickerRequest();
            this.controller.abort();
            if (this.folderInput) {
                this.folderInput.removeEventListener('click', this._handleFolderTrigger);
                this.folderInput.removeEventListener(
                    'keydown',
                    this._handleFolderTriggerKeydown,
                );
            }
            if (this.picker) {
                this.picker.removeEventListener('click', this._handlePickerClick);
                this.picker.removeEventListener('dblclick', this._handlePickerDoubleClick);
                this.picker.removeEventListener('keydown', this._handlePickerKeydown);
                if (this.pickerFilter) {
                    this.pickerFilter.removeEventListener('input', this._handlePickerFilter);
                }
            }
            if (this.pickerDialog) {
                this.pickerDialog.removeEventListener('close', this._handlePickerClose);
                if (this.pickerDialog.open) this.pickerDialog.close('cancel');
            }
            if (this.form) this.form.removeEventListener('submit', this._handleSubmit);
            if (this.dialog) {
                this.dialog.removeEventListener('close', this._handleClose);
                if (this.dialog.open) this.dialog.close('cancel');
            }
        }
    }

    function registerPage(name, lifecycle) {
        if (!name || !lifecycle || typeof lifecycle.mount !== 'function') return;
        pageRegistry.set(name, {
            mount: lifecycle.mount,
            unmount: typeof lifecycle.unmount === 'function' ? lifecycle.unmount : () => {},
        });
    }

    function unmountCurrentPage() {
        if (!activePage) return;
        const current = activePage;
        activePage = null;
        try {
            current.lifecycle.unmount();
        } catch (error) {
            console.error('页面卸载失败', error);
        }
    }

    function mountPage(root = document.querySelector('.main-panel')) {
        if (!root) return;
        unmountCurrentPage();
        const name =
            root.dataset.page ||
            (document.body && document.body.dataset.page) ||
            pageNameForUrl(new URL(window.location.href));
        const lifecycle = pageRegistry.get(name);
        if (!lifecycle) return;
        activePage = { name, lifecycle };
        try {
            lifecycle.mount(root);
        } catch (error) {
            console.error('页面初始化失败', error);
            toast('页面初始化失败，请刷新重试', 'error');
        }
    }

    function normalizedPath(url) {
        const path = url.pathname.replace(/\/+$/, '');
        return path || '/';
    }

    function isAuthUrl(url) {
        const path = normalizedPath(url);
        if (path === '/auth' || path.startsWith('/auth/')) return true;
        return path === '/' && url.searchParams.get('page') === 'login';
    }

    function isDownloadUrl(url) {
        const path = normalizedPath(url);
        return path === '/logs/download' || path.startsWith('/logs/download/');
    }

    function pageNameForUrl(url) {
        const path = normalizedPath(url);
        if (path === '/') {
            const page = url.searchParams.get('page') || 'monitor';
            return ['monitor', 'files', 'logs', 'settings'].includes(page) ? page : null;
        }
        if (path === '/files' || path.startsWith('/files/')) return 'files';
        if (path === '/logs') return 'logs';
        return null;
    }

    function isPjaxPageUrl(url) {
        if (!url || url.origin !== window.location.origin) return false;
        if (isAuthUrl(url) || isDownloadUrl(url)) return false;
        return pageNameForUrl(url) !== null;
    }

    function currentPageName() {
        const main = document.querySelector('.main-panel');
        if (main && main.dataset.page) return main.dataset.page;
        if (document.body && document.body.dataset.page) return document.body.dataset.page;
        return pageNameForUrl(new URL(window.location.href));
    }

    function isEligibleLink(link, event = null) {
        if (!link || typeof link.getAttribute !== 'function') return false;
        if (event) {
            if (event.defaultPrevented) return false;
            if (event.button !== undefined && event.button !== 0) return false;
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
        }

        const rawHref = link.getAttribute('href');
        if (!rawHref || rawHref.startsWith('#')) return false;
        if (link.hasAttribute('download') || link.hasAttribute('data-no-pjax')) return false;
        if (link.hasAttribute('target') && String(link.target || '').trim() !== '') return false;

        let url;
        try {
            url = new URL(link.href || rawHref, window.location.href);
        } catch (error) {
            return false;
        }
        if (!isPjaxPageUrl(url)) return false;
        if (
            url.hash &&
            url.pathname === window.location.pathname &&
            url.search === window.location.search
        ) {
            return false;
        }
        return true;
    }

    function closeMobileSidebar() {
        const sidebar = document.querySelector('.sidebar');
        if (!sidebar) return;
        sidebar.classList.remove('is-open');
        document.body.classList.remove('sidebar-open');
        const toggle = document.querySelector('[data-sidebar-toggle]');
        if (toggle) toggle.setAttribute('aria-expanded', 'false');
    }

    function closePageDialogs() {
        document.querySelectorAll('dialog[open]').forEach((dialog) => {
            if (dialog.id === 'app-confirm' || dialog.closest('.main-panel')) {
                dialog.close('cancel');
            }
        });
    }

    function saveScrollPosition() {
        try {
            history.replaceState(
                { ...(history.state || {}), pjaxScroll: window.scrollY },
                '',
                window.location.href,
            );
        } catch (error) {
            // History state is optional; navigation continues without it.
        }
    }

    function scrollToTarget(url) {
        if (url.hash) {
            try {
                const target = document.getElementById(decodeURIComponent(url.hash.slice(1)));
                if (target) {
                    target.scrollIntoView({ block: 'start' });
                    return;
                }
            } catch (error) {
                // Fall back to the top when a fragment cannot be decoded.
            }
        }
        window.scrollTo(0, 0);
    }

    function startProgress() {
        progressElement = document.getElementById('pjax-progress');
        window.clearTimeout(progressTimer);
        progressTimer = window.setTimeout(() => {
            if (!navigationController) return;
            if (progressElement) {
                progressElement.classList.add('is-loading');
                progressElement.setAttribute('aria-hidden', 'false');
            }
            busyElement = document.querySelector('.main-panel');
            if (busyElement) busyElement.setAttribute('aria-busy', 'true');
        }, PJAX_PROGRESS_DELAY);
    }

    function stopProgress() {
        window.clearTimeout(progressTimer);
        progressTimer = null;
        if (progressElement) {
            progressElement.classList.remove('is-loading');
            progressElement.setAttribute('aria-hidden', 'true');
        }
        if (busyElement) busyElement.removeAttribute('aria-busy');
        busyElement = null;
    }

    class NavigationError extends Error {
        constructor(message, status) {
            super(message);
            this.name = 'NavigationError';
            this.status = status;
        }
    }

    function navigationErrorMessage(status) {
        if (status === 404) return '目标页面不存在（404）';
        if (status === 502) return '上游存储服务请求失败（502），请稍后重试';
        if (status === 504) return '上游存储服务响应超时（504），请稍后重试';
        if (status === 401) return '登录已过期，请重新登录';
        if (status >= 500) return `服务器暂时不可用（${status}），请稍后重试`;
        return `页面加载失败（HTTP ${status}），请稍后重试`;
    }

    function syncSidebarForUrl(url, immediate = false) {
        const name = pageNameForUrl(url);
        if (!name || !sidebarController) return;
        if (typeof sidebarController.syncUrl === 'function') {
            sidebarController.syncUrl(url, immediate);
        } else {
            sidebarController.setActive(name, immediate);
        }
    }

    async function navigate(url, options = {}) {
        const {
            pushHistory = true,
            force = false,
            scrollY = null,
            optimisticPage = null,
            previousPage = null,
        } = options;

        let targetUrl;
        try {
            targetUrl = new URL(url, window.location.href);
        } catch (error) {
            window.location.assign(url);
            return false;
        }

        if (!pjaxEnabled) {
            window.location.assign(targetUrl.href);
            return false;
        }
        if (!isPjaxPageUrl(targetUrl)) {
            window.location.assign(targetUrl.href);
            return false;
        }
        if (!force && targetUrl.href === window.location.href) return true;

        const sequence = ++navigationSequence;
        if (navigationController) navigationController.abort();
        const controller = new AbortController();
        navigationController = controller;
        startProgress();

        try {
            const response = await fetch(targetUrl.href, {
                credentials: 'same-origin',
                headers: { Accept: 'text/html,application/xhtml+xml' },
                cache: 'no-store',
                signal: controller.signal,
            });
            if (sequence !== navigationSequence) return false;

            let finalUrl;
            try {
                finalUrl = new URL(response.url || targetUrl.href, window.location.href);
            } catch (error) {
                finalUrl = targetUrl;
            }
            if (
                !finalUrl.hash &&
                targetUrl.hash &&
                finalUrl.search === targetUrl.search &&
                finalUrl.pathname.replace(/\/+$/, '') ===
                    targetUrl.pathname.replace(/\/+$/, '')
            ) {
                finalUrl.hash = targetUrl.hash;
            }
            const redirectedToLogin = response.redirected && isAuthUrl(finalUrl);
            if (redirectedToLogin || isAuthUrl(finalUrl)) {
                window.location.assign(finalUrl.href);
                return false;
            }
            if (response.status === 401) {
                window.location.assign('/auth/login/');
                return false;
            }
            if (!isPjaxPageUrl(finalUrl)) {
                window.location.assign(finalUrl.href);
                return false;
            }
            if (!response.ok) {
                throw new NavigationError(
                    navigationErrorMessage(response.status),
                    response.status,
                );
            }

            const contentType = response.headers.get('content-type') || '';
            if (!contentType.includes('text/html')) {
                window.location.assign(finalUrl.href);
                return false;
            }

            const html = await response.text();
            if (sequence !== navigationSequence) return false;
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const newMain =
                doc.querySelector('.main-panel[data-page]') || doc.querySelector('.main-panel');
            if (!newMain || doc.querySelector('.app-frame--auth')) {
                window.location.assign(finalUrl.href);
                return false;
            }

            const currentMain = document.querySelector('.main-panel');
            if (!currentMain) {
                window.location.assign(finalUrl.href);
                return false;
            }

            if (pushHistory && finalUrl.href !== window.location.href) {
                saveScrollPosition();
                history.pushState({ pjaxScroll: 0 }, '', finalUrl.href);
            } else if (!pushHistory && finalUrl.href !== window.location.href) {
                history.replaceState(
                    { ...(history.state || {}), pjaxScroll: scrollY ?? window.scrollY },
                    '',
                    finalUrl.href,
                );
            }

            unmountCurrentPage();
            closePageDialogs();
            const importedMain = document.importNode(newMain, true);
            currentMain.replaceWith(importedMain);
            document.title = doc.title || document.title;
            document.body.dataset.page =
                importedMain.dataset.page || pageNameForUrl(finalUrl) || '';
            syncSidebarForUrl(finalUrl, false);
            mountPage(importedMain);
            renderedUrl = finalUrl;

            if (scrollY !== null) window.scrollTo(0, scrollY);
            else scrollToTarget(finalUrl);
            return true;
        } catch (error) {
            if (isAbortError(error) || sequence !== navigationSequence) return false;
            if (optimisticPage && previousPage && sidebarController) {
                if (typeof sidebarController.syncUrl === 'function') {
                    sidebarController.syncUrl(new URL(window.location.href), true);
                } else {
                    sidebarController.setActive(previousPage, true);
                }
            }
            const message =
                error instanceof NavigationError
                    ? error.message
                    : '网络连接失败，请稍后重试';
            toast(message, 'error');
            return false;
        } finally {
            if (sequence === navigationSequence) {
                navigationController = null;
                stopProgress();
            }
        }
    }

    function handlePjaxClick(event) {
        if (!pjaxEnabled || event.defaultPrevented) return;
        const target =
            event.target && typeof event.target.closest === 'function' ? event.target : null;
        const link = target ? target.closest('a[href]') : null;
        if (!isEligibleLink(link, event)) return;

        const url = new URL(link.href, window.location.href);
        const previousPage = currentPageName();
        const targetPage = pageNameForUrl(url);
        if (targetPage && sidebarController) {
            syncSidebarForUrl(url, false);
        }
        closeMobileSidebar();
        if (url.href === window.location.href) {
            event.preventDefault();
            return;
        }

        event.preventDefault();
        navigate(url.href, {
            pushHistory: true,
            optimisticPage: targetPage,
            previousPage,
        });
    }

    function handlePopState(event) {
        if (!pjaxEnabled) return;
        const currentUrl = new URL(window.location.href);
        if (
            renderedUrl &&
            currentUrl.origin === renderedUrl.origin &&
            currentUrl.pathname === renderedUrl.pathname &&
            currentUrl.search === renderedUrl.search
        ) {
            renderedUrl = currentUrl;
            scrollToTarget(currentUrl);
            return;
        }
        const scrollY =
            event.state && typeof event.state.pjaxScroll === 'number'
                ? event.state.pjaxScroll
                : 0;
        navigate(window.location.href, {
            pushHistory: false,
            force: true,
            scrollY,
        });
    }

    function initPjax() {
        if (pjaxEnabled) return;
        pjaxEnabled = true;
        if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
        document.addEventListener('click', handlePjaxClick);
        window.addEventListener('popstate', handlePopState);
    }

    function reloadCurrentPage() {
        if (!pjaxEnabled) {
            window.location.reload();
            return Promise.resolve(false);
        }
        return navigate(window.location.href, {
            pushHistory: false,
            force: true,
            scrollY: window.scrollY,
        });
    }

    function initShell() {
        if (shellInitialized) return;
        shellInitialized = true;
        initDialogs();
        sidebarController = initSidebarNotch();
        renderedUrl = new URL(window.location.href);
        syncSidebarForUrl(renderedUrl, true);
        if (
            document.body &&
            !document.body.classList.contains('auth-page') &&
            !document.querySelector('.app-frame--auth')
        ) {
            initPjax();
        }
        mountPage();
    }

    window.App = {
        api,
        toast,
        confirm: confirmAction,
        debounce,
        escapeHtml,
        setButtonBusy,
        FolderDialog,
        createIcon,
        createTablePagination,
        registerPage,
        reloadCurrentPage,
        refreshSidebar(immediate = true) {
            if (sidebarController) sidebarController.sync(immediate);
        },
        pjax: {
            navigate,
            isEligibleLink,
            isPjaxPageUrl,
            isAuthUrl,
            isDownloadUrl,
            pageNameForUrl,
            syncSidebarForUrl,
            mountPage,
            unmountPage: unmountCurrentPage,
        },
    };

    document.addEventListener('DOMContentLoaded', initShell);
})();
