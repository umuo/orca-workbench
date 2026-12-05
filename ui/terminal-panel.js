(function initTerminalPanel(root) {
  'use strict';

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
    let activeSessionId = null;
    let wideMode = false;
    let resizeObserver = null;
    let themeObserver = null;
    let unsubData = null;
    let unsubExit = null;
    let fitTimer = null;

    function resolveXtermConstructors() {
      const TermCtor = root.Terminal;
      const FitCtor = root.FitAddon?.FitAddon || root.FitAddon;
      return { TermCtor, FitCtor };
    }

    function currentThemeName() {
      return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    }

    function setStatus(text) {
      const node = el('term-status-bar');
      if (node) node.textContent = text || '';
    }

    function fitActiveTerminal() {
      const rec = instances.get(activeSessionId);
      if (!rec) return;
      const pane = el('ins-terminal');
      if (!pane || pane.classList.contains('hidden')) return;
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
      for (const rec of instances.values()) {
        const chip = document.createElement('div');
        chip.className = 'term-tab' + (rec.meta.id === activeSessionId ? ' active' : '');
        chip.dataset.sessionId = rec.meta.id;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'term-tab-btn';
        btn.textContent = rec.meta.status === 'exited' ? `${rec.meta.title} (已退出)` : rec.meta.title;
        btn.title = `${rec.meta.cwd} (${rec.meta.shell})`;
        btn.onclick = () => selectSession(rec.meta.id);

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'term-tab-close';
        closeBtn.title = '关闭终端会话';
        closeBtn.setAttribute('aria-label', '关闭终端会话');
        closeBtn.textContent = '×';
        closeBtn.onclick = e => {
          e.stopPropagation();
          void closeSession(rec.meta.id);
        };

        chip.append(btn, closeBtn);
        frag.append(chip);
      }
      wrap.replaceChildren(frag);
    }

    function mountTerminalInstance(meta, initialScrollback = '') {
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

    function selectSession(sessionId) {
      if (!instances.has(sessionId)) return;
      activeSessionId = sessionId;
      for (const [id, rec] of instances.entries()) {
        rec.container.classList.toggle('hidden', id !== sessionId);
      }
      renderTabs();
      const activeRec = instances.get(sessionId);
      setStatus(`${activeRec.meta.cwd} · ${activeRec.meta.pty ? 'PTY' : 'Pipe'} · ${activeRec.meta.status === 'running' ? '运行中' : `已退出 (${activeRec.meta.exitCode ?? 0})`}`);
      scheduleFit();
      setTimeout(() => activeRec?.term?.focus?.(), 20);
    }

    async function createNewSession({ title = '', initialCommand = '' } = {}) {
      const cwd = typeof getProjectRoot === 'function' ? getProjectRoot() : '';
      try {
        const meta = await desktop.createTerminal({
          ...(cwd ? { cwd } : {}),
          title,
          cols: 90,
          rows: 24,
          initialCommand,
        });
        const rec = mountTerminalInstance(meta, '');
        if (rec) {
          selectSession(meta.id);
        }
        return meta;
      } catch (err) {
        setStatus(String(err?.message || '创建终端失败').replace(/^Error:\s*/i, ''));
        return null;
      }
    }

    async function closeSession(sessionId) {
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
          selectSession(next);
        } else {
          activeSessionId = null;
          renderTabs();
          setStatus('暂无活动终端，点击「+ 新建」或下方项目脚本即可启动');
        }
      } else {
        renderTabs();
      }
    }

    async function refreshScripts() {
      const bar = el('term-scripts-bar');
      if (!bar || typeof desktop.listProjectScripts !== 'function') return;
      try {
        const scripts = await desktop.listProjectScripts();
        if (!Array.isArray(scripts) || !scripts.length) {
          bar.classList.add('hidden');
          bar.replaceChildren();
          return;
        }
        bar.classList.remove('hidden');
        const label = document.createElement('span');
        label.className = 'term-scripts-label';
        label.textContent = '快捷脚本:';
        const chips = scripts.slice(0, 10).map(sc => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'term-script-chip';
          btn.title = `${sc.command} (${sc.rawCommand || ''})`;
          btn.textContent = sc.name;
          btn.onclick = async () => {
            const activeRec = instances.get(activeSessionId);
            if (activeRec && activeRec.meta.status === 'running') {
              await desktop.writeTerminal({ sessionId: activeRec.meta.id, data: `${sc.command}\n` });
              activeRec.term?.focus?.();
            } else {
              await createNewSession({ title: sc.name, initialCommand: sc.command });
            }
          };
          return btn;
        });
        bar.replaceChildren(label, ...chips);
      } catch {}
    }

    async function onTabShown() {
      await refreshScripts();
      if (instances.size === 0) {
        const existing = await desktop.listTerminals?.().catch(() => []);
        if (Array.isArray(existing) && existing.length > 0) {
          for (const meta of existing) {
            if (!instances.has(meta.id)) {
              const sb = await desktop.getTerminalScrollback?.(meta.id).catch(() => '');
              mountTerminalInstance(meta, sb || '');
            }
          }
          selectSession(existing[0].id);
        } else {
          await createNewSession();
        }
      } else {
        scheduleFit();
      }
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
      if (widenBtn) widenBtn.textContent = wideMode ? '还原宽度' : '加宽';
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
        rec?.term?.focus?.();
      });
      el('term-widen-btn')?.addEventListener('click', () => toggleWide());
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
      const clean = String(command || '').replace(/[\r\n]+$/g, '').trim();
      if (!clean) return;
      await onTabShown();
      const rec = instances.get(activeSessionId);
      if (rec && rec.meta.status === 'running') {
        await desktop.writeTerminal({ sessionId: rec.meta.id, data: clean });
        rec.term?.focus?.();
      } else {
        await createNewSession({ title: '命令', initialCommand: '' });
        const nextRec = instances.get(activeSessionId);
        if (nextRec && nextRec.meta.status === 'running') {
          await desktop.writeTerminal({ sessionId: nextRec.meta.id, data: clean });
          nextRec.term?.focus?.();
        }
      }
    }

    return {
      onTabShown,
      refreshScripts,
      syncTheme,
      createNewSession,
      toggleWide,
      prefillCommand,
      dispose: () => {
        try { resizeObserver?.disconnect?.(); } catch {}
        try { themeObserver?.disconnect?.(); } catch {}
        try { unsubData?.(); } catch {}
        try { unsubExit?.(); } catch {}
      },
    };
  }

  root.createTerminalPanel = createTerminalPanel;
})(globalThis);
