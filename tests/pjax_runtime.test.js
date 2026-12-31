'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'app', 'static', 'js', 'app.js'),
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
    };
}

function createHarness(options = {}) {
    const initialUrl = options.initialUrl || 'http://localhost/';
    const initialPage = options.initialPage || 'monitor';
    const documentListeners = new Map();
    const windowListeners = new Map();
    const historyEntries = [];
    let currentMain;
    let fetchImpl = () => Promise.reject(new Error('fetch was not configured'));
    let assignedUrl = null;
    let currentLocation = new URL(initialUrl);
    const navItems = ['monitor', 'files', 'logs'].map((name, index) => ({
        dataset: { nav: name },
        offsetTop: index * 56,
        offsetHeight: 56,
        classList: createClassList(),
        attributes: {},
        setAttribute(attribute, value) {
            this.attributes[attribute] = String(value);
        },
        removeAttribute(attribute) {
            delete this.attributes[attribute];
        },
    }));
    const notch = {
        style: { transition: '', transform: '', height: '' },
        offsetHeight: 56,
        classList: createClassList(),
    };
    const sidebarNav = {
        querySelector(selector) {
            return selector === '.nav-notch' ? notch : null;
        },
        querySelectorAll(selector) {
            return selector === '.nav-item' ? navItems : [];
        },
    };

    function makeMain(page) {
        return {
            dataset: { page: page || '' },
            attributes: {},
            setAttribute(name, value) {
                this.attributes[name] = String(value);
            },
            removeAttribute(name) {
                delete this.attributes[name];
            },
            replaceWith(nextMain) {
                currentMain = nextMain;
            },
        };
    }

    currentMain = makeMain(initialPage);

    const progress = {
        classList: createClassList(),
        attributes: {},
        setAttribute(name, value) {
            this.attributes[name] = String(value);
        },
        removeAttribute(name) {
            delete this.attributes[name];
        },
    };

    const location = {
        get href() {
            return currentLocation.href;
        },
        set href(value) {
            currentLocation = new URL(value, currentLocation.href);
        },
        get origin() {
            return currentLocation.origin;
        },
        get pathname() {
            return currentLocation.pathname;
        },
        get search() {
            return currentLocation.search;
        },
        get hash() {
            return currentLocation.hash;
        },
        assign(value) {
            const next = new URL(value, currentLocation.href);
            assignedUrl = next.href;
            currentLocation = next;
        },
    };

    const history = {
        state: null,
        scrollRestoration: 'auto',
        pushState(state, title, url) {
            this.state = state;
            location.href = url;
            historyEntries.push({ method: 'pushState', url: location.href, state });
        },
        replaceState(state, title, url) {
            this.state = state;
            if (url) location.href = url;
            historyEntries.push({ method: 'replaceState', url: location.href, state });
        },
    };

    const document = {
        title: '初始 · 局部扫描',
        body: {
            dataset: {},
            classList: createClassList(),
        },
        addEventListener(type, handler) {
            if (!documentListeners.has(type)) documentListeners.set(type, []);
            documentListeners.get(type).push(handler);
        },
        getElementById(id) {
            if (id === 'pjax-progress') return progress;
            if (id === 'sidebar-nav') return sidebarNav;
            return null;
        },
        querySelector(selector) {
            if (selector === '.main-panel') return currentMain;
            if (selector === '.app-frame--auth') return null;
            return null;
        },
        querySelectorAll() {
            return [];
        },
        importNode(node) {
            return node;
        },
        createElement() {
            return {
                className: '',
                textContent: '',
                classList: createClassList(),
                appendChild() {},
                remove() {},
                setAttribute() {},
            };
        },
    };

    class FakeDOMParser {
        parseFromString(html) {
            const pageMatch = html.match(/data-page="([^"]*)"/);
            const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
            const parsedMain = makeMain(pageMatch ? pageMatch[1] : '');
            return {
                title: titleMatch ? titleMatch[1] : '',
                querySelector(selector) {
                    if (selector === '.main-panel[data-page]' || selector === '.main-panel') {
                        return parsedMain;
                    }
                    if (selector === '.app-frame--auth') {
                        return html.includes('app-frame--auth') ? {} : null;
                    }
                    return null;
                },
            };
        }
    }

    const window = {
        location,
        history,
        document,
        scrollY: 0,
        scrollTo(x, y) {
            this.scrollY = y;
        },
        matchMedia() {
            return { matches: false };
        },
        addEventListener(type, handler) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(handler);
        },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        requestAnimationFrame(callback) {
            return setTimeout(callback, 0);
        },
        URL,
        AbortController,
        Headers,
        FormData,
        DOMParser: FakeDOMParser,
    };

    const context = {
        window,
        document,
        history,
        location,
        fetch: (...args) => fetchImpl(...args),
        URL,
        AbortController,
        Headers,
        FormData,
        DOMParser: FakeDOMParser,
        HTMLDialogElement: class HTMLDialogElement {},
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
    };

    vm.runInNewContext(APP_SOURCE, context, { filename: 'app.js' });
    const app = window.App;

    return {
        app,
        window,
        document,
        location,
        history,
        historyEntries,
        progress,
        get currentMain() {
            return currentMain;
        },
        get assignedUrl() {
            return assignedUrl;
        },
        get windowListeners() {
            return windowListeners;
        },
        get navItems() {
            return navItems;
        },
        setFetch(nextFetch) {
            fetchImpl = nextFetch;
        },
        fireDomReady() {
            (documentListeners.get('DOMContentLoaded') || []).forEach((handler) => handler());
        },
    };
}

function wait(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function makeLink(rawHref, attributes = {}) {
    return {
        href: new URL(rawHref, 'http://localhost/').href,
        target: attributes.target || '',
        getAttribute(name) {
            if (name === 'href') return rawHref;
            return Object.prototype.hasOwnProperty.call(attributes, name)
                ? attributes[name]
                : null;
        },
        hasAttribute(name) {
            return (
                name === 'href' ||
                Object.prototype.hasOwnProperty.call(attributes, name)
            );
        },
    };
}

function htmlResponse(url, page, extra = {}) {
    const status = extra.status === undefined ? 200 : extra.status;
    return {
        url,
        status,
        ok: status >= 200 && status < 300,
        redirected: Boolean(extra.redirected),
        headers: {
            get(name) {
                return name.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null;
            },
        },
        async text() {
            if (extra.html) return extra.html;
            return (
                `<!doctype html><html><head><title>${page} · 局部扫描</title></head>` +
                `<body><div class="app-frame"><main class="main-panel" data-page="${page}">` +
                `</main></div></body></html>`
            );
        },
    };
}

async function testRouteGuards() {
    const harness = createHarness();
    const { isEligibleLink, isPjaxPageUrl, isAuthUrl, isDownloadUrl, pageNameForUrl } =
        harness.app.pjax;

    assert.equal(
        isEligibleLink(
            makeLink('/?page=files&path=%2F115open%2FPublic'),
            { button: 0 },
        ),
        true,
    );
    assert.equal(isEligibleLink(makeLink('/?page=logs'), { button: 0 }), true);
    assert.equal(isEligibleLink(makeLink('/?page=monitor'), { button: 0 }), true);
    assert.equal(
        isEligibleLink(makeLink('/?page=settings&section=media'), { button: 0 }),
        true,
    );
    assert.equal(isEligibleLink(makeLink('/'), { button: 0 }), true);
    assert.equal(isEligibleLink(makeLink('https://example.test/files/'), { button: 0 }), false);
    assert.equal(isEligibleLink(makeLink('/auth/login/'), { button: 0 }), false);
    assert.equal(isEligibleLink(makeLink('/?page=login'), { button: 0 }), false);
    assert.equal(isEligibleLink(makeLink('/logs/download/'), { button: 0 }), false);
    assert.equal(isEligibleLink(makeLink('/files/foo/', { 'data-no-pjax': '' }), { button: 0 }), false);
    assert.equal(isEligibleLink(makeLink('/files/foo/', { download: '' }), { button: 0 }), false);
    assert.equal(isEligibleLink(makeLink('/files/foo/', { target: '_blank' }), { button: 0 }), false);
    assert.equal(isEligibleLink(makeLink('#section'), { button: 0 }), false);
    assert.equal(isEligibleLink(makeLink('/files/foo/'), { button: 1 }), false);
    assert.equal(isEligibleLink(makeLink('/files/foo/'), { button: 0, ctrlKey: true }), false);
    assert.equal(isEligibleLink(makeLink('/files/foo/'), { button: 0, metaKey: true }), false);
    assert.equal(isEligibleLink(makeLink('/files/foo/'), { button: 0, shiftKey: true }), false);
    assert.equal(isEligibleLink(makeLink('/files/foo/'), { button: 0, altKey: true }), false);

    assert.equal(
        isPjaxPageUrl(new URL('http://localhost/?page=files&path=%2Ffoo')),
        true,
    );
    assert.equal(isPjaxPageUrl(new URL('http://localhost/?page=logs')), true);
    assert.equal(
        isPjaxPageUrl(new URL('http://localhost/?page=settings&section=backup')),
        true,
    );
    assert.equal(isPjaxPageUrl(new URL('http://localhost/')), true);
    assert.equal(isPjaxPageUrl(new URL('http://localhost/auth/login/')), false);
    assert.equal(isPjaxPageUrl(new URL('http://localhost/?page=login')), false);
    assert.equal(isPjaxPageUrl(new URL('http://localhost/?page=unknown')), false);
    assert.equal(isPjaxPageUrl(new URL('http://localhost/logs/download/')), false);
    assert.equal(isPjaxPageUrl(new URL('http://localhost/logs/content/')), false);
    assert.equal(isPjaxPageUrl(new URL('https://example.test/files/')), false);
    assert.equal(isAuthUrl(new URL('http://localhost/auth/login/')), true);
    assert.equal(isAuthUrl(new URL('http://localhost/?page=login')), true);
    assert.equal(isDownloadUrl(new URL('http://localhost/logs/download/')), true);
    assert.equal(
        pageNameForUrl(new URL('http://localhost/?page=files&path=%2F115open')),
        'files',
    );
    assert.equal(pageNameForUrl(new URL('http://localhost/?page=logs')), 'logs');
    assert.equal(pageNameForUrl(new URL('http://localhost/?page=monitor')), 'monitor');
    assert.equal(
        pageNameForUrl(new URL('http://localhost/?page=settings&section=storage')),
        'settings',
    );
    assert.equal(pageNameForUrl(new URL('http://localhost/')), 'monitor');
    assert.equal(pageNameForUrl(new URL('http://localhost/?page=login')), null);
    assert.equal(pageNameForUrl(new URL('http://localhost/files/115open/')), 'files');
}

async function testAbortAndLifecycle() {
    const harness = createHarness();
    const events = [];
    harness.app.registerPage('monitor', {
        mount: () => events.push('monitor:mount'),
        unmount: () => events.push('monitor:unmount'),
    });
    harness.app.registerPage('files', {
        mount: () => events.push('files:mount'),
        unmount: () => events.push('files:unmount'),
    });
    harness.app.registerPage('logs', {
        mount: () => events.push('logs:mount'),
        unmount: () => events.push('logs:unmount'),
    });
    harness.fireDomReady();

    let firstSignal = null;
    let callCount = 0;
    harness.setFetch((url, options) => {
        callCount += 1;
        if (callCount === 1) {
            firstSignal = options.signal;
            return new Promise((resolve, reject) => {
                options.signal.addEventListener('abort', () => {
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
            });
        }
        return Promise.resolve(htmlResponse('http://localhost/?page=logs', 'logs'));
    });

    const first = harness.app.pjax.navigate('/?page=files');
    const second = harness.app.pjax.navigate('/?page=logs');
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.equal(firstSignal.aborted, true);
    assert.equal(firstResult, false);
    assert.equal(secondResult, true);
    assert.deepEqual(events, ['monitor:mount', 'monitor:unmount', 'logs:mount']);
    assert.equal(harness.currentMain.dataset.page, 'logs');
    assert.equal(harness.document.title, 'logs · 局部扫描');
    assert.equal(harness.location.href, 'http://localhost/?page=logs');
    assert.equal(harness.historyEntries.some((entry) => entry.method === 'pushState'), true);
}

async function testLoginRedirectFallback() {
    const harness = createHarness();
    const events = [];
    harness.app.registerPage('monitor', {
        mount: () => events.push('monitor:mount'),
        unmount: () => events.push('monitor:unmount'),
    });
    harness.fireDomReady();
    harness.setFetch(() =>
        Promise.resolve(
            htmlResponse('http://localhost/?page=login', 'login', {
                redirected: true,
                html:
                    '<!doctype html><html><body><div class="app-frame app-frame--auth">' +
                    '<main class="main-panel" data-page="login"></main></div></body></html>',
            }),
        ),
    );

    const result = await harness.app.pjax.navigate('/?page=files');

    assert.equal(result, false);
    assert.equal(harness.assignedUrl, 'http://localhost/?page=login');
    assert.equal(harness.currentMain.dataset.page, 'monitor');
    assert.deepEqual(events, ['monitor:mount']);
}

async function testNon2xxKeepsCurrentPage() {
    const harness = createHarness();
    harness.app.registerPage('monitor', {
        mount() {},
        unmount() {},
    });
    harness.fireDomReady();
    harness.setFetch(() =>
        Promise.resolve(
            htmlResponse('http://localhost/?page=files&path=%2Fbroken', 'files', {
                status: 504,
            }),
        ),
    );

    const result = await harness.app.pjax.navigate('/?page=files&path=%2Fbroken');

    assert.equal(result, false);
    assert.equal(harness.currentMain.dataset.page, 'monitor');
    assert.equal(harness.assignedUrl, null);
}

async function testQueryOnlyNavigationAndSidebar() {
    const harness = createHarness();
    harness.app.registerPage('monitor', { mount() {}, unmount() {} });
    harness.app.registerPage('files', { mount() {}, unmount() {} });
    harness.app.registerPage('logs', { mount() {}, unmount() {} });
    harness.fireDomReady();

    const requested = [];
    harness.setFetch((url) => {
        requested.push(String(url));
        const target = new URL(url);
        const page = target.searchParams.get('page') || 'monitor';
        return Promise.resolve(htmlResponse(target.href, page));
    });

    await harness.app.pjax.navigate('/?page=files&path=%2F115open');
    assert.equal(
        harness.location.href,
        'http://localhost/?page=files&path=%2F115open',
    );
    assert.equal(
        harness.navItems.find((item) => item.classList.contains('is-active')).dataset.nav,
        'files',
    );

    await harness.app.pjax.navigate('/?page=files&path=%2F115open%2FPublic');
    assert.equal(requested.length, 2);
    assert.equal(
        harness.location.href,
        'http://localhost/?page=files&path=%2F115open%2FPublic',
    );
    assert.equal(harness.currentMain.dataset.page, 'files');
    assert.equal(
        harness.historyEntries.filter((entry) => entry.method === 'pushState').length,
        2,
    );

    await harness.app.pjax.navigate('/?page=logs');
    assert.equal(
        harness.navItems.find((item) => item.classList.contains('is-active')).dataset.nav,
        'logs',
    );
    assert.equal(harness.currentMain.dataset.page, 'logs');
}

async function testQueryPopStateRefetchesAndSyncsSidebar() {
    const harness = createHarness({
        initialUrl: 'http://localhost/?page=files&path=%2F115open',
        initialPage: 'files',
    });
    harness.app.registerPage('monitor', { mount() {}, unmount() {} });
    harness.app.registerPage('files', { mount() {}, unmount() {} });
    harness.app.registerPage('logs', { mount() {}, unmount() {} });
    harness.fireDomReady();

    const requested = [];
    harness.setFetch((url) => {
        requested.push(String(url));
        const target = new URL(url);
        const page = target.searchParams.get('page') || 'monitor';
        return Promise.resolve(htmlResponse(target.href, page));
    });
    const popstate = harness.windowListeners.get('popstate')[0];

    harness.location.href = 'http://localhost/?page=logs';
    popstate({ state: null });
    await wait(10);

    assert.equal(requested.at(-1), 'http://localhost/?page=logs');
    assert.equal(harness.currentMain.dataset.page, 'logs');
    assert.equal(
        harness.navItems.find((item) => item.classList.contains('is-active')).dataset.nav,
        'logs',
    );

    harness.location.href = 'http://localhost/?page=files&path=%2F115open%2FPublic';
    popstate({ state: null });
    await wait(10);

    assert.equal(
        requested.at(-1),
        'http://localhost/?page=files&path=%2F115open%2FPublic',
    );
    assert.equal(harness.currentMain.dataset.page, 'files');
    assert.equal(
        harness.navItems.find((item) => item.classList.contains('is-active')).dataset.nav,
        'files',
    );
}

function testHashPopStateDoesNotRefetch() {
    const harness = createHarness({
        initialUrl: 'http://localhost/?page=files&path=%2Ffoo',
        initialPage: 'files',
    });
    harness.app.registerPage('files', {
        mount() {},
        unmount() {},
    });
    harness.fireDomReady();

    let fetchCount = 0;
    harness.setFetch(() => {
        fetchCount += 1;
        return Promise.reject(new Error('hash navigation should not fetch'));
    });
    const popstate = harness.windowListeners.get('popstate')[0];
    harness.location.href = 'http://localhost/?page=files&path=%2Ffoo#section';
    popstate({ state: null });

    assert.equal(fetchCount, 0);
}

async function main() {
    await testRouteGuards();
    await testAbortAndLifecycle();
    await testLoginRedirectFallback();
    await testNon2xxKeepsCurrentPage();
    await testQueryOnlyNavigationAndSidebar();
    await testQueryPopStateRefetchesAndSyncsSidebar();
    testHashPopStateDoesNotRefetch();
    console.log('pjax runtime tests: ok');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
