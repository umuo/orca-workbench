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
  }) {
    let matches = [];
    let currentIdx = -1;

    function clearMatchClasses() {
      const container = el('conversation-turns');
      if (!container) return;
      for (const node of container.querySelectorAll('.turn-item.is-find-match, .turn-item.is-find-current')) {
        node.classList.remove('is-find-match', 'is-find-current');
      }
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

    function focusMatch(idx) {
      if (!matches.length) {
        currentIdx = -1;
        syncFindCount();
        return;
      }
      const wrapped = ((idx % matches.length) + matches.length) % matches.length;
      for (const node of matches) node.classList.remove('is-find-current');
      currentIdx = wrapped;
      const target = matches[currentIdx];
      target.classList.add('is-find-current');
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      syncFindCount();
    }

    function runFind() {
      clearMatchClasses();
      matches = [];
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
      const cards = Array.from(container.querySelectorAll('.turn-item'));
      for (const card of cards) {
        const text = String(card.textContent || '').toLowerCase();
        if (text.includes(query)) {
          card.classList.add('is-find-match');
          matches.push(card);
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
      el('thread-find-input')?.addEventListener('input', () => runFind());
      el('thread-find-input')?.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          stepFind(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeFindBar({ clear: true });
        }
      });
      el('thread-find-prev')?.addEventListener('click', () => stepFind(-1));
      el('thread-find-next')?.addEventListener('click', () => stepFind(1));
      el('thread-find-close')?.addEventListener('click', () => closeFindBar({ clear: true }));
      el('composer-context-pill')?.addEventListener('click', () => onRequestCompact?.());

      document.addEventListener('keydown', e => {
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
          if (getCurrentView?.() !== 'workspace') return;
          e.preventDefault();
          openFindBar();
          return;
        }
        if (e.key === 'Escape') {
          const bar = el('thread-find-bar');
          if (bar && !bar.classList.contains('hidden')) {
            e.preventDefault();
            closeFindBar({ clear: true });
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
