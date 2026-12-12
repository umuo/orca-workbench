(function initProjectFileBrowser(root) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function createFileSvgIcon(kind) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ico file-row-ico');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const addPath = d => {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    };
    if (kind === 'up') {
      addPath('M6.5 4.5 3 8l3.5 3.5');
      addPath('M3.5 8h7a2.5 2.5 0 0 1 2.5 2.5V12');
    } else if (kind === 'folder') {
      addPath('M2.2 4.5a1.2 1.2 0 0 1 1.2-1.2h3l1.3 1.5h4.9a1.2 1.2 0 0 1 1.2 1.2v5.8a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.5Z');
    } else {
      addPath('M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z');
      addPath('M9 2.5V6h3.5');
    }
    return svg;
  }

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
    let treeReqSeq = 0;
    let fileReqSeq = 0;
    let tabShowSeq = 0;
    let loadedProjectRoot = null;
    let treeLoadedOnce = false;
    let viewerOpen = false;
    let isLoadingFile = false;
    let savedTreeScrollTop = 0;
    let savedViewerScrollTop = 0;

    function getNormalizedProjectRoot() {
      const raw = typeof getProjectRoot === 'function' ? getProjectRoot() : '';
      return String(raw || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    }

    function setViewerNotice(text = '', tone = '') {
      const noticeEl = el('file-viewer-notice');
      if (!noticeEl) return;
      if (!text) {
        noticeEl.textContent = '';
        noticeEl.className = 'file-viewer-notice hidden';
        return;
      }
      noticeEl.textContent = text;
      noticeEl.className = tone ? `file-viewer-notice is-${tone}` : 'file-viewer-notice';
    }

    function syncCopyButtonState() {
      const copyBtn = el('file-viewer-copy');
      if (!copyBtn) return;
      copyBtn.disabled = isLoadingFile || !lastViewedFileContent;
    }

    function syncViewerLayoutClass() {
      const pane = el('ins-files');
      if (pane) pane.classList.toggle('has-viewer', viewerOpen);
    }

    function syncSelectedTreeRow(targetPath = currentViewedPath) {
      const listEl = el('file-tree-list');
      if (!listEl) return;
      for (const row of listEl.querySelectorAll('.file-change-row')) {
        const isMatch = Boolean(targetPath && row.dataset.entryPath === targetPath);
        row.classList.toggle('selected', isMatch);
        if (isMatch) row.setAttribute('aria-current', 'true');
        else row.removeAttribute('aria-current');
      }
    }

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
        if (!isLoadingFile && hasRange && currentViewedPath && lastViewedFileContent && typeof onQuoteFileRange === 'function') {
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
      const rootPath = getNormalizedProjectRoot();
      const rootName = rootPath ? rootPath.split('/').filter(Boolean).pop() : '根目录';
      const rootBtn = document.createElement('button');
      rootBtn.type = 'button';
      rootBtn.className = 'crumb-btn' + (!relDir ? ' is-current' : '');
      rootBtn.textContent = rootName;
      rootBtn.title = rootPath || '项目根目录';
      if (!relDir) rootBtn.setAttribute('aria-current', 'location');
      rootBtn.onclick = () => void loadProjectTree('');
      const nodes = [rootBtn];

      if (relDir) {
        const parts = relDir.split('/').filter(Boolean);
        let acc = '';
        parts.forEach((part, idx) => {
          acc = acc ? `${acc}/${part}` : part;
          const isLast = idx === parts.length - 1;
          const sep = document.createElement('span');
          sep.className = 'sep';
          sep.setAttribute('aria-hidden', 'true');
          sep.textContent = '/';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'crumb-btn' + (isLast ? ' is-current' : '');
          btn.textContent = part;
          btn.title = acc;
          if (isLast) btn.setAttribute('aria-current', 'location');
          const targetDir = acc;
          btn.onclick = () => void loadProjectTree(targetDir);
          nodes.push(sep, btn);
        });
      }
      wrap.replaceChildren(...nodes);
      wrap.title = relDir ? `${rootName}/${relDir}` : (rootPath || rootName);
      wrap.scrollLeft = wrap.scrollWidth;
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
      const rootNorm = getNormalizedProjectRoot();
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

    function closeFileViewer() {
      fileReqSeq += 1;
      viewerOpen = false;
      isLoadingFile = false;
      lastViewedFileContent = '';
      currentViewedPath = '';
      selectedStartLine = null;
      selectedEndLine = null;
      savedViewerScrollTop = 0;
      setViewerNotice('');
      syncCopyButtonState();
      syncLineSelectionUi();
      syncSelectedTreeRow('');
      syncViewerLayoutClass();
      const box = el('file-viewer-box');
      if (box) {
        box.classList.remove('is-loading');
        box.classList.add('hidden');
      }
      const pathEl = el('file-viewer-path');
      if (pathEl) {
        pathEl.textContent = '';
        pathEl.title = '';
      }
      const bodyEl = el('file-viewer-body');
      if (bodyEl) bodyEl.replaceChildren();
    }

    async function openProjectFile(relPath, { startLine = null, endLine = null } = {}) {
      const cleanRel = String(relPath || '').trim();
      if (!cleanRel) return;
      const reqSeq = ++fileReqSeq;
      const reqRoot = getNormalizedProjectRoot();
      viewerOpen = true;
      isLoadingFile = true;
      currentViewedPath = '';
      lastViewedFileContent = '';
      selectedStartLine = null;
      selectedEndLine = null;
      setViewerNotice('');
      syncCopyButtonState();
      syncLineSelectionUi();
      syncSelectedTreeRow(cleanRel);
      const boxEl = el('file-viewer-box');
      if (boxEl && !boxEl.classList.contains('hidden')) {
        boxEl.classList.add('is-loading');
      }
      const loadingPathEl = el('file-viewer-path');
      if (loadingPathEl) {
        loadingPathEl.textContent = cleanRel;
        loadingPathEl.title = cleanRel;
      }

      try {
        const res = await desktop.projectReadFile(cleanRel);
        if (reqSeq !== fileReqSeq || !viewerOpen || reqRoot !== getNormalizedProjectRoot()) {
          return;
        }
        isLoadingFile = false;
        boxEl?.classList.remove('is-loading');
        currentViewedPath = res.path || cleanRel;
        const validStart = Number.isInteger(startLine) && startLine > 0 ? startLine : null;
        const validEnd = Number.isInteger(endLine) && endLine > 0 ? endLine : validStart;
        selectedStartLine = validStart;
        selectedEndLine = validEnd;
        const lineTag = validStart
          ? `#L${validStart}${validEnd && validEnd !== validStart ? `-L${validEnd}` : ''}`
          : '';
        const pathEl = el('file-viewer-path');
        if (pathEl) {
          pathEl.textContent = `${currentViewedPath}${lineTag}`;
          pathEl.title = `${currentViewedPath}${lineTag}`;
        }
        const bodyEl = el('file-viewer-body');
        if (res.binary) {
          lastViewedFileContent = '';
          selectedStartLine = null;
          selectedEndLine = null;
          setViewerNotice(`二进制文件（${res.sizeBytes} 字节），暂不支持文本预览`, 'muted');
          if (bodyEl) {
            bodyEl.textContent = `二进制文件（${res.sizeBytes} 字节），暂不支持文本预览。`;
            bodyEl.scrollTop = 0;
          }
        } else {
          lastViewedFileContent = res.content || '';
          setViewerNotice(res.truncated ? '文件超过 200 KB，已截断显示前 200 KB 内容' : '', res.truncated ? 'warn' : '');
          const displayText = lastViewedFileContent + (res.truncated ? '\n\n…（文件超过 200 KB，已截断显示）' : '');
          if (bodyEl && typeof root.renderHighlightedCodeLinesInto === 'function') {
            const firstHl = root.renderHighlightedCodeLinesInto(bodyEl, displayText, currentViewedPath, {
              startLine: validStart,
              endLine: validEnd,
            });
            el('file-viewer-box')?.classList.remove('hidden');
            syncViewerLayoutClass();
            syncCopyButtonState();
            syncSelectedTreeRow(currentViewedPath);
            syncLineSelectionUi();
            if (firstHl) {
              requestAnimationFrame(() => {
                if (reqSeq !== fileReqSeq || !viewerOpen) return;
                firstHl.scrollIntoView({ block: 'center', behavior: 'auto' });
              });
            } else {
              bodyEl.scrollTop = 0;
            }
            return;
          }
          if (bodyEl) {
            bodyEl.textContent = displayText;
            bodyEl.scrollTop = 0;
          }
        }
        el('file-viewer-box')?.classList.remove('hidden');
        syncViewerLayoutClass();
        syncCopyButtonState();
        syncSelectedTreeRow(currentViewedPath);
        syncLineSelectionUi();
      } catch (err) {
        if (reqSeq !== fileReqSeq || !viewerOpen || reqRoot !== getNormalizedProjectRoot()) {
          return;
        }
        isLoadingFile = false;
        boxEl?.classList.remove('is-loading');
        const msg = String(err?.message || '未知错误');
        if (msg.includes('NOT_A_FILE')) {
          closeFileViewer();
          await loadProjectTree(cleanRel.replace(/\/+$/, ''));
          return;
        }
        currentViewedPath = '';
        lastViewedFileContent = '';
        selectedStartLine = null;
        selectedEndLine = null;
        const pathEl = el('file-viewer-path');
        if (pathEl) {
          pathEl.textContent = cleanRel;
          pathEl.title = cleanRel;
        }
        setViewerNotice('读取文件失败', 'error');
        const bodyEl = el('file-viewer-body');
        if (bodyEl) {
          bodyEl.textContent = `读取失败：${msg}`;
          bodyEl.scrollTop = 0;
        }
        el('file-viewer-box')?.classList.remove('hidden');
        syncViewerLayoutClass();
        syncCopyButtonState();
        syncSelectedTreeRow('');
        syncLineSelectionUi();
      }
    }

    async function openMarkdownFilePreview({ href, startLine = null, endLine = null }) {
      const target = resolveMarkdownFileLink(href, startLine, endLine);
      showInspector(true);
      switchInspectorTab('files');
      const cleanRel = String(target.relPath || '').replace(/\/+$/, '');
      if (target.isDirHint || !cleanRel) {
        closeFileViewer();
        await loadProjectTree(cleanRel);
        return;
      }
      const slashIdx = cleanRel.lastIndexOf('/');
      const parentDir = slashIdx > 0 && !cleanRel.startsWith('/') ? cleanRel.slice(0, slashIdx) : '';
      if (parentDir !== currentTreeDir || !treeLoadedOnce) {
        void loadProjectTree(parentDir);
      }
      await openProjectFile(cleanRel, { startLine: target.startLine, endLine: target.endLine });
    }

    async function loadProjectTree(relDir = '') {
      const cleanDir = String(relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const reqSeq = ++treeReqSeq;
      const reqRoot = getNormalizedProjectRoot();
      currentTreeDir = cleanDir;
      renderTreeBreadcrumb(cleanDir);
      const listEl = el('file-tree-list');
      if (!listEl) return;
      try {
        const data = await desktop.projectTree(cleanDir);
        if (reqSeq !== treeReqSeq || reqRoot !== getNormalizedProjectRoot()) {
          return;
        }
        const items = [];
        if (cleanDir) {
          const parentDir = cleanDir.split('/').slice(0, -1).join('/');
          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'file-change-row is-up';
          upBtn.setAttribute('role', 'listitem');
          upBtn.title = parentDir ? `返回 ${parentDir}` : '返回项目根目录';
          const icon = document.createElement('span');
          icon.className = 'file-kind-icon';
          icon.append(createFileSvgIcon('up'));
          const name = document.createElement('span');
          name.className = 'file-name';
          name.textContent = '..（返回上级）';
          upBtn.append(icon, name);
          upBtn.onclick = () => void loadProjectTree(parentDir);
          items.push(upBtn);
        }
        for (const entry of data.entries || []) {
          const isDir = entry.kind === 'dir';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `file-change-row ${isDir ? 'is-dir' : 'is-file'}`;
          btn.setAttribute('role', 'listitem');
          btn.dataset.entryPath = entry.path || '';
          btn.dataset.entryKind = isDir ? 'dir' : 'file';
          btn.title = entry.path || entry.name || '';
          if (!isDir && currentViewedPath && entry.path === currentViewedPath) {
            btn.classList.add('selected');
            btn.setAttribute('aria-current', 'true');
          }
          const icon = document.createElement('span');
          icon.className = 'file-kind-icon';
          icon.append(createFileSvgIcon(isDir ? 'folder' : 'file'));
          const name = document.createElement('span');
          name.className = 'file-name';
          name.textContent = isDir ? `${entry.name}/` : entry.name;
          btn.append(icon, name);
          btn.onclick = () => {
            if (isDir) void loadProjectTree(entry.path);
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
        loadedProjectRoot = reqRoot;
        treeLoadedOnce = true;
        listEl.scrollTop = 0;
        savedTreeScrollTop = 0;
      } catch {
        if (reqSeq !== treeReqSeq || reqRoot !== getNormalizedProjectRoot()) {
          return;
        }
        const errEl = document.createElement('div');
        errEl.className = 'diff-empty';
        errEl.textContent = '读取工作空间目录失败';
        listEl.replaceChildren(errEl);
      }
    }

    function onTabHidden() {
      tabShowSeq += 1;
      const listEl = el('file-tree-list');
      const bodyEl = el('file-viewer-body');
      if (listEl) savedTreeScrollTop = listEl.scrollTop;
      if (bodyEl) savedViewerScrollTop = bodyEl.scrollTop;
    }

    async function onTabShown() {
      const curRoot = getNormalizedProjectRoot();
      if (loadedProjectRoot !== null && loadedProjectRoot !== curRoot) {
        clearFileViewer();
        await loadProjectTree('');
        return;
      }
      if (!treeLoadedOnce) {
        await loadProjectTree(currentTreeDir);
        return;
      }
      renderTreeBreadcrumb(currentTreeDir);
      syncSelectedTreeRow(currentViewedPath);
      syncLineSelectionUi();
      const targetTreeTop = savedTreeScrollTop;
      const targetViewerTop = savedViewerScrollTop;
      const snapTabShowSeq = ++tabShowSeq;
      const snapTreeSeq = treeReqSeq;
      const snapFileSeq = fileReqSeq;
      const snapRoot = curRoot;
      requestAnimationFrame(() => {
        if (snapTabShowSeq !== tabShowSeq || snapRoot !== getNormalizedProjectRoot()) return;
        const listEl = el('file-tree-list');
        const bodyEl = el('file-viewer-body');
        if (listEl && snapTreeSeq === treeReqSeq && targetTreeTop > 0) {
          listEl.scrollTop = targetTreeTop;
        }
        if (bodyEl && snapFileSeq === fileReqSeq && viewerOpen && !isLoadingFile && targetViewerTop > 0) {
          bodyEl.scrollTop = targetViewerTop;
        }
      });
    }

    function clearFileViewer() {
      treeReqSeq += 1;
      fileReqSeq += 1;
      tabShowSeq += 1;
      currentTreeDir = '';
      loadedProjectRoot = null;
      treeLoadedOnce = false;
      viewerOpen = false;
      isLoadingFile = false;
      savedTreeScrollTop = 0;
      savedViewerScrollTop = 0;
      lastViewedFileContent = '';
      currentViewedPath = '';
      selectedStartLine = null;
      selectedEndLine = null;
      setViewerNotice('');
      syncCopyButtonState();
      syncLineSelectionUi();
      syncSelectedTreeRow('');
      syncViewerLayoutClass();
      const box = el('file-viewer-box');
      if (box) {
        box.classList.remove('is-loading');
        box.classList.add('hidden');
      }
      const pathEl = el('file-viewer-path');
      if (pathEl) {
        pathEl.textContent = '';
        pathEl.title = '';
      }
      const bodyEl = el('file-viewer-body');
      if (bodyEl) bodyEl.replaceChildren();
      const crumbEl = el('file-tree-breadcrumb');
      if (crumbEl) crumbEl.replaceChildren();
      const listEl = el('file-tree-list');
      if (listEl) {
        const placeholder = document.createElement('div');
        placeholder.className = 'diff-empty';
        placeholder.textContent = '加载目录中…';
        listEl.replaceChildren(placeholder);
        listEl.scrollTop = 0;
      }
    }

    function wireEvents() {
      const refreshBtn = el('refresh-tree');
      if (refreshBtn) refreshBtn.onclick = () => void loadProjectTree(currentTreeDir);
      const copyBtn = el('file-viewer-copy');
      if (copyBtn) {
        copyBtn.onclick = () => {
          if (isLoadingFile || !lastViewedFileContent) return;
          const labelTarget = copyBtn.querySelector('.btn-label') || copyBtn;
          copyToClipboard(lastViewedFileContent, labelTarget);
        };
      }
      const quoteBtn = el('file-viewer-quote-btn');
      if (quoteBtn) {
        quoteBtn.onclick = () => {
          if (isLoadingFile || !currentViewedPath || !lastViewedFileContent || !Number.isInteger(selectedStartLine)) return;
          const start = Math.min(selectedStartLine, selectedEndLine || selectedStartLine);
          const end = Math.max(selectedStartLine, selectedEndLine || selectedStartLine);
          onQuoteFileRange?.({ path: currentViewedPath, startLine: start, endLine: end });
        };
      }
      el('file-viewer-body')?.addEventListener('click', e => {
        if (isLoadingFile || !currentViewedPath || !lastViewedFileContent) return;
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
        closeBtn.onclick = () => closeFileViewer();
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
      onTabShown,
      onTabHidden,
      closeFileViewer,
      getCurrentTreeDir: () => currentTreeDir,
      setCurrentTreeDir: dir => { currentTreeDir = dir || ''; },
      clearFileViewer,
    };
  }

  root.createProjectFileBrowser = createProjectFileBrowser;
})(globalThis);
