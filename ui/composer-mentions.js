(function initComposerMentions(root) {
  'use strict';

  function createComposerMentions({
    el,
    getMentionCandidates,
    getMentionIndex,
    clearMentionQuery,
    onApplyMention,
    getSlashCandidates,
    getSlashIndex,
    clearSlashQuery,
    onApplySlashItem,
  }) {
    function closeMentionPopover() {
      clearMentionQuery?.();
      el('mention-popover')?.classList.add('hidden');
    }

    function renderMentionPopover() {
      const pop = el('mention-popover');
      if (!pop) return;
      const candidates = getMentionCandidates?.() || [];
      const activeIdx = getMentionIndex?.() ?? 0;
      if (!candidates.length) {
        closeMentionPopover();
        return;
      }
      const kindLabelMap = { role: '职位', agent: 'Agent', file: '文件' };
      pop.replaceChildren(...candidates.map((item, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mention-option' + (idx === activeIdx ? ' selected' : '');
        const left = document.createElement('strong');
        left.textContent = item.label;
        const right = document.createElement('small');
        const tag = item.kind === 'file' && item.sub === '目录' ? '目录' : (kindLabelMap[item.kind] || '');
        right.textContent = tag && item.sub && item.sub !== tag ? `${tag} · ${item.sub}` : (item.sub || tag);
        btn.append(left, right);
        btn.onmousedown = e => {
          e.preventDefault();
          onApplyMention?.(item);
        };
        return btn;
      }));
      pop.classList.remove('hidden');
    }

    function closeSlashPopover() {
      clearSlashQuery?.();
      el('slash-popover')?.classList.add('hidden');
    }

    function renderSlashPopover() {
      const pop = el('slash-popover');
      if (!pop) return;
      const candidates = getSlashCandidates?.() || [];
      const activeIdx = getSlashIndex?.() ?? 0;
      if (!candidates.length) {
        closeSlashPopover();
        return;
      }
      pop.replaceChildren(...candidates.map((item, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mention-option' + (idx === activeIdx ? ' selected' : '');
        const left = document.createElement('strong');
        left.textContent = item.label;
        const right = document.createElement('small');
        right.textContent = item.sub;
        btn.append(left, right);
        btn.onmousedown = e => {
          e.preventDefault();
          onApplySlashItem?.(item);
        };
        return btn;
      }));
      pop.classList.remove('hidden');
    }

    return {
      closeMentionPopover,
      renderMentionPopover,
      closeSlashPopover,
      renderSlashPopover,
    };
  }

  root.createComposerMentions = createComposerMentions;
})(globalThis);
