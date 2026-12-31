(function () {
    'use strict';

    function createMonitorPage(root) {
        const tbody = root.querySelector('#folder-table-body');
        if (!tbody) return null;

        const tableWrap = tbody.closest('.table-wrap');
        const emptyState = root.querySelector('#folder-empty');
        const emptyTitle = root.querySelector('#folder-empty-title');
        const emptyCopy = root.querySelector('#folder-empty-copy');
        const emptyAdd = root.querySelector('#empty-add-folder');
        const countLabel = root.querySelector('#folder-count-label');
        const searchInput = root.querySelector('#folder-search');
        const refreshButton = root.querySelector('#refresh-folders');
        const addButton = root.querySelector('#add-folder');
        const statTotal = root.querySelector('#stat-total');
        const statEnabled = root.querySelector('#stat-enabled');
        const statDisabled = root.querySelector('#stat-disabled');
        const pagination = App.createTablePagination({
            root,
            container: '#folder-pagination',
            storageKey: 'pps.monitor.pageSize',
            defaultPageSize: 10,
            pageSizes: [10, 20, 50, 'all'],
            onChange: () => render(),
        });
        const controller = new AbortController();
        const cleanups = [];
        let disposed = false;
        let folders = [];
        let loading = false;

        const listen = (target, type, handler, options) => {
            target.addEventListener(type, handler, options);
            cleanups.push(() => target.removeEventListener(type, handler, options));
        };

        const folderDialog = new App.FolderDialog('monitor', {
            root,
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
            const more = tags.length > 2
                ? `<span class="tag" title="${App.escapeHtml(tags.slice(2).join(', '))}">+${tags.length - 2}</span>`
                : '';
            return `<div class="tag-list" title="${App.escapeHtml(tags.join(', '))}">${visibleTags}${more}</div>`;
        }

        function rowHtml(folder) {
            const enabled = Boolean(folder.enabled);
            const offset = Number(folder.offset || 0);
            const offsetLabel = offset > 0 ? `+${Math.round(offset * 100)}%` : '—';
            const folderPath = String(folder.name || '');
            const alias = String(folder.alias || '').trim();
            const displayName = alias || folderPath;
            const displayTitle = alias ? `${alias} (${folderPath})` : folderPath;
            const folderName = App.escapeHtml(folderPath);
            const folderLabel = App.escapeHtml(displayName);
            const folderTitle = App.escapeHtml(displayTitle);
            const interval = App.escapeHtml(folder.interval);
            const nextRun = App.escapeHtml(folder.next_run_time);
            return `
                <tr data-folder="${folderName}">
                    <td class="cell-status">
                        <div class="status-toggle">
                            <label class="switch" title="${enabled ? '点击暂停' : '点击启用'}">
                                <input type="checkbox" data-action="toggle" ${enabled ? 'checked' : ''}
                                    aria-label="${enabled ? '暂停' : '启用'} ${folderName}">
                                <span class="switch__track"></span>
                            </label>
                            <span class="status-text ${enabled ? 'is-on' : ''}">${enabled ? '启用' : '暂停'}</span>
                        </div>
                    </td>
                    <td class="cell-folder">
                        <div class="path-cell">
                            <span class="path-cell__name" title="${folderTitle}">${folderLabel}</span>
                        </div>
                    </td>
                    <td class="cell-interval" title="${interval}"><span class="badge badge--info">${interval}</span></td>
                    <td class="cell-offset mono-cell">${offsetLabel}</td>
                    <td class="cell-blacklist">${blacklistHtml(folder.blacklist)}</td>
                    <td class="cell-next-run mono-cell" title="${nextRun}">${nextRun}</td>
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
            if (disposed) return;
            const query = searchInput.value.trim().toLowerCase();
            const visible = folders.filter((folder) => {
                const haystack = `${folder.name} ${folder.alias || ''} ${folder.interval} ${folder.blacklist}`.toLowerCase();
                return haystack.includes(query);
            });

            statTotal.textContent = folders.length;
            statEnabled.textContent = folders.filter((folder) => folder.enabled).length;
            statDisabled.textContent = folders.filter((folder) => !folder.enabled).length;
            countLabel.textContent = `显示 ${visible.length} 个目录`;
            pagination.setTotal(visible.length);

            if (!folders.length) {
                tableWrap.hidden = true;
                pagination.setVisible(false);
                emptyState.hidden = false;
                emptyTitle.textContent = '还没有监控目录';
                emptyCopy.textContent = '添加一个目录后，系统会按设定间隔检查 mtime 并触发局部扫描。';
                emptyAdd.hidden = false;
                tbody.innerHTML = '';
                return;
            }

            if (!visible.length) {
                tableWrap.hidden = true;
                pagination.setVisible(false);
                emptyState.hidden = false;
                emptyTitle.textContent = '没有匹配的目录';
                emptyCopy.textContent = '换一个目录名、间隔或黑名单关键词试试。';
                emptyAdd.hidden = true;
                tbody.innerHTML = '';
                return;
            }

            tableWrap.hidden = false;
            pagination.setVisible(true);
            emptyState.hidden = true;
            tbody.innerHTML = pagination.getSlice(visible).map(rowHtml).join('');
        }

        function renderLoading() {
            pagination.setTotal(0);
            pagination.setVisible(false);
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
            if (disposed) return;
            pagination.setTotal(0);
            pagination.setVisible(false);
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
            if (loading || disposed) return;
            loading = true;
            if (showFeedback) App.setButtonBusy(refreshButton, true, '刷新中…');
            try {
                folders = await App.api('/monitor/list/', { signal: controller.signal });
                if (disposed) return;
                render();
            } catch (error) {
                if (disposed || error.name === 'AbortError') return;
                renderError(error);
                App.toast(error.message, 'error');
            } finally {
                if (!disposed) {
                    loading = false;
                    if (showFeedback) App.setButtonBusy(refreshButton, false);
                }
            }
        }

        const renderDebounced = App.debounce(render, 100);
        listen(addButton, 'click', () => openCreateDialog());
        listen(emptyAdd, 'click', () => openCreateDialog());
        listen(refreshButton, 'click', () => loadFolders(true));
        listen(searchInput, 'input', () => {
            pagination.resetPage();
            renderDebounced();
        });

        listen(tbody, 'change', async (event) => {
            const toggle = event.target.closest('input[data-action="toggle"]');
            if (!toggle || disposed) return;
            const row = toggle.closest('tr');
            const folder = row.dataset.folder;
            const enabled = toggle.checked;
            toggle.disabled = true;
            try {
                const result = await App.api('/monitor/edit_status/', {
                    method: 'PUT',
                    body: { folder, enabled },
                    signal: controller.signal,
                });
                if (disposed) return;
                App.toast(result.message);
                await loadFolders();
            } catch (error) {
                if (disposed || error.name === 'AbortError') return;
                toggle.checked = !enabled;
                toggle.disabled = false;
                App.toast(error.message, 'error');
            }
        });

        listen(tbody, 'click', async (event) => {
            const button = event.target.closest('button[data-action]');
            if (!button || disposed) return;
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
                        signal: controller.signal,
                    });
                    if (disposed) return;
                    App.toast(result.message);
                    await loadFolders();
                } catch (error) {
                    if (disposed || error.name === 'AbortError') return;
                    App.toast(error.message, 'error');
                } finally {
                    if (!disposed) button.disabled = false;
                }
                return;
            }

            if (action === 'delete') {
                const confirmed = await App.confirm({
                    title: '删除监控目录',
                    message: `确定删除“${folderName}”的监控配置吗？已有 mtime 缓存不会被立即清除。`,
                    confirmText: '删除配置',
                });
                if (!confirmed || disposed) return;
                button.disabled = true;
                try {
                    const result = await App.api('/monitor/delete/', {
                        method: 'DELETE',
                        body: { folder: folderName },
                        signal: controller.signal,
                    });
                    if (disposed) return;
                    App.toast(result.message);
                    await loadFolders();
                } catch (error) {
                    if (disposed || error.name === 'AbortError') return;
                    button.disabled = false;
                    App.toast(error.message, 'error');
                }
            }
        });

        renderLoading();
        loadFolders();

        return {
            destroy() {
                if (disposed) return;
                disposed = true;
                controller.abort();
                renderDebounced.cancel();
                pagination.destroy();
                cleanups.forEach((cleanup) => cleanup());
                cleanups.length = 0;
                folderDialog.destroy();
            },
        };
    }

    let instance = null;
    App.registerPage('monitor', {
        mount(root) {
            if (instance) instance.destroy();
            instance = createMonitorPage(root);
        },
        unmount() {
            if (instance) {
                instance.destroy();
                instance = null;
            }
        },
    });
})();
