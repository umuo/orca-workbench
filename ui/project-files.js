(function initProjectFileBrowser(root) {
  'use strict';

  function createProjectFileBrowser({
    el,
    desktop,
    showInspector,
    switchInspectorTab,
    copyToClipboard,
    showSaveStatus,
    getProjectRoot,
    onQuoteFileRange,
  }) {
    let currentTreeDir = '';
    let lastViewedFileContent = '';
    let currentViewedPath = '';
    let selectedStartLine = null;
    let selectedEndLine = null;

    function syncLineSelectionUi() {
      const bodyEl = el('file-viewer-body');
      const quoteBtn = el('file-viewer-quote-btn');
      const hasRange = Number.isInteger(selectedStartLine) && selectedStartLine > 0;
      const start = hasRange ? Math.min(selectedStartLine, selectedEndLine || selectedStartLine) : null;
      const end = hasRange ? Math.max(selectedStartLine, selectedEndLine || selectedStartLine) : null;

      if (bodyEl) {
        for (const row of bodyEl.querySelectorAll('.fv-line')) {
          const ln = Number(row.dataset.line);
          row.classList.toggle('is-selected', hasRange && ln >= start && ln <= end);
        }
      }
      if (quoteBtn) {
        if (hasRange && currentViewedPath && typeof onQuoteFileRange === 'function') {
          quoteBtn.textContent = end > start ? `引用 L${start}-L${end}` : `引用 L${start}`;
          quoteBtn.classList.remove('hidden');
        } else {
          quoteBtn.classList.add('hidden');
        }
      }
    }

    function renderTreeBreadcrumb(relDir) {
      const wrap = el('file-tree-breadcrumb');
      if (!wrap) return;
      const rootBtn = document.createElement('button');
      rootBtn.type = 'button';
      rootBtn.className = 'crumb-btn';
      const rootPath = typeof getProjectRoot === 'function' ? getProjectRoot() : '';
      rootBtn.textContent = rootPath ? rootPath.split('/').filter(Boolean).pop() : '根目录';
      rootBtn.onclick = () => void loadProjectTree('');
      const nodes = [rootBtn];

      if (relDir) {
        const parts = relDir.split('/').filter(Boolean);
        let acc = '';
        for (const part of parts) {
          acc = acc ? `${acc}/${part}` : part;
          const sep = document.createElement('span');
          sep.className = 'sep';
          sep.textContent = '/';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'crumb-btn';
          btn.textContent = part;
          const targetDir = acc;
          btn.onclick = () => void loadProjectTree(targetDir);
          nodes.push(sep, btn);
        }
      }
      wrap.replaceChildren(...nodes);
    }

    function resolveMarkdownFileLink(rawHref, startAttr = null, endAttr = null) {
      let href = String(rawHref || '').trim();
      let startLine = startAttr ? Number(startAttr) : null;
      let endLine = endAttr ? Number(endAttr) : null;

      const hashIdx = href.indexOf('#');
      if (hashIdx >= 0) {
        const hash = href.slice(hashIdx + 1);
        href = href.slice(0, hashIdx);
        const m = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
        if (m && !Number.isInteger(startLine)) {
          startLine = Number(m[1]);
          endLine = Number(m[2] || m[1]);
        }
      }

      let fsPath = href;
      if (fsPath.startsWith('file://')) {
        fsPath = fsPath.slice('file://'.length);
        try { fsPath = decodeURIComponent(fsPath); } catch {}
        fsPath = fsPath.replace(/^\/([A-Za-z]:\/)/, '$1');
      } else {
        try { fsPath = decodeURIComponent(fsPath); } catch {}
      }

      const isDirHint = fsPath.endsWith('/');
      let relPath = fsPath.replace(/\\/g, '/').replace(/^\.\//, '');
      const rootNorm = String((typeof getProjectRoot === 'function' ? getProjectRoot() : '') || '')
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
      if (rootNorm) {
        if (relPath === rootNorm || relPath === `${rootNorm}/`) {
          relPath = '';
        } else if (relPath.startsWith(`${rootNorm}/`)) {
          relPath = relPath.slice(rootNorm.length + 1);
        }
      }
      if (!isDirHint) {
        relPath = relPath.replace(/\/+$/, '');
      }
      return {
        relPath,
        isDirHint,
        startLine: Number.isInteger(startLine) && startLine > 0 ? startLine : null,
        endLine: Number.isInteger(endLine) && endLine > 0 ? endLine : null,
      };
    }

    async function openProjectFile(relPath, { startLine = null, endLine = null } = {}) {
      try {
        const res = await desktop.projectReadFile(relPath);
        currentViewedPath = res.path || relPath;
        selectedStartLine = Number.isInteger(startLine) && startLine > 0 ? startLine : null;
        selectedEndLine = Number.isInteger(endLine) && endLine > 0 ? endLine : selectedStartLine;
        const lineTag = Number.isInteger(startLine)
          ? `#L${startLine}${Number.isInteger(endLine) && endLine !== startLine ? `-L${endLine}` : ''}`
          : '';
        el('file-viewer-path').textContent = `${currentViewedPath}${lineTag}`;
        const bodyEl = el('file-viewer-body');
        if (res.binary) {
          lastViewedFileContent = '';
          selectedStartLine = null;
          selectedEndLine = null;
          bodyEl.textContent = `二进制文件（${res.sizeBytes} 字节），暂不支持文本预览。`;
        } else {
          lastViewedFileContent = res.content || '';
          const displayText = lastViewedFileContent + (res.truncated ? '\n\n…（文件超过 200 KB，已截断显示）' : '');
          if (typeof root.renderHighlightedCodeLinesInto === 'function') {
            const firstHl = root.renderHighlightedCodeLinesInto(bodyEl, displayText, currentViewedPath, { startLine, endLine });
            el('file-viewer-box').classList.remove('hidden');
            syncLineSelectionUi();
            if (firstHl) {
              requestAnimationFrame(() => firstHl.scrollIntoView({ block: 'center', behavior: 'smooth' }));
            }
            return;
          }
          bodyEl.textContent = displayText;
        }
        syncLineSelectionUi();
        el('file-viewer-box').classList.remove('hidden');
      } catch (err) {
        const msg = String(err?.message || '未知错误');
        if (msg.includes('NOT_A_FILE')) {
          el('file-viewer-box').classList.add('hidden');
          await loadProjectTree(String(relPath || '').replace(/\/+$/, ''));
          return;
        }
        el('file-viewer-path').textContent = relPath;
        lastViewedFileContent = '';
        el('file-viewer-body').textContent = `读取失败：${msg}`;
        el('file-viewer-box').classList.remove('hidden');
      }
    }

    async function openMarkdownFilePreview({ href, startLine = null, endLine = null }) {
      const target = resolveMarkdownFileLink(href, startLine, endLine);
      showInspector(true);
      switchInspectorTab('files');
      const cleanRel = String(target.relPath || '').replace(/\/+$/, '');
      if (target.isDirHint || !cleanRel) {
        el('file-viewer-box')?.classList.add('hidden');
        await loadProjectTree(cleanRel);
        return;
      }
      const slashIdx = cleanRel.lastIndexOf('/');
      const parentDir = slashIdx > 0 && !cleanRel.startsWith('/') ? cleanRel.slice(0, slashIdx) : '';
      if (parentDir && parentDir !== currentTreeDir) {
        void loadProjectTree(parentDir);
      }
      await openProjectFile(cleanRel, { startLine: target.startLine, endLine: target.endLine });
    }

    async function loadProjectTree(relDir = '') {
      currentTreeDir = relDir;
      renderTreeBreadcrumb(relDir);
      const listEl = el('file-tree-list');
      if (!listEl) return;
      try {
        const data = await desktop.projectTree(relDir);
        const items = [];
        if (relDir) {
          const parentDir = relDir.split('/').slice(0, -1).join('/');
          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'file-change-row';
          const icon = document.createElement('span');
          icon.className = 'file-kind-icon';
          icon.textContent = '↩';
          const name = document.createElement('span');
          name.className = 'file-name';
          name.textContent = '..（返回上级）';
          upBtn.append(icon, name);
          upBtn.onclick = () => void loadProjectTree(parentDir);
          items.push(upBtn);
        }
        for (const entry of data.entries || []) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'file-change-row';
          const icon = document.createElement('span');
          icon.className = 'file-kind-icon';
          icon.textContent = entry.kind === 'dir' ? '▸' : '·';
          const name = document.createElement('span');
          name.className = 'file-name';
          name.textContent = entry.kind === 'dir' ? `${entry.name}/` : entry.name;
          btn.append(icon, name);
          btn.onclick = () => {
            if (entry.kind === 'dir') void loadProjectTree(entry.path);
            else void openProjectFile(entry.path);
          };
          items.push(btn);
        }
        if (!items.length) {
          const empty = document.createElement('div');
          empty.className = 'diff-empty';
          empty.textContent = '空目录';
          listEl.replaceChildren(empty);
        } else {
          listEl.replaceChildren(...items);
        }
      } catch {
        const errEl = document.createElement('div');
        errEl.className = 'diff-empty';
        errEl.textContent = '读取工作空间目录失败';
        listEl.replaceChildren(errEl);
      }
    }

    function wireEvents() {
      const refreshBtn = el('refresh-tree');
      if (refreshBtn) refreshBtn.onclick = () => void loadProjectTree(currentTreeDir);
      const copyBtn = el('file-viewer-copy');
      if (copyBtn) copyBtn.onclick = () => copyToClipboard(lastViewedFileContent, copyBtn);
      const quoteBtn = el('file-viewer-quote-btn');
      if (quoteBtn) {
        quoteBtn.onclick = () => {
          if (!currentViewedPath || !Number.isInteger(selectedStartLine)) return;
          const start = Math.min(selectedStartLine, selectedEndLine || selectedStartLine);
          const end = Math.max(selectedStartLine, selectedEndLine || selectedStartLine);
          onQuoteFileRange?.({ path: currentViewedPath, startLine: start, endLine: end });
        };
      }
      el('file-viewer-body')?.addEventListener('click', e => {
        const lnEl = e.target?.closest?.('.fv-ln');
        const rowEl = lnEl?.closest?.('.fv-line');
        if (!rowEl) return;
        const clickedLine = Number(rowEl.dataset.line);
        if (!Number.isInteger(clickedLine) || clickedLine <= 0) return;
        if (e.shiftKey && Number.isInteger(selectedStartLine) && selectedStartLine > 0) {
          selectedEndLine = clickedLine;
        } else {
          selectedStartLine = clickedLine;
          selectedEndLine = clickedLine;
        }
        syncLineSelectionUi();
      });
      const closeBtn = el('file-viewer-close');
      if (closeBtn) {
        closeBtn.onclick = () => {
          lastViewedFileContent = '';
          currentViewedPath = '';
          selectedStartLine = null;
          selectedEndLine = null;
          syncLineSelectionUi();
          el('file-viewer-box')?.classList.add('hidden');
        };
      }

      document.addEventListener('click', e => {
        const fileBtn = e.target?.closest?.('.md-file-link');
        if (fileBtn) {
          e.preventDefault();
          const href = fileBtn.dataset.fileHref || '';
          const startLine = fileBtn.dataset.fileStartLine ? Number(fileBtn.dataset.fileStartLine) : null;
          const endLine = fileBtn.dataset.fileEndLine ? Number(fileBtn.dataset.fileEndLine) : null;
          if (href) void openMarkdownFilePreview({ href, startLine, endLine });
          return;
        }
        const extBtn = e.target?.closest?.('.md-ext-link');
        if (extBtn) {
          e.preventDefault();
          const href = extBtn.dataset.extHref || '';
          if (href && root.navigator?.clipboard?.writeText) {
            root.navigator.clipboard.writeText(href).then(() => {
              showSaveStatus?.(`已复制链接：${href.slice(0, 48)}`, { duration: 1800 });
            }).catch(() => {});
          }
        }
      });
    }

    wireEvents();

    return {
      renderTreeBreadcrumb,
      resolveMarkdownFileLink,
      openProjectFile,
      openMarkdownFilePreview,
      loadProjectTree,
      getCurrentTreeDir: () => currentTreeDir,
      setCurrentTreeDir: dir => { currentTreeDir = dir || ''; },
      clearFileViewer: () => {
        currentTreeDir = '';
        lastViewedFileContent = '';
        currentViewedPath = '';
        selectedStartLine = null;
        selectedEndLine = null;
        syncLineSelectionUi();
        el('file-viewer-box')?.classList.add('hidden');
      },
    };
  }

  root.createProjectFileBrowser = createProjectFileBrowser;
})(globalThis);
