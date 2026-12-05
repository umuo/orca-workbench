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

  function createGitWorkbench({
    el,
    desktop,
    copyToClipboard,
    renderHighlightedLines,
    onAfterWorkspaceMutate,
  }) {
    let lastData = null;
    let selectedFile = null; // { path, scope }
    let lastDiffTitle = '';
    let lastDiffText = '';
    let diffMode = readSavedDiffMode();
    let pendingDiscardKey = '';
    let pendingPushConfirm = false;
    let branchPopoverOpen = false;
    let statusTimer = null;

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

    function buildUnifiedBlockRows(block, filePath) {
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
        const tr = document.createElement('tr');
        tr.className = 'diff-hunk-row';
        const td = document.createElement('td');
        td.colSpan = 3;
        td.textContent = block.header;
        tr.append(td);
        rows.push(tr);
      }

      for (const entry of parsedLines) {
        const tr = document.createElement('tr');
        tr.className = `diff-row is-${entry.type}`;

        const tdOld = document.createElement('td');
        tdOld.className = 'diff-ln';
        tdOld.textContent = entry.oldNumber ? String(entry.oldNumber) : '';

        const tdNew = document.createElement('td');
        tdNew.className = 'diff-ln';
        tdNew.textContent = entry.newNumber ? String(entry.newNumber) : '';

        const tdCode = document.createElement('td');
        tdCode.className = 'diff-code';
        const nodes = entry.type === 'delete'
          ? oldHighlighted[entry.oldIdx]
          : newHighlighted[entry.newIdx];
        appendHighlightedContent(tdCode, entry.sign, nodes);

        tr.append(tdOld, tdNew, tdCode);
        rows.push(tr);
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

    function buildSplitBlockRows(block, filePath) {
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
        const tr = document.createElement('tr');
        tr.className = 'diff-hunk-row';
        const td = document.createElement('td');
        td.colSpan = 4;
        td.textContent = block.header;
        tr.append(td);
        rows.push(tr);
      }

      for (const pair of pairSplitBlockLines(normalized)) {
        const tr = document.createElement('tr');
        tr.className = 'diff-row-split';

        const tdOldLn = document.createElement('td');
        tdOldLn.className = 'diff-ln' + (pair.left ? ` is-${pair.left.type}` : ' is-pad');
        tdOldLn.textContent = pair.left?.oldNumber ? String(pair.left.oldNumber) : '';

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
        tdNewLn.textContent = pair.right?.newNumber ? String(pair.right.newNumber) : '';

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

    function renderUnifiedDiff(title, diffText) {
      lastDiffTitle = title || '';
      lastDiffText = diffText || '';
      const pathEl = el('diff-viewer-path');
      const bodyEl = el('diff-viewer-body');
      const boxEl = el('diff-viewer-box');
      if (!pathEl || !bodyEl || !boxEl) return;

      pathEl.textContent = lastDiffTitle;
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

      const frag = document.createDocumentFragment();
      for (const file of parsedFiles) {
        const fileName = file.newName && file.newName !== '/dev/null'
          ? file.newName
          : (file.oldName || lastDiffTitle);
        if (parsedFiles.length > 1) {
          const banner = document.createElement('div');
          banner.className = 'diff-file-banner';
          banner.textContent = fileName;
          frag.append(banner);
        }
        const table = document.createElement('table');
        table.className = `diff-table ${diffMode === 'split' ? 'is-split' : 'is-unified'}`;
        const tbody = document.createElement('tbody');
        for (const block of file.blocks) {
          const blockRows = diffMode === 'split'
            ? buildSplitBlockRows(block, fileName)
            : buildUnifiedBlockRows(block, fileName);
          for (const row of blockRows) tbody.append(row);
        }
        table.append(tbody);
        frag.append(table);
      }

      bodyEl.replaceChildren(frag);
      boxEl.classList.remove('hidden');
    }

    async function openFileDiff(filePath, rowEl, scope = null) {
      const resolvedScope = scope || rowEl?.dataset?.scope || null;
      selectedFile = { path: filePath, scope: resolvedScope };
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
        const scopeLabel = resolvedScope === 'staged' ? ' [已暂存]' : '';
        renderUnifiedDiff(`${res?.path || filePath}${scopeLabel}`, res?.diff || '');
      } catch {
        renderUnifiedDiff(filePath, '读取差异失败');
      }
    }

    function clearSelection() {
      selectedFile = null;
      lastDiffTitle = '';
      lastDiffText = '';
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

      el('diff-mode-unified')?.addEventListener('click', () => {
        saveDiffMode('unified');
        renderUnifiedDiff(lastDiffTitle, lastDiffText);
      });
      el('diff-mode-split')?.addEventListener('click', () => {
        saveDiffMode('split');
        renderUnifiedDiff(lastDiffTitle, lastDiffText);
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
    }

    wireDomEvents();

    return {
      refreshProjectChanges,
      renderUnifiedDiff,
      openFileDiff,
      clearSelection,
      getDiffMode: () => diffMode,
      setDiffMode: mode => {
        saveDiffMode(mode);
        if (lastDiffText) renderUnifiedDiff(lastDiffTitle, lastDiffText);
      },
      getLastDiffText: () => lastDiffText,
      closeBranchPopover: () => {
        branchPopoverOpen = false;
        renderBranchHeaderAndPopover(lastData);
      },
    };
  }

  root.createGitWorkbench = createGitWorkbench;
})(globalThis);
