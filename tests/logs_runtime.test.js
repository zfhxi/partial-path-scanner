'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'app', 'static', 'js', 'app.js'),
    'utf8',
);
const LOGS_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'app', 'static', 'js', 'logs.js'),
    'utf8',
);

function toCamel(name) {
    return name.replace(/-([a-z])/g, (_, character) => character.toUpperCase());
}

function toKebab(name) {
    return name.replace(/[A-Z]/g, (character) => `-${character.toLowerCase()}`);
}

function splitSelectorList(selector) {
    const selectors = [];
    let current = '';
    let quote = '';
    let bracketDepth = 0;
    for (const character of String(selector)) {
        if (quote) {
            current += character;
            if (character === quote) quote = '';
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            current += character;
            continue;
        }
        if (character === '[') bracketDepth += 1;
        if (character === ']') bracketDepth -= 1;
        if (character === ',' && bracketDepth === 0) {
            selectors.push(current.trim());
            current = '';
            continue;
        }
        current += character;
    }
    if (current.trim()) selectors.push(current.trim());
    return selectors;
}

function parseSimpleSelector(selector) {
    const parsed = {
        tag: null,
        id: null,
        classes: [],
        attributes: [],
    };
    let position = 0;
    const tagMatch = selector.slice(position).match(/^([a-zA-Z][\w-]*)/);
    if (tagMatch) {
        parsed.tag = tagMatch[1].toUpperCase();
        position += tagMatch[0].length;
    }

    while (position < selector.length) {
        const character = selector[position];
        if (character === '#') {
            const match = selector.slice(position + 1).match(/^[\w-]+/);
            if (!match) break;
            parsed.id = match[0];
            position += match[0].length + 1;
            continue;
        }
        if (character === '.') {
            const match = selector.slice(position + 1).match(/^[\w-]+/);
            if (!match) break;
            parsed.classes.push(match[0]);
            position += match[0].length + 1;
            continue;
        }
        if (character === '[') {
            const end = selector.indexOf(']', position + 1);
            if (end === -1) break;
            const expression = selector.slice(position + 1, end).trim();
            const equalsIndex = expression.indexOf('=');
            let name = expression;
            let value = null;
            if (equalsIndex !== -1) {
                name = expression.slice(0, equalsIndex).trim();
                value = expression
                    .slice(equalsIndex + 1)
                    .trim()
                    .replace(/^["']|["']$/g, '');
            }
            parsed.attributes.push({ name, value });
            position = end + 1;
            continue;
        }
        position += 1;
    }
    return parsed;
}

function readAttribute(element, name) {
    if (name === 'id') return element.id || null;
    if (name === 'class') return element.className || null;
    if (Object.prototype.hasOwnProperty.call(element.attributes, name)) {
        return element.attributes[name];
    }
    if (name.startsWith('data-')) {
        const key = toCamel(name.slice(5));
        if (Object.prototype.hasOwnProperty.call(element.dataset, key)) {
            return String(element.dataset[key]);
        }
    }
    if (name === 'open' && element.open) return '';
    if (name === 'hidden' && element.hidden) return '';
    if (name === 'disabled' && element.disabled) return '';
    return null;
}

function matchesSimple(element, selector) {
    if (!element || element.nodeType !== 1) return false;
    const parsed = parseSimpleSelector(selector);
    if (parsed.tag && element.tagName !== parsed.tag) return false;
    if (parsed.id && element.id !== parsed.id) return false;
    for (const className of parsed.classes) {
        if (!element.classList.contains(className)) return false;
    }
    for (const attribute of parsed.attributes) {
        const actual = readAttribute(element, attribute.name);
        if (actual === null) return false;
        if (attribute.value !== null && String(actual) !== attribute.value) {
            return false;
        }
    }
    return true;
}

function matchesSelector(element, selector) {
    return splitSelectorList(selector).some((singleSelector) => {
        const tokens = singleSelector.split(/\s+/).filter(Boolean);
        if (!tokens.length) return false;
        if (!matchesSimple(element, tokens[tokens.length - 1])) return false;
        let ancestor = element.parentElement;
        for (let index = tokens.length - 2; index >= 0; index -= 1) {
            while (ancestor && !matchesSimple(ancestor, tokens[index])) {
                ancestor = ancestor.parentElement;
            }
            if (!ancestor) return false;
            ancestor = ancestor.parentElement;
        }
        return true;
    });
}

function createClassList(element) {
    function read() {
        return new Set(
            String(element.className || '')
                .split(/\s+/)
                .filter(Boolean),
        );
    }
    function write(values) {
        element.className = Array.from(values).join(' ');
    }
    return {
        add(...names) {
            const values = read();
            names.forEach((name) => values.add(name));
            write(values);
        },
        remove(...names) {
            const values = read();
            names.forEach((name) => values.delete(name));
            write(values);
        },
        contains(name) {
            return read().has(name);
        },
        toggle(name, force) {
            const values = read();
            const shouldAdd = force === undefined ? !values.has(name) : Boolean(force);
            if (shouldAdd) values.add(name);
            else values.delete(name);
            write(values);
            return shouldAdd;
        },
    };
}

function createFakeDocument() {
    let activeElement = null;
    let documentRef = null;

    function createTextNode(text) {
        const node = {
            nodeType: 3,
            tagName: '#TEXT',
            parentNode: null,
            get parentElement() {
                return this.parentNode && this.parentNode.nodeType === 1
                    ? this.parentNode
                    : null;
            },
            textContent: String(text ?? ''),
        };
        node.remove = () => {
            if (node.parentNode) node.parentNode.removeChild(node);
        };
        return node;
    }

    function createElement(rawTagName) {
        const tagName = String(rawTagName || 'div').toUpperCase();
        const listeners = new Map();
        const attributes = {};
        const datasetTarget = {};
        const style = {};
        let ownText = '';
        let scrollBase = 0;
        const element = {
            nodeType: 1,
            tagName,
            _listeners: listeners,
            id: '',
            className: '',
            hidden: false,
            disabled: false,
            checked: false,
            open: false,
            value: '',
            style,
            children: [],
            parentNode: null,
            scrollTop: 0,
            clientHeight: 0,
            scrollCalls: [],
            attributes,
            _innerHTML: '',
        };

        function ensureOwnTextNode() {
            if (!ownText) return;
            const textNode = createTextNode(ownText);
            ownText = '';
            textNode.parentNode = element;
            element.children.push(textNode);
        }

        function releaseChildren() {
            element.children.forEach((child) => {
                child.parentNode = null;
            });
            element.children = [];
        }

        Object.defineProperties(element, {
            parentElement: {
                get() {
                    return this.parentNode && this.parentNode.nodeType === 1
                        ? this.parentNode
                        : null;
                },
            },
            firstChild: {
                get() {
                    return this.children[0] || null;
                },
            },
            classList: {
                get() {
                    if (!this._classList) this._classList = createClassList(this);
                    return this._classList;
                },
            },
            dataset: {
                get() {
                    if (!this._datasetProxy) {
                        this._datasetProxy = new Proxy(datasetTarget, {
                            set(target, property, value) {
                                const stringValue = String(value);
                                target[property] = stringValue;
                                attributes[`data-${toKebab(String(property))}`] =
                                    stringValue;
                                return true;
                            },
                            deleteProperty(target, property) {
                                delete target[property];
                                delete attributes[`data-${toKebab(String(property))}`];
                                return true;
                            },
                        });
                    }
                    return this._datasetProxy;
                },
            },
            textContent: {
                get() {
                    if (this.children.length) {
                        return this.children
                            .map((child) => child.textContent)
                            .join('');
                    }
                    return ownText;
                },
                set(value) {
                    releaseChildren();
                    ownText = String(value ?? '');
                    this._innerHTML = ownText;
                },
            },
            innerHTML: {
                get() {
                    if (this._innerHTML) return this._innerHTML;
                    return this.children.map((child) => serializeNode(child)).join('');
                },
                set(value) {
                    releaseChildren();
                    this._innerHTML = String(value ?? '');
                    ownText = this._innerHTML.replace(/<[^>]*>/g, '');
                },
            },
            scrollHeight: {
                get() {
                    const entryCount =
                        this.nodeType === 1
                            ? this.querySelectorAll('.log-entry').length
                            : 0;
                    const viewport = this.id === 'log-viewer' ? 300 : 0;
                    return viewport + scrollBase + entryCount * 46;
                },
                set(value) {
                    scrollBase = Number(value) || 0;
                },
            },
        });

        element.setAttribute = function setAttribute(name, value) {
            const key = String(name);
            const stringValue = String(value ?? '');
            attributes[key] = stringValue;
            if (key === 'id') this.id = stringValue;
            else if (key === 'class') this.className = stringValue;
            else if (key === 'hidden') this.hidden = true;
            else if (key === 'disabled') this.disabled = true;
            else if (key === 'checked') this.checked = true;
            else if (key === 'open') this.open = true;
            else if (key === 'value') this.value = stringValue;
            if (key.startsWith('data-')) {
                datasetTarget[toCamel(key.slice(5))] = stringValue;
            }
        };

        element.getAttribute = function getAttribute(name) {
            return readAttribute(this, String(name));
        };

        element.hasAttribute = function hasAttribute(name) {
            return readAttribute(this, String(name)) !== null;
        };

        element.removeAttribute = function removeAttribute(name) {
            const key = String(name);
            delete attributes[key];
            if (key === 'hidden') this.hidden = false;
            else if (key === 'disabled') this.disabled = false;
            else if (key === 'open') this.open = false;
            else if (key === 'checked') this.checked = false;
            if (key.startsWith('data-')) {
                delete datasetTarget[toCamel(key.slice(5))];
            }
        };

        element.appendChild = function appendChild(child) {
            if (!child) return child;
            if (child.nodeType === 11) {
                Array.from(child.children).forEach((grandchild) => {
                    this.appendChild(grandchild);
                });
                return child;
            }
            ensureOwnTextNode();
            if (child.parentNode) child.parentNode.removeChild(child);
            child.parentNode = this;
            this.children.push(child);
            this._innerHTML = '';
            return child;
        };

        element.insertBefore = function insertBefore(child, reference) {
            if (!child) return child;
            if (child.nodeType === 11) {
                Array.from(child.children).forEach((grandchild) => {
                    this.insertBefore(grandchild, reference);
                });
                return child;
            }
            if (!reference) return this.appendChild(child);
            if (reference.parentNode !== this) {
                throw new Error('reference node is not a child');
            }
            ensureOwnTextNode();
            if (child.parentNode) child.parentNode.removeChild(child);
            const index = this.children.indexOf(reference);
            child.parentNode = this;
            this.children.splice(index, 0, child);
            this._innerHTML = '';
            return child;
        };

        element.removeChild = function removeChild(child) {
            const index = this.children.indexOf(child);
            if (index === -1) return child;
            this.children.splice(index, 1);
            child.parentNode = null;
            return child;
        };

        element.replaceChildren = function replaceChildren(...nodes) {
            releaseChildren();
            ownText = '';
            nodes.forEach((child) => this.appendChild(child));
        };

        element.remove = function remove() {
            if (this.parentNode) this.parentNode.removeChild(this);
        };

        element.querySelectorAll = function querySelectorAll(selector) {
            const matches = [];
            const visit = (parent) => {
                parent.children.forEach((child) => {
                    if (child.nodeType === 1 && matchesSelector(child, selector)) {
                        matches.push(child);
                    }
                    if (child.children && child.children.length) visit(child);
                });
            };
            visit(this);
            return matches;
        };

        element.querySelector = function querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
        };

        element.matches = function matches(selector) {
            return matchesSelector(this, selector);
        };

        element.closest = function closest(selector) {
            let current = this;
            while (current && current.nodeType === 1) {
                if (matchesSelector(current, selector)) return current;
                current = current.parentElement;
            }
            return null;
        };

        element.contains = function contains(other) {
            let current = other;
            while (current) {
                if (current === this) return true;
                current = current.parentNode;
            }
            return false;
        };

        element.addEventListener = function addEventListener(type, handler) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(handler);
        };

        element.removeEventListener = function removeEventListener(type, handler) {
            const current = listeners.get(type) || [];
            listeners.set(
                type,
                current.filter((candidate) => candidate !== handler),
            );
        };

        element.listenerCount = function listenerCount(type) {
            if (type) return (listeners.get(type) || []).length;
            let count = 0;
            listeners.forEach((handlers) => {
                count += handlers.length;
            });
            return count;
        };

        element.totalListenerCount = function totalListenerCount() {
            let count = this.listenerCount();
            this.children.forEach((child) => {
                if (child.nodeType === 1) count += child.totalListenerCount();
            });
            return count;
        };

        element.dispatchEvent = function dispatchEvent(event) {
            if (!event || !event.type) return true;
            if (!event.target) event.target = this;
            if (event.bubbles === undefined) event.bubbles = true;
            if (event.defaultPrevented === undefined) event.defaultPrevented = false;
            if (typeof event.preventDefault !== 'function') {
                event.preventDefault = function preventDefault() {
                    this.defaultPrevented = true;
                };
            }
            if (typeof event.stopPropagation !== 'function') {
                event.stopPropagation = function stopPropagation() {
                    this._propagationStopped = true;
                };
            }

            let current = this;
            while (current) {
                event.currentTarget = current;
                const currentListeners =
                    current._listeners && current._listeners.get(event.type);
                const handlers = (currentListeners || []).slice();
                handlers.forEach((handler) => handler.call(current, event));
                if (!event.bubbles || event._propagationStopped) break;
                current =
                    current.parentNode && current.parentNode.nodeType
                        ? current.parentNode
                        : null;
            }
            return !event.defaultPrevented;
        };

        element.dispatch = function dispatch(type, eventOptions = {}) {
            return this.dispatchEvent({
                type,
                target: this,
                bubbles: true,
                ...eventOptions,
            });
        };

        element.click = function click() {
            return this.dispatchEvent({
                type: 'click',
                target: this,
                bubbles: true,
                button: 0,
            });
        };

        element.focus = function focus() {
            activeElement = this;
            this.focused = true;
        };

        element.select = function select() {
            this.selected = true;
        };

        element.scrollTo = function scrollTo(first, second) {
            const options =
                typeof first === 'object'
                    ? first
                    : { top: second, left: first, behavior: 'auto' };
            const top = Number(options.top) || 0;
            this.scrollTop = top;
            this.scrollCalls.push({
                top,
                behavior: options.behavior || 'auto',
            });
        };

        return element;
    }

    function createDocumentFragment() {
        const fragment = createElement('#fragment');
        fragment.nodeType = 11;
        fragment.tagName = '#FRAGMENT';
        return fragment;
    }

    function serializeNode(node) {
        if (node.nodeType === 3) return node.textContent;
        if (node.nodeType !== 1) {
            return (node.children || []).map(serializeNode).join('');
        }
        const attributes = Object.keys(node.attributes || {})
            .map((name) => ` ${name}="${node.attributes[name]}"`)
            .join('');
        return `<${node.tagName.toLowerCase()}${attributes}>${node.children
            .map(serializeNode)
            .join('')}</${node.tagName.toLowerCase()}>`;
    }

    const documentElement = createElement('html');
    const body = createElement('body');
    documentElement.appendChild(body);

    documentRef = {
        nodeType: 9,
        tagName: '#DOCUMENT',
        _listeners: documentElement._listeners,
        documentElement,
        body,
        hidden: false,
        title: '',
        readyState: 'complete',
        children: [documentElement],
        parentNode: null,
        get activeElement() {
            return activeElement;
        },
        createElement,
        createElementNS(namespace, tagName) {
            return createElement(tagName);
        },
        createTextNode,
        createDocumentFragment,
        getElementById(id) {
            return this.querySelector(`#${id}`);
        },
        querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
        },
        querySelectorAll(selector) {
            const matches = [];
            const visit = (parent) => {
                parent.children.forEach((child) => {
                    if (child.nodeType === 1 && matchesSelector(child, selector)) {
                        matches.push(child);
                    }
                    if (child.children && child.children.length) visit(child);
                });
            };
            visit(this);
            return matches;
        },
        addEventListener: documentElement.addEventListener,
        removeEventListener: documentElement.removeEventListener,
        listenerCount: documentElement.listenerCount,
        dispatchEvent: documentElement.dispatchEvent,
        dispatch(type, eventOptions = {}) {
            return documentElement.dispatchEvent({
                type,
                target: documentElement,
                bubbles: false,
                ...eventOptions,
            });
        },
        execCommand() {
            return true;
        },
    };
    documentElement.parentNode = documentRef;
    body.parentNode = documentElement;
    return documentRef;
}

function createClock() {
    let now = 0;
    let nextId = 1;
    const tasks = new Map();

    function schedule(type, callback, delay) {
        const id = nextId;
        nextId += 1;
        const interval = Math.max(0, Number(delay) || 0);
        tasks.set(id, {
            type,
            callback,
            interval,
            runAt: now + interval,
        });
        return id;
    }

    return {
        setTimeout(callback, delay) {
            return schedule('timeout', callback, delay);
        },
        clearTimeout(id) {
            tasks.delete(id);
        },
        setInterval(callback, delay) {
            return schedule('interval', callback, delay);
        },
        clearInterval(id) {
            tasks.delete(id);
        },
        advance(milliseconds) {
            const target = now + Math.max(0, Number(milliseconds) || 0);
            let iterations = 0;
            while (true) {
                let selectedId = null;
                let selected = null;
                for (const [id, task] of tasks.entries()) {
                    if (task.runAt > target) continue;
                    if (
                        !selected ||
                        task.runAt < selected.runAt ||
                        (task.runAt === selected.runAt && id < selectedId)
                    ) {
                        selectedId = id;
                        selected = task;
                    }
                }
                if (!selected) break;
                iterations += 1;
                if (iterations > 100000) {
                    throw new Error('fake timer loop exceeded safety limit');
                }
                now = selected.runAt;
                if (selected.type === 'timeout') {
                    tasks.delete(selectedId);
                } else {
                    selected.runAt += selected.interval || 1;
                }
                selected.callback();
            }
            now = target;
        },
        intervalCount() {
            return Array.from(tasks.values()).filter(
                (task) => task.type === 'interval',
            ).length;
        },
        timeoutCount() {
            return Array.from(tasks.values()).filter(
                (task) => task.type === 'timeout',
            ).length;
        },
        taskCount() {
            return tasks.size;
        },
    };
}

function append(parent, child) {
    parent.appendChild(child);
    return child;
}

function buildLogsFixture(documentRef) {
    const refs = {
        levelButtons: new Map(),
        levelCountBadges: new Map(),
        shortcutButtons: new Map(),
    };

    function element(tagName, options = {}) {
        const node = documentRef.createElement(tagName);
        if (options.id) {
            node.id = options.id;
            node.setAttribute('id', options.id);
            refs[options.id] = node;
        }
        if (options.className) node.className = options.className;
        if (options.text !== undefined) node.textContent = options.text;
        if (options.value !== undefined) node.value = options.value;
        if (options.hidden !== undefined) node.hidden = Boolean(options.hidden);
        if (options.attributes) {
            Object.entries(options.attributes).forEach(([name, value]) => {
                node.setAttribute(name, value);
            });
        }
        if (options.dataset) {
            Object.entries(options.dataset).forEach(([name, value]) => {
                node.dataset[name] = value;
            });
        }
        return node;
    }

    const root = element('main', {
        id: 'main-panel',
        className: 'main-panel',
        dataset: { page: 'logs' },
    });
    const header = element('header', { className: 'page-header log-page-header' });
    const heading = element('div', { className: 'log-heading' });
    const headingMain = element('div', { className: 'log-heading__main' });
    const summary = element('div', { className: 'log-summary' });

    append(summary, element('span', { id: 'logs-total', text: '—' }));
    append(summary, element('span', { id: 'logs-budget', text: '— / — MiB' }));
    append(summary, element('span', { id: 'logs-retention', text: '—' }));
    ['ERROR', 'WARNING'].forEach((level) => {
        const button = element('button', {
            className: `log-summary__alert log-summary__alert--${level.toLowerCase()}`,
            dataset: { levelShortcut: level },
            attributes: { type: 'button', 'aria-pressed': 'false' },
        });
        append(
            button,
            element('strong', {
                id: level === 'ERROR' ? 'logs-error-count' : 'logs-warning-count',
                text: '0',
            }),
        );
        refs.shortcutButtons.set(level, button);
        append(summary, button);
    });
    append(headingMain, summary);
    append(heading, headingMain);
    append(header, heading);

    const actions = element('div', { className: 'page-actions log-page-actions' });
    const follow = element('button', {
        id: 'log-follow',
        className: 'btn btn-secondary',
        attributes: { type: 'button', 'aria-pressed': 'true' },
    });
    append(follow, element('span', { id: 'log-follow-label', text: '暂停追踪' }));
    const followSvg = append(follow, element('svg', { className: 'icon' }));
    const followUse = append(
        followSvg,
        element('use', { attributes: { href: '#icon-pause' } }),
    );
    append(actions, follow);
    append(
        actions,
        element('button', {
            id: 'log-clear',
            className: 'btn btn-secondary',
            text: '清空日志',
            attributes: { type: 'button' },
        }),
    );
    const exportMenu = element('details', {
        id: 'log-export-menu',
        className: 'log-export-menu',
    });
    append(
        exportMenu,
        element('a', {
            id: 'log-export-text',
            href: '/logs/download/',
            dataset: {},
            attributes: {
                href: '/logs/download/',
                'data-no-pjax': '',
                download: '',
            },
        }),
    );
    append(
        exportMenu,
        element('a', {
            id: 'log-export-jsonl',
            attributes: {
                href: '/logs/download/?format=jsonl',
                'data-no-pjax': '',
                download: '',
            },
        }),
    );
    append(actions, exportMenu);
    append(header, actions);
    append(root, header);

    const card = element('section', { className: 'panel-card log-card' });
    const toolbar = element('div', { className: 'log-toolbar' });
    const levelRow = element('div', { className: 'log-filter-row' });
    const levelFilters = element('div', { id: 'log-level-filters' });
    ['ALL', 'DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'].forEach((level) => {
        const button = element('button', {
            className: `log-level-chip log-level-chip--${level.toLowerCase()}`,
            dataset: { logLevel: level },
            attributes: { type: 'button', 'aria-pressed': 'false' },
        });
        const count = element('span', {
            className: 'log-level-chip__count',
            text: level === 'ALL' ? '—' : '0',
            dataset: { levelCount: level },
        });
        append(button, count);
        if (level === 'ALL') button.classList.add('is-active');
        refs.levelButtons.set(level, button);
        refs.levelCountBadges.set(level, count);
        append(levelFilters, button);
    });
    append(levelRow, levelFilters);
    append(
        levelRow,
        element('button', {
            id: 'log-reset-filters',
            text: '重置筛选',
            hidden: true,
            attributes: { type: 'button' },
        }),
    );
    append(toolbar, levelRow);

    const controlsRow = element('div', { className: 'log-filter-row' });
    append(
        controlsRow,
        element('input', {
            id: 'log-search',
            tagName: 'input',
            attributes: { type: 'search' },
        }),
    );
    append(
        controlsRow,
        element('button', {
            id: 'log-search-clear',
            hidden: true,
            attributes: { type: 'button' },
        }),
    );
    append(
        controlsRow,
        element('select', {
            id: 'log-source-filter',
            tagName: 'select',
            value: 'all',
        }),
    );
    append(
        controlsRow,
        element('select', {
            id: 'log-time-filter',
            tagName: 'select',
            value: '',
        }),
    );
    const moduleFilter = element('span', {
        id: 'log-module-filter',
        hidden: true,
    });
    append(moduleFilter, element('strong', { id: 'log-module-filter-value' }));
    append(
        moduleFilter,
        element('button', {
            id: 'log-module-filter-clear',
            attributes: { type: 'button' },
        }),
    );
    append(controlsRow, moduleFilter);
    append(toolbar, controlsRow);
    append(card, toolbar);

    const viewer = element('div', {
        id: 'log-viewer',
        className: 'log-viewer',
        attributes: { tabindex: '0' },
    });
    viewer.clientHeight = 300;
    const loadOlder = element('div', {
        id: 'log-load-older',
        hidden: true,
    });
    append(
        loadOlder,
        element('button', {
            id: 'log-load-older-button',
            text: '加载更早日志',
            attributes: { type: 'button' },
        }),
    );
    append(viewer, loadOlder);
    append(
        viewer,
        element('div', {
            id: 'log-empty',
            className: 'log-empty',
            text: '正在加载日志…',
        }),
    );
    append(
        viewer,
        element('div', {
            id: 'log-entries',
            className: 'log-entries',
        }),
    );
    append(card, viewer);

    const unread = element('div', {
        id: 'log-unread',
        className: 'log-unread',
        hidden: true,
    });
    append(
        unread,
        element('button', {
            id: 'log-unread-button',
            attributes: { type: 'button' },
        }),
    );
    append(
        unread.querySelector('#log-unread-button'),
        element('span', { id: 'log-unread-count', text: '0' }),
    );
    append(card, unread);

    const footer = element('footer', { className: 'log-meta' });
    const connection = element('span', {
        id: 'log-connection',
        className: 'log-connection',
    });
    append(connection, element('i'));
    append(connection, element('span', { id: 'log-connection-label', text: '正在连接…' }));
    append(footer, connection);
    append(
        footer,
        element('span', {
            id: 'log-count-label',
            text: '视图 0 条 / 总匹配 0 条',
        }),
    );
    append(
        footer,
        element('button', {
            id: 'log-back-to-bottom',
            text: '回到底部',
            attributes: { type: 'button' },
        }),
    );
    append(card, footer);
    append(root, card);
    append(documentRef.body, root);

    return {
        root,
        refs,
        followUse,
    };
}

function jsonResponse(payload, options = {}) {
    const response = new Response(JSON.stringify(payload), {
        status: options.status || 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
    });
    if (options.redirected) {
        Object.defineProperty(response, 'redirected', {
            configurable: true,
            value: true,
        });
    }
    if (options.url) {
        Object.defineProperty(response, 'url', {
            configurable: true,
            value: options.url,
        });
    }
    return response;
}

function wrapSuccess(data) {
    return { status: 'success', message: 'ok', data };
}

function makeEntry(id, overrides = {}) {
    const seconds = String(id % 60).padStart(2, '0');
    return {
        id,
        ts: 1798716000 + id,
        time: `26/12/31 19:20:${seconds}`,
        full_time: `2026-12-31 19:20:${seconds}.123`,
        level: 'INFO',
        source: 'web',
        logger: 'app.utils.folder_monitor',
        module: 'folder_monitor.py:111',
        pid: 13,
        message: `日志消息 ${id}`,
        exception: '',
        ...overrides,
    };
}

function makeEntriesResponse(entries, overrides = {}) {
    const first = entries.length ? entries[0].id : null;
    const last = entries.length ? entries[entries.length - 1].id : null;
    return wrapSuccess({
        entries,
        has_more_before: false,
        oldest_id: first,
        newest_id: last,
        latest_global_id: last,
        matched_total: entries.length,
        ...overrides,
    });
}

function makeMetaResponse(overrides = {}) {
    return wrapSuccess({
        total_entries: 4820,
        db_size_bytes: 1245184,
        db_size_display: '1.19 MiB',
        retention_days: 7,
        max_entries: 20000,
        max_db_mb: 10,
        counts_by_level: {
            DEBUG: 0,
            INFO: 4510,
            WARNING: 240,
            ERROR: 68,
            CRITICAL: 2,
        },
        counts_by_source: { web: 3100, celery: 1720 },
        sources: ['web', 'celery'],
        modules: ['folder_monitor.py', 'scanner.py'],
        ...overrides,
    });
}

function createHarness(options = {}) {
    const documentRef = createFakeDocument();
    const fixture = buildLogsFixture(documentRef);
    const clock = createClock();
    const calls = [];
    const toasts = [];
    const confirmCalls = [];
    const clipboardWrites = [];
    let confirmResult = true;
    const currentUrl = new URL('http://localhost/?page=logs');
    let currentHref = currentUrl.href;
    let assignedUrl = null;
    const router =
        options.router ||
        (() =>
            makeEntriesResponse([], {
                matched_total: 0,
            }));

    const location = {
        get href() {
            return currentHref;
        },
        set href(value) {
            currentHref = new URL(value, currentHref).href;
        },
        get origin() {
            return new URL(currentHref).origin;
        },
        get pathname() {
            return new URL(currentHref).pathname;
        },
        get search() {
            return new URL(currentHref).search;
        },
        get hash() {
            return new URL(currentHref).hash;
        },
        assign(value) {
            assignedUrl = new URL(value, currentHref).href;
            currentHref = assignedUrl;
        },
    };

    function fetchImpl(url, fetchOptions = {}) {
        const parsed = new URL(String(url), currentHref);
        let body = fetchOptions.body;
        if (typeof body === 'string') {
            try {
                body = JSON.parse(body);
            } catch (error) {
                body = fetchOptions.body;
            }
        }
        const call = {
            url: String(url),
            pathname: parsed.pathname,
            search: parsed.search,
            params: parsed.searchParams,
            method: String(fetchOptions.method || 'GET').toUpperCase(),
            body,
            signal: fetchOptions.signal,
        };
        calls.push(call);

        return new Promise((resolve, reject) => {
            const signal = fetchOptions.signal;
            let settled = false;
            const finishReject = (error) => {
                if (settled) return;
                settled = true;
                if (signal) signal.removeEventListener('abort', handleAbort);
                reject(error);
            };
            const finishResolve = (result) => {
                if (settled) return;
                settled = true;
                if (signal) signal.removeEventListener('abort', handleAbort);
                resolve(
                    result instanceof Response
                        ? result
                        : jsonResponse(result),
                );
            };
            const handleAbort = () => {
                finishReject(new DOMException('Aborted', 'AbortError'));
            };
            if (signal && signal.aborted) {
                handleAbort();
                return;
            }
            if (signal) signal.addEventListener('abort', handleAbort, { once: true });

            Promise.resolve()
                .then(() => router(call, fetchOptions))
                .then(finishResolve, finishReject);
        });
    }

    const navigator = {
        clipboard: {
            writeText(text) {
                clipboardWrites.push(String(text));
                return Promise.resolve();
            },
        },
    };

    const window = {
        document: documentRef,
        location,
        navigator,
        URL,
        URLSearchParams,
        AbortController,
        Headers,
        FormData,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        confirm: () => true,
    };
    const context = {
        window,
        document: documentRef,
        location,
        navigator,
        fetch: fetchImpl,
        URL,
        URLSearchParams,
        AbortController,
        Headers,
        FormData,
        console,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
    };

    vm.runInNewContext(APP_SOURCE, context, { filename: 'app.js' });
    context.App = window.App;
    vm.runInNewContext(LOGS_SOURCE, context, { filename: 'logs.js' });

    const app = window.App;
    app.confirm = async (confirmOptions) => {
        confirmCalls.push(confirmOptions);
        return typeof confirmResult === 'function'
            ? confirmResult(confirmOptions)
            : confirmResult;
    };
    app.toast = (message, type = 'success') => {
        toasts.push({ message, type });
    };

    async function settle(rounds = 12) {
        for (let index = 0; index < rounds; index += 1) {
            await new Promise((resolve) => setImmediate(resolve));
        }
    }

    if (options.autoMount !== false) {
        app.pjax.mountPage(fixture.root);
    }

    return {
        app,
        window,
        document: documentRef,
        root: fixture.root,
        refs: { ...fixture.refs },
        followUse: fixture.followUse,
        clock,
        calls,
        toasts,
        confirmCalls,
        clipboardWrites,
        settle,
        setConfirmResult(value) {
            confirmResult = value;
        },
        unmount() {
            app.pjax.unmountPage();
        },
        lastCall(pathname) {
            for (let index = calls.length - 1; index >= 0; index -= 1) {
                if (!pathname || calls[index].pathname === pathname) {
                    return calls[index];
                }
            }
            return null;
        },
        entryCalls() {
            return calls.filter((call) => call.pathname === '/logs/entries/');
        },
        get assignedUrl() {
            return assignedUrl;
        },
    };
}

async function testInitialRenderAndMeta() {
    const entry = makeEntry(1024, {
        message: '目录[/115open/Public]的遍历扫描开始...',
        exception: 'Traceback (most recent call last):\nValueError: boom',
    });
    const harness = createHarness({
        router(call) {
            if (call.pathname === '/logs/entries/') {
                return makeEntriesResponse([entry], {
                    has_more_before: true,
                    matched_total: 342,
                    latest_global_id: 1024,
                });
            }
            if (call.pathname === '/logs/meta/') return makeMetaResponse();
            throw new Error(`unexpected request: ${call.url}`);
        },
    });
    await harness.settle();

    const initialCall = harness.entryCalls()[0];
    assert.equal(initialCall.params.get('source'), 'all');
    assert.equal(initialCall.params.get('limit'), '200');
    assert.equal(initialCall.params.has('after_id'), false);
    assert.ok(harness.lastCall('/logs/meta/'), 'metadata request should be sent');

    const rows = harness.refs['log-entries'].querySelectorAll('.log-entry');
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.dataset.entryId, '1024');
    assert.equal(
        row.querySelector('.log-entry__time').getAttribute('title'),
        entry.full_time,
    );
    assert.equal(row.querySelector('.log-level').textContent, 'INFO');
    assert.equal(row.querySelector('.log-source').textContent, 'Web');
    assert.equal(
        row.querySelector('.log-module').textContent,
        'folder_monitor.py:111',
    );
    assert.equal(
        row.querySelector('.log-message').textContent,
        entry.message,
    );
    assert.equal(row.querySelector('.log-exception-toggle').textContent, '查看异常堆栈');
    assert.equal(row.querySelector('.log-exception-code').hidden, true);

    assert.equal(harness.refs['logs-total'].textContent, '4820');
    assert.equal(harness.refs['logs-budget'].textContent, '1.19 MiB / 10 MiB');
    assert.equal(harness.refs['logs-retention'].textContent, '7');
    assert.equal(harness.refs['logs-error-count'].textContent, '68');
    assert.equal(harness.refs['logs-warning-count'].textContent, '240');
    assert.equal(harness.refs.levelCountBadges.get('INFO').textContent, '4510');
    assert.equal(
        harness.refs['log-count-label'].textContent,
        '视图 1 条 / 总匹配 342 条',
    );
    assert.equal(harness.refs['log-load-older'].hidden, false);
    assert.equal(
        harness.refs['log-connection-label'].textContent,
        '实时追踪中',
    );
    assert.equal(
        harness.refs['log-connection'].classList.contains('is-connected'),
        true,
    );
}

async function testFiltersSearchHighlightAndReset() {
    const baseEntries = [
        makeEntry(1, { level: 'INFO' }),
        makeEntry(2, { level: 'ERROR', message: '错误日志' }),
        makeEntry(3, { level: 'WARNING', source: 'celery' }),
    ];
    const maliciousMessage =
        '<img src=x onerror=alert(1)>needle<script>alert(2)</script>';
    const maliciousException = '<b>Traceback</b>\nValueError: unsafe';
    const needleEntry = makeEntry(900, {
        message: maliciousMessage,
        exception: maliciousException,
    });
    let queryNewest = 3;
    const harness = createHarness({
        router(call) {
            if (call.pathname === '/logs/meta/') return makeMetaResponse();
            if (call.pathname !== '/logs/entries/') {
                throw new Error(`unexpected request: ${call.url}`);
            }
            if (call.params.get('q') === 'needle') {
                queryNewest = 900;
                return makeEntriesResponse([needleEntry], {
                    has_more_before: false,
                    matched_total: 1,
                    latest_global_id: 900,
                });
            }
            if (call.params.has('after_id')) {
                return makeEntriesResponse([], {
                    matched_total: queryNewest,
                    latest_global_id: queryNewest,
                });
            }
            return makeEntriesResponse(baseEntries, {
                has_more_before: true,
                matched_total: 9,
                latest_global_id: 3,
            });
        },
    });
    await harness.settle();

    harness.refs.levelButtons.get('DEBUG').click();
    await harness.settle();
    assert.equal(
        harness.lastCall('/logs/entries/').params.get('levels'),
        'DEBUG',
    );

    harness.refs.levelButtons.get('ERROR').click();
    await harness.settle();
    assert.equal(
        harness.lastCall('/logs/entries/').params.get('levels'),
        'DEBUG,ERROR',
    );

    harness.refs['log-source-filter'].value = 'web';
    harness.refs['log-source-filter'].dispatch('change');
    await harness.settle();
    assert.equal(harness.lastCall('/logs/entries/').params.get('source'), 'web');
    assert.equal(
        harness.lastCall('/logs/entries/').params.get('levels'),
        'DEBUG,ERROR',
    );

    harness.refs['log-time-filter'].value = '1h';
    harness.refs['log-time-filter'].dispatch('change');
    await harness.settle();
    assert.equal(harness.lastCall('/logs/entries/').params.get('since'), '1h');
    assert.equal(harness.refs['log-reset-filters'].hidden, false);

    const callsBeforeSearch = harness.entryCalls().length;
    harness.refs['log-search'].value = 'needle';
    harness.refs['log-search'].dispatch('input');
    harness.clock.advance(249);
    await harness.settle();
    assert.equal(
        harness.entryCalls().length,
        callsBeforeSearch,
        'search request must wait for the 250 ms debounce',
    );
    harness.clock.advance(1);
    await harness.settle();

    const searchCall = harness.lastCall('/logs/entries/');
    assert.equal(searchCall.params.get('q'), 'needle');
    assert.equal(searchCall.params.get('levels'), 'DEBUG,ERROR');
    assert.equal(searchCall.params.get('source'), 'web');
    assert.equal(searchCall.params.get('since'), '1h');

    const row = harness.refs['log-entries'].querySelector('.log-entry');
    const message = row.querySelector('.log-message');
    const marks = message.querySelectorAll('mark');
    assert.equal(marks.length, 1);
    assert.equal(marks[0].textContent, 'needle');
    assert.equal(message.textContent, maliciousMessage);
    assert.equal(message.querySelectorAll('img').length, 0);
    assert.equal(message.querySelectorAll('script').length, 0);
    assert.equal(
        row.querySelector('.log-exception-code code').textContent,
        maliciousException,
    );
    assert.equal(
        row.querySelector('.log-exception-code').querySelectorAll('b').length,
        0,
    );

    const callsBeforePoll = harness.entryCalls().length;
    harness.clock.advance(2000);
    await harness.settle();
    const pollCall = harness.lastCall('/logs/entries/');
    assert.ok(harness.entryCalls().length > callsBeforePoll);
    assert.equal(pollCall.params.get('after_id'), '900');
    assert.equal(pollCall.params.get('q'), 'needle');
    assert.equal(pollCall.params.get('levels'), 'DEBUG,ERROR');
    assert.equal(pollCall.params.get('source'), 'web');
    assert.equal(pollCall.params.get('since'), '1h');

    harness.refs['log-reset-filters'].click();
    await harness.settle();
    const resetCall = harness.lastCall('/logs/entries/');
    assert.equal(resetCall.params.get('source'), 'all');
    assert.equal(resetCall.params.has('levels'), false);
    assert.equal(resetCall.params.has('since'), false);
    assert.equal(resetCall.params.has('q'), false);
    assert.equal(resetCall.params.has('module'), false);
    assert.equal(harness.refs['log-search'].value, '');
    assert.equal(harness.refs['log-reset-filters'].hidden, true);
    assert.equal(harness.refs['log-source-filter'].value, 'all');
    assert.equal(harness.refs['log-time-filter'].value, '');

    harness.refs.shortcutButtons.get('ERROR').click();
    await harness.settle();
    assert.equal(harness.lastCall('/logs/entries/').params.get('levels'), 'ERROR');
    harness.refs.shortcutButtons.get('ERROR').click();
    await harness.settle();
    assert.equal(
        harness.lastCall('/logs/entries/').params.has('levels'),
        false,
    );
}

async function testLoadOlderPreservesScrollPosition() {
    const olderEntries = [makeEntry(8), makeEntry(9)];
    const harness = createHarness({
        router(call) {
            if (call.pathname === '/logs/meta/') return makeMetaResponse();
            if (call.params.get('before_id') === '10') {
                return makeEntriesResponse(olderEntries, {
                    has_more_before: false,
                    matched_total: 342,
                    latest_global_id: 12,
                });
            }
            if (call.params.has('after_id')) {
                return makeEntriesResponse([], {
                    matched_total: 342,
                    latest_global_id: 12,
                });
            }
            return makeEntriesResponse(
                [makeEntry(10), makeEntry(11), makeEntry(12)],
                {
                    has_more_before: true,
                    matched_total: 342,
                    latest_global_id: 12,
                },
            );
        },
    });
    await harness.settle();

    const viewer = harness.refs['log-viewer'];
    viewer.scrollTop = 120;
    viewer.dispatch('scroll');
    const previousHeight = viewer.scrollHeight;
    const previousTop = viewer.scrollTop;

    harness.refs['log-load-older-button'].click();
    await harness.settle();

    const olderCall = harness.lastCall('/logs/entries/');
    assert.equal(olderCall.params.get('before_id'), '10');
    assert.equal(olderCall.params.get('source'), 'all');
    assert.equal(olderCall.params.get('limit'), '200');

    const ids = harness.refs['log-entries']
        .querySelectorAll('.log-entry')
        .map((row) => row.dataset.entryId);
    assert.deepEqual(ids, ['8', '9', '10', '11', '12']);
    assert.equal(
        viewer.scrollTop,
        previousTop + (viewer.scrollHeight - previousHeight),
    );
    assert.equal(harness.refs['log-load-older'].hidden, true);
    assert.equal(
        harness.refs['log-load-older-button'].textContent,
        '加载更早日志',
    );
    assert.equal(
        harness.refs['log-count-label'].textContent,
        '视图 5 条 / 总匹配 342 条',
    );
}

async function testPollingWindowResetAndAutoFollow() {
    const initialEntries = [1, 2, 3, 4, 5].map((id) => makeEntry(id));
    const burstEntries = Array.from({ length: 1500 }, (_, index) =>
        makeEntry(index + 6),
    );
    let burstServed = false;
    let resetServed = false;
    let resetMode = false;
    const harness = createHarness({
        router(call) {
            if (call.pathname === '/logs/meta/') return makeMetaResponse();
            if (call.pathname !== '/logs/entries/') {
                throw new Error(`unexpected request: ${call.url}`);
            }
            const afterId = call.params.get('after_id');
            if (afterId === '5' && !burstServed) {
                burstServed = true;
                return makeEntriesResponse(burstEntries, {
                    has_more_before: false,
                    oldest_id: 6,
                    newest_id: 1505,
                    latest_global_id: 1505,
                    matched_total: 1505,
                });
            }
            if (afterId === '1505' && !resetServed) {
                resetServed = true;
                resetMode = true;
                return makeEntriesResponse([], {
                    matched_total: 0,
                    latest_global_id: 2,
                });
            }
            if (!afterId && !call.params.has('before_id') && resetMode) {
                resetMode = false;
                return makeEntriesResponse([makeEntry(1), makeEntry(2)], {
                    matched_total: 2,
                    latest_global_id: 2,
                });
            }
            if (!afterId && !call.params.has('before_id')) {
                return makeEntriesResponse(initialEntries, {
                    matched_total: 5,
                    latest_global_id: 5,
                });
            }
            return makeEntriesResponse([], {
                matched_total: 2,
                latest_global_id: 2,
            });
        },
    });
    await harness.settle();

    assert.equal(harness.clock.intervalCount(), 1);
    harness.clock.advance(2000);
    await harness.settle();
    assert.equal(harness.lastCall('/logs/entries/').params.get('after_id'), '5');

    const burstRows = harness.refs['log-entries'].querySelectorAll('.log-entry');
    assert.equal(burstRows.length, 1500);
    assert.equal(burstRows[0].dataset.entryId, '6');
    assert.equal(burstRows[1499].dataset.entryId, '1505');
    assert.equal(harness.refs['log-load-older'].hidden, false);
    assert.equal(
        harness.refs['log-count-label'].textContent,
        '视图 1500 条 / 总匹配 1505 条',
    );

    const callsBeforeReset = harness.calls.length;
    harness.clock.advance(2000);
    await harness.settle(20);
    const resetCalls = harness.calls.slice(callsBeforeReset);
    assert.ok(
        resetCalls.some(
            (call) =>
                call.pathname === '/logs/entries/' &&
                call.params.get('after_id') === '1505',
        ),
        'poll should observe latest_global_id regression',
    );
    assert.ok(
        resetCalls.some(
            (call) =>
                call.pathname === '/logs/entries/' &&
                !call.params.has('after_id') &&
                !call.params.has('before_id'),
        ),
        'global reset should trigger a fresh first-screen request',
    );
    const recoveredIds = harness.refs['log-entries']
        .querySelectorAll('.log-entry')
        .map((row) => row.dataset.entryId);
    assert.deepEqual(recoveredIds, ['1', '2']);

    const followEntries = [1, 2, 3].map((id) => makeEntry(id));
    let followNewest = 3;
    const followHarness = createHarness({
        router(call) {
            if (call.pathname === '/logs/meta/') return makeMetaResponse();
            const afterId = call.params.get('after_id');
            if (afterId) {
                const previous = Number(afterId);
                if (previous < 5) {
                    followNewest = previous + 1;
                    return makeEntriesResponse([makeEntry(followNewest)], {
                        matched_total: followNewest,
                        latest_global_id: followNewest,
                    });
                }
                return makeEntriesResponse([], {
                    matched_total: followNewest,
                    latest_global_id: followNewest,
                });
            }
            return makeEntriesResponse(followEntries, {
                matched_total: 3,
                latest_global_id: 3,
            });
        },
    });
    await followHarness.settle();

    const viewer = followHarness.refs['log-viewer'];
    viewer.scrollTop = 0;
    viewer.dispatch('scroll');
    followHarness.clock.advance(2000);
    await followHarness.settle();
    assert.equal(followHarness.refs['log-unread'].hidden, false);
    assert.equal(followHarness.refs['log-unread-count'].textContent, '1');
    assert.equal(viewer.scrollTop, 0);

    followHarness.refs['log-back-to-bottom'].click();
    assert.equal(followHarness.refs['log-unread'].hidden, true);
    assert.equal(viewer.scrollTop, viewer.scrollHeight);
    assert.equal(viewer.scrollCalls.at(-1).behavior, 'smooth');

    followHarness.clock.advance(2000);
    await followHarness.settle();
    assert.equal(viewer.scrollCalls.at(-1).top, viewer.scrollHeight);
    assert.equal(viewer.scrollCalls.at(-1).behavior, 'smooth');
    assert.equal(followHarness.refs['log-unread'].hidden, true);

    followHarness.document.hidden = true;
    followHarness.document.dispatch('visibilitychange');
    assert.equal(followHarness.clock.intervalCount(), 0);
    const callsWhileHidden = followHarness.calls.length;
    followHarness.clock.advance(4000);
    await followHarness.settle();
    assert.equal(followHarness.calls.length, callsWhileHidden);

    followHarness.document.hidden = false;
    followHarness.document.dispatch('visibilitychange');
    await followHarness.settle();
    assert.equal(followHarness.clock.intervalCount(), 1);
    assert.equal(followHarness.lastCall('/logs/entries/').params.get('after_id'), '5');
}

async function testPauseClearExceptionAndExport() {
    const firstEntry = makeEntry(1, {
        exception: 'Traceback (most recent call last):\nValueError: hidden',
    });
    const searchEntry = makeEntry(2, {
        module: 'folder_monitor.py:111',
        message: 'needle & <x>',
    });
    let cleared = false;
    let metaRequests = 0;
    const harness = createHarness({
        router(call) {
            if (call.pathname === '/logs/meta/') {
                metaRequests += 1;
                return makeMetaResponse({
                    total_entries: cleared ? 0 : 4820,
                });
            }
            if (call.pathname === '/logs/clear/') {
                cleared = true;
                return wrapSuccess({
                    deleted: 2,
                    db_size_bytes: 0,
                    db_size_display: '0 B',
                });
            }
            if (call.pathname !== '/logs/entries/') {
                throw new Error(`unexpected request: ${call.url}`);
            }
            if (call.params.get('after_id')) {
                return makeEntriesResponse([], {
                    matched_total: cleared ? 0 : 1,
                    latest_global_id: call.params.get('after_id'),
                });
            }
            if (cleared) {
                return makeEntriesResponse([], {
                    matched_total: 0,
                    latest_global_id: 2,
                });
            }
            if (call.params.get('q')) {
                return makeEntriesResponse([searchEntry], {
                    matched_total: 1,
                    latest_global_id: 2,
                });
            }
            return makeEntriesResponse([firstEntry], {
                matched_total: 1,
                latest_global_id: 1,
            });
        },
    });
    await harness.settle();

    let row = harness.refs['log-entries'].querySelector('.log-entry');
    const exceptionToggle = row.querySelector('.log-exception-toggle');
    const exceptionCode = row.querySelector('.log-exception-code');
    exceptionToggle.click();
    assert.equal(exceptionToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(exceptionToggle.textContent, '收起异常堆栈');
    assert.equal(exceptionCode.hidden, false);
    exceptionToggle.click();
    assert.equal(exceptionToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(exceptionCode.hidden, true);

    row.querySelector('.log-copy').click();
    await harness.settle();
    assert.equal(harness.clipboardWrites.length, 1);
    assert.equal(
        harness.clipboardWrites[0],
        `${firstEntry.message}\n${firstEntry.exception}`,
    );
    assert.ok(
        harness.toasts.some((toast) => toast.message === '已复制日志消息'),
    );

    harness.refs['log-follow'].click();
    assert.equal(harness.refs['log-follow'].getAttribute('aria-pressed'), 'false');
    assert.equal(harness.refs['log-follow-label'].textContent, '继续追踪');
    assert.equal(harness.refs['log-connection-label'].textContent, '追踪已暂停');
    assert.equal(harness.clock.intervalCount(), 0);
    const callsPaused = harness.entryCalls().length;
    harness.clock.advance(4000);
    await harness.settle();
    assert.equal(harness.entryCalls().length, callsPaused);

    harness.refs['log-follow'].click();
    await harness.settle();
    assert.equal(harness.refs['log-follow'].getAttribute('aria-pressed'), 'true');
    assert.equal(harness.clock.intervalCount(), 1);
    assert.equal(harness.lastCall('/logs/entries/').params.get('after_id'), '1');

    harness.refs.levelButtons.get('INFO').click();
    await harness.settle();
    harness.refs.levelButtons.get('ERROR').click();
    await harness.settle();
    harness.refs['log-source-filter'].value = 'web';
    harness.refs['log-source-filter'].dispatch('change');
    await harness.settle();
    harness.refs['log-time-filter'].value = '1h';
    harness.refs['log-time-filter'].dispatch('change');
    await harness.settle();
    harness.refs['log-search'].value = 'needle & <x>';
    harness.refs['log-search'].dispatch('input');
    harness.clock.advance(250);
    await harness.settle();

    row = harness.refs['log-entries'].querySelector('.log-entry');
    assert.equal(row.dataset.entryId, '2');
    row.querySelector('.log-module').click();
    await harness.settle();
    assert.equal(
        harness.lastCall('/logs/entries/').params.get('module'),
        'folder_monitor.py',
    );
    assert.equal(harness.refs['log-module-filter'].hidden, false);
    assert.equal(
        harness.refs['log-module-filter-value'].textContent,
        'folder_monitor.py',
    );

    const exportTextUrl = new URL(
        harness.refs['log-export-text'].getAttribute('href'),
        'http://localhost',
    );
    const exportJsonlUrl = new URL(
        harness.refs['log-export-jsonl'].getAttribute('href'),
        'http://localhost',
    );
    assert.equal(exportTextUrl.pathname, '/logs/download/');
    assert.equal(exportJsonlUrl.pathname, '/logs/download/');
    for (const [url, format] of [
        [exportTextUrl, 'text'],
        [exportJsonlUrl, 'jsonl'],
    ]) {
        assert.equal(url.searchParams.get('format'), format);
        assert.equal(url.searchParams.get('levels'), 'INFO,ERROR');
        assert.equal(url.searchParams.get('source'), 'web');
        assert.equal(url.searchParams.get('since'), '1h');
        assert.equal(url.searchParams.get('q'), 'needle & <x>');
        assert.equal(url.searchParams.get('module'), 'folder_monitor.py');
    }
    assert.notEqual(
        harness.refs['log-export-text'].getAttribute('data-no-pjax'),
        null,
    );
    assert.notEqual(
        harness.refs['log-export-jsonl'].getAttribute('data-no-pjax'),
        null,
    );

    harness.refs['log-clear'].click();
    await harness.settle(20);
    assert.equal(harness.confirmCalls.length, 1);
    assert.equal(harness.confirmCalls[0].title, '清空运行日志');
    assert.match(harness.confirmCalls[0].message, /Web/);
    const clearCall = harness.lastCall('/logs/clear/');
    assert.equal(clearCall.method, 'POST');
    assert.deepEqual(clearCall.body, { source: 'web' });
    assert.ok(metaRequests >= 2, 'metadata should refresh after clearing');
    assert.ok(
        harness.toasts.some((toast) => toast.message === '已清空 2 条日志'),
    );
    assert.equal(
        harness.refs['log-entries'].querySelectorAll('.log-entry').length,
        0,
    );
    assert.match(harness.refs['log-empty'].textContent, /当前筛选条件无匹配日志/);
    assert.equal(harness.refs['log-clear'].disabled, false);

    const emptyHarness = createHarness({
        router(call) {
            if (call.pathname === '/logs/meta/') return makeMetaResponse();
            return makeEntriesResponse([], { matched_total: 0 });
        },
    });
    await emptyHarness.settle();
    assert.match(emptyHarness.refs['log-empty'].textContent, /暂无日志/);
    assert.equal(
        emptyHarness.refs['log-empty'].querySelector('[data-action="reset-filters"]'),
        null,
    );
}

async function testUnmountCleansTimersListenersAndRequests() {
    const entry = makeEntry(1);
    let pendingSignal = null;
    const harness = createHarness({
        router(call) {
            if (call.pathname === '/logs/meta/') return makeMetaResponse();
            if (call.params.get('source') === 'web') {
                pendingSignal = call.signal;
                return new Promise(() => {});
            }
            return makeEntriesResponse([entry], {
                matched_total: 1,
                latest_global_id: 1,
            });
        },
    });
    await harness.settle();

    assert.equal(harness.clock.intervalCount(), 1);
    assert.ok(harness.document.listenerCount('visibilitychange') > 0);
    assert.ok(harness.document.listenerCount('keydown') > 0);
    assert.ok(harness.refs['log-viewer'].listenerCount('scroll') > 0);
    assert.ok(harness.refs['log-viewer'].listenerCount('click') > 0);

    harness.refs['log-source-filter'].value = 'web';
    harness.refs['log-source-filter'].dispatch('change');
    await harness.settle(4);
    assert.ok(pendingSignal, 'filter change should start a pending request');
    assert.equal(pendingSignal.aborted, false);

    harness.refs['log-search'].value = 'pending search';
    harness.refs['log-search'].dispatch('input');
    assert.equal(harness.clock.timeoutCount(), 1);

    const callsBeforeUnmount = harness.calls.length;
    harness.unmount();
    await harness.settle();

    assert.equal(pendingSignal.aborted, true);
    assert.equal(harness.clock.intervalCount(), 0);
    assert.equal(harness.clock.timeoutCount(), 0);
    assert.equal(harness.document.listenerCount('visibilitychange'), 0);
    assert.equal(harness.document.listenerCount('keydown'), 0);
    assert.equal(harness.refs['log-viewer'].listenerCount('scroll'), 0);
    assert.equal(harness.refs['log-viewer'].listenerCount('click'), 0);
    assert.equal(harness.root.totalListenerCount(), 0);

    harness.document.hidden = false;
    harness.document.dispatch('visibilitychange');
    harness.clock.advance(4000);
    await harness.settle();
    assert.equal(harness.calls.length, callsBeforeUnmount);
}

async function run() {
    const tests = [
        ['initial render, metadata, and budget', testInitialRenderAndMeta],
        ['multi filters, debounced search, XSS-safe highlights, reset', testFiltersSearchHighlightAndReset],
        ['load older prepend and scroll preservation', testLoadOlderPreservesScrollPosition],
        ['tail polling, DOM window trim, reset recovery, auto-follow', testPollingWindowResetAndAutoFollow],
        ['pause/resume, clear, exception toggle, copy, and exports', testPauseClearExceptionAndExport],
        ['PJAX unmount cleanup', testUnmountCleansTimersListenersAndRequests],
    ];
    for (const [name, test] of tests) {
        await test();
        process.stdout.write(`ok - ${name}\n`);
    }
    process.stdout.write(`1..${tests.length}\n`);
}

run().catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
});
