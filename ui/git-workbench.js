(function initGitWorkbench(root) {
  'use strict';

  const DIFF_MODE_KEY = 'orca.gitDiffMode';

  function createSvgIcon(pathDefs) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('viewBox', '0 0 16 16');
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

  const MAX_INITIAL_DIFF_ROWS = 400;

  function createGitWorkbench({
    el,
    desktop,
    copyToClipboard,
    renderHighlightedLines,
    onAfterWorkspaceMutate,
    onFixCiInComposer,
    onSendReviewComments,
    onOpenWorktreeTerminal,
  }) {
    let lastData = null;
    let lastPrData = null;
    let lastWorktreesData = null;
    let prLoading = false;
    let selectedFile = null; // { path, scope }
    let lastDiffTitle = '';
    let lastDiffText = '';
    let lastDiffMeta = { isWorkingTree: false, filePath: '', scope: null, isUntracked: false };
    let diffMode = readSavedDiffMode();
    let pendingDiscardKey = '';
    let pendingHunkDiscardKey = '';
    let pendingRemoveWorktreePath = '';
    let pendingPushConfirm = false;
    let branchPopoverOpen = false;
    let statusTimer = null;
    let reviewComments = [];
    let activeCommentEditor = null;

    function syncReviewBar() {
      const bar = el('diff-review-bar');
      const countEl = el('diff-review-count');
      if (!bar || !countEl) return;
      if (!reviewComments.length) {
        bar.classList.add('hidden');
        countEl.textContent = '0 条审阅批注';
        return;
      }
      bar.classList.remove('hidden');
      countEl.textContent = `已记 ${reviewComments.length} 条审阅批注`;
    }

    function openInlineCommentEditor(filePath, lineNumber, side) {
      if (!filePath || !Number.isInteger(lineNumber) || lineNumber <= 0) return;
      activeCommentEditor = { filePath, lineNumber, side: side === 'old' ? 'old' : 'new' };
      renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
      requestAnimationFrame(() => {
        const input = el('diff-viewer-body')?.querySelector('.diff-comment-input');
        input?.focus();
      });
    }

    function buildCommentEditorRow(colSpan, filePath, lineNumber, side) {
      const tr = document.createElement('tr');
      tr.className = 'diff-comment-editor-row';
      const td = document.createElement('td');
      td.colSpan = colSpan;
      const box = document.createElement('div');
      box.className = 'diff-comment-editor-box';

      const ta = document.createElement('textarea');
      ta.className = 'diff-comment-input';
      ta.placeholder = `对 ${filePath}#L${lineNumber} 添加审阅意见（⌘↵ 添加，Esc 取消）…`;

      const foot = document.createElement('div');
      foot.className = 'diff-comment-editor-foot';
      const label = document.createElement('span');
      label.className = 'diff-comment-line-tag';
      label.textContent = side === 'old' ? `旧文件 L${lineNumber}` : `L${lineNumber}`;

      const btns = document.createElement('div');
      btns.className = 'btn-row';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'text-btn';
      cancelBtn.textContent = '取消';
      cancelBtn.onclick = () => {
        activeCommentEditor = null;
        renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
      };

      const submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.className = 'text-btn accent';
      submitBtn.textContent = '添加批注';

      const doSubmit = () => {
        const text = String(ta.value || '').trim();
        if (!text) return;
        reviewComments.push({
          id: `rc-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          filePath,
          lineNumber,
          side,
          text,
        });
        activeCommentEditor = null;
        syncReviewBar();
        renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
      };
      submitBtn.onclick = doSubmit;
      ta.addEventListener('keydown', e => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          doSubmit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancelBtn.click();
        }
      });

      btns.append(cancelBtn, submitBtn);
      foot.append(label, btns);
      box.append(ta, foot);
      td.append(box);
      tr.append(td);
      return tr;
    }

    function appendCommentRowsAfter(rows, colSpan, filePath, lineNumber, side) {
      if (!filePath || !Number.isInteger(lineNumber) || lineNumber <= 0) return;
      const saved = reviewComments.filter(
        c => c.filePath === filePath && Number(c.lineNumber) === lineNumber && c.side === side,
      );
      for (const c of saved) {
        const tr = document.createElement('tr');
        tr.className = 'diff-comment-saved-row';
        const td = document.createElement('td');
        td.colSpan = colSpan;
        const card = document.createElement('div');
        card.className = 'diff-comment-saved-card';

        const main = document.createElement('div');
        main.className = 'diff-comment-saved-main';
        const badge = document.createElement('span');
        badge.className = 'diff-comment-line-tag';
        badge.textContent = side === 'old' ? `旧行 L${c.lineNumber}` : `L${c.lineNumber}`;
        const body = document.createElement('span');
        body.textContent = c.text;
        main.append(badge, body);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'text-btn danger';
        delBtn.textContent = '删除';
        delBtn.onclick = () => {
          reviewComments = reviewComments.filter(item => item.id !== c.id);
          syncReviewBar();
          renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
        };

        card.append(main, delBtn);
        td.append(card);
        tr.append(td);
        rows.push(tr);
      }
      if (
        activeCommentEditor
        && activeCommentEditor.filePath === filePath
        && Number(activeCommentEditor.lineNumber) === lineNumber
        && activeCommentEditor.side === side
      ) {
        rows.push(buildCommentEditorRow(colSpan, filePath, lineNumber, side));
      }
    }

    function appendLnWithCommentBtn(td, numVal, filePath, side) {
      const n = Number(numVal);
      if (!Number.isInteger(n) || n <= 0) {
        td.textContent = numVal ? String(numVal) : '';
        return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'diff-ln-inner';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'diff-comment-trigger';
      btn.textContent = '+';
      btn.title = '添加行内审阅批注';
      btn.setAttribute('aria-label', '添加行内审阅批注');
      btn.onclick = e => {
        e.stopPropagation();
        openInlineCommentEditor(filePath, n, side);
      };
      const span = document.createElement('span');
      span.textContent = String(n);
      wrap.append(btn, span);
      td.append(wrap);
    }

    async function runHunkAction(hunkIndex, action) {
      if (typeof desktop.applyProjectHunk !== 'function') return;
      const targetFile = lastDiffMeta.filePath;
      const targetScope = lastDiffMeta.scope || 'unstaged';
      setActionStatus('执行中…');
      try {
        const res = await desktop.applyProjectHunk({
          filePath: targetFile,
          scope: targetScope,
          hunkIndex,
          action,
        });
        pendingHunkDiscardKey = '';
        const okMsg = action === 'stage'
          ? '✓ 已暂存代码块'
          : action === 'unstage'
            ? '已取消暂存代码块'
            : '✓ 已撤销代码块修改';
        setActionStatus(okMsg, 'ok');
        await refreshProjectChanges();
        if (res?.diff && String(res.diff).trim()) {
          renderUnifiedDiff(lastDiffTitle, res.diff, lastDiffMeta);
        } else {
          clearSelection();
        }
        if (action === 'discard' && typeof onAfterWorkspaceMutate === 'function') {
          await onAfterWorkspaceMutate();
        }
      } catch (err) {
        const msg = String(err?.message || err || '代码块操作失败').replace(/^Error:\s*/i, '');
        setActionStatus(msg, 'err');
      }
    }

    function buildHunkHeaderRow(colSpan, blockHeader, hunkIndex, canHunkAct) {
      const tr = document.createElement('tr');
      tr.className = 'diff-hunk-row';
      const td = document.createElement('td');
      td.colSpan = colSpan;
      const inner = document.createElement('div');
      inner.className = 'diff-hunk-head-inner';
      const titleSpan = document.createElement('span');
      titleSpan.className = 'diff-hunk-title';
      titleSpan.textContent = blockHeader;
      titleSpan.title = blockHeader;
      inner.append(titleSpan);

      if (canHunkAct && typeof desktop.applyProjectHunk === 'function') {
        const actions = document.createElement('span');
        actions.className = 'diff-hunk-actions';
        const scope = lastDiffMeta.scope;
        if (scope === 'unstaged') {
          const stageBtn = document.createElement('button');
          stageBtn.type = 'button';
          stageBtn.className = 'diff-hunk-btn is-primary';
          stageBtn.dataset.hunkAction = 'stage';
          stageBtn.dataset.hunkIndex = String(hunkIndex);
          stageBtn.textContent = '暂存此块';
          stageBtn.onclick = () => void runHunkAction(hunkIndex, 'stage');

          const discardKey = `${lastDiffMeta.filePath}:${scope}:${hunkIndex}`;
          const isConfirming = pendingHunkDiscardKey === discardKey;
          const discardBtn = document.createElement('button');
          discardBtn.type = 'button';
          discardBtn.className = `diff-hunk-btn danger${isConfirming ? ' is-confirming' : ''}`;
          discardBtn.dataset.hunkAction = 'discard';
          discardBtn.dataset.hunkIndex = String(hunkIndex);
          discardBtn.textContent = isConfirming ? '确认撤销?' : '撤销此块';
          discardBtn.onclick = () => {
            if (!isConfirming) {
              pendingHunkDiscardKey = discardKey;
              renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
              return;
            }
            void runHunkAction(hunkIndex, 'discard');
          };
          actions.append(stageBtn, discardBtn);
        } else if (scope === 'staged') {
          const unstageBtn = document.createElement('button');
          unstageBtn.type = 'button';
          unstageBtn.className = 'diff-hunk-btn';
          unstageBtn.dataset.hunkAction = 'unstage';
          unstageBtn.dataset.hunkIndex = String(hunkIndex);
          unstageBtn.textContent = '取消暂存此块';
          unstageBtn.onclick = () => void runHunkAction(hunkIndex, 'unstage');
          actions.append(unstageBtn);
        }
        if (actions.childNodes.length) inner.append(actions);
      }

      td.append(inner);
      tr.append(td);
      return tr;
    }

    function readSavedDiffMode() {
      try {
        const val = root.localStorage?.getItem(DIFF_MODE_KEY);
        return val === 'split' ? 'split' : 'unified';
      } catch {
        return 'unified';
      }
    }

    function saveDiffMode(mode) {
      diffMode = mode === 'split' ? 'split' : 'unified';
      try {
        root.localStorage?.setItem(DIFF_MODE_KEY, diffMode);
      } catch {}
    }

    function setActionStatus(text, tone = '') {
      const box = el('git-action-status');
      if (!box) return;
      clearTimeout(statusTimer);
      box.textContent = text || '';
      box.className = 'git-action-status' + (tone ? ` is-${tone}` : '');
      box.classList.toggle('hidden', !text);
      if (text && tone === 'ok') {
        statusTimer = setTimeout(() => {
          if (box.textContent === text) {
            box.textContent = '';
            box.classList.add('hidden');
          }
        }, 3200);
      }
    }

    function splitLinesHighlighted(lines, filePath) {
      if (typeof renderHighlightedLines === 'function') {
        try {
          const nodesPerLine = renderHighlightedLines(lines, filePath);
          if (Array.isArray(nodesPerLine) && nodesPerLine.length >= lines.length) {
            return nodesPerLine;
          }
        } catch {}
      }
      return lines.map(line => (line ? [document.createTextNode(line)] : []));
    }

    function appendHighlightedContent(targetEl, sign, nodeList) {
      const signEl = document.createElement('span');
      signEl.className = 'diff-sign';
      signEl.textContent = sign || ' ';
      targetEl.append(signEl);
      const codeEl = document.createElement('span');
      codeEl.className = 'diff-code-text';
      if (Array.isArray(nodeList) && nodeList.length > 0) {
        for (const n of nodeList) codeEl.append(n);
      } else {
        codeEl.append(document.createTextNode(' '));
      }
      targetEl.append(codeEl);
    }

    function extractParsedDiffFiles(diffText) {
      const parser = root.Diff2Html?.parse;
      if (typeof parser !== 'function' || !diffText || !String(diffText).trim()) return [];
      try {
        const parsed = parser(String(diffText));
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(f => Array.isArray(f.blocks) && f.blocks.length > 0);
      } catch {
        return [];
      }
    }

    function getLineRawBody(line) {
      const content = String(line?.content ?? '');
      if (content.startsWith('+') || content.startsWith('-') || content.startsWith(' ')) {
        return { sign: content[0], text: content.slice(1) };
      }
      return {
        sign: line?.type === 'insert' ? '+' : (line?.type === 'delete' ? '-' : ' '),
        text: content,
      };
    }

    function buildUnifiedBlockRows(block, filePath, hunkIndex = 0, canHunkAct = false) {
      const oldTexts = [];
      const newTexts = [];
      const parsedLines = (block.lines || []).map(line => {
        const { sign, text } = getLineRawBody(line);
        const type = line.type || (sign === '+' ? 'insert' : (sign === '-' ? 'delete' : 'context'));
        const entry = {
          type,
          sign,
          text,
          oldNumber: line.oldNumber ?? '',
          newNumber: line.newNumber ?? '',
          oldIdx: -1,
          newIdx: -1,
        };
        if (type !== 'insert') {
          entry.oldIdx = oldTexts.length;
          oldTexts.push(text);
        }
        if (type !== 'delete') {
          entry.newIdx = newTexts.length;
          newTexts.push(text);
        }
        return entry;
      });

      const oldHighlighted = splitLinesHighlighted(oldTexts, filePath);
      const newHighlighted = splitLinesHighlighted(newTexts, filePath);

      const rows = [];
      if (block.header) {
        rows.push(buildHunkHeaderRow(3, block.header, hunkIndex, canHunkAct));
      }

      for (const entry of parsedLines) {
        const tr = document.createElement('tr');
        tr.className = `diff-row is-${entry.type}`;

        const commentSide = entry.type === 'delete' ? 'old' : 'new';
        const commentLine = commentSide === 'old' ? entry.oldNumber : entry.newNumber;

        const tdOld = document.createElement('td');
        tdOld.className = 'diff-ln';
        const tdNew = document.createElement('td');
        tdNew.className = 'diff-ln';
        if (commentSide === 'old') {
          appendLnWithCommentBtn(tdOld, entry.oldNumber, filePath, 'old');
          tdNew.textContent = entry.newNumber ? String(entry.newNumber) : '';
        } else {
          tdOld.textContent = entry.oldNumber ? String(entry.oldNumber) : '';
          appendLnWithCommentBtn(tdNew, entry.newNumber, filePath, 'new');
        }

        const tdCode = document.createElement('td');
        tdCode.className = 'diff-code';
        const nodes = entry.type === 'delete'
          ? oldHighlighted[entry.oldIdx]
          : newHighlighted[entry.newIdx];
        appendHighlightedContent(tdCode, entry.sign, nodes);

        tr.append(tdOld, tdNew, tdCode);
        rows.push(tr);
        appendCommentRowsAfter(rows, 3, filePath, Number(commentLine), commentSide);
      }
      return rows;
    }

    function pairSplitBlockLines(lines) {
      const paired = [];
      let i = 0;
      while (i < lines.length) {
        const cur = lines[i];
        if (cur.type === 'delete' || cur.type === 'insert') {
          const dels = [];
          const ins = [];
          while (i < lines.length && (lines[i].type === 'delete' || lines[i].type === 'insert')) {
            if (lines[i].type === 'delete') dels.push(lines[i]);
            else ins.push(lines[i]);
            i += 1;
          }
          const maxLen = Math.max(dels.length, ins.length);
          for (let k = 0; k < maxLen; k += 1) {
            paired.push({ left: dels[k] || null, right: ins[k] || null });
          }
        } else {
          paired.push({ left: cur, right: cur });
          i += 1;
        }
      }
      return paired;
    }

    function buildSplitBlockRows(block, filePath, hunkIndex = 0, canHunkAct = false) {
      const oldTexts = [];
      const newTexts = [];
      const normalized = (block.lines || []).map(line => {
        const { sign, text } = getLineRawBody(line);
        const type = line.type || (sign === '+' ? 'insert' : (sign === '-' ? 'delete' : 'context'));
        const entry = {
          type,
          sign,
          text,
          oldNumber: line.oldNumber ?? '',
          newNumber: line.newNumber ?? '',
          oldIdx: -1,
          newIdx: -1,
        };
        if (type !== 'insert') {
          entry.oldIdx = oldTexts.length;
          oldTexts.push(text);
        }
        if (type !== 'delete') {
          entry.newIdx = newTexts.length;
          newTexts.push(text);
        }
        return entry;
      });

      const oldHighlighted = splitLinesHighlighted(oldTexts, filePath);
      const newHighlighted = splitLinesHighlighted(newTexts, filePath);

      const rows = [];
      if (block.header) {
        rows.push(buildHunkHeaderRow(4, block.header, hunkIndex, canHunkAct));
      }

      for (const pair of pairSplitBlockLines(normalized)) {
        const tr = document.createElement('tr');
        tr.className = 'diff-row-split';

        const tdOldLn = document.createElement('td');
        tdOldLn.className = 'diff-ln' + (pair.left ? ` is-${pair.left.type}` : ' is-pad');
        if (pair.left && pair.left.type === 'delete') {
          appendLnWithCommentBtn(tdOldLn, pair.left.oldNumber, filePath, 'old');
        } else {
          tdOldLn.textContent = pair.left?.oldNumber ? String(pair.left.oldNumber) : '';
        }

        const tdOldCode = document.createElement('td');
        tdOldCode.className = 'diff-code split-side' + (pair.left ? ` is-${pair.left.type}` : ' is-pad');
        if (pair.left) {
          appendHighlightedContent(
            tdOldCode,
            pair.left.type === 'context' ? ' ' : pair.left.sign,
            oldHighlighted[pair.left.oldIdx],
          );
        } else {
          tdOldCode.append(document.createTextNode(' '));
        }

        const tdNewLn = document.createElement('td');
        tdNewLn.className = 'diff-ln' + (pair.right ? ` is-${pair.right.type}` : ' is-pad');
        if (pair.right) {
          appendLnWithCommentBtn(tdNewLn, pair.right.newNumber, filePath, 'new');
        } else {
          tdNewLn.textContent = '';
        }

        const tdNewCode = document.createElement('td');
        tdNewCode.className = 'diff-code split-side' + (pair.right ? ` is-${pair.right.type}` : ' is-pad');
        if (pair.right) {
          appendHighlightedContent(
            tdNewCode,
            pair.right.type === 'context' ? ' ' : pair.right.sign,
            newHighlighted[pair.right.newIdx],
          );
        } else {
          tdNewCode.append(document.createTextNode(' '));
        }

        tr.append(tdOldLn, tdOldCode, tdNewLn, tdNewCode);
        rows.push(tr);
        if (pair.left && pair.left.type === 'delete') {
          appendCommentRowsAfter(rows, 4, filePath, Number(pair.left.oldNumber), 'old');
        }
        if (pair.right) {
          appendCommentRowsAfter(rows, 4, filePath, Number(pair.right.newNumber), 'new');
        }
      }
      return rows;
    }

    function syncDiffModeButtons(hasParsedDiff) {
      const switchWrap = el('diff-mode-switch');
      const btnUnified = el('diff-mode-unified');
      const btnSplit = el('diff-mode-split');
      if (switchWrap) switchWrap.classList.toggle('hidden', !hasParsedDiff);
      if (btnUnified) btnUnified.classList.toggle('active', diffMode === 'unified');
      if (btnSplit) btnSplit.classList.toggle('active', diffMode === 'split');
    }

    function renderPlainDiffFallback(bodyEl, text) {
      const lines = String(text || '').split('\n');
      bodyEl.replaceChildren(...lines.map(line => {
        const div = document.createElement('div');
        let cls = 'diff-line';
        if (line.startsWith('@@')) cls += ' hunk';
        else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) cls += ' meta';
        else if (line.startsWith('+')) cls += ' add';
        else if (line.startsWith('-')) cls += ' del';
        div.className = cls;
        div.textContent = line || ' ';
        return div;
      }));
    }

    function renderUnifiedDiff(title, diffText, meta = null) {
      lastDiffTitle = title || '';
      lastDiffText = diffText || '';
      if (meta && typeof meta === 'object') {
        lastDiffMeta = {
          isWorkingTree: Boolean(meta.isWorkingTree),
          filePath: meta.filePath || '',
          scope: meta.scope || null,
          isUntracked: Boolean(meta.isUntracked),
        };
      } else {
        lastDiffMeta = { isWorkingTree: false, filePath: '', scope: null, isUntracked: false };
      }
      const pathEl = el('diff-viewer-path');
      const bodyEl = el('diff-viewer-body');
      const boxEl = el('diff-viewer-box');
      if (!pathEl || !bodyEl || !boxEl) return;

      pathEl.textContent = lastDiffTitle;
      syncReviewBar();
      const trimmed = lastDiffText.trim();
      if (!trimmed) {
        syncDiffModeButtons(false);
        const empty = document.createElement('div');
        empty.className = 'diff-empty';
        empty.textContent = '暂无可展示的文本差异';
        bodyEl.replaceChildren(empty);
        boxEl.classList.remove('hidden');
        return;
      }

      const parsedFiles = extractParsedDiffFiles(lastDiffText);
      syncDiffModeButtons(parsedFiles.length > 0);
      if (!parsedFiles.length) {
        renderPlainDiffFallback(bodyEl, lastDiffText);
        boxEl.classList.remove('hidden');
        return;
      }

      const canHunkAct = Boolean(
        parsedFiles.length === 1
        && lastDiffMeta.isWorkingTree
        && !lastDiffMeta.isUntracked
        && (lastDiffMeta.scope === 'unstaged' || lastDiffMeta.scope === 'staged'),
      );
      const fileBuckets = [];
      let totalRows = 0;
      for (const file of parsedFiles) {
        const fileName = (file.newName && file.newName !== '/dev/null'
          ? file.newName
          : (file.oldName || lastDiffMeta.filePath || lastDiffTitle)).replace(/^([ab])\//, '');
        const commentTargetPath = lastDiffMeta.filePath || fileName;
        const banner = parsedFiles.length > 1 ? document.createElement('div') : null;
        if (banner) {
          banner.className = 'diff-file-banner';
          banner.textContent = fileName;
        }
        const table = document.createElement('table');
        table.className = `diff-table ${diffMode === 'split' ? 'is-split' : 'is-unified'}`;
        const tbody = document.createElement('tbody');
        table.append(tbody);

        const rows = [];
        file.blocks.forEach((block, hunkIndex) => {
          const blockRows = diffMode === 'split'
            ? buildSplitBlockRows(block, commentTargetPath, hunkIndex, canHunkAct)
            : buildUnifiedBlockRows(block, commentTargetPath, hunkIndex, canHunkAct);
          for (const row of blockRows) rows.push(row);
        });
        totalRows += rows.length;
        fileBuckets.push({ banner, table, tbody, rows, cursor: 0, mounted: false });
      }

      const frag = document.createDocumentFragment();
      let renderedCount = 0;

      const appendChunk = (targetEl, limit) => {
        let added = 0;
        for (const bucket of fileBuckets) {
          if (added >= limit) break;
          if (bucket.cursor >= bucket.rows.length) continue;
          if (!bucket.mounted) {
            if (bucket.banner) targetEl.append(bucket.banner);
            targetEl.append(bucket.table);
            bucket.mounted = true;
          }
          const sliceEnd = Math.min(bucket.rows.length, bucket.cursor + (limit - added));
          for (let i = bucket.cursor; i < sliceEnd; i++) {
            bucket.tbody.append(bucket.rows[i]);
          }
          const delta = sliceEnd - bucket.cursor;
          bucket.cursor = sliceEnd;
          added += delta;
          renderedCount += delta;
        }
      };

      appendChunk(frag, MAX_INITIAL_DIFF_ROWS);

      let expandBar = null;
      if (totalRows > renderedCount) {
        expandBar = document.createElement('div');
        expandBar.className = 'diff-expand-more';
        const info = document.createElement('span');
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'text-btn';
        const allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.className = 'text-btn accent';
        allBtn.textContent = '全部展开';

        const syncExpandBar = () => {
          const remaining = totalRows - renderedCount;
          if (remaining <= 0) {
            expandBar.remove();
            return;
          }
          info.textContent = `已渲染 ${renderedCount} / ${totalRows} 行（渐进加载以保持流畅）`;
          nextBtn.textContent = `再展开 ${Math.min(MAX_INITIAL_DIFF_ROWS, remaining)} 行`;
        };

        nextBtn.onclick = () => {
          const tempFrag = document.createDocumentFragment();
          appendChunk(tempFrag, MAX_INITIAL_DIFF_ROWS);
          bodyEl.insertBefore(tempFrag, expandBar);
          syncExpandBar();
        };
        allBtn.onclick = () => {
          const tempFrag = document.createDocumentFragment();
          appendChunk(tempFrag, totalRows - renderedCount);
          bodyEl.insertBefore(tempFrag, expandBar);
          syncExpandBar();
        };

        const btnRow = document.createElement('div');
        btnRow.className = 'btn-row';
        btnRow.append(nextBtn, allBtn);
        expandBar.append(info, btnRow);
        syncExpandBar();
        frag.append(expandBar);
      }

      bodyEl.replaceChildren(frag);
      boxEl.classList.remove('hidden');
    }

    async function openFileDiff(filePath, rowEl, scope = null) {
      const resolvedScope = scope || rowEl?.dataset?.scope || null;
      selectedFile = { path: filePath, scope: resolvedScope };
      pendingHunkDiscardKey = '';
      activeCommentEditor = null;
      const listEl = el('changed-files-list');
      if (listEl) {
        for (const node of listEl.querySelectorAll('.file-change-row')) {
          const samePath = node.dataset.path === filePath;
          const sameScope = !resolvedScope || node.dataset.scope === resolvedScope;
          node.classList.toggle('selected', samePath && sameScope);
        }
      }
      try {
        const opts = resolvedScope ? { scope: resolvedScope } : undefined;
        const res = await desktop.projectFileDiff(filePath, opts);
        const fileEntry = (lastData?.files || []).find(f => f.path === (res?.path || filePath));
        const isUntracked = Boolean(fileEntry && (fileEntry.status === 'U' || fileEntry.status === '?'));
        const scopeLabel = resolvedScope === 'staged' ? ' [已暂存]' : '';
        renderUnifiedDiff(`${res?.path || filePath}${scopeLabel}`, res?.diff || '', {
          isWorkingTree: true,
          filePath: res?.path || filePath,
          scope: resolvedScope,
          isUntracked,
        });
      } catch {
        renderUnifiedDiff(filePath, '读取差异失败', { isWorkingTree: false });
      }
    }

    function clearSelection() {
      selectedFile = null;
      lastDiffTitle = '';
      lastDiffText = '';
      lastDiffMeta = { isWorkingTree: false, filePath: '', scope: null, isUntracked: false };
      pendingHunkDiscardKey = '';
      activeCommentEditor = null;
      const box = el('diff-viewer-box');
      if (box) box.classList.add('hidden');
      const listEl = el('changed-files-list');
      if (listEl) {
        for (const row of listEl.querySelectorAll('.file-change-row')) {
          row.classList.remove('selected');
        }
      }
    }

    async function runGitAction(fn, { okMessage = '', refreshTree = false } = {}) {
      setActionStatus('执行中…');
      try {
        const res = await fn();
        if (okMessage) setActionStatus(okMessage, 'ok');
        else setActionStatus('');
        await refreshProjectChanges();
        if (refreshTree && typeof onAfterWorkspaceMutate === 'function') {
          await onAfterWorkspaceMutate();
        }
        return res;
      } catch (err) {
        const msg = String(err?.message || err || '操作失败').replace(/^Error:\s*/i, '');
        setActionStatus(msg, 'err');
        return null;
      }
    }

    function renderBranchHeaderAndPopover(data) {
      const branchLabelEl = el('diff-branch');
      const branchBtnEl = el('diff-branch-btn');
      const aheadBadge = el('diff-ahead-badge');
      const popoverEl = el('branch-popover');

      if (branchLabelEl) {
        branchLabelEl.textContent = data?.isGit ? `⎇ ${data.branch || 'HEAD'}` : '非 Git 目录';
      }
      if (branchBtnEl) {
        branchBtnEl.disabled = !data?.isGit;
      }
      if (aheadBadge) {
        if (data?.isGit && data.hasRemote && (data.ahead > 0 || data.behind > 0)) {
          const parts = [];
          if (data.ahead > 0) parts.push(`↑${data.ahead}`);
          if (data.behind > 0) parts.push(`↓${data.behind}`);
          aheadBadge.textContent = parts.join(' ');
          aheadBadge.title = `相对远端 ${data.remoteName || 'origin'}: 超前 ${data.ahead || 0} / 落后 ${data.behind || 0}`;
          aheadBadge.classList.remove('hidden');
        } else {
          aheadBadge.textContent = '';
          aheadBadge.classList.add('hidden');
        }
      }

      if (!popoverEl) return;
      if (!data?.isGit || !branchPopoverOpen) {
        popoverEl.classList.add('hidden');
        return;
      }

      const branches = Array.isArray(data.branches) ? data.branches : [];
      const current = String(data.branch || '').trim();

      const header = document.createElement('div');
      header.className = 'branch-popover-head';
      header.textContent = '切换或新建本地分支';

      const list = document.createElement('div');
      list.className = 'branch-popover-list';
      if (!branches.length) {
        const empty = document.createElement('div');
        empty.className = 'diff-empty';
        empty.textContent = '暂无本地分支记录';
        list.append(empty);
      } else {
        for (const name of branches) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'branch-option' + (name === current ? ' is-current' : '');
          const mark = document.createElement('span');
          mark.className = 'branch-check';
          mark.textContent = name === current ? '✓' : '';
          const txt = document.createElement('span');
          txt.className = 'branch-name';
          txt.textContent = name;
          btn.append(mark, txt);
          btn.onclick = async () => {
            branchPopoverOpen = false;
            renderBranchHeaderAndPopover(lastData);
            if (name === current) return;
            await runGitAction(
              () => desktop.switchProjectBranch({ branch: name, create: false }),
              { okMessage: `✓ 已切换至分支 ${name}`, refreshTree: true },
            );
          };
          list.append(btn);
        }
      }

      const createRow = document.createElement('div');
      createRow.className = 'branch-create-row';
      const input = document.createElement('input');
      input.id = 'branch-new-input';
      input.type = 'text';
      input.placeholder = '输入新分支名，如 feat/ui';
      const createBtn = document.createElement('button');
      createBtn.id = 'branch-create-btn';
      createBtn.type = 'button';
      createBtn.className = 'text-btn accent';
      createBtn.textContent = '创建并切换';

      const doCreate = async () => {
        const name = input.value.trim();
        if (!name) return;
        branchPopoverOpen = false;
        renderBranchHeaderAndPopover(lastData);
        await runGitAction(
          () => desktop.switchProjectBranch({ branch: name, create: true }),
          { okMessage: `✓ 已创建并切换至 ${name}`, refreshTree: true },
        );
      };
      createBtn.onclick = () => void doCreate();
      input.onkeydown = e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void doCreate();
        } else if (e.key === 'Escape') {
          branchPopoverOpen = false;
          renderBranchHeaderAndPopover(lastData);
        }
      };

      createRow.append(input, createBtn);
      popoverEl.replaceChildren(header, list, createRow);
      popoverEl.classList.remove('hidden');
    }

    function buildFileRow(file, scope) {
      const isSelected = Boolean(
        selectedFile
        && selectedFile.path === file.path
        && (!selectedFile.scope || selectedFile.scope === scope),
      );
      const rowKey = `${scope}:${file.path}`;
      const isConfirmingDiscard = scope === 'unstaged' && pendingDiscardKey === rowKey;

      const wrap = document.createElement('div');
      wrap.className = 'git-file-item';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-change-row' + (isSelected ? ' selected' : '');
      btn.dataset.path = file.path;
      btn.dataset.scope = scope;

      const statusText = scope === 'staged'
        ? (file.indexStatus || file.status || 'M')
        : (file.worktreeStatus || file.status || 'M');
      const st = document.createElement('span');
      st.className = `file-status ${statusText === '?' ? '?' : statusText}`;
      st.textContent = statusText;

      const parts = file.path.split('/');
      const name = parts.pop();
      const dir = parts.join('/');

      const pWrap = document.createElement('span');
      pWrap.className = 'file-path-wrap';
      const nEl = document.createElement('span');
      nEl.className = 'file-name';
      nEl.textContent = name;
      pWrap.append(nEl);
      if (dir) {
        const dEl = document.createElement('span');
        dEl.className = 'file-dir';
        dEl.textContent = dir;
        pWrap.append(dEl);
      }

      const addCount = scope === 'staged'
        ? (file.stagedAdditions ?? file.additions ?? 0)
        : (file.unstagedAdditions ?? file.additions ?? 0);
      const delCount = scope === 'staged'
        ? (file.stagedDeletions ?? file.deletions ?? 0)
        : (file.unstagedDeletions ?? file.deletions ?? 0);

      const fStat = document.createElement('span');
      fStat.className = 'file-stat';
      if (addCount > 0) {
        const a = document.createElement('span');
        a.className = 'stat-add';
        a.textContent = `+${addCount}`;
        fStat.append(a);
      }
      if (delCount > 0) {
        const d = document.createElement('span');
        d.className = 'stat-del';
        d.textContent = `-${delCount}`;
        fStat.append(d);
      }

      btn.append(st, pWrap, fStat);
      btn.onclick = () => void openFileDiff(file.path, btn, scope);

      const actions = document.createElement('div');
      actions.className = 'git-file-actions';

      if (scope === 'staged') {
        const unstageBtn = document.createElement('button');
        unstageBtn.type = 'button';
        unstageBtn.className = 'git-mini-btn';
        unstageBtn.title = '取消暂存该文件';
        unstageBtn.append(createSvgIcon([{ d: 'M3 8h10' }]));
        unstageBtn.onclick = e => {
          e.stopPropagation();
          void runGitAction(
            () => desktop.unstageProjectFiles({ paths: [file.path] }),
            { okMessage: `已取消暂存 ${name}` },
          );
        };
        actions.append(unstageBtn);
      } else {
        const stageBtn = document.createElement('button');
        stageBtn.type = 'button';
        stageBtn.className = 'git-mini-btn';
        stageBtn.title = '暂存该文件';
        stageBtn.append(createSvgIcon([{ d: 'M8 3v10M3 8h10' }]));
        stageBtn.onclick = e => {
          e.stopPropagation();
          pendingDiscardKey = '';
          void runGitAction(
            () => desktop.stageProjectFiles({ paths: [file.path] }),
            { okMessage: `已暂存 ${name}` },
          );
        };

        const discardBtn = document.createElement('button');
        discardBtn.type = 'button';
        discardBtn.className = 'git-mini-btn danger';
        discardBtn.title = file.status === '?' ? '删除未跟踪文件' : '丢弃工作区修改';
        discardBtn.append(createSvgIcon([
          { d: 'M4.5 3.5 2 6l2.5 2.5' },
          { d: 'M2.5 6H9a3.5 3.5 0 1 1 0 7H6' },
        ]));
        discardBtn.onclick = e => {
          e.stopPropagation();
          pendingDiscardKey = rowKey;
          renderFilesList(lastData);
        };

        actions.append(stageBtn, discardBtn);
      }

      wrap.append(btn, actions);

      if (isConfirmingDiscard) {
        const confirmBar = document.createElement('div');
        confirmBar.className = 'git-discard-confirm';
        const tip = document.createElement('span');
        tip.textContent = file.status === '?' ? '确认删除该新文件？不可恢复' : '确认丢弃工作区修改？不可恢复';
        const yesBtn = document.createElement('button');
        yesBtn.type = 'button';
        yesBtn.className = 'text-btn danger';
        yesBtn.textContent = '确认丢弃';
        yesBtn.onclick = async () => {
          pendingDiscardKey = '';
          if (selectedFile?.path === file.path && selectedFile?.scope === 'unstaged') {
            clearSelection();
          }
          await runGitAction(
            () => desktop.discardProjectFile(file.path),
            { okMessage: `已还原 ${name}`, refreshTree: true },
          );
        };
        const noBtn = document.createElement('button');
        noBtn.type = 'button';
        noBtn.className = 'text-btn';
        noBtn.textContent = '取消';
        noBtn.onclick = () => {
          pendingDiscardKey = '';
          renderFilesList(lastData);
        };
        confirmBar.append(tip, yesBtn, noBtn);
        wrap.append(confirmBar);
      }

      return wrap;
    }

    function renderGroupSection({ title, scope, files, batchLabel, onBatch }) {
      const sec = document.createElement('div');
      sec.className = 'git-group-section';

      const head = document.createElement('div');
      head.className = 'git-group-head';
      const left = document.createElement('span');
      left.className = 'git-group-title';
      left.textContent = `${title} (${files.length})`;

      const batchBtn = document.createElement('button');
      batchBtn.type = 'button';
      batchBtn.className = 'text-btn';
      batchBtn.textContent = batchLabel;
      batchBtn.onclick = () => void onBatch();

      head.append(left, batchBtn);
      sec.append(head);

      const items = document.createElement('div');
      items.className = 'git-group-items';
      for (const file of files) {
        items.append(buildFileRow(file, scope));
      }
      sec.append(items);
      return sec;
    }

    function renderFilesList(data) {
      const listEl = el('changed-files-list');
      if (!listEl) return;

      if (!data?.isGit) {
        const msg = document.createElement('div');
        msg.className = 'diff-empty';
        msg.textContent = '当前目录不是 Git 仓库，切换至 Git 项目即可使用变更审查与提交工作台。';
        listEl.replaceChildren(msg);
        return;
      }

      const files = Array.isArray(data.files) ? data.files : [];
      if (!files.length) {
        const msg = document.createElement('div');
        msg.className = 'diff-empty';
        msg.textContent = '当前工作区干净，暂无文件变更。';
        listEl.replaceChildren(msg);
        return;
      }

      const hasSplitFlags = files.some(f => typeof f.staged === 'boolean' || typeof f.unstaged === 'boolean');
      const stagedFiles = hasSplitFlags ? files.filter(f => f.staged) : [];
      const unstagedFiles = hasSplitFlags ? files.filter(f => f.unstaged || !f.staged) : files;

      const sections = [];
      if (stagedFiles.length > 0) {
        sections.push(renderGroupSection({
          title: '已暂存变更',
          scope: 'staged',
          files: stagedFiles,
          batchLabel: '全部取消暂存',
          onBatch: () => runGitAction(
            () => desktop.unstageProjectFiles({ all: true }),
            { okMessage: '已取消全部暂存' },
          ),
        }));
      }
      if (unstagedFiles.length > 0) {
        sections.push(renderGroupSection({
          title: '未暂存变更',
          scope: 'unstaged',
          files: unstagedFiles,
          batchLabel: '全部暂存',
          onBatch: () => runGitAction(
            () => desktop.stageProjectFiles({ all: true }),
            { okMessage: '✓ 已暂存全部变更' },
          ),
        }));
      }

      listEl.replaceChildren(...sections);
    }

    function syncCommitAndPushBox(data) {
      const box = el('git-commit-box');
      if (!box) return;
      box.classList.toggle('hidden', !data?.isGit);
      if (!data?.isGit) {
        pendingPushConfirm = false;
        return;
      }

      const files = Array.isArray(data.files) ? data.files : [];
      const hasSplitFlags = files.some(f => typeof f.staged === 'boolean');
      const stagedCount = typeof data.stagedCount === 'number'
        ? data.stagedCount
        : (hasSplitFlags ? files.filter(f => f.staged).length : 0);
      const unstagedCount = typeof data.unstagedCount === 'number'
        ? data.unstagedCount
        : (hasSplitFlags ? files.filter(f => f.unstaged).length : files.length);

      const msgEl = el('git-commit-msg');
      const genBtn = el('git-gen-msg-btn');
      const commitBtn = el('git-commit-btn');
      const pushBtn = el('git-push-btn');
      const pushConfirmRow = el('git-push-confirm-row');
      const pushConfirmLabel = el('git-push-confirm-label');

      const hasAnyChanges = files.length > 0;
      const msgText = String(msgEl?.value || '').trim();

      if (genBtn) genBtn.disabled = !hasAnyChanges;
      if (commitBtn) {
        commitBtn.textContent = stagedCount > 0
          ? `提交已暂存 (${stagedCount})`
          : (unstagedCount > 0 ? `暂存并提交 (${unstagedCount})` : '本地提交');
        commitBtn.disabled = !hasAnyChanges || !msgText;
      }

      if (pushBtn) {
        const canPush = Boolean(data.hasRemote);
        pushBtn.disabled = !canPush;
        if (!canPush) {
          pushBtn.textContent = '无远端仓库';
          pushBtn.title = '当前仓库未配置 remote，无法推送';
        } else if (data.ahead > 0) {
          pushBtn.textContent = `推送远端 (${data.ahead})`;
          pushBtn.title = `显式推送本地提交至 ${data.remoteName || 'origin'}/${data.branch}`;
        } else {
          pushBtn.textContent = '推送远端';
          pushBtn.title = `显式推送至 ${data.remoteName || 'origin'}/${data.branch}`;
        }
      }

      if (pushConfirmRow) {
        pushConfirmRow.classList.toggle('hidden', !pendingPushConfirm || !data.hasRemote);
      }
      if (pushConfirmLabel && data.hasRemote) {
        pushConfirmLabel.textContent = `确认将当前分支推送至 ${data.remoteName || 'origin'}/${data.branch}？`;
      }
    }

    function renderPrBox(prData, gitData) {
      const box = el('git-pr-box');
      const body = el('git-pr-body');
      const refreshBtn = el('git-pr-refresh-btn');
      if (!box || !body) return;

      const isGit = Boolean(gitData?.isGit);
      box.classList.toggle('hidden', !isGit);
      if (!isGit) {
        body.replaceChildren();
        return;
      }

      if (refreshBtn) refreshBtn.disabled = prLoading;

      const nodes = [];
      if (prLoading && !prData) {
        const loadingNote = document.createElement('div');
        loadingNote.className = 'pr-muted-note';
        loadingNote.textContent = '正在检测分支 PR 与 CI 状态…';
        nodes.push(loadingNote);
        body.replaceChildren(...nodes);
        return;
      }

      const data = prData || {
        isGit: true,
        branch: gitData?.branch,
        baseBranch: 'main',
        hasRemote: Boolean(gitData?.hasRemote),
        commitsAheadOfBase: 0,
        hasGh: false,
        pr: null,
        compareUrl: null,
        error: null,
      };

      if (data.error) {
        const errNote = document.createElement('div');
        errNote.className = 'pr-muted-note is-warn';
        errNote.textContent = data.error;
        nodes.push(errNote);
      }

      if (data.pr) {
        const pr = data.pr;
        const topRow = document.createElement('div');
        topRow.className = 'pr-card-top';

        const statePill = document.createElement('span');
        const stLower = String(pr.state || 'OPEN').toLowerCase();
        statePill.className = `pr-state-pill ${pr.isDraft ? 'is-draft' : (stLower === 'merged' ? 'is-merged' : (stLower === 'closed' ? 'is-closed' : 'is-open'))}`;
        statePill.textContent = pr.isDraft ? '草稿 PR' : (pr.state || 'OPEN');

        const titleEl = document.createElement('strong');
        titleEl.className = 'pr-card-title';
        titleEl.textContent = `#${pr.number} ${pr.title}`;
        topRow.append(statePill, titleEl);
        nodes.push(topRow);

        const branchLine = document.createElement('div');
        branchLine.className = 'pr-branch-meta';
        branchLine.textContent = `${pr.baseRefName || data.baseBranch} ← ${pr.headRefName || data.branch}`;
        if (pr.reviewDecision) {
          const revMap = { APPROVED: '已批准', CHANGES_REQUESTED: '需修改', REVIEW_REQUIRED: '待评审' };
          const revBadge = document.createElement('span');
          revBadge.className = 'pr-review-pill';
          revBadge.textContent = revMap[pr.reviewDecision] || pr.reviewDecision;
          branchLine.append(revBadge);
        }
        nodes.push(branchLine);

        const summaryRow = document.createElement('div');
        summaryRow.className = 'pr-checks-summary';
        const totalChecks = (pr.checks || []).length;
        if (totalChecks === 0) {
          const emptyChk = document.createElement('span');
          emptyChk.className = 'pr-muted-note';
          emptyChk.textContent = '暂无远端 CI 检查记录';
          summaryRow.append(emptyChk);
        } else {
          if (pr.passingChecksCount > 0) {
            const p = document.createElement('span');
            p.className = 'pr-check-pill is-pass';
            p.textContent = `✓ ${pr.passingChecksCount} 通过`;
            summaryRow.append(p);
          }
          if (pr.failedChecksCount > 0) {
            const f = document.createElement('span');
            f.className = 'pr-check-pill is-fail';
            f.textContent = `✕ ${pr.failedChecksCount} 失败`;
            summaryRow.append(f);
          }
          if (pr.pendingChecksCount > 0) {
            const pend = document.createElement('span');
            pend.className = 'pr-check-pill is-pending';
            pend.textContent = `⏳ ${pr.pendingChecksCount} 进行中`;
            summaryRow.append(pend);
          }
        }
        nodes.push(summaryRow);

        if (totalChecks > 0) {
          const list = document.createElement('div');
          list.className = 'pr-check-list';
          for (const chk of pr.checks.slice(0, 8)) {
            const row = document.createElement('div');
            row.className = 'pr-check-row';
            const badge = document.createElement('span');
            const cls = chk.state === 'PASS' ? 'is-pass' : (chk.state === 'FAIL' ? 'is-fail' : 'is-pending');
            badge.className = `pr-check-badge ${cls}`;
            badge.textContent = chk.state === 'PASS' ? '通过' : (chk.state === 'FAIL' ? '失败' : '运行中');
            const nameEl = document.createElement('span');
            nameEl.className = 'pr-check-name';
            nameEl.textContent = chk.workflow ? `${chk.workflow} / ${chk.name}` : chk.name;
            row.append(badge, nameEl);
            if (chk.link && typeof desktop.openExternalUrl === 'function') {
              const linkBtn = document.createElement('button');
              linkBtn.type = 'button';
              linkBtn.className = 'text-btn';
              linkBtn.textContent = '日志';
              linkBtn.onclick = () => void desktop.openExternalUrl(chk.link).catch(() => {});
              row.append(linkBtn);
            }
            list.append(row);
          }
          nodes.push(list);
        }

        const actions = document.createElement('div');
        actions.className = 'pr-actions-row';
        if (pr.url && typeof desktop.openExternalUrl === 'function') {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'text-btn';
          openBtn.textContent = '浏览器打开 PR ↗';
          openBtn.onclick = () => void desktop.openExternalUrl(pr.url).catch(() => {});
          actions.append(openBtn);
        }
        if (pr.failedChecksCount > 0 && typeof onFixCiInComposer === 'function') {
          const fixBtn = document.createElement('button');
          fixBtn.type = 'button';
          fixBtn.className = 'text-btn accent';
          fixBtn.textContent = '让主 Agent 修复失败 CI';
          fixBtn.onclick = async () => {
            fixBtn.disabled = true;
            try {
              const logsRes = await desktop.getPrFailedCiLogs?.({ prNumber: pr.number });
              const logText = logsRes?.ok && logsRes.text ? logsRes.text : '';
              onFixCiInComposer({ pr, logText });
            } finally {
              fixBtn.disabled = false;
            }
          };
          actions.append(fixBtn);
        }
        nodes.push(actions);
        body.replaceChildren(...nodes);
        return;
      }

      // No PR yet for current branch
      if (!data.hasRemote) {
        const note = document.createElement('div');
        note.className = 'pr-muted-note';
        note.textContent = '当前仓库未配置 remote，添加远端后可发起 Pull Request。';
        nodes.push(note);
        body.replaceChildren(...nodes);
        return;
      }

      if (!data.branch || data.branch === 'HEAD' || data.branch === data.baseBranch) {
        const note = document.createElement('div');
        note.className = 'pr-muted-note';
        note.textContent = `当前处于基础分支 (${data.branch || 'HEAD'})，切换到特性分支后即可创建 PR。`;
        nodes.push(note);
        body.replaceChildren(...nodes);
        return;
      }

      const info = document.createElement('div');
      info.className = 'pr-branch-meta';
      info.textContent = `${data.baseBranch} ← ${data.branch} · 领先 ${data.commitsAheadOfBase || 0} 个提交`;
      nodes.push(info);

      if (!data.hasGh) {
        const hint = document.createElement('div');
        hint.className = 'pr-muted-note';
        hint.textContent = '未检测到 gh CLI，可直接填入标题并在浏览器发起 PR。';
        nodes.push(hint);
      }

      const titleInput = document.createElement('input');
      titleInput.id = 'git-pr-title-input';
      titleInput.type = 'text';
      titleInput.className = 'git-pr-input';
      titleInput.placeholder = '输入 PR 标题…';
      titleInput.value = `feat: ${data.branch}`;

      const bodyInput = document.createElement('textarea');
      bodyInput.id = 'git-pr-desc-input';
      bodyInput.className = 'git-pr-textarea';
      bodyInput.rows = 2;
      bodyInput.placeholder = 'PR 说明（可选）';

      const footRow = document.createElement('div');
      footRow.className = 'pr-actions-row';

      const draftLabel = document.createElement('label');
      draftLabel.className = 'pr-draft-label';
      const draftCheck = document.createElement('input');
      draftCheck.id = 'git-pr-draft-check';
      draftCheck.type = 'checkbox';
      draftLabel.append(draftCheck, document.createTextNode(' Draft'));

      const createBtn = document.createElement('button');
      createBtn.id = 'git-pr-create-btn';
      createBtn.type = 'button';
      createBtn.className = 'text-btn accent';
      createBtn.textContent = data.hasGh ? '创建 PR' : '在浏览器创建 PR ↗';
      createBtn.onclick = async () => {
        const title = titleInput.value.trim();
        if (!title) {
          setActionStatus('请先填写 PR 标题', 'err');
          titleInput.focus();
          return;
        }
        createBtn.disabled = true;
        try {
          const res = await desktop.createPullRequest?.({
            title,
            body: bodyInput.value.trim(),
            base: data.baseBranch,
            draft: draftCheck.checked,
          });
          if (res?.mode === 'compare_url' && res.url && typeof desktop.openExternalUrl === 'function') {
            await desktop.openExternalUrl(res.url);
            setActionStatus(res.message || '已在浏览器打开 PR 发起页', 'ok');
          } else if (res?.ok && res.url) {
            setActionStatus(`✓ 已创建 PR：${res.url}`, 'ok');
            lastPrData = res.status || (await desktop.getPrStatus?.());
            renderPrBox(lastPrData, lastData);
          } else if (res?.error) {
            setActionStatus(res.error, 'err');
          }
        } catch (err) {
          setActionStatus(String(err?.message || '创建 PR 失败'), 'err');
        } finally {
          createBtn.disabled = false;
        }
      };

      footRow.append(draftLabel, createBtn);
      if (data.hasGh && data.compareUrl && typeof desktop.openExternalUrl === 'function') {
        const openCompareBtn = document.createElement('button');
        openCompareBtn.type = 'button';
        openCompareBtn.className = 'text-btn';
        openCompareBtn.textContent = '浏览器对比 ↗';
        openCompareBtn.onclick = () => void desktop.openExternalUrl(data.compareUrl).catch(() => {});
        footRow.append(openCompareBtn);
      }

      nodes.push(titleInput, bodyInput, footRow);
      body.replaceChildren(...nodes);
    }

    async function refreshPrWorkbench() {
      if (typeof desktop.getPrStatus !== 'function') return;
      prLoading = true;
      renderPrBox(lastPrData, lastData);
      try {
        lastPrData = await desktop.getPrStatus();
      } catch {
        lastPrData = null;
      } finally {
        prLoading = false;
        renderPrBox(lastPrData, lastData);
      }
    }

    async function refreshProjectWorktrees() {
      const box = el('project-worktrees-box');
      const listEl = el('project-worktrees-list');
      if (!box || !listEl || typeof desktop.listProjectWorktrees !== 'function') return;
      try {
        const res = await desktop.listProjectWorktrees();
        lastWorktreesData = res;
        const secondary = Array.isArray(res?.worktrees) ? res.worktrees.filter(w => !w.isMain) : [];
        if (!res?.isGit || !secondary.length) {
          pendingRemoveWorktreePath = '';
          listEl.replaceChildren();
          box.classList.add('hidden');
          return;
        }
        box.classList.remove('hidden');
        listEl.replaceChildren(...secondary.map(wt => {
          const row = document.createElement('div');
          row.className = 'wt-row';

          const main = document.createElement('div');
          main.className = 'wt-main';

          const head = document.createElement('div');
          head.className = 'wt-head';
          const branchEl = document.createElement('span');
          branchEl.className = 'wt-branch';
          branchEl.textContent = wt.branch || (wt.head ? `HEAD ${wt.head.slice(0, 7)}` : 'detached');
          head.append(branchEl);

          if (wt.isOrcaManaged) {
            const tag = document.createElement('span');
            tag.className = 'wt-badge';
            tag.textContent = 'Orca';
            head.append(tag);
          }
          const stateBadge = document.createElement('span');
          stateBadge.className = 'wt-badge ' + (wt.dirtyCount > 0 ? 'is-dirty' : (wt.exists ? 'is-clean' : ''));
          stateBadge.textContent = !wt.exists
            ? '目录缺失'
            : (wt.dirtyCount > 0 ? `${wt.dirtyCount} 项未提交` : '干净');
          head.append(stateBadge);

          const pathEl = document.createElement('div');
          pathEl.className = 'wt-path';
          pathEl.textContent = wt.path;
          pathEl.title = wt.path;

          main.append(head, pathEl);

          const actions = document.createElement('div');
          actions.className = 'wt-actions';
          if (wt.exists && typeof onOpenWorktreeTerminal === 'function') {
            const termBtn = document.createElement('button');
            termBtn.type = 'button';
            termBtn.className = 'text-btn';
            termBtn.textContent = '终端';
            termBtn.title = `在 ${wt.path} 中打开终端`;
            termBtn.onclick = () => onOpenWorktreeTerminal(wt);
            actions.append(termBtn);
          }

          if (typeof desktop.removeProjectWorktree === 'function') {
            const confirming = pendingRemoveWorktreePath === wt.path;
            const rmBtn = document.createElement('button');
            rmBtn.type = 'button';
            rmBtn.className = 'text-btn danger';
            rmBtn.textContent = confirming ? '确认移除?' : '移除';
            rmBtn.title = wt.dirtyCount > 0
              ? '该 Worktree 有未提交改动，移除将清理其工作目录'
              : '移除该 Git Worktree 并清理引用';
            rmBtn.onclick = async () => {
              if (!confirming) {
                pendingRemoveWorktreePath = wt.path;
                renderWorktreesOnly(lastWorktreesData);
                return;
              }
              pendingRemoveWorktreePath = '';
              rmBtn.disabled = true;
              try {
                await desktop.removeProjectWorktree(wt.path);
                setActionStatus(`已移除 Worktree ${wt.branch || ''}`.trim(), 'ok');
                await refreshProjectChanges();
              } catch (err) {
                setActionStatus(String(err?.message || '移除 Worktree 失败').replace(/^Error:\s*/i, ''), 'err');
              } finally {
                rmBtn.disabled = false;
              }
            };
            actions.append(rmBtn);
          }

          row.append(main, actions);
          return row;
        }));
      } catch {
        box.classList.add('hidden');
      }
    }

    function renderWorktreesOnly(res) {
      const box = el('project-worktrees-box');
      const listEl = el('project-worktrees-list');
      if (!box || !listEl || !res) return;
      const secondary = Array.isArray(res?.worktrees) ? res.worktrees.filter(w => !w.isMain) : [];
      if (!res?.isGit || !secondary.length) {
        box.classList.add('hidden');
        listEl.replaceChildren();
        return;
      }
      // Re-run via cached state without duplicating DOM builders
      void refreshProjectWorktrees();
    }

    async function refreshProjectChanges() {
      try {
        const data = await desktop.projectChanges();
        lastData = data;
        const count = data?.files?.length || 0;

        renderBranchHeaderAndPopover(data);

        const countEl = el('changed-file-count');
        if (countEl) countEl.textContent = `${count} 个文件`;

        const badge = el('topbar-diff-count');
        if (badge) {
          badge.textContent = String(count);
          badge.classList.toggle('hidden', count === 0);
        }

        const statsWrap = el('diff-stats');
        if (statsWrap) {
          statsWrap.replaceChildren();
          if ((data?.totalAdditions || 0) > 0 || (data?.totalDeletions || 0) > 0) {
            const addSpan = document.createElement('span');
            addSpan.className = 'stat-add';
            addSpan.textContent = `+${data.totalAdditions}`;
            const delSpan = document.createElement('span');
            delSpan.className = 'stat-del';
            delSpan.textContent = `-${data.totalDeletions}`;
            statsWrap.append(addSpan, delSpan);
          }
        }

        renderFilesList(data);
        syncCommitAndPushBox(data);
        renderPrBox(lastPrData, data);
        if (data?.isGit) {
          void refreshPrWorkbench();
          void refreshProjectWorktrees();
        } else {
          const wtBox = el('project-worktrees-box');
          if (wtBox) wtBox.classList.add('hidden');
        }

        if (selectedFile?.path && data?.isGit) {
          const exists = (data.files || []).some(f => f.path === selectedFile.path);
          if (!exists && el('diff-viewer-box') && !el('diff-viewer-box').classList.contains('hidden')) {
            clearSelection();
          }
        }
      } catch {}
    }

    function wireDomEvents() {
      el('diff-viewer-copy')?.addEventListener('click', () => {
        copyToClipboard(lastDiffText, el('diff-viewer-copy'));
      });
      el('diff-viewer-close')?.addEventListener('click', () => clearSelection());

      el('diff-send-review-btn')?.addEventListener('click', () => {
        if (!reviewComments.length) return;
        const snapshot = reviewComments.slice();
        reviewComments = [];
        activeCommentEditor = null;
        syncReviewBar();
        if (lastDiffText) renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
        onSendReviewComments?.(snapshot);
      });
      el('diff-clear-review-btn')?.addEventListener('click', () => {
        reviewComments = [];
        activeCommentEditor = null;
        syncReviewBar();
        if (lastDiffText) renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
      });
      el('refresh-worktrees-btn')?.addEventListener('click', () => {
        pendingRemoveWorktreePath = '';
        void refreshProjectWorktrees();
      });

      el('diff-mode-unified')?.addEventListener('click', () => {
        saveDiffMode('unified');
        renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
      });
      el('diff-mode-split')?.addEventListener('click', () => {
        saveDiffMode('split');
        renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
      });

      el('diff-branch-btn')?.addEventListener('click', e => {
        e.stopPropagation();
        if (!lastData?.isGit) return;
        branchPopoverOpen = !branchPopoverOpen;
        renderBranchHeaderAndPopover(lastData);
        if (branchPopoverOpen) {
          setTimeout(() => el('branch-new-input')?.focus(), 20);
        }
      });

      document.addEventListener('click', e => {
        if (!branchPopoverOpen) return;
        const pop = el('branch-popover');
        const btn = el('diff-branch-btn');
        if (pop?.contains(e.target) || btn?.contains(e.target)) return;
        branchPopoverOpen = false;
        renderBranchHeaderAndPopover(lastData);
      });

      el('git-commit-msg')?.addEventListener('input', () => {
        syncCommitAndPushBox(lastData);
      });

      el('git-gen-msg-btn')?.addEventListener('click', async () => {
        const btn = el('git-gen-msg-btn');
        if (btn) btn.disabled = true;
        try {
          const stagedCount = Number(lastData?.stagedCount || 0);
          const res = await desktop.generateCommitMessage({ onlyStaged: stagedCount > 0 });
          const msgEl = el('git-commit-msg');
          if (msgEl && res?.message) {
            msgEl.value = res.message;
            msgEl.focus();
            syncCommitAndPushBox(lastData);
          }
        } catch (err) {
          setActionStatus(String(err?.message || '生成说明失败'), 'err');
        } finally {
          syncCommitAndPushBox(lastData);
        }
      });

      el('git-commit-btn')?.addEventListener('click', async () => {
        const msgEl = el('git-commit-msg');
        const message = String(msgEl?.value || '').trim();
        if (!message) return;
        const stagedCount = Number(lastData?.stagedCount || 0);
        const res = await runGitAction(
          () => desktop.commitProjectChanges({
            message,
            stageAllIfEmpty: stagedCount === 0,
          }),
          {
            okMessage: '✓ 已完成本地提交',
            refreshTree: true,
          },
        );
        if (res?.ok && msgEl) {
          msgEl.value = '';
          clearSelection();
          syncCommitAndPushBox(lastData);
        }
      });

      el('git-push-btn')?.addEventListener('click', () => {
        if (!lastData?.hasRemote) return;
        pendingPushConfirm = !pendingPushConfirm;
        syncCommitAndPushBox(lastData);
      });

      el('git-push-cancel-btn')?.addEventListener('click', () => {
        pendingPushConfirm = false;
        syncCommitAndPushBox(lastData);
      });

      el('git-push-confirm-btn')?.addEventListener('click', async () => {
        pendingPushConfirm = false;
        syncCommitAndPushBox(lastData);
        const btn = el('git-push-confirm-btn');
        if (btn) btn.disabled = true;
        try {
          const res = await runGitAction(
            () => desktop.pushProjectBranch(),
            { okMessage: `✓ 已推送至远端 ${lastData?.remoteName || 'origin'}/${lastData?.branch || ''}` },
          );
          if (res?.ok && res.branch) {
            setActionStatus(`✓ 已推送 ${res.remote || 'origin'}/${res.branch}`, 'ok');
          }
        } finally {
          if (btn) btn.disabled = false;
        }
      });

      el('git-pr-refresh-btn')?.addEventListener('click', () => {
        void refreshPrWorkbench();
      });
    }

    wireDomEvents();

    return {
      refreshProjectChanges,
      refreshProjectWorktrees,
      refreshPrWorkbench,
      renderUnifiedDiff,
      openFileDiff,
      clearSelection,
      getDiffMode: () => diffMode,
      setDiffMode: mode => {
        saveDiffMode(mode);
        if (lastDiffText) renderUnifiedDiff(lastDiffTitle, lastDiffText, lastDiffMeta);
      },
      getLastDiffText: () => lastDiffText,
      getLastChangesCount: () => Number(lastData?.files?.length || 0),
      closeBranchPopover: () => {
        branchPopoverOpen = false;
        renderBranchHeaderAndPopover(lastData);
      },
    };
  }

  root.createGitWorkbench = createGitWorkbench;
})(globalThis);
