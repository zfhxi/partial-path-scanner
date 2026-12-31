(function () {
    'use strict';

    function createFilesPage(root) {
        const tbody = root.querySelector('#file-table-body');
        if (!tbody) return null;

        const rows = Array.from(tbody.querySelectorAll('.file-row'));
        const tableWrap = tbody.closest('.table-wrap');
        const searchInput = root.querySelector('#file-search');
        const countLabel = root.querySelector('#file-count-label');
        const emptyState = root.querySelector('#file-empty');
        const emptyTitle = root.querySelector('#file-empty-title');
        const emptyCopy = root.querySelector('#file-empty-copy');
        const refreshButton = root.querySelector('#refresh-files');
        const mtimeDialog = root.querySelector('#files-mtime-dialog');
        const mtimeForm = root.querySelector('#files-mtime-form');
        const mtimeFolder = root.querySelector('#files-mtime-folder');
        const mtimeStrategy = root.querySelector('#files-mtime-strategy');
        const mtimeError = root.querySelector('#files-mtime-error');
        const mtimeSubmit = mtimeForm ? mtimeForm.querySelector('button[type="submit"]') : null;
        const pagination = App.createTablePagination({
            root,
            container: '#file-pagination',
            storageKey: 'pps.files.pageSize',
            defaultPageSize: 10,
            pageSizes: [10, 50, 100, 'all'],
            onChange: () => applyFilter(),
        });
        const hasRows = rows.length > 0;
        const controller = new AbortController();
        const cleanups = [];
        let disposed = false;

        const listen = (target, type, handler, options) => {
            target.addEventListener(type, handler, options);
            cleanups.push(() => target.removeEventListener(type, handler, options));
        };

        const folderDialog = new App.FolderDialog('files', {
            root,
            onSaved: () => {},
        });

        function applyFilter() {
            if (disposed) return;
            const query = searchInput.value.trim().toLowerCase();
            const matches = rows.filter(
                (row) => !query || row.textContent.toLowerCase().includes(query),
            );
            pagination.setTotal(matches.length);
            const pageRows = new Set(pagination.getSlice(matches));
            rows.forEach((row) => {
                row.hidden = !pageRows.has(row);
            });
            tbody.removeAttribute('data-pagination-pending');
            pagination.setVisible(matches.length > 0);
            countLabel.textContent = `显示 ${matches.length} 项`;

            if (matches.length === 0) {
                if (tableWrap) tableWrap.hidden = true;
                emptyState.hidden = false;
                emptyTitle.textContent = hasRows ? '没有匹配的条目' : '当前目录为空';
                emptyCopy.textContent = hasRows
                    ? '换一个关键词试试。'
                    : '这个目录下暂时没有文件或子目录。';
            } else {
                if (tableWrap) tableWrap.hidden = false;
                emptyState.hidden = true;
            }
        }

        function openMtimeDialog(path) {
            if (disposed || !mtimeDialog) return;
            mtimeFolder.value = path;
            mtimeStrategy.value = 'partial';
            mtimeError.hidden = true;
            mtimeError.textContent = '';
            mtimeDialog.showModal();
        }

        const applyFilterDebounced = App.debounce(applyFilter, 100);
        listen(searchInput, 'input', () => {
            pagination.resetPage();
            applyFilterDebounced();
        });
        listen(refreshButton, 'click', () => App.reloadCurrentPage());

        listen(tbody, 'click', async (event) => {
            const button = event.target.closest('button[data-action]');
            if (!button || disposed) return;
            const action = button.dataset.action;
            const path = button.dataset.path;

            if (action === 'add-monitor') {
                folderDialog.openCreate(path);
                return;
            }

            if (action === 'update-mtime') {
                openMtimeDialog(path);
                return;
            }

            if (action === 'scan') {
                const confirmed = await App.confirm({
                    title: '立即扫描目录',
                    message: `立即扫描“${path}”并刷新对应的媒体库路径？`,
                    confirmText: '开始扫描',
                    danger: false,
                });
                if (!confirmed || disposed) return;

                button.disabled = true;
                try {
                    const result = await App.api('/monitor/scan/', {
                        method: 'POST',
                        body: { folder: path, force: true },
                        signal: controller.signal,
                    });
                    if (disposed) return;
                    App.toast(result.message);
                } catch (error) {
                    if (disposed || error.name === 'AbortError') return;
                    App.toast(error.message, 'error');
                } finally {
                    if (!disposed) button.disabled = false;
                }
            }
        });

        if (mtimeForm) {
            listen(mtimeForm, 'submit', async (event) => {
                event.preventDefault();
                if (disposed || !mtimeForm.reportValidity()) return;
                mtimeError.hidden = true;
                App.setButtonBusy(mtimeSubmit, true, '提交中…');
                try {
                    const result = await App.api('/monitor/mtime/', {
                        method: 'PUT',
                        body: {
                            folder: mtimeFolder.value,
                            mtime_update_strategy: mtimeStrategy.value,
                        },
                        signal: controller.signal,
                    });
                    if (disposed) return;
                    App.toast(result.message);
                    mtimeDialog.close('saved');
                } catch (error) {
                    if (disposed || error.name === 'AbortError') return;
                    mtimeError.textContent = error.message;
                    mtimeError.hidden = false;
                } finally {
                    if (!disposed) App.setButtonBusy(mtimeSubmit, false);
                }
            });
        }

        applyFilter();

        return {
            destroy() {
                if (disposed) return;
                disposed = true;
                controller.abort();
                applyFilterDebounced.cancel();
                pagination.destroy();
                cleanups.forEach((cleanup) => cleanup());
                cleanups.length = 0;
                folderDialog.destroy();
                if (mtimeDialog && mtimeDialog.open) mtimeDialog.close('cancel');
            },
        };
    }

    let instance = null;
    App.registerPage('files', {
        mount(root) {
            if (instance) instance.destroy();
            instance = createFilesPage(root);
        },
        unmount() {
            if (instance) {
                instance.destroy();
                instance = null;
            }
        },
    });
})();
