/**
 * U7 Targeted Sub-Agent Thread Controls (`ui/agent-thread-controls.js`)
 * Pure-DOM (textContent/createElement only), strict per-(conversation, run, task) draft, version & in-flight isolation,
 * IME-safe & non-penetrating keyboard handling, honest turn-boundary delivery & cooperative pause UX,
 * clear separation between "仅继续" (no unsubmitted draft) and "补充并继续" (submits draft),
 * and zero fake inputs when exact delivery is unavailable.
 */
(function initAgentThreadControls(root) {
  'use strict';

  const MAX_TARGET_STATES = 100;

  function makeIcon(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      svg.append(node);
    };
    if (kind === 'lock') {
      add('rect', { x: 3.5, y: 7, width: 9, height: 6.5, rx: 1.5 });
      add('path', { d: 'M5.5 7V5.3a2.5 2.5 0 0 1 5 0V7' });
    } else if (kind === 'pause') {
      add('rect', { x: 4, y: 3.2, width: 2.8, height: 9.6, rx: 0.8 });
      add('rect', { x: 9.2, y: 3.2, width: 2.8, height: 9.6, rx: 0.8 });
    } else if (kind === 'play') {
      add('path', { d: 'M4.5 3.4 12.4 8l-7.9 4.6Z' });
    } else if (kind === 'send') {
      add('path', { d: 'M2.5 8h10.5M8.5 3.8 13 8l-4.5 4.2' });
    } else if (kind === 'target') {
      add('circle', { cx: 8, cy: 8, r: 5.5 });
      add('circle', { cx: 8, cy: 8, r: 2 });
    } else if (kind === 'undo') {
      add('path', { d: 'M5 5.5 2.5 8 5 10.5M3 8h6.2a3.3 3.3 0 1 1 0 6.6H7' });
    }
    return svg;
  }

  function makeClientRequestId(prefix) {
    const rand = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return `${prefix}-${rand}`;
  }

  function createAgentThreadControls({
    host,
    desktop,
    redactDisplayText = s => String(s || ''),
    onControlStateChanged = null,
    onActionSettled = null,
  } = {}) {
    if (!host) return null;

    // Isolated per-(convId, runId, taskId) state prevents A->B or A->B->A async races
    // from leaking accepted drafts, clobbering newer edits, or allowing duplicate sends.
    const targetStates = new Map();
    let currentKey = '';
    let ctx = {
      convId: '',
      runId: '',
      taskId: '',
      targetName: '',
      item: null,
      isHistorical: false,
      hasPendingQuestion: false,
    };
    let lastFetchedSig = '';
    let lastEmittedStateSig = '';
    let inSyncContext = false;
    let isComposing = false;
    let modeRendered = ''; // '', 'readonly', 'controls'

    function makeKey(cId, rId, tId) {
      if (!cId || !rId || !tId) return '';
      return `${cId}::${rId}::${tId}`;
    }

    function getOrCreateTargetState(key) {
      if (!key) return null;
      let st = targetStates.get(key);
      if (!st) {
        st = {
          key,
          draft: '',
          draftVersion: 0,
          inFlightAction: '',
          inFlightSeq: 0,
          liveState: null,
          liveStateSeq: 0,
          inlineError: '',
        };
        targetStates.set(key, st);
        while (targetStates.size > MAX_TARGET_STATES) {
          let evicted = false;
          for (const [k, cand] of targetStates.entries()) {
            if (k !== currentKey && !cand.inFlightAction) {
              targetStates.delete(k);
              evicted = true;
              break;
            }
          }
          if (!evicted) break;
        }
      } else {
        targetStates.delete(key);
        targetStates.set(key, st);
      }
      return st;
    }

    function getCurrentTargetState() {
      return currentKey ? getOrCreateTargetState(currentKey) : null;
    }

    function setTargetDraft(key, value) {
      const st = getOrCreateTargetState(key);
      if (!st) return;
      const nextVal = typeof value === 'string' ? value : '';
      if (st.draft !== nextVal) {
        st.draft = nextVal;
        st.draftVersion += 1;
      }
    }

    // Read-only footer nodes (preserves U6 selectors: #agent-thread-footer, .agent-thread-footer-text)
    const roWrap = document.createElement('div');
    roWrap.className = 'atc-readonly-row';
    const roIcon = makeIcon('lock');
    const roText = document.createElement('span');
    roText.className = 'agent-thread-footer-text';
    roWrap.append(roIcon, roText);

    // Interactive control bar nodes (mounted ONLY when liveState.supported === true)
    let barRefs = null;

    function buildControlBarDom() {
      if (barRefs) return barRefs;
      const bar = document.createElement('div');
      bar.id = 'agent-thread-control-bar';
      bar.className = 'atc-bar';

      const head = document.createElement('div');
      head.className = 'atc-head';

      const headLeft = document.createElement('div');
      headLeft.className = 'atc-target-wrap';

      const targetTag = document.createElement('span');
      targetTag.className = 'atc-target';
      const targetIcon = makeIcon('target');
      const targetPrefix = document.createElement('span');
      targetPrefix.className = 'atc-target-prefix';
      targetPrefix.textContent = '定向目标';
      const targetNameEl = document.createElement('strong');
      targetNameEl.id = 'agent-thread-target-name';
      targetNameEl.className = 'atc-target-name';
      targetTag.append(targetIcon, targetPrefix, targetNameEl);

      const modeBadge = document.createElement('span');
      modeBadge.id = 'agent-thread-control-mode';
      modeBadge.className = 'atc-mode-badge';

      headLeft.append(targetTag, modeBadge);

      const actions = document.createElement('div');
      actions.className = 'atc-actions';

      const pauseBtn = document.createElement('button');
      pauseBtn.type = 'button';
      pauseBtn.id = 'agent-thread-pause-btn';
      pauseBtn.className = 'btn-secondary small atc-action-btn';
      pauseBtn.title = '将在当前回复结束后暂停，不强行中断进程';
      pauseBtn.append(makeIcon('pause'), document.createTextNode('请求暂停'));
      pauseBtn.addEventListener('click', () => void handlePause());

      const cancelPauseBtn = document.createElement('button');
      cancelPauseBtn.type = 'button';
      cancelPauseBtn.id = 'agent-thread-cancel-pause-btn';
      cancelPauseBtn.className = 'btn-secondary small atc-action-btn hidden';
      cancelPauseBtn.title = '取消本轮结束后的暂停请求';
      cancelPauseBtn.append(makeIcon('undo'), document.createTextNode('取消暂停'));
      cancelPauseBtn.addEventListener('click', () => void handleResume({ cancelPauseOnly: true }));

      const resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.id = 'agent-thread-resume-btn';
      resumeBtn.className = 'btn-secondary small atc-action-btn hidden';
      resumeBtn.title = '直接继续并收尾，不提交未发送草稿，也不发起额外空请求';
      resumeBtn.append(makeIcon('play'), document.createTextNode('仅继续'));
      resumeBtn.addEventListener('click', () => void handleResume({ cancelPauseOnly: false }));

      actions.append(pauseBtn, cancelPauseBtn, resumeBtn);
      head.append(headLeft, actions);

      const receiptEl = document.createElement('div');
      receiptEl.id = 'agent-thread-control-receipt';
      receiptEl.className = 'atc-receipt hidden';
      receiptEl.setAttribute('role', 'status');
      receiptEl.setAttribute('aria-live', 'polite');

      const composer = document.createElement('div');
      composer.className = 'atc-composer';

      const input = document.createElement('textarea');
      input.id = 'agent-thread-control-input';
      input.className = 'atc-input';
      input.rows = 1;
      input.setAttribute('aria-label', '向选定子智能体发送补充要求');
      input.addEventListener('compositionstart', () => {
        isComposing = true;
      });
      input.addEventListener('compositionend', () => {
        isComposing = false;
        if (currentKey) setTargetDraft(currentKey, input.value);
        syncComposerButtons();
      });
      input.addEventListener('input', () => {
        const st = getCurrentTargetState();
        if (st) {
          setTargetDraft(currentKey, input.value);
          if (st.inlineError) {
            st.inlineError = '';
            renderReceipt();
          }
        }
        autoSizeInput(input);
        syncComposerButtons();
      });
      input.addEventListener('keydown', e => {
        // Strictly isolate keyboard events from main chat composer
        if (e.key === 'Enter') {
          e.stopPropagation();
        }
        if (isComposing || e.isComposing || e.keyCode === 229) {
          if (e.key === 'Escape' || e.key === 'Enter') {
            e.stopPropagation();
          }
          return;
        }
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          void handleSendFollowup();
        }
      });

      const sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.id = 'agent-thread-send-btn';
      sendBtn.className = 'btn-primary small atc-send-btn';
      sendBtn.append(makeIcon('send'), document.createTextNode('排入补充'));
      sendBtn.addEventListener('click', () => void handleSendFollowup());

      composer.append(input, sendBtn);
      bar.append(head, receiptEl, composer);

      barRefs = {
        bar,
        targetNameEl,
        modeBadge,
        pauseBtn,
        cancelPauseBtn,
        resumeBtn,
        receiptEl,
        input,
        sendBtn,
      };
      return barRefs;
    }

    function autoSizeInput(textarea) {
      if (!textarea) return;
      textarea.style.height = 'auto';
      const next = Math.min(96, Math.max(34, textarea.scrollHeight));
      textarea.style.height = `${next}px`;
    }

    function resolveReadonlyMessage(liveState) {
      if (ctx.isHistorical) {
        return '历史轮次只读回放 · 仅展示已记录的公开内容';
      }
      if (ctx.hasPendingQuestion) {
        return '子任务会话阅读区 · 可在上方答复当前提问；审批与任务控制请返回主会话';
      }
      if (liveState && liveState.supported === false && liveState.reasonText) {
        return liveState.reasonText;
      }
      return '子任务只读阅读区 · 仅展示公开回复与工具轨迹；审批与执行操作请返回主会话';
    }

    function renderReceipt() {
      if (!barRefs) return;
      const st = getCurrentTargetState();
      const liveState = st?.liveState || null;
      const elR = barRefs.receiptEl;
      elR.classList.remove('is-error', 'is-success', 'is-warn');

      if (st?.inlineError) {
        elR.textContent = st.inlineError;
        elR.classList.add('is-error');
        elR.classList.remove('hidden');
        return;
      }

      const pending = liveState?.pendingFollowup || null;
      if (pending) {
        const preview = redactDisplayText(pending.textPreview || '');
        if (pending.status === 'queued_for_slot') {
          elR.textContent = `等待并发空位 · 有空位后将沿原会话送达：${preview}`;
          elR.classList.add('is-warn');
        } else if (pending.status === 'delivering') {
          elR.textContent = `交接中 · 等待 ACP 响应确认：${preview}`;
        } else {
          elR.textContent = `待送达 · 将在本轮回复结束后沿原会话生效：${preview}`;
        }
        elR.classList.remove('hidden');
        return;
      }

      const last = liveState?.lastReceipt || null;
      if (last) {
        if (last.status === 'delivered') {
          elR.textContent = `已送达 · 原会话第 ${last.turnNo || 2} 轮已确认接收补充要求`;
          elR.classList.add('is-success');
          elR.classList.remove('hidden');
          return;
        }
        if (last.status === 'unconfirmed') {
          const why = redactDisplayText(last.reason || '执行进程在收到 ACP 确认前断开');
          elR.textContent = `送达未确认 · ${why}`;
          elR.classList.add('is-warn');
          elR.classList.remove('hidden');
          return;
        }
        if (last.status === 'failed') {
          const why = redactDisplayText(last.reason || '原执行进程已断开');
          elR.textContent = `未送达 · ${why}`;
          elR.classList.add('is-error');
          elR.classList.remove('hidden');
          return;
        }
      }

      elR.textContent = '';
      elR.classList.add('hidden');
    }

    function syncComposerButtons() {
      const st = getCurrentTargetState();
      const liveState = st?.liveState || null;
      if (!barRefs || !liveState?.supported) return;
      const submittingAction = st.inFlightAction || '';
      const busy = Boolean(submittingAction);
      const isPaused = liveState.pauseState === 'paused';
      const isPauseRequested = liveState.pauseState === 'pause_requested';
      const isWaitingSlot = liveState.pauseState === 'resume_waiting_slot';
      const quotaWait = root.SuperAgentSidebar?.sanitizeQuotaWait?.(liveState.quotaWait) || null;
      const hasPending = Boolean(liveState.pendingFollowup);
      const canSend = Boolean(liveState.canSendFollowup && !busy);
      const hasText = Boolean(barRefs.input.value.trim());

      barRefs.input.disabled = !canSend;
      barRefs.sendBtn.disabled = !canSend || !hasText;

      // Short single-line placeholders (target name & timing are already visible in .atc-head)
      if (quotaWait) {
        barRefs.input.placeholder = quotaWait.status === 'resuming'
          ? '正在尝试续跑，暂不可提交补充…'
          : '等待 Codex 额度重置期间暂不可提交…';
      } else if (hasPending) {
        barRefs.input.placeholder = '已有补充待本轮结束后送达…';
      } else if (isWaitingSlot) {
        barRefs.input.placeholder = '等待并发空位继续…';
      } else if (isPaused) {
        barRefs.input.placeholder = '输入补充要求（⌘/Ctrl+Enter）';
      } else {
        barRefs.input.placeholder = '输入补充要求（⌘/Ctrl+Enter）';
      }

      const sendLabel = submittingAction === 'followup'
        ? '提交中…'
        : (isPaused ? '补充并继续' : '排入补充');
      const lastNode = barRefs.sendBtn.lastChild;
      if (lastNode && lastNode.nodeType === 3) {
        if (lastNode.nodeValue !== sendLabel) lastNode.nodeValue = sendLabel;
      }

      barRefs.pauseBtn.classList.toggle('hidden', !liveState.canPause);
      barRefs.pauseBtn.disabled = busy || !liveState.canPause;

      barRefs.cancelPauseBtn.classList.toggle('hidden', !liveState.canCancelPauseRequest);
      barRefs.cancelPauseBtn.disabled = busy || !liveState.canCancelPauseRequest;

      barRefs.resumeBtn.classList.toggle('hidden', !liveState.canResume);
      barRefs.resumeBtn.disabled = busy || !liveState.canResume;
      // Strictly distinguish "仅继续" (never attaches unsubmitted draft) from "补充并继续" (submits draft).
      const resumeLabel = submittingAction === 'resume'
        ? '恢复中…'
        : (hasPending ? '继续并送达' : '仅继续');
      barRefs.resumeBtn.title = hasPending
        ? '继续执行并送达已排入的补充要求'
        : (hasText
          ? '仅继续并收尾（不会提交输入框中未发送的草稿）'
          : '直接继续并收尾，不会额外发起付费空请求');
      // Visually emphasize primary action cleanly: when paused with draft, bottom "补充并继续" is primary
      // and top "仅继续" stays secondary; when paused without draft, top "仅继续" is primary.
      barRefs.resumeBtn.classList.toggle('btn-primary', Boolean(isPaused && (!hasText || hasPending)));
      barRefs.resumeBtn.classList.toggle('btn-secondary', Boolean(!isPaused || (hasText && !hasPending)));
      const rLast = barRefs.resumeBtn.lastChild;
      if (rLast && rLast.nodeType === 3) {
        if (rLast.nodeValue !== resumeLabel) rLast.nodeValue = resumeLabel;
      }

      // Honest mode badge
      barRefs.modeBadge.className = 'atc-mode-badge';
      if (quotaWait) {
        const pres = root.SuperAgentSidebar?.buildQuotaWaitPresentation?.(quotaWait);
        barRefs.modeBadge.classList.add(pres?.badgeTone === 'info' ? 'tone-info' : 'tone-warn');
        barRefs.modeBadge.textContent = pres?.status === 'waiting_slot'
          ? '等待并发空位继续'
          : (pres?.status === 'resuming' ? '正在原会话尝试继续' : '等待 Codex 额度恢复');
      } else if (isWaitingSlot) {
        barRefs.modeBadge.classList.add('tone-info');
        barRefs.modeBadge.textContent = '等待并发空位继续';
      } else if (isPaused) {
        barRefs.modeBadge.classList.add('tone-warn');
        barRefs.modeBadge.textContent = '已在轮次边界暂停';
      } else if (isPauseRequested) {
        barRefs.modeBadge.classList.add('tone-warn');
        barRefs.modeBadge.textContent = '已请求暂停 · 本轮结束后暂停';
      } else {
        barRefs.modeBadge.textContent = '本轮结束后生效';
      }
    }

    function render() {
      const st = getCurrentTargetState();
      const liveState = st?.liveState || null;
      const canControl = Boolean(
        !ctx.isHistorical
        && !ctx.hasPendingQuestion
        && liveState
        && liveState.supported === true
        && liveState.runId === ctx.runId
        && liveState.taskId === ctx.taskId,
      );

      if (!canControl) {
        if (modeRendered !== 'readonly') {
          modeRendered = 'readonly';
          host.classList.remove('has-controls');
          host.replaceChildren(roWrap);
        }
        const msg = resolveReadonlyMessage(liveState);
        if (roText.textContent !== msg) roText.textContent = msg;
        return;
      }

      const refs = buildControlBarDom();
      if (modeRendered !== 'controls') {
        modeRendered = 'controls';
        host.classList.add('has-controls');
        host.replaceChildren(refs.bar);
      }

      const targetLabel = redactDisplayText(ctx.targetName || '子任务');
      if (refs.targetNameEl.textContent !== targetLabel) {
        refs.targetNameEl.textContent = targetLabel;
        refs.targetNameEl.title = targetLabel;
      }

      // Sync textarea value when target switched OR when target draft was programmatically cleared after acceptance
      if (!isComposing && st) {
        const keyChanged = refs.input.dataset.draftKey !== currentKey;
        const verChanged = Number(refs.input.dataset.draftVer || -1) !== st.draftVersion;
        if (keyChanged || (verChanged && refs.input.value !== st.draft)) {
          refs.input.dataset.draftKey = currentKey;
          refs.input.dataset.draftVer = String(st.draftVersion);
          refs.input.value = st.draft;
          autoSizeInput(refs.input);
        } else {
          refs.input.dataset.draftVer = String(st.draftVersion);
        }
      }

      syncComposerButtons();
      renderReceipt();
    }

    function applyLiveStateForKey(targetKey, nextState, { seq = null, notify = true } = {}) {
      const st = getOrCreateTargetState(targetKey);
      if (!st) return;
      if (seq !== null && seq < st.liveStateSeq) return;
      if (seq !== null) {
        st.liveStateSeq = seq;
      } else {
        st.liveStateSeq += 1;
      }
      st.liveState = nextState || null;

      if (targetKey !== currentKey) return;
      render();
      const nextSig = st.liveState
        ? `${st.liveState.supported}:${st.liveState.pauseState}:${st.liveState.taskVersion}:${st.liveState.pendingFollowup?.status || ''}:${st.liveState.lastReceipt?.status || ''}`
        : 'null';
      if (notify && !inSyncContext && nextSig !== lastEmittedStateSig) {
        lastEmittedStateSig = nextSig;
        onControlStateChanged?.(st.liveState);
      } else {
        lastEmittedStateSig = nextSig;
      }
    }

    async function fetchControlStateForTarget({ key, convId, runId, taskId, force = false } = {}) {
      if (!key || !convId || !runId || !taskId) {
        if (key) applyLiveStateForKey(key, null, { notify: false });
        return null;
      }
      if ((key === currentKey && ctx.isHistorical) || typeof desktop?.getTaskControlState !== 'function') {
        applyLiveStateForKey(key, null, { notify: false });
        return null;
      }

      if (key === currentKey) {
        const item = ctx.item;
        const sig = JSON.stringify([
          key,
          item?.state || '',
          item?.attemptId || '',
          item?.attemptState || '',
          item?.version || 0,
          ctx.isHistorical,
          ctx.hasPendingQuestion,
        ]);
        if (!force && sig === lastFetchedSig) {
          return getOrCreateTargetState(key)?.liveState || null;
        }
        lastFetchedSig = sig;
      }

      const st = getOrCreateTargetState(key);
      const mySeq = ++st.liveStateSeq;
      try {
        const res = await desktop.getTaskControlState({
          conversationId: convId,
          runId,
          taskId,
        });
        applyLiveStateForKey(key, res, { seq: mySeq, notify: true });
        return res;
      } catch {
        applyLiveStateForKey(key, null, { seq: mySeq, notify: true });
        return null;
      }
    }

    async function handleSendFollowup() {
      const capturedKey = currentKey;
      const st = getOrCreateTargetState(capturedKey);
      if (!st || st.inFlightAction || !barRefs || !st.liveState?.supported) return;
      if (typeof desktop?.sendTaskFollowup !== 'function') return;

      const rawText = barRefs.input.value;
      if (!rawText.trim()) {
        barRefs.input.focus();
        return;
      }

      setTargetDraft(capturedKey, rawText);
      const capturedDraftVersion = st.draftVersion;
      const myActionSeq = ++st.inFlightSeq;
      const liveSnapshot = st.liveState;
      const payload = {
        conversationId: liveSnapshot.conversationId,
        runId: liveSnapshot.runId,
        taskId: liveSnapshot.taskId,
        attemptId: liveSnapshot.attemptId,
        expectedVersion: liveSnapshot.taskVersion,
        clientRequestId: makeClientRequestId('fu'),
        text: rawText.trim(),
      };

      st.inFlightAction = 'followup';
      st.inlineError = '';
      syncComposerButtons();
      renderReceipt();

      try {
        const res = await desktop.sendTaskFollowup(payload);
        if (st.inFlightSeq === myActionSeq) {
          st.inFlightAction = '';
        }
        // Clear ONLY the exact accepted draft version for capturedKey (even if user switched A->B),
        // and NEVER wipe newer text if draftVersion advanced in the meantime!
        if (st.draftVersion === capturedDraftVersion) {
          st.draft = '';
          st.draftVersion += 1;
        }
        st.inlineError = '';
        if (res?.controlState) {
          applyLiveStateForKey(capturedKey, res.controlState, { notify: true });
        } else {
          await fetchControlStateForTarget({
            key: capturedKey,
            convId: payload.conversationId,
            runId: payload.runId,
            taskId: payload.taskId,
            force: true,
          });
        }
        if (capturedKey === currentKey) {
          render();
        }
        onActionSettled?.('followup', res);
      } catch (err) {
        if (st.inFlightSeq === myActionSeq) {
          st.inFlightAction = '';
        }
        // NEVER overwrite newer edits on late failure; only show error on this target if no newer edit superseded it.
        if (st.draftVersion === capturedDraftVersion) {
          st.inlineError = `发送失败：${redactDisplayText(String(err?.message || '请稍后重试'))}`;
        }
        await fetchControlStateForTarget({
          key: capturedKey,
          convId: payload.conversationId,
          runId: payload.runId,
          taskId: payload.taskId,
          force: true,
        });
        if (capturedKey === currentKey) {
          render();
        }
      }
    }

    async function handlePause() {
      const capturedKey = currentKey;
      const st = getOrCreateTargetState(capturedKey);
      if (!st || st.inFlightAction || !st.liveState?.supported || !st.liveState.canPause) return;
      if (typeof desktop?.pauseTask !== 'function') return;

      const myActionSeq = ++st.inFlightSeq;
      const liveSnapshot = st.liveState;
      const payload = {
        conversationId: liveSnapshot.conversationId,
        runId: liveSnapshot.runId,
        taskId: liveSnapshot.taskId,
        attemptId: liveSnapshot.attemptId,
        expectedVersion: liveSnapshot.taskVersion,
        clientRequestId: makeClientRequestId('pause'),
      };
      st.inFlightAction = 'pause';
      st.inlineError = '';
      syncComposerButtons();
      renderReceipt();

      try {
        const res = await desktop.pauseTask(payload);
        if (st.inFlightSeq === myActionSeq) {
          st.inFlightAction = '';
        }
        st.inlineError = '';
        if (res?.controlState) {
          applyLiveStateForKey(capturedKey, res.controlState, { notify: true });
        } else {
          await fetchControlStateForTarget({
            key: capturedKey,
            convId: payload.conversationId,
            runId: payload.runId,
            taskId: payload.taskId,
            force: true,
          });
        }
        if (capturedKey === currentKey) render();
        onActionSettled?.('pause', res);
      } catch (err) {
        if (st.inFlightSeq === myActionSeq) {
          st.inFlightAction = '';
        }
        st.inlineError = `暂停失败：${redactDisplayText(String(err?.message || '请稍后重试'))}`;
        await fetchControlStateForTarget({
          key: capturedKey,
          convId: payload.conversationId,
          runId: payload.runId,
          taskId: payload.taskId,
          force: true,
        });
        if (capturedKey === currentKey) render();
      }
    }

    async function handleResume({ cancelPauseOnly = false } = {}) {
      const capturedKey = currentKey;
      const st = getOrCreateTargetState(capturedKey);
      if (!st || st.inFlightAction || !st.liveState?.supported) return;
      if (typeof desktop?.resumeTask !== 'function') return;
      if (cancelPauseOnly && !st.liveState.canCancelPauseRequest) return;
      if (!cancelPauseOnly && !st.liveState.canResume) return;

      const myActionSeq = ++st.inFlightSeq;
      const liveSnapshot = st.liveState;
      // Strictly NEVER attach unsubmitted textarea draft on "仅继续" / resume button click!
      // Submitting a draft while paused is performed exclusively via the explicit "补充并继续" button.
      const payload = {
        conversationId: liveSnapshot.conversationId,
        runId: liveSnapshot.runId,
        taskId: liveSnapshot.taskId,
        attemptId: liveSnapshot.attemptId,
        expectedVersion: liveSnapshot.taskVersion,
        clientRequestId: makeClientRequestId(cancelPauseOnly ? 'cpause' : 'resume'),
      };
      st.inFlightAction = cancelPauseOnly ? 'cancel_pause' : 'resume';
      st.inlineError = '';
      syncComposerButtons();
      renderReceipt();

      try {
        const res = await desktop.resumeTask(payload);
        if (st.inFlightSeq === myActionSeq) {
          st.inFlightAction = '';
        }
        st.inlineError = '';
        if (res?.controlState) {
          applyLiveStateForKey(capturedKey, res.controlState, { notify: true });
        } else {
          await fetchControlStateForTarget({
            key: capturedKey,
            convId: payload.conversationId,
            runId: payload.runId,
            taskId: payload.taskId,
            force: true,
          });
        }
        if (capturedKey === currentKey) render();
        onActionSettled?.(cancelPauseOnly ? 'cancel_pause' : 'resume', res);
      } catch (err) {
        if (st.inFlightSeq === myActionSeq) {
          st.inFlightAction = '';
        }
        st.inlineError = `恢复失败：${redactDisplayText(String(err?.message || '请稍后重试'))}`;
        await fetchControlStateForTarget({
          key: capturedKey,
          convId: payload.conversationId,
          runId: payload.runId,
          taskId: payload.taskId,
          force: true,
        });
        if (capturedKey === currentKey) render();
      }
    }

    function syncContext(nextCtx = {}) {
      inSyncContext = true;
      try {
        const nextKey = makeKey(nextCtx.convId, nextCtx.runId, nextCtx.taskId);
        const targetChanged = nextKey !== currentKey;
        if (targetChanged) {
          // Persist outgoing draft cleanly without wiping any in-flight mutation state for the outgoing target!
          if (currentKey && barRefs && barRefs.input.dataset.draftKey === currentKey) {
            setTargetDraft(currentKey, barRefs.input.value);
          }
          currentKey = nextKey;
          lastFetchedSig = '';
          lastEmittedStateSig = '';
          isComposing = false;
        }

        ctx = {
          convId: nextCtx.convId || '',
          runId: nextCtx.runId || '',
          taskId: nextCtx.taskId || '',
          targetName: nextCtx.targetName || '',
          item: nextCtx.item || null,
          isHistorical: Boolean(nextCtx.isHistorical),
          hasPendingQuestion: Boolean(nextCtx.hasPendingQuestion),
        };

        render();
        void fetchControlStateForTarget({
          key: currentKey,
          convId: ctx.convId,
          runId: ctx.runId,
          taskId: ctx.taskId,
          force: targetChanged,
        });
      } finally {
        inSyncContext = false;
      }
    }

    function onLiveEvent(evt) {
      if (!evt || !currentKey) return;
      if (evt.taskId !== ctx.taskId) return;
      if (evt.runId && ctx.runId && evt.runId !== ctx.runId) return;
      if (
        evt.type === 'task.updated'
        || evt.type === 'task.question_requested'
        || evt.type === 'task.question_answered'
        || evt.type === 'task.question_resolved'
        || evt.type === 'approval.requested'
        || evt.type === 'approval.resolved'
        || String(evt.type || '').startsWith('task.control_')
        || String(evt.type || '').startsWith('task.quota_')
      ) {
        void fetchControlStateForTarget({
          key: currentKey,
          convId: ctx.convId,
          runId: ctx.runId,
          taskId: ctx.taskId,
          force: true,
        });
      }
    }

    function getLiveState() {
      return getCurrentTargetState()?.liveState || null;
    }

    return {
      syncContext,
      onLiveEvent,
      refresh: () => fetchControlStateForTarget({
        key: currentKey,
        convId: ctx.convId,
        runId: ctx.runId,
        taskId: ctx.taskId,
        force: true,
      }),
      getLiveState,
      getDraftForKey: (cId, rId, tId) => targetStates.get(makeKey(cId, rId, tId))?.draft || '',
      isActionInFlightForKey: (cId, rId, tId) => Boolean(targetStates.get(makeKey(cId, rId, tId))?.inFlightAction),
    };
  }

  root.createAgentThreadControls = createAgentThreadControls;
})(globalThis);
