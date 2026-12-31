(function () {
    'use strict';

    const NAV_TRANSITION_KEY = 'pps.nav.transition';
    const prefersReducedMotion = () =>
        window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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
        return function debounced(...args) {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => callback.apply(this, args), delay);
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
            throw new Error('网络连接失败，请检查服务是否正在运行');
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
        if (!nav) return;
        const notch = nav.querySelector('.nav-notch');
        if (!notch) return;
        let active = nav.querySelector('.nav-item.is-active');
        if (!active) return;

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

        let previous = null;
        try {
            previous = window.sessionStorage.getItem(NAV_TRANSITION_KEY);
            window.sessionStorage.removeItem(NAV_TRANSITION_KEY);
        } catch (error) {
            previous = null;
        }

        const previousItem =
            previous && previous !== active.dataset.nav
                ? nav.querySelector(`.nav-item[data-nav="${window.CSS && CSS.escape ? CSS.escape(previous) : previous}"]`)
                : null;

        place(previousItem || active, true);
        notch.classList.add('is-ready');
        if (previousItem && !prefersReducedMotion()) {
            window.requestAnimationFrame(() => window.requestAnimationFrame(() => place(active)));
        }

        window.addEventListener('resize', debounce(() => {
            active = nav.querySelector('.nav-item.is-active');
            place(active, true);
        }, 120));

        nav.addEventListener('click', (event) => {
            const link = event.target.closest('.nav-item');
            if (!link || link.classList.contains('is-active')) return;
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.target === '_blank') return;

            event.preventDefault();
            nav.querySelectorAll('.nav-item').forEach((item) => {
                item.classList.toggle('is-active', item === link);
                item.removeAttribute('aria-current');
            });
            link.setAttribute('aria-current', 'page');
            active = link;
            place(link);
            try {
                window.sessionStorage.setItem(NAV_TRANSITION_KEY, link.dataset.nav);
            } catch (error) {
                // Navigation still works when sessionStorage is unavailable.
            }

            window.setTimeout(() => {
                window.location.href = link.href;
            }, prefersReducedMotion() ? 0 : 390);
        });
    }

    function initDialogs() {
        document.addEventListener('click', (event) => {
            const closeButton = event.target.closest('[data-dialog-close]');
            if (closeButton) {
                const dialog = closeButton.closest('dialog');
                if (dialog) dialog.close('cancel');
                return;
            }

            if (event.target instanceof HTMLDialogElement) {
                const bounds = event.target.getBoundingClientRect();
                const outside =
                    event.clientX < bounds.left ||
                    event.clientX > bounds.right ||
                    event.clientY < bounds.top ||
                    event.clientY > bounds.bottom;
                if (outside) event.target.close('cancel');
            }

            const flashClose = event.target.closest('[data-dismiss-flash]');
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
            this.dialog = document.getElementById(`${prefix}-folder-dialog`);
            this.form = document.getElementById(`${prefix}-folder-form`);
            if (!this.dialog || !this.form) return;

            this.title = document.getElementById(`${prefix}-folder-title`);
            this.folderInput = document.getElementById(`${prefix}-folder`);
            this.enabledInput = document.getElementById(`${prefix}-enabled`);
            this.intervalInput = document.getElementById(`${prefix}-interval`);
            this.offsetInput = document.getElementById(`${prefix}-offset`);
            this.blacklistInput = document.getElementById(`${prefix}-blacklist`);
            this.strategyInput = document.getElementById(`${prefix}-strategy`);
            this.strategyField = this.form.querySelector('[data-strategy-field]');
            this.errorElement = document.getElementById(`${prefix}-folder-error`);
            this.submitButton = document.getElementById(`${prefix}-folder-submit`);
            this.editingFolder = null;

            this.form.addEventListener('submit', (event) => this.submit(event));
            this.dialog.addEventListener('close', () => {
                this.editingFolder = null;
            });
        }

        reset() {
            this.form.reset();
            this.enabledInput.checked = true;
            this.errorElement.hidden = true;
            this.errorElement.textContent = '';
            this.folderInput.readOnly = false;
            if (this.strategyField) this.strategyField.hidden = false;
        }

        openCreate(folder = '') {
            if (!this.dialog) return;
            this.reset();
            this.editingFolder = null;
            this.title.textContent = '添加监控目录';
            if (folder) this.folderInput.value = folder;
            this.dialog.showModal();
            window.setTimeout(() => this.folderInput.focus(), 50);
        }

        openEdit(record) {
            if (!this.dialog) return;
            this.reset();
            this.editingFolder = record.name;
            this.title.textContent = '编辑监控目录';
            this.folderInput.value = record.name;
            this.enabledInput.checked = Boolean(record.enabled);
            this.intervalInput.value = record.interval;
            this.offsetInput.value = record.offset;
            this.blacklistInput.value = record.blacklist || '';
            if (this.strategyField) this.strategyField.hidden = true;
            this.dialog.showModal();
            window.setTimeout(() => this.folderInput.focus(), 50);
        }

        showError(message) {
            this.errorElement.textContent = message;
            this.errorElement.hidden = false;
        }

        async submit(event) {
            event.preventDefault();
            if (!this.form.reportValidity()) return;

            const folder = this.folderInput.value.trim();
            const payload = {
                folder: this.editingFolder || folder,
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
                const result = await api(url, { method, body: payload });
                toast(result.message || '保存成功');
                this.dialog.close('saved');
                this.onSaved(result);
            } catch (error) {
                this.showError(error.message);
            } finally {
                setButtonBusy(this.submitButton, false);
            }
        }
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
    };

    document.addEventListener('DOMContentLoaded', () => {
        initSidebarNotch();
        initDialogs();
    });
})();
