(function initTerminalPanel(root) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function createCloseSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ico term-close-ico');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5');
    svg.append(p);
    return svg;
  }

  const NON_EOL_TAB_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
  const SINGLE_LINE_CONTROL_RE = /[\x00-\x1f\x7f]/;

  function classifyPrefillCommand(command) {
    const raw = String(command ?? '');
    const withoutTrailingEol = raw.replace(/(?:\r\n|\r|\n)+$/g, '');
    if (!withoutTrailingEol.trim()) {
      return { kind: 'empty', raw: '', payload: '' };
    }
    if (NON_EOL_TAB_CONTROL_RE.test(raw)) {
      return { kind: 'control', raw, payload: '' };
    }
    if (/[\r\n]/.test(withoutTrailingEol)) {
      return { kind: 'multiline', raw, payload: '' };
    }
    if (SINGLE_LINE_CONTROL_RE.test(withoutTrailingEol)) {
      return { kind: 'control', raw, payload: '' };
    }
    return { kind: 'single', raw: withoutTrailingEol, payload: withoutTrailingEol };
  }

  function getThemeColors(theme) {
    const isDark = theme === 'dark';
    if (isDark) {
      return {
        background: '#161616',
        foreground: '#ededec',
        cursor: '#5cc3cc',
        selectionBackground: 'rgba(92, 195, 204, 0.28)',
        black: '#1f1f1f',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#5cc3cc',
        white: '#ededec',
        brightBlack: '#737373',
        brightRed: '#fca5a5',
        brightGreen: '#86efac',
        brightYellow: '#fde68a',
        brightBlue: '#93c5fd',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#ffffff',
      };
    }
    return {
      background: '#fafaf9',
      foreground: '#1b1b1a',
      cursor: '#2b8a94',
      selectionBackground: 'rgba(43, 138, 148, 0.22)',
      black: '#1b1b1a',
      red: '#dc2626',
      green: '#15803d',
      yellow: '#b45309',
      blue: '#1d4ed8',
      magenta: '#7e22ce',
      cyan: '#0f766e',
      white: '#f4f4f3',
      brightBlack: '#737373',
      brightRed: '#ef4444',
      brightGreen: '#16a34a',
      brightYellow: '#d97706',
      brightBlue: '#2563eb',
      brightMagenta: '#9333ea',
      brightCyan: '#14b8a6',
      brightWhite: '#ffffff',
    };
  }

  function createTerminalPanel({
    el,
    desktop,
    getProjectRoot,
    onSendToComposer,
  }) {
    const instances = new Map(); // sessionId -> { meta, term, fitAddon, container }
    const closedSessionIds = new Set();
    let activeSessionId = null;
    let wideMode = false;
    let resizeObserver = null;
    let themeObserver = null;
    let unsubData = null;
    let unsubExit = null;
    let fitTimer = null;
    let focusTimer = null;
    let initPromise = null;
    let scriptsReqSeq = 0;
    let closeGeneration = 0;
    let prefillSeq = 0;
    let selectGeneration = 0;
    let prefillPreviewRaw = '';
    let disposed = false;

    function resolveXtermConstructors() {
      const TermCtor = root.Terminal;
      const FitCtor = root.FitAddon?.FitAddon || root.FitAddon;
      return { TermCtor, FitCtor };
    }

    function currentThemeName() {
      return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    }

    function isTerminalPaneVisible() {
      const pane = el('ins-terminal');
      const inspector = el('inspector');
      if (!pane || pane.classList.contains('hidden')) return false;
      if (inspector && inspector.hidden) return false;
      if (document.body?.classList?.contains('closed')) return false;
      return true;
    }

    function setStatus(text) {
      const node = el('term-status-bar');
      if (node) {
        node.textContent = text || '';
        node.title = text || '';
      }
    }

    function hidePrefillPreview() {
      prefillPreviewRaw = '';
      const box = el('term-prefill-preview');
      if (box) {
        box.classList.add('hidden');
        box.classList.remove('is-control');
      }
      const codeEl = el('term-prefill-code');
      if (codeEl) codeEl.textContent = '';
      const titleEl = el('term-prefill-title');
      if (titleEl) titleEl.textContent = '';
    }

    function showPrefillPreview({ kind, text }) {
      const box = el('term-prefill-preview');
      const titleEl = el('term-prefill-title');
      const codeEl = el('term-prefill-code');
      const copyBtn = el('term-prefill-copy');
      const isControl = kind === 'control';
      prefillPreviewRaw = isControl ? '' : String(text ?? '');
      if (titleEl) {
        titleEl.textContent = isControl
          ? '含控制字符，已阻止写入'
          : '多行脚本预览（未写入终端）';
        titleEl.title = isControl
          ? '命令包含控制字符，已阻止写入终端'
          : '多行脚本未直接写入终端，请复制原文后手动粘贴';
      }
      if (codeEl) {
        codeEl.textContent = isControl
          ? '检测到不可打印控制字符（如 ESC / NUL / Tab），出于安全已拦截，不会向 PTY 发送任何内容。'
          : prefillPreviewRaw;
      }
      if (copyBtn) {
        copyBtn.classList.toggle('hidden', isControl);
        copyBtn.disabled = isControl || !prefillPreviewRaw;
      }
      if (box) {
        box.classList.toggle('is-control', isControl);
        box.classList.remove('hidden');
      }
      scheduleFit();
    }

    function cancelPendingFocus() {
      if (focusTimer !== null) {
        clearTimeout(focusTimer);
        focusTimer = null;
      }
    }

    function focusActiveTerminalIfVisible() {
      cancelPendingFocus();
      if (!isTerminalPaneVisible()) return;
      const targetId = activeSessionId;
      focusTimer = setTimeout(() => {
        focusTimer = null;
        if (disposed || !isTerminalPaneVisible() || activeSessionId !== targetId) return;
        const rec = instances.get(targetId);
        rec?.term?.focus?.();
      }, 20);
    }

    function fitActiveTerminal() {
      if (disposed || !isTerminalPaneVisible()) return;
      const rec = instances.get(activeSessionId);
      if (!rec) return;
      try {
        if (rec.fitAddon) {
          rec.fitAddon.fit();
        }
        if (rec.term.cols > 0 && rec.term.rows > 0) {
          void desktop.resizeTerminal({
            sessionId: rec.meta.id,
            cols: rec.term.cols,
            rows: rec.term.rows,
          }).catch(() => {});
        }
      } catch {}
    }

    function scheduleFit() {
      clearTimeout(fitTimer);
      if (disposed || !isTerminalPaneVisible()) return;
      fitTimer = setTimeout(fitActiveTerminal, 45);
    }

    function renderTabs() {
      const wrap = el('term-tabs');
      if (!wrap) return;
      if (instances.size === 0) {
        wrap.replaceChildren();
        return;
      }
      const frag = document.createDocumentFragment();
      let activeChip = null;
      for (const rec of instances.values()) {
        const isCurrent = rec.meta.id === activeSessionId;
        const chip = document.createElement('div');
        chip.className = 'term-tab' + (isCurrent ? ' active' : '');
        chip.dataset.sessionId = rec.meta.id;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'term-tab-btn';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', String(isCurrent));
        const label = rec.meta.status === 'exited' ? `${rec.meta.title} (已退出)` : rec.meta.title;
        btn.textContent = label;
        btn.title = `${label}\n${rec.meta.cwd} (${rec.meta.shell || 'shell'})`;
        btn.onclick = () => selectSession(rec.meta.id, { focus: true, userInitiated: true });

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'term-tab-close';
        closeBtn.title = `关闭 ${rec.meta.title}`;
        closeBtn.setAttribute('aria-label', '关闭终端会话');
        closeBtn.append(createCloseSvg());
        closeBtn.onclick = e => {
          e.stopPropagation();
          void closeSession(rec.meta.id);
        };

        chip.append(btn, closeBtn);
        if (isCurrent) activeChip = chip;
        frag.append(chip);
      }
      wrap.replaceChildren(frag);
      if (activeChip && typeof activeChip.scrollIntoView === 'function') {
        activeChip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }

    function mountTerminalInstance(meta, initialScrollback = '') {
      if (disposed || !meta?.id || closedSessionIds.has(meta.id)) return null;
      if (instances.has(meta.id)) return instances.get(meta.id);
      const viewport = el('term-viewport');
      if (!viewport) return null;

      const { TermCtor, FitCtor } = resolveXtermConstructors();
      const container = document.createElement('div');
      container.className = 'term-instance-wrap hidden';
      container.dataset.sessionId = meta.id;
      viewport.append(container);

      let term = null;
      let fitAddon = null;

      if (typeof TermCtor === 'function') {
        term = new TermCtor({
          cursorBlink: true,
          fontSize: 12,
          lineHeight: 1.35,
          fontFamily: 'ui-monospace, "SF Mono", Menlo, Monaco, monospace',
          theme: getThemeColors(currentThemeName()),
          scrollback: 5000,
          convertEol: true,
        });
        if (typeof FitCtor === 'function') {
          fitAddon = new FitCtor();
          term.loadAddon(fitAddon);
        }
        term.open(container);
        if (typeof term.attachCustomKeyEventHandler === 'function') {
          const isMac = /mac|iphone|ipad|ipod/i.test(String(root.navigator?.platform || root.navigator?.userAgent || ''));
          term.attachCustomKeyEventHandler(ev => {
            if (ev.isComposing || ev.keyCode === 229) return true;
            // On macOS, let Cmd+app shortcuts bubble to Orca while keeping all Ctrl+*, Esc, and Shift+Tab inside the shell
            if (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
              const k = String(ev.key || '').toLowerCase();
              if (k === 'k' || k === 'j' || k === 'b' || k === 'i' || k === 'n' || k === 'o' || k === ',' || k === '/') {
                return false;
              }
            }
            return true;
          });
        }
        if (initialScrollback) term.write(initialScrollback);
        term.onData(data => {
          if (meta.status === 'running') {
            void desktop.writeTerminal({ sessionId: meta.id, data }).catch(() => {});
          }
        });
      } else {
        const fallbackPre = document.createElement('pre');
        fallbackPre.className = 'term-fallback-pre';
        fallbackPre.textContent = initialScrollback || '终端内核初始化完成。';
        container.append(fallbackPre);
        term = {
          cols: 90,
          rows: 24,
          options: {},
          write: txt => { fallbackPre.textContent += String(txt || ''); },
          clear: () => { fallbackPre.textContent = ''; },
          focus: () => {},
          dispose: () => {},
        };
      }

      const rec = { meta, term, fitAddon, container };
      instances.set(meta.id, rec);
      return rec;
    }

    function selectSession(sessionId, { focus = false, userInitiated = false } = {}) {
      if (!instances.has(sessionId)) return;
      if (userInitiated || (activeSessionId && activeSessionId !== sessionId)) {
        selectGeneration += 1;
      }
      activeSessionId = sessionId;
      for (const [id, rec] of instances.entries()) {
        rec.container.classList.toggle('hidden', id !== sessionId);
      }
      renderTabs();
      const activeRec = instances.get(sessionId);
      setStatus(`${activeRec.meta.cwd} · ${activeRec.meta.pty ? 'PTY' : 'Pipe'} · ${activeRec.meta.status === 'running' ? '运行中' : `已退出 (${activeRec.meta.exitCode ?? 0})`}`);
      if (isTerminalPaneVisible()) {
        scheduleFit();
        if (focus) focusActiveTerminalIfVisible();
      } else {
        cancelPendingFocus();
      }
    }

    async function createNewSession({ title = '', initialCommand = '', isAutoInit = false } = {}) {
      const cwd = typeof getProjectRoot === 'function' ? getProjectRoot() : '';
      const myCloseGen = closeGeneration;
      try {
        const meta = await desktop.createTerminal({
          ...(cwd ? { cwd } : {}),
          title,
          cols: 90,
          rows: 24,
          initialCommand,
        });
        if (!meta?.id) return null;
        if (disposed || closedSessionIds.has(meta.id) || (isAutoInit && closeGeneration !== myCloseGen)) {
          closedSessionIds.add(meta.id);
          await desktop.killTerminal?.(meta.id).catch(() => {});
          return null;
        }
        const rec = mountTerminalInstance(meta, '');
        if (rec) {
          selectSession(meta.id, { focus: isTerminalPaneVisible() });
        }
        return meta;
      } catch (err) {
        if (!disposed) {
          setStatus(String(err?.message || '创建终端失败').replace(/^Error:\s*/i, ''));
        }
        return null;
      }
    }

    async function closeSession(sessionId) {
      if (!sessionId) return;
      closedSessionIds.add(sessionId);
      closeGeneration += 1;
      const rec = instances.get(sessionId);
      if (rec) {
        try { rec.term?.dispose?.(); } catch {}
        rec.container.remove();
        instances.delete(sessionId);
      }
      await desktop.killTerminal?.(sessionId).catch(() => {});
      if (activeSessionId === sessionId) {
        const next = [...instances.keys()][0] || null;
        if (next) {
          selectSession(next, { focus: isTerminalPaneVisible() });
        } else {
          activeSessionId = null;
          cancelPendingFocus();
          renderTabs();
          setStatus('暂无活动终端，点击「新建」或下方快捷脚本即可启动');
        }
      } else {
        renderTabs();
      }
    }

    async function refreshScripts() {
      const bar = el('term-scripts-bar');
      if (!bar || typeof desktop.listProjectScripts !== 'function') return;
      const reqSeq = ++scriptsReqSeq;
      try {
        const scripts = await desktop.listProjectScripts();
        if (disposed || reqSeq !== scriptsReqSeq) return;
        if (!Array.isArray(scripts) || !scripts.length) {
          bar.classList.add('hidden');
          bar.replaceChildren();
          return;
        }
        bar.classList.remove('hidden');
        const label = document.createElement('span');
        label.className = 'term-scripts-label';
        label.textContent = '脚本';
        const chips = scripts.slice(0, 10).map(sc => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'term-script-chip';
          btn.title = `${sc.command}${sc.rawCommand ? ` (${sc.rawCommand})` : ''}`;
          btn.textContent = sc.name;
          btn.onclick = async () => {
            const activeRec = instances.get(activeSessionId);
            if (activeRec && activeRec.meta.status === 'running') {
              await desktop.writeTerminal({ sessionId: activeRec.meta.id, data: `${sc.command}\n` });
              focusActiveTerminalIfVisible();
            } else {
              await createNewSession({ title: sc.name, initialCommand: sc.command });
            }
          };
          return btn;
        });
        bar.replaceChildren(label, ...chips);
      } catch {}
    }

    async function ensureInitializedSession() {
      if (disposed) return null;
      if (instances.size > 0) {
        return instances.get(activeSessionId)?.meta || [...instances.values()][0]?.meta || null;
      }
      if (initPromise) return initPromise;
      const startCloseGen = closeGeneration;
      initPromise = (async () => {
        const existing = await desktop.listTerminals?.().catch(() => []);
        if (disposed) return null;
        if (Array.isArray(existing) && existing.length > 0) {
          let firstMountedId = null;
          for (const meta of existing) {
            if (disposed || !meta?.id || closedSessionIds.has(meta.id)) continue;
            if (!instances.has(meta.id)) {
              const sb = await desktop.getTerminalScrollback?.(meta.id).catch(() => '');
              if (disposed || closedSessionIds.has(meta.id)) continue;
              const rec = mountTerminalInstance(meta, sb || '');
              if (rec && !firstMountedId) firstMountedId = meta.id;
            } else if (!firstMountedId) {
              firstMountedId = meta.id;
            }
          }
          if (firstMountedId) {
            selectSession(firstMountedId, { focus: isTerminalPaneVisible() });
            return instances.get(firstMountedId)?.meta || null;
          }
        }
        if (closeGeneration !== startCloseGen || instances.size > 0) {
          return instances.get(activeSessionId)?.meta || null;
        }
        return await createNewSession({ isAutoInit: true });
      })().finally(() => {
        initPromise = null;
      });
      return initPromise;
    }

    async function onTabShown() {
      void refreshScripts();
      if (instances.size === 0 || initPromise) {
        await ensureInitializedSession();
      } else {
        scheduleFit();
      }
    }

    function onTabHidden() {
      prefillSeq += 1;
      cancelPendingFocus();
      clearTimeout(fitTimer);
      fitTimer = null;
    }

    function syncTheme() {
      const palette = getThemeColors(currentThemeName());
      for (const rec of instances.values()) {
        if (rec.term && rec.term.options) {
          rec.term.options.theme = palette;
        }
      }
    }

    function toggleWide(force) {
      wideMode = typeof force === 'boolean' ? force : !wideMode;
      const inspector = el('inspector');
      if (inspector) inspector.classList.toggle('is-wide-terminal', wideMode);
      document.body?.classList?.toggle('inspector-wide-terminal', wideMode);
      const widenBtn = el('term-widen-btn');
      if (widenBtn) {
        const label = widenBtn.querySelector('.btn-label') || widenBtn;
        label.textContent = wideMode ? '还原宽度' : '加宽';
        widenBtn.setAttribute('aria-pressed', String(wideMode));
      }
      scheduleFit();
    }

    function subscribeIpc() {
      if (typeof desktop.onTerminalData === 'function') {
        unsubData = desktop.onTerminalData(({ sessionId, data }) => {
          const rec = instances.get(sessionId);
          if (rec && data) rec.term?.write?.(data);
        });
      }
      if (typeof desktop.onTerminalExit === 'function') {
        unsubExit = desktop.onTerminalExit(({ sessionId, exitCode }) => {
          const rec = instances.get(sessionId);
          if (!rec) return;
          rec.meta.status = 'exited';
          rec.meta.exitCode = exitCode;
          rec.term?.write?.(`\r\n\x1b[90m[进程已退出，退出码 ${exitCode ?? 0}]\x1b[0m\r\n`);
          renderTabs();
          if (sessionId === activeSessionId) {
            setStatus(`${rec.meta.cwd} · 已退出 (${exitCode ?? 0})`);
          }
        });
      }
    }

    function wireEvents() {
      el('term-new-btn')?.addEventListener('click', () => void createNewSession());
      el('term-clear-btn')?.addEventListener('click', () => {
        const rec = instances.get(activeSessionId);
        rec?.term?.clear?.();
        focusActiveTerminalIfVisible();
      });
      el('term-widen-btn')?.addEventListener('click', () => toggleWide());
      el('term-prefill-close')?.addEventListener('click', () => {
        hidePrefillPreview();
        scheduleFit();
      });
      el('term-prefill-copy')?.addEventListener('click', () => {
        if (!prefillPreviewRaw) return;
        const btn = el('term-prefill-copy');
        const label = btn?.querySelector?.('.btn-label') || btn;
        const prev = label ? label.textContent : '';
        if (root.navigator?.clipboard?.writeText) {
          root.navigator.clipboard.writeText(prefillPreviewRaw).then(() => {
            if (label) {
              label.textContent = '已复制';
              setTimeout(() => { label.textContent = prev; }, 1400);
            }
          }).catch(() => {});
        }
      });
      el('term-send-chat-btn')?.addEventListener('click', async () => {
        if (!activeSessionId || typeof desktop.getTerminalTail !== 'function') return;
        const tail = await desktop.getTerminalTail({ sessionId: activeSessionId, maxChars: 5000 }).catch(() => '');
        const clean = String(tail || '').trim();
        if (!clean) {
          setStatus('当前终端尚无输出可发送');
          return;
        }
        onSendToComposer?.(clean);
      });

      const viewport = el('term-viewport');
      if (viewport && typeof root.ResizeObserver === 'function') {
        resizeObserver = new root.ResizeObserver(() => scheduleFit());
        resizeObserver.observe(viewport);
      }
      if (typeof root.MutationObserver === 'function' && document.documentElement) {
        themeObserver = new root.MutationObserver(() => syncTheme());
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme'],
        });
      }
    }

    subscribeIpc();
    wireEvents();

    async function prefillCommand(command) {
      const classified = classifyPrefillCommand(command);
      if (classified.kind === 'empty') {
        return { status: 'empty', written: false };
      }
      if (classified.kind === 'multiline') {
        prefillSeq += 1;
        showPrefillPreview({ kind: 'multiline', text: classified.raw });
        setStatus('多行脚本已在上方预览，未写入终端（可复制原文）');
        return { status: 'preview_multiline', written: false, text: classified.raw };
      }
      if (classified.kind === 'control') {
        prefillSeq += 1;
        showPrefillPreview({ kind: 'control', text: classified.raw });
        setStatus('命令包含控制字符，已阻止写入终端');
        return { status: 'blocked_control', written: false };
      }

      hidePrefillPreview();
      const myPrefillSeq = ++prefillSeq;
      const initialActiveId = activeSessionId;
      const initialSelectGen = selectGeneration;
      await onTabShown();
      if (disposed || myPrefillSeq !== prefillSeq || !isTerminalPaneVisible()) {
        return { status: 'aborted', written: false, reason: 'pane_hidden_or_superseded' };
      }
      if (initialActiveId && selectGeneration !== initialSelectGen && activeSessionId !== initialActiveId) {
        return { status: 'aborted', written: false, reason: 'session_switched' };
      }
      let rec = instances.get(activeSessionId);
      if (!rec || rec.meta.status !== 'running') {
        const created = await createNewSession({ title: '命令', initialCommand: '' });
        if (disposed || myPrefillSeq !== prefillSeq || !isTerminalPaneVisible()) {
          return { status: 'aborted', written: false, reason: 'pane_hidden_or_superseded' };
        }
        if (!created) {
          return { status: 'failed', written: false, reason: 'create_failed' };
        }
        if (activeSessionId !== created.id) {
          return { status: 'aborted', written: false, reason: 'session_switched' };
        }
        rec = instances.get(created.id);
      }
      if (!rec || rec.meta.status !== 'running' || closedSessionIds.has(rec.meta.id) || activeSessionId !== rec.meta.id || !isTerminalPaneVisible()) {
        return { status: 'aborted', written: false, reason: 'target_unavailable' };
      }
      try {
        await desktop.writeTerminal({ sessionId: rec.meta.id, data: classified.payload });
        focusActiveTerminalIfVisible();
        return { status: 'prefilled', written: true, sessionId: rec.meta.id, payload: classified.payload };
      } catch (err) {
        if (!disposed) {
          setStatus(String(err?.message || '填入终端失败').replace(/^Error:\s*/i, ''));
        }
        return { status: 'failed', written: false, reason: String(err?.message || 'write_failed') };
      }
    }

    return {
      onTabShown,
      onTabHidden,
      refreshScripts,
      syncTheme,
      createNewSession,
      closeSession,
      selectSession,
      toggleWide,
      prefillCommand,
      hidePrefillPreview,
      dispose: () => {
        disposed = true;
        cancelPendingFocus();
        clearTimeout(fitTimer);
        fitTimer = null;
        try { resizeObserver?.disconnect?.(); } catch {}
        try { themeObserver?.disconnect?.(); } catch {}
        try { unsubData?.(); } catch {}
        try { unsubExit?.(); } catch {}
      },
    };
  }

  root.createTerminalPanel = createTerminalPanel;
})(globalThis);
