import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { defaultProviderRegistry } from './providers/registry.mjs';
import { applyAcpSessionConfig, applyAcpSessionMode } from './providers/acp-runtime.mjs';
import { redactSecrets, redactText } from './policy.mjs';
import { runWorkspaceTests } from './test-runner.mjs';
import { summarizeRolesForAgent } from './roles.mjs';
import { logger } from './logger.mjs';
import { defaultAcpComplianceGuard, ACP_COMPLIANCE_SYSTEM_NOTICE } from './acp-compliance.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  evaluatePermissionRequest,
  normalizeRuntimeMode,
  normalizeInteractionMode,
  selectPermissionOptionId,
} from './permission-policy.mjs';
import { filterWorkerSkillContexts } from './skills.mjs';
import {
  ORCHESTRATION_NO_EXECUTORS_MESSAGE,
  ORCHESTRATION_PLAN_REQUIRED_MESSAGE,
  WORKFLOW_MODE_ORCHESTRATION,
  createOrchestrationError,
  buildOrchestrationCoordinatorGuidance,
} from './orchestration-directive.mjs';
import {
  canRunMarkCompleted,
  evaluatePendingOrchestrationReviews,
} from './review-outcome.mjs';
import {
  CODEX_CONTINUE_PROMPT,
  DEFAULT_CODEX_RESET_BUFFER_MS,
  DEFAULT_WAIT_CHUNK_MS,
  MAX_SESSION_INFO_UPDATES,
  buildCodexQuotaManualError,
  buildQuotaWaitState,
  detectCodexQuotaWait,
  formatCodexResetTimeLabel,
  waitForCodexReset,
} from './codex-quota-wait.mjs';

export function isAcpSupervisorModel(model) {
  return Boolean(model && typeof model === 'object' && model.transport === 'acp' && model.agentProfile);
}

/**
 * Extract the most likely JSON object from an ACP agent text response
 * (supports fenced ```json blocks as well as raw/embedded JSON objects).
 */
export function extractJsonObject(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return null;

  // 1. Try fenced code blocks from last to first (agents often reason before final JSON).
  const fenceMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i--) {
    const candidate = fenceMatches[i][1].trim();
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }

  // 2. Try parsing the whole text directly.
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }

  // 3. Scan balanced top-level JSON objects from the end of the text.
  const candidates = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(candidates[i]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

/**
 * Incrementally extract the human-facing `reply` text (and optional `action`) from
 * a streaming ACP supervisor response (handles partial ```json wrappers and escapes).
 */
export function extractStreamingReplyPreview(rawText) {
  const raw = String(rawText ?? '');
  const trimmedStart = raw.trimStart();
  if (!trimmedStart) {
    return { isJson: true, action: null, replyText: '', complete: false };
  }

  const looksLikeJson = trimmedStart.startsWith('{') || trimmedStart.startsWith('`');
  if (!looksLikeJson) {
    if (trimmedStart.length < 4) {
      return { isJson: true, action: null, replyText: '', complete: false };
    }
    return { isJson: false, action: 'direct', replyText: trimmedStart, complete: false };
  }

  const actionMatch = trimmedStart.match(/"action"\s*:\s*"([a-zA-Z0-9_-]+)"/);
  const action = actionMatch ? actionMatch[1] : null;

  const replyKeyMatch = trimmedStart.match(/"reply"\s*:\s*"/);
  if (!replyKeyMatch) {
    return { isJson: true, action, replyText: '', complete: false };
  }

  let idx = replyKeyMatch.index + replyKeyMatch[0].length;
  let out = '';
  let complete = false;

  while (idx < trimmedStart.length) {
    const ch = trimmedStart[idx];
    if (ch === '"') {
      complete = true;
      break;
    }
    if (ch !== '\\') {
      out += ch;
      idx += 1;
      continue;
    }
    if (idx + 1 >= trimmedStart.length) {
      break; // Incomplete trailing backslash
    }
    const next = trimmedStart[idx + 1];
    if (next === 'u') {
      if (idx + 5 >= trimmedStart.length) {
        break; // Incomplete \uXXXX sequence
      }
      const hex = trimmedStart.slice(idx + 2, idx + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        idx += 6;
      } else {
        out += next;
        idx += 2;
      }
      continue;
    }
    const simpleEscapes = {
      n: '\n',
      r: '\r',
      t: '\t',
      b: '\b',
      f: '\f',
      '"': '"',
      '\\': '\\',
      '/': '/',
    };
    out += Object.hasOwn(simpleEscapes, next) ? simpleEscapes[next] : next;
    idx += 2;
  }

  return { isJson: true, action, replyText: out, complete };
}

const MAX_WARM_SESSIONS = 4;
const IDLE_WARM_SESSION_TTL_MS = 5 * 60 * 1000;
const warmAcpSessions = new Map();

function killWarmEntry(entry) {
  if (!entry || entry.destroyed) return;
  entry.destroyed = true;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (entry.turnState?.timer) {
    clearTimeout(entry.turnState.timer);
    entry.turnState.timer = null;
  }
  try { entry.child?.stdin?.end(); } catch {}
  try { entry.child?.kill('SIGTERM'); } catch {}
  const targetChild = entry.child;
  setTimeout(() => { try { targetChild?.kill('SIGKILL'); } catch {} }, 1500).unref();
  if (entry.tempDir) {
    const tmp = entry.tempDir;
    entry.tempDir = null;
    void rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export function evictWarmAcpSession(scopeKey) {
  if (!scopeKey) return false;
  const entry = warmAcpSessions.get(scopeKey);
  if (!entry) return false;
  warmAcpSessions.delete(scopeKey);
  killWarmEntry(entry);
  return true;
}

export function shutdownAllWarmAcpSessions() {
  const count = warmAcpSessions.size;
  for (const [key, entry] of warmAcpSessions.entries()) {
    warmAcpSessions.delete(key);
    killWarmEntry(entry);
  }
  return count;
}

export function getWarmAcpSessionCount() {
  return warmAcpSessions.size;
}

function evictOldestWarmSession() {
  let oldestKey = null;
  let oldestTs = Infinity;
  for (const [k, entry] of warmAcpSessions.entries()) {
    if (entry.busy) continue;
    if ((entry.lastUsedAt ?? 0) < oldestTs) {
      oldestTs = entry.lastUsedAt ?? 0;
      oldestKey = k;
    }
  }
  if (oldestKey) {
    evictWarmAcpSession(oldestKey);
    return;
  }
  const firstKey = warmAcpSessions.keys().next().value;
  if (firstKey) evictWarmAcpSession(firstKey);
}

/**
 * Open an ACP Supervisor session (optionally pooled/kept warm across Direct turns for fast follow-ups).
 */
export async function withAcpSupervisorSession(
  profile,
  callback,
  {
    timeoutMs = 120000,
    modelId = null,
    configValues = null,
    projectRoot = null,
    runtimeMode = DEFAULT_RUNTIME_MODE,
    interactionMode = DEFAULT_INTERACTION_MODE,
    sessionGrants = null,
    scopeKey = null,
    rawMarkdownStream = false,
    keepWarm = false,
    onPermissionRequest = null,
    onRegisterLive = null,
    onProgress = null,
    quotaWaitOptions = null,
  } = {},
) {
  if (!profile?.command || !profile.canExecute) {
    const err = new Error(`ACP 主 Agent 不可用：${profile?.name || profile?.id || '未选择'}`);
    err.code = 'ACP_SUPERVISOR_UNAVAILABLE';
    throw err;
  }

  const nowFn = typeof quotaWaitOptions?.nowFn === 'function' ? quotaWaitOptions.nowFn : Date.now;
  const quotaResetBufferMs = Number.isFinite(quotaWaitOptions?.bufferMs)
    ? quotaWaitOptions.bufferMs
    : DEFAULT_CODEX_RESET_BUFFER_MS;
  const quotaWaitChunkMs = Number.isFinite(quotaWaitOptions?.maxChunkMs)
    ? quotaWaitOptions.maxChunkMs
    : DEFAULT_WAIT_CHUNK_MS;

  const effRuntimeMode = normalizeRuntimeMode(runtimeMode, DEFAULT_RUNTIME_MODE);
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const targetModel = modelId || profile.selectedModel || null;
  const mergedConfig = { ...(profile.selectedConfig || {}), ...(configValues || {}) };
  const canKeepWarm = Boolean(keepWarm && scopeKey);

  const runOnce = async allowWarmReuse => {
    const complianceLease = await defaultAcpComplianceGuard.acquire(profile.id, { operation: 'supervisor' });
    const cwd = projectRoot || await mkdtemp(path.join(tmpdir(), 'super-agent-sup-acp-'));
    const ownedTempDir = projectRoot ? null : cwd;
    const launchMode = projectRoot && effInteractionMode !== 'plan' ? 'workspace-write' : 'read-only';
    const fingerprint = JSON.stringify({
      agentId: profile.id,
      command: profile.command,
      args: profile.args ?? [],
      cwd,
      modelId: targetModel,
      interactionMode: effInteractionMode,
      configValues: mergedConfig,
    });

    let entry = null;
    let reusedSession = false;
    if (allowWarmReuse && canKeepWarm) {
      const existing = warmAcpSessions.get(scopeKey);
      if (existing) {
        const usable = !existing.busy
          && !existing.destroyed
          && existing.fingerprint === fingerprint
          && existing.child?.exitCode === null
          && !existing.child?.killed;
        if (usable) {
          if (existing.idleTimer) {
            clearTimeout(existing.idleTimer);
            existing.idleTimer = null;
          }
          existing.busy = true;
          existing.lastUsedAt = Date.now();
          entry = existing;
          reusedSession = true;
          if (ownedTempDir) void rm(ownedTempDir, { recursive: true, force: true }).catch(() => {});
        } else {
          evictWarmAcpSession(scopeKey);
        }
      }
    }

    const turnState = {
      activeChunkSink: null,
      stage: reusedSession ? 'ready' : 'initializing',
      receivedChunks: 0,
      manuallyAborted: false,
      timer: null,
      pausedForApproval: false,
      pausedForQuota: false,
      quotaWaitActive: false,
      quotaWaitAbortController: null,
      quotaExhaustedDetected: false,
      quotaContinueUsed: false,
      promptSessionInfoUpdates: [],
      nowFn,
      watchdogReject: null,
      abortReject: null,
      exitReject: null,
      onProgress,
      onPermissionRequest,
      rawMarkdownStream,
      effRuntimeMode,
      effInteractionMode,
      sessionGrants,
      scopeKey,
    };

    const emitProgress = payload => {
      const cb = turnState.onProgress;
      if (typeof cb !== 'function') return;
      try { cb(payload); } catch {}
    };

    const clearQuotaWaitProgress = (stage = 'quota_wait_cleared', label = '') => {
      if (!turnState.quotaWaitActive) return;
      turnState.quotaWaitActive = false;
      emitProgress({
        kind: 'stage',
        stage,
        label,
        quotaWait: null,
      });
    };

    const fireTimeout = () => {
      if (entry?.sessionId && entry?.connection) {
        void entry.connection.cancel({ sessionId: entry.sessionId }).catch(() => {});
      }
      const stageHint = turnState.stage === 'awaiting_prompt_response'
        ? (turnState.receivedChunks > 0 ? `流式输出中断（已收到 ${turnState.receivedChunks} 段）` : '已建立会话并发送指令，但未收到模型返回（请检查该 CLI 网络/WebSocket 连接）')
        : `卡在阶段 ${turnState.stage}`;
      turnState.watchdogReject?.(new Error(`ACP 主 Agent (${profile.name}) 响应超时：${stageHint}`));
    };

    const resetWatchdog = () => {
      if (turnState.timer) clearTimeout(turnState.timer);
      turnState.timer = null;
      if (!turnState.pausedForApproval && !turnState.pausedForQuota && turnState.watchdogReject && timeoutMs > 0) {
        turnState.timer = setTimeout(fireTimeout, timeoutMs);
      }
    };

    const pauseWatchdog = () => {
      turnState.pausedForApproval = true;
      if (turnState.timer) clearTimeout(turnState.timer);
      turnState.timer = null;
    };

    const resumeWatchdog = () => {
      turnState.pausedForApproval = false;
      resetWatchdog();
    };

    const pauseWatchdogForQuota = () => {
      turnState.pausedForQuota = true;
      if (turnState.timer) clearTimeout(turnState.timer);
      turnState.timer = null;
    };

    const resumeWatchdogForQuota = () => {
      turnState.pausedForQuota = false;
      resetWatchdog();
    };

    turnState.resetWatchdog = resetWatchdog;
    turnState.pauseWatchdog = pauseWatchdog;
    turnState.resumeWatchdog = resumeWatchdog;
    turnState.clearQuotaWaitProgress = clearQuotaWaitProgress;

    let unregisterLive = null;
    let sessionErrMsg = '';

    try {
      if (!entry) {
        if (canKeepWarm && warmAcpSessions.size >= MAX_WARM_SESSIONS) {
          evictOldestWarmSession();
        }
        const launchEnv = defaultProviderRegistry.buildLaunchEnv(profile, { mode: launchMode, cwd });
        if (profile.command === process.execPath || profile.environment?.ELECTRON_RUN_AS_NODE) {
          launchEnv.ELECTRON_RUN_AS_NODE = '1';
        }
        const child = spawn(profile.command, profile.args ?? [], {
          env: launchEnv,
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        entry = {
          child,
          connection: null,
          sessionId: null,
          fingerprint,
          tempDir: ownedTempDir,
          stderrBuf: '',
          toolNames: new Map(),
          idleTimer: null,
          busy: true,
          destroyed: false,
          lastUsedAt: Date.now(),
          turnState,
        };

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
          entry.stderrBuf = (entry.stderrBuf + chunk).slice(-2000);
          if (chunk.includes('IneligibleTierError')) {
            entry.turnState?.exitReject?.(new Error('ACP_AUTH_UNAVAILABLE'));
          }
        });
        child.once('error', err => {
          const ts = entry.turnState;
          const reject = ts?.exitReject;
          if (warmAcpSessions.get(scopeKey) === entry) warmAcpSessions.delete(scopeKey);
          entry.destroyed = true;
          if (ts?.quotaWaitActive) {
            const lostErr = buildCodexQuotaManualError('connection_lost', {
              nowMs: ts.nowFn?.() ?? Date.now(),
              detail: err?.message || '',
            });
            ts.quotaWaitAbortController?.abort(lostErr);
            ts.clearQuotaWaitProgress?.('quota_wait_cleared', '');
            reject?.(lostErr);
            return;
          }
          reject?.(err);
        });
        child.once('exit', code => {
          const ts = entry.turnState;
          if (warmAcpSessions.get(scopeKey) === entry) warmAcpSessions.delete(scopeKey);
          entry.destroyed = true;
          if (entry.tempDir) {
            const tmp = entry.tempDir;
            entry.tempDir = null;
            void rm(tmp, { recursive: true, force: true }).catch(() => {});
          }
          if (!ts?.exitReject) return;
          if (ts.manuallyAborted) {
            const err = new Error('用户手动停止当前任务');
            err.code = 'TURN_CANCELLED';
            ts.quotaWaitAbortController?.abort(err);
            ts.clearQuotaWaitProgress?.('quota_wait_cleared', '');
            ts.exitReject(err);
            return;
          }
          if (ts.quotaWaitActive) {
            const lostErr = buildCodexQuotaManualError('connection_lost', {
              nowMs: ts.nowFn?.() ?? Date.now(),
              detail: `进程退出 (code=${code})`,
            });
            ts.quotaWaitAbortController?.abort(lostErr);
            ts.clearQuotaWaitProgress?.('quota_wait_cleared', '');
            ts.exitReject(lostErr);
            return;
          }
          ts.exitReject(new Error(`ACP 主 Agent 提前退出 (code=${code})`));
        });

        const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
        entry.connection = new ClientSideConnection(
          () => ({
            sessionUpdate: async notification => {
              const ts = entry.turnState;
              if (!ts) return;
              ts.resetWatchdog?.();
              const update = notification?.update;
              if (!update || typeof update !== 'object') return;
              const emit = p => {
                if (typeof ts.onProgress !== 'function') return;
                try { ts.onProgress(p); } catch {}
              };

              if (update.sessionUpdate === 'session_info_update') {
                if (Array.isArray(ts.promptSessionInfoUpdates)) {
                  ts.promptSessionInfoUpdates.push(update);
                  if (ts.promptSessionInfoUpdates.length > MAX_SESSION_INFO_UPDATES) {
                    ts.promptSessionInfoUpdates.shift();
                  }
                }
                return;
              }

              if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
                ts.receivedChunks++;
                if (ts.activeChunkSink) ts.activeChunkSink(update.content.text);
                return;
              }
              if (update.sessionUpdate === 'agent_thought_chunk') {
                const thoughtText = typeof update.content?.text === 'string'
                  ? update.content.text
                  : (typeof update.text === 'string' ? update.text : '');
                if (thoughtText) emit({ kind: 'thought', delta: redactText(thoughtText) });
                return;
              }
              if (update.sessionUpdate === 'tool_call') {
                const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
                const toolName = redactText(String(update.title || update.kind || 'tool').slice(0, 160));
                const toolKind = typeof update.kind === 'string' ? update.kind : null;
                const locations = Array.isArray(update.locations)
                  ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
                  : [];
                if (toolCallId) entry.toolNames.set(toolCallId, { toolName, toolKind, locations });
                emit({ kind: 'tool', phase: 'started', toolCallId, toolName, toolKind, locations });
                return;
              }
              if (update.sessionUpdate === 'tool_call_update') {
                const status = String(update.status || '');
                if (status === 'completed' || status === 'failed') {
                  const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
                  const prev = toolCallId ? entry.toolNames.get(toolCallId) : null;
                  const toolName = redactText(String(
                    update.title || prev?.toolName || update.kind || 'tool',
                  ).slice(0, 160));
                  const toolKind = typeof update.kind === 'string' ? update.kind : (prev?.toolKind || null);
                  const locations = Array.isArray(update.locations)
                    ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
                    : (prev?.locations || []);
                  emit({
                    kind: 'tool',
                    phase: status === 'failed' ? 'failed' : 'finished',
                    toolCallId,
                    toolName,
                    toolKind,
                    locations,
                  });
                }
                return;
              }
              if (update.sessionUpdate === 'plan' && Array.isArray(update.entries)) {
                const entries = update.entries
                  .slice(0, 8)
                  .map(e => ({
                    content: redactText(String(e?.content || '').slice(0, 160)),
                    status: String(e?.status || 'pending'),
                  }))
                  .filter(e => e.content);
                if (entries.length) emit({ kind: 'plan', entries });
              }
            },
            requestPermission: async params => {
              const ts = entry.turnState;
              if (!ts || ts.manuallyAborted) return { outcome: { outcome: 'cancelled' } };
              const emit = p => {
                if (typeof ts.onProgress !== 'function') return;
                try { ts.onProgress(p); } catch {}
              };
              const safeToolCall = redactSecrets(params?.toolCall ?? {});
              const safeOptions = Array.isArray(params?.options) ? redactSecrets(params.options) : [];
              const evaluation = evaluatePermissionRequest(safeToolCall, {
                runtimeMode: ts.effRuntimeMode,
                interactionMode: ts.effInteractionMode,
                cwd,
                sessionGrants: ts.sessionGrants,
                scopeKey: ts.scopeKey,
              });

              if (evaluation.disposition === 'allow') {
                const optId = selectPermissionOptionId(
                  safeOptions,
                  evaluation.isSessionGranted ? 'acceptForSession' : 'accept',
                );
                if (optId) {
                  emit({
                    kind: 'permission',
                    status: 'auto_approved',
                    category: evaluation.category,
                    toolKey: evaluation.toolKey,
                    toolName: evaluation.summary,
                    reason: evaluation.reason,
                  });
                  return { outcome: { outcome: 'selected', optionId: optId } };
                }
              }

              if (evaluation.disposition === 'deny' || typeof ts.onPermissionRequest !== 'function') {
                emit({
                  kind: 'permission',
                  status: 'denied',
                  category: evaluation.category,
                  toolKey: evaluation.toolKey,
                  toolName: evaluation.summary,
                  reason: evaluation.reason,
                });
                const rejectId = selectPermissionOptionId(safeOptions, 'decline');
                return rejectId
                  ? { outcome: { outcome: 'selected', optionId: rejectId } }
                  : { outcome: { outcome: 'cancelled' } };
              }

              ts.pauseWatchdog?.();
              let decision;
              try {
                decision = await ts.onPermissionRequest({
                  toolCall: safeToolCall,
                  options: safeOptions,
                  evaluation,
                  agentName: profile.name,
                  agentId: profile.id,
                });
              } finally {
                ts.resumeWatchdog?.();
              }
              const optId = selectPermissionOptionId(safeOptions, decision || 'cancel');
              const approved = decision === 'accept' || decision === 'acceptForSession' || decision === 'approved';
              if (decision === 'acceptForSession' && ts.sessionGrants && ts.scopeKey && evaluation.toolKey) {
                ts.sessionGrants.grant(ts.scopeKey, evaluation.toolKey);
              }
              emit({
                kind: 'permission',
                status: approved ? 'approved' : 'denied',
                category: evaluation.category,
                toolKey: evaluation.toolKey,
                toolName: evaluation.summary,
                reason: approved ? '已由人工批准' : '已被人工拒绝',
              });
              return optId
                ? { outcome: { outcome: 'selected', optionId: optId } }
                : { outcome: { outcome: 'cancelled' } };
            },
          }),
          stream,
        );
      } else {
        entry.turnState = turnState;
      }

      const abortedPromise = new Promise((_, reject) => {
        turnState.abortReject = reject;
      });
      const exitPromise = new Promise((_, reject) => {
        turnState.exitReject = reject;
      });
      const timeoutPromise = new Promise((_, reject) => {
        turnState.watchdogReject = reject;
      });

      const abortFn = () => {
        if (turnState.manuallyAborted) return;
        turnState.manuallyAborted = true;
        const err = new Error('用户手动停止当前任务');
        err.code = 'TURN_CANCELLED';
        turnState.quotaWaitAbortController?.abort(err);
        clearQuotaWaitProgress('quota_wait_cancelled', '已停止等待 Codex 额度恢复');
        if (entry?.sessionId && entry?.connection) {
          void entry.connection.cancel({ sessionId: entry.sessionId }).catch(() => {});
        }
        if (warmAcpSessions.get(scopeKey) === entry) warmAcpSessions.delete(scopeKey);
        killWarmEntry(entry);
        turnState.abortReject?.(err);
      };

      if (typeof onRegisterLive === 'function') {
        unregisterLive = onRegisterLive({
          driverKind: profile.driverKind || 'acp-coordinator',
          targetAgentId: profile.id,
          targetAgentName: `协调 Agent (${profile.name})`,
          supportsLiveDelivery: Boolean(profile.capabilities?.steering),
          steerFn: null,
          abortFn,
        });
      }

      const runWork = async () => {
        if (turnState.manuallyAborted) return;
        if (!reusedSession) {
          turnState.stage = 'initialize';
          resetWatchdog();
          emitProgress({ kind: 'stage', stage: 'initialize', label: `正在连接 ${profile.name}…` });
          await entry.connection.initialize({
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: 'super-agent-supervisor', version: '0.1.0' },
          });
          turnState.stage = 'new_session';
          emitProgress({ kind: 'stage', stage: 'new_session', label: '正在建立会话…' });
          const sess = await entry.connection.newSession({ cwd, mcpServers: [] });
          entry.sessionId = sess?.sessionId;
          if (!entry.sessionId) throw new Error('ACP 主 Agent 未返回有效 sessionId');
          logger.info('acp-supervisor', 'ACP supervisor session created', {
            agentId: profile.id,
            sessionId: entry.sessionId,
            modelId: targetModel,
            keepWarm: canKeepWarm,
          });
          turnState.stage = 'configure_session';
          emitProgress({ kind: 'stage', stage: 'configure_session', label: '正在配置模型…' });
          if (effInteractionMode === 'plan') {
            await applyAcpSessionMode(entry.connection, entry.sessionId, 'plan').catch(() => {});
          }
          await applyAcpSessionConfig(entry.connection, entry.sessionId, {
            modelId: targetModel,
            configValues: mergedConfig,
          });
        }

        const prompt = async text => {
          let out = '';
          let lastChunkText = '';
          let lastPreviewText = '';
          let lastPreviewAction = null;
          turnState.receivedChunks = 0;
          turnState.stage = 'awaiting_prompt_response';
          resetWatchdog();
          emitProgress({ kind: 'stage', stage: 'awaiting_prompt_response', label: `${profile.name} 正在思考…` });
          turnState.activeChunkSink = chunk => {
            lastChunkText = chunk;
            out += chunk;
            if (turnState.rawMarkdownStream) {
              const trimmedStart = out.trimStart();
              const maybeJson = trimmedStart.startsWith('{') || /^```json\b/i.test(trimmedStart);
              const nextText = maybeJson ? extractStreamingReplyPreview(out).replyText : out;
              if (nextText !== lastPreviewText) {
                lastPreviewText = nextText;
                emitProgress({
                  kind: 'reply',
                  text: redactText(nextText),
                  action: 'direct',
                });
              }
              return;
            }
            const preview = extractStreamingReplyPreview(out);
            if (preview.replyText !== lastPreviewText || preview.action !== lastPreviewAction) {
              lastPreviewText = preview.replyText;
              lastPreviewAction = preview.action;
              emitProgress({
                kind: 'reply',
                text: redactText(preview.replyText),
                action: preview.action,
              });
            }
          };

          const verifyLiveSameSession = (snapshot) => {
            if (turnState.manuallyAborted) return 'aborted';
            if (!entry || entry.destroyed || !entry.child || entry.child.exitCode !== null || entry.child.killed) {
              return 'connection_lost';
            }
            if (
              entry.child !== snapshot.child ||
              entry.connection !== snapshot.connection ||
              entry.sessionId !== snapshot.sessionId ||
              entry.fingerprint !== snapshot.fingerprint
            ) {
              return 'stale_session';
            }
            return null;
          };

          const stripTrailingQuotaErrorChunk = (failureSignal) => {
            if (!lastChunkText) return;
            const errStrings = [
              failureSignal?.data?.message,
              failureSignal?.data?.additionalDetails,
              failureSignal?.message,
              failureSignal?._meta?.jetbrains?.air?.sessionFailure?.details,
              failureSignal?._meta?.jetbrains?.air?.sessionFailure?.title,
            ].filter(s => typeof s === 'string' && s.trim());
            const trimmedChunk = lastChunkText.trim();
            const isQuotaErrorChunk =
              /you(?:'|’)?ve\s+hit\s+your\s+usage\s+limit|usage\s+limit\s+(?:exceeded|reached)|usagelimitexceeded/i.test(trimmedChunk) ||
              errStrings.some(s => trimmedChunk.includes(s.trim()) || s.trim().includes(trimmedChunk));
            if (isQuotaErrorChunk && out.endsWith(lastChunkText)) {
              out = out.slice(0, out.length - lastChunkText.length);
              lastChunkText = '';
              lastPreviewText = '';
              lastPreviewAction = null;
              if (!out.trim()) {
                emitProgress({ kind: 'reset' });
              }
            }
          };

          const buildTypedSessionFailureError = (promptRes, { afterQuotaWait = false } = {}) => {
            const sf = promptRes?._meta?.jetbrains?.air?.sessionFailure;
            if (!sf || typeof sf !== 'object') return null;
            if (String(sf.severity || '').toLowerCase() !== 'error') return null;

            const category = String(sf.category || '').toLowerCase();
            const actions = Array.isArray(sf.actions) ? sf.actions.map(a => String(a || '').toLowerCase()) : [];
            const rawDetail = [sf.title, sf.details]
              .filter(s => typeof s === 'string' && s.trim())
              .join(' — ');
            const safeDetail = rawDetail ? redactText(rawDetail).slice(0, 240) : '';

            const isAuth =
              category === 'access' ||
              actions.includes('login') ||
              /\b(unauthorized|auth_required|authentication|login|sign\s*in|401|403)\b/i.test(rawDetail);
            const isRateLimit =
              (category === 'limit' && actions.includes('retry')) ||
              /\b(rate[\s_-]*limit|too\s+many\s+requests|429)\b/i.test(rawDetail);
            const isContextOrBudget =
              actions.includes('new_session') ||
              /\b(context\s+window|session\s+budget|context_exhausted|budget_exhausted)\b/i.test(rawDetail);

            let baseMsg;
            let code;
            if (isAuth) {
              code = 'ACP_SESSION_AUTH_FAILED';
              baseMsg = afterQuotaWait
                ? '已到重置时间但续跑失败：登录状态或认证已失效，已停止自动继续且不会重发请求。请重新登录后手动核查当前状态。'
                : 'ACP 会话登录状态或认证已失效，已停止执行且不会自动重试。请重新登录后再试。';
            } else if (isRateLimit) {
              code = 'ACP_SESSION_RATE_LIMITED';
              baseMsg = afterQuotaWait
                ? '已到重置时间但续跑触发接口频率限制（429），已停止自动继续且不会重发请求。请稍后手动核查状态。'
                : 'ACP 请求触发频率限制（429），已停止执行且不会自动重试。请稍后再试。';
            } else if (isContextOrBudget) {
              code = 'ACP_SESSION_LIMIT_EXCEEDED';
              baseMsg = afterQuotaWait
                ? '已到重置时间但续跑因上下文或预算上限失败，已停止自动继续。请手动核查当前状态后决定是否新开会话。'
                : 'ACP 会话达到上下文或预算上限，已停止执行。请手动核查后再试。';
            } else {
              code = 'ACP_SESSION_TERMINAL_FAILURE';
              baseMsg = afterQuotaWait
                ? '已到重置时间但原会话续跑返回失败，已停止自动继续且不会重发请求。请手动核查当前状态。'
                : 'ACP 会话返回终止错误，已停止执行。请手动核查错误详情后再试。';
            }

            const err = new Error(safeDetail ? `${baseMsg}（详情：${safeDetail}）` : baseMsg);
            err.code = code;
            err.noColdRetry = true;
            err.sessionFailureCategory = category || null;
            err.afterQuotaWait = Boolean(afterQuotaWait);
            return err;
          };

          try {
            const sessionSnapshot = {
              child: entry.child,
              connection: entry.connection,
              sessionId: entry.sessionId,
              fingerprint: entry.fingerprint,
            };
            turnState.promptSessionInfoUpdates = [];

            let promptRes = null;
            let promptErr = null;
            try {
              promptRes = await entry.connection.prompt({
                sessionId: entry.sessionId,
                prompt: [{ type: 'text', text: `${ACP_COMPLIANCE_SYSTEM_NOTICE}\n\n${text}` }],
              });
            } catch (err) {
              promptErr = err;
            }

            const failureSignal = promptErr || (
              promptRes &&
              typeof promptRes === 'object' &&
              promptRes._meta?.jetbrains?.air?.sessionFailure
                ? promptRes
                : null
            );

            if (failureSignal) {
              const quotaHit = detectCodexQuotaWait(failureSignal, {
                profile,
                updates: turnState.promptSessionInfoUpdates,
                nowMs: nowFn(),
              });

              if (!quotaHit) {
                if (promptErr) throw promptErr;
                const typedErr = buildTypedSessionFailureError(promptRes, { afterQuotaWait: false });
                if (typedErr) {
                  clearQuotaWaitProgress();
                  throw typedErr;
                }
              } else {
                turnState.quotaExhaustedDetected = true;

                if (!Number.isFinite(quotaHit.resetAtMs)) {
                  clearQuotaWaitProgress();
                  throw buildCodexQuotaManualError('unknown_reset_time', {
                    nowMs: nowFn(),
                  });
                }

                if (turnState.quotaContinueUsed) {
                  clearQuotaWaitProgress();
                  throw buildCodexQuotaManualError('second_exhaustion', {
                    resetAtMs: quotaHit.resetAtMs,
                    nowMs: nowFn(),
                  });
                }

                const preWaitInvalid = verifyLiveSameSession(sessionSnapshot);
                if (preWaitInvalid === 'aborted') {
                  const err = new Error('用户手动停止当前任务');
                  err.code = 'TURN_CANCELLED';
                  throw err;
                }
                if (preWaitInvalid) {
                  clearQuotaWaitProgress();
                  throw buildCodexQuotaManualError(preWaitInvalid, {
                    resetAtMs: quotaHit.resetAtMs,
                    nowMs: nowFn(),
                  });
                }

                stripTrailingQuotaErrorChunk(failureSignal);

                const resetLabel = formatCodexResetTimeLabel(quotaHit.resetAtMs, { nowMs: nowFn() });
                const waitingState = buildQuotaWaitState(quotaHit.resetAtMs, 'waiting');
                turnState.stage = 'quota_wait';
                turnState.quotaWaitActive = true;
                pauseWatchdogForQuota();
                emitProgress({
                  kind: 'stage',
                  stage: 'quota_wait',
                  label: `Codex 额度已达上限，将于 ${resetLabel} 后自动继续…`,
                  quotaWait: waitingState,
                });

                logger.info('acp-supervisor', 'Codex quota exhausted; waiting for reset in live session', {
                  agentId: profile.id,
                  sessionId: entry.sessionId,
                  modelId: targetModel,
                  resetAt: waitingState?.resetAt ?? null,
                });

                const waitAc = new AbortController();
                turnState.quotaWaitAbortController = waitAc;
                try {
                  await waitForCodexReset(quotaHit.resetAtMs, {
                    signal: waitAc.signal,
                    nowFn,
                    bufferMs: quotaResetBufferMs,
                    maxChunkMs: quotaWaitChunkMs,
                  });
                } catch (waitErr) {
                  clearQuotaWaitProgress();
                  if (turnState.manuallyAborted || waitErr?.code === 'TURN_CANCELLED') {
                    const err = new Error('用户手动停止当前任务');
                    err.code = 'TURN_CANCELLED';
                    throw err;
                  }
                  if (waitErr?.code === 'CODEX_QUOTA_EXHAUSTED') {
                    throw waitErr;
                  }
                  throw buildCodexQuotaManualError('connection_lost', {
                    resetAtMs: quotaHit.resetAtMs,
                    nowMs: nowFn(),
                    detail: waitErr?.message || '',
                  });
                } finally {
                  if (turnState.quotaWaitAbortController === waitAc) {
                    turnState.quotaWaitAbortController = null;
                  }
                }

                const postWaitInvalid = verifyLiveSameSession(sessionSnapshot);
                if (postWaitInvalid === 'aborted') {
                  clearQuotaWaitProgress();
                  const err = new Error('用户手动停止当前任务');
                  err.code = 'TURN_CANCELLED';
                  throw err;
                }
                if (postWaitInvalid) {
                  clearQuotaWaitProgress();
                  throw buildCodexQuotaManualError(postWaitInvalid, {
                    resetAtMs: quotaHit.resetAtMs,
                    nowMs: nowFn(),
                  });
                }

                turnState.quotaContinueUsed = true;
                turnState.stage = 'quota_resuming';
                const resumingState = buildQuotaWaitState(quotaHit.resetAtMs, 'resuming');
                emitProgress({
                  kind: 'stage',
                  stage: 'quota_resuming',
                  label: '已到重置时间，正在原会话尝试继续…',
                  quotaWait: resumingState,
                });

                logger.info('acp-supervisor', 'Codex quota reset reached; auto-continuing once in same session', {
                  agentId: profile.id,
                  sessionId: entry.sessionId,
                  modelId: targetModel,
                  resetAt: resumingState?.resetAt ?? null,
                });

                resumeWatchdogForQuota();
                turnState.stage = 'awaiting_prompt_response';
                turnState.promptSessionInfoUpdates = [];

                let contRes = null;
                let contErr = null;
                try {
                  contRes = await entry.connection.prompt({
                    sessionId: entry.sessionId,
                    prompt: [{ type: 'text', text: CODEX_CONTINUE_PROMPT }],
                  });
                } catch (err) {
                  contErr = err;
                }

                const contFailureSignal = contErr || (
                  contRes &&
                  typeof contRes === 'object' &&
                  contRes._meta?.jetbrains?.air?.sessionFailure
                    ? contRes
                    : null
                );

                if (contFailureSignal) {
                  const secondHit = detectCodexQuotaWait(contFailureSignal, {
                    profile,
                    updates: turnState.promptSessionInfoUpdates,
                    nowMs: nowFn(),
                  });
                  if (secondHit) {
                    clearQuotaWaitProgress();
                    throw buildCodexQuotaManualError('second_exhaustion', {
                      resetAtMs: secondHit.resetAtMs,
                      nowMs: nowFn(),
                    });
                  }
                  if (contErr) {
                    clearQuotaWaitProgress();
                    if (typeof contErr === 'object' && contErr !== null) contErr.noColdRetry = true;
                    throw contErr;
                  }
                  const contTypedErr = buildTypedSessionFailureError(contRes, { afterQuotaWait: true });
                  if (contTypedErr) {
                    clearQuotaWaitProgress();
                    throw contTypedErr;
                  }
                }

                clearQuotaWaitProgress('prompt_completed', `${profile.name} 已完成原会话续跑`);
              }
            }

            turnState.stage = 'prompt_completed';
            logger.info('acp-supervisor', 'ACP supervisor prompt completed', {
              agentId: profile.id,
              sessionId: entry.sessionId,
              modelId: targetModel,
              receivedChunks: turnState.receivedChunks,
              outputChars: out.length,
              reusedSession,
            });
            return redactText(out).trim();
          } finally {
            turnState.activeChunkSink = null;
          }
        };

        return await callback({ prompt, sessionId: entry.sessionId, reusedSession });
      };

      resetWatchdog();
      return await Promise.race([runWork(), exitPromise, timeoutPromise, abortedPromise]);
    } catch (err) {
      sessionErrMsg = err?.message || String(err);
      logger.error('acp-supervisor', 'ACP supervisor session failed', {
        agentId: profile.id,
        error: err?.message,
        stderr: entry?.stderrBuf?.slice(-300) || '',
        reusedSession,
      });
      if (
        reusedSession &&
        !turnState.manuallyAborted &&
        !turnState.quotaExhaustedDetected &&
        !err?.noColdRetry &&
        turnState.receivedChunks === 0
      ) {
        if (warmAcpSessions.get(scopeKey) === entry) warmAcpSessions.delete(scopeKey);
        killWarmEntry(entry);
        entry = null;
        return { __retryCold: true };
      }
      throw err;
    } finally {
      if (turnState.quotaWaitAbortController) {
        turnState.quotaWaitAbortController.abort();
        turnState.quotaWaitAbortController = null;
      }
      clearQuotaWaitProgress();
      if (turnState.timer) {
        clearTimeout(turnState.timer);
        turnState.timer = null;
      }
      turnState.exitReject = null;
      turnState.watchdogReject = null;
      turnState.abortReject = null;
      complianceLease.release({
        ok: !sessionErrMsg,
        errorMessage: [sessionErrMsg, entry?.stderrBuf || ''].filter(Boolean).join('\n'),
      });
      if (typeof unregisterLive === 'function') {
        try { unregisterLive(); } catch {}
      }
      if (
        entry &&
        canKeepWarm &&
        !sessionErrMsg &&
        !turnState.manuallyAborted &&
        !entry.destroyed &&
        entry.child?.exitCode === null &&
        !entry.child?.killed
      ) {
        entry.turnState = null;
        entry.busy = false;
        entry.lastUsedAt = Date.now();
        entry.idleTimer = setTimeout(() => {
          if (warmAcpSessions.get(scopeKey) === entry && !entry.busy) {
            evictWarmAcpSession(scopeKey);
          }
        }, IDLE_WARM_SESSION_TTL_MS);
        entry.idleTimer.unref();
        warmAcpSessions.set(scopeKey, entry);
      } else if (entry) {
        if (warmAcpSessions.get(scopeKey) === entry) warmAcpSessions.delete(scopeKey);
        killWarmEntry(entry);
      }
    }
  };

  const firstAttempt = await runOnce(true);
  if (firstAttempt && typeof firstAttempt === 'object' && firstAttempt.__retryCold) {
    return await runOnce(false);
  }
  return firstAttempt;
}

function formatTeamCatalog(team, roles) {
  return JSON.stringify(
    team.map(({ id, name, vendor, capabilities }) => ({
      id,
      name,
      vendor,
      capabilities,
      roles: summarizeRolesForAgent(roles, id),
    })),
    null,
    2,
  );
}

/**
 * ACP-backed replacement for planWithSession (used by allocate / direct plan calls).
 */
export async function planWithAcpSupervisor(goal, team, model, {
  roles = [],
  resolvedMentions = [],
  validatePlan,
  timeoutMs = 120000,
  onProgress = null,
  quotaWaitOptions = null,
}) {
  const mentionHint = resolvedMentions.length
    ? `\n用户明确指定的角色/执行者（禁止静默替换，必须出现在 tasks 中）：${resolvedMentions.map(m => `${m.label} -> agentId="${m.agentId}"${m.roleId ? ` (roleId="${m.roleId}")` : ''}`).join('；')}。`
    : '';

  const initialPrompt = [
    '你是 Orca 主协调器。请仅做任务拆解，不要调用本地写文件工具，只返回严格 JSON。',
    `可用执行团队与职位绑定：\n${formatTeamCatalog(team, roles)}`,
    mentionHint,
    `用户目标：\n${goal}`,
    '',
    '请仅输出一个 ```json 代码块，格式如下：',
    '```json',
    '{',
    '  "action": "create_plan",',
    '  "tasks": [',
    '    {',
    '      "id": "plan-1",',
    '      "agentId": "必须来自上面可用团队的 id",',
    '      "roleId": "可选，来自对应 roles.id 或 null",',
    '      "kind": "plan | execute | review | repair | merge",',
    '      "mode": "read-only | workspace-write",',
    '      "objective": "具体明确的子任务目标",',
    '      "acceptance": "可验证的验收标准",',
    '      "dependsOn": []',
    '    }',
    '  ]',
    '}',
    '```',
    '约束：id 需符合 /^[a-z][a-z0-9_-]{0,39}$/；独立任务 dependsOn 为空以便并行执行；禁止循环依赖。',
  ].filter(Boolean).join('\n');

  return withAcpSupervisorSession(model.agentProfile, async ({ prompt }) => {
    let raw = await prompt(initialPrompt);
    for (let attempt = 0; attempt < 2; attempt++) {
      const parsed = extractJsonObject(raw);
      try {
        if (!parsed || !Array.isArray(parsed.tasks)) {
          throw new Error('响应中未找到包含 tasks 数组的合法 JSON 对象');
        }
        return validatePlan({ tasks: parsed.tasks }, team, { roles, resolvedMentions });
      } catch (err) {
        if (attempt === 1) {
          const wrapped = new Error(`ACP 主 Agent 返回的计划校验失败：${err.message}`);
          wrapped.code = 'ACP_SUPERVISOR_INVALID_RESPONSE';
          throw wrapped;
        }
        raw = await prompt(
          `你上一条 JSON 计划未通过确定性校验：${err.message}。\n请修正并仅重新输出合法的 \`\`\`json { "action": "create_plan", "tasks": [...] } \`\`\`。`,
        );
      }
    }
    throw new Error('No validated plan');
  }, { timeoutMs, modelId: model.acpModel ?? null, onProgress, quotaWaitOptions });
}

/**
 * ACP-backed adaptive router (Direct vs Orchestrate).
 */
export async function handleUserTurnWithAcp({
  goal,
  team,
  roles = [],
  resolvedMentions = [],
  historyMessages = [],
  skillContexts = [],
  coordinatorSkillContexts = [],
  projectMemoryPrompt = '',
  workspaceSummary = '',
  schedulingGuidance = '',
  goalMode = false,
  orchestrationMode = false,
  acpCommand = null,
  projectRoot = null,
  runtimeMode = DEFAULT_RUNTIME_MODE,
  interactionMode = DEFAULT_INTERACTION_MODE,
  sessionGrants = null,
  scopeKey = null,
  onPermissionRequest = null,
  model,
  validatePlan,
  timeoutMs = 120000,
  onRegisterLive = null,
  onProgress = null,
  quotaWaitOptions = null,
}) {
  const isOrchestration = Boolean(orchestrationMode);
  if (isOrchestration && (!Array.isArray(team) || team.length === 0)) {
    throw createOrchestrationError('ORCHESTRATION_NO_EXECUTORS', ORCHESTRATION_NO_EXECUTORS_MESSAGE);
  }
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const isPlanOnly = effInteractionMode === 'plan';
  const enforceReadOnly = isOrchestration && isPlanOnly;
  const effectiveGoalMode = isOrchestration ? false : Boolean(goalMode);
  const mustDelegate = isOrchestration || (!isPlanOnly && (resolvedMentions.length > 0 || (effectiveGoalMode && team.length > 0)));
  const safeWorkerSkills = filterWorkerSkillContexts(skillContexts);
  const mentionHint = resolvedMentions.length
    ? `\n用户明确指派了以下成员（必须选择 action="create_plan" 并分配给对应执行者，禁止静默替换）：${resolvedMentions.map(m => `${m.label} -> agentId="${m.agentId}"${m.roleId ? ` (roleId="${m.roleId}")` : ''}`).join('；')}。`
    : '';
  const skillsHint = safeWorkerSkills.length
    ? `\n【本次启用的技能 Skills（请遵循规范，并在委派子任务 objective 中传达关键要求）】\n${safeWorkerSkills.map(s => `### Skill: ${s.name}\n${s.instructions.slice(0, 1500)}`).join('\n\n')}`
    : '';
  const memoryHint = typeof projectMemoryPrompt === 'string' && projectMemoryPrompt.trim()
    ? `\n${projectMemoryPrompt.trim().slice(0, 4800)}`
    : '';
  const workspaceHint = typeof workspaceSummary === 'string' && workspaceSummary.trim()
    ? `\n${workspaceSummary.trim()}`
    : '';
  const schedulingHint = (isOrchestration || !isPlanOnly) && team.length > 0 && typeof schedulingGuidance === 'string'
    ? schedulingGuidance
    : '';
  const goalHint = effectiveGoalMode
    ? '\n【/goal 持续自治目标模式】用户期望彻底达成目标：请拆解为可验证、可闭环执行的清晰子任务（含实现与验收），不要半途而废。'
    : '';
  const orchestrationHint = buildOrchestrationCoordinatorGuidance({
    orchestrationMode: isOrchestration,
    interactionMode: effInteractionMode,
    coordinatorSkillContexts,
    team,
    roles,
  });
  const planModeHint = (isPlanOnly && !isOrchestration)
    ? '\n【Plan 仅规划模式】你当前只能调研、分析并输出清晰的结构化方案，严禁修改文件、执行命令或返回 action="create_plan"，请返回 {"action":"direct","reply":"你的结构化实施计划"}。'
    : '';
  const historyText = (isOrchestration ? [] : historyMessages).slice(-8)
    .map(m => `${m.role === 'user' ? '用户' : 'Orca'}: ${m.content.slice(0, 400)}`)
    .join('\n');

  const initialPrompt = [
    '你是用户的私人 AI 管家（Orca），随时响应用户的对话、咨询与团队管理需求。',
    team.length ? `你手底下当前可用的执行团队与职位绑定：\n${formatTeamCatalog(team, roles)}` : '当前暂无可用手下执行 Agent（请直接作为私人 AI 回答用户）。',
    (isPlanOnly && !isOrchestration)
      ? planModeHint
      : (mustDelegate
          ? (isOrchestration
              ? '本次为显式 /orchestration 多智能体协作任务：必须返回 action="create_plan" 及合法 tasks 数组（明确职责、无冲突并行分工、显式依赖与独立验收审查），严禁返回 action="direct"。'
              : '本次需要委派手下执行：请返回 action="create_plan" 及合法 tasks 数组（每个子任务目标清晰、验收明确）。')
          : '请先自然判断用户意图类型，不要强行拆解规划：\n' +
            '- 日常交流、概念咨询、方案讨论、头脑风暴、询问建议或询问手下团队情况：直接返回 {"action":"direct","reply":"你的自然中文回复"}，绝不强行建任务！\n' +
            '- 明确要求写代码、改造项目、审查代码、多步骤工程落地或明确委派执行：返回 {"action":"create_plan","reply":"向用户简短汇报你将安排哪些手下去做","tasks":[...]}（请依据工作区继承与并发原则合理设置 dependsOn）。'),
    mentionHint,
    workspaceHint,
    schedulingHint,
    goalHint,
    orchestrationHint,
    skillsHint,
    memoryHint,
    historyText ? `近期对话：\n${historyText}` : '',
    `用户消息：\n${goal}`,
    '',
    '请仅输出一个 ```json 代码块：',
    '```json',
    (isPlanOnly && !isOrchestration)
      ? '{"action":"direct","reply":"结构化的只读分析与实现方案"}'
      : (mustDelegate
          ? `{"action":"create_plan","reply":"简短中文说明","tasks":[{"id":"t1","agentId":"...","roleId":null,"kind":"${enforceReadOnly ? 'plan' : 'execute'}","mode":"read-only","objective":"...","acceptance":"...","dependsOn":[]}]}`
          : '{"action":"direct","reply":"自然清晰的中文回复"}  或  {"action":"create_plan","reply":"简短中文说明","tasks":[{"id":"t1","agentId":"...","roleId":null,"kind":"execute","mode":"read-only","objective":"...","acceptance":"...","dependsOn":[]}]}'),
    '```',
  ].filter(Boolean).join('\n');

  const configValues = { ...(model.acpConfig || {}) };
  if (acpCommand === 'plan' || isPlanOnly) configValues.collaboration_mode = 'plan';

  // T3-Code Direct-First UX: unless user explicitly @mentions an Agent/Role, triggers /goal, or invokes /orchestration,
  // run directly in the workspace via the active ACP Agent without creating delegated sub-tasks (t1).
  if (!mustDelegate) {
    return withAcpSupervisorSession(model.agentProfile, async ({ prompt, sessionId, reusedSession }) => {
      const directPrompt = [
        isPlanOnly
          ? '【当前处于 Plan 仅规划模式】你只能读取并分析当前工作区，输出清晰的结构化实施方案，严禁修改文件或执行写命令。'
          : '',
        skillsHint,
        !reusedSession && historyText ? `近期对话：\n${historyText}` : '',
        goal,
      ].filter(Boolean).join('\n\n');

      const raw = await prompt(directPrompt);
      const trimmedRaw = String(raw || '').trim();
      let reply = trimmedRaw;
      if (trimmedRaw.startsWith('{') || /^```json\b/i.test(trimmedRaw)) {
        const parsed = extractJsonObject(trimmedRaw);
        if (parsed && typeof parsed.reply === 'string' && parsed.reply.trim()) {
          reply = parsed.reply.trim();
        }
      }
      if (!reply) throw new Error('Empty supervisor response');
      return { mode: 'direct', plan: null, resolvedMentions, reply, sessionId };
    }, {
      timeoutMs,
      modelId: model.acpModel ?? null,
      configValues,
      projectRoot,
      runtimeMode,
      interactionMode: effInteractionMode,
      sessionGrants,
      scopeKey,
      rawMarkdownStream: true,
      keepWarm: Boolean(scopeKey && projectRoot),
      onPermissionRequest,
      onRegisterLive,
      onProgress,
      quotaWaitOptions,
    });
  }

  return withAcpSupervisorSession(model.agentProfile, async ({ prompt, sessionId }) => {
    let raw = await prompt(initialPrompt);
    for (let attempt = 0; attempt < 2; attempt++) {
      const parsed = extractJsonObject(raw);
      if (!parsed) {
        if (!mustDelegate && raw.trim()) {
          return { mode: 'direct', plan: null, resolvedMentions, reply: raw.trim(), sessionId };
        }
        if (attempt === 1) {
          if (isOrchestration) {
            throw createOrchestrationError('ORCHESTRATION_PLAN_REQUIRED', 'ACP 主 Agent 未返回合法 JSON 协作计划（/orchestration 禁止静默降级为普通直答）。');
          }
          throw new Error('ACP 主 Agent 未返回合法 JSON 计划');
        }
        onProgress?.({ kind: 'reset' });
        raw = await prompt('请仅输出一个包含 action="create_plan" 和 tasks 的合法 ```json 代码块。');
        continue;
      }

      if ((!isOrchestration && isPlanOnly) || (parsed.action === 'direct' && !mustDelegate)) {
        const reply = String(parsed.reply || raw || '').trim();
        if (!reply) throw new Error('Empty supervisor response');
        return { mode: 'direct', plan: null, resolvedMentions, reply, sessionId };
      }

      if (parsed.action === 'create_plan' || Array.isArray(parsed.tasks)) {
        try {
          const validated = validatePlan({ tasks: parsed.tasks }, team, {
            roles,
            resolvedMentions,
            orchestrationMode: isOrchestration,
            enforceReadOnly,
          });
          return {
            mode: 'orchestrate',
            plan: validated,
            resolvedMentions,
            reply: String(parsed.reply || '').trim(),
            sessionId,
          };
        } catch (err) {
          if (attempt === 1) {
            const wrapped = new Error(`ACP 主 Agent 计划校验失败：${err.message}`);
            wrapped.code = err?.code || 'ACP_SUPERVISOR_INVALID_RESPONSE';
            throw wrapped;
          }
          onProgress?.({ kind: 'reset' });
          raw = await prompt(
            isOrchestration
              ? `计划校验失败：${err.message}。\n请按协作约束修正（review/plan 必须 read-only；所有 workspace-write 任务必须被后续只读 review 的 dependsOn 依赖链覆盖）并仅重新输出合法的 \`\`\`json 代码块。`
              : `计划校验失败：${err.message}。\n请修正并仅重新输出合法的 \`\`\`json 代码块。`,
          );
          continue;
        }
      }

      if (!mustDelegate && typeof parsed.reply === 'string' && parsed.reply.trim()) {
        return { mode: 'direct', plan: null, resolvedMentions, reply: parsed.reply.trim(), sessionId };
      }
      if (attempt === 1) {
        if (isOrchestration) {
          throw createOrchestrationError('ORCHESTRATION_PLAN_REQUIRED', ORCHESTRATION_PLAN_REQUIRED_MESSAGE);
        }
        throw new Error('No validated plan created for explicit @mention delegation');
      }
      onProgress?.({ kind: 'reset' });
      raw = await prompt(
        isOrchestration
          ? '当前为 /orchestration 多智能体协作模式，禁止静默直接回复；请输出合法的 {"action":"create_plan","reply":"...","tasks":[...]} JSON 代码块。'
          : '本次需要委派执行，请输出合法的 {"action":"create_plan","tasks":[...]} JSON 代码块。',
      );
    }
    throw new Error('Empty supervisor response');
  }, {
    timeoutMs,
    modelId: model.acpModel ?? null,
    configValues,
    projectRoot,
    runtimeMode,
    interactionMode: effInteractionMode,
    sessionGrants,
    scopeKey,
    onPermissionRequest,
    onRegisterLive,
    onProgress,
    quotaWaitOptions,
  });
}

/**
 * ACP-backed multi-turn follow-up inside an existing Run.
 */
export async function followUpWithAcpSupervisor({
  run,
  messages = [],
  followUpText,
  team,
  roles = [],
  resolvedMentions = [],
  skillContexts = [],
  projectMemoryPrompt = '',
  goalMode = false,
  projectRoot = null,
  runtimeMode = DEFAULT_RUNTIME_MODE,
  interactionMode = DEFAULT_INTERACTION_MODE,
  sessionGrants = null,
  scopeKey = null,
  onPermissionRequest = null,
  model,
  store,
  orchestrator,
  validateAdditionalTasks,
  timeoutMs = 120000,
  onRegisterLive = null,
  onProgress = null,
  quotaWaitOptions = null,
}) {
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const isPlanOnly = effInteractionMode === 'plan';
  const existingKeys = run.tasks.map(t => t.planKey || t.id);
  const taskSummary = run.tasks.map(t =>
    `- [${t.planKey}] owner=${t.agentId}${t.roleName ? ` (@${t.roleName})` : ''} kind=${t.kind} state=${t.state} acceptance=${t.acceptanceState} objective="${t.objective.slice(0, 120)}"${t.result ? ` result="${String(t.result).slice(0, 160)}"` : ''}`
  ).join('\n');
  const recentHistory = messages.slice(-8)
    .map(m => `${m.role === 'user' ? '用户' : 'Orca'}: ${m.content.slice(0, 300)}`)
    .join('\n');
  const mentionHint = resolvedMentions.length
    ? `\n本次用户明确指派（禁止静默替换）：${resolvedMentions.map(m => `${m.label} -> agentId="${m.agentId}"${m.roleId ? ` (roleId="${m.roleId}")` : ''}`).join('；')}。`
    : '';
  const skillsHint = skillContexts.length
    ? `\n【启用技能 Skills】\n${skillContexts.map(s => `### ${s.name}\n${s.instructions.slice(0, 1200)}`).join('\n\n')}`
    : '';
  const memoryHint = typeof projectMemoryPrompt === 'string' && projectMemoryPrompt.trim()
    ? `\n${projectMemoryPrompt.trim().slice(0, 3600)}`
    : '';
  const goalHint = goalMode ? '\n【/goal 持续目标模式】请补充完整可验收的子任务以便持续自治闭环完成目标。' : '';

  const initialPrompt = [
    '你是用户的私人 AI 管家（Orca），正在多轮对话中随时响应用户并帮用户管理手底下的执行 Agent。不要直接修改磁盘文件，仅返回一个 ```json 决策块。',
    `可用执行团队：\n${formatTeamCatalog(team, roles)}`,
    `已有 planKey 列表（新增任务 id 不可重名，dependsOn 可引用它们）：${JSON.stringify(existingKeys)}`,
    `【当前 Run 任务状态】\n${taskSummary || '(无任务)'}`,
    recentHistory ? `【近期对话】\n${recentHistory}` : '',
    mentionHint,
    goalHint,
    skillsHint,
    memoryHint,
    `【用户最新消息】\n${followUpText}`,
    '',
    '可选动作 JSON（任选其一）：',
    '1) {"action":"reply","reply":"简洁中文回复"}',
    '2) {"action":"add_tasks","reply":"中文说明","tasks":[{"id":"...","agentId":"...","roleId":null,"kind":"execute","mode":"read-only","objective":"...","acceptance":"...","dependsOn":[]}]}',
    '3) {"action":"send_task_instruction","planKey":"已有planKey","instruction":"补充指令","reply":"中文说明"}',
    '4) {"action":"request_review","objective":"可选","acceptance":"可选","reply":"中文说明"}',
  ].filter(Boolean).join('\n');

  const addedTasks = [];
  const sentInstructions = [];
  let reviewCreated = null;

  return withAcpSupervisorSession(model.agentProfile, async ({ prompt }) => {
    let raw = await prompt(initialPrompt);
    for (let attempt = 0; attempt < 2; attempt++) {
      const parsed = extractJsonObject(raw);
      if (!parsed) {
        return { reply: raw.trim() || '已收到指令并更新当前对话状态。', addedTasks, sentInstructions, reviewCreated };
      }

      try {
        const isOrchFollowUp = run?.workflowMode === WORKFLOW_MODE_ORCHESTRATION;
        const frozenTeamIds = (team || []).map(a => a.id);
        if (parsed.action === 'add_tasks' && Array.isArray(parsed.tasks)) {
          const validated = validateAdditionalTasks({ tasks: parsed.tasks }, existingKeys, team, {
            roles,
            resolvedMentions,
            orchestrationMode: isOrchFollowUp,
            enforceReadOnly: isOrchFollowUp && isPlanOnly,
            requireReviewForWrites: isOrchFollowUp,
            maxTasksPerRun: store.policy?.maxTasksPerRun,
          });
          const appended = store.appendTasksToRun(run.runId, validated);
          for (const t of appended) {
            existingKeys.push(t.planKey);
            addedTasks.push(t);
          }
          const fallbackReply = `已追加 ${appended.length} 个子任务：${appended.map(t => `[${t.planKey}] ${t.agent}`).join('、')}。`;
          return { reply: String(parsed.reply || fallbackReply).trim(), addedTasks, sentInstructions, reviewCreated };
        }
        if (parsed.action === 'send_task_instruction' && parsed.planKey && parsed.instruction) {
          const target = store.tasks(run.runId).find(t => t.planKey === parsed.planKey || t.taskId === parsed.planKey);
          if (!target) throw new Error(`Unknown task: ${parsed.planKey}`);
          orchestrator.sendMessage(target.taskId, String(parsed.instruction));
          sentInstructions.push({ planKey: target.planKey, instruction: String(parsed.instruction) });
          return {
            reply: String(parsed.reply || `已向 [${target.planKey}] 下发补充指令。`).trim(),
            addedTasks,
            sentInstructions,
            reviewCreated,
          };
        }
        if (parsed.action === 'request_review') {
          const res = await orchestrator.requestReview(run.runId, {
            objective: parsed.objective,
            acceptance: parsed.acceptance,
            ...(isOrchFollowUp ? { agents: team, allowedTeamIds: frozenTeamIds } : {}),
          });
          reviewCreated = res.reviewTask;
          addedTasks.push(res.reviewTask);
          return {
            reply: String(parsed.reply || `已创建独立审查任务 [${res.reviewTask.planKey}]。`).trim(),
            addedTasks,
            sentInstructions,
            reviewCreated,
          };
        }
        return {
          reply: String(parsed.reply || raw || '已收到指令。').trim(),
          addedTasks,
          sentInstructions,
          reviewCreated,
        };
      } catch (err) {
        if (attempt === 1) throw err;
        onProgress?.({ kind: 'reset' });
        raw = await prompt(`动作校验失败：${err.message}。请修正并重新输出合法的 \`\`\`json 代码块。`);
      }
    }
    return { reply: '已收到指令。', addedTasks, sentInstructions, reviewCreated };
  }, {
    timeoutMs,
    modelId: model.acpModel ?? null,
    configValues: isPlanOnly ? { ...(model.acpConfig || {}), collaboration_mode: 'plan' } : undefined,
    projectRoot: projectRoot || run?.projectRoot || null,
    runtimeMode,
    interactionMode: effInteractionMode,
    sessionGrants,
    scopeKey: scopeKey || run?.conversationId || run?.runId || null,
    onPermissionRequest,
    onRegisterLive,
    onProgress,
    quotaWaitOptions,
  });
}

/**
 * ACP-backed Event-Driven Supervisor Loop (replaces Mastra loop when provider === 'acp').
 */
export async function superviseRunWithAcp({
  runId,
  model,
  team,
  allAgents,
  roles,
  store,
  orchestrator,
  buildEvidenceDigest,
  validateAdditionalTasks,
  maxTurns = 6,
  turnOffset = 0,
  timeoutMs = 120000,
  autopilotMode = undefined,
  runtimeMode = undefined,
  interactionMode = undefined,
  onRegisterLive = null,
  onReworkCreated = null,
  onProgress = null,
  quotaWaitOptions = null,
}) {
  let turns = 0;
  let lastSummary = '';
  let pausedForUserQuestion = false;
  let waitingForRunningTasks = false;
  let awaitingManualIntervention = false;
  let manualInterventionReason = null;
  let manualInterventionDetail = '';
  let budgetExhausted = false;
  const evaluatedAmbiguousIds = new Set();

  const initialRun = store.getRun(runId);
  const isOrchestration = initialRun.workflowMode === WORKFLOW_MODE_ORCHESTRATION;
  const allowedTeamIds = (team || []).map(a => a.id);
  const allowedTeamSet = new Set(allowedTeamIds);
  const effectiveAgents = isOrchestration ? (team || []) : allAgents;
  const safeTurnOffset = Math.max(0, Number.isInteger(turnOffset) ? turnOffset : 0);
  const resolvedAutopilot = typeof autopilotMode === 'boolean'
    ? autopilotMode
    : Boolean(orchestrator.isAutopilotForRun?.(initialRun));
  const effectiveAutopilot = isOrchestration ? false : resolvedAutopilot;
  const isPlanOnly = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE) === 'plan';

  const recordManualStop = info => {
    if (!info) return;
    awaitingManualIntervention = true;
    manualInterventionReason = info.reason || 'manual_required';
    manualInterventionDetail = info.detail || '';
    if (info.reason === 'budget_exhausted' || info.reason === 'turn_budget_exhausted') {
      budgetExhausted = true;
    }
  };

  const dispatchOptions = {
    agents: effectiveAgents,
    ...(runtimeMode !== undefined ? { runtimeMode } : {}),
    ...(interactionMode !== undefined ? { interactionMode } : {}),
    ...(isOrchestration ? { allowedTeamIds, enforceReadOnly: isPlanOnly } : {}),
    autopilotMode: effectiveAutopilot,
  };
  const assertTaskInCurrentRun = tid => {
    const t = store.get(tid);
    if (t.runId !== runId) {
      const err = new Error(`Task ${tid} does not belong to run ${runId}`);
      err.code = 'TASK_RUN_MISMATCH';
      throw err;
    }
    return t;
  };

  while (true) {
    let run = store.getRun(runId);
    if (['CANCELLED', 'CANCELLING', 'COMPLETED', 'REPAIR_LIMIT_REACHED', 'APPROVAL_REJECTED'].includes(run.status)) {
      break;
    }
    if (run.approvals.some(a => a.decision === 'pending') || run.tasks.some(t => t.state === 'WAITING_APPROVAL')) {
      break;
    }

    if (isOrchestration) {
      const preReview = evaluatePendingOrchestrationReviews({
        store,
        orchestrator,
        runId,
        allowedTeamIds,
        evaluatedAmbiguousIds,
        onReworkCreated,
      });
      if (preReview.manualIntervention) {
        recordManualStop(preReview.manualIntervention);
        break;
      }
      run = store.getRun(runId);
      if (['CANCELLED', 'CANCELLING', 'COMPLETED', 'REPAIR_LIMIT_REACHED', 'APPROVAL_REJECTED'].includes(run.status)) {
        break;
      }
      const hasPendingSteers = typeof store.hasPendingSteersForRun === 'function' && store.hasPendingSteersForRun(runId);
      if (!effectiveAutopilot && !hasPendingSteers && canRunMarkCompleted(run)) {
        break;
      }
    }

    const hasWaitingUserInput = Boolean(
      (run.questions || []).some(q => q.status === 'pending')
      || run.tasks.some(t => t.state === 'WAITING_USER_INPUT'),
    );
    const hasReadyNonMerge = run.tasks.some(t => t.state === 'READY' && t.kind !== 'merge');
    const hasRunningTasks = run.tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
    const hasFailedOrInterrupted = run.tasks.some(t => ['FAILED', 'INTERRUPTED'].includes(t.state));

    if (hasWaitingUserInput && !hasReadyNonMerge) {
      pausedForUserQuestion = true;
      break;
    }
    if (isOrchestration && hasRunningTasks && !hasReadyNonMerge) {
      waitingForRunningTasks = true;
      break;
    }
    if (isOrchestration && hasFailedOrInterrupted && !hasReadyNonMerge && !hasRunningTasks) {
      const failedTask = run.tasks.find(t => ['FAILED', 'INTERRUPTED'].includes(t.state));
      recordManualStop({
        reason: 'task_failed',
        detail: `子任务（${failedTask?.planKey || failedTask?.taskId || '未知'}）执行${failedTask?.state === 'INTERRUPTED' ? '中断' : '失败'}，自动监督已停止且不会自动重试或合并。请排查任务详情后决定是否手动重试。`,
      });
      break;
    }

    if (safeTurnOffset + turns >= maxTurns) {
      if (isOrchestration && !canRunMarkCompleted(run)) {
        recordManualStop({
          reason: 'turn_budget_exhausted',
          detail: `自动监督已达到轮次预算上限（${safeTurnOffset + turns}/${maxTurns} 轮），已停止继续派发且不会自动批准或合并。请核查当前任务状态与审查结果后人工处理。`,
        });
      }
      break;
    }

    turns++;
    const effectiveTurnNo = safeTurnOffset + turns;

    const claimedSteers = typeof store.claimPendingSteersForRun === 'function'
      ? store.claimPendingSteersForRun(runId)
      : [];
    const steerNote = claimedSteers.length
      ? `\n\n【用户实时引导（高优先级，请立即据此调整方向）】\n${claimedSteers.map(s => `- ${s.content}`).join('\n')}`
      : '';

    const existingKeys = run.tasks.map(t => t.planKey);
    const digest = buildEvidenceDigest(store, runId, { turnUsed: effectiveTurnNo, maxTurns }) + steerNote;
    const decisionPrompt = [
      '你是常驻 Orca 监督主循环（ACP 驱动）。根据下方真实运行状态与硬证据，仅输出一个下一步动作 ```json 块：',
      `可用执行团队：\n${formatTeamCatalog(team, roles)}`,
      `\n${digest}`,
      '',
      '可选动作（每轮执行一个最优动作；若已有 READY 任务含已规划的 review/repair，优先使用 dispatch_parallel 而不要重复建任务；注意 reviewer 进程 SUCCEEDED 不等于评审通过，必须以 acceptance=passed 为准）：',
      '1) {"action":"dispatch_parallel","taskIds":["可选，留空派发全部READY任务"],"reply":"简短进展说明"}',
      '2) {"action":"run_workspace_tests","command":"可选","taskId":"可选","reply":"简短进展说明"}',
      '3) {"action":"add_tasks","tasks":[...],"reply":"说明为何追加修复/后续任务"}',
      '4) {"action":"request_review","objective":"可选","acceptance":"可选","reply":"说明发起独立审查"}',
      isOrchestration
        ? '5) {"action":"finish","reply":"【/orchestration 模式】严禁自动批准、自动合并或自动验收交付（即使全局开启了无人值守也不可调用 request_merge）；审查通过后汇报简洁中文结论"}'
        : (effectiveAutopilot
            ? '5) {"action":"request_merge","targetBranch":"可选","reply":"【无人值守】测试与审查通过后自动执行本地合并并验收（不会 git push）"}'
            : '5) {"action":"request_merge","targetBranch":"可选","reply":"说明生成合并审批单"}'),
      '6) {"action":"finish","reply":"全部完成、等待审批或需人工介入时的简洁中文结论"}',
    ].join('\n');

    const decision = await withAcpSupervisorSession(model.agentProfile, async ({ prompt }) => {
      const raw = await prompt(decisionPrompt);
      return extractJsonObject(raw) || { action: 'finish', reply: raw };
    }, {
      timeoutMs,
      modelId: model.acpModel ?? null,
      projectRoot: run.projectRoot || null,
      runtimeMode: runtimeMode ?? DEFAULT_RUNTIME_MODE,
      interactionMode: interactionMode ?? DEFAULT_INTERACTION_MODE,
      onRegisterLive,
      onProgress,
      quotaWaitOptions,
    });

    const action = decision?.action || 'finish';
    let tookAction = false;

    if (action === 'dispatch_parallel') {
      tookAction = true;
      let dispatched;
      if (Array.isArray(decision.taskIds) && decision.taskIds.length) {
        const validIds = [];
        for (const tid of decision.taskIds) {
          const t = assertTaskInCurrentRun(tid);
          if (isOrchestration) {
            if (t.kind === 'merge') {
              const err = new Error('ORCHESTRATION_MERGE_FORBIDDEN: 协作模式下禁止派发合并任务');
              err.code = 'ORCHESTRATION_MERGE_FORBIDDEN';
              throw err;
            }
            if (allowedTeamSet.size > 0 && !allowedTeamSet.has(t.agentId)) {
              const err = new Error(`TEAM_BOUNDARY_VIOLATION: 任务 ${t.planKey} 执行者 ${t.agentId} 超出冻结团队范围`);
              err.code = 'TEAM_BOUNDARY_VIOLATION';
              throw err;
            }
            if (isPlanOnly && t.mode === 'workspace-write') {
              const err = new Error('PLAN_MODE_WRITE_FORBIDDEN: Plan 模式下禁止派发写入任务');
              err.code = 'PLAN_MODE_WRITE_FORBIDDEN';
              throw err;
            }
          }
          if (t.state === 'READY') validIds.push(t.taskId);
        }
        dispatched = validIds.length ? await orchestrator.dispatchParallel(validIds, dispatchOptions) : [];
      } else {
        dispatched = await orchestrator.dispatchAllReady(runId, dispatchOptions);
      }
      if (dispatched.length) {
        await orchestrator.awaitTasks(dispatched.map(d => d.taskId), { timeoutMs });
      }
      if (isOrchestration) {
        const revCheck = evaluatePendingOrchestrationReviews({
          store,
          orchestrator,
          runId,
          allowedTeamIds,
          evaluatedAmbiguousIds,
          onReworkCreated,
        });
        if (revCheck.manualIntervention) {
          recordManualStop(revCheck.manualIntervention);
        }
      }
    } else if (action === 'run_workspace_tests') {
      tookAction = true;
      if (decision.taskId) assertTaskInCurrentRun(decision.taskId);
      const latestRun = store.getRun(runId);
      const ws = decision.taskId
        ? latestRun.workspaces.find(w => w.taskId === decision.taskId)
        : latestRun.workspaces.filter(w => w.status === 'INTEGRATED' || w.status === 'COMPLETED').at(-1);
      const cwd = ws?.rootPath || latestRun.projectRoot;
      if (cwd) {
        await runWorkspaceTests({
          cwd,
          command: decision.command || null,
          store,
          runId,
          taskId: decision.taskId || null,
          workspaceId: ws?.id ?? null,
          branch: ws?.branch ?? null,
          headCommit: ws?.headCommit ?? null,
        });
      }
    } else if (action === 'add_tasks' && Array.isArray(decision.tasks) && decision.tasks.length) {
      tookAction = true;
      const validated = validateAdditionalTasks({ tasks: decision.tasks }, existingKeys, team, {
        roles,
        orchestrationMode: isOrchestration,
        enforceReadOnly: isOrchestration && isPlanOnly,
        requireReviewForWrites: isOrchestration,
        maxTasksPerRun: store.policy?.maxTasksPerRun,
      });
      store.appendTasksToRun(runId, validated);
    } else if (action === 'request_review') {
      tookAction = true;
      const { reviewTask } = await orchestrator.requestReview(runId, {
        objective: decision.objective,
        acceptance: decision.acceptance,
        targetTaskIds: Array.isArray(decision.targetTaskIds) ? decision.targetTaskIds : undefined,
        reviewerAgentId: typeof decision.reviewerAgentId === 'string' ? decision.reviewerAgentId : undefined,
        agents: effectiveAgents,
        ...(isOrchestration ? { allowedTeamIds } : {}),
      });
      await orchestrator.dispatchTask(reviewTask.taskId, dispatchOptions);
      const [settled] = await orchestrator.awaitTasks([reviewTask.taskId], { timeoutMs });
      if (settled.state === 'SUCCEEDED') {
        if (isOrchestration) {
          const revCheck = evaluatePendingOrchestrationReviews({
            store,
            orchestrator,
            runId,
            allowedTeamIds,
            evaluatedAmbiguousIds,
            onReworkCreated,
          });
          if (revCheck.manualIntervention) {
            recordManualStop(revCheck.manualIntervention);
          }
        } else {
          orchestrator.evaluateReviewOutcome(reviewTask.taskId, { autoCreateRepair: false });
        }
      }
    } else if (action === 'request_merge') {
      if (isOrchestration) {
        recordManualStop({
          reason: 'merge_requires_manual_action',
          detail: '协作模式禁止自动批准、自动合并或自动验收交付；请人工核查改动后在变更面板处理合并。',
        });
      } else {
        tookAction = true;
        await orchestrator.requestMerge(runId, { targetBranch: decision.targetBranch, autopilotMode: effectiveAutopilot });
      }
    }

    const summaryText = String(decision?.reply || '').trim();
    if (summaryText) {
      lastSummary = summaryText;
      const latest = store.getRun(runId);
      if (latest.conversationId) {
        store.addMessage({
          conversationId: latest.conversationId,
          runId,
          role: 'assistant',
          content: lastSummary,
          metadata: { kind: 'supervisor_turn', turn: effectiveTurnNo, transport: 'acp', agentId: model.agentProfile.id },
        });
      }
    }

    if (isOrchestration && !awaitingManualIntervention) {
      const postReview = evaluatePendingOrchestrationReviews({
        store,
        orchestrator,
        runId,
        allowedTeamIds,
        evaluatedAmbiguousIds,
        onReworkCreated,
      });
      if (postReview.manualIntervention) {
        recordManualStop(postReview.manualIntervention);
      }
    }
    if (awaitingManualIntervention) break;

    const postTurnRun = store.getRun(runId);
    if (['CANCELLED', 'CANCELLING', 'COMPLETED', 'REPAIR_LIMIT_REACHED', 'APPROVAL_REJECTED'].includes(postTurnRun.status)) {
      break;
    }
    if (postTurnRun.approvals.some(a => a.decision === 'pending') || postTurnRun.tasks.some(t => t.state === 'WAITING_APPROVAL')) {
      break;
    }

    const postWaitingQuestion = Boolean(
      (postTurnRun.questions || []).some(q => q.status === 'pending')
      || postTurnRun.tasks.some(t => t.state === 'WAITING_USER_INPUT'),
    );
    const postHasReady = postTurnRun.tasks.some(t => t.state === 'READY' && t.kind !== 'merge');
    const postHasRunning = postTurnRun.tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
    const postHasFailedOrInterrupted = postTurnRun.tasks.some(t => ['FAILED', 'INTERRUPTED'].includes(t.state));

    if (postWaitingQuestion && !postHasReady) {
      pausedForUserQuestion = true;
      break;
    }
    if (isOrchestration && postHasRunning && !postHasReady) {
      waitingForRunningTasks = true;
      break;
    }
    if (isOrchestration && postHasFailedOrInterrupted && !postHasReady && !postHasRunning) {
      const failedTask = postTurnRun.tasks.find(t => ['FAILED', 'INTERRUPTED'].includes(t.state));
      recordManualStop({
        reason: 'task_failed',
        detail: `子任务（${failedTask?.planKey || failedTask?.taskId || '未知'}）执行${failedTask?.state === 'INTERRUPTED' ? '中断' : '失败'}，自动监督已停止且不会自动重试或合并。请排查任务详情后决定是否手动重试。`,
      });
      break;
    }

    const hasMoreSteers = typeof store.hasPendingSteersForRun === 'function' && store.hasPendingSteersForRun(runId);
    if (isOrchestration && !effectiveAutopilot && !hasMoreSteers && canRunMarkCompleted(postTurnRun)) {
      break;
    }
    if (safeTurnOffset + turns >= maxTurns) {
      if (isOrchestration && !canRunMarkCompleted(postTurnRun)) {
        recordManualStop({
          reason: 'turn_budget_exhausted',
          detail: `自动监督已达到轮次预算上限（${safeTurnOffset + turns}/${maxTurns} 轮），已停止继续派发且不会自动批准或合并。请核查当前任务状态与审查结果后人工处理。`,
        });
      }
      break;
    }
    if (!tookAction && !hasMoreSteers) break;
  }

  const finalRun = store.getRun(runId);
  if (
    !awaitingManualIntervention &&
    !pausedForUserQuestion &&
    !waitingForRunningTasks &&
    !budgetExhausted &&
    canRunMarkCompleted(finalRun)
  ) {
    store.setRunStatus(runId, 'COMPLETED');
  }
  const latestFinalRun = store.getRun(runId);
  if (latestFinalRun.status === 'COMPLETED' && !isOrchestration) {
    try {
      orchestrator.maybeAutoAcceptDelivery?.(runId, { autopilotMode: effectiveAutopilot });
    } catch {}
  }
  return {
    run: store.getRun(runId),
    turns,
    totalTurns: safeTurnOffset + turns,
    summary: lastSummary,
    pausedForUserQuestion,
    waitingForRunningTasks,
    awaitingManualIntervention,
    manualInterventionReason,
    manualInterventionDetail,
    budgetExhausted,
  };
}
