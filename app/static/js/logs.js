(function () {
    'use strict';

    function createLogsPage(root) {
        const viewer = root.querySelector('#log-viewer');
        if (!viewer) return null;

        const empty = root.querySelector('#log-empty');
        const searchInput = root.querySelector('#log-search');
        const levelSelect = root.querySelector('#log-level');
        const refreshButton = root.querySelector('#log-refresh');
        const followButton = root.querySelector('#log-follow');
        const clearButton = root.querySelector('#log-clear');
        const connection = root.querySelector('#log-connection');
        const countLabel = root.querySelector('#log-count-label');
        const MAX_LINES = 3000;
        const controller = new AbortController();
        const cleanups = [];
        let disposed = false;
        let intervalId = null;
        let offset = null;
        let loading = false;
        let follow = true;
        let lines = [];

        const listen = (target, type, handler, options) => {
            target.addEventListener(type, handler, options);
            cleanups.push(() => target.removeEventListener(type, handler, options));
        };

        function severityOf(line) {
            const match = line.match(/\[(DEBUG|INFO|WARNING|ERROR|CRITICAL)\]/i);
            return match ? match[1].toUpperCase() : 'INFO';
        }

        function lineMatches(line) {
            const query = searchInput.value.trim().toLowerCase();
            const level = levelSelect.value;
            if (query && !line.textContent.toLowerCase().includes(query)) return false;
            if (level !== 'ALL' && line.dataset.level !== level) return false;
            return true;
        }

        function applyFilters() {
            if (disposed) return;
            let visible = 0;
            lines.forEach((line) => {
                const matches = lineMatches(line);
                line.classList.toggle('is-hidden', !matches);
                if (matches) visible += 1;
            });
            const queryActive = searchInput.value.trim() || levelSelect.value !== 'ALL';
            countLabel.textContent = queryActive
                ? `显示 ${visible} / ${lines.length} 行`
                : `${lines.length} 行`;
        }

        function clearLines(message) {
            lines.forEach((line) => line.remove());
            lines = [];
            empty.hidden = false;
            empty.textContent = message || '暂无日志';
            applyFilters();
        }

        function appendLine(text) {
            if (!text) return;
            const severity = severityOf(text);
            const line = document.createElement('div');
            line.className = `log-line log-line--${severity}`;
            line.dataset.level = severity;
            line.textContent = text;
            if (!lineMatches(line)) line.classList.add('is-hidden');
            viewer.appendChild(line);
            lines.push(line);

            while (lines.length > MAX_LINES) {
                const removed = lines.shift();
                removed.remove();
            }
            empty.hidden = true;
        }

        function ingest(content) {
            if (!content) return;
            const parts = content.split(/\r?\n/);
            if (parts.length && parts[parts.length - 1] === '') parts.pop();
            parts.forEach(appendLine);
        }

        function setConnection(state, text) {
            connection.className = 'log-connection';
            if (state === 'connected') connection.classList.add('is-connected');
            if (state === 'error') connection.classList.add('is-error');
            connection.querySelector('span').textContent = text;
        }

        function scrollToBottom() {
            if (follow) viewer.scrollTop = viewer.scrollHeight;
        }

        async function loadLog({ reset = false } = {}) {
            if (loading || disposed) return;
            loading = true;
            if (reset) {
                offset = null;
                clearLines('正在读取日志…');
            }
            setConnection('loading', '正在读取…');

            try {
                const query = offset === null ? '' : `?offset=${encodeURIComponent(offset)}`;
                const result = await App.api(`/logs/content/${query}`, {
                    signal: controller.signal,
                });
                if (disposed) return;
                if (reset || result.reset) {
                    clearLines('暂无日志');
                }
                offset = result.next_offset;
                ingest(result.content);
                if (!lines.length) {
                    empty.hidden = false;
                    empty.textContent = '暂无日志';
                }
                setConnection('connected', '已连接 · 自动刷新');
                applyFilters();
                scrollToBottom();
            } catch (error) {
                if (disposed || error.name === 'AbortError') return;
                setConnection('error', '读取失败');
                if (!lines.length) {
                    empty.hidden = false;
                    empty.textContent = error.message || '日志读取失败';
                }
            } finally {
                if (!disposed) loading = false;
            }
        }

        const applyFilterDebounced = App.debounce(applyFilters, 120);
        listen(searchInput, 'input', applyFilterDebounced);
        listen(levelSelect, 'change', applyFilters);

        listen(refreshButton, 'click', async () => {
            if (disposed) return;
            App.setButtonBusy(refreshButton, true, '刷新中…');
            await loadLog({ reset: true });
            if (!disposed) App.setButtonBusy(refreshButton, false);
        });

        listen(followButton, 'click', () => {
            if (disposed) return;
            follow = !follow;
            followButton.setAttribute('aria-pressed', String(follow));
            followButton.querySelector('span').textContent = follow ? '滚动开启' : '滚动关闭';
            followButton
                .querySelector('use')
                .setAttribute('href', follow ? '#icon-pause' : '#icon-play');
            if (follow) scrollToBottom();
        });

        listen(clearButton, 'click', () => {
            if (!disposed) clearLines('视图已清空，继续等待新日志…');
        });

        intervalId = window.setInterval(() => {
            if (!document.hidden && !disposed) loadLog();
        }, 1500);

        const handleVisibilityChange = () => {
            if (!document.hidden && !disposed) loadLog();
        };
        document.addEventListener('visibilitychange', handleVisibilityChange);

        loadLog({ reset: true });

        return {
            destroy() {
                if (disposed) return;
                disposed = true;
                if (intervalId !== null) {
                    window.clearInterval(intervalId);
                    intervalId = null;
                }
                document.removeEventListener('visibilitychange', handleVisibilityChange);
                controller.abort();
                applyFilterDebounced.cancel();
                cleanups.forEach((cleanup) => cleanup());
                cleanups.length = 0;
                lines = [];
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
