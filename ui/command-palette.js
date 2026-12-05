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
    command: { label: '命令', group: 'commands' },
    project: { label: '工作区', group: 'projects' },
    approval: { label: '待审批', group: 'tasks' },
    delivery: { label: '待验收', group: 'tasks' },
    conversation: { label: '会话', group: 'messages' },
    message: { label: '消息', group: 'messages' },
    task: { label: '子任务', group: 'tasks' },
    artifact: { label: '产物', group: 'tasks' },
    file: { label: '文件', group: 'files' },
  };

  function iconForKind(kind) {
    if (kind === 'command') {
      return createSvgIcon([{ d: 'M9.2 1.8 4 8.8h3.7L6.8 14.2 12 7.2H8.3l.9-5.4Z' }]);
    }
    if (kind === 'project' || kind === 'file') {
      return createSvgIcon([{ d: 'M2 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.5 1.6h4.8A1.5 1.5 0 0 1 14 6.6v4.9A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z' }]);
    }
    if (kind === 'approval' || kind === 'delivery') {
      return createSvgIcon([{ tag: 'circle', cx: 8, cy: 8, r: 5.5 }, { d: 'M8 5v3.5M8 10.8v.2' }]);
    }
    if (kind === 'task' || kind === 'artifact') {
      return createSvgIcon([{ tag: 'rect', x: 2.5, y: 2.5, width: 11, height: 11, rx: 2 }, { d: 'M5.2 6h5.6M5.2 9.5h3.8' }]);
    }
    return createSvgIcon([{ d: 'M2.5 4.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7l-3 2.4V11.5a2 2 0 0 1-1.5-1.9z' }]);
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

  function createCommandPalette({
    el,
    desktop,
    getCommands,
    getRecentProjects,
    getProjectRoot,
    onExecuteAction,
  }) {
    let isOpen = false;
    let activeCategory = 'all';
    let selectedIndex = 0;
    let renderedItems = [];
    let searchSeq = 0;
    let debounceTimer = null;
    let previousFocusEl = null;

    function buildCommandItems(queryText) {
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
          const name = dir.split('/').filter(Boolean).pop() || dir;
          return {
            kind: 'project',
            id: `proj:${dir}`,
            title: `切换项目 · ${name}`,
            snippet: dir,
            keywords: `${name} ${dir} project switch`,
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

    function filterByCategory(items) {
      if (activeCategory === 'all') return items;
      return items.filter(item => (KIND_META[item.kind]?.group || 'commands') === activeCategory);
    }

    function renderList(items, queryText) {
      const listEl = el('cmd-palette-list');
      if (!listEl) return;

      const filtered = filterByCategory(items);
      renderedItems = filtered;
      if (selectedIndex >= filtered.length) selectedIndex = Math.max(0, filtered.length - 1);

      if (!filtered.length) {
        const empty = document.createElement('div');
        empty.className = 'cmd-palette-empty';
        empty.textContent = queryText.trim()
          ? `没有找到与「${queryText.trim()}」匹配的命令或历史内容`
          : '暂无可用项目或快捷命令';
        listEl.replaceChildren(empty);
        return;
      }

      const tokens = String(queryText || '')
        .trim()
        .split(/\s+/)
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 6);

      const frag = document.createDocumentFragment();
      filtered.forEach((item, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cmd-palette-item' + (idx === selectedIndex ? ' is-selected' : '');
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', idx === selectedIndex ? 'true' : 'false');
        btn.dataset.index = String(idx);

        const icoWrap = document.createElement('span');
        icoWrap.className = `cmd-item-ico kind-${item.kind}`;
        icoWrap.append(iconForKind(item.kind));

        const body = document.createElement('span');
        body.className = 'cmd-item-body';
        const titleRow = document.createElement('span');
        titleRow.className = 'cmd-item-title-row';

        const titleEl = document.createElement('span');
        titleEl.className = 'cmd-item-title';
        appendHighlightedText(titleEl, item.title || '', tokens);

        const badge = document.createElement('span');
        badge.className = `cmd-item-badge kind-${item.kind}`;
        badge.textContent = KIND_META[item.kind]?.label || item.kind;

        titleRow.append(titleEl, badge);
        body.append(titleRow);

        if (item.snippet) {
          const snip = document.createElement('span');
          snip.className = 'cmd-item-snippet';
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

        btn.onmouseenter = () => {
          if (selectedIndex === idx) return;
          selectedIndex = idx;
          syncSelectionHighlight();
        };
        btn.onclick = () => void runSelectedItem(idx);
        frag.append(btn);
      });

      listEl.replaceChildren(frag);
      syncSelectionHighlight({ scrollIntoView: true });
    }

    function syncSelectionHighlight({ scrollIntoView = false } = {}) {
      const listEl = el('cmd-palette-list');
      if (!listEl) return;
      const children = [...listEl.querySelectorAll('.cmd-palette-item')];
      children.forEach((node, idx) => {
        const active = idx === selectedIndex;
        node.classList.toggle('is-selected', active);
        node.setAttribute('aria-selected', active ? 'true' : 'false');
        if (active && scrollIntoView) {
          node.scrollIntoView({ block: 'nearest' });
        }
      });
    }

    async function performSearch(rawQuery) {
      const seq = ++searchSeq;
      const queryText = String(rawQuery ?? '');
      const localItems = buildCommandItems(queryText);

      // Show local Fuse matches immediately while SQLite & project file searches resolve.
      selectedIndex = 0;
      renderList(localItems, queryText);

      const activeRoot = typeof getProjectRoot === 'function' ? getProjectRoot() : null;
      const cleanQuery = queryText.trim();

      const tasks = [
        typeof desktop.searchWorkspace === 'function'
          ? desktop.searchWorkspace({ query: cleanQuery, projectRoot: activeRoot, limit: 30 }).catch(() => [])
          : Promise.resolve([]),
        cleanQuery && typeof desktop.searchProjectFiles === 'function'
          ? desktop.searchProjectFiles(cleanQuery).catch(() => [])
          : Promise.resolve([]),
      ];

      const [dbResults, fileResults] = await Promise.all(tasks);
      if (seq !== searchSeq || !isOpen) return;

      const normalizedFiles = (Array.isArray(fileResults) ? fileResults : [])
        .slice(0, 12)
        .map(f => {
          const relPath = typeof f === 'string' ? f : (f?.path || '');
          const base = relPath.split('/').pop() || relPath;
          return {
            kind: 'file',
            id: `file:${relPath}`,
            filePath: relPath,
            title: base,
            snippet: relPath,
          };
        })
        .filter(f => f.filePath);

      const merged = [
        ...localItems,
        ...(Array.isArray(dbResults) ? dbResults : []),
        ...normalizedFiles,
      ];

      renderList(merged, queryText);
    }

    async function runSelectedItem(idx = selectedIndex) {
      const item = renderedItems[idx];
      if (!item) return;
      close();
      try {
        if (item.kind === 'command' && typeof item.run === 'function') {
          await item.run();
        } else if (typeof onExecuteAction === 'function') {
          await onExecuteAction(item);
        }
      } catch {}
    }

    function open({ initialQuery = '', category = 'all' } = {}) {
      const backdrop = el('cmd-palette-backdrop');
      const inputEl = el('cmd-palette-input');
      if (!backdrop || !inputEl) return;
      if (!isOpen) {
        previousFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      isOpen = true;
      activeCategory = category || 'all';
      syncCategoryTabs();
      backdrop.classList.remove('hidden');
      inputEl.value = initialQuery;
      setTimeout(() => {
        inputEl.focus();
        inputEl.select();
      }, 10);
      void performSearch(initialQuery);
    }

    function close({ restoreFocus = true } = {}) {
      if (!isOpen) return;
      isOpen = false;
      searchSeq += 1;
      clearTimeout(debounceTimer);
      const backdrop = el('cmd-palette-backdrop');
      if (backdrop) backdrop.classList.add('hidden');
      if (restoreFocus && previousFocusEl && typeof previousFocusEl.focus === 'function') {
        try { previousFocusEl.focus(); } catch {}
      }
      previousFocusEl = null;
    }

    function toggle() {
      if (isOpen) close();
      else open();
    }

    function syncCategoryTabs() {
      const tabsEl = el('cmd-palette-tabs');
      if (!tabsEl) return;
      for (const btn of tabsEl.querySelectorAll('.cmd-tab-btn')) {
        const active = btn.dataset.cat === activeCategory;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }

    function wireEvents() {
      const backdrop = el('cmd-palette-backdrop');
      const inputEl = el('cmd-palette-input');
      const triggerEl = el('cmd-palette-trigger');
      const tabsEl = el('cmd-palette-tabs');

      triggerEl?.addEventListener('click', () => open());

      backdrop?.addEventListener('click', e => {
        if (e.target === backdrop) close();
      });

      tabsEl?.addEventListener('click', e => {
        const btn = e.target.closest?.('.cmd-tab-btn');
        if (!btn?.dataset?.cat) return;
        activeCategory = btn.dataset.cat;
        syncCategoryTabs();
        selectedIndex = 0;
        void performSearch(inputEl?.value || '');
        inputEl?.focus();
      });

      inputEl?.addEventListener('input', () => {
        clearTimeout(debounceTimer);
        const val = inputEl.value;
        debounceTimer = setTimeout(() => {
          void performSearch(val);
        }, 120);
      });

      inputEl?.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
          return;
        }
        if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
          e.preventDefault();
          if (renderedItems.length) {
            selectedIndex = (selectedIndex + 1) % renderedItems.length;
            syncSelectionHighlight({ scrollIntoView: true });
          }
          return;
        }
        if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
          e.preventDefault();
          if (renderedItems.length) {
            selectedIndex = (selectedIndex - 1 + renderedItems.length) % renderedItems.length;
            syncSelectionHighlight({ scrollIntoView: true });
          }
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          void runSelectedItem(selectedIndex);
        }
      });

      root.addEventListener('keydown', e => {
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          e.stopPropagation();
          toggle();
        } else if (e.key === 'Escape' && isOpen) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }, true);
    }

    wireEvents();

    return {
      open,
      close,
      toggle,
      isOpen: () => isOpen,
    };
  }

  root.createCommandPalette = createCommandPalette;
})(globalThis);
