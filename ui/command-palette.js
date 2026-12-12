(function initCommandPalette(root) {
  'use strict';

  function createSvgIcon(pathDefs) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of pathDefs) {
      const node = document.createElementNS('http://www.w3.org/2000/svg', def.tag || 'path');
      for (const [k, v] of Object.entries(def)) {
        if (k === 'tag') continue;
        node.setAttribute(k, String(v));
      }
      svg.append(node);
    }
    return svg;
  }

  const KIND_META = {
    command: { label: '命令', group: 'commands', section: '快捷命令' },
    project: { label: '工作区', group: 'projects', section: '工作区' },
    approval: { label: '待审批', group: 'tasks', section: '待处理' },
    delivery: { label: '待验收', group: 'tasks', section: '待处理' },
    conversation: { label: '会话', group: 'messages', section: '对话与消息' },
    message: { label: '消息', group: 'messages', section: '对话与消息' },
    task: { label: '子任务', group: 'tasks', section: '任务与产物' },
    artifact: { label: '产物', group: 'tasks', section: '任务与产物' },
    file: { label: '文件', group: 'files', section: '项目文件' },
  };

  function iconForKind(kind) {
    if (kind === 'command') {
      return createSvgIcon([{ d: 'M9.2 1.8 4 8.8h3.7L6.8 14.2 12 7.2H8.3l.9-5.4Z' }]);
    }
    if (kind === 'project') {
      return createSvgIcon([{ d: 'M2 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.5 1.6h4.8A1.5 1.5 0 0 1 14 6.6v4.9A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z' }]);
    }
    if (kind === 'file') {
      return createSvgIcon([
        { d: 'M4 2.2h5.2l2.8 2.8v8.8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z' },
        { d: 'M9 2.2V5h2.8' },
      ]);
    }
    if (kind === 'approval' || kind === 'delivery') {
      return createSvgIcon([{ tag: 'circle', cx: 8, cy: 8, r: 5.5 }, { d: 'M8 5v3.5M8 10.8v.2' }]);
    }
    if (kind === 'task') {
      return createSvgIcon([
        { tag: 'rect', x: 2.5, y: 2.5, width: 11, height: 11, rx: 2 },
        { d: 'm5.4 8.1 1.7 1.7 3.5-3.6' },
      ]);
    }
    if (kind === 'artifact') {
      return createSvgIcon([
        { tag: 'rect', x: 2.5, y: 2.5, width: 11, height: 11, rx: 2 },
        { d: 'M5.2 6h5.6M5.2 9.5h3.8' },
      ]);
    }
    if (kind === 'message') {
      return createSvgIcon([
        { d: 'M2.5 4.2a1.8 1.8 0 0 1 1.8-1.7h7.4a1.8 1.8 0 0 1 1.8 1.7v5.2a1.8 1.8 0 0 1-1.8 1.7H7l-3 2.3v-2.3h-.2a1.8 1.8 0 0 1-1.3-1.7Z' },
        { d: 'M5.2 5.8h5.6M5.2 8.2h3.6' },
      ]);
    }
    return createSvgIcon([{ d: 'M2.5 4.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7l-3 2.4V11.5a2 2 0 0 1-1.5-1.9z' }]);
  }

  function normalizeProjectPath(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    return str.replace(/\/+$/, '') || '/';
  }

  function baseNameOf(raw) {
    const clean = normalizeProjectPath(raw);
    if (!clean || clean === '/') return clean;
    const parts = clean.split('/').filter(Boolean);
    return parts[parts.length - 1] || clean;
  }

  function getItemKey(item) {
    if (!item) return '';
    const rawId = item.id || item.filePath || item.projectRoot || item.conversationId || item.title || '';
    return `${item.kind || 'item'}:${rawId}`;
  }

  function appendHighlightedText(targetEl, text, tokens) {
    const str = String(text ?? '');
    if (!tokens.length || !str) {
      targetEl.textContent = str;
      return;
    }
    const lower = str.toLowerCase();
    const sorted = [...tokens].filter(Boolean).sort((a, b) => b.length - a.length);
    const matches = [];
    let pos = 0;
    while (pos < str.length) {
      let bestIdx = -1;
      let bestLen = 0;
      for (const tok of sorted) {
        const idx = lower.indexOf(tok.toLowerCase(), pos);
        if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
          bestIdx = idx;
          bestLen = tok.length;
        }
      }
      if (bestIdx < 0 || bestLen <= 0) break;
      matches.push([bestIdx, bestIdx + bestLen]);
      pos = bestIdx + bestLen;
    }
    if (!matches.length) {
      targetEl.textContent = str;
      return;
    }
    let cursor = 0;
    for (const [start, end] of matches) {
      if (start > cursor) {
        targetEl.append(document.createTextNode(str.slice(cursor, start)));
      }
      const mark = document.createElement('mark');
      mark.className = 'cmd-mark';
      mark.textContent = str.slice(start, end);
      targetEl.append(mark);
      cursor = end;
    }
    if (cursor < str.length) {
      targetEl.append(document.createTextNode(str.slice(cursor)));
    }
  }

  function isElementVisible(node) {
    if (!(node instanceof HTMLElement)) return false;
    if (node.hidden || node.classList.contains('hidden')) return false;
    if (node.closest('.hidden, [hidden]')) return false;
    const style = root.getComputedStyle?.(node);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    return true;
  }

  function createCommandPalette({
    el,
    desktop,
    getCommands,
    getRecentProjects,
    getProjectRoot,
    onExecuteAction,
  }) {
    let isOpen = false;
    let isComposing = false;
    let activeCategory = 'all';
    let currentQuery = '';
    let selectedIndex = 0;
    let selectedKey = '';
    let renderedItems = [];
    let renderedSeq = 0;
    let renderedProjectRoot = '';
    let searchSeq = 0;
    let debounceTimer = null;
    let pendingAsyncKick = null;
    let focusTimer = null;
    let previousFocusEl = null;
    let previousSelection = null;
    let lastKnownProjectRoot = '';
    let lastPointerX = null;
    let lastPointerY = null;

    let localItemsState = [];
    let dbState = { status: 'idle', items: [], error: '' };
    let filesState = { status: 'idle', items: [], error: '' };

    const dbCache = new Map();
    const fileCache = new Map();

    function currentProjectRoot() {
      return normalizeProjectPath(typeof getProjectRoot === 'function' ? getProjectRoot() : '');
    }

    function clearCachesIfProjectChanged(activeRoot) {
      if (activeRoot !== lastKnownProjectRoot) {
        lastKnownProjectRoot = activeRoot;
        dbCache.clear();
        fileCache.clear();
      }
    }

    function hasOtherVisibleModal() {
      const backdrop = el('cmd-palette-backdrop');
      const modals = document.querySelectorAll('[aria-modal="true"]');
      for (const modal of modals) {
        if (backdrop && (modal === backdrop || backdrop.contains(modal))) continue;
        if (isElementVisible(modal)) return true;
      }
      return false;
    }

    function needsDbSearch(category) {
      return category === 'all' || category === 'messages' || category === 'tasks';
    }

    function needsFileSearch(category, cleanQuery, normRoot) {
      if (!normRoot) return false;
      if (category === 'files') return true;
      return category === 'all' && cleanQuery.length > 0;
    }

    function buildCommandItems(queryText, activeRoot) {
      const baseCommands = (typeof getCommands === 'function' ? getCommands() : [])
        .map(cmd => ({
          kind: 'command',
          id: cmd.id,
          title: cmd.title,
          snippet: cmd.subtitle || '',
          shortcut: cmd.shortcut || '',
          keywords: cmd.keywords || '',
          run: cmd.run,
        }));

      const projItems = (typeof getRecentProjects === 'function' ? getRecentProjects() : [])
        .map(p => {
          const dir = String(p || '');
          const normDir = normalizeProjectPath(dir);
          const name = baseNameOf(dir) || dir;
          const isCurrent = Boolean(activeRoot && normDir && normDir === activeRoot);
          return {
            kind: 'project',
            id: `proj:${normDir || dir}`,
            title: `切换项目 · ${name}`,
            snippet: dir,
            isPathSnippet: true,
            contextLabel: isCurrent ? '当前项目' : '',
            keywords: `${name} ${dir} project switch gongzuoqu xiangmu`,
            projectRoot: dir,
          };
        });

      const localPool = [...baseCommands, ...projItems];
      const q = String(queryText || '').trim();
      if (!q) return localPool;

      if (typeof root.Fuse === 'function') {
        const fuse = new root.Fuse(localPool, {
          keys: [
            { name: 'title', weight: 0.55 },
            { name: 'keywords', weight: 0.3 },
            { name: 'snippet', weight: 0.15 },
          ],
          threshold: 0.42,
          ignoreLocation: true,
        });
        return fuse.search(q).map(r => r.item);
      }

      const lower = q.toLowerCase();
      return localPool.filter(item =>
        `${item.title} ${item.keywords} ${item.snippet}`.toLowerCase().includes(lower),
      );
    }

    function normalizeDbItems(rawList, activeRoot) {
      const activeNorm = normalizeProjectPath(activeRoot);
      return (Array.isArray(rawList) ? rawList : []).map(item => {
        const itemRoot = normalizeProjectPath(item?.projectRoot || '');
        const sameProject = Boolean(activeNorm && itemRoot && itemRoot === activeNorm);
        const contextLabel = itemRoot ? (sameProject ? '当前项目' : baseNameOf(itemRoot)) : '';
        const isPathSnippet = item?.kind === 'conversation' && Boolean(item?.projectRoot) && item?.snippet === item?.projectRoot;
        return {
          ...item,
          contextLabel: item?.contextLabel || contextLabel,
          isPathSnippet,
        };
      });
    }

    function normalizeFileResults(rawResult, expectedRoot) {
      const expectedNorm = normalizeProjectPath(expectedRoot);
      if (rawResult && !Array.isArray(rawResult) && typeof rawResult === 'object') {
        if (rawResult.rootPath && expectedNorm) {
          const respNorm = normalizeProjectPath(rawResult.rootPath);
          if (respNorm && respNorm !== expectedNorm) return null;
        }
      }
      const list = Array.isArray(rawResult)
        ? rawResult
        : (Array.isArray(rawResult?.files) ? rawResult.files : []);
      const projLabel = baseNameOf(expectedNorm);
      return list
        .slice(0, 16)
        .map(f => {
          const relPath = typeof f === 'string' ? f : (f?.path || '');
          const base = relPath.split('/').pop() || relPath;
          return {
            kind: 'file',
            id: `file:${relPath}`,
            filePath: relPath,
            projectRoot: expectedNorm,
            title: base,
            snippet: relPath,
            isPathSnippet: true,
            contextLabel: projLabel || '',
          };
        })
        .filter(f => f.filePath);
    }

    function filterByCategory(items, category = activeCategory) {
      if (category === 'all') return items;
      return items.filter(item => (KIND_META[item.kind]?.group || 'commands') === category);
    }

    const SECTION_ORDER = ['快捷命令', '待处理', '对话与消息', '任务与产物', '项目文件', '工作区'];

    function getAllMergedItems() {
      const merged = [
        ...localItemsState,
        ...dbState.items,
        ...filesState.items,
      ];
      if (activeCategory === 'all') {
        const buckets = new Map();
        for (const item of merged) {
          const sec = KIND_META[item.kind]?.section || '其他';
          if (!buckets.has(sec)) buckets.set(sec, []);
          buckets.get(sec).push({ ...item, _seq: searchSeq, _projectRoot: renderedProjectRoot });
        }
        const ordered = [];
        for (const sec of SECTION_ORDER) {
          const list = buckets.get(sec);
          if (list) {
            ordered.push(...list);
            buckets.delete(sec);
          }
        }
        for (const list of buckets.values()) {
          ordered.push(...list);
        }
        return ordered;
      }
      return merged.map(item => ({ ...item, _seq: searchSeq, _projectRoot: renderedProjectRoot }));
    }

    function syncScopeAndClearUI(activeRoot) {
      const clearBtn = el('cmd-palette-clear');
      if (clearBtn) {
        clearBtn.classList.toggle('hidden', !currentQuery.length);
      }
      const scopeEl = el('cmd-palette-scope');
      if (scopeEl) {
        if (activeRoot) {
          scopeEl.textContent = `项目：${baseNameOf(activeRoot)}`;
          scopeEl.title = `当前搜索项目范围：${activeRoot}`;
        } else {
          scopeEl.textContent = '范围：全局';
          scopeEl.title = '当前未绑定项目，仅搜索全局命令与历史记录';
        }
      }
    }

    function renderStatusBar() {
      const statusEl = el('cmd-palette-status');
      const textEl = el('cmd-palette-status-text');
      const retryBtn = el('cmd-palette-retry');
      if (!statusEl || !textEl || !retryBtn) return;

      const dbLoading = dbState.status === 'loading';
      const filesLoading = filesState.status === 'loading';
      const dbErr = dbState.status === 'error';
      const filesErr = filesState.status === 'error';

      const loadingParts = [];
      if (dbLoading) loadingParts.push('历史记录');
      if (filesLoading) loadingParts.push('项目文件');

      const errorParts = [];
      if (dbErr) errorParts.push('历史记录');
      if (filesErr) errorParts.push('项目文件');

      if (errorParts.length) {
        const hasOtherResults = renderedItems.length > 0;
        const mismatchOnly = filesErr && !dbErr && filesState.error === 'PROJECT_ROOT_MISMATCH';
        textEl.textContent = mismatchOnly
          ? (hasOtherResults
              ? '项目文件范围不匹配，已忽略过期结果（点击重试刷新）'
              : '项目文件范围不匹配，请点击重试刷新')
          : hasOtherResults
            ? `${errorParts.join('、')}搜索失败，已显示其余结果${loadingParts.length ? `（仍在加载${loadingParts.join('、')}…）` : ''}`
            : `${errorParts.join('、')}搜索失败，请重试`;
        statusEl.classList.remove('hidden');
        statusEl.classList.add('is-error');
        retryBtn.classList.remove('hidden');
        return;
      }

      if (loadingParts.length) {
        textEl.textContent = `正在搜索${loadingParts.join('与')}…`;
        statusEl.classList.remove('hidden');
        statusEl.classList.remove('is-error');
        retryBtn.classList.add('hidden');
        return;
      }

      statusEl.classList.add('hidden');
      statusEl.classList.remove('is-error');
      retryBtn.classList.add('hidden');
      textEl.textContent = '';
    }

    function syncSelectionHighlight({ scrollIntoView = false } = {}) {
      const listEl = el('cmd-palette-list');
      const inputEl = el('cmd-palette-input');
      if (!listEl) return;
      const children = [...listEl.querySelectorAll('.cmd-palette-item')];
      let activeOptionId = '';
      children.forEach((node, idx) => {
        const active = idx === selectedIndex;
        node.classList.toggle('is-selected', active);
        node.setAttribute('aria-selected', active ? 'true' : 'false');
        if (active) {
          activeOptionId = node.id || '';
          if (scrollIntoView) {
            node.scrollIntoView({ block: 'nearest' });
          }
        }
      });
      if (inputEl) {
        if (activeOptionId && isOpen) {
          inputEl.setAttribute('aria-activedescendant', activeOptionId);
        } else {
          inputEl.removeAttribute('aria-activedescendant');
        }
      }
    }

    function renderCurrentResults({ preserveSelection = false, preserveScroll = false } = {}) {
      const listEl = el('cmd-palette-list');
      if (!listEl) return;

      const prevScrollTop = preserveScroll ? listEl.scrollTop : 0;
      const allItems = getAllMergedItems();
      const filtered = filterByCategory(allItems, activeCategory);
      renderedItems = filtered;
      renderedSeq = searchSeq;

      if (!filtered.length) {
        selectedIndex = 0;
        selectedKey = '';
      } else if (preserveSelection && selectedKey) {
        const foundIdx = filtered.findIndex(item => getItemKey(item) === selectedKey);
        selectedIndex = foundIdx >= 0 ? foundIdx : 0;
        selectedKey = getItemKey(filtered[selectedIndex]);
      } else {
        selectedIndex = 0;
        selectedKey = getItemKey(filtered[0]);
      }

      renderStatusBar();

      if (!filtered.length) {
        const empty = document.createElement('div');
        empty.className = 'cmd-palette-empty';
        const cleanQuery = currentQuery.trim();
        const stillLoading = dbState.status === 'loading' || filesState.status === 'loading';
        const hasError = dbState.status === 'error' || filesState.status === 'error';
        const otherCount = activeCategory !== 'all' ? allItems.length : 0;

        const msg = document.createElement('span');
        if (stillLoading) {
          empty.classList.add('is-loading');
          msg.textContent = cleanQuery
            ? `正在搜索与「${cleanQuery}」匹配的内容…`
            : '正在加载结果…';
        } else if (hasError) {
          empty.classList.add('is-error');
          msg.textContent = '搜索失败，请点击上方「重试」或调整关键词';
        } else if (activeCategory === 'files' && !currentProjectRoot()) {
          msg.textContent = '当前未选择工作区项目，无法搜索项目文件';
        } else if (otherCount > 0) {
          msg.textContent = `当前分类暂无匹配（其他分类共有 ${otherCount} 条结果）`;
        } else if (cleanQuery) {
          msg.textContent = `没有找到与「${cleanQuery}」匹配的命令或历史内容`;
        } else {
          msg.textContent = '暂无可用项目或快捷命令';
        }
        empty.append(msg);

        if (!stillLoading && otherCount > 0) {
          const switchAllBtn = document.createElement('button');
          switchAllBtn.type = 'button';
          switchAllBtn.className = 'cmd-empty-action';
          switchAllBtn.textContent = '查看全部分类';
          switchAllBtn.onclick = () => {
            setCategory('all', { focusInput: true });
          };
          empty.append(switchAllBtn);
        } else if (!stillLoading && cleanQuery && !hasError) {
          const clearActionBtn = document.createElement('button');
          clearActionBtn.type = 'button';
          clearActionBtn.className = 'cmd-empty-action';
          clearActionBtn.textContent = '清空搜索';
          clearActionBtn.onclick = () => {
            const inputEl = el('cmd-palette-input');
            if (inputEl) {
              inputEl.value = '';
              inputEl.focus();
            }
            startSearch('', { debounceMs: 0 });
          };
          empty.append(clearActionBtn);
        }

        listEl.replaceChildren(empty);
        syncSelectionHighlight({ scrollIntoView: false });
        return;
      }

      const tokens = currentQuery
        .trim()
        .split(/\s+/)
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 6);

      const frag = document.createDocumentFragment();
      const showSections = activeCategory === 'all';
      const sectionTotals = new Map();
      if (showSections) {
        for (const item of filtered) {
          const sec = KIND_META[item.kind]?.section || '其他';
          sectionTotals.set(sec, (sectionTotals.get(sec) || 0) + 1);
        }
      }
      let lastSection = '';
      const capturedSeq = searchSeq;
      const capturedRoot = renderedProjectRoot;

      filtered.forEach((item, idx) => {
        if (showSections) {
          const sec = KIND_META[item.kind]?.section || '其他';
          if (sec !== lastSection) {
            lastSection = sec;
            const heading = document.createElement('div');
            heading.className = 'cmd-group-label';
            heading.setAttribute('role', 'presentation');
            const nameSpan = document.createElement('span');
            nameSpan.textContent = sec;
            const countSpan = document.createElement('span');
            countSpan.textContent = String(sectionTotals.get(sec) || 0);
            heading.append(nameSpan, countSpan);
            frag.append(heading);
          }
        }

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = `cmd-palette-opt-${idx}`;
        btn.className = 'cmd-palette-item' + (idx === selectedIndex ? ' is-selected' : '');
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', idx === selectedIndex ? 'true' : 'false');
        btn.dataset.index = String(idx);
        btn.dataset.key = getItemKey(item);
        btn.dataset.seq = String(capturedSeq);
        btn.dataset.root = capturedRoot;
        const fullTitleTip = [item.title, item.snippet, item.projectRoot].filter(Boolean).join('\n');
        if (fullTitleTip) btn.title = fullTitleTip;

        const icoWrap = document.createElement('span');
        icoWrap.className = `cmd-item-ico kind-${item.kind}`;
        icoWrap.append(iconForKind(item.kind));

        const body = document.createElement('span');
        body.className = 'cmd-item-body';
        const titleRow = document.createElement('span');
        titleRow.className = 'cmd-item-title-row';

        const titleEl = document.createElement('span');
        titleEl.className = 'cmd-item-title';
        titleEl.title = String(item.title || '');
        appendHighlightedText(titleEl, item.title || '', tokens);

        const metaWrap = document.createElement('span');
        metaWrap.className = 'cmd-item-meta';
        if (item.contextLabel) {
          const ctxEl = document.createElement('span');
          ctxEl.className = 'cmd-item-context';
          ctxEl.textContent = item.contextLabel;
          ctxEl.title = String(item.projectRoot || item.contextLabel);
          metaWrap.append(ctxEl);
        }

        const badge = document.createElement('span');
        badge.className = `cmd-item-badge kind-${item.kind}`;
        badge.textContent = KIND_META[item.kind]?.label || item.kind;
        metaWrap.append(badge);

        titleRow.append(titleEl, metaWrap);
        body.append(titleRow);

        if (item.snippet) {
          const snip = document.createElement('span');
          snip.className = 'cmd-item-snippet' + (item.isPathSnippet ? ' is-path' : '');
          snip.title = String(item.snippet);
          appendHighlightedText(snip, item.snippet, tokens);
          body.append(snip);
        }

        btn.append(icoWrap, body);
        if (item.shortcut) {
          const kbd = document.createElement('kbd');
          kbd.className = 'cmd-item-kbd';
          kbd.textContent = item.shortcut;
          btn.append(kbd);
        }

        btn.onpointermove = e => {
          if (e.pointerType && e.pointerType !== 'mouse') return;
          if (
            lastPointerX !== null
            && lastPointerY !== null
            && Math.abs(e.clientX - lastPointerX) <= 1
            && Math.abs(e.clientY - lastPointerY) <= 1
          ) return;
          lastPointerX = e.clientX;
          lastPointerY = e.clientY;
          if (selectedIndex === idx) return;
          selectedIndex = idx;
          selectedKey = getItemKey(item);
          syncSelectionHighlight({ scrollIntoView: false });
        };
        btn.onclick = () => void runSelectedItem(idx, capturedSeq, capturedRoot);
        frag.append(btn);
      });

      listEl.replaceChildren(frag);
      if (preserveScroll) {
        listEl.scrollTop = prevScrollTop;
      }
      syncSelectionHighlight({ scrollIntoView: false });
    }

    async function fetchDbSource(seq, cleanQuery, snapshotRoot) {
      if (typeof desktop?.searchWorkspace !== 'function') {
        if (seq !== searchSeq || !isOpen) return;
        dbState = { status: 'ready', items: [], error: '' };
        renderCurrentResults({ preserveSelection: true, preserveScroll: true });
        return;
      }
      try {
        const raw = await desktop.searchWorkspace({
          query: cleanQuery,
          projectRoot: snapshotRoot || null,
          limit: 30,
        });
        if (seq !== searchSeq || !isOpen) return;
        if (currentProjectRoot() !== snapshotRoot) {
          startSearch(currentQuery, { debounceMs: 0, forceRefresh: true });
          return;
        }
        const normalized = normalizeDbItems(raw, snapshotRoot);
        const cacheKey = `${snapshotRoot}\0${cleanQuery}`;
        dbCache.set(cacheKey, normalized);
        dbState = { status: 'ready', items: normalized, error: '' };
        renderCurrentResults({ preserveSelection: true, preserveScroll: true });
      } catch (err) {
        if (seq !== searchSeq || !isOpen) return;
        if (currentProjectRoot() !== snapshotRoot) {
          startSearch(currentQuery, { debounceMs: 0, forceRefresh: true });
          return;
        }
        dbState = { status: 'error', items: [], error: String(err?.message || 'SEARCH_FAILED') };
        renderCurrentResults({ preserveSelection: true, preserveScroll: true });
      }
    }

    async function fetchFilesSource(seq, cleanQuery, snapshotRoot) {
      if (!snapshotRoot || typeof desktop?.searchProjectFiles !== 'function') {
        if (seq !== searchSeq || !isOpen) return;
        filesState = { status: 'ready', items: [], error: '' };
        renderCurrentResults({ preserveSelection: true, preserveScroll: true });
        return;
      }
      try {
        const raw = await desktop.searchProjectFiles(cleanQuery);
        if (seq !== searchSeq || !isOpen) return;
        if (currentProjectRoot() !== snapshotRoot) {
          startSearch(currentQuery, { debounceMs: 0, forceRefresh: true });
          return;
        }
        const normalized = normalizeFileResults(raw, snapshotRoot);
        if (normalized === null) {
          filesState = { status: 'error', items: [], error: 'PROJECT_ROOT_MISMATCH' };
          renderCurrentResults({ preserveSelection: true, preserveScroll: true });
          return;
        }
        const cacheKey = `${snapshotRoot}\0${cleanQuery}`;
        fileCache.set(cacheKey, normalized);
        filesState = { status: 'ready', items: normalized, error: '' };
        renderCurrentResults({ preserveSelection: true, preserveScroll: true });
      } catch (err) {
        if (seq !== searchSeq || !isOpen) return;
        if (currentProjectRoot() !== snapshotRoot) {
          startSearch(currentQuery, { debounceMs: 0, forceRefresh: true });
          return;
        }
        filesState = { status: 'error', items: [], error: String(err?.message || 'FILE_SEARCH_FAILED') };
        renderCurrentResults({ preserveSelection: true, preserveScroll: true });
      }
    }

    function flushPendingAsync() {
      if (!pendingAsyncKick) return;
      clearTimeout(debounceTimer);
      debounceTimer = null;
      const fn = pendingAsyncKick;
      pendingAsyncKick = null;
      fn();
    }

    function startSearch(rawQuery, { debounceMs = 130, forceRefresh = false } = {}) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
      pendingAsyncKick = null;

      const seq = ++searchSeq;
      currentQuery = String(rawQuery ?? '');
      const cleanQuery = currentQuery.trim();
      const snapshotRoot = currentProjectRoot();
      renderedProjectRoot = snapshotRoot;
      clearCachesIfProjectChanged(snapshotRoot);
      syncScopeAndClearUI(snapshotRoot);

      localItemsState = buildCommandItems(currentQuery, snapshotRoot);

      const cacheKey = `${snapshotRoot}\0${cleanQuery}`;
      const wantDb = needsDbSearch(activeCategory);
      const wantFiles = needsFileSearch(activeCategory, cleanQuery, snapshotRoot);

      let fetchDbNow = false;
      if (!wantDb) {
        dbState = { status: 'idle', items: [], error: '' };
      } else if (!forceRefresh && dbCache.has(cacheKey)) {
        dbState = { status: 'ready', items: dbCache.get(cacheKey), error: '' };
      } else {
        dbState = { status: 'loading', items: [], error: '' };
        fetchDbNow = true;
      }

      let fetchFilesNow = false;
      if (!wantFiles) {
        filesState = { status: 'idle', items: [], error: '' };
      } else if (!forceRefresh && fileCache.has(cacheKey)) {
        filesState = { status: 'ready', items: fileCache.get(cacheKey), error: '' };
      } else {
        filesState = { status: 'loading', items: [], error: '' };
        fetchFilesNow = true;
      }

      // Immediately clear stale results and show local Fuse / cached matches.
      selectedIndex = 0;
      selectedKey = '';
      renderCurrentResults({ preserveSelection: false, preserveScroll: false });

      if (!fetchDbNow && !fetchFilesNow) return;

      const kick = () => {
        if (seq !== searchSeq || !isOpen) return;
        if (fetchDbNow) void fetchDbSource(seq, cleanQuery, snapshotRoot);
        if (fetchFilesNow) void fetchFilesSource(seq, cleanQuery, snapshotRoot);
      };

      if (debounceMs <= 0) {
        kick();
      } else {
        pendingAsyncKick = kick;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          pendingAsyncKick = null;
          kick();
        }, debounceMs);
      }
    }

    function retryFailedSources() {
      if (!isOpen) return;
      const liveRoot = currentProjectRoot();
      if (liveRoot !== renderedProjectRoot) {
        startSearch(currentQuery, { debounceMs: 0, forceRefresh: true });
        return;
      }
      const seq = searchSeq;
      const cleanQuery = currentQuery.trim();
      const snapshotRoot = liveRoot;
      const retryDb = dbState.status === 'error';
      const retryFiles = filesState.status === 'error';
      if (!retryDb && !retryFiles) {
        startSearch(currentQuery, { debounceMs: 0, forceRefresh: true });
        return;
      }
      if (retryDb) dbState = { status: 'loading', items: [], error: '' };
      if (retryFiles) filesState = { status: 'loading', items: [], error: '' };
      renderCurrentResults({ preserveSelection: true, preserveScroll: true });
      if (retryDb) void fetchDbSource(seq, cleanQuery, snapshotRoot);
      if (retryFiles) void fetchFilesSource(seq, cleanQuery, snapshotRoot);
    }

    function onProjectChanged() {
      const liveRoot = currentProjectRoot();
      clearCachesIfProjectChanged(liveRoot);
      if (isOpen) {
        startSearch(currentQuery, { debounceMs: 0, forceRefresh: true });
      }
    }

    function moveSelection(delta) {
      if (!renderedItems.length) return;
      selectedIndex = (selectedIndex + delta + renderedItems.length) % renderedItems.length;
      selectedKey = getItemKey(renderedItems[selectedIndex]);
      syncSelectionHighlight({ scrollIntoView: true });
    }

    async function runSelectedItem(idx = selectedIndex, expectedSeq = searchSeq, expectedRoot = renderedProjectRoot) {
      if (!isOpen) return;
      if (expectedSeq !== searchSeq || renderedSeq !== searchSeq) return;
      const liveRoot = currentProjectRoot();
      const item = renderedItems[idx];
      if (!item || item._seq !== searchSeq) return;
      if (
        liveRoot !== renderedProjectRoot
        || expectedRoot !== liveRoot
        || (item._projectRoot !== undefined && item._projectRoot !== liveRoot)
      ) {
        // Project changed after items were rendered: refuse to execute stale item and refresh cleanly for new project.
        startSearch(currentQuery, { debounceMs: 0, forceRefresh: true });
        return;
      }
      close({ restoreFocus: false });
      try {
        if (item.kind === 'command' && typeof item.run === 'function') {
          await item.run();
        } else if (typeof onExecuteAction === 'function') {
          await onExecuteAction(item);
        }
      } catch {}
    }

    function syncCategoryTabs() {
      const tabsEl = el('cmd-palette-tabs');
      if (!tabsEl) return;
      for (const btn of tabsEl.querySelectorAll('.cmd-tab-btn')) {
        const active = btn.dataset.cat === activeCategory;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        btn.setAttribute('tabindex', active ? '0' : '-1');
      }
    }

    function setCategory(nextCat, { focusInput = false, focusTab = false } = {}) {
      if (!nextCat) return;
      activeCategory = nextCat;
      syncCategoryTabs();
      if (focusTab) {
        const tabBtn = el('cmd-palette-tabs')?.querySelector(`.cmd-tab-btn[data-cat="${nextCat}"]`);
        tabBtn?.focus();
      } else if (focusInput) {
        el('cmd-palette-input')?.focus();
      }
      startSearch(el('cmd-palette-input')?.value || '', { debounceMs: 0 });
    }

    function open({ initialQuery = '', category = 'all' } = {}) {
      const backdrop = el('cmd-palette-backdrop');
      const inputEl = el('cmd-palette-input');
      if (!backdrop || !inputEl) return false;
      if (!isOpen && hasOtherVisibleModal()) return false;

      if (!isOpen) {
        const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        previousFocusEl = activeEl;
        if (activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT')) {
          try {
            previousSelection = {
              start: activeEl.selectionStart,
              end: activeEl.selectionEnd,
              direction: activeEl.selectionDirection || 'none',
            };
          } catch {
            previousSelection = null;
          }
        } else {
          previousSelection = null;
        }
        // Refresh session caches on fresh open so newly created conversations/files appear.
        dbCache.clear();
        fileCache.clear();
      }

      isOpen = true;
      isComposing = false;
      lastPointerX = null;
      lastPointerY = null;
      activeCategory = category || 'all';
      syncCategoryTabs();
      backdrop.classList.remove('hidden');
      backdrop.setAttribute('aria-hidden', 'false');
      inputEl.setAttribute('aria-expanded', 'true');
      inputEl.value = initialQuery;

      clearTimeout(focusTimer);
      focusTimer = null;
      try {
        inputEl.focus();
        inputEl.select();
      } catch {}
      focusTimer = setTimeout(() => {
        focusTimer = null;
        if (!isOpen) return;
        if (document.activeElement !== inputEl) {
          try {
            inputEl.focus();
            inputEl.select();
          } catch {}
        }
      }, 0);

      startSearch(initialQuery, { debounceMs: 0 });
      return true;
    }

    function close({ restoreFocus = true } = {}) {
      if (!isOpen) return;
      isOpen = false;
      isComposing = false;
      searchSeq += 1;
      clearTimeout(debounceTimer);
      debounceTimer = null;
      pendingAsyncKick = null;
      clearTimeout(focusTimer);
      focusTimer = null;

      const backdrop = el('cmd-palette-backdrop');
      const inputEl = el('cmd-palette-input');
      if (backdrop) {
        backdrop.classList.add('hidden');
        backdrop.setAttribute('aria-hidden', 'true');
      }
      if (inputEl) {
        inputEl.setAttribute('aria-expanded', 'false');
        inputEl.removeAttribute('aria-activedescendant');
      }

      const targetFocus = previousFocusEl;
      const targetSel = previousSelection;
      previousFocusEl = null;
      previousSelection = null;

      if (restoreFocus && targetFocus && targetFocus.isConnected && typeof targetFocus.focus === 'function') {
        try {
          targetFocus.focus({ preventScroll: true });
          if (
            targetSel
            && typeof targetSel.start === 'number'
            && typeof targetSel.end === 'number'
            && typeof targetFocus.setSelectionRange === 'function'
          ) {
            targetFocus.setSelectionRange(targetSel.start, targetSel.end, targetSel.direction || 'none');
          }
        } catch {}
      }
    }

    function toggle() {
      if (isOpen) {
        close();
      } else {
        open();
      }
    }

    function getDialogFocusables() {
      const dialog = el('cmd-palette-dialog');
      if (!dialog) return [];
      const candidates = [
        el('cmd-palette-input'),
        el('cmd-palette-clear'),
        el('cmd-palette-tabs')?.querySelector('.cmd-tab-btn[tabindex="0"]')
          || el('cmd-palette-tabs')?.querySelector('.cmd-tab-btn.active'),
        el('cmd-palette-retry'),
        ...dialog.querySelectorAll('.cmd-empty-action'),
      ];
      return candidates.filter(node => node && !node.disabled && isElementVisible(node));
    }

    function wireEvents() {
      const backdrop = el('cmd-palette-backdrop');
      const dialog = el('cmd-palette-dialog');
      const inputEl = el('cmd-palette-input');
      const clearBtn = el('cmd-palette-clear');
      const triggerEl = el('cmd-palette-trigger');
      const tabsEl = el('cmd-palette-tabs');
      const retryBtn = el('cmd-palette-retry');

      triggerEl?.addEventListener('click', () => open());

      backdrop?.addEventListener('click', e => {
        if (e.target === backdrop) close();
      });

      clearBtn?.addEventListener('click', () => {
        if (inputEl) {
          inputEl.value = '';
          inputEl.focus();
        }
        startSearch('', { debounceMs: 0 });
      });

      retryBtn?.addEventListener('click', () => {
        retryFailedSources();
        inputEl?.focus();
      });

      tabsEl?.addEventListener('click', e => {
        const btn = e.target.closest?.('.cmd-tab-btn');
        if (!btn?.dataset?.cat) return;
        setCategory(btn.dataset.cat, { focusInput: true });
      });

      tabsEl?.addEventListener('keydown', e => {
        const tabs = [...tabsEl.querySelectorAll('.cmd-tab-btn')];
        if (!tabs.length) return;
        const currentIdx = Math.max(0, tabs.indexOf(document.activeElement));
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          const next = tabs[(currentIdx + 1) % tabs.length];
          setCategory(next.dataset.cat, { focusTab: true });
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          const prev = tabs[(currentIdx - 1 + tabs.length) % tabs.length];
          setCategory(prev.dataset.cat, { focusTab: true });
        } else if (e.key === 'Home') {
          e.preventDefault();
          setCategory(tabs[0].dataset.cat, { focusTab: true });
        } else if (e.key === 'End') {
          e.preventDefault();
          setCategory(tabs[tabs.length - 1].dataset.cat, { focusTab: true });
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          inputEl?.focus();
          moveSelection(1);
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          const focusedBtn = e.target.closest?.('.cmd-tab-btn');
          if (focusedBtn?.dataset?.cat) {
            setCategory(focusedBtn.dataset.cat, { focusInput: true });
          }
        }
      });

      dialog?.addEventListener('keydown', e => {
        if (!isOpen) return;
        if (e.key === 'Tab') {
          const focusables = getDialogFocusables();
          if (!focusables.length) return;
          e.preventDefault();
          const idx = focusables.indexOf(document.activeElement);
          const nextIdx = e.shiftKey
            ? (idx <= 0 ? focusables.length - 1 : idx - 1)
            : (idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1);
          focusables[nextIdx]?.focus();
        }
      });

      inputEl?.addEventListener('compositionstart', () => {
        isComposing = true;
      });

      inputEl?.addEventListener('compositionend', () => {
        isComposing = false;
        startSearch(inputEl.value, { debounceMs: 130 });
      });

      inputEl?.addEventListener('input', () => {
        if (isComposing) return;
        startSearch(inputEl.value, { debounceMs: 130 });
      });

      inputEl?.addEventListener('keydown', e => {
        const composingNow = isComposing || e.isComposing || e.keyCode === 229;
        if (composingNow) {
          // Let IME handle candidate Enter / Escape / Arrow keys without executing or closing.
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          moveSelection(1);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          moveSelection(-1);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (renderedSeq === searchSeq && renderedItems.length > 0) {
            void runSelectedItem(selectedIndex, searchSeq, renderedProjectRoot);
          } else if (pendingAsyncKick) {
            flushPendingAsync();
          }
        }
      });

      root.addEventListener('keydown', e => {
        const bd = el('cmd-palette-backdrop');
        if (!bd || !bd.isConnected) return;
        const keyLower = String(e.key || '').toLowerCase();
        const composingNow = isComposing || e.isComposing || e.keyCode === 229;

        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && keyLower === 'k') {
          if (!isOpen && hasOtherVisibleModal()) return;
          e.preventDefault();
          e.stopPropagation();
          toggle();
          return;
        }

        if (!isOpen || composingNow) return;

        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
          close();
          return;
        }

        if (e.ctrlKey && !e.metaKey && !e.altKey && (keyLower === 'n' || keyLower === 'p')) {
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
          if (document.activeElement !== inputEl) inputEl?.focus();
          moveSelection(keyLower === 'n' ? 1 : -1);
        }
      }, true);
    }

    wireEvents();

    return {
      open,
      close,
      toggle,
      isOpen: () => isOpen,
      onProjectChanged,
    };
  }

  root.createCommandPalette = createCommandPalette;
})(globalThis);
