(function initLayoutShell(root) {
  'use strict';

  const INSPECTOR_WIDTH_KEY = 'super-agent.inspectorWidth';
  const DEFAULT_INSPECTOR_WIDTH = 380;

  function formatCompactTok(n) {
    const val = Number(n || 0);
    if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
    if (val >= 1_000) return `${(val / 1_000).toFixed(1)}k`;
    return String(val);
  }

  function formatUsdShort(val) {
    const n = Number(val || 0);
    if (n === 0) return '$0.00';
    if (n < 0.01) return `$${n.toFixed(3)}`;
    return `$${n.toFixed(2)}`;
  }

  function createLayoutShell({
    el,
    desktop,
    getProjectRoot,
    getCurrentView,
    switchView,
    getCurrentDraft,
    setActiveConversationModes,
    getEffectiveAutopilotMode,
    getEffectiveInteractionMode,
    getEffectiveRuntimeMode,
    showSaveStatus,
    openInspectorTerminal,
    cancelWideTerminal,
    refreshDraftsList,
  }) {
    let moreMenuOpen = false;
    let shortcutsReturnFocusEl = null;
    let preferredInspectorWidth = parseSavedInspectorWidth();

    const isMacPlatform = /mac|iphone|ipad|ipod/i.test(
      String(root.navigator?.platform || root.navigator?.userAgent || ''),
    );

    function isPrimaryMod(e) {
      if (isMacPlatform) return Boolean(e.metaKey && !e.ctrlKey && !e.altKey);
      return Boolean(e.ctrlKey && !e.metaKey && !e.altKey);
    }

    function isComposingEvent(e) {
      return Boolean(e?.isComposing || e?.keyCode === 229);
    }

    function isVisibleNode(node) {
      return Boolean(node && node.isConnected && !node.closest?.('.hidden') && node.getClientRects?.().length > 0);
    }

    function isModalBackdropOpen(id) {
      const node = el(id);
      return Boolean(node && !node.classList.contains('hidden'));
    }

    function hasOtherModalOpen({ excludeShortcuts = false } = {}) {
      const ids = [
        'confirm-dialog-backdrop',
        'plugin-result-backdrop',
        'project-edit-backdrop',
        'project-modal-backdrop',
        'cmd-palette-backdrop',
        'templates-modal-backdrop',
        ...(excludeShortcuts ? [] : ['shortcuts-modal-backdrop']),
      ];
      return ids.some(isModalBackdropOpen);
    }

    function hasAnyPopoverOpen() {
      if (moreMenuOpen) return true;
      const popIds = [
        'slash-popover',
        'mention-popover',
        'composer-settings-popover',
        'composer-perm-popover',
        'composer-plus-popover',
        'branch-popover',
        'thread-action-menu',
        'project-action-menu',
      ];
      if (popIds.some(isModalBackdropOpen)) return true;
      if (document.querySelector('.ts-wrapper.dropdown-active')) return true;
      return false;
    }

    function syncShortcutKeycaps() {
      const bd = el('shortcuts-modal-backdrop');
      if (!bd) return;
      const mod = isMacPlatform ? '⌘' : 'Ctrl';
      for (const kbd of bd.querySelectorAll('kbd[data-mod-key]')) {
        const key = kbd.dataset.modKey || '';
        kbd.textContent = key ? `${mod} ${key}` : mod;
      }
    }

    function parseSavedInspectorWidth() {
      try {
        const raw = Number(root.localStorage?.getItem(INSPECTOR_WIDTH_KEY));
        if (Number.isFinite(raw) && raw >= 280) return raw;
      } catch {}
      return DEFAULT_INSPECTOR_WIDTH;
    }

    function clampInspectorWidth(w) {
      const maxW = Math.max(420, Math.min(760, Math.floor((root.innerWidth || 1280) * 0.58)));
      return Math.max(300, Math.min(maxW, Math.round(w)));
    }

    function applyInspectorWidth(nextWidth = null, { persist = false } = {}) {
      const clamped = clampInspectorWidth(
        nextWidth != null ? nextWidth : (preferredInspectorWidth || DEFAULT_INSPECTOR_WIDTH),
      );
      preferredInspectorWidth = clamped;
      document.documentElement?.style?.setProperty('--inspector-w', `${clamped}px`);
      const resizer = el('inspector-resizer');
      if (resizer) {
        resizer.setAttribute('aria-valuenow', String(clamped));
      }
      if (persist) {
        try { root.localStorage?.setItem(INSPECTOR_WIDTH_KEY, String(clamped)); } catch {}
      }
      return clamped;
    }

    function initInspectorResizer() {
      const resizer = el('inspector-resizer');
      const inspectorEl = el('inspector');
      if (!resizer || !inspectorEl) return;

      applyInspectorWidth(preferredInspectorWidth, { persist: false });
      let dragState = null;

      const finishResize = ({ persist = true } = {}) => {
        if (!dragState) return;
        const state = dragState;
        dragState = null;
        resizer.classList.remove('is-resizing');
        document.body.classList.remove('inspector-resizing');
        if (state.pointerId != null) {
          try {
            if (resizer.hasPointerCapture?.(state.pointerId)) {
              resizer.releasePointerCapture(state.pointerId);
            }
          } catch {}
        }
        applyInspectorWidth(preferredInspectorWidth, { persist });
      };

      resizer.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (inspectorEl.hidden) return;
        cancelWideTerminal?.();
        const rect = inspectorEl.getBoundingClientRect();
        dragState = {
          pointerId: e.pointerId ?? null,
          startX: e.clientX,
          startWidth: rect.width > 0 ? rect.width : preferredInspectorWidth,
        };
        e.preventDefault();
        if (dragState.pointerId != null) {
          try { resizer.setPointerCapture?.(dragState.pointerId); } catch {}
        }
        resizer.classList.add('is-resizing');
        document.body.classList.add('inspector-resizing');
      });

      root.addEventListener('pointermove', e => {
        if (!dragState) return;
        if (dragState.pointerId != null && e.pointerId != null && e.pointerId !== dragState.pointerId) return;
        const delta = dragState.startX - e.clientX;
        applyInspectorWidth(dragState.startWidth + delta, { persist: false });
      });

      root.addEventListener('pointerup', e => {
        if (!dragState) return;
        if (dragState.pointerId != null && e.pointerId != null && e.pointerId !== dragState.pointerId) return;
        finishResize({ persist: true });
      });

      root.addEventListener('pointercancel', e => {
        if (!dragState) return;
        if (dragState.pointerId != null && e.pointerId != null && e.pointerId !== dragState.pointerId) return;
        finishResize({ persist: true });
      });

      resizer.addEventListener('dblclick', () => {
        cancelWideTerminal?.();
        applyInspectorWidth(DEFAULT_INSPECTOR_WIDTH, { persist: true });
      });

      resizer.addEventListener('keydown', e => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          cancelWideTerminal?.();
          applyInspectorWidth(preferredInspectorWidth + 16, { persist: true });
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          cancelWideTerminal?.();
          applyInspectorWidth(preferredInspectorWidth - 16, { persist: true });
        } else if (e.key === 'Home') {
          e.preventDefault();
          cancelWideTerminal?.();
          applyInspectorWidth(DEFAULT_INSPECTOR_WIDTH, { persist: true });
        }
      });
    }

    function openThreadFilter() {
      const row = el('sidebar-filter-row');
      const input = el('search-threads');
      const btn = el('toggle-thread-filter-btn');
      if (!row) return;
      row.classList.remove('hidden');
      btn?.setAttribute('aria-expanded', 'true');
      btn?.classList.add('active');
      requestAnimationFrame(() => input?.focus());
    }

    function closeThreadFilter({ clear = true } = {}) {
      const row = el('sidebar-filter-row');
      const input = el('search-threads');
      const btn = el('toggle-thread-filter-btn');
      if (clear && input && input.value) {
        input.value = '';
        refreshDraftsList?.();
      }
      row?.classList.add('hidden');
      btn?.setAttribute('aria-expanded', 'false');
      btn?.classList.remove('active');
    }

    function closeMoreMenu({ restoreFocus = false } = {}) {
      const menu = el('topbar-more-menu');
      const btn = el('topbar-more-btn');
      const wasOpen = moreMenuOpen;
      moreMenuOpen = false;
      menu?.classList.add('hidden');
      btn?.setAttribute('aria-expanded', 'false');
      if (restoreFocus && wasOpen && isVisibleNode(btn)) {
        try { btn.focus({ preventScroll: true }); } catch {}
      }
    }

    function toggleMoreMenu(force) {
      const menu = el('topbar-more-menu');
      const btn = el('topbar-more-btn');
      if (!menu) return;
      const next = typeof force === 'boolean' ? force : !moreMenuOpen;
      moreMenuOpen = next;
      menu.classList.toggle('hidden', !next);
      btn?.setAttribute('aria-expanded', String(next));
    }

    function isShortcutsModalOpen() {
      return isModalBackdropOpen('shortcuts-modal-backdrop');
    }

    function openShortcutsModal({ returnFocusEl = null } = {}) {
      const bd = el('shortcuts-modal-backdrop');
      if (!bd) return;
      if (hasOtherModalOpen({ excludeShortcuts: true })) return;
      closeMoreMenu();
      syncShortcutKeycaps();
      if (!isShortcutsModalOpen()) {
        shortcutsReturnFocusEl = returnFocusEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      }
      bd.classList.remove('hidden');
      bd.setAttribute('aria-hidden', 'false');
      const closeBtn = el('shortcuts-modal-close');
      const dialog = bd.querySelector('.shortcuts-modal');
      try { (closeBtn || dialog)?.focus({ preventScroll: true }); } catch {}
    }

    function closeShortcutsModal({ restoreFocus = true } = {}) {
      const bd = el('shortcuts-modal-backdrop');
      if (!bd || bd.classList.contains('hidden')) return;
      const prevFocus = shortcutsReturnFocusEl;
      shortcutsReturnFocusEl = null;
      const focusWasInside = !document.activeElement
        || document.activeElement === document.body
        || bd.contains(document.activeElement);
      bd.classList.add('hidden');
      bd.setAttribute('aria-hidden', 'true');
      if (restoreFocus && focusWasInside && isVisibleNode(prevFocus)) {
        try { prevFocus.focus({ preventScroll: true }); } catch {}
      }
    }

    function syncTopbarViewSwitch(targetView) {
      const wrap = el('topbar-view-switch');
      const chatBtn = el('topbar-view-chat-btn');
      const canvasBtn = el('open-canvas-btn');
      const showSwitch = targetView === 'workspace' || targetView === 'canvas';
      if (wrap) wrap.classList.toggle('hidden', !showSwitch);
      if (chatBtn) chatBtn.classList.toggle('active', targetView === 'workspace');
      if (canvasBtn) {
        canvasBtn.classList.toggle('active', targetView === 'canvas');
        canvasBtn.setAttribute('aria-pressed', String(targetView === 'canvas'));
      }
    }

    async function cycleExecutionMode() {
      const draft = getCurrentDraft?.();
      const interactionMode = getEffectiveInteractionMode?.(draft) || 'default';
      const autopilot = Boolean(getEffectiveAutopilotMode?.(draft));
      const runtimeMode = getEffectiveRuntimeMode?.(draft) || 'auto-accept-edits';

      let nextPatch;
      let label;
      if (interactionMode === 'plan') {
        nextPatch = { interactionMode: 'default', runtimeMode: 'approval-required', autopilotMode: false };
        label = '监督（改文件与命令均询问）';
      } else if (autopilot) {
        nextPatch = { interactionMode: 'plan', autopilotMode: false };
        label = 'Plan 仅规划';
      } else if (runtimeMode === 'approval-required') {
        nextPatch = { interactionMode: 'default', runtimeMode: 'auto-accept-edits', autopilotMode: false };
        label = '自动改文件';
      } else {
        nextPatch = { interactionMode: 'default', runtimeMode: 'full-access', autopilotMode: true };
        label = '无人值守 ⚡（全流程免审批，绝不 push）';
      }

      await setActiveConversationModes?.(nextPatch);
      showSaveStatus?.(`执行模式：${label}`, { duration: 1600 });
    }

    async function refreshSidebarUsagePill() {
      const pill = el('sidebar-usage-pill');
      const labelEl = el('sidebar-usage-label');
      const bar = el('sidebar-usage-bar');
      const fill = el('sidebar-usage-fill');
      if (!pill || !labelEl || typeof desktop?.getUsageAnalytics !== 'function') return;
      try {
        const report = await desktop.getUsageAnalytics({
          days: 14,
          scope: 'project',
          projectRoot: getProjectRoot?.() || null,
        });
        const s = report?.summary || {};
        const today = Number(s.todayCostUsd || 0);
        const total = Number(s.totalTokens || 0);
        labelEl.textContent = `今日 ${formatUsdShort(today)} · ${formatCompactTok(total)} tok`;
        const b = report?.budget || {};
        const warn = Number(b.dailyBudgetWarnUsd || 0);
        if (warn > 0 && bar && fill) {
          bar.classList.remove('hidden');
          const pct = Math.min(100, Math.round((today / warn) * 100));
          fill.style.width = `${pct}%`;
          pill.classList.toggle('is-over', Boolean(b.exceeded));
          pill.title = `今日已用 ${formatUsdShort(today)} / 每日预算 ${formatUsdShort(warn)}（点击查看统计）`;
        } else {
          bar?.classList.add('hidden');
          pill.classList.remove('is-over');
          pill.title = '查看用量与成本统计';
        }
      } catch {}
    }

    function wireEvents() {
      initInspectorResizer();

      el('toggle-thread-filter-btn')?.addEventListener('click', () => {
        const row = el('sidebar-filter-row');
        if (!row || row.classList.contains('hidden')) openThreadFilter();
        else closeThreadFilter({ clear: true });
      });

      el('close-thread-filter-btn')?.addEventListener('click', () => closeThreadFilter({ clear: true }));

      el('search-threads')?.addEventListener('keydown', e => {
        if (isComposingEvent(e)) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          closeThreadFilter({ clear: true });
          const toggleBtn = el('toggle-thread-filter-btn');
          if (isVisibleNode(toggleBtn)) {
            try { toggleBtn.focus({ preventScroll: true }); } catch {}
          }
        }
      });

      el('topbar-view-chat-btn')?.addEventListener('click', () => switchView?.('workspace'));

      el('topbar-terminal-btn')?.addEventListener('click', () => openInspectorTerminal?.());

      el('topbar-more-btn')?.addEventListener('click', e => {
        e.stopPropagation();
        toggleMoreMenu();
      });

      el('topbar-shortcuts-btn')?.addEventListener('click', () => openShortcutsModal());
      el('shortcuts-modal-close')?.addEventListener('click', () => closeShortcutsModal());
      el('shortcuts-modal-backdrop')?.addEventListener('click', e => {
        if (e.target === el('shortcuts-modal-backdrop')) closeShortcutsModal();
      });

      // Clicking any item inside the overflow menu closes the menu smoothly
      el('topbar-more-menu')?.addEventListener('click', e => {
        if (e.target?.closest?.('.composer-popover-item')) {
          closeMoreMenu();
        }
      });

      document.addEventListener('click', e => {
        if (!moreMenuOpen) return;
        const menu = el('topbar-more-menu');
        const btn = el('topbar-more-btn');
        if (menu?.contains(e.target) || btn?.contains(e.target)) return;
        closeMoreMenu();
      });

      syncShortcutKeycaps();

      document.addEventListener('keydown', e => {
        if (isComposingEvent(e)) return;
        const activeEl = document.activeElement;
        const inTerminal = Boolean(activeEl?.closest?.('#ins-terminal, .xterm') || e.target?.closest?.('#ins-terminal, .xterm'));

        if (e.key === 'Escape') {
          // Higher modals are handled in capture phase; never close two layers in one keypress
          if (hasOtherModalOpen({ excludeShortcuts: true })) return;
          if (isShortcutsModalOpen()) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            closeShortcutsModal({ restoreFocus: true });
            return;
          }
          if (moreMenuOpen) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            closeMoreMenu({ restoreFocus: true });
            return;
          }
          return;
        }

        if (isPrimaryMod(e) && !e.shiftKey && e.key === '/') {
          if (e.repeat) return;
          if (hasOtherModalOpen({ excludeShortcuts: true })) return;
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          if (isShortcutsModalOpen()) closeShortcutsModal({ restoreFocus: true });
          else openShortcutsModal();
          return;
        }

        if (e.shiftKey && e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
          if (e.repeat) return;
          if (hasOtherModalOpen({ excludeShortcuts: false }) || hasAnyPopoverOpen()) return;
          if (inTerminal) return;
          const view = getCurrentView?.();
          if (view !== 'workspace') return;
          if (activeEl?.closest?.('.ts-wrapper, .ts-dropdown')) return;
          const activeTag = activeEl?.tagName;
          const inOtherInput = (
            activeTag === 'INPUT'
            || activeTag === 'TEXTAREA'
            || activeTag === 'SELECT'
            || activeEl?.isContentEditable
          ) && activeEl?.id !== 'draft';
          if (inOtherInput) return;
          e.preventDefault();
          e.stopPropagation();
          void cycleExecutionMode();
        }
      });
    }

    wireEvents();

    return {
      syncTopbarViewSwitch,
      openThreadFilter,
      closeThreadFilter,
      isThreadFilterOpen: () => isModalBackdropOpen('sidebar-filter-row'),
      isMoreMenuOpen: () => moreMenuOpen,
      closeMoreMenu,
      isShortcutsModalOpen,
      openShortcutsModal,
      closeShortcutsModal,
      cycleExecutionMode,
      refreshSidebarUsagePill,
      applyInspectorWidth,
    };
  }

  root.createLayoutShell = createLayoutShell;
})(globalThis);
