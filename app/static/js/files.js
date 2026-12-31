(function () {
    'use strict';

    const tbody = document.getElementById('file-table-body');
    if (!tbody) return;

    const rows = Array.from(tbody.querySelectorAll('.file-row'));
    const searchInput = document.getElementById('file-search');
    const countLabel = document.getElementById('file-count-label');
    const emptyState = document.getElementById('file-empty');
    const emptyTitle = document.getElementById('file-empty-title');
    const emptyCopy = document.getElementById('file-empty-copy');
    const refreshButton = document.getElementById('refresh-files');
    const mtimeDialog = document.getElementById('files-mtime-dialog');
    const mtimeForm = document.getElementById('files-mtime-form');
    const mtimeFolder = document.getElementById('files-mtime-folder');
    const mtimeStrategy = document.getElementById('files-mtime-strategy');
    const mtimeError = document.getElementById('files-mtime-error');
    const mtimeSubmit = mtimeForm ? mtimeForm.querySelector('button[type="submit"]') : null;
    const hasRows = rows.length > 0;

    const folderDialog = new App.FolderDialog('files', {
        onSaved: () => {},
    });

    function applyFilter() {
        const query = searchInput.value.trim().toLowerCase();
        let visible = 0;
        rows.forEach((row) => {
            const matches = !query || row.textContent.toLowerCase().includes(query);
            row.hidden = !matches;
            if (matches) visible += 1;
        });
        countLabel.textContent = query ? `显示 ${visible} / ${rows.length} 项` : `显示 ${visible} 项`;

        if (visible === 0) {
            emptyState.hidden = false;
            emptyTitle.textContent = hasRows ? '没有匹配的条目' : '当前目录为空';
            emptyCopy.textContent = hasRows ? '换一个关键词试试。' : '这个目录下暂时没有文件或子目录。';
        } else {
            emptyState.hidden = true;
        }
    }

    function openMtimeDialog(path) {
        mtimeFolder.value = path;
        mtimeStrategy.value = 'partial';
        mtimeError.hidden = true;
        mtimeError.textContent = '';
        mtimeDialog.showModal();
    }

    searchInput.addEventListener('input', App.debounce(applyFilter, 100));
    refreshButton.addEventListener('click', () => window.location.reload());

    tbody.addEventListener('click', async (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button) return;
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
            if (!confirmed) return;

            button.disabled = true;
            try {
                const result = await App.api('/monitor/scan/', {
                    method: 'POST',
                    body: { folder: path, force: true },
                });
                App.toast(result.message);
            } catch (error) {
                App.toast(error.message, 'error');
            } finally {
                button.disabled = false;
            }
        }
    });

    if (mtimeForm) {
        mtimeForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (!mtimeForm.reportValidity()) return;
            mtimeError.hidden = true;
            App.setButtonBusy(mtimeSubmit, true, '提交中…');
            try {
                const result = await App.api('/monitor/mtime/', {
                    method: 'PUT',
                    body: {
                        folder: mtimeFolder.value,
                        mtime_update_strategy: mtimeStrategy.value,
                    },
                });
                App.toast(result.message);
                mtimeDialog.close('saved');
            } catch (error) {
                mtimeError.textContent = error.message;
                mtimeError.hidden = false;
            } finally {
                App.setButtonBusy(mtimeSubmit, false);
            }
        });
    }

    applyFilter();
})();
