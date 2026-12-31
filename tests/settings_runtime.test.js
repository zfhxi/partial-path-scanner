'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'app', 'static', 'js', 'app.js'),
    'utf8',
);
const SETTINGS_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'app', 'static', 'js', 'settings.js'),
    'utf8',
);

function createClassList(initial = '') {
    const values = new Set(
        String(initial || '')
            .split(/\s+/)
            .filter(Boolean),
    );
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
        toggle(name, force) {
            if (force === undefined) {
                if (values.has(name)) values.delete(name);
                else values.add(name);
                return values.has(name);
            }
            if (force) values.add(name);
            else values.delete(name);
            return Boolean(force);
        },
        toString() {
            return Array.from(values).join(' ');
        },
    };
}

function datasetKey(name) {
    return String(name)
        .slice(5)
        .replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function parseAttributes(source) {
    const attributes = {};
    const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let match;
    while ((match = pattern.exec(source))) {
        const name = match[1];
        const value = match[2] ?? match[3] ?? match[4] ?? '';
        attributes[name] = value;
    }
    return attributes;
}

function decodeEntities(value) {
    return String(value)
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/&nbsp;/g, ' ');
}

function parseCompound(source) {
    let rest = source.trim();
    const compound = { tag: null, id: null, classes: [], attributes: [] };
    const tag = rest.match(/^[a-zA-Z][\w-]*/);
    if (tag) {
        compound.tag = tag[0].toUpperCase();
        rest = rest.slice(tag[0].length);
    }
    while (rest) {
        if (rest[0] === '.') {
            const match = rest.slice(1).match(/^[\w-]+/);
            if (!match) throw new Error(`Unsupported selector: ${source}`);
            compound.classes.push(match[0]);
            rest = rest.slice(1 + match[0].length);
        } else if (rest[0] === '#') {
            const match = rest.slice(1).match(/^[\w-]+/);
            if (!match) throw new Error(`Unsupported selector: ${source}`);
            compound.id = match[0];
            rest = rest.slice(1 + match[0].length);
        } else if (rest[0] === '[') {
            const end = rest.indexOf(']');
            if (end < 0) throw new Error(`Unclosed attribute selector: ${source}`);
            const body = rest.slice(1, end);
            const match = body.match(/^([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?$/);
            if (!match) throw new Error(`Unsupported attribute selector: ${source}`);
            compound.attributes.push({
                name: match[1],
                value: match[2] ?? match[3] ?? match[4],
            });
            rest = rest.slice(end + 1);
        } else {
            throw new Error(`Unsupported selector token: ${source}`);
        }
    }
    return compound;
}

function tokenizeSelector(source) {
    const tokens = [];
    let buffer = '';
    let bracketDepth = 0;
    let quote = null;
    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (quote) {
            buffer += character;
            if (character === quote) quote = null;
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            buffer += character;
            continue;
        }
        if (character === '[') bracketDepth += 1;
        if (character === ']') bracketDepth -= 1;
        if (bracketDepth === 0 && /\s/.test(character)) {
            if (buffer) {
                tokens.push(buffer);
                buffer = '';
            }
            continue;
        }
        if (bracketDepth === 0 && character === '>') {
            if (buffer) {
                tokens.push(buffer);
                buffer = '';
            }
            tokens.push('>');
            continue;
        }
        buffer += character;
    }
    if (buffer) tokens.push(buffer);
    return tokens;
}

function parseSelectorChain(source) {
    const tokens = tokenizeSelector(source.trim());
    const chain = [];
    let pendingCombinator = null;
    tokens.forEach((token) => {
        if (token === '>') {
            pendingCombinator = '>';
            return;
        }
        chain.push({
            compound: parseCompound(token),
            combinator: chain.length ? pendingCombinator || ' ' : null,
        });
        pendingCombinator = null;
    });
    return chain;
}

function matchesCompound(element, compound) {
    if (!element || !element.tagName) return false;
    if (compound.tag && element.tagName !== compound.tag) return false;
    if (compound.id && element.id !== compound.id) return false;
    for (const className of compound.classes) {
        if (!element.classList.contains(className)) return false;
    }
    for (const attribute of compound.attributes) {
        if (!element.hasAttribute(attribute.name)) return false;
        if (
            attribute.value !== undefined &&
            element.getAttribute(attribute.name) !== attribute.value
        ) {
            return false;
        }
    }
    return true;
}

function matchesChain(element, chain, index = chain.length - 1) {
    const part = chain[index];
    if (!part || !matchesCompound(element, part.compound)) return false;
    if (index === 0) return true;
    if (part.combinator === '>') {
        return (
            element.parentNode instanceof FakeElement &&
            matchesChain(element.parentNode, chain, index - 1)
        );
    }
    let ancestor = element.parentNode;
    while (ancestor instanceof FakeElement) {
        if (matchesChain(ancestor, chain, index - 1)) return true;
        ancestor = ancestor.parentNode;
    }
    return false;
}

function matchesSelector(element, selector) {
    return String(selector)
        .split(',')
        .some((part) => matchesChain(element, parseSelectorChain(part)));
}

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.attributes = {};
        this.dataset = {};
        this.classList = createClassList();
        this.children = [];
        this.parentNode = null;
        this.style = {};
        this.listeners = new Map();
        this._text = '';
        this._innerHTML = '';
        this.value = '';
        this.checked = false;
        this.type = '';
        this.valid = true;
        this.offsetTop = 0;
        this.offsetHeight = 0;
        this.focusCount = 0;
        this.clickCount = 0;
    }

    get className() {
        return this.getAttribute('class') || '';
    }

    set className(value) {
        this.setAttribute('class', value);
    }

    get id() {
        return this.getAttribute('id') || '';
    }

    set id(value) {
        this.setAttribute('id', value);
    }

    get hidden() {
        return this.hasAttribute('hidden');
    }

    set hidden(value) {
        if (value) this.setAttribute('hidden', '');
        else this.removeAttribute('hidden');
    }

    get disabled() {
        return this.hasAttribute('disabled');
    }

    set disabled(value) {
        if (value) this.setAttribute('disabled', '');
        else this.removeAttribute('disabled');
    }

    get textContent() {
        return this._text + this.children.map((child) => child.textContent).join('');
    }

    set textContent(value) {
        this._text = String(value ?? '');
        this.children = [];
        this._innerHTML = '';
    }

    get innerHTML() {
        return this._innerHTML;
    }

    set innerHTML(value) {
        this._innerHTML = String(value ?? '');
        this._text = '';
        this.children = [];
        parseHtmlInto(this, this._innerHTML);
    }

    setAttribute(name, value) {
        const stringValue = String(value ?? '');
        this.attributes[name] = stringValue;
        if (name === 'class') {
            this.classList = createClassList(stringValue);
        } else if (name === 'id') {
            this._id = stringValue;
        } else if (name === 'type') {
            this.type = stringValue;
        } else if (name === 'value') {
            this.value = stringValue;
        } else if (name === 'checked') {
            this.checked = true;
        } else if (name.startsWith('data-')) {
            this.dataset[datasetKey(name)] = stringValue;
        }
    }

    getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name)
            ? this.attributes[name]
            : null;
    }

    hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name);
    }

    removeAttribute(name) {
        delete this.attributes[name];
        if (name === 'class') this.classList = createClassList();
        else if (name.startsWith('data-')) delete this.dataset[datasetKey(name)];
    }

    appendChild(child) {
        if (child && typeof child === 'object') {
            child.parentNode = this;
            this.children.push(child);
        }
        return child;
    }

    remove() {
        if (!this.parentNode) return;
        const index = this.parentNode.children.indexOf(this);
        if (index >= 0) this.parentNode.children.splice(index, 1);
        this.parentNode = null;
    }

    matches(selector) {
        return matchesSelector(this, selector);
    }

    closest(selector) {
        let current = this;
        while (current instanceof FakeElement) {
            if (current.matches(selector)) return current;
            current = current.parentNode;
        }
        return null;
    }

    querySelectorAll(selector) {
        const results = [];
        const visit = (node) => {
            node.children.forEach((child) => {
                if (child.matches(selector)) results.push(child);
                visit(child);
            });
        };
        visit(this);
        return results;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    addEventListener(type, handler) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(handler);
    }

    removeEventListener(type, handler) {
        const handlers = this.listeners.get(type) || [];
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
    }

    dispatchEvent(event) {
        const dispatched = event || {};
        dispatched.type = dispatched.type || 'event';
        dispatched.target = dispatched.target || this;
        dispatched.defaultPrevented = Boolean(dispatched.defaultPrevented);
        dispatched.propagationStopped = false;
        dispatched.preventDefault =
            dispatched.preventDefault ||
            function preventDefault() {
                this.defaultPrevented = true;
            };
        dispatched.stopPropagation =
            dispatched.stopPropagation ||
            function stopPropagation() {
                this.propagationStopped = true;
            };
        let current = this;
        while (current instanceof FakeElement) {
            dispatched.currentTarget = current;
            const handlers = [...(current.listeners.get(dispatched.type) || [])];
            handlers.forEach((handler) => handler.call(current, dispatched));
            if (dispatched.propagationStopped) break;
            current = current.parentNode;
        }
        return !dispatched.defaultPrevented;
    }

    click() {
        this.clickCount += 1;
        this.dispatchEvent({ type: 'click', button: 0 });
    }

    focus() {
        this.focusCount += 1;
    }

    select() {}

    checkValidity() {
        return this.valid !== false;
    }

    reportValidity() {
        return this.checkValidity();
    }
}

function parseHtmlInto(parent, html) {
    const voidTags = new Set(['input', 'use', 'br', 'hr', 'img', 'meta', 'link']);
    const pattern = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+/g;
    const stack = [parent];
    let match;
    while ((match = pattern.exec(html))) {
        const token = match[0];
        if (token.startsWith('<!--')) continue;
        if (token.startsWith('</')) {
            const name = token
                .slice(2, -1)
                .trim()
                .toUpperCase();
            for (let index = stack.length - 1; index > 0; index -= 1) {
                if (stack[index].tagName === name) {
                    stack.length = index;
                    break;
                }
            }
            continue;
        }
        if (token.startsWith('<')) {
            const opening = token.match(/^<([a-zA-Z][\w-]*)([\s\S]*?)\/?>$/);
            if (!opening) continue;
            const name = opening[1];
            const element = new FakeElement(name);
            Object.entries(parseAttributes(opening[2])).forEach(([key, value]) => {
                element.setAttribute(key, value);
            });
            stack[stack.length - 1].appendChild(element);
            if (!voidTags.has(name.toLowerCase()) && !/\/>$/.test(token)) {
                stack.push(element);
            }
            continue;
        }
        stack[stack.length - 1]._text += decodeEntities(token);
    }
}

function makeElement(tag, attributes = {}, children = [], properties = {}) {
    const element = new FakeElement(tag);
    Object.entries(attributes).forEach(([key, value]) => {
        if (value === undefined || value === null || value === false) return;
        element.setAttribute(key, value === true ? '' : value);
    });
    Object.entries(properties).forEach(([key, value]) => {
        element[key] = value;
    });
    children.forEach((child) => element.appendChild(child));
    return element;
}

function createDocument() {
    const documentListeners = new Map();
    const body = makeElement('body');
    const document = {
        body,
        title: '',
        createElement(tag) {
            const element = makeElement(tag);
            document.createdElements.push(element);
            return element;
        },
        createElementNS(_namespace, tag) {
            return makeElement(tag);
        },
        addEventListener(type, handler) {
            if (!documentListeners.has(type)) documentListeners.set(type, []);
            documentListeners.get(type).push(handler);
        },
        removeEventListener(type, handler) {
            const handlers = documentListeners.get(type) || [];
            const index = handlers.indexOf(handler);
            if (index >= 0) handlers.splice(index, 1);
        },
        getElementById(id) {
            return body.querySelector(`#${id}`);
        },
        querySelector(selector) {
            return body.querySelector(selector);
        },
        querySelectorAll(selector) {
            return body.querySelectorAll(selector);
        },
        importNode(node) {
            return node;
        },
        createdElements: [],
        _listeners: documentListeners,
    };
    return document;
}

function flushAsync() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function createFakeTimers() {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    return {
        setTimeout(callback, delay = 0, ...args) {
            const id = nextId;
            nextId += 1;
            timers.set(id, {
                callback,
                args,
                due: now + Math.max(0, Number(delay) || 0),
            });
            return id;
        },
        clearTimeout(id) {
            timers.delete(id);
        },
        tick(ms) {
            const target = now + Math.max(0, Number(ms) || 0);
            while (true) {
                let next = null;
                for (const [id, timer] of timers) {
                    if (
                        timer.due <= target &&
                        (!next ||
                            timer.due < next.timer.due ||
                            (timer.due === next.timer.due && id < next.id))
                    ) {
                        next = { id, timer };
                    }
                }
                if (!next) break;
                timers.delete(next.id);
                now = next.timer.due;
                next.timer.callback(...next.timer.args);
            }
            now = target;
        },
        pendingCount() {
            return timers.size;
        },
    };
}

function deepClone(value) {
    return JSON.parse(JSON.stringify(value));
}

function plain(value) {
    return value === undefined ? undefined : deepClone(value);
}

function makeConfigSnapshot() {
    return {
        flask: {
            host: '0.0.0.0',
            port: 2024,
            username: 'admin',
            password: 'LEAKED_ADMIN_PASSWORD',
            secret_key: 'LEAKED_SECRET_KEY',
            scheduler: {
                timezone: 'Asia/Shanghai',
                default_interval: '1d',
            },
            filechangehandler: {
                timer_interval: 10,
                allowed_exts: ['.mkv', '.mp4'],
                allowed_path_keywords: ['/115/Public'],
                sync_other_device_enabled: false,
                sync_other_device_url: 'http://other/file_notify',
            },
        },
        logging: {
            level: 'INFO',
            retention_days: 7,
            max_entries: 20000,
            max_db_mb: 10,
        },
        storage_providers: {
            provider: 'clouddrive2',
            clouddrive2: {
                host: 'http://clouddrive2:19798',
                username: 'cloud-user',
                password: 'LEAKED_CD2_PASSWORD',
                timeout: 15,
            },
            openlist: {
                host: 'http://openlist:5244',
                username: 'open-user',
                password: 'LEAKED_OPENLIST_PASSWORD',
                timeout: 10,
            },
        },
        databases: {
            redis: {
                host: '127.0.0.1',
                port: 6379,
                username: 'default',
                password: 'LEAKED_REDIS_PASSWORD',
                db: 0,
                socket_timeout: 10,
                pool_enabled: true,
                celery_broker_db: 1,
                celery_result_db: 1,
                celery_worker_concurrency: 0,
            },
            sqlite: {
                path: 'app.sqlite',
                pool_timeout: 10,
                pool_size: 5,
            },
        },
        media_servers: {
            plex: {
                enabled: true,
                host: 'http://plex:32400',
                token: 'LEAKED_PLEX_TOKEN',
                isfile_based_scanning: false,
                path_mapping: {
                    enabled: true,
                    rules: [{ from: '/115/Public', to: '/plex/115' }],
                },
            },
            emby: {
                enabled: true,
                host: 'https://emby.example.com',
                api_key: 'LEAKED_EMBY_KEY',
                isfile_based_scanning: true,
                path_mapping: {
                    enabled: true,
                    rules: [{ from: '/115/Public', to: '/emby/115' }],
                },
            },
            embystrm: {
                enabled: true,
                host: 'https://emby.example.com/',
                api_key: 'LEAKED_STRM_KEY',
                isfile_based_scanning: true,
                path_mapping: {
                    enabled: true,
                    rules: [{ from: '/115/Public', to: '/strm/115' }],
                },
                strm: {
                    root_mapping: [
                        {
                            src: '/115/Public',
                            dest: '/mnt/strm/115',
                            mount: '/mnt/cd2/115',
                        },
                    ],
                    video_exts: ['.mkv', '.mp4'],
                    metadata_exts: ['.nfo', '.jpg'],
                    max_workers: 4,
                    enable_copy_metadata: true,
                    enable_clean_invalid_strm: true,
                    enable_clean_invalid_folders: true,
                    enable_clean_invalid_metadata: false,
                },
            },
        },
    };
}

function makeConfigResponse(overrides = {}) {
    return {
        status: 'success',
        message: '配置读取成功',
        data: {
            config: makeConfigSnapshot(),
            secrets_status: {
                'flask.password': true,
                'flask.secret_key': true,
                'storage_providers.clouddrive2.password': true,
                'storage_providers.openlist.password': true,
                'databases.redis.password': true,
                'media_servers.plex.token': true,
                'media_servers.emby.api_key': true,
                'media_servers.embystrm.api_key': true,
            },
            env_overrides: {
                'logging.level': { env: 'LOG_LEVEL', value: 'DEBUG' },
                'logging.retention_days': {
                    env: 'LOG_RETENTION_DAYS',
                    value: '14',
                },
            },
            env_readonly: {
                FLASK_DEBUG: '0',
                UPDATE_MTIME_ON_STARTUP: 'false',
                UPDATE_MTIME_OF_ALL: 'false',
                RATELIMIT_STORAGE_URI: 'redis://redacted@redis:6379/0',
            },
            pending_restart: true,
            pending_restart_fields: ['flask.port'],
            config_writable: true,
            config_path: '/config/config.yaml',
            loaded_version: 'v1',
            disk_version: 'v1',
            service_status_text: 'CloudDrive2·EmbyStrm',
            ...overrides,
        },
    };
}

function makeBackupResponse() {
    return {
        status: 'success',
        message: '备份列表读取成功',
        data: {
            backups: [
                {
                    name: 'config-20261231-auto.yaml',
                    kind: 'auto',
                    size_bytes: 1024,
                    size_display: '1.0 KiB',
                    created_at: '2026-12-31T10:00:00Z',
                    note: '保存前自动备份',
                },
                {
                    name: 'manual 2.yaml',
                    kind: 'manual',
                    size_bytes: 2048,
                    size_display: '2.0 KiB',
                    created_at: '2026-12-31T11:00:00Z',
                    note: '手动备份',
                },
            ],
            backup_dir: '/config/backups',
            max_auto_backups: 10,
        },
    };
}

function createField(parent, field, options = {}) {
    const wrapper = makeElement('label', {
        class: `form-field${options.switch ? ' form-field--switch' : ''}`,
        'data-field': field,
    });
    const labelRow = makeElement('span', { class: 'form-label-row' });
    if (options.envLock) {
        const badge = makeElement(
            'span',
            { class: 'badge badge--warning', 'data-env-lock': '', hidden: '' },
            [],
        );
        labelRow.appendChild(badge);
    }
    wrapper.appendChild(labelRow);

    let control;
    if (options.switch) {
        control = makeElement('input', {
            type: 'checkbox',
            'data-setting': field,
        });
    } else if (options.select) {
        control = makeElement('select', { 'data-setting': field });
        (options.options || []).forEach((value) => {
            control.appendChild(makeElement('option', { value }));
        });
        control.value = options.options?.[0] || '';
    } else {
        control = makeElement('input', {
            type: options.type || 'text',
            'data-setting': field,
        });
        if (options.secret) control.setAttribute('data-secret', '');
        if (options.nonclearable) control.setAttribute('data-secret-nonclearable', '');
        if (options.placeholder) {
            control.setAttribute('placeholder', options.placeholder);
        }
    }
    control.valid = true;
    wrapper.appendChild(control);

    if (options.clearSecret) {
        const clearLabel = makeElement('label', { class: 'secret-clear' }, [
            makeElement('input', {
                type: 'checkbox',
                'data-clear-secret': options.clearSecret,
            }),
        ]);
        wrapper.appendChild(clearLabel);
    }
    wrapper.appendChild(
        makeElement('span', {
            class: 'field-error',
            'data-field-error': '',
            hidden: '',
        }),
    );
    if (options.secret) {
        wrapper.appendChild(
            makeElement('span', {
                class: 'badge badge--muted',
                'data-secret-status': field,
            }),
        );
    }
    parent.appendChild(wrapper);
    return { wrapper, control };
}

function createTokenEditor(parent, field, mode) {
    const editor = makeElement(
        'div',
        {
            class: 'form-field settings-token-editor',
            'data-token-editor': '',
            'data-token-mode': mode,
            'data-setting': field,
        },
        [
            makeElement('div', { class: 'settings-token-editor__box', 'data-token-list': '' }),
            makeElement('input', { type: 'text', 'data-token-input': '' }),
            makeElement('button', { type: 'button', 'data-token-add': '' }),
            makeElement('span', {
                class: 'field-error',
                'data-field-error': '',
                hidden: '',
            }),
        ],
    );
    parent.appendChild(editor);
    return editor;
}

function createRowsEditor(parent, field, columns) {
    const editor = makeElement(
        'div',
        {
            class: 'form-field settings-rows-editor',
            'data-rows-editor': '',
            'data-setting': field,
            'data-row-columns': columns.join(','),
        },
        [
            makeElement('div', { class: 'settings-rows', 'data-rows': '' }),
            makeElement('button', { type: 'button', 'data-row-add': '' }),
            makeElement('span', {
                class: 'field-error',
                'data-field-error': '',
                hidden: '',
            }),
        ],
    );
    parent.appendChild(editor);
    return editor;
}

function createConnectionScope(tag, attributes, target) {
    const scope = makeElement(tag, {
        ...attributes,
        'data-connection-scope': target,
    });
    const button = makeElement(
        'button',
        {
            type: 'button',
            class: 'btn btn-secondary btn--sm settings-connection-test',
            'data-connection-test': target,
        },
    );
    button.innerHTML =
        '<span data-connection-test-label="">测试连通性</span>';
    const result = makeElement('div', {
        class: 'settings-connection-result',
        'data-connection-result': target,
        hidden: '',
    });
    scope.appendChild(button);
    scope.appendChild(result);
    return { scope, button, result };
}

function createSettingsDom(section = 'general') {
    const root = makeElement('main', {
        class: 'main-panel',
        'data-settings-root': '',
        'data-current-section': section,
    });
    const loading = makeElement('div', { 'data-settings-loading': '' });
    const loadError = makeElement('div', { 'data-settings-load-error': '', hidden: '' }, [
        makeElement('p', { 'data-settings-load-error-text': '' }),
        makeElement('button', { 'data-settings-action': 'retry' }),
    ]);
    const scroll = makeElement('div', { 'data-settings-scroll': '', hidden: '' });
    const form = makeElement('form', {
        'data-settings-form': '',
        id: 'settings-form',
    });
    const formError = makeElement('div', { 'data-settings-form-error': '', hidden: '' });
    form.appendChild(formError);
    if (section === 'backup') form.setAttribute('hidden', '');
    scroll.appendChild(form);

    const general = makeElement('div', {
        'data-settings-panel': 'general',
        hidden: section === 'general' ? null : '',
    });
    createField(general, 'flask.host');
    createField(general, 'flask.port', { type: 'number' });
    createField(general, 'flask.username');
    createField(general, 'flask.password', { type: 'password', secret: true });
    createField(general, 'flask.secret_key', {
        type: 'password',
        secret: true,
        nonclearable: true,
    });
    createField(general, 'logging.level', {
        select: true,
        options: ['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'],
        envLock: true,
    });
    createField(general, 'logging.retention_days', {
        type: 'number',
        envLock: true,
    });
    createField(general, 'logging.max_entries', {
        type: 'number',
        envLock: true,
    });
    createField(general, 'logging.max_db_mb', {
        type: 'number',
        envLock: true,
    });
    form.appendChild(general);

    const scheduler = makeElement('div', {
        'data-settings-panel': 'scheduler',
        hidden: section === 'scheduler' ? null : '',
    });
    createField(scheduler, 'flask.scheduler.timezone');
    createField(scheduler, 'flask.scheduler.default_interval');
    createField(scheduler, 'flask.filechangehandler.timer_interval', { type: 'number' });
    createTokenEditor(
        scheduler,
        'flask.filechangehandler.allowed_exts',
        'extension',
    );
    createTokenEditor(
        scheduler,
        'flask.filechangehandler.allowed_path_keywords',
        'text',
    );
    createField(scheduler, 'flask.filechangehandler.sync_other_device_enabled', {
        switch: true,
    });
    createField(scheduler, 'flask.filechangehandler.sync_other_device_url');
    form.appendChild(scheduler);

    const storage = makeElement('div', {
        'data-settings-panel': 'storage',
        hidden: section === 'storage' ? null : '',
    });
    createField(storage, 'storage_providers.provider', {
        select: true,
        options: ['clouddrive2', 'openlist'],
    }).control.setAttribute('data-provider-select', '');
    const connectionControls = {};
    const cloudDriveScope = createConnectionScope('div', {
        'data-provider-panel': 'clouddrive2',
    }, 'clouddrive2');
    const cloudDrive = cloudDriveScope.scope;
    connectionControls.clouddrive2 = cloudDriveScope;
    createField(cloudDrive, 'storage_providers.clouddrive2.host');
    createField(cloudDrive, 'storage_providers.clouddrive2.username');
    createField(cloudDrive, 'storage_providers.clouddrive2.password', {
        type: 'password',
        secret: true,
        clearSecret: 'storage_providers.clouddrive2.password',
    });
    createField(cloudDrive, 'storage_providers.clouddrive2.timeout', { type: 'number' });
    storage.appendChild(cloudDrive);
    const openListScope = createConnectionScope('div', {
        'data-provider-panel': 'openlist',
        hidden: '',
    }, 'openlist');
    const openList = openListScope.scope;
    connectionControls.openlist = openListScope;
    createField(openList, 'storage_providers.openlist.host');
    createField(openList, 'storage_providers.openlist.username');
    createField(openList, 'storage_providers.openlist.password', {
        type: 'password',
        secret: true,
        clearSecret: 'storage_providers.openlist.password',
    });
    createField(openList, 'storage_providers.openlist.timeout', { type: 'number' });
    storage.appendChild(openList);

    const redisScope = createConnectionScope('article', {}, 'redis');
    const redis = redisScope.scope;
    connectionControls.redis = redisScope;
    [
        ['databases.redis.host', 'text'],
        ['databases.redis.port', 'number'],
        ['databases.redis.username', 'text'],
        ['databases.redis.db', 'number'],
        ['databases.redis.socket_timeout', 'number'],
        ['databases.redis.celery_broker_db', 'number'],
        ['databases.redis.celery_result_db', 'number'],
        ['databases.redis.celery_worker_concurrency', 'number'],
    ].forEach(([field, type]) => createField(redis, field, { type }));
    createField(redis, 'databases.redis.password', {
        type: 'password',
        secret: true,
        clearSecret: 'databases.redis.password',
    });
    createField(redis, 'databases.redis.pool_enabled', { switch: true });
    storage.appendChild(redis);

    const sqliteScope = createConnectionScope('article', {}, 'sqlite');
    const sqlite = sqliteScope.scope;
    connectionControls.sqlite = sqliteScope;
    [
        ['databases.sqlite.path', 'text'],
        ['databases.sqlite.pool_timeout', 'number'],
        ['databases.sqlite.pool_size', 'number'],
    ].forEach(([field, type]) => createField(sqlite, field, { type }));
    storage.appendChild(sqlite);
    form.appendChild(storage);

    const media = makeElement('div', {
        'data-settings-panel': 'media',
        hidden: section === 'media' ? null : '',
    });
    const conflict = makeElement('div', { 'data-emby-conflict': '', hidden: '' });
    media.appendChild(conflict);
    ['plex', 'emby', 'embystrm'].forEach((server, index) => {
        const serverScope = createConnectionScope('article', {}, server);
        const serverCard = serverScope.scope;
        connectionControls[server] = serverScope;
        createField(serverCard, `media_servers.${server}.enabled`, { switch: true });
        createField(serverCard, `media_servers.${server}.host`);
        createField(
            serverCard,
            `media_servers.${server}.${index === 0 ? 'token' : 'api_key'}`,
            {
                type: 'password',
                secret: true,
                clearSecret: `media_servers.${server}.${index === 0 ? 'token' : 'api_key'}`,
            },
        );
        createField(serverCard, `media_servers.${server}.isfile_based_scanning`, {
            switch: true,
        });
        createField(serverCard, `media_servers.${server}.path_mapping.enabled`, {
            switch: true,
        });
        createRowsEditor(
            serverCard,
            `media_servers.${server}.path_mapping.rules`,
            ['from', 'to'],
        );
        media.appendChild(serverCard);
    });
    const embystrmCard = connectionControls.embystrm.scope;
    createRowsEditor(embystrmCard, 'media_servers.embystrm.strm.root_mapping', [
        'src',
        'dest',
        'mount',
    ]);
    createTokenEditor(embystrmCard, 'media_servers.embystrm.strm.video_exts', 'extension');
    createTokenEditor(embystrmCard, 'media_servers.embystrm.strm.metadata_exts', 'extension');
    createField(embystrmCard, 'media_servers.embystrm.strm.max_workers', { type: 'number' });
    [
        'enable_copy_metadata',
        'enable_clean_invalid_strm',
        'enable_clean_invalid_folders',
        'enable_clean_invalid_metadata',
    ].forEach((name) => {
        createField(embystrmCard, `media_servers.embystrm.strm.${name}`, { switch: true });
    });
    form.appendChild(media);

    const backup = makeElement('div', {
        'data-settings-panel': 'backup',
        hidden: section === 'backup' ? null : '',
    });
    const backupNote = makeElement('input', { 'data-backup-note': '' });
    const backupList = makeElement('tbody', { 'data-backup-list': '' });
    backup.appendChild(
        makeElement('button', {
            type: 'button',
            'data-settings-action': 'create-backup',
        }),
    );
    backup.appendChild(
        makeElement('button', {
            type: 'button',
            'data-settings-action': 'full-export',
        }),
    );
    backup.appendChild(backupNote);
    backup.appendChild(backupList);
    backup.appendChild(makeElement('code', { 'data-backup-dir': '' }));
    backup.appendChild(makeElement('span', { 'data-backup-meta': '' }));
    backup.appendChild(makeElement('ul', { 'data-pending-fields': '' }));
    backup.appendChild(makeElement('ul', { 'data-env-readonly': '' }));
    backup.appendChild(makeElement('code', { 'data-config-path': '' }));
    backup.appendChild(makeElement('span', { 'data-config-writable': '' }));
    backup.appendChild(makeElement('code', { 'data-loaded-version': '' }));
    backup.appendChild(makeElement('code', { 'data-disk-version': '' }));
    ['general', 'scheduler', 'storage', 'media'].forEach((name, index) => {
        backup.appendChild(
            makeElement('button', {
                type: 'button',
                'data-reset-section': name,
                'data-reset-order': String(index),
            }),
        );
    });
    scroll.appendChild(backup);

    const footer = makeElement('footer', {
        'data-settings-footer': '',
        hidden: section === 'backup' ? '' : null,
    });
    footer.appendChild(makeElement('span', { 'data-dirty-label': '' }));
    footer.appendChild(
        makeElement('button', {
            type: 'button',
            'data-settings-action': 'discard',
        }),
    );
    footer.appendChild(
        makeElement('button', {
            type: 'button',
            'data-settings-action': 'save',
        }),
    );

    const pendingBanner = makeElement('a', { 'data-pending-banner': '', hidden: '' });
    pendingBanner.appendChild(makeElement('span', { 'data-pending-count': '' }));
    const effectBadge = makeElement('span', { 'data-settings-effect-badge': '' });
    const saveResult = makeElement('div', { 'data-settings-save-result': '', hidden: '' });
    root.appendChild(loading);
    root.appendChild(loadError);
    root.appendChild(scroll);
    root.appendChild(footer);
    root.appendChild(pendingBanner);
    root.appendChild(effectBadge);
    root.appendChild(saveResult);

    const restartStatus = makeElement(
        'span',
        {
            class: 'settings-restart-status',
            'data-restart-status': '',
            role: 'status',
            hidden: '',
        },
        [],
        { textContent: '服务正在重启，等待重新连接…' },
    );
    const restartButton = makeElement(
        'button',
        {
            type: 'button',
            class: 'btn btn-secondary settings-restart-button',
            'data-settings-action': 'restart-service',
            'data-restart-button': '',
            title: '重启服务',
        },
        [
            makeElement('span', {
                class: 'settings-restart-button__dot',
                'aria-hidden': 'true',
            }),
            makeElement(
                'span',
                { 'data-restart-label': '' },
                [],
                { textContent: '重启服务' },
            ),
        ],
    );
    root.appendChild(restartStatus);
    root.appendChild(restartButton);

    if (section !== 'backup') {
        root.appendChild(
            makeElement('button', {
                type: 'button',
                'data-settings-action': 'reset-default',
            }),
        );
        root.appendChild(
            makeElement('button', {
                type: 'button',
                'data-settings-action': 'full-export',
            }),
        );
    }

    const passwordInput = makeElement('input', {
        type: 'password',
        'data-export-password': '',
    });
    const passwordError = makeElement('p', {
        'data-export-password-error': '',
        hidden: '',
    });
    const passwordSubmit = makeElement('button', {
        type: 'submit',
        'data-export-password-submit': '',
    });
    const passwordForm = makeElement('form', { id: 'settings-password-form' }, [
        passwordInput,
        passwordError,
        passwordSubmit,
    ]);
    const passwordDialog = makeElement(
        'dialog',
        { id: 'settings-password-dialog' },
        [passwordForm],
    );
    passwordDialog.open = false;
    passwordDialog.showModal = function showModal() {
        this.open = true;
        this.setAttribute('open', '');
    };
    passwordDialog.close = function close(value = 'cancel') {
        this.open = false;
        this.removeAttribute('open');
        this.returnValue = value;
        this.dispatchEvent({ type: 'close' });
    };

    const resetSummary = makeElement('p', { 'data-reset-summary': '' });
    const resetChanges = makeElement('div', { 'data-reset-changes': '' });
    const resetError = makeElement('p', { 'data-reset-error': '', hidden: '' });
    const resetConfirm = makeElement('button', {
        type: 'button',
        'data-reset-confirm': '',
        disabled: '',
    });
    const resetDialog = makeElement(
        'dialog',
        { id: 'settings-reset-dialog' },
        [resetSummary, resetChanges, resetError, resetConfirm],
    );
    resetDialog.open = false;
    resetDialog.showModal = function showModal() {
        this.open = true;
        this.setAttribute('open', '');
    };
    resetDialog.close = function close(value = 'cancel') {
        this.open = false;
        this.removeAttribute('open');
        this.returnValue = value;
        this.dispatchEvent({ type: 'close' });
    };
    root.appendChild(passwordDialog);
    root.appendChild(resetDialog);

    return {
        root,
        loading,
        loadError,
        scroll,
        form,
        formError,
        footer,
        pendingBanner,
        effectBadge,
        saveResult,
        backupNote,
        backupList,
        passwordDialog,
        passwordForm,
        passwordInput,
        passwordError,
        passwordSubmit,
        resetDialog,
        resetSummary,
        resetChanges,
        resetError,
        resetConfirm,
        restartButton,
        restartStatus,
        connectionControls,
    };
}

function createSettingsHarness(options = {}) {
    const section = options.section || 'general';
    const dom = createSettingsDom(section);
    const document = createDocument();
    const sidebarStatus = makeElement(
        'small',
        {
            id: 'sidebar-service-status',
            'data-service-status': '',
            title: 'CloudDrive2·EmbyStrm',
        },
        [],
        { textContent: 'CloudDrive2·EmbyStrm' },
    );
    document.body.appendChild(sidebarStatus);
    document.body.appendChild(dom.root);
    const calls = [];
    const toasts = [];
    const confirms = [];
    const fetchCalls = [];
    const objectUrls = [];
    const revokedUrls = [];
    const locationAssignments = [];
    let lifecycle = null;
    let fetchImpl = options.fetch;
    let confirmResult = true;
    const timerApi = options.timers || {
        setTimeout,
        clearTimeout,
    };
    const apiHandler =
        options.api ||
        ((url) => {
            if (url === '/settings/config/') return Promise.resolve(makeConfigResponse());
            if (url === '/settings/backups/') return Promise.resolve(makeBackupResponse());
            throw new Error(`Unexpected API request: ${url}`);
        });

    const App = {
        async api(url, apiOptions = {}) {
            const call = {
                url,
                method: apiOptions.method || 'GET',
                body: apiOptions.body,
                signal: apiOptions.signal,
            };
            calls.push(call);
            return apiHandler(url, apiOptions, calls.length);
        },
        registerPage(name, registeredLifecycle) {
            if (name === 'settings') lifecycle = registeredLifecycle;
        },
        escapeHtml(value) {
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
        },
        setButtonBusy(button, busy, busyText = '处理中…') {
            if (!button) return;
            if (busy) {
                if (!Object.prototype.hasOwnProperty.call(button, '_originalHtml')) {
                    button._originalHtml = button.innerHTML;
                }
                button.disabled = true;
                button.textContent = busyText;
            } else {
                button.disabled = false;
                if (Object.prototype.hasOwnProperty.call(button, '_originalHtml')) {
                    button.innerHTML = button._originalHtml;
                    delete button._originalHtml;
                }
            }
        },
        toast(message, type = 'success') {
            toasts.push({ message, type });
        },
        async confirm(configuration) {
            confirms.push(configuration);
            return confirmResult;
        },
    };

    class UrlClass extends URL {
        static createObjectURL(blob) {
            const url = `blob:test-${objectUrls.length + 1}`;
            objectUrls.push({ url, blob });
            return url;
        }
        static revokeObjectURL(url) {
            revokedUrls.push(url);
        }
    }
    const window = {
        App,
        document,
        location: {
            href: `http://localhost/?page=settings&section=${section}`,
            assign(url) {
                locationAssignments.push(String(url));
            },
        },
        URL: UrlClass,
        setTimeout: timerApi.setTimeout,
        clearTimeout: timerApi.clearTimeout,
        requestAnimationFrame(callback) {
            return timerApi.setTimeout(callback, 0);
        },
    };
    const context = {
        window,
        document,
        App,
        URL: UrlClass,
        Blob,
        AbortController,
        console,
        setTimeout: timerApi.setTimeout,
        clearTimeout: timerApi.clearTimeout,
        fetch: async (url, fetchOptions = {}) => {
            fetchCalls.push({ url, ...fetchOptions });
            if (!fetchImpl) throw new Error('fetch was not configured');
            return fetchImpl(url, fetchOptions);
        },
    };
    vm.runInNewContext(SETTINGS_SOURCE, context, { filename: 'settings.js' });

    return {
        dom,
        sidebarStatus,
        document,
        window,
        App,
        calls,
        toasts,
        confirms,
        fetchCalls,
        objectUrls,
        revokedUrls,
        locationAssignments,
        get lifecycle() {
            return lifecycle;
        },
        setFetch(handler) {
            fetchImpl = handler;
        },
        setConfirmResult(value) {
            confirmResult = Boolean(value);
        },
        mount() {
            lifecycle.mount(dom.root);
        },
        unmount() {
            lifecycle.unmount();
        },
    };
}

function createElementWithListeners(tag, options = {}) {
    const element = makeElement(tag, options.attributes || {}, [], options.properties || {});
    element.offsetTop = options.offsetTop || 0;
    element.offsetHeight = options.offsetHeight || 56;
    return element;
}

function createAppHarness(initialUrl = 'http://localhost/?page=settings&section=media') {
    const document = createDocument();
    const windowListeners = new Map();
    const resizeCallbacks = [];
    const observed = [];
    const main = makeElement('main', {
        class: 'main-panel',
        'data-page': 'settings',
    });
    const notch = makeElement('span', { class: 'nav-notch' });
    notch.offsetHeight = 56;
    const monitor = createElementWithListeners('a', {
        attributes: { class: 'nav-item', 'data-nav': 'monitor' },
        offsetTop: 0,
    });
    const files = createElementWithListeners('a', {
        attributes: { class: 'nav-item', 'data-nav': 'files' },
        offsetTop: 64,
    });
    const logs = createElementWithListeners('a', {
        attributes: { class: 'nav-item', 'data-nav': 'logs' },
        offsetTop: 128,
    });
    const settingsTrigger = createElementWithListeners('a', {
        attributes: {
            class: 'nav-item nav-item--settings',
            'data-nav': 'settings',
            href: 'http://localhost/?page=settings&section=general',
        },
        offsetTop: 192,
    });
    const submenu = makeElement('div', {
        class: 'nav-tree',
        'data-settings-subnav': '',
    });
    const subitems = ['general', 'scheduler', 'storage', 'media', 'backup'].map(
        (name, index) => {
            const item = makeElement('a', {
                class: 'nav-subitem',
                'data-settings-section': name,
                href: `http://localhost/?page=settings&section=${name}`,
            });
            item.offsetTop = 240 + index * 34;
            submenu.appendChild(item);
            return item;
        },
    );
    const group = makeElement('div', {
        class: 'nav-group nav-group--settings',
        'data-settings-nav-group': '',
    }, [settingsTrigger, submenu]);
    const nav = makeElement(
        'nav',
        { class: 'sidebar__nav', id: 'sidebar-nav' },
        [notch, monitor, files, logs, group],
    );
    const sidebar = makeElement('aside', { class: 'sidebar' }, [nav]);
    const progress = makeElement('div', {
        class: 'pjax-progress',
        id: 'pjax-progress',
    });
    document.body.appendChild(main);
    document.body.appendChild(sidebar);
    document.body.appendChild(progress);
    document.querySelector('.main-panel[data-page]');

    let currentUrl = new URL(initialUrl);
    const location = {
        get href() {
            return currentUrl.href;
        },
        set href(value) {
            currentUrl = new URL(value, currentUrl.href);
        },
        get origin() {
            return currentUrl.origin;
        },
        get pathname() {
            return currentUrl.pathname;
        },
        get search() {
            return currentUrl.search;
        },
        get hash() {
            return currentUrl.hash;
        },
        assign() {},
    };
    const history = {
        state: null,
        scrollRestoration: 'auto',
        pushState(state, _title, url) {
            this.state = state;
            location.href = url;
        },
        replaceState(state) {
            this.state = state;
        },
    };
    class ResizeObserver {
        constructor(callback) {
            resizeCallbacks.push(callback);
            this.callback = callback;
        }
        observe(element) {
            observed.push(element);
        }
        disconnect() {
            this.disconnected = true;
        }
    }
    const window = {
        location,
        history,
        document,
        scrollY: 0,
        scrollTo() {},
        matchMedia() {
            return { matches: false };
        },
        addEventListener(type, handler) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(handler);
        },
        setTimeout,
        clearTimeout,
        requestAnimationFrame(callback) {
            return setTimeout(callback, 0);
        },
        URL,
        AbortController,
        Headers,
        FormData,
        ResizeObserver,
    };
    const context = {
        window,
        document,
        history,
        location,
        fetch: async () => {
            throw new Error('fetch should not be called in this harness');
        },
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
    (document._listeners.get('DOMContentLoaded') || []).forEach((handler) => handler());

    return {
        app: window.App,
        document,
        window,
        main,
        nav,
        notch,
        group,
        settingsTrigger,
        submenu,
        subitems,
        monitor,
        files,
        logs,
        resizeCallbacks,
        observed,
        windowListeners,
    };
}

function testSidebarTreeAndPjaxSync() {
    const harness = createAppHarness();
    const { app } = harness;

    assert.equal(
        app.pjax.pageNameForUrl(
            new URL('http://localhost/?page=settings&section=storage'),
        ),
        'settings',
    );
    assert.equal(
        app.pjax.isPjaxPageUrl(
            new URL('http://localhost/?page=settings&section=media'),
        ),
        true,
    );
    assert.equal(harness.group.classList.contains('is-expanded'), true);
    assert.equal(harness.settingsTrigger.classList.contains('is-active'), true);
    assert.equal(harness.subitems[3].classList.contains('is-active'), true);
    assert.equal(harness.settingsTrigger.getAttribute('aria-expanded'), 'true');
    assert.equal(harness.notch.style.transform, 'translateY(192px)');
    assert.equal(harness.notch.style.height, '56px');
    assert.equal(harness.notch.classList.contains('is-ready'), true);
    assert.equal(harness.resizeCallbacks.length, 1);
    assert.ok(harness.observed.includes(harness.nav));
    assert.ok(harness.observed.includes(harness.group));

    const toggleEvent = { type: 'click', button: 0 };
    harness.settingsTrigger.dispatchEvent(toggleEvent);
    assert.equal(toggleEvent.defaultPrevented, true);
    assert.equal(toggleEvent.propagationStopped, true);
    assert.equal(harness.group.classList.contains('is-expanded'), false);
    assert.equal(harness.settingsTrigger.getAttribute('aria-expanded'), 'false');
    assert.equal(harness.subitems[3].getAttribute('tabindex'), '-1');

    harness.settingsTrigger.dispatchEvent({ type: 'click', button: 0 });
    assert.equal(harness.group.classList.contains('is-expanded'), true);
    assert.equal(harness.subitems[3].getAttribute('tabindex'), null);

    app.pjax.syncSidebarForUrl(
        new URL('http://localhost/?page=settings&section=general'),
        true,
    );
    assert.equal(harness.subitems[0].classList.contains('is-active'), true);
    assert.equal(harness.subitems[3].classList.contains('is-active'), false);
    assert.equal(harness.notch.style.transform, 'translateY(192px)');

    app.pjax.syncSidebarForUrl(new URL('http://localhost/?page=logs'), true);
    assert.equal(harness.group.classList.contains('is-expanded'), false);
    assert.equal(harness.logs.classList.contains('is-active'), true);
    assert.equal(harness.subitems[0].classList.contains('is-active'), false);
    assert.equal(harness.notch.style.transform, 'translateY(128px)');

    app.pjax.syncSidebarForUrl(
        new URL('http://localhost/?page=settings&section=backup'),
        true,
    );
    harness.settingsTrigger.offsetTop = 230;
    harness.resizeCallbacks[0]();
    assert.equal(harness.notch.style.transform, 'translateY(230px)');
    assert.equal(harness.subitems[4].classList.contains('is-active'), true);
}

async function testSettingsHydrationSecretsAndSaveFlow() {
    let putCount = 0;
    const harness = createSettingsHarness({
        section: 'general',
        api(url, options) {
            if (url === '/settings/config/' && (!options.method || options.method === 'GET')) {
                return Promise.resolve(makeConfigResponse());
            }
            if (url === '/settings/config/' && options.method === 'PUT') {
                putCount += 1;
                if (putCount === 1) {
                    const error = new Error('字段校验失败');
                    error.payload = {
                        status: 'error',
                        message: '字段校验失败',
                        data: { errors: { 'flask.port': '端口必须在 1–65535 之间' } },
                    };
                    throw error;
                }
                return Promise.resolve({
                    status: 'success',
                    message: '配置已保存',
                    data: {
                        applied_hot: ['flask.host'],
                        requires_restart: true,
                        pending_restart: true,
                        pending_restart_fields: ['flask.port'],
                        backup_created: {
                            name: 'config-before-save.yaml',
                            kind: 'auto',
                            size_bytes: 2048,
                            size_display: '2.0 KiB',
                            created_at: '2026-12-31T12:00:00Z',
                            note: '',
                        },
                        warnings: ['重启容器后端口变更才会生效'],
                        config_snapshot: {
                            ...makeConfigSnapshot(),
                            flask: {
                                ...makeConfigSnapshot().flask,
                                host: '127.0.0.1',
                            },
                        },
                    },
                });
            }
            throw new Error(`Unexpected API request: ${options.method || 'GET'} ${url}`);
        },
    });
    harness.mount();
    await flushAsync();
    await flushAsync();

    const { root, pendingBanner, effectBadge, saveResult } = harness.dom;
    const control = (field) =>
        root.querySelector(`[data-setting="${field}"]`);
    assert.equal(harness.calls[0].url, '/settings/config/');
    assert.equal(control('flask.host').value, '0.0.0.0');
    assert.equal(control('flask.port').value, '2024');
    assert.equal(control('flask.username').value, 'admin');
    assert.equal(control('logging.level').value, 'DEBUG');
    assert.equal(control('logging.level').disabled, true);
    assert.equal(control('logging.retention_days').value, '14');
    assert.equal(control('logging.retention_days').disabled, true);
    assert.equal(
        root
            .querySelector('[data-field="logging.level"]')
            .querySelector('[data-env-lock]')
            .hidden,
        false,
    );
    assert.equal(pendingBanner.hidden, false);
    assert.equal(
        root.querySelector('[data-pending-count]').textContent,
        '1',
    );

    const secrets = root.querySelectorAll('[data-secret]');
    assert.ok(secrets.length >= 6);
    secrets.forEach((secret) => assert.equal(secret.value, ''));
    assert.match(
        root.querySelector('[data-secret-status="flask.password"]').textContent,
        /已配置，留空保持不变/,
    );

    const hostInput = control('flask.host');
    hostInput.value = '127.0.0.1';
    hostInput.dispatchEvent({ type: 'input' });
    assert.match(
        root.querySelector('[data-dirty-label]').textContent,
        /未保存/,
    );
    root.querySelector('[data-settings-action="save"]').click();
    await flushAsync();
    await flushAsync();

    const firstPut = harness.calls.find(
        (call) => call.method === 'PUT',
    );
    assert.equal(firstPut.url, '/settings/config/');
    assert.deepEqual(firstPut.body.section, 'general');
    assert.equal(firstPut.body.values['flask.host'], '127.0.0.1');
    assert.equal(
        Object.prototype.hasOwnProperty.call(firstPut.body.values, 'flask.password'),
        false,
    );
    assert.equal(
        Object.prototype.hasOwnProperty.call(
            firstPut.body.values,
            'flask.secret_key',
        ),
        false,
    );
    assert.deepEqual(plain(firstPut.body.clear_secrets), []);
    assert.equal(
        root.querySelector('[data-field="flask.port"]').classList.contains('is-invalid'),
        true,
    );
    assert.match(
        root
            .querySelector('[data-field="flask.port"]')
            .querySelector('[data-field-error]').textContent,
        /1–65535/,
    );
    assert.equal(root.querySelector('[data-settings-form-error]').hidden, false);

    root.querySelector('[data-settings-action="save"]').click();
    await flushAsync();
    await flushAsync();
    assert.equal(putCount, 2);
    assert.match(effectBadge.textContent, /待重启/);
    assert.match(saveResult.innerHTML, /热生效/);
    assert.match(saveResult.innerHTML, /需重启/);
    assert.match(saveResult.innerHTML, /config-before-save\.yaml/);
    assert.match(saveResult.innerHTML, /重启容器后端口变更才会生效/);
    assert.equal(saveResult.hidden, false);
    assert.equal(pendingBanner.hidden, false);
    assert.equal(
        root.querySelector('[data-pending-count]').textContent,
        '1',
    );

    const storageHarness = createSettingsHarness({
        section: 'storage',
        api(url, options) {
            if (url === '/settings/config/' && options.method !== 'PUT') {
                return Promise.resolve(makeConfigResponse());
            }
            if (url === '/settings/config/' && options.method === 'PUT') {
                return Promise.resolve({
                    status: 'success',
                    message: '已保存',
                    data: {
                        applied_hot: ['storage_providers.clouddrive2.password'],
                        requires_restart: false,
                        pending_restart: false,
                        pending_restart_fields: [],
                    },
                });
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    storageHarness.mount();
    await flushAsync();
    await flushAsync();
    const clearCheckbox = storageHarness.dom.root.querySelector(
        '[data-clear-secret="storage_providers.clouddrive2.password"]',
    );
    const storagePassword = storageHarness.dom.root.querySelector(
        '[data-setting="storage_providers.clouddrive2.password"]',
    );
    assert.equal(storagePassword.value, '');
    clearCheckbox.checked = true;
    clearCheckbox.dispatchEvent({ type: 'change' });
    assert.equal(storagePassword.disabled, true);
    storageHarness.dom.root
        .querySelector('[data-settings-action="save"]')
        .click();
    await flushAsync();
    await flushAsync();
    const storagePut = storageHarness.calls.find((call) => call.method === 'PUT');
    assert.deepEqual(plain(storagePut.body.clear_secrets), [
        'storage_providers.clouddrive2.password',
    ]);
    assert.equal(
        Object.prototype.hasOwnProperty.call(
            storagePut.body.values,
            'storage_providers.clouddrive2.password',
        ),
        false,
    );
    storageHarness.unmount();
    harness.unmount();
}

async function testSchedulerHydrationAndTokenEditors() {
    const schedulerSnapshot = makeConfigSnapshot();
    schedulerSnapshot.flask.scheduler.timezone = 'UTC';
    schedulerSnapshot.flask.scheduler.default_interval = '2h';
    schedulerSnapshot.flask.filechangehandler.timer_interval = 30;
    schedulerSnapshot.flask.filechangehandler.allowed_exts = [
        'mkv',
        '.MP4',
        '.mkv',
    ];
    schedulerSnapshot.flask.filechangehandler.allowed_path_keywords = [
        '/115/Public',
        '/Movies',
    ];

    const harness = createSettingsHarness({
        section: 'scheduler',
        api(url, options) {
            if (url === '/settings/config/' && options.method !== 'PUT') {
                return Promise.resolve({
                    ...makeConfigResponse({
                        pending_restart: false,
                        pending_restart_fields: [],
                    }),
                    data: {
                        ...makeConfigResponse().data,
                        config: deepClone(schedulerSnapshot),
                        pending_restart: false,
                        pending_restart_fields: [],
                    },
                });
            }
            if (url === '/settings/config/' && options.method === 'PUT') {
                const savedSnapshot = deepClone(schedulerSnapshot);
                Object.entries(options.body.values).forEach(([field, value]) => {
                    const parts = field.split('.');
                    let cursor = savedSnapshot;
                    parts.slice(0, -1).forEach((part) => {
                        cursor = cursor[part];
                    });
                    cursor[parts[parts.length - 1]] = value;
                });
                return Promise.resolve({
                    status: 'success',
                    message: '调度配置已保存',
                    data: {
                        applied_hot: [
                            'flask.scheduler.default_interval',
                            'flask.filechangehandler.timer_interval',
                            'flask.filechangehandler.allowed_exts',
                            'flask.filechangehandler.allowed_path_keywords',
                            'flask.filechangehandler.sync_other_device_enabled',
                        ],
                        requires_restart: true,
                        pending_restart: true,
                        pending_restart_fields: ['flask.scheduler.timezone'],
                        backup_created: {
                            name: 'auto-save-scheduler.yaml',
                            kind: 'auto',
                            size_bytes: 2048,
                            size_display: '2.0 KiB',
                            created_at: '2026-12-31T12:15:00Z',
                            note: '',
                        },
                        warnings: [],
                        config_snapshot: savedSnapshot,
                    },
                });
            }
            throw new Error(`Unexpected API request: ${options.method || 'GET'} ${url}`);
        },
    });
    harness.mount();
    await flushAsync();
    await flushAsync();
    const { root } = harness.dom;
    const control = (field) =>
        root.querySelector(`[data-setting="${field}"]`);
    const tokenTexts = (editor) =>
        Array.from(editor.querySelectorAll('.settings-token > span')).map(
            (element) => element.textContent,
        );

    assert.equal(control('flask.scheduler.timezone').value, 'UTC');
    assert.equal(control('flask.scheduler.default_interval').value, '2h');
    assert.equal(
        control('flask.filechangehandler.timer_interval').value,
        '30',
    );
    assert.equal(
        control('flask.filechangehandler.sync_other_device_enabled').checked,
        false,
    );
    assert.equal(
        control('flask.filechangehandler.sync_other_device_url').value,
        'http://other/file_notify',
    );

    const extensionsEditor = root.querySelector(
        '[data-setting="flask.filechangehandler.allowed_exts"]',
    );
    const keywordsEditor = root.querySelector(
        '[data-setting="flask.filechangehandler.allowed_path_keywords"]',
    );
    assert.deepEqual(tokenTexts(extensionsEditor), ['.mkv', '.mp4']);
    assert.deepEqual(tokenTexts(keywordsEditor), ['/115/Public', '/Movies']);

    const extensionInput = extensionsEditor.querySelector('[data-token-input]');
    extensionInput.value = 'jpg, .PNG';
    extensionInput.dispatchEvent({ type: 'change' });
    extensionsEditor.querySelector('[data-token-remove="1"]').click();
    assert.deepEqual(tokenTexts(extensionsEditor), ['.mkv', '.jpg', '.png']);

    const keywordInput = keywordsEditor.querySelector('[data-token-input]');
    keywordInput.value = '/Anime';
    keywordInput.dispatchEvent({ type: 'change' });
    assert.deepEqual(tokenTexts(keywordsEditor), [
        '/115/Public',
        '/Movies',
        '/Anime',
    ]);

    control('flask.scheduler.timezone').value = 'Asia/Shanghai';
    control('flask.scheduler.default_interval').value = '3h';
    control('flask.filechangehandler.timer_interval').value = '45';
    control('flask.filechangehandler.sync_other_device_enabled').checked = true;
    control('flask.filechangehandler.sync_other_device_url').value =
        'http://sync/file_notify';

    root.querySelector('[data-settings-action="save"]').click();
    await flushAsync();
    await flushAsync();
    const put = harness.calls.find((call) => call.method === 'PUT');
    assert.equal(put.body.section, 'scheduler');
    assert.deepEqual(
        plain(put.body.values['flask.filechangehandler.allowed_exts']),
        ['.mkv', '.jpg', '.png'],
    );
    assert.deepEqual(
        plain(put.body.values['flask.filechangehandler.allowed_path_keywords']),
        ['/115/Public', '/Movies', '/Anime'],
    );
    assert.equal(
        put.body.values['flask.filechangehandler.sync_other_device_enabled'],
        true,
    );
    assert.equal(
        put.body.values['flask.filechangehandler.sync_other_device_url'],
        'http://sync/file_notify',
    );
    assert.match(harness.dom.saveResult.innerHTML, /auto-save-scheduler\.yaml/);
    assert.match(harness.dom.effectBadge.textContent, /待重启/);
    assert.equal(harness.dom.pendingBanner.hidden, false);
    harness.unmount();
}

async function testDynamicEditorsMediaConflictAndValidation() {
    let putCount = 0;
    const harness = createSettingsHarness({
        section: 'media',
        api(url, options) {
            if (url === '/settings/config/' && options.method !== 'PUT') {
                return Promise.resolve(makeConfigResponse({ pending_restart: false, pending_restart_fields: [] }));
            }
            if (url === '/settings/config/' && options.method === 'PUT') {
                putCount += 1;
                if (putCount === 1) {
                    const error = new Error('映射校验失败');
                    error.payload = {
                        status: 'error',
                        message: '映射校验失败',
                        data: {
                            errors: {
                                'media_servers.plex.path_mapping.rules':
                                    '至少需要一条有效的路径映射规则',
                            },
                        },
                    };
                    throw error;
                }
                return Promise.resolve({
                    status: 'success',
                    message: '媒体服务配置已保存',
                    data: {
                        applied_hot: [
                            'media_servers.plex.path_mapping.rules',
                            'media_servers.embystrm.strm.video_exts',
                        ],
                        requires_restart: false,
                        pending_restart: false,
                        pending_restart_fields: [],
                        backup_created: {
                            name: 'auto-save-media.yaml',
                            kind: 'auto',
                            size_bytes: 2048,
                            size_display: '2.0 KiB',
                            created_at: '2026-12-31T12:10:00Z',
                            note: '',
                        },
                        warnings: [],
                        config_snapshot: makeConfigSnapshot(),
                        service_status_text:
                            'CloudDrive2·Plex&Emby&EmbyStrm',
                    },
                });
            }
            throw new Error(`Unexpected API request: ${options.method || 'GET'} ${url}`);
        },
    });
    harness.mount();
    await flushAsync();
    await flushAsync();
    const { root } = harness.dom;

    assert.equal(root.querySelector('[data-emby-conflict]').hidden, false);
    const plexRowsEditor = root.querySelector(
        '[data-setting="media_servers.plex.path_mapping.rules"]',
    );
    assert.equal(
        plexRowsEditor.querySelectorAll('.settings-row').length,
        1,
    );
    assert.equal(
        plexRowsEditor.querySelector('[data-row-field="from"]').value,
        '/115/Public',
    );
    const rootRowsEditor = root.querySelector(
        '[data-setting="media_servers.embystrm.strm.root_mapping"]',
    );
    assert.equal(rootRowsEditor.querySelectorAll('[data-row-field]').length, 3);

    plexRowsEditor.querySelector('[data-row-add]').click();
    assert.equal(
        plexRowsEditor.querySelectorAll('.settings-row').length,
        2,
    );
    const newRow = plexRowsEditor.querySelectorAll('.settings-row')[1];
    newRow.querySelector('[data-row-field="from"]').value = '/115/Private';
    newRow.querySelector('[data-row-field="to"]').value = '/plex/private';
    newRow
        .querySelector('[data-row-field="to"]')
        .dispatchEvent({ type: 'input' });
    plexRowsEditor.querySelector('[data-row-remove]').click();
    assert.equal(
        plexRowsEditor.querySelectorAll('.settings-row').length,
        1,
    );
    assert.equal(
        plexRowsEditor.querySelector('[data-row-field="from"]').value,
        '/115/Private',
    );

    const videoEditor = root.querySelector(
        '[data-setting="media_servers.embystrm.strm.video_exts"]',
    );
    const videoInput = videoEditor.querySelector('[data-token-input]');
    videoInput.value = 'MP4, .ASS\nwebm';
    videoInput.dispatchEvent({ type: 'change' });
    const videoTokens = Array.from(
        videoEditor.querySelectorAll('.settings-token > span'),
    ).map((element) => element.textContent);
    assert.deepEqual(videoTokens, ['.mkv', '.mp4', '.ass', '.webm']);
    videoEditor
        .querySelector('[data-token-remove="2"]')
        .click();
    assert.deepEqual(
        Array.from(
            videoEditor.querySelectorAll('.settings-token > span'),
        ).map((element) => element.textContent),
        ['.mkv', '.mp4', '.webm'],
    );

    const embyHost = root.querySelector(
        '[data-setting="media_servers.emby.host"]',
    );
    embyHost.value = 'https://emby-changed.example.com';
    embyHost.dispatchEvent({ type: 'input' });
    assert.equal(root.querySelector('[data-emby-conflict]').hidden, true);
    embyHost.value = 'https://emby.example.com';
    embyHost.dispatchEvent({ type: 'input' });
    assert.equal(root.querySelector('[data-emby-conflict]').hidden, false);

    root.querySelector('[data-settings-action="save"]').click();
    await flushAsync();
    await flushAsync();
    let put = harness.calls.find((call) => call.method === 'PUT');
    assert.deepEqual(plain(put.body.values['media_servers.plex.path_mapping.rules']), [
        { from: '/115/Private', to: '/plex/private' },
    ]);
    assert.deepEqual(
        plain(put.body.values['media_servers.embystrm.strm.root_mapping']),
        [
            {
                src: '/115/Public',
                dest: '/mnt/strm/115',
                mount: '/mnt/cd2/115',
            },
        ],
    );
    assert.deepEqual(
        plain(put.body.values['media_servers.embystrm.strm.video_exts']),
        ['.mkv', '.mp4', '.webm'],
    );
    assert.equal(
        root
            .querySelector(
                '[data-setting="media_servers.plex.path_mapping.rules"]',
            )
            .classList.contains('is-invalid'),
        true,
    );
    assert.match(
        root
            .querySelector(
                '[data-setting="media_servers.plex.path_mapping.rules"]',
            )
            .querySelector('[data-field-error]').textContent,
        /至少需要一条/,
    );

    root.querySelector('[data-settings-action="save"]').click();
    await flushAsync();
    await flushAsync();
    put = harness.calls.filter((call) => call.method === 'PUT')[1];
    assert.equal(put.body.section, 'media');
    assert.match(harness.dom.saveResult.innerHTML, /热生效/);
    assert.equal(harness.toasts.at(-1).message, '媒体服务配置已保存');
    assert.equal(
        harness.sidebarStatus.textContent,
        'CloudDrive2·Plex&Emby&EmbyStrm',
    );
    assert.equal(
        harness.sidebarStatus.getAttribute('title'),
        'CloudDrive2·Plex&Emby&EmbyStrm',
    );
    harness.unmount();
}

function makeJsonResponse(status, payload, options = {}) {
    const headers = new Map();
    Object.entries(options.headers || {}).forEach(([name, value]) => {
        headers.set(name.toLowerCase(), String(value));
    });
    return {
        status,
        ok: status >= 200 && status < 300,
        redirected: Boolean(options.redirected),
        url: options.url || 'http://localhost/settings/config/',
        headers: {
            get(name) {
                return headers.get(String(name).toLowerCase()) ?? null;
            },
        },
        async json() {
            return payload;
        },
        async text() {
            return typeof payload === 'string' ? payload : JSON.stringify(payload);
        },
    };
}

function makeBlobResponse(status, payload, options = {}) {
    const headers = new Map(Object.entries(options.headers || {}));
    const blob = new Blob(['yaml: content'], { type: 'application/yaml' });
    return {
        status,
        ok: status >= 200 && status < 300,
        redirected: false,
        url: 'http://localhost/settings/export/full/',
        headers: {
            get(name) {
                return headers.get(String(name).toLowerCase()) || null;
            },
        },
        async json() {
            return payload;
        },
        async text() {
            return typeof payload === 'string' ? payload : JSON.stringify(payload);
        },
        async blob() {
            return blob;
        },
    };
}

async function testBackupsResetAndExports() {
    let backups = deepClone(makeBackupResponse().data.backups);
    let currentServiceStatus = 'CloudDrive2·EmbyStrm';
    let resetPreviewCalls = 0;
    let resetApplyCalls = 0;
    let restoreCalls = 0;
    let deleteCalls = 0;
    let createCalls = 0;
    const harness = createSettingsHarness({
        section: 'backup',
        api(url, options) {
            if (url === '/settings/config/' && options.method !== 'PUT') {
                return Promise.resolve(
                    makeConfigResponse({
                        service_status_text: currentServiceStatus,
                    }),
                );
            }
            if (url === '/settings/backups/' && (!options.method || options.method === 'GET')) {
                return Promise.resolve({
                    status: 'success',
                    message: '备份列表读取成功',
                    data: {
                        backups: deepClone(backups),
                        backup_dir: '/config/backups',
                        max_auto_backups: 10,
                    },
                });
            }
            if (url === '/settings/backups/' && options.method === 'POST') {
                createCalls += 1;
                const created = {
                    name: 'manual-new.yaml',
                    kind: 'manual',
                    size_bytes: 4096,
                    size_display: '4.0 KiB',
                    created_at: '2026-12-31 12:00:00',
                    note: options.body.note,
                };
                backups = [created, ...backups];
                return Promise.resolve({
                    status: 'success',
                    message: '手动备份已创建',
                    data: { backup: created, backups: deepClone(backups) },
                });
            }
            if (url === '/settings/reset-defaults/') {
                if (options.body.preview) {
                    resetPreviewCalls += 1;
                    return Promise.resolve({
                        status: 'success',
                        message: '预览已生成',
                        data: {
                            changes: [
                                {
                                    field: 'flask.port',
                                    current: 2024,
                                    default: 2024,
                                    requires_restart: true,
                                },
                            ],
                        },
                    });
                }
                resetApplyCalls += 1;
                currentServiceStatus = 'OpenList·Plex&Emby&EmbyStrm';
                return Promise.resolve({
                    status: 'success',
                    message: '基础与安全已恢复默认配置',
                    data: {
                        changes: [{ field: 'flask.port', requires_restart: true }],
                        applied_hot: [],
                        requires_restart: true,
                        pending_restart: true,
                        pending_restart_fields: ['flask.port'],
                        backup_created: {
                            name: 'auto-reset-general.yaml',
                            kind: 'auto',
                            size_bytes: 2048,
                            size_display: '2.0 KiB',
                            created_at: '2026-12-31T12:20:00Z',
                            note: '',
                        },
                        warnings: [],
                        config_snapshot: makeConfigSnapshot(),
                        service_status_text: currentServiceStatus,
                    },
                });
            }
            if (
                url === '/settings/backups/manual%202.yaml/restore/' &&
                options.method === 'POST'
            ) {
                restoreCalls += 1;
                currentServiceStatus = 'CloudDrive2·EmbyStrm';
                return Promise.resolve({
                    status: 'success',
                    message: '配置已回滚',
                    data: {
                        restored_from: 'manual 2.yaml',
                        applied_hot: ['flask.host'],
                        requires_restart: false,
                        pending_restart: false,
                        pending_restart_fields: [],
                        backup_created: {
                            name: 'config-before-restore.yaml',
                            kind: 'auto',
                            size_bytes: 2048,
                            size_display: '2.0 KiB',
                            created_at: '2026-12-31T12:30:00Z',
                            note: '',
                        },
                        warnings: [],
                        config_snapshot: makeConfigSnapshot(),
                        service_status_text: currentServiceStatus,
                    },
                });
            }
            if (
                url === '/settings/backups/manual%202.yaml/' &&
                options.method === 'DELETE'
            ) {
                deleteCalls += 1;
                backups = backups.filter((item) => item.name !== 'manual 2.yaml');
                return Promise.resolve({
                    status: 'success',
                    message: '备份已删除',
                    data: { deleted: 'manual 2.yaml', backups: deepClone(backups) },
                });
            }
            throw new Error(
                `Unexpected API request: ${options.method || 'GET'} ${url}`,
            );
        },
    });
    harness.mount();
    await flushAsync();
    await flushAsync();
    const { root, resetDialog, resetConfirm, passwordDialog, passwordForm, passwordInput, passwordError } =
        harness.dom;
    assert.equal(harness.calls[0].url, '/settings/config/');
    assert.equal(harness.calls[1].url, '/settings/backups/');
    assert.equal(
        root.querySelector('[data-backup-meta]').textContent,
        '自动备份上限 10',
    );
    assert.equal(
        root.querySelector('[data-backup-dir]').textContent,
        '/config/backups',
    );
    assert.equal(root.querySelectorAll('[data-backup-name]').length, 2);
    assert.equal(
        harness.sidebarStatus.textContent,
        'CloudDrive2·EmbyStrm',
    );
    assert.equal(
        harness.sidebarStatus.getAttribute('title'),
        'CloudDrive2·EmbyStrm',
    );
    assert.match(
        root.querySelector('[data-pending-fields]').textContent,
        /flask\.port/,
    );
    assert.match(
        root.querySelector('[data-env-readonly]').textContent,
        /FLASK_DEBUG = 0/,
    );
    assert.match(
        root.querySelector('[data-env-readonly]').textContent,
        /RATELIMIT_STORAGE_URI = redis:\/\/redacted@redis:6379\/0/,
    );
    assert.equal(root.querySelector('[data-config-path]').textContent, '/config/config.yaml');

    root.querySelector('[data-reset-section="general"]').click();
    await flushAsync();
    await flushAsync();
    assert.equal(resetPreviewCalls, 1);
    assert.equal(resetDialog.open, true);
    assert.equal(resetConfirm.disabled, false);
    assert.match(harness.dom.resetChanges.innerHTML, /flask\.port/);
    assert.match(harness.dom.resetChanges.innerHTML, /需重启/);
    assert.match(harness.dom.resetSummary.textContent, /基础与安全/);
    resetConfirm.click();
    await flushAsync();
    await flushAsync();
    await flushAsync();
    assert.equal(resetApplyCalls, 1);
    assert.equal(resetDialog.open, false);
    assert.equal(
        harness.calls.filter(
            (call) =>
                call.url === '/settings/reset-defaults/' &&
                call.body.preview === false,
        ).length,
        1,
    );
    assert.ok(
        harness.calls.some(
            (call) =>
                call.url === '/settings/config/' &&
                (!call.method || call.method === 'GET'),
        ),
    );
    assert.equal(
        harness.sidebarStatus.textContent,
        'OpenList·Plex&Emby&EmbyStrm',
    );
    assert.equal(
        harness.sidebarStatus.getAttribute('title'),
        'OpenList·Plex&Emby&EmbyStrm',
    );

    harness.dom.backupNote.value = '调整前手工备份';
    root.querySelector(
        '[data-settings-panel="backup"] [data-settings-action="create-backup"]',
    ).click();
    await flushAsync();
    await flushAsync();
    assert.equal(createCalls, 1);
    const createCall = harness.calls.find(
        (call) => call.url === '/settings/backups/' && call.method === 'POST',
    );
    assert.deepEqual(plain(createCall.body), { note: '调整前手工备份' });
    assert.equal(harness.dom.backupNote.value, '');
    assert.equal(root.querySelectorAll('[data-backup-name]').length, 3);

    const restoreButton = root.querySelector(
        '[data-backup-name="manual 2.yaml"] [data-backup-action="restore"]',
    );
    restoreButton.click();
    await flushAsync();
    await flushAsync();
    await flushAsync();
    assert.equal(harness.confirms.length, 1);
    assert.equal(restoreCalls, 1);
    assert.equal(
        harness.calls.find(
            (call) =>
                call.url === '/settings/backups/manual%202.yaml/restore/',
        ).method,
        'POST',
    );
    assert.equal(
        harness.sidebarStatus.textContent,
        'CloudDrive2·EmbyStrm',
    );
    assert.equal(
        harness.sidebarStatus.getAttribute('title'),
        'CloudDrive2·EmbyStrm',
    );

    const deleteButton = root.querySelector(
        '[data-backup-name="manual 2.yaml"] [data-backup-action="delete"]',
    );
    deleteButton.click();
    await flushAsync();
    await flushAsync();
    assert.equal(harness.confirms.length, 2);
    assert.equal(deleteCalls, 1);
    assert.equal(root.querySelector('[data-backup-name="manual 2.yaml"]'), null);

    root.querySelector('[data-settings-action="full-export"]').click();
    assert.equal(passwordDialog.open, true);
    let fetchStep = 0;
    harness.setFetch(async (url, options) => {
        assert.equal(url, '/settings/export/full/');
        assert.equal(options.method, 'POST');
        assert.equal(options.credentials, 'same-origin');
        fetchStep += 1;
        const body = JSON.parse(options.body);
        if (fetchStep === 1) {
            assert.equal(body.password, 'wrong-password');
            return makeBlobResponse(403, {
                status: 'error',
                message: '管理员密码错误',
                data: {},
            });
        }
        assert.equal(body.password, 'correct-password');
        return makeBlobResponse(
            200,
            null,
            {
                headers: {
                    'content-type': 'application/yaml',
                    'content-disposition':
                        "attachment; filename*=UTF-8''settings%20full.yaml",
                },
            },
        );
    });

    passwordInput.value = 'wrong-password';
    passwordForm.dispatchEvent({ type: 'submit' });
    await flushAsync();
    await flushAsync();
    assert.equal(passwordDialog.open, true);
    assert.equal(passwordError.hidden, false);
    assert.match(passwordError.textContent, /密码错误/);

    passwordInput.value = 'correct-password';
    passwordForm.dispatchEvent({ type: 'submit' });
    await flushAsync();
    await flushAsync();
    assert.equal(passwordDialog.open, false);
    assert.equal(passwordInput.value, '');
    assert.equal(harness.objectUrls.length, 1);
    const downloadLink = harness.document.createdElements.find(
        (element) => element.tagName === 'A' && element.download === 'settings full.yaml',
    );
    assert.ok(downloadLink);
    assert.equal(downloadLink.clickCount, 1);
    assert.match(harness.toasts.at(-1).message, /开始下载/);
    harness.unmount();
    assert.equal(harness.revokedUrls.length, 1);
}

async function settleAsync() {
    await flushAsync();
    await flushAsync();
    await flushAsync();
}

function makeRestartSuccessResponse() {
    return makeJsonResponse(
        200,
        {
            status: 'success',
            message: '服务正在重启，预计数秒内恢复...',
            data: {
                strategy: 'container_sigterm',
                delay_seconds: 0.8,
                previous_loaded_version: 'v1',
            },
        },
        { url: 'http://localhost/settings/restart/' },
    );
}

async function testSidebarServiceStatusFallsBackToConfigSnapshot() {
    const harness = createSettingsHarness({
        section: 'general',
        api(url) {
            if (url === '/settings/config/') {
                return Promise.resolve(
                    makeConfigResponse({ service_status_text: '' }),
                );
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    harness.mount();
    await settleAsync();

    assert.equal(
        harness.sidebarStatus.textContent,
        'CloudDrive2·Plex&Emby&EmbyStrm',
    );
    assert.equal(
        harness.sidebarStatus.getAttribute('title'),
        'CloudDrive2·Plex&Emby&EmbyStrm',
    );
    harness.unmount();
}

async function testRestartConfirmationPollingAndRecovery() {
    const timers = createFakeTimers();
    let configPolls = 0;
    const harness = createSettingsHarness({
        section: 'general',
        timers,
        api(url) {
            if (url === '/settings/config/') {
                return Promise.resolve(
                    makeConfigResponse({
                        pending_restart: true,
                        pending_restart_fields: ['flask.port'],
                    }),
                );
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    harness.setFetch(async (url, options) => {
        if (url === '/settings/restart/') {
            assert.equal(options.method, 'POST');
            assert.equal(options.credentials, 'same-origin');
            return makeRestartSuccessResponse();
        }
        if (url === '/settings/config/') {
            configPolls += 1;
            assert.equal(options.method, 'GET');
            assert.equal(options.credentials, 'same-origin');
            assert.equal(options.cache, 'no-store');
            if (configPolls === 1) throw new TypeError('network unavailable');
            if (configPolls === 2) {
                return makeJsonResponse(502, {
                    status: 'error',
                    message: 'bad gateway',
                });
            }
            if (configPolls === 3) {
                return makeJsonResponse(503, {
                    status: 'error',
                    message: 'service unavailable',
                });
            }
            if (configPolls === 4) {
                return makeJsonResponse(504, {
                    status: 'error',
                    message: 'gateway timeout',
                });
            }
            return makeJsonResponse(
                200,
                makeConfigResponse({
                    pending_restart: false,
                    pending_restart_fields: [],
                    loaded_version: 'v2',
                    disk_version: 'v2',
                    service_status_text: 'OpenList·Plex&Emby&EmbyStrm',
                }),
            );
        }
        throw new Error(`Unexpected fetch request: ${url}`);
    });

    harness.mount();
    await settleAsync();
    const { root, restartButton, restartStatus, pendingBanner } = harness.dom;
    const resetButton = root.querySelector(
        '[data-settings-action="reset-default"]',
    );
    assert.ok(restartButton);
    assert.ok(resetButton);
    assert.equal(restartButton.classList.contains('btn-secondary'), true);
    assert.ok(root.children.indexOf(restartButton) < root.children.indexOf(resetButton));
    assert.equal(restartButton.classList.contains('is-restart-pending'), true);
    assert.match(restartButton.getAttribute('title'), /待重启/);

    const hostInput = root.querySelector('[data-setting="flask.host"]');
    hostInput.value = '127.0.0.1';
    hostInput.dispatchEvent({ type: 'input' });
    assert.match(root.querySelector('[data-dirty-label]').textContent, /未保存/);

    harness.setConfirmResult(false);
    restartButton.click();
    await settleAsync();
    assert.equal(harness.confirms.length, 1);
    assert.match(harness.confirms[0].message, /短暂中断/);
    assert.match(
        harness.confirms[0].message,
        /当前表单存在未保存改动，重启不会自动保存/,
    );
    assert.equal(harness.fetchCalls.length, 0);
    assert.equal(restartButton.disabled, false);

    harness.setConfirmResult(true);
    restartButton.click();
    await settleAsync();
    assert.equal(harness.confirms.length, 2);
    assert.equal(harness.fetchCalls.length, 1);
    assert.equal(harness.fetchCalls[0].url, '/settings/restart/');
    assert.equal(restartButton.disabled, true);
    assert.equal(restartButton.classList.contains('is-restarting'), true);
    assert.equal(restartButton.classList.contains('is-restart-pending'), false);
    assert.equal(restartStatus.hidden, false);
    assert.equal(restartStatus.textContent, '服务正在重启，等待重新连接…');
    assert.match(restartButton.textContent, /等待重连/);

    for (let step = 0; step < 5; step += 1) {
        timers.tick(step === 0 ? 1500 : 1000);
        await settleAsync();
    }

    assert.equal(configPolls, 5);
    assert.equal(harness.toasts.at(-1).message, '服务已重启，新配置已生效');
    assert.equal(restartButton.disabled, false);
    assert.equal(restartButton.classList.contains('is-restarting'), false);
    assert.equal(restartButton.classList.contains('is-restart-pending'), false);
    assert.equal(restartStatus.hidden, true);
    assert.equal(pendingBanner.hidden, true);
    assert.equal(root.querySelector('[data-loaded-version]').textContent, 'v2');
    assert.equal(
        harness.sidebarStatus.textContent,
        'OpenList·Plex&Emby&EmbyStrm',
    );
    assert.equal(
        harness.sidebarStatus.getAttribute('title'),
        'OpenList·Plex&Emby&EmbyStrm',
    );
    assert.equal(timers.pendingCount(), 0);
    harness.unmount();
}

async function testRestartRedirectsToLoginWhenSessionExpires() {
    const timers = createFakeTimers();
    const harness = createSettingsHarness({
        section: 'general',
        timers,
        api(url) {
            if (url === '/settings/config/') {
                return Promise.resolve(makeConfigResponse());
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    harness.setFetch(async (url) => {
        if (url === '/settings/restart/') return makeRestartSuccessResponse();
        if (url === '/settings/config/') {
            return makeJsonResponse(
                302,
                '',
                {
                    headers: { Location: '/auth/login/' },
                    url: 'http://localhost/settings/config/',
                },
            );
        }
        throw new Error(`Unexpected fetch request: ${url}`);
    });

    harness.mount();
    await settleAsync();
    harness.dom.restartButton.click();
    await settleAsync();
    timers.tick(1500);
    await settleAsync();

    assert.equal(harness.locationAssignments.length, 1);
    assert.match(harness.locationAssignments[0], /\/auth\/login\/$/);
    assert.equal(harness.toasts.at(-1).message, '服务已重启，请重新登录');
    assert.equal(harness.dom.restartButton.disabled, false);
    assert.equal(timers.pendingCount(), 0);

    const fetchCount = harness.fetchCalls.length;
    timers.tick(10000);
    await settleAsync();
    assert.equal(harness.fetchCalls.length, fetchCount);
    harness.unmount();
}

async function testRestartPollingTimesOutAt45Seconds() {
    const timers = createFakeTimers();
    let pollSignal = null;
    const harness = createSettingsHarness({
        section: 'general',
        timers,
        api(url) {
            if (url === '/settings/config/') {
                return Promise.resolve(makeConfigResponse());
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    harness.setFetch((url, options) => {
        if (url === '/settings/restart/') {
            return Promise.resolve(makeRestartSuccessResponse());
        }
        if (url === '/settings/config/') {
            pollSignal = options.signal;
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => {
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
            });
        }
        return Promise.reject(new Error(`Unexpected fetch request: ${url}`));
    });

    harness.mount();
    await settleAsync();
    harness.dom.restartButton.click();
    await settleAsync();
    timers.tick(1500);
    await settleAsync();
    assert.ok(pollSignal);
    assert.equal(pollSignal.aborted, false);

    timers.tick(43499);
    assert.equal(harness.toasts.length, 0);
    assert.equal(timers.pendingCount(), 1);
    timers.tick(1);
    await settleAsync();

    assert.equal(pollSignal.aborted, true);
    assert.equal(
        harness.toasts.at(-1).message,
        '等待重连超时；如刚修改了监听地址或端口，请刷新或访问新地址',
    );
    assert.equal(harness.dom.restartButton.disabled, false);
    assert.equal(
        harness.dom.restartButton.classList.contains('is-restart-pending'),
        true,
    );
    assert.equal(harness.dom.restartStatus.hidden, true);
    assert.equal(timers.pendingCount(), 0);

    const fetchCount = harness.fetchCalls.length;
    timers.tick(10000);
    await settleAsync();
    assert.equal(harness.fetchCalls.length, fetchCount);
    harness.unmount();
}

async function testUnmountAbortsRestartPollingAndClearsTimers() {
    const timers = createFakeTimers();
    let pollSignal = null;
    const harness = createSettingsHarness({
        section: 'general',
        timers,
        api(url) {
            if (url === '/settings/config/') {
                return Promise.resolve(makeConfigResponse());
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    harness.setFetch((url, options) => {
        if (url === '/settings/restart/') {
            return Promise.resolve(makeRestartSuccessResponse());
        }
        if (url === '/settings/config/') {
            pollSignal = options.signal;
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => {
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
            });
        }
        return Promise.reject(new Error(`Unexpected fetch request: ${url}`));
    });

    harness.mount();
    await settleAsync();
    harness.dom.restartButton.click();
    await settleAsync();
    timers.tick(1500);
    await settleAsync();
    assert.ok(pollSignal);
    assert.equal(timers.pendingCount(), 1);

    harness.unmount();
    assert.equal(pollSignal.aborted, true);
    assert.equal(timers.pendingCount(), 0);
    const fetchCount = harness.fetchCalls.length;
    timers.tick(60000);
    await settleAsync();
    assert.equal(harness.fetchCalls.length, fetchCount);
    assert.equal(harness.locationAssignments.length, 0);
}

async function testConnectionTestCollectsValuesLoadingAndResultStates() {
    const pending = [];
    const testPayloads = [];
    const harness = createSettingsHarness({
        section: 'storage',
        api(url, options) {
            if (url === '/settings/config/') {
                return Promise.resolve(makeConfigResponse());
            }
            if (url === '/settings/test-connection/') {
                testPayloads.push(plain(options.body));
                return new Promise((resolve) => pending.push(resolve));
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    harness.mount();
    await settleAsync();

    const controls = harness.dom.connectionControls.clouddrive2;
    const scope = controls.scope;
    const host = scope.querySelector(
        '[data-setting="storage_providers.clouddrive2.host"]',
    );
    const username = scope.querySelector(
        '[data-setting="storage_providers.clouddrive2.username"]',
    );
    const password = scope.querySelector(
        '[data-setting="storage_providers.clouddrive2.password"]',
    );
    const timeout = scope.querySelector(
        '[data-setting="storage_providers.clouddrive2.timeout"]',
    );
    host.value = 'http://unsaved-cd2:19798';
    username.value = 'unsaved-user';
    password.value = 'unsaved-secret';
    timeout.value = '3.5';

    controls.button.click();
    await settleAsync();

    assert.equal(controls.button.disabled, true);
    assert.equal(controls.button.getAttribute('aria-busy'), 'true');
    assert.equal(controls.button.textContent, '测试中…');
    assert.equal(controls.result.hidden, false);
    assert.equal(controls.result.classList.contains('is-loading'), true);
    assert.match(controls.result.textContent, /正在测试连通性/);
    assert.deepEqual(testPayloads[0], {
        target: 'clouddrive2',
        values: {
            'storage_providers.clouddrive2.host': 'http://unsaved-cd2:19798',
            'storage_providers.clouddrive2.username': 'unsaved-user',
            'storage_providers.clouddrive2.password': 'unsaved-secret',
            'storage_providers.clouddrive2.timeout': 3.5,
        },
        clear_secrets: [],
    });

    pending.shift()({
        status: 'success',
        message: '连接成功（12 ms）',
        data: {
            target: 'clouddrive2',
            ok: true,
            latency_ms: 12,
            detail: 'CloudDrive2 gRPC 连接正常',
        },
    });
    await settleAsync();

    assert.equal(controls.button.disabled, false);
    assert.equal(controls.button.textContent, '测试连通性');
    assert.equal(controls.result.hidden, false);
    assert.equal(controls.result.classList.contains('is-success'), true);
    assert.match(controls.result.textContent, /连接正常 · 12 ms/);
    assert.match(controls.result.textContent, /CloudDrive2 gRPC 连接正常/);
    assert.equal(harness.toasts.at(-1).type, 'success');

    const clearSecret = scope.querySelector(
        '[data-clear-secret="storage_providers.clouddrive2.password"]',
    );
    clearSecret.checked = true;
    clearSecret.dispatchEvent({ type: 'change' });
    assert.equal(controls.result.hidden, true);
    assert.equal(controls.result.classList.contains('is-success'), false);

    controls.button.click();
    await settleAsync();
    assert.equal(
        Object.prototype.hasOwnProperty.call(
            testPayloads[1].values,
            'storage_providers.clouddrive2.password',
        ),
        false,
    );
    assert.deepEqual(testPayloads[1].clear_secrets, [
        'storage_providers.clouddrive2.password',
    ]);

    pending.shift()({
        status: 'error',
        message: 'CloudDrive2 认证失败，请检查用户名或密码',
        data: {
            target: 'clouddrive2',
            ok: false,
            latency_ms: 18,
            detail: 'CloudDrive2 认证失败，请检查用户名或密码',
        },
    });
    await settleAsync();
    assert.equal(controls.result.classList.contains('is-error'), true);
    assert.match(controls.result.textContent, /连接失败 · 18 ms/);
    assert.match(controls.result.textContent, /认证失败/);
    assert.equal(harness.toasts.at(-1).type, 'error');

    host.value = 'http://another-cd2:19798';
    host.dispatchEvent({ type: 'input' });
    assert.equal(controls.result.hidden, true);
    assert.equal(controls.result.classList.contains('is-error'), false);
    harness.unmount();
}

async function testConnectionTestAbortsInFlightOnEditAndUnmount() {
    const signals = [];
    const harness = createSettingsHarness({
        section: 'media',
        api(url, options) {
            if (url === '/settings/config/') {
                return Promise.resolve(makeConfigResponse());
            }
            if (url === '/settings/test-connection/') {
                signals.push(options.signal);
                return new Promise((_resolve, reject) => {
                    options.signal.addEventListener('abort', () => {
                        const error = new Error('aborted');
                        error.name = 'AbortError';
                        reject(error);
                    });
                });
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    harness.mount();
    await settleAsync();

    const controls = harness.dom.connectionControls.plex;
    const host = controls.scope.querySelector(
        '[data-setting="media_servers.plex.host"]',
    );
    controls.button.click();
    await settleAsync();
    assert.ok(signals[0]);
    assert.equal(signals[0].aborted, false);
    assert.equal(controls.result.hidden, false);

    host.value = 'http://changed-plex:32400';
    host.dispatchEvent({ type: 'input' });
    await settleAsync();
    assert.equal(signals[0].aborted, true);
    assert.equal(controls.result.hidden, true);
    assert.equal(controls.button.disabled, false);

    controls.button.click();
    await settleAsync();
    assert.equal(signals.length, 2);
    assert.equal(signals[1].aborted, false);
    harness.unmount();
    assert.equal(signals[1].aborted, true);
}

async function testConnectionTestShowsValidationErrorAndReleasesButton() {
    const harness = createSettingsHarness({
        section: 'storage',
        api(url) {
            if (url === '/settings/config/') {
                return Promise.resolve(makeConfigResponse());
            }
            if (url === '/settings/test-connection/') {
                const error = new Error('配置校验失败');
                error.status = 400;
                error.payload = {
                    status: 'error',
                    message: '配置校验失败',
                    data: {
                        errors: {
                            'storage_providers.openlist.host':
                                '服务地址必须是有效的 HTTP(S) URL',
                        },
                    },
                };
                return Promise.reject(error);
            }
            throw new Error(`Unexpected API request: ${url}`);
        },
    });
    harness.mount();
    await settleAsync();

    const controls = harness.dom.connectionControls.openlist;
    controls.button.click();
    await settleAsync();

    assert.equal(controls.result.hidden, false);
    assert.equal(controls.result.classList.contains('is-error'), true);
    assert.match(controls.result.textContent, /服务地址必须是有效的 HTTP/);
    assert.equal(harness.toasts.at(-1).type, 'error');
    assert.match(harness.toasts.at(-1).message, /服务地址必须是有效的 HTTP/);
    assert.equal(controls.button.disabled, false);
    harness.unmount();
}

async function testUnmountAbortsRequestsAndRemovesListeners() {
    let capturedSignal = null;
    const harness = createSettingsHarness({
        section: 'general',
        api(_url, options) {
            capturedSignal = options.signal;
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => {
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
            });
        },
    });
    harness.mount();
    await flushAsync();
    assert.ok(capturedSignal);
    assert.equal(capturedSignal.aborted, false);
    assert.equal(harness.dom.footer.hidden, true);
    const rootListenersBefore = harness.dom.root.listeners.get('click').length;
    assert.equal(rootListenersBefore, 1);

    harness.unmount();
    await flushAsync();
    assert.equal(capturedSignal.aborted, true);
    assert.equal(harness.dom.root.listeners.get('click').length, 0);
    assert.equal(harness.dom.form.listeners.get('submit').length, 0);
    assert.equal(harness.dom.passwordForm.listeners.get('submit').length, 0);
    const callCount = harness.calls.length;
    harness.dom.root
        .querySelector('[data-settings-action="save"]')
        .click();
    await flushAsync();
    assert.equal(harness.calls.length, callCount);
}

async function main() {
    testSidebarTreeAndPjaxSync();
    await testSettingsHydrationSecretsAndSaveFlow();
    await testSchedulerHydrationAndTokenEditors();
    await testDynamicEditorsMediaConflictAndValidation();
    await testBackupsResetAndExports();
    await testSidebarServiceStatusFallsBackToConfigSnapshot();
    await testRestartConfirmationPollingAndRecovery();
    await testRestartRedirectsToLoginWhenSessionExpires();
    await testRestartPollingTimesOutAt45Seconds();
    await testUnmountAbortsRestartPollingAndClearsTimers();
    await testConnectionTestCollectsValuesLoadingAndResultStates();
    await testConnectionTestAbortsInFlightOnEditAndUnmount();
    await testConnectionTestShowsValidationErrorAndReleasesButton();
    await testUnmountAbortsRequestsAndRemovesListeners();
    console.log('settings runtime tests: ok');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
