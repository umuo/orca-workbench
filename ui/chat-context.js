(function initChatContextTools(root) {
  'use strict';

  function formatEstTok(n) {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(n);
  }

  function createChatContextTools({
    el,
    getCurrentView,
    onRequestCompact,
    findMatchKeys,
    revealMatchKey,
  }) {
    let matches = [];
    let matchKeySet = null;
    let currentIdx = -1;
    let highlightedNodes = new Set();

    function clearMatchClasses() {
      if (!highlightedNodes.size) return;
      for (const node of highlightedNodes) {
        node.classList.remove('is-find-match', 'is-find-current');
      }
      highlightedNodes.clear();
    }

    function syncFindCount() {
      const countEl = el('thread-find-count');
      if (!countEl) return;
      if (!matches.length) {
        countEl.textContent = '0 / 0';
      } else {
        countEl.textContent = `${currentIdx + 1} / ${matches.length}`;
      }
    }

    function syncMountedMatchClasses(container) {
      if (!matchKeySet || !container) return;
      clearMatchClasses();
      for (const child of container.children) {
        if (child.dataset?.renderKey && matchKeySet.has(child.dataset.renderKey)) {
          child.classList.add('is-find-match');
          highlightedNodes.add(child);
        }
      }
    }

    function focusMatch(idx) {
      if (!matches.length) {
        currentIdx = -1;
        syncFindCount();
        return;
      }
      const wrapped = ((idx % matches.length) + matches.length) % matches.length;
      for (const node of highlightedNodes) node.classList.remove('is-find-current');
      currentIdx = wrapped;
      const entry = matches[currentIdx];
      let target = entry;
      if (typeof entry === 'string') {
        target = revealMatchKey?.(entry) || null;
        syncMountedMatchClasses(el('conversation-turns'));
      }
      if (target && target.classList) {
        target.classList.add('is-find-match', 'is-find-current');
        highlightedNodes.add(target);
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      syncFindCount();
    }

    function runFind() {
      clearMatchClasses();
      matches = [];
      matchKeySet = null;
      currentIdx = -1;
      const input = el('thread-find-input');
      const query = String(input?.value || '').trim().toLowerCase();
      if (!query) {
        syncFindCount();
        return [];
      }
      const container = el('conversation-turns');
      if (!container) {
        syncFindCount();
        return [];
      }
      if (typeof findMatchKeys === 'function') {
        const keys = findMatchKeys(query);
        matches = Array.isArray(keys) ? keys : [];
        matchKeySet = new Set(matches);
        syncMountedMatchClasses(container);
      } else {
        const cards = Array.from(container.querySelectorAll('.turn-item'));
        for (const card of cards) {
          const text = String(card.textContent || '').toLowerCase();
          if (text.includes(query)) {
            card.classList.add('is-find-match');
            highlightedNodes.add(card);
            matches.push(card);
          }
        }
      }
      if (matches.length) {
        focusMatch(0);
      } else {
        syncFindCount();
      }
      return matches;
    }

    function stepFind(delta = 1) {
      if (!matches.length) {
        runFind();
        return;
      }
      focusMatch(currentIdx + delta);
    }

    function openFindBar() {
      const bar = el('thread-find-bar');
      const input = el('thread-find-input');
      if (!bar || !input) return;
      bar.classList.remove('hidden');
      requestAnimationFrame(() => {
        input.focus();
        input.select?.();
      });
      if (input.value) runFind();
    }

    function closeFindBar({ clear = true } = {}) {
      const bar = el('thread-find-bar');
      const input = el('thread-find-input');
      if (clear && input) input.value = '';
      clearMatchClasses();
      matches = [];
      matchKeySet = null;
      currentIdx = -1;
      syncFindCount();
      bar?.classList.add('hidden');
    }

    function updateContextPill(draft) {
      const pill = el('composer-context-pill');
      if (!pill) return;
      const messages = Array.isArray(draft?.messages) ? draft.messages : [];
      if (!messages.length) {
        pill.textContent = '';
        pill.classList.add('hidden');
        pill.classList.remove('is-warn');
        return;
      }
      const totalChars = messages.reduce((acc, m) => acc + String(m?.content || '').length, 0);
      const estTokens = Math.max(1, Math.round(totalChars / 3.2));
      const isWarn = messages.length >= 16 || estTokens >= 20000;
      pill.textContent = `~${formatEstTok(estTokens)} tok · ${messages.length} 条`;
      pill.classList.toggle('is-warn', isWarn);
      pill.classList.remove('hidden');
      pill.title = isWarn
        ? `当前对话较长（约 ${estTokens.toLocaleString()} tokens），建议点击执行 /compact 压缩早期消息`
        : `当前对话上下文估算约 ${estTokens.toLocaleString()} tokens（共 ${messages.length} 条消息），点击可执行 /compact 压缩`;
    }

    function wireEvents() {
      const isMacPlatform = /mac|iphone|ipad|ipod/i.test(
        String(root.navigator?.platform || root.navigator?.userAgent || ''),
      );
      const isPrimaryMod = e => (isMacPlatform
        ? Boolean(e.metaKey && !e.ctrlKey && !e.altKey)
        : Boolean(e.ctrlKey && !e.metaKey && !e.altKey));
      const hasBlockingModalOpen = () => [
        'confirm-dialog-backdrop',
        'shortcuts-modal-backdrop',
        'plugin-result-backdrop',
        'project-edit-backdrop',
        'project-modal-backdrop',
        'cmd-palette-backdrop',
        'templates-modal-backdrop',
      ].some(id => {
        const node = el(id);
        return Boolean(node && !node.classList.contains('hidden'));
      });

      el('thread-find-input')?.addEventListener('input', () => runFind());
      el('thread-find-input')?.addEventListener('keydown', e => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          stepFind(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          closeFindBar({ clear: true });
          try { el('draft')?.focus({ preventScroll: true }); } catch {}
        }
      });
      el('thread-find-prev')?.addEventListener('click', () => stepFind(-1));
      el('thread-find-next')?.addEventListener('click', () => stepFind(1));
      el('thread-find-close')?.addEventListener('click', () => closeFindBar({ clear: true }));
      el('composer-context-pill')?.addEventListener('click', () => onRequestCompact?.());

      document.addEventListener('keydown', e => {
        if (e.isComposing || e.keyCode === 229) return;
        if (hasBlockingModalOpen()) return;
        const inTerminal = Boolean(document.activeElement?.closest?.('#ins-terminal, .xterm') || e.target?.closest?.('#ins-terminal, .xterm'));
        if (isPrimaryMod(e) && !e.shiftKey && e.key.toLowerCase() === 'f') {
          if (e.repeat || inTerminal) return;
          if (getCurrentView?.() !== 'workspace') return;
          e.preventDefault();
          e.stopPropagation();
          openFindBar();
          return;
        }
        if (e.key === 'Escape') {
          if (inTerminal) return;
          const bar = el('thread-find-bar');
          if (bar && !bar.classList.contains('hidden')) {
            const wasInBar = bar.contains(document.activeElement);
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            closeFindBar({ clear: true });
            if (wasInBar) {
              try { el('draft')?.focus({ preventScroll: true }); } catch {}
            }
          }
        }
      });
    }

    wireEvents();

    return {
      openFindBar,
      closeFindBar,
      runFind,
      stepFind,
      updateContextPill,
    };
  }

  root.createChatContextTools = createChatContextTools;
})(globalThis);
