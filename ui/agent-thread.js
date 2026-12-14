/**
 * U6 Wide Subtask Agent Thread Reader (`ui/agent-thread.js`)
 * Pure-DOM (textContent/createElement only), strict run/task/attempt isolation, defense-in-depth redaction,
 * incremental Markdown + highlight.js rendering (reusing `renderSafeMarkdownInto`),
 * on-demand `replayEvents` loading, detached-scroll protection, and Esc/focus/scroll restoration.
 */
(function initAgentThreadReader(root) {
  'use strict';

  const MAX_REPLAY_PAGE_LIMIT = 500;
  const MAX_REPLAY_PAGES = 4; // up to 2000 events per task session
  const MAX_SEGMENT_CHARS = 40000;
  const MAX_TOTAL_TEXT_CHARS = 120000;
  const NEAR_BOTTOM_PX = 28;
  const MAX_DISCLOSURE_KEYS = 300;
  const MAX_READING_ANCHORS = 160;

  const ALLOWED_EVENT_TYPES = new Set([
    'session.opened',
    'task.updated',
    'message.delta',
    'tool.started',
    'tool.finished',
    'permission.auto_approved',
    'permission.denied',
    'approval.requested',
    'approval.resolved',
    'task.question_requested',
    'task.question_answered',
    'task.question_resolved',
    'task.control_followup_queued',
    'task.control_followup_delivered',
    'task.control_followup_failed',
    'task.control_pause_requested',
    'task.control_paused',
    'task.control_resumed',
    'task.quota_waiting',
    'task.quota_resuming',
    'task.quota_wait_cleared',
    'artifact.created',
  ]);

  const SECRET_PATTERNS = [
    /\bsk-ant-[a-zA-Z0-9_-]{12,}\b/g,
    /\bsk-(?:proj-|svcacct-|live-|test-)?[a-zA-Z0-9_-]{16,}\b/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b/g,
    /\bgithub_pat_[a-zA-Z0-9_]{20,}\b/g,
    /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    /\b([A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SECRET_KEY|PRIVATE_KEY|(?:OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE|GITHUB|API|AUTH|ACCESS|SECRET|PRIVATE|DATABASE|REDIS|AWS|SLACK)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|URL))\s*[=:]\s*)([^\s'"`,;]+)/gi,
    /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|secret|authorization|cookie)\s*[=:]\s*)([^\s'"`,;]+)/gi,
  ];

  const QUESTION_STATUS_MAP = {
    pending: '待答复',
    answered: '已答复',
    timed_out: '已超时',
    cancelled: '已取消',
    rejected: '已拒绝',
  };

  const TRAILING_VERIFIED_QUOTA_ERROR_RE =
    /(?:^|(?<=[\s。！？.!?;；）)\]]))(?:you(?:'|’)?ve\s+hit\s+your\s+usage\s+limit|usage\s+limit\s+(?:exceeded|reached)|codex\s+usage\s+limit(?:\s+(?:exceeded|reached))?)(?:[.!:]\s*(?:(?:upgrade\s+to\s+[A-Za-z0-9 _+-]{1,48}(?:\s*\(https?:\/\/[^)\s]{1,160}\))?(?:,\s*visit\s+https?:\/\/[^\s,]{1,160}(?:\s+to\s+[A-Za-z0-9 _-]{1,48})?)?(?:\s+or\s+)?|(?:please\s+)?)?(?:try\s+again|resets?|available(?:\s+again)?|wait\s+until)\s+(?:at|on|after|until|in)\s+[A-Za-z0-9:,/+_\s-]{1,64}(?:\.\d{1,3}(?:Z|[+-]\d{2}:?\d{2})?)?|upgrade\s+to\s+[A-Za-z0-9 _+-]{1,48}(?:\s*\(https?:\/\/[^)\s]{1,160}\))?(?:,\s*visit\s+https?:\/\/[^\s,]{1,160}(?:\s+to\s+[A-Za-z0-9 _-]{1,48})?)?))?[.!]?$/i;

  function stripVerifiedTrailingQuotaErrorForDisplay(raw) {
    if (typeof raw !== 'string' || !raw) return { text: '', stripped: false };
    const normRight = raw.replace(/\r\n/g, '\n').replace(/[ \t\r\n]+$/, '');
    const m = normRight.match(TRAILING_VERIFIED_QUOTA_ERROR_RE);
    if (!m || typeof m.index !== 'number') return { text: raw, stripped: false };
    const before = normRight.slice(0, m.index);
    const trimmedH = before.replace(/[ \t]+$/, '');
    if (trimmedH) {
      const lastChar = trimmedH[trimmedH.length - 1];
      if (/['"`“‘”’「『《〈:：(\[A-Za-z0-9]/.test(lastChar)) {
        return { text: raw, stripped: false };
      }
      if (!/[\r\n。！？.!?;；）)\]]/.test(lastChar)) {
        return { text: raw, stripped: false };
      }
    }
    const cleanText = before.replace(/(?:\n[ \t]*)+$/, '').replace(/[ \t]+$/, '');
    return { text: cleanText, stripped: true };
  }

  function redactDisplayText(raw) {
    if (typeof raw !== 'string') return '';
    let out = raw;
    for (const re of SECRET_PATTERNS) {
      out = out.replace(re, (...args) => {
        if (args.length >= 4 && typeof args[1] === 'string' && args[1].length > 0 && args[0].startsWith(args[1])) {
          return `${args[1]}[REDACTED]`;
        }
        return '[REDACTED]';
      });
    }
    return out;
  }

  function sanitizeSafePath(rawPath, projectRoot = '') {
    if (typeof rawPath !== 'string') return '';
    let p = rawPath.trim();
    if (!p) return '';
    p = p.split(/[?#]/)[0];
    p = redactDisplayText(p);
    const normRoot = String(projectRoot || '').trim().replace(/\/+$/, '');
    if (normRoot && (p === normRoot || p.startsWith(`${normRoot}/`))) {
      p = p === normRoot ? '.' : p.slice(normRoot.length + 1);
    } else {
      p = p.replace(/^\/(?:Users|home)\/[^/]+/, '~');
      p = p.replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~');
    }
    if (p.length > 140) {
      p = `…/${p.slice(-136)}`;
    }
    return p;
  }

  function parseTimestampMs(ts) {
    if (!ts) return NaN;
    if (typeof ts === 'number') return ts;
    const raw = String(ts).trim();
    if (!raw) return NaN;
    // SQLite CURRENT_TIMESTAMP produces UTC 'YYYY-MM-DD HH:MM:SS' without timezone suffix
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
      ? `${raw.replace(' ', 'T')}Z`
      : raw;
    return Date.parse(normalized);
  }

  function formatShortTime(ts) {
    const ms = parseTimestampMs(ts);
    if (Number.isNaN(ms)) return '';
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function formatDurationMs(startTs, endTs) {
    const s = parseTimestampMs(startTs);
    const e = parseTimestampMs(endTs);
    if (Number.isNaN(s) || Number.isNaN(e) || e < s) return '';
    const ms = e - s;
    if (ms < 1000) return `${ms}ms`;
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const m = Math.floor(sec / 60);
    const r = Math.round(sec % 60);
    return `${m}m${String(r).padStart(2, '0')}s`;
  }

  function makeSvg(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      svg.append(node);
    };
    if (kind === 'arrowLeft') {
      add('path', { d: 'M10 3.5 5.5 8 10 12.5' });
    } else if (kind === 'chevron') {
      add('path', { d: 'M6 4.5 9.5 8 6 11.5' });
    } else if (kind === 'tool') {
      add('path', { d: 'M10.8 2.5a3.2 3.2 0 0 0-3.8 4.4L3 10.9a1.4 1.4 0 1 0 2 2l4-4a3.2 3.2 0 0 0 4.4-3.8l-1.9 1.9-1.5-1.5Z' });
    } else if (kind === 'check') {
      add('path', { d: 'm3.5 8.5 3 3 6-6.5' });
    } else if (kind === 'alert') {
      add('circle', { cx: 8, cy: 8, r: 5.5 });
      add('path', { d: 'M8 5v3.5M8 10.8v.4' });
    } else if (kind === 'question') {
      add('circle', { cx: 8, cy: 8, r: 5.5 });
      add('path', { d: 'M6.4 6.2a1.7 1.7 0 0 1 3.2.7c0 1-1.6 1.3-1.6 2.2M8 11.1v.4' });
    } else if (kind === 'shield') {
      add('path', { d: 'M8 2.2 13 4.3v3.5c0 3-2.1 5.2-5 6-2.9-.8-5-3-5-6V4.3Z' });
    } else if (kind === 'arrowDown') {
      add('path', { d: 'M8 3.5v8.5M4.5 8.5 8 12l3.5-3.5' });
    } else if (kind === 'retry') {
      add('path', { d: 'M12.5 8a4.5 4.5 0 1 1-1.3-3.2M12.5 3v2.5H10' });
    } else if (kind === 'refresh') {
      add('path', { d: 'M12.8 8a4.8 4.8 0 1 1-1.4-3.4M12.8 2.8v2.6h-2.6' });
    } else if (kind === 'lock') {
      add('rect', { x: 3.5, y: 7, width: 9, height: 6.5, rx: 1.5 });
      add('path', { d: 'M5.5 7V5.3a2.5 2.5 0 0 1 5 0V7' });
    } else if (kind === 'user') {
      add('circle', { cx: 8, cy: 5.5, r: 2.5 });
      add('path', { d: 'M3.5 13a4.5 4.5 0 0 1 9 0' });
    } else if (kind === 'pause') {
      add('rect', { x: 4, y: 3.2, width: 2.8, height: 9.6, rx: 0.8 });
      add('rect', { x: 9.2, y: 3.2, width: 2.8, height: 9.6, rx: 0.8 });
    } else if (kind === 'play') {
      add('path', { d: 'M4.5 3.4 12.4 8l-7.9 4.6Z' });
    } else if (kind === 'clock') {
      add('circle', { cx: 8, cy: 8, r: 5.5 });
      add('path', { d: 'M8 4.8v3.4l2.3 1.4' });
    } else if (kind === 'stop') {
      add('rect', { x: 4.2, y: 4.2, width: 7.6, height: 7.6, rx: 1.4 });
    }
    return svg;
  }

  function isVisibleForFocus(node) {
    if (!node || !node.isConnected || node.disabled) return false;
    if (node.closest?.('.hidden, [hidden]')) return false;
    try {
      const style = root.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    } catch {}
    return true;
  }

  function stripTerminalSendButtons(container) {
    if (!container) return;
    for (const btn of container.querySelectorAll('.md-run-term-btn')) {
      btn.remove();
    }
  }

  function buildThreadModel(orderedEvents, { item, runDetail, projectRoot, isActiveTask }) {
    const attempts = [];
    const attemptByKey = new Map();
    let defaultAttemptCounter = 0;
    let totalTextChars = 0;
    let textTruncated = false;
    let hasAnyDelta = false;
    let lastAttemptKey = '';

    const getOrCreateAttempt = (rawAttemptId, hintAttemptNo = null, startedAt = null) => {
      const key = rawAttemptId ? String(rawAttemptId) : (lastAttemptKey || '__default__');
      let att = attemptByKey.get(key);
      if (!att) {
        defaultAttemptCounter += 1;
        const no = Number.isInteger(hintAttemptNo) && hintAttemptNo > 0
          ? hintAttemptNo
          : defaultAttemptCounter;
        att = {
          key,
          attemptId: rawAttemptId || null,
          attemptNo: no,
          startedAt: startedAt || null,
          endedAt: null,
          state: null,
          errorSummary: '',
          sessionRef: '',
          entries: [],
          openToolsByCallId: new Map(),
          openToolStack: [],
          lastAssistantEntry: null,
          assistantSegCount: 0,
        };
        attemptByKey.set(key, att);
        attempts.push(att);
      } else {
        if (Number.isInteger(hintAttemptNo) && hintAttemptNo > 0) att.attemptNo = hintAttemptNo;
        if (!att.startedAt && startedAt) att.startedAt = startedAt;
      }
      if (rawAttemptId) lastAttemptKey = key;
      return att;
    };

    const questionEntryById = new Map();
    const followupMetaById = new Map();

    for (let i = 0; i < orderedEvents.length; i += 1) {
      const evt = orderedEvents[i];
      if (!evt || !ALLOWED_EVENT_TYPES.has(evt.type)) continue;
      const payload = (evt.payload && typeof evt.payload === 'object') ? evt.payload : {};
      const evtKey = evt.eventId || `seq-${evt.seq ?? i}`;
      const ts = evt.timestamp || null;

      if (evt.type === 'task.updated' && payload.state === 'READY' && Number(payload.retryCount) > 0) {
        const targetAtt = attempts[attempts.length - 1] || getOrCreateAttempt(evt.attemptId, 1, ts);
        targetAtt.lastAssistantEntry = null;
        targetAtt.entries.push({
          kind: 'retry',
          key: `retry::${evtKey}`,
          retryCount: Number(payload.retryCount),
          reason: redactDisplayText(String(payload.reason || '重试执行')),
          timestamp: ts,
        });
        continue;
      }

      if (evt.type === 'task.updated' && payload.state === 'RUNNING') {
        const att = getOrCreateAttempt(evt.attemptId, Number(payload.attemptNo) || null, ts);
        att.state = 'RUNNING';
        if (!att.startedAt && ts) att.startedAt = ts;
        continue;
      }

      const att = getOrCreateAttempt(evt.attemptId, null, ts);

      if (evt.type === 'session.opened') {
        if (typeof payload.sessionRef === 'string' && payload.sessionRef.trim()) {
          att.sessionRef = redactDisplayText(payload.sessionRef.trim());
        }
        continue;
      }

      if (evt.type === 'message.delta') {
        const rawChunk = typeof payload.text === 'string' ? payload.text : '';
        if (!rawChunk) continue;
        hasAnyDelta = true;
        let seg = att.lastAssistantEntry;
        if (!seg) {
          const segIdx = att.assistantSegCount;
          att.assistantSegCount += 1;
          seg = {
            kind: 'assistant',
            key: `msg::${att.key}::seg-${segIdx}`,
            rawText: '',
            text: '',
            truncated: false,
            timestamp: ts,
            updatedAt: ts,
            streaming: false,
          };
          att.entries.push(seg);
          att.lastAssistantEntry = seg;
        }
        const remainingTotal = MAX_TOTAL_TEXT_CHARS - totalTextChars;
        const remainingSeg = MAX_SEGMENT_CHARS - seg.rawText.length;
        const allowed = Math.max(0, Math.min(remainingTotal, remainingSeg));
        if (allowed > 0) {
          const piece = rawChunk.length > allowed ? rawChunk.slice(0, allowed) : rawChunk;
          seg.rawText += piece;
          totalTextChars += piece.length;
        }
        if (rawChunk.length > allowed) {
          seg.truncated = true;
          textTruncated = true;
        }
        if (ts) seg.updatedAt = ts;
        continue;
      }

      // Queued follow-up & pause request happen mid-turn: record metadata WITHOUT splitting the active assistant reply
      if (evt.type === 'task.control_followup_queued') {
        const dirId = String(payload.directiveId || evtKey);
        followupMetaById.set(dirId, {
          directiveId: dirId,
          text: redactDisplayText(String(payload.text || '')),
          turnNo: Number(payload.turnNo) || 1,
          queuedAt: ts,
        });
        continue;
      }
      if (evt.type === 'task.control_pause_requested') {
        continue;
      }

      // Any non-delta event breaks the adjacent assistant text segment cleanly
      const prevAssistantEntry = att.lastAssistantEntry;
      att.lastAssistantEntry = null;

      if (evt.type === 'task.control_followup_delivered' || evt.type === 'task.control_followup_failed') {
        const dirId = String(payload.directiveId || evtKey);
        const prior = followupMetaById.get(dirId);
        const textVal = redactDisplayText(String(payload.text || prior?.text || ''));
        const isDelivered = evt.type === 'task.control_followup_delivered';
        const isUnconfirmed = !isDelivered && (payload.status === 'unconfirmed' || payload.unconfirmed === true);
        const statusVal = isDelivered ? 'delivered' : (isUnconfirmed ? 'unconfirmed' : 'failed');
        att.entries.push({
          kind: 'followup',
          key: `followup::${att.key}::${dirId}::${statusVal}`,
          directiveId: dirId,
          status: statusVal,
          turnNo: Number(payload.turnNo) || prior?.turnNo || 2,
          text: textVal,
          reason: isDelivered ? '' : redactDisplayText(String(payload.reason || (isUnconfirmed ? '送达状态未确认' : '补充要求未送达'))),
          timestamp: ts || prior?.queuedAt || null,
        });
        continue;
      }

      if (evt.type === 'task.control_paused') {
        att.entries.push({
          kind: 'control_boundary',
          key: `ctrl::${att.key}::paused::${evtKey}`,
          phase: 'paused',
          turnNo: Number(payload.turnNo) || 1,
          mode: '',
          timestamp: ts,
        });
        continue;
      }

      if (evt.type === 'task.control_resumed') {
        const modeVal = String(payload.mode || '');
        if (modeVal !== 'cancel_pause_request' && payload.queuedForSlot !== true) {
          att.entries.push({
            kind: 'control_boundary',
            key: `ctrl::${att.key}::resumed::${evtKey}`,
            phase: 'resumed',
            turnNo: Number(payload.turnNo) || 1,
            mode: modeVal,
            timestamp: ts,
          });
        }
        continue;
      }

      if (
        evt.type === 'task.quota_waiting'
        || evt.type === 'task.quota_resuming'
        || evt.type === 'task.quota_wait_cleared'
      ) {
        // Strictly only at a verified provider task.quota_waiting boundary: omit an echoed
        // trailing Codex service error chunk from display/copy without mutating raw audit events.
        if (evt.type === 'task.quota_waiting' && prevAssistantEntry && typeof prevAssistantEntry.rawText === 'string') {
          const cleaned = stripVerifiedTrailingQuotaErrorForDisplay(prevAssistantEntry.rawText);
          if (cleaned.stripped) {
            prevAssistantEntry.rawText = cleaned.text;
            if (!prevAssistantEntry.rawText.trim()) {
              const segIdx = att.entries.indexOf(prevAssistantEntry);
              if (segIdx >= 0) att.entries.splice(segIdx, 1);
            }
          }
        }
        att.entries.push({
          kind: 'quota_boundary',
          key: `quota::${att.key}::${evt.type}::${evtKey}`,
          eventType: evt.type,
          status: String(payload.status || (evt.type === 'task.quota_resuming' ? 'resuming' : 'waiting')),
          outcome: String(payload.outcome || ''),
          resetAt: payload.resetAt || null,
          reason: payload.reason ? redactDisplayText(String(payload.reason)) : '',
          timestamp: ts,
        });
        continue;
      }

      if (evt.type === 'tool.started') {
        const toolName = redactDisplayText(String(payload.toolName || payload.kind || '工具调用')).slice(0, 140);
        const callId = typeof payload.toolCallId === 'string' && payload.toolCallId.trim() ? payload.toolCallId.trim() : null;
        const locations = Array.isArray(payload.locations)
          ? payload.locations.slice(0, 8).map(p => sanitizeSafePath(p, projectRoot)).filter(Boolean)
          : [];
        const entry = {
          kind: 'tool',
          key: `tool::${att.key}::${callId || evtKey}`,
          toolName,
          toolCallId: callId,
          toolKind: typeof payload.kind === 'string' ? redactDisplayText(payload.kind) : '',
          status: 'running',
          locations,
          startedAt: ts,
          endedAt: null,
        };
        att.entries.push(entry);
        if (callId) att.openToolsByCallId.set(callId, entry);
        att.openToolStack.push(entry);
        continue;
      }

      if (evt.type === 'tool.finished') {
        const callId = typeof payload.toolCallId === 'string' && payload.toolCallId.trim() ? payload.toolCallId.trim() : null;
        const toolName = redactDisplayText(String(payload.toolName || payload.kind || '工具调用')).slice(0, 140);
        const locations = Array.isArray(payload.locations)
          ? payload.locations.slice(0, 8).map(p => sanitizeSafePath(p, projectRoot)).filter(Boolean)
          : [];
        const failed = payload.phase === 'failed' || payload.status === 'failed';
        let entry = callId ? att.openToolsByCallId.get(callId) : null;
        if (!entry) {
          for (let j = att.openToolStack.length - 1; j >= 0; j -= 1) {
            const cand = att.openToolStack[j];
            if (cand.status === 'running' && (!toolName || cand.toolName === toolName)) {
              entry = cand;
              break;
            }
          }
        }
        if (entry) {
          entry.status = failed ? 'failed' : 'finished';
          entry.endedAt = ts;
          if (locations.length) {
            const merged = new Set([...entry.locations, ...locations]);
            entry.locations = [...merged].slice(0, 8);
          }
          if (callId) att.openToolsByCallId.delete(callId);
        } else {
          att.entries.push({
            kind: 'tool',
            key: `tool::${att.key}::${callId || evtKey}`,
            toolName,
            toolCallId: callId,
            toolKind: typeof payload.kind === 'string' ? redactDisplayText(payload.kind) : '',
            status: failed ? 'failed' : 'finished',
            locations,
            startedAt: ts,
            endedAt: ts,
          });
        }
        continue;
      }

      if (evt.type === 'permission.auto_approved' || evt.type === 'permission.denied') {
        const approved = evt.type === 'permission.auto_approved';
        att.entries.push({
          kind: 'permission',
          key: `perm::${evtKey}`,
          tone: approved ? 'success' : 'danger',
          badge: approved ? '自动批准' : '权限拒绝',
          title: redactDisplayText(String(payload.toolName || payload.category || '权限策略校验')),
          detail: redactDisplayText(String(payload.reason || '')),
          timestamp: ts,
        });
        continue;
      }

      if (evt.type === 'approval.requested' || evt.type === 'approval.resolved') {
        const isReq = evt.type === 'approval.requested';
        const dec = String(payload.decision || '');
        const badge = isReq
          ? '请求审批'
          : (dec === 'approved' ? '审批通过' : (dec === 'rejected' ? '审批拒绝' : `审批${dec || '已处理'}`));
        att.entries.push({
          kind: 'permission',
          key: `appr::${evtKey}`,
          tone: isReq ? 'warn' : (dec === 'approved' ? 'success' : 'danger'),
          badge,
          title: redactDisplayText(String(payload.title || payload.kind || '人工审批')),
          detail: redactDisplayText(String(payload.reason || '')),
          timestamp: ts,
        });
        continue;
      }

      if (evt.type === 'task.question_requested') {
        const qId = String(payload.questionId || evtKey);
        const entry = {
          kind: 'question',
          key: `q::${qId}`,
          questionId: qId,
          status: 'pending',
          question: redactDisplayText(String(payload.question || '等待用户输入')),
          context: redactDisplayText(String(payload.context || '')),
          answer: '',
          resolutionReason: '',
          askedAt: ts,
          answeredAt: null,
        };
        questionEntryById.set(qId, entry);
        att.entries.push(entry);
        continue;
      }

      if (evt.type === 'task.question_answered' || evt.type === 'task.question_resolved') {
        const qId = String(payload.questionId || '');
        let entry = qId ? questionEntryById.get(qId) : null;
        if (!entry) {
          entry = {
            kind: 'question',
            key: `q::${qId || evtKey}`,
            questionId: qId || evtKey,
            status: payload.status || (evt.type === 'task.question_answered' ? 'answered' : 'resolved'),
            question: redactDisplayText(String(payload.question || '任务问答')),
            context: '',
            answer: '',
            resolutionReason: '',
            askedAt: ts,
            answeredAt: ts,
          };
          if (qId) questionEntryById.set(qId, entry);
          att.entries.push(entry);
        }
        if (evt.type === 'task.question_answered') {
          entry.status = 'answered';
          if (typeof payload.answer === 'string') entry.answer = redactDisplayText(payload.answer);
          entry.answeredAt = ts;
        } else {
          entry.status = String(payload.status || 'cancelled');
          if (typeof payload.reason === 'string') entry.resolutionReason = redactDisplayText(payload.reason);
          entry.answeredAt = ts;
        }
        continue;
      }

      if (evt.type === 'task.updated') {
        const st = String(payload.state || '');
        if (['SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCELLED'].includes(st)) {
          att.state = st;
          att.endedAt = ts;
          // Any still-open tool call inside a finished/failed attempt should stop spinning
          for (const t of att.openToolStack) {
            if (t.status === 'running') {
              t.status = st === 'SUCCEEDED' ? 'finished' : 'failed';
              t.endedAt = ts;
            }
          }
          if (st !== 'SUCCEEDED') {
            const errMsg = redactDisplayText(String(payload.errorSummary || payload.reason || payload.waitingReason || ''));
            if (errMsg) att.errorSummary = errMsg;
            att.entries.push({
              kind: 'outcome',
              key: `outcome::${att.key}::${evtKey}`,
              state: st,
              summary: errMsg || (st === 'INTERRUPTED' ? '执行被中断，等待核查或重试' : (st === 'CANCELLED' ? '任务已取消' : '任务执行失败')),
              timestamp: ts,
            });
          }
        }
      }
    }

    // Reconcile persisted questions from runDetail (in case questions exist outside replayed slice)
    const runQuestions = Array.isArray(runDetail?.questions)
      ? runDetail.questions.filter(q => q && q.taskId === item?.taskId)
      : [];
    for (const q of runQuestions) {
      const existing = questionEntryById.get(q.id);
      if (existing) {
        existing.status = q.status || existing.status;
        if (q.question && !existing.question) existing.question = redactDisplayText(q.question);
        if (q.answer) existing.answer = redactDisplayText(q.answer);
        if (q.resolutionReason) existing.resolutionReason = redactDisplayText(q.resolutionReason);
        if (q.answeredAt) existing.answeredAt = q.answeredAt;
      } else {
        const att = getOrCreateAttempt(q.attemptId || item?.attemptId || null, null, q.created || null);
        const entry = {
          kind: 'question',
          key: `q::${q.id}`,
          questionId: q.id,
          status: q.status || 'pending',
          question: redactDisplayText(String(q.question || '')),
          context: redactDisplayText(String(q.context || '')),
          answer: redactDisplayText(String(q.answer || '')),
          resolutionReason: redactDisplayText(String(q.resolutionReason || '')),
          askedAt: q.created || null,
          answeredAt: q.answeredAt || null,
        };
        questionEntryById.set(q.id, entry);
        att.entries.push(entry);
      }
    }

    // Backfill failure summary for the latest attempt from item.result if task failed and event had no errorSummary
    const latestAttempt = attempts[attempts.length - 1] || null;
    if (item && ['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(item.state)) {
      const safeResult = typeof item.result === 'string' ? redactDisplayText(item.result).trim() : '';
      if (latestAttempt) {
        const hasOutcome = latestAttempt.entries.some(e => e.kind === 'outcome');
        if (!hasOutcome) {
          latestAttempt.entries.push({
            kind: 'outcome',
            key: `outcome::${latestAttempt.key}::snapshot`,
            state: item.state,
            summary: safeResult.slice(0, 600) || (item.state === 'INTERRUPTED' ? '执行被中断，待核查' : '任务执行失败'),
            timestamp: item.endedAt || item.updated || null,
          });
        } else if (safeResult) {
          const lastOutcome = [...latestAttempt.entries].reverse().find(e => e.kind === 'outcome');
          if (lastOutcome && lastOutcome.summary === '任务执行失败') {
            lastOutcome.summary = safeResult.slice(0, 600);
          }
        }
      } else {
        const att = getOrCreateAttempt(item.attemptId || null, item.attemptNo || 1, item.startedAt || null);
        att.state = item.state;
        att.endedAt = item.endedAt || null;
        att.entries.push({
          kind: 'outcome',
          key: `outcome::${att.key}::snapshot`,
          state: item.state,
          summary: safeResult.slice(0, 600) || '任务执行失败',
          timestamp: item.endedAt || item.updated || null,
        });
      }
    }

    // Unified post-concatenation redaction across every assistant segment so cross-chunk secrets
    // (e.g. "sk-abcdefghi" + "jklmnopqrstuv" or "API_KEY=" + value) can never survive chunk boundaries.
    for (const att of attempts) {
      for (const entry of att.entries) {
        if (entry.kind === 'assistant') {
          entry.text = redactDisplayText(entry.rawText || '');
          delete entry.rawText;
        }
      }
    }

    // Mark the very last assistant segment as streaming if the task is actively running
    if (isActiveTask && attempts.length) {
      const lastAtt = attempts[attempts.length - 1];
      const lastEntry = lastAtt.entries[lastAtt.entries.length - 1];
      if (lastEntry && lastEntry.kind === 'assistant') {
        lastEntry.streaming = true;
      }
    }

    // Detect missing event stream when persisted final result/activity exists
    const rawFallback = (!hasAnyDelta && item)
      ? redactDisplayText(String(item.result || item.activity || '').slice(0, MAX_SEGMENT_CHARS))
      : '';
    const persistedFallbackText = (rawFallback && item?.quotaWait)
      ? stripVerifiedTrailingQuotaErrorForDisplay(rawFallback).text.trim()
      : rawFallback.trim();
    const missingDetailFallback = Boolean(persistedFallbackText && item?.state === 'SUCCEEDED');

    return {
      attempts,
      hasAnyDelta,
      textTruncated,
      missingDetailFallback,
      persistedFallbackText: missingDetailFallback ? persistedFallbackText : '',
    };
  }

  function createAgentThreadReader({
    el,
    desktop,
    getContext,
    onAnswerQuestion,
    onNavigateToApproval,
    onNavigateToTaskActions,
    onViewDiff,
    onCancelTaskQuotaWait,
    onOpenAnalytics,
    formatElapsed,
    deriveTaskVisualStatus,
    formatTaskDisplayName,
    copyToClipboard,
  }) {
    let isOpen = false;
    let openSeq = 0;
    let state = {
      convId: '',
      runId: '',
      taskId: '',
      sourceMode: 'split',
      returnFocusEl: null,
      timelineScrollEl: null,
      savedTimelineScrollTop: 0,
      followBottom: false,
      pendingRestoreScrollTop: null,
      lastEmittedAtBottom: null,
      unreadCount: 0,
      loading: false,
      loadError: '',
      truncatedByLimit: false,
      textTruncated: false,
      eventsById: new Map(),
      orderedEvents: [],
      replayedCursor: 0,
      lastHeaderSig: '',
      lastQuotaBannerSig: '',
      quotaBannerError: '',
      quotaCancelInFlightKey: '',
      lastDispatchSig: '',
      lastTodoSig: '',
      lastFooterSig: '',
      pendingRenderRaf: null,
    };

    const disclosureOpen = new Map();
    function setDisclosureOpen(key, openVal) {
      if (!key) return;
      disclosureOpen.delete(key);
      if (openVal) {
        disclosureOpen.set(key, true);
        if (disclosureOpen.size > MAX_DISCLOSURE_KEYS) {
          const oldest = disclosureOpen.keys().next().value;
          if (oldest !== undefined) disclosureOpen.delete(oldest);
        }
      }
    }

    // Bounded LRU per-(convId, runId, taskId) reading anchor (scrollTop + followBottom)
    const readingAnchorByKey = new Map();
    function makeReadingAnchorKey(convId, runId, taskId) {
      return (runId && taskId) ? `${convId || ''}::${runId}::${taskId}` : '';
    }
    function saveReadingAnchor(convId, runId, taskId, anchor) {
      const key = makeReadingAnchorKey(convId, runId, taskId);
      if (!key || !anchor) return;
      readingAnchorByKey.delete(key);
      readingAnchorByKey.set(key, {
        scrollTop: Math.max(0, Number(anchor.scrollTop) || 0),
        followBottom: Boolean(anchor.followBottom),
      });
      while (readingAnchorByKey.size > MAX_READING_ANCHORS) {
        const oldest = readingAnchorByKey.keys().next().value;
        if (oldest === undefined) break;
        readingAnchorByKey.delete(oldest);
      }
    }
    function getReadingAnchor(convId, runId, taskId) {
      const key = makeReadingAnchorKey(convId, runId, taskId);
      if (!key) return null;
      const entry = readingAnchorByKey.get(key) || null;
      if (entry) {
        readingAnchorByKey.delete(key);
        readingAnchorByKey.set(key, entry);
      }
      return entry ? { ...entry } : null;
    }
    function clearReadingAnchorsFor({ convId = '', runId = '', taskId = '' } = {}) {
      if (!convId && !runId && !taskId) {
        readingAnchorByKey.clear();
        return;
      }
      for (const key of [...readingAnchorByKey.keys()]) {
        const [kConv, kRun, kTask] = key.split('::');
        if (convId && kConv !== convId) continue;
        if (runId && kRun !== runId) continue;
        if (taskId && kTask !== taskId) continue;
        readingAnchorByKey.delete(key);
      }
    }
    function isScrollAtBottomNow() {
      const sc = refs?.scrollEl;
      if (!sc) return Boolean(state.followBottom);
      const dist = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
      return dist <= NEAR_BOTTOM_PX;
    }
    function captureCurrentReadingAnchor() {
      if (!isOpen || state.loading || !refs?.scrollEl || !state.runId || !state.taskId) return;
      saveReadingAnchor(state.convId, state.runId, state.taskId, {
        scrollTop: refs.scrollEl.scrollTop,
        followBottom: Boolean(state.followBottom),
      });
    }
    function emitLifecycleState(phase, extra = {}) {
      try {
        const detail = {
          phase,
          isOpen,
          convId: extra.convId !== undefined ? extra.convId : state.convId,
          runId: extra.runId !== undefined ? extra.runId : state.runId,
          taskId: extra.taskId !== undefined ? extra.taskId : state.taskId,
          sourceMode: extra.sourceMode !== undefined ? extra.sourceMode : state.sourceMode,
          followBottom: extra.followBottom !== undefined ? Boolean(extra.followBottom) : Boolean(state.followBottom),
          atBottom: extra.atBottom !== undefined ? Boolean(extra.atBottom) : isScrollAtBottomNow(),
          loading: Boolean(state.loading),
        };
        document.dispatchEvent(new CustomEvent('orca:agent-thread-state', { detail }));
      } catch {}
    }

    let domBuilt = false;
    let refs = null;
    let controlsController = null;

    function ensureDom() {
      const host = el('agent-thread-reader');
      if (!host) return null;
      if (domBuilt && refs && host.contains(refs.scrollEl)) return refs;

      // Sticky top header
      const header = document.createElement('header');
      header.className = 'agent-thread-head';

      const headLeft = document.createElement('div');
      headLeft.className = 'agent-thread-head-left';

      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.id = 'agent-thread-back-btn';
      backBtn.className = 'btn-secondary small agent-thread-back-btn';
      backBtn.title = '返回原任务 (Esc)';
      backBtn.append(makeSvg('arrowLeft'), document.createTextNode('返回原任务'));
      backBtn.addEventListener('click', () => close({ restoreFocus: true, restoreScroll: true }));

      const titleWrap = document.createElement('div');
      titleWrap.className = 'agent-thread-title-wrap';
      const titleRow = document.createElement('div');
      titleRow.className = 'agent-thread-title-row';
      const statusDot = document.createElement('span');
      statusDot.className = 'roster-dot';
      statusDot.setAttribute('aria-hidden', 'true');
      const titleEl = document.createElement('h2');
      titleEl.id = 'agent-thread-title';
      titleEl.className = 'agent-thread-title';
      const agentBadge = document.createElement('span');
      agentBadge.className = 'agent-thread-agent-tag hidden';
      const statusPill = document.createElement('span');
      statusPill.id = 'agent-thread-status-pill';
      statusPill.className = 'pill';
      const histBadge = document.createElement('span');
      histBadge.className = 'pill warn hidden';
      histBadge.textContent = '历史只读';
      titleRow.append(statusDot, titleEl, agentBadge, statusPill, histBadge);

      const metaRow = document.createElement('div');
      metaRow.id = 'agent-thread-meta';
      metaRow.className = 'agent-thread-meta';
      titleWrap.append(titleRow, metaRow);
      headLeft.append(backBtn, titleWrap);

      const headRight = document.createElement('div');
      headRight.className = 'agent-thread-head-right';
      const actionsSlot = document.createElement('div');
      actionsSlot.id = 'agent-thread-actions';
      actionsSlot.className = 'agent-thread-actions';
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.id = 'agent-thread-refresh-btn';
      refreshBtn.className = 'icon-btn agent-thread-refresh-btn';
      refreshBtn.title = '重新加载任务回放';
      refreshBtn.setAttribute('aria-label', '重新加载任务回放');
      refreshBtn.append(makeSvg('refresh'));
      refreshBtn.addEventListener('click', () => {
        if (!isOpen) return;
        void fetchReplayForCurrent({ reset: true });
      });
      headRight.append(actionsSlot, refreshBtn);

      header.append(headLeft, headRight);

      // Restrained Codex Quota-Wait Banner (sticky above scroll area; local-clock text-only countdown)
      const quotaBanner = document.createElement('div');
      quotaBanner.id = 'agent-thread-quota-banner';
      quotaBanner.className = 'quota-wait-banner at-quota-banner hidden';
      quotaBanner.setAttribute('role', 'status');
      quotaBanner.setAttribute('aria-live', 'polite');

      const quotaMain = document.createElement('div');
      quotaMain.className = 'quota-wait-main';
      const quotaIconWrap = document.createElement('span');
      quotaIconWrap.className = 'quota-wait-icon';
      quotaIconWrap.append(makeSvg('clock'));
      const quotaTextWrap = document.createElement('div');
      quotaTextWrap.className = 'quota-wait-text';
      const quotaTitle = document.createElement('div');
      quotaTitle.className = 'quota-wait-title';
      const quotaDetail = document.createElement('div');
      quotaDetail.className = 'quota-wait-detail';
      quotaDetail.dataset.quotaCountdown = '1';
      const quotaError = document.createElement('div');
      quotaError.id = 'agent-thread-quota-error';
      quotaError.className = 'quota-wait-inline-err hidden';
      quotaTextWrap.append(quotaTitle, quotaDetail, quotaError);
      quotaMain.append(quotaIconWrap, quotaTextWrap);

      const quotaActions = document.createElement('div');
      quotaActions.className = 'quota-wait-actions';
      const quotaCancelBtn = document.createElement('button');
      quotaCancelBtn.type = 'button';
      quotaCancelBtn.id = 'agent-thread-quota-cancel-btn';
      quotaCancelBtn.className = 'btn-danger-ghost small quota-wait-cancel-btn';
      quotaCancelBtn.title = '取消自动恢复并停止当前子任务（不影响同轮其他子任务）';
      quotaCancelBtn.append(makeSvg('stop'), document.createTextNode('取消自动恢复（停止当前任务）'));
      const quotaAnalyticsBtn = document.createElement('button');
      quotaAnalyticsBtn.type = 'button';
      quotaAnalyticsBtn.id = 'agent-thread-quota-analytics-btn';
      quotaAnalyticsBtn.className = 'btn-ghost small quota-wait-stats-btn';
      quotaAnalyticsBtn.title = '前往统计页查看（不会自动查询额度）';
      quotaAnalyticsBtn.textContent = '查看额度统计';
      quotaAnalyticsBtn.addEventListener('click', () => {
        onOpenAnalytics?.();
      });
      quotaActions.append(quotaCancelBtn, quotaAnalyticsBtn);
      quotaBanner.append(quotaMain, quotaActions);

      // Active Todo Strip (in-place Q&A or Approval for THIS task when active)
      const todoHost = document.createElement('div');
      todoHost.id = 'agent-thread-todo-host';
      todoHost.className = 'agent-thread-todo-host hidden';

      // Scrollable wide reading body
      const scrollWrap = document.createElement('div');
      scrollWrap.className = 'agent-thread-scroll-wrap';

      const scrollEl = document.createElement('div');
      scrollEl.id = 'agent-thread-scroll';
      scrollEl.className = 'agent-thread-scroll';
      scrollEl.tabIndex = 0;
      scrollEl.setAttribute('aria-label', '子任务完整会话流');

      const inner = document.createElement('div');
      inner.className = 'agent-thread-inner';

      const dispatchCard = document.createElement('section');
      dispatchCard.id = 'agent-thread-dispatch';
      dispatchCard.className = 'agent-thread-dispatch';
      dispatchCard.setAttribute('aria-label', '派发目标与任务说明');

      const noticeBanner = document.createElement('div');
      noticeBanner.id = 'agent-thread-notice';
      noticeBanner.className = 'agent-thread-notice hidden';
      noticeBanner.setAttribute('role', 'status');

      const timelineHost = document.createElement('div');
      timelineHost.id = 'agent-thread-timeline';
      timelineHost.className = 'agent-thread-timeline';

      const emptyState = document.createElement('div');
      emptyState.id = 'agent-thread-empty';
      emptyState.className = 'agent-thread-empty hidden';

      inner.append(dispatchCard, noticeBanner, timelineHost, emptyState);
      scrollEl.append(inner);

      const jumpLatestBtn = document.createElement('button');
      jumpLatestBtn.type = 'button';
      jumpLatestBtn.id = 'agent-thread-jump-latest';
      jumpLatestBtn.className = 'agent-thread-jump-latest hidden';
      jumpLatestBtn.append(makeSvg('arrowDown'), document.createTextNode('回到最新'));
      jumpLatestBtn.addEventListener('click', () => {
        state.followBottom = true;
        state.pendingRestoreScrollTop = null;
        state.unreadCount = 0;
        scrollToBottomNow();
        updateJumpLatestButton();
        captureCurrentReadingAnchor();
        state.lastEmittedAtBottom = true;
        emitLifecycleState('scroll-state', { atBottom: true, followBottom: true });
      });

      scrollEl.addEventListener('scroll', () => {
        if (!isOpen || state.loading) return;
        const distFromBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
        const atBottom = distFromBottom <= NEAR_BOTTOM_PX;
        if (atBottom) {
          if (!state.followBottom || state.unreadCount > 0) {
            state.followBottom = true;
            state.unreadCount = 0;
            updateJumpLatestButton();
          }
        } else if (state.followBottom) {
          state.followBottom = false;
          updateJumpLatestButton();
        }
        captureCurrentReadingAnchor();
        if (state.lastEmittedAtBottom !== atBottom) {
          state.lastEmittedAtBottom = atBottom;
          emitLifecycleState('scroll-state', { atBottom });
        }
      }, { passive: true });

      scrollWrap.append(scrollEl, jumpLatestBtn);

      // Quiet read-only footer (or U7 targeted turn-boundary control bar when live worker guarantees exact delivery)
      const footer = document.createElement('footer');
      footer.id = 'agent-thread-footer';
      footer.className = 'agent-thread-footer';
      const footerIcon = makeSvg('lock');
      const footerText = document.createElement('span');
      footerText.className = 'agent-thread-footer-text';
      footer.append(footerIcon, footerText);

      if (typeof root.createAgentThreadControls === 'function') {
        controlsController = root.createAgentThreadControls({
          host: footer,
          desktop,
          redactDisplayText,
          onControlStateChanged: () => {
            if (isOpen) renderNow({ isLiveDelta: false });
          },
        });
      }

      host.replaceChildren(header, quotaBanner, todoHost, scrollWrap, footer);
      domBuilt = true;
      refs = {
        host,
        header,
        quotaBanner,
        quotaTitle,
        quotaDetail,
        quotaError,
        quotaCancelBtn,
        quotaAnalyticsBtn,
        backBtn,
        statusDot,
        titleEl,
        agentBadge,
        statusPill,
        histBadge,
        metaRow,
        actionsSlot,
        refreshBtn,
        todoHost,
        scrollEl,
        inner,
        dispatchCard,
        noticeBanner,
        timelineHost,
        emptyState,
        jumpLatestBtn,
        footer,
        footerText,
      };
      return refs;
    }

    function scrollToBottomNow() {
      if (!refs?.scrollEl) return;
      refs.scrollEl.scrollTop = refs.scrollEl.scrollHeight;
    }

    function updateJumpLatestButton() {
      if (!refs?.jumpLatestBtn) return;
      const sc = refs.scrollEl;
      const hasOverflow = sc && (sc.scrollHeight - sc.clientHeight > NEAR_BOTTOM_PX);
      const show = Boolean(!state.followBottom && hasOverflow);
      refs.jumpLatestBtn.classList.toggle('hidden', !show);
      const label = state.unreadCount > 0 ? `回到最新 · ${state.unreadCount} 条更新` : '回到最新';
      const textNode = refs.jumpLatestBtn.lastChild;
      if (textNode && textNode.nodeType === 3) {
        if (textNode.nodeValue !== label) textNode.nodeValue = label;
      } else {
        refs.jumpLatestBtn.replaceChildren(makeSvg('arrowDown'), document.createTextNode(label));
      }
    }

    function resolveCurrentTaskContext() {
      const ctx = typeof getContext === 'function' ? getContext() : null;
      if (!ctx) return null;
      const draft = ctx.draft || null;
      const runDetail = (ctx.runDetail && ctx.runDetail.runId === state.runId) ? ctx.runDetail : null;
      const allTasks = Array.isArray(runDetail?.tasks) && runDetail.tasks.length
        ? runDetail.tasks
        : (Array.isArray(draft?.plan) ? draft.plan : []);
      const item = allTasks.find(t => t && t.taskId === state.taskId) || null;
      const ws = (runDetail?.workspaces || []).find(w => w.taskId === state.taskId) || null;
      const isHistorical = Boolean(ctx.isHistorical);
      const projectRoot = runDetail?.projectRoot || draft?.projectRoot || ctx.projectRoot || '';
      return { draft, runDetail, allTasks, item, ws, isHistorical, projectRoot };
    }

    function mergeEventsIntoState(newEvents, { replace = false } = {}) {
      if (replace) {
        state.eventsById.clear();
        state.orderedEvents = [];
        state.replayedCursor = 0;
      }
      let added = 0;
      let outOfOrder = false;
      let lastSeq = state.orderedEvents.length
        ? (Number(state.orderedEvents[state.orderedEvents.length - 1]?.seq) || 0)
        : 0;

      for (const evt of newEvents || []) {
        if (!evt || typeof evt !== 'object') continue;
        if (evt.taskId !== state.taskId) continue;
        if (evt.runId && state.runId && evt.runId !== state.runId) continue;
        if (!ALLOWED_EVENT_TYPES.has(evt.type)) continue;
        const id = String(evt.eventId || `seq-${evt.seq ?? ''}-${evt.type}-${state.eventsById.size}`);
        if (state.eventsById.has(id)) continue;
        state.eventsById.set(id, evt);
        const seqNum = Number(evt.seq) || 0;
        if (seqNum > state.replayedCursor) state.replayedCursor = seqNum;
        if (seqNum && lastSeq && seqNum < lastSeq) outOfOrder = true;
        if (seqNum > lastSeq) lastSeq = seqNum;
        state.orderedEvents.push(evt);
        added += 1;
      }

      if (outOfOrder || replace) {
        state.orderedEvents.sort((a, b) => {
          const sa = Number(a?.seq) || 0;
          const sb = Number(b?.seq) || 0;
          if (sa !== sb) return sa - sb;
          const ta = a?.timestamp ? Date.parse(a.timestamp) : 0;
          const tb = b?.timestamp ? Date.parse(b.timestamp) : 0;
          return ta - tb;
        });
      }
      return added;
    }

    async function fetchReplayForCurrent({ reset = false } = {}) {
      const capturedSeq = openSeq;
      const capturedRunId = state.runId;
      const capturedTaskId = state.taskId;
      if (!capturedRunId || !capturedTaskId) return;

      state.loading = true;
      state.loadError = '';
      if (reset) {
        state.truncatedByLimit = false;
      }
      renderNow({ isLiveDelta: false });

      try {
        if (typeof desktop?.replayEvents !== 'function') {
          if (capturedSeq !== openSeq || !isOpen) return;
          state.loading = false;
          renderNow({ isLiveDelta: false });
          if (state.followBottom) {
            scrollToBottomNow();
          } else if (state.pendingRestoreScrollTop !== null && refs?.scrollEl) {
            const maxTop = Math.max(0, refs.scrollEl.scrollHeight - refs.scrollEl.clientHeight);
            refs.scrollEl.scrollTop = Math.min(state.pendingRestoreScrollTop, maxTop);
            state.pendingRestoreScrollTop = null;
          }
          updateJumpLatestButton();
          captureCurrentReadingAnchor();
          const atBottomNow = isScrollAtBottomNow();
          state.lastEmittedAtBottom = atBottomNow;
          emitLifecycleState('settled', { atBottom: atBottomNow });
          return;
        }
        let cursor = reset ? 0 : state.replayedCursor;
        const collected = [];
        let hasMoreAfterCap = false;

        for (let page = 0; page < MAX_REPLAY_PAGES; page += 1) {
          const res = await desktop.replayEvents(capturedRunId, cursor, MAX_REPLAY_PAGE_LIMIT, {
            taskId: capturedTaskId,
          });
          // Guard against task/run/conversation switch or close while IPC was in flight
          if (capturedSeq !== openSeq || !isOpen || state.runId !== capturedRunId || state.taskId !== capturedTaskId) {
            return;
          }
          const batch = Array.isArray(res?.events) ? res.events : [];
          collected.push(...batch);
          const nextCursor = Number(res?.cursor) || cursor;
          if (nextCursor > cursor) cursor = nextCursor;
          const pageHasMore = typeof res?.hasMore === 'boolean'
            ? res.hasMore
            : batch.length >= MAX_REPLAY_PAGE_LIMIT;
          if (!pageHasMore || batch.length === 0) {
            hasMoreAfterCap = false;
            break;
          }
          if (page === MAX_REPLAY_PAGES - 1) {
            hasMoreAfterCap = true;
          }
        }

        if (capturedSeq !== openSeq || !isOpen || state.runId !== capturedRunId || state.taskId !== capturedTaskId) {
          return;
        }
        state.loading = false;
        state.truncatedByLimit = hasMoreAfterCap;
        // Merge (do NOT drop live events that arrived while replay IPC was in flight)
        mergeEventsIntoState(collected, { replace: false });
        renderNow({ isLiveDelta: false });
        if (state.followBottom) {
          scrollToBottomNow();
        } else if (state.pendingRestoreScrollTop !== null && refs?.scrollEl) {
          const maxTop = Math.max(0, refs.scrollEl.scrollHeight - refs.scrollEl.clientHeight);
          refs.scrollEl.scrollTop = Math.min(state.pendingRestoreScrollTop, maxTop);
          state.pendingRestoreScrollTop = null;
        }
        updateJumpLatestButton();
        captureCurrentReadingAnchor();
        const atBottomNow = isScrollAtBottomNow();
        state.lastEmittedAtBottom = atBottomNow;
        emitLifecycleState('settled', { atBottom: atBottomNow });
      } catch (err) {
        if (capturedSeq !== openSeq || !isOpen || state.runId !== capturedRunId || state.taskId !== capturedTaskId) {
          return;
        }
        state.loading = false;
        state.loadError = redactDisplayText(String(err?.message || '事件回放加载失败'));
        renderNow({ isLiveDelta: false });
        if (state.pendingRestoreScrollTop !== null && refs?.scrollEl) {
          const maxTop = Math.max(0, refs.scrollEl.scrollHeight - refs.scrollEl.clientHeight);
          refs.scrollEl.scrollTop = Math.min(state.pendingRestoreScrollTop, maxTop);
          state.pendingRestoreScrollTop = null;
        }
        updateJumpLatestButton();
        const atBottomNow = isScrollAtBottomNow();
        state.lastEmittedAtBottom = atBottomNow;
        emitLifecycleState('settled', { atBottom: atBottomNow });
      }
    }

    function renderHeader(ctx) {
      const { item, allTasks, runDetail, draft, isHistorical } = ctx;
      const baseStatus = item
        ? deriveTaskVisualStatus(item, allTasks, runDetail, draft)
        : { key: 'unknown', label: '任务不可用', tone: 'muted', dotCls: '', active: false };
      const liveCtrl = controlsController?.getLiveState?.() || null;
      const ctrlMatches = Boolean(liveCtrl && liveCtrl.runId === state.runId && liveCtrl.taskId === state.taskId);
      const effectiveQuotaWait = (!isHistorical && item?.state === 'RUNNING')
        ? (root.SuperAgentSidebar?.sanitizeQuotaWait?.(
          ctrlMatches && liveCtrl?.quotaWait !== undefined ? liveCtrl.quotaWait : item?.quotaWait,
        ) || null)
        : null;
      const effectivePauseState = (ctrlMatches && liveCtrl.supported)
        ? liveCtrl.pauseState
        : (!effectiveQuotaWait && item?.state === 'RUNNING' && item?.attemptState === 'PAUSED' ? 'paused' : 'none');
      let status = baseStatus;
      if (effectivePauseState === 'paused') {
        status = { ...baseStatus, key: 'paused', label: '已暂停（轮次边界）', tone: 'warn', dotCls: 'waiting', active: false };
      } else if (effectivePauseState === 'pause_requested') {
        status = { ...baseStatus, key: 'pause_requested', label: '已请求暂停', tone: 'warn', dotCls: 'running pulse', active: true };
      } else if (effectivePauseState === 'resume_waiting_slot') {
        status = { ...baseStatus, key: 'resume_waiting_slot', label: '等待空位继续', tone: 'info', dotCls: 'queued', active: false };
      } else if (effectiveQuotaWait) {
        const pres = root.SuperAgentSidebar?.buildQuotaWaitPresentation?.(effectiveQuotaWait);
        if (pres) {
          status = {
            ...baseStatus,
            key: `quota_${pres.status}`,
            label: pres.status === 'waiting'
              ? '等待 Codex 额度恢复'
              : (pres.status === 'waiting_slot' ? '等待空位继续' : '已到重置时间，正在继续'),
            tone: pres.badgeTone,
            dotCls: pres.dotCls,
            active: Boolean(pres.activeAnimation),
          };
        }
      }

      const roleText = item ? formatTaskDisplayName(item) : '子任务会话';
      const agentText = item?.roleName ? (item.agent || item.agentId || '') : '';
      const attemptCount = Math.max(1, Number(item?.attemptNo || 0), (item?.retryCount || 0) + 1);
      const retryPart = (item?.retryCount || 0) > 0 ? `第 ${attemptCount} 轮 · 已重试 ${item.retryCount} 次` : (item?.attemptNo ? `第 ${item.attemptNo} 轮` : '');
      const timePart = item?.startedAt
        ? `耗时 ${formatElapsed(item.startedAt, status.active ? null : item.endedAt)}`
        : '';
      const metaParts = [retryPart, timePart, item?.latestTool && status.active ? `正在调用：${redactDisplayText(item.latestTool)}` : ''].filter(Boolean);
      const metaText = metaParts.join(' · ') || '等待执行记录';

      const headerSig = JSON.stringify([
        state.runId,
        state.taskId,
        roleText,
        agentText,
        status.key,
        status.label,
        status.tone,
        isHistorical,
        item?.state || '',
        item?.retryCount || 0,
        item?.version || 0,
        metaText,
      ]);

      if (state.lastHeaderSig !== headerSig) {
        state.lastHeaderSig = headerSig;
        refs.statusDot.className = `roster-dot${status.dotCls ? ` ${status.dotCls}` : ''}`;
        refs.titleEl.textContent = roleText;
        refs.agentBadge.textContent = agentText;
        refs.agentBadge.classList.toggle('hidden', !agentText);
        refs.statusPill.className = `pill${status.tone ? ` ${status.tone}` : ''}`;
        refs.statusPill.textContent = status.label;
        refs.histBadge.classList.toggle('hidden', !isHistorical);
        refs.metaRow.textContent = metaText;

        // Read-only diff inspection + navigation back to canonical task controls (no duplicate Start/Retry/Stop here)
        const actionBtns = [];
        const diffArt = (runDetail?.artifacts || []).find(a => a.taskId === item?.taskId && a.kind === 'git_diff' && a.content) || null;
        if (diffArt && item) {
          const diffBtn = document.createElement('button');
          diffBtn.type = 'button';
          diffBtn.className = 'btn-secondary small';
          diffBtn.dataset.action = 'view-diff';
          diffBtn.textContent = '查看变更 Diff';
          diffBtn.addEventListener('click', () => onViewDiff?.(item, diffArt));
          actionBtns.push(diffBtn);
        }
        const hasCanonicalTaskControl = Boolean(
          item
          && !isHistorical
          && (
            item.state === 'RUNNING'
            || (item.state === 'READY' && item.kind !== 'merge')
            || (['FAILED', 'INTERRUPTED'].includes(item.state) && (item.retryCount ?? 0) < (item.maxRetries ?? 2))
          ),
        );
        if (hasCanonicalTaskControl) {
          const gotoTaskBtn = document.createElement('button');
          gotoTaskBtn.type = 'button';
          gotoTaskBtn.className = 'btn-secondary small';
          gotoTaskBtn.dataset.action = 'goto-task-actions';
          gotoTaskBtn.title = '返回原任务卡片查看并操作执行控制';
          gotoTaskBtn.textContent = '前往原任务操作';
          gotoTaskBtn.addEventListener('click', () => {
            const targetItem = item;
            close({ restoreFocus: false, restoreScroll: false });
            onNavigateToTaskActions?.(targetItem);
          });
          actionBtns.push(gotoTaskBtn);
        }
        refs.actionsSlot.replaceChildren(...actionBtns);
      }

      // Render restrained Codex Quota-Wait banner strictly scoped to THIS (runId, taskId, attemptId)
      if (refs.quotaBanner) {
        const activeAttemptId = (ctrlMatches && liveCtrl?.attemptId) ? liveCtrl.attemptId : (item?.attemptId || '');
        const bannerTargetKey = `${state.convId}::${state.runId}::${state.taskId}::${activeAttemptId}`;
        const bannerSig = effectiveQuotaWait
          ? JSON.stringify([
            bannerTargetKey,
            effectiveQuotaWait.status,
            effectiveQuotaWait.resetAt || '',
            state.quotaCancelInFlightKey === bannerTargetKey,
            state.quotaBannerError || '',
          ])
          : 'hidden';

        if (state.lastQuotaBannerSig !== bannerSig) {
          state.lastQuotaBannerSig = bannerSig;
          if (!effectiveQuotaWait) {
            refs.quotaBanner.classList.add('hidden');
            refs.quotaBanner.classList.remove('is-waiting', 'is-waiting-slot', 'is-resuming');
            delete refs.quotaDetail.dataset.quotaResetAt;
            delete refs.quotaDetail.dataset.quotaStatus;
            refs.quotaError.textContent = '';
            refs.quotaError.classList.add('hidden');
            refs.quotaCancelBtn.onclick = null;
          } else {
            const pres = root.SuperAgentSidebar?.buildQuotaWaitPresentation?.(effectiveQuotaWait);
            refs.quotaBanner.classList.remove('hidden', 'is-waiting', 'is-waiting-slot', 'is-resuming');
            refs.quotaBanner.classList.add(
              effectiveQuotaWait.status === 'waiting_slot'
                ? 'is-waiting-slot'
                : (effectiveQuotaWait.status === 'resuming' ? 'is-resuming' : 'is-waiting'),
            );
            refs.quotaTitle.textContent = effectiveQuotaWait.status === 'waiting_slot'
              ? '排队等待执行空位'
              : (effectiveQuotaWait.status === 'resuming' ? '正在原会话尝试继续' : '预计重置后自动继续');
            refs.quotaDetail.dataset.quotaResetAt = effectiveQuotaWait.resetAt || '';
            refs.quotaDetail.dataset.quotaStatus = effectiveQuotaWait.status;
            refs.quotaDetail.textContent = pres?.detailText || '等待 Codex 额度重置后尝试自动继续';

            const errText = state.quotaBannerError || '';
            refs.quotaError.textContent = errText;
            refs.quotaError.classList.toggle('hidden', !errText);

            const isCancelling = state.quotaCancelInFlightKey === bannerTargetKey;
            refs.quotaCancelBtn.disabled = isCancelling;
            const cancelLabel = isCancelling ? '停止中…' : '取消自动恢复（停止当前任务）';
            const btnLast = refs.quotaCancelBtn.lastChild;
            if (btnLast && btnLast.nodeType === 3 && btnLast.nodeValue !== cancelLabel) {
              btnLast.nodeValue = cancelLabel;
            }
            const capturedSpec = {
              convId: state.convId,
              runId: state.runId,
              taskId: state.taskId,
              attemptId: activeAttemptId,
              expectedVersion: item?.version ?? null,
              targetKey: bannerTargetKey,
            };
            refs.quotaCancelBtn.onclick = async () => {
              // Strictly verify current target has not switched, expired, or settled before cancelling
              const liveCtx = resolveCurrentTaskContext();
              const curItem = liveCtx?.item || null;
              const curCtrl = controlsController?.getLiveState?.() || null;
              const curAttempt = (curCtrl && curCtrl.runId === state.runId && curCtrl.taskId === state.taskId && curCtrl.attemptId)
                ? curCtrl.attemptId
                : (curItem?.attemptId || '');
              const curQw = (!liveCtx?.isHistorical && curItem?.state === 'RUNNING')
                ? (root.SuperAgentSidebar?.sanitizeQuotaWait?.(
                  curCtrl && curCtrl.runId === state.runId && curCtrl.taskId === state.taskId && curCtrl.quotaWait !== undefined
                    ? curCtrl.quotaWait
                    : curItem?.quotaWait,
                ) || null)
                : null;
              if (
                !liveCtx
                || liveCtx.isHistorical
                || !capturedSpec.taskId
                || !capturedSpec.runId
                || !capturedSpec.attemptId
                || state.convId !== capturedSpec.convId
                || state.runId !== capturedSpec.runId
                || state.taskId !== capturedSpec.taskId
                || curItem?.state !== 'RUNNING'
                || (curAttempt && curAttempt !== capturedSpec.attemptId)
                || !curQw
              ) {
                state.quotaBannerError = '当前等待状态已变化、缺少有效定位或已过期，已拦截取消操作。';
                state.lastQuotaBannerSig = '';
                renderNow({ isLiveDelta: false });
                return;
              }
              if (state.quotaCancelInFlightKey === capturedSpec.targetKey) return;
              state.quotaCancelInFlightKey = capturedSpec.targetKey;
              state.quotaBannerError = '';
              state.lastQuotaBannerSig = '';
              renderNow({ isLiveDelta: false });
              try {
                const cancelPayload = {
                  conversationId: capturedSpec.convId,
                  runId: capturedSpec.runId,
                  taskId: capturedSpec.taskId,
                  attemptId: capturedSpec.attemptId,
                  expectedVersion: capturedSpec.expectedVersion ?? undefined,
                  requireQuotaWait: true,
                };
                if (typeof onCancelTaskQuotaWait === 'function') {
                  await onCancelTaskQuotaWait(cancelPayload);
                } else {
                  await desktop.cancel(cancelPayload);
                }
              } catch (err) {
                if (state.runId === capturedSpec.runId && state.taskId === capturedSpec.taskId) {
                  const raw = String(err?.message || '停止失败').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
                  state.quotaBannerError = redactDisplayText(raw || '停止失败');
                }
              } finally {
                if (state.quotaCancelInFlightKey === capturedSpec.targetKey) {
                  state.quotaCancelInFlightKey = '';
                }
                state.lastQuotaBannerSig = '';
                if (isOpen) renderNow({ isLiveDelta: false });
              }
            };
          }
          try {
            document.dispatchEvent(new CustomEvent('orca:quota-countdown-sync'));
          } catch {}
        }
      }

      const hasPendingQuestion = Boolean(
        item
        && !isHistorical
        && (
          (item.pendingQuestion && item.pendingQuestion.status === 'pending')
          || (runDetail?.questions || []).some(q => q.taskId === item.taskId && q.status === 'pending')
        ),
      );
      if (controlsController) {
        controlsController.syncContext({
          convId: state.convId,
          runId: state.runId,
          taskId: state.taskId,
          targetName: roleText,
          item,
          isHistorical,
          hasPendingQuestion,
        });
      } else {
        const footerText = isHistorical
          ? '历史轮次只读回放 · 仅展示已记录的公开内容'
          : (hasPendingQuestion
            ? '子任务会话阅读区 · 可在上方答复当前提问；审批与任务控制请返回主会话'
            : '子任务只读阅读区 · 仅展示公开回复与工具轨迹；审批与执行操作请返回主会话');
        if (state.lastFooterSig !== footerText) {
          state.lastFooterSig = footerText;
          refs.footerText.textContent = footerText;
        }
      }

      return status;
    }

    function renderActiveTodos(ctx) {
      const { item, runDetail, isHistorical } = ctx;
      if (!item || isHistorical) {
        if (state.lastTodoSig !== 'empty') {
          state.lastTodoSig = 'empty';
          refs.todoHost.replaceChildren();
          refs.todoHost.classList.add('hidden');
        }
        return;
      }

      const pendingQuestion = item.pendingQuestion && item.pendingQuestion.status === 'pending'
        ? item.pendingQuestion
        : (runDetail?.questions || []).find(q => q.taskId === item.taskId && q.status === 'pending') || null;
      const pendingApprovals = (runDetail?.approvals || []).filter(
        ap => ap && ap.decision === 'pending' && (ap.taskId === item.taskId || ap.payload?.taskId === item.taskId),
      );

      const todoSig = JSON.stringify([
        pendingQuestion ? [pendingQuestion.id, pendingQuestion.question, pendingQuestion.context || ''] : null,
        pendingApprovals.map(ap => [ap.id, ap.title, ap.kind]),
      ]);

      if (todoSig === state.lastTodoSig) return;
      state.lastTodoSig = todoSig;

      if (!pendingQuestion && pendingApprovals.length === 0) {
        refs.todoHost.replaceChildren();
        refs.todoHost.classList.add('hidden');
        return;
      }

      const nodes = [];

      if (pendingQuestion) {
        const qCard = document.createElement('div');
        qCard.className = 'agent-thread-todo-card is-question';
        qCard.dataset.questionId = pendingQuestion.id;

        const qHead = document.createElement('div');
        qHead.className = 'agent-thread-todo-head';
        const qBadge = document.createElement('span');
        qBadge.className = 'pill warn';
        qBadge.textContent = '待答复问题';
        const qText = document.createElement('strong');
        qText.className = 'agent-thread-todo-title';
        qText.textContent = redactDisplayText(pendingQuestion.question || '');
        qHead.append(qBadge, qText);
        qCard.append(qHead);

        if (pendingQuestion.context) {
          const ctxEl = document.createElement('div');
          ctxEl.className = 'agent-thread-todo-sub';
          ctxEl.textContent = redactDisplayText(pendingQuestion.context);
          qCard.append(ctxEl);
        }

        const formRow = document.createElement('div');
        formRow.className = 'agent-thread-qa-form';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'text-input agent-thread-qa-input';
        input.placeholder = '输入答复以继续当前子任务…';
        input.setAttribute('aria-label', '答复子任务问题');
        const submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.className = 'btn-primary small';
        submitBtn.textContent = '提交答复';
        const errEl = document.createElement('div');
        errEl.className = 'agent-thread-todo-err hidden';

        const doSubmit = async () => {
          const ans = input.value.trim();
          if (!ans) {
            input.focus();
            return;
          }
          input.disabled = true;
          submitBtn.disabled = true;
          errEl.classList.add('hidden');
          try {
            await onAnswerQuestion?.(pendingQuestion.id, ans);
          } catch (err) {
            input.disabled = false;
            submitBtn.disabled = false;
            errEl.textContent = redactDisplayText(String(err?.message || '提交答复失败'));
            errEl.classList.remove('hidden');
          }
        };
        submitBtn.addEventListener('click', () => void doSubmit());
        input.addEventListener('keydown', e => {
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            void doSubmit();
          }
        });
        formRow.append(input, submitBtn);
        qCard.append(formRow, errEl);
        nodes.push(qCard);
      }

      for (const ap of pendingApprovals) {
        const aCard = document.createElement('div');
        aCard.className = 'agent-thread-todo-card is-approval';
        aCard.dataset.approvalId = ap.id;

        const aHead = document.createElement('div');
        aHead.className = 'agent-thread-todo-head';
        const aBadge = document.createElement('span');
        aBadge.className = 'pill warn';
        aBadge.textContent = '待人工审批';
        const aTitle = document.createElement('strong');
        aTitle.className = 'agent-thread-todo-title';
        aTitle.textContent = redactDisplayText(ap.title || '待确认操作');
        aHead.append(aBadge, aTitle);

        const aSub = document.createElement('div');
        aSub.className = 'agent-thread-todo-sub';
        aSub.textContent = '需在主会话审批区核对完整上下文与风险证据后再做决定。';

        const aBtns = document.createElement('div');
        aBtns.className = 'agent-thread-todo-actions';
        const gotoApprovalBtn = document.createElement('button');
        gotoApprovalBtn.type = 'button';
        gotoApprovalBtn.className = 'btn-primary small';
        gotoApprovalBtn.dataset.action = 'goto-approval';
        gotoApprovalBtn.textContent = '前往主会话审批';
        gotoApprovalBtn.addEventListener('click', () => {
          const targetAp = ap;
          const targetItem = item;
          const targetCtx = { convId: state.convId, runId: state.runId, approvalId: ap.id };
          close({ restoreFocus: false, restoreScroll: false });
          onNavigateToApproval?.(targetAp, targetItem, targetCtx);
        });
        aBtns.append(gotoApprovalBtn);
        aCard.append(aHead, aSub, aBtns);
        nodes.push(aCard);
      }

      refs.todoHost.replaceChildren(...nodes);
      refs.todoHost.classList.remove('hidden');
    }

    function renderDispatchSection(ctx) {
      const { item, ws } = ctx;
      if (!item) {
        refs.dispatchCard.classList.add('hidden');
        return;
      }
      refs.dispatchCard.classList.remove('hidden');

      const objective = redactDisplayText(String(item.objective || item.task || '未提供派发目标'));
      const acceptance = redactDisplayText(String(item.acceptance || ''));
      const createdTime = formatShortTime(item.created || item.startedAt);
      const techItems = [
        item.planKey ? ['任务标识', item.planKey] : null,
        item.mode ? ['执行模式', item.mode] : null,
        ws?.branch ? ['工作分支', ws.branch] : null,
        item.sessionRef ? ['Session', item.sessionRef] : null,
        Array.isArray(item.dependsOn) && item.dependsOn.length ? ['依赖任务', item.dependsOn.join(', ')] : null,
      ].filter(Boolean);

      const sig = JSON.stringify([state.runId, state.taskId, objective, acceptance, createdTime, techItems]);
      if (sig === state.lastDispatchSig) return;
      state.lastDispatchSig = sig;

      const head = document.createElement('div');
      head.className = 'agent-thread-dispatch-head';
      const label = document.createElement('span');
      label.className = 'agent-thread-dispatch-label';
      label.textContent = '派发目标';
      const timeSpan = document.createElement('span');
      timeSpan.className = 'agent-thread-time';
      timeSpan.textContent = createdTime;
      head.append(label, timeSpan);

      const body = document.createElement('div');
      body.className = 'agent-thread-dispatch-body';
      body.textContent = objective;

      const extras = document.createElement('div');
      extras.className = 'agent-thread-dispatch-extras';

      if (acceptance) {
        const det = document.createElement('details');
        det.className = 'agent-thread-disclosure';
        const accKey = `dispatch-acc::${state.runId}:${state.taskId}`;
        det.open = Boolean(disclosureOpen.get(accKey));
        det.addEventListener('toggle', () => setDisclosureOpen(accKey, det.open));
        const sum = document.createElement('summary');
        sum.textContent = '验收标准';
        const content = document.createElement('div');
        content.className = 'agent-thread-disclosure-body';
        content.textContent = acceptance;
        det.append(sum, content);
        extras.append(det);
      }

      if (techItems.length) {
        const det = document.createElement('details');
        det.className = 'agent-thread-disclosure';
        const techKey = `dispatch-tech::${state.runId}:${state.taskId}`;
        det.open = Boolean(disclosureOpen.get(techKey));
        det.addEventListener('toggle', () => setDisclosureOpen(techKey, det.open));
        const sum = document.createElement('summary');
        sum.textContent = '技术上下文';
        const dl = document.createElement('dl');
        dl.className = 'agent-thread-tech-dl';
        for (const [k, v] of techItems) {
          const row = document.createElement('div');
          row.className = 'agent-thread-tech-row';
          const dt = document.createElement('dt');
          dt.textContent = k;
          const dd = document.createElement('dd');
          dd.textContent = redactDisplayText(String(v));
          row.append(dt, dd);
          dl.append(row);
        }
        det.append(sum, dl);
        extras.append(det);
      }

      refs.dispatchCard.replaceChildren(head, body, ...(extras.childNodes.length ? [extras] : []));
    }

    function createOrPatchEntryNode(existingNode, entry) {
      if (entry.kind === 'assistant') {
        let node = existingNode;
        if (!node || node.dataset.entryKind !== 'assistant') {
          node = document.createElement('article');
          node.className = 'agent-thread-entry agent-thread-assistant';
          node.dataset.entryKey = entry.key;
          node.dataset.entryKind = 'assistant';

          const meta = document.createElement('div');
          meta.className = 'agent-thread-entry-head';
          const role = document.createElement('span');
          role.className = 'agent-thread-entry-role';
          role.textContent = '公开回复';
          const right = document.createElement('div');
          right.className = 'agent-thread-entry-head-right';
          const timeEl = document.createElement('span');
          timeEl.className = 'agent-thread-time';
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'text-btn agent-thread-copy-seg';
          copyBtn.textContent = '复制分段';
          copyBtn.addEventListener('click', () => {
            if (node._segText) copyToClipboard?.(node._segText, copyBtn);
          });
          right.append(timeEl, copyBtn);
          meta.append(role, right);

          const mdBody = document.createElement('div');
          mdBody.className = 'agent-thread-md md-body';

          const truncNote = document.createElement('div');
          truncNote.className = 'agent-thread-trunc-note hidden';
          truncNote.textContent = '当前分段已达长度上限，后续内容已截断。';

          node.append(meta, mdBody, truncNote);
          node._refs = { timeEl, mdBody, truncNote };
        }
        node._segText = entry.text;
        const timeStr = formatShortTime(entry.timestamp);
        if (node._refs.timeEl.textContent !== timeStr) node._refs.timeEl.textContent = timeStr;
        node._refs.truncNote.classList.toggle('hidden', !entry.truncated);
        if (typeof root.renderSafeMarkdownInto === 'function') {
          root.renderSafeMarkdownInto(node._refs.mdBody, entry.text, { streaming: Boolean(entry.streaming) });
          stripTerminalSendButtons(node._refs.mdBody);
        } else {
          node._refs.mdBody.textContent = entry.text;
        }
        return node;
      }

      if (entry.kind === 'tool') {
        let node = existingNode;
        const dKey = `tool-det::${state.runId}:${state.taskId}:${entry.key}`;
        if (!node || node.dataset.entryKind !== 'tool') {
          node = document.createElement('details');
          node.className = 'agent-thread-entry agent-thread-tool';
          node.dataset.entryKey = entry.key;
          node.dataset.entryKind = 'tool';
          node.open = Boolean(disclosureOpen.get(dKey));
          node.addEventListener('toggle', () => setDisclosureOpen(dKey, node.open));

          const summary = document.createElement('summary');
          summary.className = 'agent-thread-tool-summary';
          const caret = makeSvg('chevron');
          caret.classList.add('agent-thread-tool-caret');
          const icon = makeSvg('tool');
          const nameEl = document.createElement('span');
          nameEl.className = 'agent-thread-tool-name';
          const pathEl = document.createElement('span');
          pathEl.className = 'agent-thread-tool-path';
          const statusEl = document.createElement('span');
          statusEl.className = 'agent-thread-tool-status';
          const durEl = document.createElement('span');
          durEl.className = 'agent-thread-time';
          summary.append(caret, icon, nameEl, pathEl, statusEl, durEl);

          const body = document.createElement('div');
          body.className = 'agent-thread-tool-body';

          node.append(summary, body);
          node._refs = { nameEl, pathEl, statusEl, durEl, body, lastSig: '' };
        }
        const statusLabel = entry.status === 'failed'
          ? '调用失败'
          : (entry.status === 'finished' ? '已完成' : '执行中');
        const statusTone = entry.status === 'failed'
          ? 'danger'
          : (entry.status === 'finished' ? 'success' : 'info');
        const primaryPath = entry.locations[0] || '';
        const dur = formatDurationMs(entry.startedAt, entry.endedAt) || formatShortTime(entry.startedAt);
        const sig = JSON.stringify([entry.toolName, entry.status, entry.locations, entry.toolKind, entry.startedAt, entry.endedAt]);
        if (node._refs.lastSig !== sig) {
          node._refs.lastSig = sig;
          node.dataset.toolStatus = entry.status;
          node._refs.nameEl.textContent = entry.toolName;
          node._refs.pathEl.textContent = primaryPath;
          node._refs.pathEl.title = primaryPath;
          node._refs.pathEl.classList.toggle('hidden', !primaryPath);
          node._refs.statusEl.className = `agent-thread-tool-status tone-${statusTone}`;
          node._refs.statusEl.textContent = statusLabel;
          node._refs.durEl.textContent = dur;

          const detailRows = [];
          const addRow = (k, v) => {
            const r = document.createElement('div');
            r.className = 'agent-thread-tool-kv';
            const kl = document.createElement('span');
            kl.className = 'agent-thread-tool-k';
            kl.textContent = k;
            const vl = document.createElement('span');
            vl.className = 'agent-thread-tool-v';
            vl.textContent = v;
            r.append(kl, vl);
            detailRows.push(r);
          };
          addRow('状态', statusLabel);
          if (entry.toolKind) addRow('类型', entry.toolKind);
          if (entry.startedAt) addRow('开始时间', formatShortTime(entry.startedAt));
          if (entry.endedAt) addRow('结束时间', formatShortTime(entry.endedAt));
          if (entry.locations.length) {
            addRow('涉及路径', entry.locations.join(' · '));
          } else {
            addRow('涉及路径', '未上报文件路径（原始敏感参数已隐藏）');
          }
          node._refs.body.replaceChildren(...detailRows);
        }
        return node;
      }

      if (entry.kind === 'permission') {
        let node = existingNode;
        if (!node || node.dataset.entryKind !== 'permission') {
          node = document.createElement('div');
          node.className = 'agent-thread-entry agent-thread-perm';
          node.dataset.entryKey = entry.key;
          node.dataset.entryKind = 'permission';
          const icon = makeSvg('shield');
          const badge = document.createElement('span');
          badge.className = `pill ${entry.tone || 'muted'}`;
          badge.textContent = entry.badge;
          const title = document.createElement('span');
          title.className = 'agent-thread-perm-title';
          title.textContent = entry.title;
          const timeEl = document.createElement('span');
          timeEl.className = 'agent-thread-time';
          timeEl.textContent = formatShortTime(entry.timestamp);
          node.append(icon, badge, title, timeEl);
          if (entry.detail) {
            const sub = document.createElement('div');
            sub.className = 'agent-thread-perm-detail';
            sub.textContent = entry.detail;
            node.append(sub);
          }
        }
        return node;
      }

      if (entry.kind === 'question') {
        let node = existingNode;
        if (!node || node.dataset.entryKind !== 'question') {
          node = document.createElement('div');
          node.className = 'agent-thread-entry agent-thread-qa';
          node.dataset.entryKey = entry.key;
          node.dataset.entryKind = 'question';
          node._refs = { lastSig: '' };
        }
        const sig = JSON.stringify([entry.status, entry.question, entry.context, entry.answer, entry.resolutionReason, entry.askedAt, entry.answeredAt]);
        if (node._refs.lastSig !== sig) {
          node._refs.lastSig = sig;
          const head = document.createElement('div');
          head.className = 'agent-thread-qa-head';
          const icon = makeSvg('question');
          const badge = document.createElement('span');
          badge.className = `pill ${entry.status === 'pending' ? 'warn' : (entry.status === 'answered' ? 'success' : 'muted')}`;
          badge.textContent = QUESTION_STATUS_MAP[entry.status] || entry.status || '问答';
          const qText = document.createElement('strong');
          qText.className = 'agent-thread-qa-q';
          qText.textContent = entry.question;
          const timeEl = document.createElement('span');
          timeEl.className = 'agent-thread-time';
          timeEl.textContent = formatShortTime(entry.askedAt);
          head.append(icon, badge, qText, timeEl);

          const parts = [head];
          if (entry.context) {
            const ctxEl = document.createElement('div');
            ctxEl.className = 'agent-thread-qa-ctx';
            ctxEl.textContent = entry.context;
            parts.push(ctxEl);
          }
          if (entry.answer) {
            const ansEl = document.createElement('div');
            ansEl.className = 'agent-thread-qa-ans';
            const lbl = document.createElement('span');
            lbl.className = 'agent-thread-qa-ans-label';
            lbl.textContent = '用户答复：';
            const val = document.createElement('span');
            val.textContent = entry.answer;
            ansEl.append(lbl, val);
            parts.push(ansEl);
          } else if (entry.resolutionReason && entry.status !== 'pending') {
            const rEl = document.createElement('div');
            rEl.className = 'agent-thread-qa-ctx';
            rEl.textContent = `状态说明：${entry.resolutionReason}`;
            parts.push(rEl);
          }
          node.replaceChildren(...parts);
        }
        return node;
      }

      if (entry.kind === 'followup') {
        let node = existingNode;
        if (!node || node.dataset.entryKind !== 'followup') {
          node = document.createElement('article');
          node.className = 'agent-thread-entry agent-thread-followup';
          node.dataset.entryKey = entry.key;
          node.dataset.entryKind = 'followup';
          node._refs = { lastSig: '' };
        }
        const fuSig = JSON.stringify([entry.status, entry.turnNo, entry.text, entry.reason, entry.timestamp]);
        if (node._refs.lastSig !== fuSig) {
          node._refs.lastSig = fuSig;
          node.dataset.followupStatus = entry.status;
          const head = document.createElement('div');
          head.className = 'agent-thread-followup-head';
          const icon = makeSvg('user');
          const label = document.createElement('span');
          label.className = 'agent-thread-followup-label';
          label.textContent = entry.status === 'delivered'
            ? `我的补充要求 · 第 ${entry.turnNo} 轮`
            : '我的补充要求';
          const pill = document.createElement('span');
          const pillTone = entry.status === 'delivered'
            ? 'success'
            : (entry.status === 'unconfirmed' ? 'warn' : 'danger');
          pill.className = `pill ${pillTone}`;
          pill.textContent = entry.status === 'delivered'
            ? '已送达'
            : (entry.status === 'unconfirmed' ? '送达未确认' : '未送达');
          const timeEl = document.createElement('span');
          timeEl.className = 'agent-thread-time';
          timeEl.textContent = formatShortTime(entry.timestamp);
          head.append(icon, label, pill, timeEl);

          const body = document.createElement('div');
          body.className = 'agent-thread-followup-body';
          body.textContent = entry.text;

          const parts = [head, body];
          if ((entry.status === 'failed' || entry.status === 'unconfirmed') && entry.reason) {
            const reasonEl = document.createElement('div');
            reasonEl.className = 'agent-thread-followup-reason';
            reasonEl.textContent = entry.reason;
            parts.push(reasonEl);
          }
          node.replaceChildren(...parts);
        }
        return node;
      }

      if (entry.kind === 'control_boundary') {
        let node = existingNode;
        if (!node || node.dataset.entryKind !== 'control_boundary') {
          node = document.createElement('div');
          node.className = 'agent-thread-entry agent-thread-control-divider';
          node.dataset.entryKey = entry.key;
          node.dataset.entryKind = 'control_boundary';
          const icon = makeSvg(entry.phase === 'paused' ? 'pause' : 'play');
          const txt = document.createElement('span');
          txt.textContent = entry.phase === 'paused'
            ? `已在第 ${entry.turnNo} 轮结束后暂停，等待继续执行`
            : (entry.mode === 'finish'
              ? `已继续执行（无新补充，第 ${entry.turnNo} 轮正常收尾）`
              : `已继续执行，沿原会话进入下一轮`);
          const timeEl = document.createElement('span');
          timeEl.className = 'agent-thread-time';
          timeEl.textContent = formatShortTime(entry.timestamp);
          node.append(icon, txt, timeEl);
        }
        return node;
      }

      if (entry.kind === 'quota_boundary') {
        let node = existingNode;
        if (!node || node.dataset.entryKind !== 'quota_boundary') {
          node = document.createElement('div');
          node.className = 'agent-thread-entry agent-thread-control-divider agent-thread-quota-divider';
          node.dataset.entryKey = entry.key;
          node.dataset.entryKind = 'quota_boundary';
          const icon = makeSvg(entry.eventType === 'task.quota_resuming' ? 'play' : 'clock');
          const txt = document.createElement('span');
          const localClock = entry.resetAt
            ? (root.SuperAgentSidebar?.formatQuotaResetLocalDateTime?.(entry.resetAt) || '')
            : '';
          if (entry.eventType === 'task.quota_waiting') {
            txt.textContent = entry.status === 'waiting_slot'
              ? `已到预计重置时间${localClock ? `（${localClock}）` : ''}，正在等待并发空位`
              : `Codex 额度已达上限，等待至 ${localClock || '重置时间'} 后尝试自动继续`;
          } else if (entry.eventType === 'task.quota_resuming') {
            txt.textContent = '已到重置时间，正在原会话尝试继续未完成工作';
          } else {
            const clearedSuffix = entry.reason ? ` · ${entry.reason}` : '';
            txt.textContent = entry.outcome === 'completed'
              ? '已结束 Codex 额度等待状态'
              : `已退出 Codex 额度等待${clearedSuffix}`;
          }
          const timeEl = document.createElement('span');
          timeEl.className = 'agent-thread-time';
          timeEl.textContent = formatShortTime(entry.timestamp);
          node.append(icon, txt, timeEl);
        }
        return node;
      }

      if (entry.kind === 'retry') {
        let node = existingNode;
        if (!node || node.dataset.entryKind !== 'retry') {
          node = document.createElement('div');
          node.className = 'agent-thread-entry agent-thread-retry-divider';
          node.dataset.entryKey = entry.key;
          node.dataset.entryKind = 'retry';
          const icon = makeSvg('retry');
          const txt = document.createElement('span');
          txt.textContent = `触发第 ${entry.retryCount} 次重试 · ${entry.reason}`;
          const timeEl = document.createElement('span');
          timeEl.className = 'agent-thread-time';
          timeEl.textContent = formatShortTime(entry.timestamp);
          node.append(icon, txt, timeEl);
        }
        return node;
      }

      // outcome (failure / interrupted / cancelled)
      let node = existingNode;
      if (!node || node.dataset.entryKind !== 'outcome') {
        node = document.createElement('div');
        node.className = 'agent-thread-entry agent-thread-outcome';
        node.dataset.entryKey = entry.key;
        node.dataset.entryKind = 'outcome';
        node._refs = { lastSig: '' };
      }
      const outSig = JSON.stringify([entry.state, entry.summary, entry.timestamp]);
      if (node._refs.lastSig !== outSig) {
        node._refs.lastSig = outSig;
        const head = document.createElement('div');
        head.className = 'agent-thread-outcome-head';
        const icon = makeSvg('alert');
        const label = document.createElement('strong');
        label.textContent = entry.state === 'INTERRUPTED'
          ? '执行中断'
          : (entry.state === 'CANCELLED' ? '任务已取消' : '失败原因');
        const timeEl = document.createElement('span');
        timeEl.className = 'agent-thread-time';
        timeEl.textContent = formatShortTime(entry.timestamp);
        head.append(icon, label, timeEl);

        const body = document.createElement('div');
        body.className = 'agent-thread-outcome-body';
        body.textContent = entry.summary;
        node.replaceChildren(head, body);
      }
      return node;
    }

    function renderTimeline(ctx, status) {
      const { item, runDetail, projectRoot } = ctx;
      const sc = refs.scrollEl;
      const prevScrollTop = sc ? sc.scrollTop : 0;
      const wasDetached = !state.followBottom;

      const model = buildThreadModel(state.orderedEvents, {
        item,
        runDetail,
        projectRoot,
        isActiveTask: Boolean(status?.active),
      });
      state.textTruncated = model.textTruncated;

      // Notice banner (loading / loadError / truncated / missing detail)
      const notices = [];
      if (state.loading && state.orderedEvents.length === 0) {
        notices.push('正在加载该子任务的会话记录…');
      }
      if (state.loadError) {
        notices.push(`回放加载失败：${state.loadError}（当前仅展示已收到的实时片段）`);
      }
      if (state.truncatedByLimit) {
        notices.push(`事件记录较多，当前仅展示前 ${state.orderedEvents.length} 条记录。`);
      } else if (model.textTruncated) {
        notices.push('输出内容较长，部分文本已按上限截断展示。');
      }
      if (model.missingDetailFallback) {
        notices.push('该任务未保留逐条过程记录，以下展示已保存的最终结果。');
      }
      if (notices.length) {
        refs.noticeBanner.textContent = notices.join(' ');
        refs.noticeBanner.classList.remove('hidden');
        refs.noticeBanner.classList.toggle('is-error', Boolean(state.loadError));
      } else {
        refs.noticeBanner.classList.add('hidden');
        refs.noticeBanner.classList.remove('is-error');
      }

      // Render attempts & entries with keyed in-place DOM reuse!
      const host = refs.timelineHost;
      const existingAtts = new Map();
      for (const child of [...host.children]) {
        if (child.dataset?.attemptKey) existingAtts.set(child.dataset.attemptKey, child);
      }

      const desiredAttempts = [];
      const showAttemptHeaders = model.attempts.length > 1 || (item?.retryCount || 0) > 0;

      for (const att of model.attempts) {
        if (!att.entries.length && !att.errorSummary) continue;
        let attSec = existingAtts.get(att.key);
        if (!attSec) {
          attSec = document.createElement('section');
          attSec.className = 'agent-thread-attempt';
          attSec.dataset.attemptKey = att.key;
          const attHead = document.createElement('div');
          attHead.className = 'agent-thread-attempt-head hidden';
          const attBody = document.createElement('div');
          attBody.className = 'agent-thread-attempt-body';
          attSec.append(attHead, attBody);
          attSec._refs = { attHead, attBody, lastHeadSig: '' };
        }

        const attStateLabel = att.state === 'SUCCEEDED'
          ? '执行完成'
          : (att.state === 'FAILED'
            ? '执行失败'
            : (att.state === 'INTERRUPTED'
              ? '已中断'
              : (att.state === 'CANCELLED' ? '已取消' : (att.state === 'RUNNING' ? '执行中' : ''))));
        const timeRange = [formatShortTime(att.startedAt), formatShortTime(att.endedAt)].filter(Boolean).join(' – ');
        const headSig = JSON.stringify([showAttemptHeaders, att.attemptNo, attStateLabel, timeRange]);
        if (attSec._refs.lastHeadSig !== headSig) {
          attSec._refs.lastHeadSig = headSig;
          attSec._refs.attHead.classList.toggle('hidden', !showAttemptHeaders);
          if (showAttemptHeaders) {
            const lbl = document.createElement('span');
            lbl.className = 'agent-thread-attempt-label';
            lbl.textContent = `第 ${att.attemptNo} 次执行`;
            const parts = [lbl];
            if (attStateLabel) {
              const stPill = document.createElement('span');
              stPill.className = `pill ${att.state === 'SUCCEEDED' ? 'success' : (att.state === 'FAILED' || att.state === 'INTERRUPTED' ? 'danger' : 'info')}`;
              stPill.textContent = attStateLabel;
              parts.push(stPill);
            }
            if (timeRange) {
              const tSpan = document.createElement('span');
              tSpan.className = 'agent-thread-time';
              tSpan.textContent = timeRange;
              parts.push(tSpan);
            }
            attSec._refs.attHead.replaceChildren(...parts);
          }
        }

        const body = attSec._refs.attBody;
        const existingEntries = new Map();
        for (const ch of [...body.children]) {
          if (ch.dataset?.entryKey) existingEntries.set(ch.dataset.entryKey, ch);
        }
        const desiredEntryNodes = att.entries.map(entry =>
          createOrPatchEntryNode(existingEntries.get(entry.key), entry),
        );
        const desiredSet = new Set(desiredEntryNodes);
        for (const ch of [...body.children]) {
          if (!desiredSet.has(ch)) ch.remove();
        }
        desiredEntryNodes.forEach((node, idx) => {
          if (body.children[idx] !== node) body.insertBefore(node, body.children[idx] || null);
        });

        desiredAttempts.push(attSec);
      }

      // Honest persisted-result fallback when no message.delta events exist
      if (model.missingDetailFallback && model.persistedFallbackText) {
        const fbKey = `fallback::${state.runId}:${state.taskId}`;
        let fbSec = existingAtts.get(fbKey);
        if (!fbSec) {
          fbSec = document.createElement('section');
          fbSec.className = 'agent-thread-attempt agent-thread-fallback';
          fbSec.dataset.attemptKey = fbKey;
          const fbEntry = createOrPatchEntryNode(null, {
            kind: 'assistant',
            key: `msg::fallback::${state.taskId}`,
            text: model.persistedFallbackText,
            truncated: false,
            timestamp: item?.endedAt || item?.updated || null,
            streaming: false,
          });
          fbSec.append(fbEntry);
        }
        desiredAttempts.push(fbSec);
      }

      const desiredAttSet = new Set(desiredAttempts);
      for (const ch of [...host.children]) {
        if (!desiredAttSet.has(ch)) ch.remove();
      }
      desiredAttempts.forEach((sec, idx) => {
        if (host.children[idx] !== sec) host.insertBefore(sec, host.children[idx] || null);
      });

      // Empty state when truly no events and no fallback text
      const isEmpty = desiredAttempts.length === 0 && !state.loading;
      refs.emptyState.classList.toggle('hidden', !isEmpty);
      if (isEmpty) {
        const emptyText = status?.active
          ? '子任务正在执行中，等待公开回复与工具记录…'
          : (item?.state === 'READY' || item?.state === 'BLOCKED' || item?.state === 'QUEUED'
            ? '任务尚未开始执行，暂无公开回复或工具记录。'
            : '当前任务暂无可展示的公开回复或工具记录。');
        if (refs.emptyState.textContent !== emptyText) refs.emptyState.textContent = emptyText;
      }

      // Scroll preservation vs bottom-follow
      if (sc) {
        if (wasDetached) {
          if (Math.abs(sc.scrollTop - prevScrollTop) > 1) {
            sc.scrollTop = prevScrollTop;
          }
        } else {
          scrollToBottomNow();
        }
      }
      updateJumpLatestButton();
    }

    function renderNow({ isLiveDelta = false } = {}) {
      if (!isOpen) return;
      if (!ensureDom()) return;
      const ctx = resolveCurrentTaskContext();
      if (!ctx) return;
      const status = renderHeader(ctx);
      renderActiveTodos(ctx);
      renderDispatchSection(ctx);
      renderTimeline(ctx, status);
      if (isLiveDelta && !state.followBottom) {
        updateJumpLatestButton();
      }
    }

    function scheduleLiveRender() {
      if (state.pendingRenderRaf !== null) return;
      state.pendingRenderRaf = root.requestAnimationFrame(() => {
        state.pendingRenderRaf = null;
        if (!isOpen) return;
        renderNow({ isLiveDelta: true });
      });
    }

    function open({
      convId = '',
      runId = '',
      taskId = '',
      returnFocusEl = null,
      sourceMode = 'split',
      timelineScrollEl = null,
    } = {}) {
      if (!runId || !taskId) return false;
      if (!ensureDom()) return false;

      if (isOpen && state.convId === convId && state.runId === runId && state.taskId === taskId) {
        if (returnFocusEl) state.returnFocusEl = returnFocusEl;
        if (sourceMode) state.sourceMode = sourceMode;
        if (!state.loading) {
          captureCurrentReadingAnchor();
          const atBottomNow = isScrollAtBottomNow();
          emitLifecycleState('settled', { atBottom: atBottomNow });
        }
        try { refs.backBtn.focus({ preventScroll: true }); } catch {}
        return true;
      }

      if (isOpen && !state.loading) {
        captureCurrentReadingAnchor();
      }

      openSeq += 1;
      if (state.pendingRenderRaf !== null) {
        root.cancelAnimationFrame(state.pendingRenderRaf);
        state.pendingRenderRaf = null;
      }

      const wasOpen = isOpen;
      const sameConv = wasOpen && state.convId === convId;
      const prevTimelineScrollTop = sameConv
        ? state.savedTimelineScrollTop
        : (timelineScrollEl ? timelineScrollEl.scrollTop : 0);
      const prevReturnFocus = returnFocusEl
        || (sameConv ? state.returnFocusEl : (document.activeElement instanceof HTMLElement ? document.activeElement : null));
      const prevTimelineEl = sameConv ? state.timelineScrollEl : timelineScrollEl;

      state = {
        convId,
        runId,
        taskId,
        sourceMode,
        returnFocusEl: prevReturnFocus,
        timelineScrollEl: prevTimelineEl,
        savedTimelineScrollTop: prevTimelineScrollTop,
        followBottom: false,
        pendingRestoreScrollTop: null,
        lastEmittedAtBottom: null,
        unreadCount: 0,
        loading: true,
        loadError: '',
        truncatedByLimit: false,
        textTruncated: false,
        eventsById: new Map(),
        orderedEvents: [],
        replayedCursor: 0,
        lastHeaderSig: '',
        lastQuotaBannerSig: '',
        quotaBannerError: '',
        quotaCancelInFlightKey: '',
        lastDispatchSig: '',
        lastTodoSig: '',
        lastFooterSig: '',
        pendingRenderRaf: null,
      };
      isOpen = true;

      const ctx = resolveCurrentTaskContext();
      const status = ctx?.item
        ? deriveTaskVisualStatus(ctx.item, ctx.allTasks, ctx.runDetail, ctx.draft)
        : null;
      const savedAnchor = getReadingAnchor(convId, runId, taskId);
      if (savedAnchor) {
        state.followBottom = Boolean(savedAnchor.followBottom);
        state.pendingRestoreScrollTop = savedAnchor.followBottom ? null : savedAnchor.scrollTop;
      } else {
        // Active running tasks default to followBottom=true; completed/historical start at top for reading from goal down
        state.followBottom = Boolean(status?.active);
        state.pendingRestoreScrollTop = null;
      }

      refs.host.dataset.convId = convId;
      refs.host.dataset.runId = runId;
      refs.host.dataset.taskId = taskId;
      refs.host.classList.remove('hidden');
      refs.host.setAttribute('aria-hidden', 'false');
      el('view-workspace')?.classList.add('agent-thread-open');

      renderNow({ isLiveDelta: false });
      if (refs.scrollEl) {
        refs.scrollEl.scrollTop = state.followBottom ? refs.scrollEl.scrollHeight : 0;
      }
      try {
        refs.backBtn.focus({ preventScroll: true });
      } catch {}

      emitLifecycleState('opened', { atBottom: false });
      void fetchReplayForCurrent({ reset: true });
      return true;
    }

    function close({ restoreFocus = true, restoreScroll = true } = {}) {
      if (!isOpen) return false;
      captureCurrentReadingAnchor();
      const closedConvId = state.convId;
      const closedRunId = state.runId;
      const closedTaskId = state.taskId;
      const closedSourceMode = state.sourceMode;

      openSeq += 1;
      isOpen = false;
      if (state.pendingRenderRaf !== null) {
        root.cancelAnimationFrame(state.pendingRenderRaf);
        state.pendingRenderRaf = null;
      }

      if (refs?.quotaBanner) {
        refs.quotaBanner.classList.add('hidden');
        refs.quotaBanner.classList.remove('is-waiting', 'is-waiting-slot', 'is-resuming');
        delete refs.quotaDetail.dataset.quotaResetAt;
        delete refs.quotaDetail.dataset.quotaStatus;
        refs.quotaCancelBtn.onclick = null;
        try { document.dispatchEvent(new CustomEvent('orca:quota-countdown-sync')); } catch {}
      }

      const host = el('agent-thread-reader');
      const activeEl = document.activeElement;
      const focusWasInsideOrBody = Boolean(
        !activeEl
        || activeEl === document.body
        || activeEl === document.documentElement
        || host?.contains(activeEl),
      );

      if (host) {
        host.classList.add('hidden');
        host.setAttribute('aria-hidden', 'true');
        host.dataset.taskId = '';
        host.dataset.runId = '';
        host.dataset.convId = '';
      }
      el('view-workspace')?.classList.remove('agent-thread-open');

      const tlScroll = state.timelineScrollEl || el('timeline-scroll');
      const savedTop = state.savedTimelineScrollTop;
      const returnTarget = state.returnFocusEl;
      const fallbackTaskId = state.taskId;
      const fallbackMode = state.sourceMode;

      state.returnFocusEl = null;
      state.timelineScrollEl = null;
      state.pendingRestoreScrollTop = null;
      state.lastEmittedAtBottom = null;
      state.eventsById.clear();
      state.orderedEvents = [];

      if (restoreScroll && tlScroll) {
        tlScroll.scrollTop = savedTop;
      }

      if (restoreFocus && focusWasInsideOrBody) {
        let target = isVisibleForFocus(returnTarget) ? returnTarget : null;
        if (!target && fallbackTaskId) {
          const escId = typeof CSS?.escape === 'function' ? CSS.escape(fallbackTaskId) : fallbackTaskId;
          if (fallbackMode === 'sidebar-tree') {
            target = el('threads')?.querySelector(`.subthread-item[data-task-id="${escId}"]`)
              || el('agent-detail')?.querySelector('[data-action="open-agent-thread"]');
          } else if (fallbackMode === 'grid') {
            target = el('plan')?.querySelector(`.task-card[data-task-id="${escId}"] [data-action="open-agent-thread"]`)
              || el('plan')?.querySelector(`.task-card[data-task-id="${escId}"]`);
          } else {
            target = el('agent-detail')?.querySelector('[data-action="open-agent-thread"]')
              || el('agents-roster')?.querySelector(`[data-task-id="${escId}"]`);
          }
          if (!isVisibleForFocus(target)) target = null;
        }
        if (!target && isVisibleForFocus(el('btn-toggle-exec-detail'))) {
          target = el('btn-toggle-exec-detail');
        }
        if (target) {
          try { target.focus({ preventScroll: true }); } catch {}
        }
      }
      emitLifecycleState('closed', {
        convId: closedConvId,
        runId: closedRunId,
        taskId: closedTaskId,
        sourceMode: closedSourceMode,
        atBottom: false,
        followBottom: false,
      });
      return true;
    }

    function ingestLiveEvent(evt) {
      if (!isOpen || !evt || typeof evt !== 'object') return false;
      if (evt.taskId !== state.taskId) return false;
      if (evt.runId && state.runId && evt.runId !== state.runId) return false;
      controlsController?.onLiveEvent?.(evt);
      const added = mergeEventsIntoState([evt], { replace: false });
      if (!added) return false;
      if (!state.followBottom && (evt.type === 'message.delta' || evt.type === 'tool.started' || evt.type === 'tool.finished')) {
        state.unreadCount += 1;
      }
      scheduleLiveRender();
      return true;
    }

    function syncTaskSnapshot() {
      if (!isOpen) return;
      const ctx = resolveCurrentTaskContext();
      if (!ctx || !ctx.draft || ctx.draft.id !== state.convId) {
        close({ restoreFocus: false, restoreScroll: false });
        return;
      }
      const displayedRunId = ctx.displayedRunId || ctx.runDetail?.runId || ctx.draft?.runId || '';
      if (displayedRunId && state.runId && displayedRunId !== state.runId) {
        close({ restoreFocus: false, restoreScroll: false });
        return;
      }
      renderNow({ isLiveDelta: false });
    }

    function getState() {
      return {
        isOpen,
        convId: state.convId,
        runId: state.runId,
        taskId: state.taskId,
        sourceMode: state.sourceMode,
        followBottom: state.followBottom,
        unreadCount: state.unreadCount,
        loading: state.loading,
        truncatedByLimit: state.truncatedByLimit,
        textTruncated: state.textTruncated,
        eventCount: state.orderedEvents.length,
      };
    }

    return {
      open,
      close,
      isOpen: () => isOpen,
      ingestLiveEvent,
      syncTaskSnapshot,
      getState,
      getReadingAnchor,
      clearReadingAnchorsFor,
      // Exported pure helpers for deterministic unit verification
      _internals: {
        redactDisplayText,
        sanitizeSafePath,
        buildThreadModel,
      },
    };
  }

  root.createAgentThreadReader = createAgentThreadReader;
})(globalThis);
