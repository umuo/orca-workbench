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
    let pendingPushContext = null; // { projectRoot, branch, remoteName }
    let branchPopoverOpen = false;
    let statusTimer = null;
    let reviewComments = [];
    let activeCommentEditor = null;
    let diffRequestSeq = 0;
    let changesRequestSeq = 0;
    let prRequestSeq = 0;
    let worktreesRequestSeq = 0;
    let genMsgRequestSeq = 0;
    let workbenchEpoch = 0;
    let projectSwitchEpoch = 0;
    let projectRootInitialized = false;
    let currentProjectRoot = '';
    let lastFilesDataSig = '';
    let lastFilesRenderSig = '';
    let lastDiffRenderSig = '';
    let lastWorktreesRenderSig = '';
    let lastPrRenderSig = '';
    let lastActionStatusTone = '';
    const drawerUserOpen = new Map(); // drawerKey -> boolean
    const MAX_PROJECT_CACHE = 50;
    const commitMsgByProject = new Map(); // projectRoot -> string
    const reviewCommentsByProject = new Map(); // projectRoot -> Array<comment>

    function setBoundedMapEntry(map, key, value) {
      if (!key) return;
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > MAX_PROJECT_CACHE) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
      }
    }

    function persistCurrentCommitDraft(projectKey = currentProjectRoot) {
      if (!projectKey) return;
      const msgEl = el('git-commit-msg');
      const val = msgEl ? String(msgEl.value || '') : '';
      if (val.trim()) setBoundedMapEntry(commitMsgByProject, projectKey, val);
      else commitMsgByProject.delete(projectKey);
    }

    function persistCurrentReviewComments(projectKey = currentProjectRoot) {
      if (!projectKey) return;
      if (reviewComments.length) {
        setBoundedMapEntry(reviewCommentsByProject, projectKey, reviewComments.map(c => ({ ...c })));
      } else {
        reviewCommentsByProject.delete(projectKey);
      }
    }

    function isPendingPushContextValid(data) {
      if (!pendingPushConfirm || !pendingPushContext) return false;
      if (!data?.isGit || !data?.hasRemote) return false;
      const remoteName = data.remoteName || 'origin';
      return (
        pendingPushContext.projectRoot === currentProjectRoot
        && pendingPushContext.branch === (data.branch || '')
        && pendingPushContext.remoteName === remoteName
      );
    }

    function revokePushConfirm() {
      pendingPushConfirm = false;
      pendingPushContext = null;
    }

    function setProjectRoot(nextProjectRoot) {
      const nextKey = typeof nextProjectRoot === 'string' ? nextProjectRoot.trim().replace(/\/+$/, '') : '';
      if (!projectRootInitialized) {
        projectRootInitialized = true;
        currentProjectRoot = nextKey;
        persistCurrentCommitDraft(nextKey);
        persistCurrentReviewComments(nextKey);
        return;
      }
      if (nextKey === currentProjectRoot) return;

      // Save outgoing project's commit draft and review comments before switching
      if (currentProjectRoot) {
        persistCurrentCommitDraft(currentProjectRoot);
        persistCurrentReviewComments(currentProjectRoot);
      }

      // Advance epoch & invalidate every in-flight async request and transient risk confirmation
      currentProjectRoot = nextKey;
      projectSwitchEpoch += 1;
      workbenchEpoch += 1;
      diffRequestSeq += 1;
      changesRequestSeq += 1;
      prRequestSeq += 1;
      worktreesRequestSeq += 1;
      genMsgRequestSeq += 1;

      pendingDiscardKey = '';
      pendingHunkDiscardKey = '';
      pendingRemoveWorktreePath = '';
      revokePushConfirm();
      branchPopoverOpen = false;

      lastData = null;
      lastPrData = null;
      lastWorktreesData = null;
      prLoading = false;
      lastFilesDataSig = '';
      lastFilesRenderSig = '';
      lastDiffRenderSig = '';
      lastWorktreesRenderSig = '';
      lastPrRenderSig = '';

      // Restore incoming project's isolated state (never carry over outgoing project data)
      const savedComments = nextKey ? reviewCommentsByProject.get(nextKey) : null;
      reviewComments = Array.isArray(savedComments) ? savedComments.map(c => ({ ...c })) : [];
      const msgEl = el('git-commit-msg');
      if (msgEl) {
        msgEl.value = (nextKey && commitMsgByProject.get(nextKey)) || '';
      }

      clearSelection();
      setActionStatus('');
      syncReviewBar();

      // Immediately clear stale list/actions/PR/worktree DOM so outgoing project cannot be clicked before new data loads
      const pop = el('branch-popover');
      if (pop) pop.classList.add('hidden');
      const listEl = el('changed-files-list');
      if (listEl) {
        const loading = document.createElement('div');
        loading.className = 'diff-empty';
        loading.textContent = nextKey ? '正在读取工作区变更…' : '当前目录不是 Git 仓库，切换至 Git 项目即可使用变更审查与提交工作台。';
        listEl.replaceChildren(loading);
      }
      const wtBox = el('project-worktrees-box');
      const wtList = el('project-worktrees-list');
      if (wtBox) wtBox.classList.add('hidden');
      if (wtList && wtList.childNodes.length) wtList.replaceChildren();
      const prBody = el('git-pr-body');
      if (prBody && prBody.childNodes.length) prBody.replaceChildren();
      const pushConfirmRow = el('git-push-confirm-row');
      if (pushConfirmRow) pushConfirmRow.classList.add('hidden');
      const pushConfirmBtn = el('git-push-confirm-btn');
      if (pushConfirmBtn) pushConfirmBtn.disabled = false;
      const branchBtn = el('diff-branch-btn');
      if (branchBtn) {
        branchBtn.classList.remove('hidden');
        branchBtn.disabled = true;
      }
      const branchLabel = el('diff-branch');
      if (branchLabel) {
        branchLabel.textContent = nextKey ? '读取中…' : '非 Git 目录';
      }
      const aheadBadge = el('diff-ahead-badge');
      if (aheadBadge) {
        aheadBadge.textContent = '';
        aheadBadge.classList.add('hidden');
      }
      const commitBtn = el('git-commit-btn');
      if (commitBtn) commitBtn.disabled = true;
      const pushBtn = el('git-push-btn');
      if (pushBtn) pushBtn.disabled = true;
      const genBtn = el('git-gen-msg-btn');
      if (genBtn) genBtn.disabled = true;
      const prRefreshBtn = el('git-pr-refresh-btn');
      if (prRefreshBtn) prRefreshBtn.disabled = false;
    }

    function normalizeStatusMeta(rawStatus) {
      const code = String(rawStatus || 'M').trim().toUpperCase();
      if (code === 'A') return { code: 'A', cls: 'A', badge: '增', label: '新增 (A)' };
      if (code === 'D') return { code: 'D', cls: 'D', badge: '删', label: '已删除 (D)' };
      if (code === 'R' || code === 'C') return { code: 'R', cls: 'R', badge: '移', label: '重命名 (R)' };
      if (code === '?' || code === 'U') return { code: 'U', cls: 'U', badge: '新', label: '未跟踪 (?)' };
      return { code: 'M', cls: 'M', badge: '改', label: '已修改 (M)' };
    }

    function syncDrawerElement(boxId, toggleId, pillId, { drawerKey, autoOpen = false, summaryText = '', pillTone = '' } = {}) {
      const box = el(boxId);
      const toggle = el(toggleId);
      const pill = el(pillId);
      if (!box) return;
      const userPref = drawerUserOpen.get(drawerKey);
      const isOpen = autoOpen ? true : Boolean(userPref);
      box.classList.toggle('is-collapsed', !isOpen);
      if (toggle) toggle.setAttribute('aria-expanded', String(isOpen));
      if (pill) {
        if (summaryText) {
          if (pill.textContent !== summaryText) pill.textContent = summaryText;
          const nextCls = `changes-drawer-pill${pillTone ? ` is-${pillTone}` : ''}`;
          if (pill.className !== nextCls) pill.className = nextCls;
        } else if (!pill.classList.contains('hidden')) {
          pill.textContent = '';
          pill.className = 'changes-drawer-pill hidden';
        }
      }
    }

    function toggleDrawer(drawerKey, boxId, toggleId) {
      const box = el(boxId);
      const toggle = el(toggleId);
      if (!box) return;
      const nextOpen = box.classList.contains('is-collapsed');
      drawerUserOpen.set(drawerKey, nextOpen);
      box.classList.toggle('is-collapsed', !nextOpen);
      if (toggle) toggle.setAttribute('aria-expanded', String(nextOpen));
    }

    function syncRunWorktreesDrawer() {
      const wsList = el('ws-list');
      if (!wsList) return;
      const cards = [...wsList.children];
      const count = cards.length;
      const hasRisk = cards.some(node => {
        const txt = String(node.textContent || '');
        return /FAILED|CONFLICT|冲突|失败/i.test(txt) || Boolean(node.querySelector('.danger, .is-failed, .is-conflict'));
      });
      syncDrawerElement('run-worktrees-box', 'run-worktrees-toggle', 'run-worktrees-summary-pill', {
        drawerKey: 'run-worktrees',
        autoOpen: hasRisk,
        summaryText: count > 0 ? (hasRisk ? `${count} · 需核查` : `${count}`) : '',
        pillTone: hasRisk ? 'danger' : '',
      });
    }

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
      const sameEditor = activeCommentEditor
        && activeCommentEditor.filePath === filePath
        && Number(activeCommentEditor.lineNumber) === lineNumber
        && activeCommentEditor.side === (side === 'old' ? 'old' : 'new');
      activeCommentEditor = {
        filePath,
        lineNumber,
        side: side === 'old' ? 'old' : 'new',
        draftText: sameEditor ? (activeCommentEditor.draftText || '') : '',
      };
      renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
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
      if (activeCommentEditor && typeof activeCommentEditor.draftText === 'string') {
        ta.value = activeCommentEditor.draftText;
      }
      ta.addEventListener('input', () => {
        if (activeCommentEditor) {
          activeCommentEditor.draftText = ta.value;
        }
      });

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
        renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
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
        persistCurrentReviewComments();
        activeCommentEditor = null;
        syncReviewBar();
        renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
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
          persistCurrentReviewComments();
          syncReviewBar();
          renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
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
      if (!lastDiffMeta.isWorkingTree || !lastDiffMeta.filePath) return;
      const targetFile = lastDiffMeta.filePath;
      const targetScope = lastDiffMeta.scope || 'unstaged';
      const targetTitle = lastDiffTitle;
      const targetMeta = { ...lastDiffMeta };
      const actionDiscardKey = `${targetFile}:${targetScope}:${hunkIndex}`;
      const reqSeq = diffRequestSeq;
      const reqEpoch = workbenchEpoch;
      setActionStatus('执行中…');
      try {
        const res = await desktop.applyProjectHunk({
          filePath: targetFile,
          scope: targetScope,
          hunkIndex,
          action,
        });
        if (reqEpoch !== workbenchEpoch) return;
        if (pendingHunkDiscardKey === actionDiscardKey) {
          pendingHunkDiscardKey = '';
        }
        const okMsg = action === 'stage'
          ? '✓ 已暂存代码块'
          : action === 'unstage'
            ? '已取消暂存代码块'
            : '✓ 已撤销代码块修改';
        const stillSameTarget = (
          reqSeq === diffRequestSeq
          && reqEpoch === workbenchEpoch
          && selectedFile?.path === targetFile
          && (!selectedFile?.scope || selectedFile.scope === targetScope)
        );
        if (stillSameTarget) {
          setActionStatus(okMsg, 'ok');
        }
        await refreshProjectChanges();
        const stillSameAfterRefresh = (
          reqSeq === diffRequestSeq
          && reqEpoch === workbenchEpoch
          && selectedFile?.path === targetFile
          && (!selectedFile?.scope || selectedFile.scope === targetScope)
        );
        if (stillSameAfterRefresh) {
          if (res?.diff && String(res.diff).trim()) {
            renderUnifiedDiffInternal(targetTitle, res.diff, targetMeta, { preserveViewport: true });
          } else {
            clearSelection();
          }
        }
        if (action === 'discard' && reqEpoch === workbenchEpoch && typeof onAfterWorkspaceMutate === 'function') {
          await onAfterWorkspaceMutate();
        }
      } catch (err) {
        if (reqEpoch !== workbenchEpoch) return;
        const stillSameOnError = (
          reqSeq === diffRequestSeq
          && selectedFile?.path === targetFile
          && (!selectedFile?.scope || selectedFile.scope === targetScope)
        );
        if (!stillSameOnError) return;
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
              renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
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
      lastActionStatusTone = text ? tone : '';
      box.textContent = text || '';
      box.className = 'git-action-status' + (tone ? ` is-${tone}` : '');
      box.classList.toggle('hidden', !text);
      if (text && tone === 'err' && lastData?.isGit) {
        syncCommitAndPushBox(lastData);
      }
      if (text && tone === 'ok') {
        statusTimer = setTimeout(() => {
          if (box.textContent === text) {
            box.textContent = '';
            lastActionStatusTone = '';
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

    function syncDiffViewerHeader(title, meta) {
      const pathEl = el('diff-viewer-path');
      const scopeEl = el('diff-viewer-scope');
      const copyBtn = el('diff-viewer-copy');
      if (pathEl) {
        const cleanPath = String(meta?.filePath || title || '').replace(/\s+\[已暂存\]$/, '');
        if (pathEl.textContent !== (title || '')) pathEl.textContent = title || '';
        const fullTitle = meta?.scope === 'staged'
          ? `${cleanPath}（已暂存差异）`
          : (meta?.scope === 'unstaged' ? `${cleanPath}（未暂存差异）` : cleanPath);
        if (pathEl.title !== fullTitle) pathEl.title = fullTitle;
      }
      if (scopeEl) {
        if (meta?.isWorkingTree && meta?.scope === 'staged') {
          scopeEl.textContent = '已暂存';
          scopeEl.className = 'diff-viewer-scope is-staged';
        } else if (meta?.isWorkingTree && meta?.scope === 'unstaged') {
          scopeEl.textContent = meta?.isUntracked ? '未跟踪' : '未暂存';
          scopeEl.className = 'diff-viewer-scope is-unstaged';
        } else {
          scopeEl.textContent = '';
          scopeEl.className = 'diff-viewer-scope hidden';
        }
      }
      if (copyBtn) {
        copyBtn.disabled = !String(lastDiffText || '').trim();
      }
    }

    function renderUnifiedDiffInternal(title, diffText, meta = null, { preserveViewport = false, force = false } = {}) {
      const nextMeta = (meta && typeof meta === 'object')
        ? {
          isWorkingTree: Boolean(meta.isWorkingTree),
          filePath: meta.filePath || '',
          scope: meta.scope || null,
          isUntracked: Boolean(meta.isUntracked),
        }
        : { isWorkingTree: false, filePath: '', scope: null, isUntracked: false };

      const boxEl = el('diff-viewer-box');
      const bodyEl = el('diff-viewer-body');
      const paneEl = el('ins-changes');
      if (!boxEl || !bodyEl) return;

      const prevScrollTop = preserveViewport ? bodyEl.scrollTop : 0;
      const prevScrollLeft = preserveViewport ? bodyEl.scrollLeft : 0;
      const activeInput = bodyEl.querySelector('.diff-comment-input');
      const hadInputFocus = Boolean(activeInput && document.activeElement === activeInput);
      const prevSelStart = hadInputFocus ? activeInput.selectionStart : null;
      const prevSelEnd = hadInputFocus ? activeInput.selectionEnd : null;
      if (activeInput && activeCommentEditor) {
        activeCommentEditor.draftText = activeInput.value;
      }

      const nextTitle = title || '';
      const nextText = diffText || '';
      const commentsForFile = reviewComments.filter(c => !nextMeta.filePath || c.filePath === nextMeta.filePath);
      const renderSig = JSON.stringify([
        nextTitle,
        nextText,
        nextMeta.isWorkingTree,
        nextMeta.filePath,
        nextMeta.scope,
        nextMeta.isUntracked,
        diffMode,
        pendingHunkDiscardKey,
        commentsForFile.map(c => [c.id, c.lineNumber, c.side, c.text]),
        activeCommentEditor ? [activeCommentEditor.filePath, activeCommentEditor.lineNumber, activeCommentEditor.side] : null,
      ]);

      lastDiffTitle = nextTitle;
      lastDiffText = nextText;
      lastDiffMeta = nextMeta;

      syncDiffViewerHeader(lastDiffTitle, lastDiffMeta);
      syncReviewBar();

      if (!force && renderSig === lastDiffRenderSig && !boxEl.classList.contains('hidden') && bodyEl.childNodes.length > 0) {
        if (paneEl) paneEl.classList.add('has-open-diff');
        return;
      }
      lastDiffRenderSig = renderSig;

      const trimmed = lastDiffText.trim();
      if (!trimmed) {
        syncDiffModeButtons(false);
        const empty = document.createElement('div');
        empty.className = 'diff-empty';
        empty.textContent = '暂无可展示的文本差异';
        bodyEl.replaceChildren(empty);
        boxEl.classList.remove('hidden');
        if (paneEl) paneEl.classList.add('has-open-diff');
        return;
      }

      const parsedFiles = extractParsedDiffFiles(lastDiffText);
      syncDiffModeButtons(parsedFiles.length > 0);
      if (!parsedFiles.length) {
        renderPlainDiffFallback(bodyEl, lastDiffText);
        boxEl.classList.remove('hidden');
        if (paneEl) paneEl.classList.add('has-open-diff');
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
          banner.title = fileName;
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
      if (paneEl) paneEl.classList.add('has-open-diff');

      if (preserveViewport) {
        bodyEl.scrollTop = prevScrollTop;
        bodyEl.scrollLeft = prevScrollLeft;
      } else {
        bodyEl.scrollTop = 0;
        bodyEl.scrollLeft = 0;
      }
      if (hadInputFocus) {
        const nextInput = bodyEl.querySelector('.diff-comment-input');
        if (nextInput) {
          nextInput.focus({ preventScroll: true });
          if (prevSelStart !== null && prevSelEnd !== null) {
            try { nextInput.setSelectionRange(prevSelStart, prevSelEnd); } catch {}
          }
        }
      }
    }

    function renderUnifiedDiff(title, diffText, meta = null) {
      // External callers (e.g. Run artifact diff) supersede any in-flight working-tree file diff request
      if (!meta || !meta.isWorkingTree) {
        diffRequestSeq += 1;
        selectedFile = null;
        syncSelectedRowHighlight();
      }
      renderUnifiedDiffInternal(title, diffText, meta, { preserveViewport: false });
    }

    function syncSelectedRowHighlight() {
      const listEl = el('changed-files-list');
      if (!listEl) return;
      for (const node of listEl.querySelectorAll('.file-change-row')) {
        const isMatch = Boolean(
          selectedFile
          && node.dataset.path === selectedFile.path
          && (!selectedFile.scope || node.dataset.scope === selectedFile.scope),
        );
        node.classList.toggle('selected', isMatch);
        if (isMatch) node.setAttribute('aria-current', 'true');
        else node.removeAttribute('aria-current');
      }
    }

    function renderDiffLoadingState(filePath, scope) {
      const boxEl = el('diff-viewer-box');
      const bodyEl = el('diff-viewer-body');
      const paneEl = el('ins-changes');
      if (!boxEl || !bodyEl) return;
      const scopeLabel = scope === 'staged' ? ' [已暂存]' : '';
      lastDiffTitle = `${filePath}${scopeLabel}`;
      lastDiffText = '';
      lastDiffMeta = { isWorkingTree: false, filePath: '', scope: null, isUntracked: false };
      lastDiffRenderSig = '';
      syncDiffViewerHeader(lastDiffTitle, { isWorkingTree: true, filePath, scope, isUntracked: false });
      syncDiffModeButtons(false);
      syncReviewBar();
      const loading = document.createElement('div');
      loading.className = 'diff-empty diff-loading';
      loading.textContent = `正在读取 ${filePath} 差异…`;
      bodyEl.replaceChildren(loading);
      boxEl.classList.remove('hidden');
      if (paneEl) paneEl.classList.add('has-open-diff');
    }

    async function openFileDiff(filePath, rowEl, scope = null) {
      const resolvedScope = scope || rowEl?.dataset?.scope || null;
      const isSameActive = Boolean(
        lastDiffMeta.isWorkingTree
        && lastDiffMeta.filePath === filePath
        && lastDiffMeta.scope === resolvedScope
        && lastDiffText,
      );
      selectedFile = { path: filePath, scope: resolvedScope };
      const reqSeq = ++diffRequestSeq;
      const reqEpoch = workbenchEpoch;
      if (!isSameActive) {
        pendingHunkDiscardKey = '';
        activeCommentEditor = null;
        renderDiffLoadingState(filePath, resolvedScope);
      }
      syncSelectedRowHighlight();

      try {
        const opts = resolvedScope ? { scope: resolvedScope } : undefined;
        const res = await desktop.projectFileDiff(filePath, opts);
        if (
          reqSeq !== diffRequestSeq
          || reqEpoch !== workbenchEpoch
          || !selectedFile
          || selectedFile.path !== filePath
          || selectedFile.scope !== resolvedScope
        ) {
          return;
        }
        const resolvedPath = res?.path || filePath;
        const fileEntry = (lastData?.files || []).find(f => f.path === resolvedPath);
        const isUntracked = Boolean(fileEntry && (fileEntry.status === 'U' || fileEntry.status === '?'));
        const scopeLabel = resolvedScope === 'staged' ? ' [已暂存]' : '';
        renderUnifiedDiffInternal(`${resolvedPath}${scopeLabel}`, res?.diff || '', {
          isWorkingTree: true,
          filePath: resolvedPath,
          scope: resolvedScope,
          isUntracked,
        }, { preserveViewport: isSameActive });
      } catch (err) {
        if (
          reqSeq !== diffRequestSeq
          || reqEpoch !== workbenchEpoch
          || !selectedFile
          || selectedFile.path !== filePath
          || selectedFile.scope !== resolvedScope
        ) {
          return;
        }
        const reason = String(err?.message || '').replace(/^Error:\s*/i, '').trim();
        const scopeLabel = resolvedScope === 'staged' ? ' [已暂存]' : '';
        renderUnifiedDiffInternal(
          `${filePath}${scopeLabel}`,
          reason ? `读取差异失败：${reason}` : '读取差异失败',
          { isWorkingTree: false, filePath: '', scope: null, isUntracked: false },
          { preserveViewport: false, force: true },
        );
      }
    }

    function clearSelection() {
      diffRequestSeq += 1;
      selectedFile = null;
      lastDiffTitle = '';
      lastDiffText = '';
      lastDiffMeta = { isWorkingTree: false, filePath: '', scope: null, isUntracked: false };
      lastDiffRenderSig = '';
      pendingHunkDiscardKey = '';
      activeCommentEditor = null;
      const box = el('diff-viewer-box');
      if (box) box.classList.add('hidden');
      const body = el('diff-viewer-body');
      if (body && body.childNodes.length) body.replaceChildren();
      const titleEl = el('diff-viewer-path');
      if (titleEl) {
        titleEl.textContent = '';
        titleEl.title = '';
      }
      const scopeEl = el('diff-viewer-scope');
      if (scopeEl) {
        scopeEl.textContent = '';
        scopeEl.className = 'diff-viewer-scope hidden';
      }
      const paneEl = el('ins-changes');
      if (paneEl) paneEl.classList.remove('has-open-diff');
      syncSelectedRowHighlight();
    }

    async function runGitAction(fn, { okMessage = '', refreshTree = false } = {}) {
      const reqEpoch = workbenchEpoch;
      const reqProjectEpoch = projectSwitchEpoch;
      setActionStatus('执行中…');
      try {
        const res = await fn();
        if (reqEpoch !== workbenchEpoch || reqProjectEpoch !== projectSwitchEpoch) return null;
        if (okMessage) setActionStatus(okMessage, 'ok');
        else setActionStatus('');
        await refreshProjectChanges();
        if (reqProjectEpoch !== projectSwitchEpoch) return null;
        if (refreshTree && typeof onAfterWorkspaceMutate === 'function') {
          await onAfterWorkspaceMutate();
        }
        return res;
      } catch (err) {
        if (reqEpoch !== workbenchEpoch || reqProjectEpoch !== projectSwitchEpoch) return null;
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
        const branchText = data?.isGit ? (data.branch || 'HEAD') : '非 Git 目录';
        if (branchLabelEl.textContent !== branchText) branchLabelEl.textContent = branchText;
      }
      if (branchBtnEl) {
        branchBtnEl.classList.remove('hidden');
        branchBtnEl.disabled = !data?.isGit;
        const btnTitle = data?.isGit
          ? `当前分支：${data.branch || 'HEAD'}（点击切换或新建分支）`
          : '当前目录不是 Git 仓库';
        if (branchBtnEl.title !== btnTitle) branchBtnEl.title = btnTitle;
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

    function buildFileRow(file, scope, dualScopePaths) {
      const isSelected = Boolean(
        selectedFile
        && selectedFile.path === file.path
        && (!selectedFile.scope || selectedFile.scope === scope),
      );
      const rowKey = `${scope}:${file.path}`;
      const isConfirmingDiscard = scope === 'unstaged' && pendingDiscardKey === rowKey;
      const isDualScope = Boolean(dualScopePaths && dualScopePaths.has(file.path));

      const wrap = document.createElement('div');
      wrap.className = `git-file-item is-scope-${scope}`;
      wrap.dataset.rowKey = rowKey;

      const statusText = scope === 'staged'
        ? (file.indexStatus || file.status || 'M')
        : (file.worktreeStatus || file.status || 'M');
      const statusMeta = normalizeStatusMeta(statusText);
      const scopeLabel = scope === 'staged' ? '已暂存' : '未暂存';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `file-change-row status-${statusMeta.cls.toLowerCase()}` + (isSelected ? ' selected' : '');
      btn.dataset.path = file.path;
      btn.dataset.scope = scope;
      btn.dataset.statusCode = statusMeta.code;
      btn.title = `${scopeLabel} · ${statusMeta.label} · ${file.path}`;
      if (isSelected) btn.setAttribute('aria-current', 'true');

      const st = document.createElement('span');
      st.className = `file-status ${statusMeta.cls}`;
      st.dataset.statusCode = statusMeta.code;
      st.textContent = statusMeta.badge;
      st.title = statusMeta.label;
      st.setAttribute('aria-label', statusMeta.label);

      const parts = file.path.split('/');
      const name = parts.pop();
      const dir = parts.join('/');

      const pWrap = document.createElement('span');
      pWrap.className = 'file-path-wrap';
      const nameLine = document.createElement('span');
      nameLine.className = 'file-name-line';
      const nEl = document.createElement('span');
      nEl.className = 'file-name';
      nEl.textContent = name;
      nameLine.append(nEl);
      if (isDualScope) {
        const scopeTag = document.createElement('span');
        scopeTag.className = `file-scope-tag is-${scope}`;
        scopeTag.textContent = scope === 'staged' ? '暂存' : '工作区';
        nameLine.append(scopeTag);
      }
      pWrap.append(nameLine);
      if (dir) {
        const dEl = document.createElement('span');
        dEl.className = 'file-dir';
        dEl.textContent = dir;
        dEl.title = file.path;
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
        unstageBtn.dataset.fileAction = 'unstage';
        unstageBtn.title = `取消暂存 ${name}`;
        unstageBtn.setAttribute('aria-label', `取消暂存 ${name}`);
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
        stageBtn.dataset.fileAction = 'stage';
        stageBtn.title = `暂存 ${name}`;
        stageBtn.setAttribute('aria-label', `暂存 ${name}`);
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
        discardBtn.dataset.fileAction = 'discard';
        discardBtn.title = file.status === '?' ? `删除未跟踪文件 ${name}` : `丢弃工作区修改 ${name}`;
        discardBtn.setAttribute('aria-label', discardBtn.title);
        discardBtn.append(createSvgIcon([
          { d: 'M4.5 3.5 2 6l2.5 2.5' },
          { d: 'M2.5 6H9a3.5 3.5 0 1 1 0 7H6' },
        ]));
        discardBtn.onclick = e => {
          e.stopPropagation();
          pendingDiscardKey = rowKey;
          renderFilesList(lastData, { force: true });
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
          const reqEpoch = workbenchEpoch;
          if (pendingDiscardKey === rowKey) pendingDiscardKey = '';
          if (selectedFile?.path === file.path && selectedFile?.scope === 'unstaged') {
            clearSelection();
          }
          await runGitAction(
            () => desktop.discardProjectFile(file.path),
            { okMessage: `已还原 ${name}`, refreshTree: true },
          );
          if (reqEpoch !== workbenchEpoch) return;
        };
        const noBtn = document.createElement('button');
        noBtn.type = 'button';
        noBtn.className = 'text-btn';
        noBtn.textContent = '取消';
        noBtn.onclick = () => {
          if (pendingDiscardKey === rowKey) pendingDiscardKey = '';
          renderFilesList(lastData, { force: true });
        };
        confirmBar.append(tip, yesBtn, noBtn);
        wrap.append(confirmBar);
      }

      return wrap;
    }

    function renderGroupSection({ title, scope, files, batchLabel, onBatch, dualScopePaths }) {
      const sec = document.createElement('div');
      sec.className = `git-group-section is-scope-${scope}`;
      sec.dataset.scope = scope;

      const head = document.createElement('div');
      head.className = 'git-group-head';
      const left = document.createElement('span');
      left.className = 'git-group-title';
      const marker = document.createElement('span');
      marker.className = `git-group-marker is-${scope}`;
      marker.setAttribute('aria-hidden', 'true');
      const labelEl = document.createElement('span');
      labelEl.textContent = `${title} (${files.length})`;
      left.append(marker, labelEl);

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
        items.append(buildFileRow(file, scope, dualScopePaths));
      }
      sec.append(items);
      return sec;
    }

    function computeFilesDataSig(data) {
      if (!data?.isGit) return 'non-git';
      const files = Array.isArray(data.files) ? data.files : [];
      return JSON.stringify(files.map(f => [
        f.path,
        f.status,
        f.indexStatus,
        f.worktreeStatus,
        Boolean(f.staged),
        Boolean(f.unstaged),
        f.stagedAdditions ?? f.additions ?? 0,
        f.stagedDeletions ?? f.deletions ?? 0,
        f.unstagedAdditions ?? f.additions ?? 0,
        f.unstagedDeletions ?? f.deletions ?? 0,
      ]));
    }

    function captureFilesListFocus(listEl) {
      const active = document.activeElement;
      if (!active || !listEl || !listEl.contains(active)) return null;
      const item = active.closest('.git-file-item');
      if (item?.dataset?.rowKey) {
        const action = active.dataset?.fileAction || (active.classList.contains('file-change-row') ? 'row' : '');
        return { kind: 'item', rowKey: item.dataset.rowKey, action };
      }
      const sec = active.closest('.git-group-section');
      if (sec?.dataset?.scope && active.tagName === 'BUTTON') {
        return { kind: 'batch', scope: sec.dataset.scope };
      }
      return null;
    }

    function restoreFilesListFocus(listEl, snap) {
      if (!snap || !listEl) return;
      let target = null;
      if (snap.kind === 'item') {
        const item = [...listEl.querySelectorAll('.git-file-item')].find(n => n.dataset.rowKey === snap.rowKey);
        if (item) {
          target = snap.action === 'row'
            ? item.querySelector('.file-change-row')
            : item.querySelector(`[data-file-action="${snap.action}"]`);
        }
      } else if (snap.kind === 'batch') {
        const sec = [...listEl.querySelectorAll('.git-group-section')].find(n => n.dataset.scope === snap.scope);
        target = sec?.querySelector('.git-group-head button') || null;
      }
      if (target) {
        try { target.focus({ preventScroll: true }); } catch {}
      }
    }

    function renderFilesList(data, { force = false } = {}) {
      const listEl = el('changed-files-list');
      if (!listEl) return;

      if (pendingDiscardKey) {
        const filesCheck = data?.isGit && Array.isArray(data.files) ? data.files : [];
        const hasSplit = filesCheck.some(f => typeof f.staged === 'boolean' || typeof f.unstaged === 'boolean');
        const stillExists = filesCheck.some(f => (
          `unstaged:${f.path}` === pendingDiscardKey && (!hasSplit || f.unstaged || !f.staged)
        ));
        if (!stillExists) pendingDiscardKey = '';
      }

      const dataSig = computeFilesDataSig(data);
      const renderSig = `${dataSig}|discard:${pendingDiscardKey}`;

      if (!force && renderSig === lastFilesRenderSig && listEl.childNodes.length > 0) {
        // Identical data refresh: preserve DOM nodes, focus, and scrollTop completely
        syncSelectedRowHighlight();
        return;
      }

      const prevScrollTop = listEl.scrollTop;
      const focusSnap = captureFilesListFocus(listEl);
      lastFilesDataSig = dataSig;
      lastFilesRenderSig = renderSig;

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
      const stagedSet = new Set(stagedFiles.map(f => f.path));
      const dualScopePaths = new Set(unstagedFiles.filter(f => stagedSet.has(f.path)).map(f => f.path));

      const sections = [];
      if (stagedFiles.length > 0) {
        sections.push(renderGroupSection({
          title: '已暂存变更',
          scope: 'staged',
          files: stagedFiles,
          batchLabel: '全部取消暂存',
          dualScopePaths,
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
          dualScopePaths,
          onBatch: () => runGitAction(
            () => desktop.stageProjectFiles({ all: true }),
            { okMessage: '✓ 已暂存全部变更' },
          ),
        }));
      }

      listEl.replaceChildren(...sections);
      listEl.scrollTop = prevScrollTop;
      restoreFilesListFocus(listEl, focusSnap);
    }

    function syncCommitAndPushBox(data) {
      const box = el('git-commit-box');
      if (!box) return;
      box.classList.toggle('hidden', !data?.isGit);
      if (!data?.isGit) {
        revokePushConfirm();
        return;
      }

      if (pendingPushConfirm && !isPendingPushContextValid(data)) {
        revokePushConfirm();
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

      const summaryParts = [];
      if (stagedCount > 0) summaryParts.push(`已暂存 ${stagedCount}`);
      else if (unstagedCount > 0) summaryParts.push(`待提交 ${unstagedCount}`);
      if (data.hasRemote && data.ahead > 0) summaryParts.push(`↑${data.ahead}`);
      const autoOpenCommit = Boolean(
        (pendingPushConfirm && data.hasRemote)
        || msgText.length > 0
        || lastActionStatusTone === 'err',
      );
      syncDrawerElement('git-commit-box', 'git-commit-toggle', 'git-commit-summary-pill', {
        drawerKey: 'commit',
        autoOpen: autoOpenCommit,
        summaryText: pendingPushConfirm && data.hasRemote ? '待确认推送' : summaryParts.join(' · '),
        pillTone: pendingPushConfirm && data.hasRemote ? 'warn' : '',
      });
    }

    function renderPrBox(prData, gitData) {
      const box = el('git-pr-box');
      const body = el('git-pr-body');
      const refreshBtn = el('git-pr-refresh-btn');
      if (!box || !body) return;

      const isGit = Boolean(gitData?.isGit);
      box.classList.toggle('hidden', !isGit);
      if (!isGit) {
        lastPrRenderSig = '';
        body.replaceChildren();
        return;
      }

      if (refreshBtn) refreshBtn.disabled = prLoading;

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

      const prHasFailure = Boolean(data.pr && data.pr.failedChecksCount > 0);
      const prNeedsReviewAction = Boolean(data.pr && ['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(data.pr.reviewDecision));
      const prHasWarn = Boolean(data.error || prNeedsReviewAction);
      let prSummaryText = '';
      let prSummaryTone = '';
      if (prLoading && !prData) {
        prSummaryText = '检测中';
      } else if (data.pr) {
        prSummaryText = prHasFailure
          ? `#${data.pr.number} · ${data.pr.failedChecksCount} 失败`
          : (prNeedsReviewAction
            ? `#${data.pr.number} · ${data.pr.reviewDecision === 'CHANGES_REQUESTED' ? '需修改' : '待评审'}`
            : `#${data.pr.number} ${data.pr.isDraft ? '草稿' : (data.pr.state || 'OPEN')}`);
        prSummaryTone = prHasFailure ? 'danger' : (prNeedsReviewAction ? 'warn' : '');
      } else if (data.error) {
        prSummaryText = '检查异常';
        prSummaryTone = 'warn';
      } else if (!data.hasRemote) {
        prSummaryText = '无远端';
      } else if (data.branch && data.branch !== 'HEAD' && data.branch !== data.baseBranch) {
        prSummaryText = data.commitsAheadOfBase > 0 ? `领先 ${data.commitsAheadOfBase} 提交` : '可发起 PR';
      } else {
        prSummaryText = data.branch || '基础分支';
      }

      syncDrawerElement('git-pr-box', 'git-pr-toggle', 'git-pr-summary-pill', {
        drawerKey: 'pr',
        autoOpen: prHasFailure || prHasWarn,
        summaryText: prSummaryText,
        pillTone: prSummaryTone,
      });

      const prSig = JSON.stringify([
        prLoading && !prData,
        data.branch || '',
        data.baseBranch || '',
        Boolean(data.hasRemote),
        Boolean(data.hasGh),
        Number(data.commitsAheadOfBase || 0),
        data.compareUrl || '',
        data.error || '',
        data.pr ? [
          data.pr.number,
          data.pr.title,
          data.pr.state,
          Boolean(data.pr.isDraft),
          data.pr.reviewDecision || '',
          data.pr.passingChecksCount || 0,
          data.pr.failedChecksCount || 0,
          data.pr.pendingChecksCount || 0,
          (data.pr.checks || []).map(c => [c.name, c.state, c.workflow || '', c.link || '']),
        ] : null,
      ]);
      if (prSig === lastPrRenderSig && body.childNodes.length > 0) {
        return;
      }
      lastPrRenderSig = prSig;

      const nodes = [];
      if (prLoading && !prData) {
        const loadingNote = document.createElement('div');
        loadingNote.className = 'pr-muted-note';
        loadingNote.textContent = '正在检测分支 PR 与 CI 状态…';
        nodes.push(loadingNote);
        body.replaceChildren(...nodes);
        return;
      }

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
            const reqEpoch = workbenchEpoch;
            fixBtn.disabled = true;
            try {
              const logsRes = await desktop.getPrFailedCiLogs?.({ prNumber: pr.number });
              if (reqEpoch !== workbenchEpoch) return;
              const logText = logsRes?.ok && logsRes.text ? logsRes.text : '';
              onFixCiInComposer({ pr, logText });
            } finally {
              if (reqEpoch === workbenchEpoch) fixBtn.disabled = false;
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
        const reqEpoch = workbenchEpoch;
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
          if (reqEpoch !== workbenchEpoch) return;
          if (res?.mode === 'compare_url' && res.url && typeof desktop.openExternalUrl === 'function') {
            await desktop.openExternalUrl(res.url);
            if (reqEpoch !== workbenchEpoch) return;
            setActionStatus(res.message || '已在浏览器打开 PR 发起页', 'ok');
          } else if (res?.ok && res.url) {
            setActionStatus(`✓ 已创建 PR：${res.url}`, 'ok');
            const freshStatus = res.status || (await desktop.getPrStatus?.());
            if (reqEpoch !== workbenchEpoch) return;
            lastPrData = freshStatus;
            renderPrBox(lastPrData, lastData);
          } else if (res?.error) {
            setActionStatus(res.error, 'err');
          }
        } catch (err) {
          if (reqEpoch !== workbenchEpoch) return;
          setActionStatus(String(err?.message || '创建 PR 失败'), 'err');
        } finally {
          if (reqEpoch === workbenchEpoch) createBtn.disabled = false;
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
      const reqSeq = ++prRequestSeq;
      const reqEpoch = workbenchEpoch;
      prLoading = true;
      renderPrBox(lastPrData, lastData);
      try {
        const res = await desktop.getPrStatus();
        if (reqSeq !== prRequestSeq || reqEpoch !== workbenchEpoch) return;
        lastPrData = res;
      } catch {
        if (reqSeq !== prRequestSeq || reqEpoch !== workbenchEpoch) return;
        lastPrData = null;
      } finally {
        if (reqSeq !== prRequestSeq || reqEpoch !== workbenchEpoch) return;
        prLoading = false;
        renderPrBox(lastPrData, lastData);
      }
    }

    function renderWorktreesList(res, { force = false } = {}) {
      const box = el('project-worktrees-box');
      const listEl = el('project-worktrees-list');
      if (!box || !listEl) return;
      const secondary = Array.isArray(res?.worktrees) ? res.worktrees.filter(w => !w.isMain) : [];
      if (!res?.isGit || !secondary.length) {
        pendingRemoveWorktreePath = '';
        lastWorktreesRenderSig = '';
        listEl.replaceChildren();
        box.classList.add('hidden');
        return;
      }
      if (pendingRemoveWorktreePath && !secondary.some(w => w.path === pendingRemoveWorktreePath)) {
        pendingRemoveWorktreePath = '';
      }
      box.classList.remove('hidden');
      const dirtyCount = secondary.filter(w => w.dirtyCount > 0 || !w.exists).length;
      syncDrawerElement('project-worktrees-box', 'project-worktrees-toggle', 'project-worktrees-summary-pill', {
        drawerKey: 'project-worktrees',
        autoOpen: Boolean(pendingRemoveWorktreePath),
        summaryText: dirtyCount > 0 ? `${secondary.length} 个 · ${dirtyCount} 需关注` : `${secondary.length} 个`,
        pillTone: dirtyCount > 0 ? 'warn' : '',
      });

      const wtSig = JSON.stringify([
        pendingRemoveWorktreePath,
        secondary.map(w => [w.path, w.branch || '', w.head || '', Boolean(w.isOrcaManaged), Boolean(w.exists), Number(w.dirtyCount || 0)]),
      ]);
      if (!force && wtSig === lastWorktreesRenderSig && listEl.childNodes.length > 0) {
        return;
      }
      lastWorktreesRenderSig = wtSig;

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
        branchEl.title = branchEl.textContent;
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
              renderWorktreesList(lastWorktreesData, { force: true });
              return;
            }
            const reqEpoch = workbenchEpoch;
            if (pendingRemoveWorktreePath === wt.path) pendingRemoveWorktreePath = '';
            rmBtn.disabled = true;
            try {
              await desktop.removeProjectWorktree(wt.path);
              if (reqEpoch !== workbenchEpoch) return;
              setActionStatus(`已移除 Worktree ${wt.branch || ''}`.trim(), 'ok');
              await refreshProjectChanges();
            } catch (err) {
              if (reqEpoch !== workbenchEpoch) return;
              setActionStatus(String(err?.message || '移除 Worktree 失败').replace(/^Error:\s*/i, ''), 'err');
            } finally {
              if (reqEpoch === workbenchEpoch) rmBtn.disabled = false;
            }
          };
          actions.append(rmBtn);
        }

        row.append(main, actions);
        return row;
      }));
    }

    async function refreshProjectWorktrees() {
      const box = el('project-worktrees-box');
      const listEl = el('project-worktrees-list');
      if (!box || !listEl || typeof desktop.listProjectWorktrees !== 'function') return;
      const reqSeq = ++worktreesRequestSeq;
      const reqEpoch = workbenchEpoch;
      try {
        const res = await desktop.listProjectWorktrees();
        if (reqSeq !== worktreesRequestSeq || reqEpoch !== workbenchEpoch) return;
        lastWorktreesData = res;
        renderWorktreesList(res);
      } catch {
        if (reqSeq !== worktreesRequestSeq || reqEpoch !== workbenchEpoch) return;
        box.classList.add('hidden');
      }
    }

    async function refreshProjectChanges() {
      const reqSeq = ++changesRequestSeq;
      const reqEpoch = workbenchEpoch;
      prRequestSeq += 1;
      worktreesRequestSeq += 1;
      try {
        const data = await desktop.projectChanges();
        if (reqSeq !== changesRequestSeq || reqEpoch !== workbenchEpoch) return;

        const prevData = lastData;
        const switchedToNonGit = Boolean(prevData?.isGit && !data?.isGit);
        const prevBranch = prevData?.isGit ? String(prevData.branch || '').trim() : '';
        const nextBranch = data?.isGit ? String(data.branch || '').trim() : '';
        const branchChanged = Boolean(
          prevData?.isGit
          && data?.isGit
          && prevBranch
          && nextBranch
          && prevBranch !== nextBranch,
        );
        lastData = data;

        if (branchChanged) {
          workbenchEpoch += 1;
          prRequestSeq += 1;
          worktreesRequestSeq += 1;
          genMsgRequestSeq += 1;
          pendingDiscardKey = '';
          pendingHunkDiscardKey = '';
          pendingRemoveWorktreePath = '';
          revokePushConfirm();
          branchPopoverOpen = false;
          lastPrData = null;
          lastPrRenderSig = '';
          lastFilesDataSig = '';
          lastFilesRenderSig = '';
          lastWorktreesRenderSig = '';
          clearSelection();
          if (lastWorktreesData) {
            renderWorktreesList(lastWorktreesData, { force: true });
          }
        }

        const count = data?.files?.length || 0;

        renderBranchHeaderAndPopover(data);

        const countEl = el('changed-file-count');
        const nextCountText = `${count} 个文件`;
        if (countEl && countEl.textContent !== nextCountText) countEl.textContent = nextCountText;

        const badge = el('topbar-diff-count');
        if (badge) {
          const nextBadge = String(count);
          if (badge.textContent !== nextBadge) badge.textContent = nextBadge;
          badge.classList.toggle('hidden', count === 0);
        }

        const statsWrap = el('diff-stats');
        if (statsWrap) {
          const nextStatsSig = `${data?.totalAdditions || 0}:${data?.totalDeletions || 0}`;
          if (statsWrap.dataset.statsSig !== nextStatsSig) {
            statsWrap.dataset.statsSig = nextStatsSig;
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
        }

        if (!data?.isGit) {
          if (switchedToNonGit || selectedFile || (el('diff-viewer-box') && !el('diff-viewer-box').classList.contains('hidden'))) {
            workbenchEpoch += 1;
            clearSelection();
          }
          lastPrData = null;
          lastWorktreesData = null;
          lastPrRenderSig = '';
          lastWorktreesRenderSig = '';
          pendingDiscardKey = '';
          pendingHunkDiscardKey = '';
          revokePushConfirm();
          pendingRemoveWorktreePath = '';
        }

        renderFilesList(data);
        syncCommitAndPushBox(data);
        renderPrBox(lastPrData, data);
        syncRunWorktreesDrawer();
        if (data?.isGit) {
          void refreshPrWorkbench();
          void refreshProjectWorktrees();
        } else {
          const wtBox = el('project-worktrees-box');
          if (wtBox) wtBox.classList.add('hidden');
        }

        if (selectedFile?.path && data?.isGit) {
          const matchEntry = (data.files || []).find(f => f.path === selectedFile.path);
          const scopeStillExists = Boolean(matchEntry && (
            !selectedFile.scope
            || (selectedFile.scope === 'staged'
              ? Boolean(matchEntry.staged)
              : Boolean(matchEntry.unstaged || !matchEntry.staged))
          ));
          if (!scopeStillExists && el('diff-viewer-box') && !el('diff-viewer-box').classList.contains('hidden')) {
            clearSelection();
          }
        }
      } catch {
        if (reqSeq !== changesRequestSeq || reqEpoch !== workbenchEpoch) return;
      }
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
        persistCurrentReviewComments();
        activeCommentEditor = null;
        syncReviewBar();
        if (lastDiffText) renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
        onSendReviewComments?.(snapshot);
      });
      el('diff-clear-review-btn')?.addEventListener('click', () => {
        reviewComments = [];
        persistCurrentReviewComments();
        activeCommentEditor = null;
        syncReviewBar();
        if (lastDiffText) renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
      });
      el('refresh-worktrees-btn')?.addEventListener('click', () => {
        pendingRemoveWorktreePath = '';
        void refreshProjectWorktrees();
      });

      el('git-commit-toggle')?.addEventListener('click', () => toggleDrawer('commit', 'git-commit-box', 'git-commit-toggle'));
      el('git-pr-toggle')?.addEventListener('click', () => toggleDrawer('pr', 'git-pr-box', 'git-pr-toggle'));
      el('run-worktrees-toggle')?.addEventListener('click', () => toggleDrawer('run-worktrees', 'run-worktrees-box', 'run-worktrees-toggle'));
      el('project-worktrees-toggle')?.addEventListener('click', () => toggleDrawer('project-worktrees', 'project-worktrees-box', 'project-worktrees-toggle'));

      const wsListEl = el('ws-list');
      if (wsListEl && typeof MutationObserver === 'function') {
        const wsObserver = new MutationObserver(() => syncRunWorktreesDrawer());
        wsObserver.observe(wsListEl, { childList: true });
        syncRunWorktreesDrawer();
      }

      el('diff-mode-unified')?.addEventListener('click', () => {
        saveDiffMode('unified');
        if (lastDiffText) renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
      });
      el('diff-mode-split')?.addEventListener('click', () => {
        saveDiffMode('split');
        if (lastDiffText) renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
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
        persistCurrentCommitDraft();
        syncCommitAndPushBox(lastData);
      });

      el('git-gen-msg-btn')?.addEventListener('click', async () => {
        if (!lastData?.isGit) return;
        const reqSeq = ++genMsgRequestSeq;
        const reqEpoch = workbenchEpoch;
        const targetRoot = currentProjectRoot;
        drawerUserOpen.set('commit', true);
        syncCommitAndPushBox(lastData);
        const btn = el('git-gen-msg-btn');
        if (btn) btn.disabled = true;
        try {
          const stagedCount = Number(lastData?.stagedCount || 0);
          const res = await desktop.generateCommitMessage({ onlyStaged: stagedCount > 0 });
          if (reqSeq !== genMsgRequestSeq || reqEpoch !== workbenchEpoch || targetRoot !== currentProjectRoot) {
            return;
          }
          const msgEl = el('git-commit-msg');
          if (msgEl && res?.message) {
            msgEl.value = res.message;
            persistCurrentCommitDraft(targetRoot);
            msgEl.focus();
            syncCommitAndPushBox(lastData);
          }
        } catch (err) {
          if (reqSeq !== genMsgRequestSeq || reqEpoch !== workbenchEpoch || targetRoot !== currentProjectRoot) {
            return;
          }
          setActionStatus(String(err?.message || '生成说明失败'), 'err');
        } finally {
          if (reqSeq === genMsgRequestSeq && reqEpoch === workbenchEpoch && targetRoot === currentProjectRoot) {
            syncCommitAndPushBox(lastData);
          }
        }
      });

      el('git-commit-btn')?.addEventListener('click', async () => {
        if (!lastData?.isGit) return;
        const reqEpoch = workbenchEpoch;
        const targetRoot = currentProjectRoot;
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
        if (res?.ok) {
          if (targetRoot) commitMsgByProject.delete(targetRoot);
          if (reqEpoch === workbenchEpoch && targetRoot === currentProjectRoot && msgEl) {
            msgEl.value = '';
            clearSelection();
            syncCommitAndPushBox(lastData);
          }
        }
      });

      el('git-push-btn')?.addEventListener('click', () => {
        if (!lastData?.isGit || !lastData?.hasRemote) return;
        if (pendingPushConfirm) {
          revokePushConfirm();
        } else {
          pendingPushConfirm = true;
          pendingPushContext = {
            projectRoot: currentProjectRoot,
            branch: lastData.branch || '',
            remoteName: lastData.remoteName || 'origin',
          };
        }
        syncCommitAndPushBox(lastData);
      });

      el('git-push-cancel-btn')?.addEventListener('click', () => {
        revokePushConfirm();
        syncCommitAndPushBox(lastData);
      });

      el('git-push-confirm-btn')?.addEventListener('click', async () => {
        if (!isPendingPushContextValid(lastData)) {
          revokePushConfirm();
          syncCommitAndPushBox(lastData);
          return;
        }
        const reqEpoch = workbenchEpoch;
        const targetBranch = lastData?.branch || '';
        const targetRemote = lastData?.remoteName || 'origin';
        revokePushConfirm();
        syncCommitAndPushBox(lastData);
        const btn = el('git-push-confirm-btn');
        if (btn) btn.disabled = true;
        try {
          const res = await runGitAction(
            () => desktop.pushProjectBranch(),
            { okMessage: `✓ 已推送至远端 ${targetRemote}/${targetBranch}` },
          );
          if (reqEpoch !== workbenchEpoch) return;
          if (res?.ok && res.branch) {
            setActionStatus(`✓ 已推送 ${res.remote || 'origin'}/${res.branch}`, 'ok');
          }
        } finally {
          if (reqEpoch === workbenchEpoch && btn) btn.disabled = false;
        }
      });

      el('git-pr-refresh-btn')?.addEventListener('click', () => {
        void refreshPrWorkbench();
      });
    }

    wireDomEvents();

    return {
      setProjectRoot,
      getProjectRoot: () => currentProjectRoot,
      refreshProjectChanges,
      refreshProjectWorktrees,
      refreshPrWorkbench,
      renderUnifiedDiff,
      openFileDiff,
      clearSelection,
      getDiffMode: () => diffMode,
      setDiffMode: mode => {
        saveDiffMode(mode);
        if (lastDiffText) renderUnifiedDiffInternal(lastDiffTitle, lastDiffText, lastDiffMeta, { preserveViewport: true });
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
