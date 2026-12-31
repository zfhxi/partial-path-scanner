'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'app', 'static', 'js', 'app.js'),
    'utf8',
);
const MONITOR_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'app', 'static', 'js', 'monitor.js'),
    'utf8',
);
const FILES_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'app', 'static', 'js', 'files.js'),
    'utf8',
);

function createClassList() {
    const values = new Set();
    return {
        add(...names) {
            names.forEach((name) => values.add(name));
        },
        remove(...names) {
            names.forEach((name) => values.delete(name));
        },
        contains(name) {
            return values.has(name);
        },
    };
}

function createStorage(initial = {}) {
    const data = { ...initial };
    return {
        data,
        getItem(key) {
            return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
        },
        setItem(key, value) {
            data[key] = String(value);
        },
        removeItem(key) {
            delete data[key];
        },
    };
}

function createElement(options = {}) {
    const listeners = new Map();
    const queries = new Map();
    const queryAlls = new Map();
    const attributes = { ...(options.attributes || {}) };
    const dataset = { ...(options.dataset || {}) };
    const children = [];
    let value = options.value === undefined ? '' : String(options.value);
    const element = {
        id: options.id || '',
        tagName: (options.tagName || 'div').toUpperCase(),
        className: options.className || '',
        dataset,
        attributes,
        hidden: Boolean(options.hidden),
        disabled: Boolean(options.disabled),
        checked: Boolean(options.checked),
        open: Boolean(options.open),
        get value() {
            return value;
        },
        set value(nextValue) {
            value = nextValue === undefined || nextValue === null ? '' : String(nextValue);
        },
        textContent: options.textContent || '',
        parentNode: options.parentNode || null,
        children,
        classList: createClassList(),
        _innerHTML: '',
        _rows: [],
        register(selector, child) {
            queries.set(selector, child);
            if (child && !child.parentNode) child.parentNode = this;
            return child;
        },
        registerAll(selector, items) {
            queryAlls.set(selector, items);
            items.forEach((item) => {
                item.parentNode = this;
            });
            return items;
        },
        appendChild(child) {
            children.push(child);
            child.parentNode = this;
            return child;
        },
        focus() {
            this.focused = true;
        },
        reset() {},
        reportValidity() {
            return true;
        },
        showModal() {
            this.open = true;
        },
        close(returnValue = '') {
            this.open = false;
            this.returnValue = returnValue;
            this.dispatch('close');
        },
        querySelector(selector) {
            if (queries.has(selector)) return queries.get(selector);
            if (selector.startsWith('#')) {
                return element.id === selector.slice(1) ? element : null;
            }
            return null;
        },
        querySelectorAll(selector) {
            if (queryAlls.has(selector)) return queryAlls.get(selector);
            if (selector === '.file-row') return element._rows;
            return [];
        },
        closest(selector) {
            let node = this;
            while (node) {
                const parts = String(selector)
                    .split(',')
                    .map((part) => part.trim())
                    .filter(Boolean);
                const matches = parts.some((part) => {
                    if (part === '.table-wrap') {
                        return String(node.className || '')
                            .split(/\s+/)
                            .includes('table-wrap');
                    }
                    if (part === 'button[data-action]') {
                        return node.tagName === 'BUTTON' && Boolean(node.dataset.action);
                    }
                    if (part.startsWith('#')) return node.id === part.slice(1);
                    if (part.startsWith('.')) {
                        return String(node.className || '')
                            .split(/\s+/)
                            .includes(part.slice(1));
                    }
                    if (/^[a-zA-Z]+$/.test(part)) {
                        return node.tagName === part.toUpperCase();
                    }
                    if (part.startsWith('[') && part.endsWith(']')) {
                        const expression = part.slice(1, -1);
                        const equalsIndex = expression.indexOf('=');
                        const name = (
                            equalsIndex === -1
                                ? expression
                                : expression.slice(0, equalsIndex)
                        ).trim();
                        const expected =
                            equalsIndex === -1
                                ? null
                                : expression
                                      .slice(equalsIndex + 1)
                                      .trim()
                                      .replace(/^["']|["']$/g, '');
                        let actual;
                        let present = false;
                        if (name.startsWith('data-')) {
                            const datasetKey = name
                                .slice(5)
                                .replace(/-([a-z])/g, (_, character) =>
                                    character.toUpperCase(),
                                );
                            if (
                                Object.prototype.hasOwnProperty.call(
                                    node.dataset || {},
                                    datasetKey,
                                )
                            ) {
                                actual = node.dataset[datasetKey];
                                present = true;
                            }
                        }
                        if (
                            !present &&
                            Object.prototype.hasOwnProperty.call(
                                node.attributes || {},
                                name,
                            )
                        ) {
                            actual = node.attributes[name];
                            present = true;
                        }
                        if (!present) return false;
                        return expected === null || String(actual) === expected;
                    }
                    return false;
                });
                if (matches) {
                    return node;
                }
                node = node.parentNode;
            }
            return null;
        },
        getAttribute(name) {
            if (name === 'id') return this.id || null;
            if (name === 'class') return this.className || null;
            return Object.prototype.hasOwnProperty.call(attributes, name)
                ? attributes[name]
                : null;
        },
        setAttribute(name, value) {
            if (name === 'id') this.id = String(value);
            else if (name === 'class') this.className = String(value);
            else attributes[name] = String(value);
        },
        hasAttribute(name) {
            return (
                name === 'id' ||
                name === 'class' ||
                Object.prototype.hasOwnProperty.call(attributes, name)
            );
        },
        removeAttribute(name) {
            delete attributes[name];
        },
        addEventListener(type, handler) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(handler);
        },
        removeEventListener(type, handler) {
            const current = listeners.get(type) || [];
            listeners.set(
                type,
                current.filter((candidate) => candidate !== handler),
            );
        },
        listenerCount(type) {
            return (listeners.get(type) || []).length;
        },
        dispatch(type, eventOptions = {}) {
            const event = {
                type,
                target: this,
                currentTarget: this,
                defaultPrevented: false,
                preventDefault() {
                    this.defaultPrevented = true;
                },
                ...eventOptions,
            };
            const results = (listeners.get(type) || []).map((handler) =>
                handler.call(this, event),
            );
            return results.length <= 1 ? results[0] : results;
        },
    };
    Object.defineProperty(element, 'innerHTML', {
        get() {
            return this._innerHTML;
        },
        set(value) {
            this._innerHTML = String(value);
        },
    });
    return element;
}

function createPagination(prefix) {
    const container = createElement({
        id: `${prefix}-pagination`,
        attributes: { 'data-pagination': '' },
    });
    const select = createElement({
        id: `${prefix}-page-size`,
        tagName: 'select',
        value: '10',
    });
    const summary = createElement({
        id: `${prefix}-pagination-summary`,
        textContent: '第 1 / 1 页 · 共 0 条',
    });
    const buttons = ['first', 'prev', 'next', 'last'].map((action) =>
        createElement({
            tagName: 'button',
            dataset: { pageAction: action },
            attributes: { 'data-page-action': action },
        }),
    );
    container.register('[data-page-size]', select);
    container.register('[data-pagination-summary]', summary);
    container.registerAll('[data-page-action]', buttons);
    return {
        container,
        select,
        summary,
        buttons,
        button(action) {
            return buttons.find((button) => button.dataset.pageAction === action);
        },
    };
}

function createRoot(page) {
    return createElement({
        tagName: 'main',
        dataset: { page },
    });
}

function createMonitorRoot() {
    const root = createRoot('monitor');
    const pagination = createPagination('folder');
    const tableWrap = createElement({ className: 'table-wrap' });
    const tbody = createElement({ tagName: 'tbody', id: 'folder-table-body' });
    tableWrap.appendChild(tbody);
    const empty = createElement({ id: 'folder-empty', hidden: true });
    const emptyTitle = createElement({ id: 'folder-empty-title' });
    const emptyCopy = createElement({ id: 'folder-empty-copy' });
    const emptyAdd = createElement({ id: 'empty-add-folder', tagName: 'button' });
    const search = createElement({ id: 'folder-search', tagName: 'input' });
    const count = createElement({ id: 'folder-count-label' });
    const refresh = createElement({ id: 'refresh-folders', tagName: 'button' });
    const add = createElement({ id: 'add-folder', tagName: 'button' });
    const statTotal = createElement({ id: 'stat-total' });
    const statEnabled = createElement({ id: 'stat-enabled' });
    const statDisabled = createElement({ id: 'stat-disabled' });

    root.register('#folder-table-body', tbody);
    root.register('#folder-empty', empty);
    root.register('#folder-empty-title', emptyTitle);
    root.register('#folder-empty-copy', emptyCopy);
    root.register('#empty-add-folder', emptyAdd);
    root.register('#folder-search', search);
    root.register('#folder-count-label', count);
    root.register('#refresh-folders', refresh);
    root.register('#add-folder', add);
    root.register('#stat-total', statTotal);
    root.register('#stat-enabled', statEnabled);
    root.register('#stat-disabled', statDisabled);
    root.register('#folder-pagination', pagination.container);

    return {
        root,
        pagination,
        tableWrap,
        tbody,
        empty,
        search,
        count,
        refresh,
        add,
    };
}

function createFolderDialogRoot(prefix = 'monitor', options = {}) {
    const root = createRoot(prefix);
    const dialog = createElement({
        tagName: 'dialog',
        id: `${prefix}-folder-dialog`,
    });
    const form = createElement({
        tagName: 'form',
        id: `${prefix}-folder-form`,
    });
    const title = createElement({
        id: `${prefix}-folder-title`,
        textContent: '添加监控目录',
    });
    const folder = createElement({
        id: `${prefix}-folder`,
        tagName: 'input',
    });
    const alias = createElement({
        id: `${prefix}-alias`,
        tagName: 'input',
    });
    const enabled = createElement({
        id: `${prefix}-enabled`,
        tagName: 'input',
        checked: true,
    });
    const interval = createElement({
        id: `${prefix}-interval`,
        tagName: 'input',
        value: '1d',
    });
    const offset = createElement({
        id: `${prefix}-offset`,
        tagName: 'input',
        value: '0.1',
    });
    const blacklist = createElement({
        id: `${prefix}-blacklist`,
        tagName: 'input',
    });
    const strategy = createElement({
        id: `${prefix}-strategy`,
        tagName: 'select',
        value: 'disabled',
    });
    const strategyField = createElement({ attributes: { 'data-strategy-field': '' } });
    const error = createElement({ id: `${prefix}-folder-error`, hidden: true });
    const submit = createElement({
        id: `${prefix}-folder-submit`,
        tagName: 'button',
    });
    let picker = null;
    let pickerDialog = null;
    if (options.withPicker) {
        pickerDialog = createElement({
            tagName: 'dialog',
            id: `${prefix}-folder-picker-dialog`,
            className: 'app-dialog app-dialog--picker',
        });
        picker = {
            root: createElement({
                className: 'folder-picker',
                attributes: { 'data-folder-picker': '' },
            }),
            breadcrumbs: createElement({
                attributes: { 'data-picker-breadcrumbs': '' },
            }),
            list: createElement({
                attributes: { 'data-picker-list': '' },
            }),
            error: createElement({
                attributes: { 'data-picker-error': '' },
                hidden: true,
            }),
            errorText: createElement({
                attributes: { 'data-picker-error-text': '' },
            }),
            filter: createElement({
                tagName: 'input',
                attributes: { 'data-picker-filter': '' },
            }),
            up: createElement({
                tagName: 'button',
                dataset: { pickerAction: 'up' },
                attributes: { 'data-picker-action': 'up' },
                disabled: true,
            }),
            selectCurrent: createElement({
                tagName: 'button',
                dataset: { pickerAction: 'select-current' },
                attributes: { 'data-picker-action': 'select-current' },
                disabled: true,
            }),
            refresh: createElement({
                tagName: 'button',
                dataset: { pickerAction: 'refresh' },
                attributes: { 'data-picker-action': 'refresh' },
            }),
            retry: createElement({
                tagName: 'button',
                dataset: { pickerAction: 'retry' },
                attributes: { 'data-picker-action': 'retry' },
            }),
            confirm: createElement({
                tagName: 'button',
                dataset: { pickerAction: 'confirm' },
                attributes: { 'data-picker-action': 'confirm' },
                disabled: true,
            }),
            cancel: createElement({
                tagName: 'button',
                dataset: { pickerAction: 'cancel' },
                attributes: { 'data-picker-action': 'cancel' },
            }),
            selection: createElement({
                attributes: { 'data-picker-selection': '' },
                textContent: '尚未选择',
            }),
        };
        picker.root.register('[data-picker-breadcrumbs]', picker.breadcrumbs);
        picker.root.register('[data-picker-list]', picker.list);
        picker.root.register('[data-picker-error]', picker.error);
        picker.root.register('[data-picker-error-text]', picker.errorText);
        picker.root.register('[data-picker-filter]', picker.filter);
        picker.root.register('[data-picker-action="up"]', picker.up);
        picker.root.register(
            '[data-picker-action="select-current"]',
            picker.selectCurrent,
        );
        picker.root.register('[data-picker-action="refresh"]', picker.refresh);
        picker.root.register('[data-picker-action="confirm"]', picker.confirm);
        picker.root.register('[data-picker-action="cancel"]', picker.cancel);
        picker.root.register('[data-picker-selection]', picker.selection);
        pickerDialog.register('[data-folder-picker]', picker.root);
        root.register(`#${prefix}-folder-picker-dialog`, pickerDialog);
    }

    form.register('[data-strategy-field]', strategyField);
    dialog.appendChild(form);
    root.register(`#${prefix}-folder-dialog`, dialog);
    root.register(`#${prefix}-folder-form`, form);
    root.register(`#${prefix}-folder-title`, title);
    root.register(`#${prefix}-folder`, folder);
    root.register(`#${prefix}-alias`, alias);
    root.register(`#${prefix}-enabled`, enabled);
    root.register(`#${prefix}-interval`, interval);
    root.register(`#${prefix}-offset`, offset);
    root.register(`#${prefix}-blacklist`, blacklist);
    root.register(`#${prefix}-strategy`, strategy);
    root.register(`#${prefix}-folder-error`, error);
    root.register(`#${prefix}-folder-submit`, submit);

    return {
        root,
        dialog,
        form,
        title,
        folder,
        alias,
        enabled,
        interval,
        offset,
        blacklist,
        strategy,
        strategyField,
        error,
        submit,
        picker,
        pickerDialog,
    };
}

function createFilesRoot(names) {
    const root = createRoot('files');
    const pagination = createPagination('file');
    const tableWrap = createElement({ className: 'table-wrap' });
    const tbody = createElement({
        tagName: 'tbody',
        id: 'file-table-body',
        attributes: { 'data-pagination-pending': '' },
    });
    const rows = names.map((name) =>
        createElement({
            tagName: 'tr',
            className: 'file-row',
            textContent: name,
            dataset: { name },
        }),
    );
    tbody.registerAll('.file-row', rows);
    tableWrap.appendChild(tbody);
    const search = createElement({ id: 'file-search', tagName: 'input' });
    const count = createElement({ id: 'file-count-label' });
    const empty = createElement({ id: 'file-empty', hidden: true });
    const emptyTitle = createElement({ id: 'file-empty-title' });
    const emptyCopy = createElement({ id: 'file-empty-copy' });
    const refresh = createElement({ id: 'refresh-files', tagName: 'button' });

    root.register('#file-table-body', tbody);
    root.register('#file-search', search);
    root.register('#file-count-label', count);
    root.register('#file-empty', empty);
    root.register('#file-empty-title', emptyTitle);
    root.register('#file-empty-copy', emptyCopy);
    root.register('#refresh-files', refresh);
    root.register('#file-pagination', pagination.container);

    return {
        root,
        pagination,
        tableWrap,
        tbody,
        rows,
        search,
        count,
        empty,
    };
}

function createRuntime() {
    const storage = createStorage();
    let assignedUrl = null;
    const document = {
        body: {
            dataset: {},
            classList: createClassList(),
        },
        addEventListener() {},
        getElementById() {
            return null;
        },
        querySelector() {
            return null;
        },
        querySelectorAll() {
            return [];
        },
        createElement() {
            return createElement();
        },
        createElementNS() {
            return createElement();
        },
        importNode(node) {
            return node;
        },
    };
    let fetchImpl = () => Promise.reject(new Error('fetch was not configured'));
    const window = {
        localStorage: storage,
        document,
        location: {
            href: 'http://localhost/',
            assign(url) {
                assignedUrl = String(url);
                this.href = assignedUrl;
            },
        },
        history: {
            state: null,
            scrollRestoration: 'auto',
            pushState() {},
            replaceState() {},
        },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        addEventListener() {},
        removeEventListener() {},
        URL,
        AbortController,
        Headers,
        FormData,
    };
    const context = {
        window,
        document,
        fetch: (...args) => fetchImpl(...args),
        URL,
        AbortController,
        Headers,
        FormData,
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        HTMLDialogElement: class HTMLDialogElement {},
    };
    vm.runInNewContext(APP_SOURCE, context, { filename: 'app.js' });
    context.App = window.App;
    vm.runInNewContext(MONITOR_SOURCE, context, { filename: 'monitor.js' });
    vm.runInNewContext(FILES_SOURCE, context, { filename: 'files.js' });
    window.App.confirm = async () => true;
    window.App.toast = () => {};
    return {
        app: window.App,
        window,
        document,
        storage,
        get assignedUrl() {
            return assignedUrl;
        },
        setFetch(nextFetch) {
            fetchImpl = nextFetch;
        },
        mount(root) {
            window.App.pjax.mountPage(root);
        },
    };
}

function jsonResponse(payload, status = 200, options = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        redirected: Boolean(options.redirected),
        url: options.url || '',
        headers: {
            get(name) {
                return name.toLowerCase() === 'content-type'
                    ? 'application/json; charset=utf-8'
                    : null;
            },
        },
        async json() {
            return payload;
        },
        async text() {
            return JSON.stringify(payload);
        },
    };
}

function makeFolders(count) {
    return Array.from({ length: count }, (_, index) => ({
        name: `/media/folder-${String(index + 1).padStart(2, '0')}`,
        enabled: index % 2 === 0,
        blacklist: index % 3 === 0 ? '/tmp,/cache' : '',
        interval: '1d',
        offset: 0.1,
        next_run_time: '12-31 03:15:55',
        sort_index: String(index + 1).padStart(2, '0'),
    }));
}

function monitorRowCount(html) {
    return (String(html).match(/data-folder="/g) || []).length;
}

function visibleFileCount(rows) {
    return rows.filter((row) => !row.hidden).length;
}

function pickerBreadcrumbs(path) {
    const breadcrumbs = [{ name: '根目录', path: '/' }];
    if (path === '/') return breadcrumbs;
    let current = '';
    String(path)
        .split('/')
        .filter(Boolean)
        .forEach((segment) => {
            current += `/${segment}`;
            breadcrumbs.push({ name: segment, path: current });
        });
    return breadcrumbs;
}

function pickerResponse(path) {
    const data = {
        '/': {
            path: '/',
            parent: null,
            breadcrumbs: pickerBreadcrumbs('/'),
            dirs: [
                { name: '影视', path: '/影视' },
                { name: '音乐', path: '/音乐' },
            ],
        },
        '/影视': {
            path: '/影视',
            parent: '/',
            breadcrumbs: pickerBreadcrumbs('/影视'),
            dirs: [{ name: '国产剧', path: '/影视/国产剧' }],
        },
        '/音乐': {
            path: '/音乐',
            parent: '/',
            breadcrumbs: pickerBreadcrumbs('/音乐'),
            dirs: [{ name: '专辑', path: '/音乐/专辑' }],
        },
        '/fast': {
            path: '/fast',
            parent: '/',
            breadcrumbs: pickerBreadcrumbs('/fast'),
            dirs: [{ name: '快速目录', path: '/fast/快速目录' }],
        },
        '/slow': {
            path: '/slow',
            parent: '/',
            breadcrumbs: pickerBreadcrumbs('/slow'),
            dirs: [{ name: '慢速目录', path: '/slow/慢速目录' }],
        },
    };
    return jsonResponse({
        status: 'success',
        message: '目录读取成功',
        data: data[path] || {
            path,
            parent: path === '/' ? null : '/',
            breadcrumbs: pickerBreadcrumbs(path),
            dirs: [],
        },
    });
}

function pickerPathFromUrl(url) {
    return new URL(String(url), 'http://localhost').searchParams.get('path') || '/';
}

function wait(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function settle() {
    await wait(0);
}

async function testSharedPagination() {
    const runtime = createRuntime();
    const monitor = createMonitorRoot();
    const pagination = runtime.app.createTablePagination({
        root: monitor.root,
        container: '#folder-pagination',
        storageKey: 'test.pageSize',
        defaultPageSize: 10,
        pageSizes: [10, 20, 50, 'all'],
    });
    const items = Array.from({ length: 55 }, (_, index) => index);

    assert.equal(pagination.getPageSize(), 10);
    assert.equal(pagination.getSlice(items).length, 10);
    assert.equal(pagination.getPageCount(), 6);
    assert.equal(monitor.pagination.summary.textContent, '第 1 / 6 页 · 共 55 条');

    pagination.setPage(99);
    assert.equal(pagination.getPage(), 6);
    assert.equal(pagination.getSlice(items).length, 5);
    pagination.setPageSize(20);
    assert.equal(pagination.getPage(), 1);
    assert.equal(pagination.getPageCount(), 3);
    assert.equal(runtime.storage.getItem('test.pageSize'), '20');

    pagination.setPageSize('all');
    assert.equal(pagination.getPageCount(), 1);
    assert.equal(pagination.getSlice(items).length, 55);
    assert.equal(monitor.pagination.summary.textContent, '第 1 / 1 页 · 共 55 条');
    monitor.pagination.buttons.forEach((button) => assert.equal(button.disabled, true));
    pagination.destroy();

    runtime.storage.setItem('test.pageSize', 'invalid');
    const invalid = runtime.app.createTablePagination({
        root: monitor.root,
        container: '#folder-pagination',
        storageKey: 'test.pageSize',
        defaultPageSize: 10,
        pageSizes: [10, 20, 50, 'all'],
    });
    assert.equal(invalid.getPageSize(), 10);
    invalid.destroy();
}

async function testMonitorPaginationAndDelete() {
    const runtime = createRuntime();
    let folders = makeFolders(51);
    let listCalls = 0;
    runtime.setFetch((url, options) => {
        const target = String(url);
        if (target.endsWith('/monitor/list/')) {
            listCalls += 1;
            return Promise.resolve(jsonResponse(folders));
        }
        if (target.endsWith('/monitor/delete/')) {
            const payload = JSON.parse(options.body);
            folders = folders.filter((folder) => folder.name !== payload.folder);
            return Promise.resolve(jsonResponse({ message: 'deleted' }));
        }
        return Promise.reject(new Error(`unexpected fetch: ${target}`));
    });

    const monitor = createMonitorRoot();
    runtime.mount(monitor.root);
    await settle();

    assert.equal(listCalls, 1);
    assert.equal(monitor.pagination.select.value, '10');
    assert.equal(monitorRowCount(monitor.tbody.innerHTML), 10);
    assert.equal(
        monitor.pagination.summary.textContent,
        '第 1 / 6 页 · 共 51 条',
    );

    monitor.pagination.select.value = '20';
    await monitor.pagination.select.dispatch('change');
    assert.equal(monitorRowCount(monitor.tbody.innerHTML), 20);
    assert.equal(
        monitor.pagination.summary.textContent,
        '第 1 / 3 页 · 共 51 条',
    );

    monitor.pagination.select.value = '50';
    await monitor.pagination.select.dispatch('change');
    assert.equal(monitorRowCount(monitor.tbody.innerHTML), 50);

    monitor.pagination.select.value = 'all';
    await monitor.pagination.select.dispatch('change');
    assert.equal(monitorRowCount(monitor.tbody.innerHTML), 51);
    assert.equal(
        monitor.pagination.summary.textContent,
        '第 1 / 1 页 · 共 51 条',
    );
    monitor.pagination.buttons.forEach((button) => assert.equal(button.disabled, true));

    monitor.pagination.select.value = '10';
    await monitor.pagination.select.dispatch('change');
    await monitor.pagination.button('last').dispatch('click');
    assert.equal(
        monitor.pagination.summary.textContent,
        '第 6 / 6 页 · 共 51 条',
    );
    assert.equal(monitorRowCount(monitor.tbody.innerHTML), 1);

    const deletedFolder = folders[50].name;
    const row = createElement({ tagName: 'tr', dataset: { folder: deletedFolder } });
    const deleteButton = createElement({
        tagName: 'button',
        dataset: { action: 'delete' },
    });
    row.appendChild(deleteButton);
    await monitor.tbody.dispatch('click', { target: deleteButton });
    await settle();

    assert.equal(folders.length, 50);
    assert.equal(
        monitor.pagination.summary.textContent,
        '第 5 / 5 页 · 共 50 条',
    );
    assert.equal(monitorRowCount(monitor.tbody.innerHTML), 10);

    const oldTbody = monitor.tbody;
    const oldSelect = monitor.pagination.select;
    const nextMonitor = createMonitorRoot();
    runtime.mount(nextMonitor.root);
    await settle();
    assert.equal(oldTbody.listenerCount('click'), 0);
    assert.equal(oldSelect.listenerCount('change'), 0);
    assert.equal(nextMonitor.tbody.listenerCount('click'), 1);
    assert.equal(nextMonitor.pagination.select.listenerCount('change'), 1);
    assert.equal(nextMonitor.pagination.summary.textContent.startsWith('第 1 /'), true);
}

async function testMonitorAliasRendering() {
    const runtime = createRuntime();
    const folders = [
        {
            name: '/115/Public/影视',
            alias: '影视库',
            enabled: true,
            blacklist: '',
            interval: '1d',
            offset: 0.1,
            next_run_time: '12-31 03:15:55',
            sort_index: '01',
        },
        {
            name: '/115/Public/音乐',
            alias: '',
            enabled: false,
            blacklist: '',
            interval: '2h',
            offset: 0,
            next_run_time: '-',
            sort_index: '02',
        },
    ];
    runtime.setFetch(() => Promise.resolve(jsonResponse(folders)));
    const monitor = createMonitorRoot();
    runtime.mount(monitor.root);
    await settle();

    const html = monitor.tbody.innerHTML;
    assert.ok(html.includes('title="影视库 (/115/Public/影视)"'));
    assert.ok(html.includes('>影视库</span>'));
    assert.ok(html.includes('title="/115/Public/音乐"'));
    assert.ok(html.includes('>/115/Public/音乐</span>'));
    assert.ok(html.includes('data-folder="/115/Public/影视"'));
    assert.equal(html.includes('path-cell__icon'), false);
    assert.equal(html.includes('path-cell__meta'), false);
    assert.equal(html.includes('#01 ·'), false);
}

async function testFolderDialogAliasLifecycle() {
    const runtime = createRuntime();
    const requests = [];
    runtime.setFetch((url, options) => {
        requests.push({
            url: String(url),
            method: options.method,
            body: JSON.parse(options.body),
        });
        return Promise.resolve(jsonResponse({ message: 'saved' }));
    });

    const dialogRoot = createFolderDialogRoot('monitor');
    const dialog = new runtime.app.FolderDialog('monitor', { root: dialogRoot.root });
    dialog.openEdit({
        name: '/115/Public/影视',
        alias: '影视库',
        enabled: true,
        interval: '1d',
        offset: 0.1,
        blacklist: '',
    });
    assert.equal(dialogRoot.alias.value, '影视库');

    dialogRoot.alias.value = '';
    await dialogRoot.form.dispatch('submit');
    assert.equal(requests[0].url, '/monitor/edit/');
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].body.folder, '/115/Public/影视');
    assert.equal(requests[0].body.alias, '');

    dialog.openCreate('/115/Public/新目录');
    dialogRoot.alias.value = '  新别名  ';
    await dialogRoot.form.dispatch('submit');
    assert.equal(requests[1].url, '/monitor/add/');
    assert.equal(requests[1].method, 'POST');
    assert.equal(requests[1].body.folder, '/115/Public/新目录');
    assert.equal(requests[1].body.alias, '新别名');

    dialog.openEdit({
        name: '/115/Public/音乐',
        enabled: false,
        interval: '2h',
        offset: 0,
        blacklist: '',
    });
    assert.equal(dialogRoot.alias.value, '');
    dialogRoot.alias.value = '临时别名';
    dialogRoot.dialog.close('cancel');
    assert.equal(dialogRoot.alias.value, '');
    dialog.destroy();
}

async function testFolderPickerNavigationAndSelection() {
    const runtime = createRuntime();
    const requested = [];
    runtime.setFetch((url) => {
        const requestedPath = pickerPathFromUrl(url);
        requested.push(requestedPath);
        return Promise.resolve(pickerResponse(requestedPath));
    });

    const dialogRoot = createFolderDialogRoot('monitor', { withPicker: true });
    const dialog = new runtime.app.FolderDialog('monitor', { root: dialogRoot.root });
    dialog.openCreate();
    assert.equal(dialogRoot.dialog.open, true);
    assert.equal(dialogRoot.pickerDialog.open, false);
    assert.equal(requested.length, 0);

    dialogRoot.folder.dispatch('click');
    await wait(10);

    assert.equal(requested[0], '/');
    assert.equal(dialogRoot.pickerDialog.open, true);
    assert.equal(dialogRoot.folder.readOnly, true);
    assert.equal(dialogRoot.folder.value, '');
    assert.equal(dialogRoot.picker.up.disabled, true);
    assert.ok(dialogRoot.picker.list.innerHTML.includes('影视'));
    assert.ok(dialogRoot.picker.list.innerHTML.includes('音乐'));

    const videoItem = createElement({
        tagName: 'div',
        dataset: { path: '/影视' },
        attributes: { 'data-picker-item': '' },
    });
    dialogRoot.picker.root.dispatch('click', { target: videoItem });
    assert.equal(dialogRoot.folder.value, '');
    assert.equal(dialogRoot.picker.selection.textContent, '/影视');
    assert.equal(dialogRoot.picker.confirm.disabled, false);
    assert.ok(dialogRoot.picker.list.innerHTML.includes('is-selected'));

    dialogRoot.picker.root.dispatch('click', {
        target: dialogRoot.picker.confirm,
    });
    assert.equal(dialogRoot.folder.value, '/影视');
    assert.equal(dialogRoot.pickerDialog.open, false);
    assert.equal(dialogRoot.dialog.open, true);

    dialog.openCreate();
    dialogRoot.folder.value = '';
    dialogRoot.folder.dispatch('click');
    await wait(10);
    dialogRoot.picker.root.dispatch('click', {
        target: dialogRoot.picker.selectCurrent,
    });
    assert.equal(dialogRoot.picker.selection.textContent, '/');
    assert.equal(dialogRoot.picker.confirm.disabled, false);
    dialogRoot.picker.root.dispatch('click', {
        target: dialogRoot.picker.confirm,
    });
    assert.equal(dialogRoot.folder.value, '/');
    assert.equal(dialogRoot.pickerDialog.open, false);
    assert.equal(dialogRoot.dialog.open, true);

    dialogRoot.folder.dispatch('click');
    await wait(10);

    const enterButton = createElement({
        tagName: 'button',
        dataset: { pickerAction: 'enter' },
        attributes: { 'data-picker-action': 'enter' },
    });
    videoItem.appendChild(enterButton);
    dialogRoot.picker.root.dispatch('click', { target: enterButton });
    await wait(10);
    assert.equal(requested.at(-1), '/影视');
    assert.equal(dialogRoot.folder.value, '/');
    assert.equal(dialogRoot.picker.confirm.disabled, true);
    assert.ok(dialogRoot.picker.breadcrumbs.innerHTML.includes('根目录'));
    assert.ok(dialogRoot.picker.breadcrumbs.innerHTML.includes('影视'));
    assert.ok(dialogRoot.picker.list.innerHTML.includes('国产剧'));
    assert.equal(dialogRoot.picker.up.disabled, false);

    dialogRoot.picker.filter.value = '国产';
    dialogRoot.picker.filter.dispatch('input');
    assert.ok(dialogRoot.picker.list.innerHTML.includes('国产剧'));
    dialogRoot.picker.filter.value = '不存在';
    dialogRoot.picker.filter.dispatch('input');
    assert.ok(dialogRoot.picker.list.innerHTML.includes('没有匹配的子目录'));

    const rootCrumb = createElement({
        tagName: 'button',
        dataset: { pickerAction: 'breadcrumb', path: '/' },
        attributes: {
            'data-picker-action': 'breadcrumb',
            'data-path': '/',
        },
    });
    dialogRoot.picker.root.dispatch('click', { target: rootCrumb });
    await wait(10);
    assert.equal(requested.at(-1), '/');
    assert.equal(dialogRoot.folder.value, '/');
    assert.equal(dialogRoot.picker.filter.value, '');

    await dialog.loadPickerPath('/影视');
    dialogRoot.picker.root.dispatch('click', { target: dialogRoot.picker.up });
    await wait(10);
    assert.equal(requested.at(-1), '/');
    assert.equal(dialogRoot.picker.confirm.disabled, true);

    const musicItem = createElement({
        tagName: 'div',
        dataset: { path: '/音乐' },
        attributes: { 'data-picker-item': '' },
    });
    dialogRoot.picker.root.dispatch('dblclick', { target: musicItem });
    await wait(10);
    assert.equal(requested.at(-1), '/音乐');
    assert.equal(dialogRoot.folder.value, '/');
    assert.ok(dialogRoot.picker.list.innerHTML.includes('专辑'));
    dialogRoot.picker.root.dispatch('click', {
        target: dialogRoot.picker.cancel,
    });
    assert.equal(dialogRoot.pickerDialog.open, false);
    assert.equal(dialogRoot.folder.value, '/');
    assert.equal(dialogRoot.dialog.open, true);

    dialog.openCreate('/音乐');
    dialogRoot.folder.dispatch('click');
    await wait(10);
    assert.equal(requested.at(-1), '/音乐');
    assert.equal(dialogRoot.folder.value, '/音乐');
    assert.equal(dialogRoot.picker.selection.textContent, '/音乐');
    assert.equal(dialogRoot.picker.confirm.disabled, false);
    assert.ok(dialogRoot.picker.list.innerHTML.includes('专辑'));

    dialog.openEdit({
        name: '/影视',
        alias: '影视库',
        enabled: true,
        interval: '1d',
        offset: 0.1,
        blacklist: '',
    });
    dialogRoot.alias.value = '影视库';
    dialogRoot.interval.value = '2h';
    dialogRoot.blacklist.value = '/tmp';
    dialogRoot.folder.dispatch('click');
    await wait(10);
    assert.equal(requested.at(-1), '/影视');
    assert.equal(dialogRoot.folder.value, '/影视');
    assert.equal(dialogRoot.folder.readOnly, true);
    assert.equal(dialogRoot.alias.value, '影视库');
    assert.equal(dialogRoot.strategyField.hidden, true);
    assert.ok(dialogRoot.picker.list.innerHTML.includes('国产剧'));
    dialogRoot.pickerDialog.close('cancel');
    assert.equal(dialogRoot.pickerDialog.open, false);
    assert.equal(dialogRoot.dialog.open, true);
    assert.equal(dialogRoot.alias.value, '影视库');
    assert.equal(dialogRoot.interval.value, '2h');
    assert.equal(dialogRoot.blacklist.value, '/tmp');

    dialogRoot.folder.dispatch('click');
    await wait(10);
    const aliasBeforeCancel = dialogRoot.alias.value;
    dialogRoot.pickerDialog.close('cancel');
    assert.equal(dialogRoot.dialog.open, true);
    assert.equal(dialogRoot.alias.value, aliasBeforeCancel);

    dialog.openCreate();
    dialogRoot.folder.dispatch('keydown', { key: 'Enter' });
    await wait(10);
    assert.equal(dialogRoot.pickerDialog.open, true);
    dialogRoot.pickerDialog.close('cancel');
    dialogRoot.folder.dispatch('keydown', { key: ' ' });
    await wait(10);
    assert.equal(dialogRoot.pickerDialog.open, true);
    dialogRoot.pickerDialog.close('cancel');
    dialogRoot.folder.value = '';
    await dialogRoot.form.dispatch('submit');
    assert.equal(dialogRoot.error.hidden, false);
    assert.ok(dialogRoot.error.textContent.includes('选择监控目录'));
    dialog.destroy();
}

async function testFolderPickerCancellationRetryAndAuthRedirect() {
    const runtime = createRuntime();
    const pending = [];
    runtime.setFetch((url, options) => {
        const requestedPath = pickerPathFromUrl(url);
        return new Promise((resolve, reject) => {
            const entry = {
                path: requestedPath,
                resolve,
                reject,
                signal: options.signal,
            };
            pending.push(entry);
            options.signal.addEventListener('abort', () => {
                const error = new Error('aborted');
                error.name = 'AbortError';
                reject(error);
            });
        });
    });

    const dialogRoot = createFolderDialogRoot('monitor', { withPicker: true });
    const dialog = new runtime.app.FolderDialog('monitor', { root: dialogRoot.root });
    dialog.openCreate();
    dialogRoot.folder.dispatch('click');
    await wait(0);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].path, '/');

    dialog.loadPickerPath('/slow');
    await wait(0);
    assert.equal(pending[0].signal.aborted, true);
    assert.equal(pending[1].path, '/slow');

    dialog.loadPickerPath('/fast');
    await wait(0);
    assert.equal(pending[1].signal.aborted, true);
    pending[2].resolve(pickerResponse('/fast'));
    await wait(10);
    assert.ok(dialogRoot.picker.list.innerHTML.includes('快速目录'));

    pending[1].resolve(pickerResponse('/slow'));
    await wait(10);
    assert.ok(dialogRoot.picker.list.innerHTML.includes('快速目录'));
    assert.equal(dialogRoot.picker.list.innerHTML.includes('慢速目录'), false);

    let attempts = 0;
    runtime.setFetch(() => {
        attempts += 1;
        if (attempts === 1) {
            return Promise.resolve(
                jsonResponse({ status: 'error', message: '上游存储服务响应超时' }, 504),
            );
        }
        return Promise.resolve(pickerResponse('/'));
    });
    await dialog.loadPickerPath('/error');
    assert.equal(dialogRoot.picker.error.hidden, false);
    assert.ok(dialogRoot.picker.errorText.textContent.includes('超时'));
    dialogRoot.picker.root.dispatch('click', { target: dialogRoot.picker.retry });
    await wait(10);
    assert.equal(attempts, 2);
    assert.equal(dialogRoot.picker.error.hidden, true);
    assert.ok(dialogRoot.picker.list.innerHTML.includes('影视'));

    runtime.setFetch(() =>
        Promise.resolve({
            ok: true,
            status: 200,
            redirected: true,
            url: 'http://localhost/auth/login/',
        }),
    );
    await dialog.loadPickerPath('/private');
    assert.equal(runtime.assignedUrl, 'http://localhost/auth/login/');
    assert.equal(dialogRoot.picker.error.hidden, true);

    runtime.setFetch((url, options) => {
        const requestedPath = pickerPathFromUrl(url);
        return new Promise((resolve, reject) => {
            pending.push({
                path: requestedPath,
                resolve,
                reject,
                signal: options.signal,
            });
            options.signal.addEventListener('abort', () => {
                const error = new Error('aborted');
                error.name = 'AbortError';
                reject(error);
            });
        });
    });
    dialog.openCreate();
    dialogRoot.folder.dispatch('click');
    await wait(0);
    const pendingCount = pending.length;
    dialogRoot.pickerDialog.close('cancel');
    assert.equal(pending[pendingCount - 1].signal.aborted, true);
    assert.equal(dialogRoot.dialog.open, true);
    dialog.destroy();
}

async function testFilesPaginationAndPjaxRemount() {
    const runtime = createRuntime();
    const names = Array.from({ length: 105 }, (_, index) =>
        index < 12 ? `match-${index + 1}` : `other-${index + 1}`,
    );
    const files = createFilesRoot(names);
    runtime.mount(files.root);

    assert.equal(files.pagination.select.value, '10');
    assert.equal(visibleFileCount(files.rows), 10);
    assert.equal(files.count.textContent, '显示 105 项');
    assert.equal(
        files.pagination.summary.textContent,
        '第 1 / 11 页 · 共 105 条',
    );
    assert.equal(files.tbody.hasAttribute('data-pagination-pending'), false);

    files.pagination.select.value = '50';
    await files.pagination.select.dispatch('change');
    assert.equal(visibleFileCount(files.rows), 50);
    assert.equal(
        files.pagination.summary.textContent,
        '第 1 / 3 页 · 共 105 条',
    );

    files.pagination.select.value = '100';
    await files.pagination.select.dispatch('change');
    assert.equal(visibleFileCount(files.rows), 100);

    files.pagination.select.value = 'all';
    await files.pagination.select.dispatch('change');
    assert.equal(visibleFileCount(files.rows), 105);
    assert.equal(
        files.pagination.summary.textContent,
        '第 1 / 1 页 · 共 105 条',
    );
    files.pagination.buttons.forEach((button) => assert.equal(button.disabled, true));

    files.pagination.select.value = '10';
    await files.pagination.select.dispatch('change');
    await files.pagination.button('next').dispatch('click');
    assert.equal(
        files.pagination.summary.textContent,
        '第 2 / 11 页 · 共 105 条',
    );
    assert.equal(visibleFileCount(files.rows), 10);

    files.search.value = 'match';
    files.search.dispatch('input');
    await wait(140);
    assert.equal(
        files.pagination.summary.textContent,
        '第 1 / 2 页 · 共 12 条',
    );
    assert.equal(files.count.textContent, '显示 12 项');
    assert.equal(visibleFileCount(files.rows), 10);

    files.pagination.select.value = '50';
    await files.pagination.select.dispatch('change');
    assert.equal(visibleFileCount(files.rows), 12);
    assert.equal(runtime.storage.getItem('pps.files.pageSize'), '50');

    const oldSelect = files.pagination.select;
    const remounted = createFilesRoot(names);
    runtime.mount(remounted.root);
    assert.equal(oldSelect.listenerCount('change'), 0);
    assert.equal(remounted.pagination.select.listenerCount('change'), 1);
    assert.equal(remounted.pagination.select.value, '50');
    assert.equal(visibleFileCount(remounted.rows), 50);
    assert.equal(
        remounted.pagination.summary.textContent,
        '第 1 / 3 页 · 共 105 条',
    );

    remounted.pagination.select.value = '10';
    await remounted.pagination.select.dispatch('change');
    await remounted.pagination.button('next').dispatch('click');
    assert.equal(
        remounted.pagination.summary.textContent,
        '第 2 / 11 页 · 共 105 条',
    );

    const reset = createFilesRoot(names);
    runtime.mount(reset.root);
    assert.equal(remounted.pagination.select.listenerCount('change'), 0);
    assert.equal(reset.pagination.select.value, '10');
    assert.equal(reset.pagination.summary.textContent, '第 1 / 11 页 · 共 105 条');
}

async function main() {
    await testSharedPagination();
    await testMonitorPaginationAndDelete();
    await testMonitorAliasRendering();
    await testFolderDialogAliasLifecycle();
    await testFolderPickerNavigationAndSelection();
    await testFolderPickerCancellationRetryAndAuthRedirect();
    await testFilesPaginationAndPjaxRemount();
    console.log('table pagination runtime tests: ok');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
