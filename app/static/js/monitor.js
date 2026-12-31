(function () {
    'use strict';

    const tbody = document.getElementById('folder-table-body');
    if (!tbody) return;

    const tableWrap = tbody.closest('.table-wrap');
    const emptyState = document.getElementById('folder-empty');
    const emptyTitle = document.getElementById('folder-empty-title');
    const emptyCopy = document.getElementById('folder-empty-copy');
    const emptyAdd = document.getElementById('empty-add-folder');
    const countLabel = document.getElementById('folder-count-label');
    const searchInput = document.getElementById('folder-search');
    const refreshButton = document.getElementById('refresh-folders');
    const addButton = document.getElementById('add-folder');
    const statTotal = document.getElementById('stat-total');
    const statEnabled = document.getElementById('stat-enabled');
    const statDisabled = document.getElementById('stat-disabled');

    let folders = [];
    let loading = false;

    const folderDialog = new App.FolderDialog('monitor', {
        onSaved: () => loadFolders(),
    });

    function openCreateDialog(folder = '') {
        folderDialog.openCreate(folder);
    }

    function blacklistHtml(value) {
        const tags = String(value || '')
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
        if (!tags.length) return '<span class="muted">—</span>';
        const visibleTags = tags
            .slice(0, 2)
            .map((tag) => `<span class="tag" title="${App.escapeHtml(tag)}">${App.escapeHtml(tag)}</span>`)
            .join('');
        const more = tags.length > 2 ? `<span class="tag">+${tags.length - 2}</span>` : '';
        return `<div class="tag-list">${visibleTags}${more}</div>`;
    }

    function rowHtml(folder) {
        const enabled = Boolean(folder.enabled);
        const offset = Number(folder.offset || 0);
        const offsetLabel = offset > 0 ? `+${Math.round(offset * 100)}%` : '—';
        const folderName = App.escapeHtml(folder.name);
        return `
            <tr data-folder="${folderName}">
                <td>
                    <div class="status-toggle">
                        <label class="switch" title="${enabled ? '点击暂停' : '点击启用'}">
                            <input type="checkbox" data-action="toggle" ${enabled ? 'checked' : ''}
                                aria-label="${enabled ? '暂停' : '启用'} ${folderName}">
                            <span class="switch__track"></span>
                        </label>
                        <span class="status-text ${enabled ? 'is-on' : ''}">${enabled ? '启用' : '暂停'}</span>
                    </div>
                </td>
                <td>
                    <div class="path-cell">
                        <span class="path-cell__icon">
                            <svg class="icon"><use href="#icon-folder"></use></svg>
                        </span>
                        <div class="path-cell__body">
                            <span class="path-cell__name" title="${folderName}">${folderName}</span>
                            <span class="path-cell__meta">#${App.escapeHtml(folder.sort_index)} · ${enabled ? '定时任务运行中' : '定时任务已暂停'}</span>
                        </div>
                    </div>
                </td>
                <td><span class="badge badge--info">${App.escapeHtml(folder.interval)}</span></td>
                <td class="mono-cell">${offsetLabel}</td>
                <td>${blacklistHtml(folder.blacklist)}</td>
                <td class="mono-cell">${App.escapeHtml(folder.next_run_time)}</td>
                <td class="cell-actions">
                    <div class="action-group">
                        <button type="button" class="icon-button icon-button--scan" data-action="scan"
                            title="立即扫描" aria-label="立即扫描 ${folderName}">
                            <svg class="icon"><use href="#icon-play"></use></svg>
                        </button>
                        <button type="button" class="icon-button" data-action="edit"
                            title="编辑" aria-label="编辑 ${folderName}">
                            <svg class="icon"><use href="#icon-edit"></use></svg>
                        </button>
                        <button type="button" class="icon-button icon-button--danger" data-action="delete"
                            title="删除" aria-label="删除 ${folderName}">
                            <svg class="icon"><use href="#icon-trash"></use></svg>
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }

    function render() {
        const query = searchInput.value.trim().toLowerCase();
        const visible = folders.filter((folder) => {
            const haystack = `${folder.name} ${folder.interval} ${folder.blacklist}`.toLowerCase();
            return haystack.includes(query);
        });

        statTotal.textContent = folders.length;
        statEnabled.textContent = folders.filter((folder) => folder.enabled).length;
        statDisabled.textContent = folders.filter((folder) => !folder.enabled).length;
        countLabel.textContent = query
            ? `找到 ${visible.length} / ${folders.length} 个目录`
            : `共 ${folders.length} 个目录`;

        if (!folders.length) {
            tableWrap.hidden = true;
            emptyState.hidden = false;
            emptyTitle.textContent = '还没有监控目录';
            emptyCopy.textContent = '添加一个目录后，系统会按设定间隔检查 mtime 并触发局部扫描。';
            emptyAdd.hidden = false;
            tbody.innerHTML = '';
            return;
        }

        if (!visible.length) {
            tableWrap.hidden = true;
            emptyState.hidden = false;
            emptyTitle.textContent = '没有匹配的目录';
            emptyCopy.textContent = '换一个目录名、间隔或黑名单关键词试试。';
            emptyAdd.hidden = true;
            tbody.innerHTML = '';
            return;
        }

        tableWrap.hidden = false;
        emptyState.hidden = true;
        tbody.innerHTML = visible.map(rowHtml).join('');
    }

    function renderLoading() {
        tableWrap.hidden = false;
        emptyState.hidden = true;
        tbody.innerHTML = `
            <tr>
                <td colspan="7">
                    <div class="table-loading">
                        <span class="spinner"></span>
                        正在加载监控目录…
                    </div>
                </td>
            </tr>
        `;
    }

    function renderError(error) {
        tableWrap.hidden = false;
        emptyState.hidden = true;
        tbody.innerHTML = `
            <tr>
                <td colspan="7">
                    <div class="table-loading">
                        <svg class="icon"><use href="#icon-alert"></use></svg>
                        ${App.escapeHtml(error.message || '监控目录加载失败')}
                    </div>
                </td>
            </tr>
        `;
    }

    async function loadFolders(showFeedback = false) {
        if (loading) return;
        loading = true;
        if (showFeedback) App.setButtonBusy(refreshButton, true, '刷新中…');
        try {
            folders = await App.api('/monitor/list/');
            render();
        } catch (error) {
            renderError(error);
            App.toast(error.message, 'error');
        } finally {
            loading = false;
            if (showFeedback) App.setButtonBusy(refreshButton, false);
        }
    }

    addButton.addEventListener('click', () => openCreateDialog());
    emptyAdd.addEventListener('click', () => openCreateDialog());
    refreshButton.addEventListener('click', () => loadFolders(true));
    searchInput.addEventListener('input', App.debounce(render, 100));

    tbody.addEventListener('change', async (event) => {
        const toggle = event.target.closest('input[data-action="toggle"]');
        if (!toggle) return;
        const row = toggle.closest('tr');
        const folder = row.dataset.folder;
        const enabled = toggle.checked;
        toggle.disabled = true;
        try {
            const result = await App.api('/monitor/edit_status/', {
                method: 'PUT',
                body: { folder, enabled },
            });
            App.toast(result.message);
            await loadFolders();
        } catch (error) {
            toggle.checked = !enabled;
            toggle.disabled = false;
            App.toast(error.message, 'error');
        }
    });

    tbody.addEventListener('click', async (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button) return;
        const action = button.dataset.action;
        const row = button.closest('tr');
        const folderName = row.dataset.folder;
        const record = folders.find((folder) => folder.name === folderName);

        if (action === 'edit' && record) {
            folderDialog.openEdit(record);
            return;
        }

        if (action === 'scan') {
            button.disabled = true;
            try {
                const result = await App.api('/monitor/scan/', {
                    method: 'POST',
                    body: { folder: folderName, force: false },
                });
                App.toast(result.message);
                await loadFolders();
            } catch (error) {
                App.toast(error.message, 'error');
            } finally {
                button.disabled = false;
            }
            return;
        }

        if (action === 'delete') {
            const confirmed = await App.confirm({
                title: '删除监控目录',
                message: `确定删除“${folderName}”的监控配置吗？已有 mtime 缓存不会被立即清除。`,
                confirmText: '删除配置',
            });
            if (!confirmed) return;
            button.disabled = true;
            try {
                const result = await App.api('/monitor/delete/', {
                    method: 'DELETE',
                    body: { folder: folderName },
                });
                App.toast(result.message);
                await loadFolders();
            } catch (error) {
                button.disabled = false;
                App.toast(error.message, 'error');
            }
        }
    });

    renderLoading();
    loadFolders();
})();
