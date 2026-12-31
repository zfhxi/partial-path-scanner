(function () {
    'use strict';

    const viewer = document.getElementById('log-viewer');
    if (!viewer) return;

    const empty = document.getElementById('log-empty');
    const searchInput = document.getElementById('log-search');
    const levelSelect = document.getElementById('log-level');
    const refreshButton = document.getElementById('log-refresh');
    const followButton = document.getElementById('log-follow');
    const clearButton = document.getElementById('log-clear');
    const connection = document.getElementById('log-connection');
    const countLabel = document.getElementById('log-count-label');
    const MAX_LINES = 3000;

    let offset = null;
    let loading = false;
    let follow = true;
    let lines = [];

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
        if (loading) return;
        loading = true;
        if (reset) {
            offset = null;
            clearLines('正在读取日志…');
        }
        setConnection('loading', '正在读取…');

        try {
            const query = offset === null ? '' : `?offset=${encodeURIComponent(offset)}`;
            const result = await App.api(`/logs/content/${query}`);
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
            setConnection('error', '读取失败');
            if (!lines.length) {
                empty.hidden = false;
                empty.textContent = error.message || '日志读取失败';
            }
        } finally {
            loading = false;
        }
    }

    searchInput.addEventListener('input', App.debounce(applyFilters, 120));
    levelSelect.addEventListener('change', applyFilters);

    refreshButton.addEventListener('click', async () => {
        App.setButtonBusy(refreshButton, true, '刷新中…');
        await loadLog({ reset: true });
        App.setButtonBusy(refreshButton, false);
    });

    followButton.addEventListener('click', () => {
        follow = !follow;
        followButton.setAttribute('aria-pressed', String(follow));
        followButton.querySelector('span').textContent = follow ? '滚动开启' : '滚动关闭';
        followButton.querySelector('use').setAttribute('href', follow ? '#icon-pause' : '#icon-play');
        if (follow) scrollToBottom();
    });

    clearButton.addEventListener('click', () => {
        clearLines('视图已清空，继续等待新日志…');
    });

    window.setInterval(() => {
        if (!document.hidden) loadLog();
    }, 1500);

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) loadLog();
    });

    loadLog({ reset: true });
})();
