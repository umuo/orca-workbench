import { fork } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveUnpackedPath } from './providers/drivers.mjs';
import { defaultProviderRegistry } from './providers/registry.mjs';
import { redactText } from './policy.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  SessionPermissionGrants,
  normalizeRuntimeMode,
  normalizeInteractionMode,
  selectPermissionOptionId,
} from './permission-policy.mjs';

const workerScriptPath = resolveUnpackedPath(fileURLToPath(new URL('./duo-worker.mjs', import.meta.url)));

function keyFor(workId, role) {
  return `${workId}:${role === 'lead' ? 'lead' : 'builder'}`;
}

/**
 * Manages long-lived isolated ACP worker processes for Duo (`lead` + `builder`) sessions.
 * Keeps both roles in separate processes and sessions (even when using the same Agent driver),
 * and supports `loadSession` recovery or fallback session reset when a process restarts.
 */
export class DuoSessionPool {
  constructor({ store = null, sessionGrants = null } = {}) {
    this.store = store;
    this.sessionGrants = sessionGrants || new SessionPermissionGrants();
    this.sessions = new Map();
    this.pendingApprovals = new Map();
  }

  getActiveSessionInfo(workId, role) {
    const entry = this.sessions.get(keyFor(workId, role));
    if (!entry) return null;
    const alive = Boolean(entry.child && entry.child.exitCode === null && !entry.child.killed && !entry.closing);
    return {
      key: entry.key,
      workId,
      role,
      pid: entry.pid ?? entry.child?.pid ?? null,
      childPid: entry.childPid ?? null,
      sessionId: entry.sessionId ?? null,
      cwd: entry.cwd,
      agentId: entry.agentId,
      selectedModel: entry.selectedModel ?? null,
      alive,
    };
  }

  async ensureSession({
    workId,
    role,
    profile,
    cwd,
    resumeSessionId = null,
    sessionMode = null,
    runtimeMode = DEFAULT_RUNTIME_MODE,
    interactionMode = DEFAULT_INTERACTION_MODE,
    timeoutMs = 90000,
  }) {
    if (!workId || !profile?.command || !cwd) {
      throw new Error('DUO_ENSURE_SESSION_INVALID_ARGS');
    }
    const normRole = role === 'lead' ? 'lead' : 'builder';
    const key = keyFor(workId, normRole);
    const existing = this.sessions.get(key);
    const resolvedCwd = path.resolve(cwd);

    const requestedModel = typeof profile.selectedModel === 'string' && profile.selectedModel.trim()
      ? profile.selectedModel.trim()
      : null;

    if (
      existing &&
      !existing.closing &&
      existing.child?.exitCode === null &&
      !existing.child?.killed &&
      existing.agentId === profile.id &&
      existing.cwd === resolvedCwd &&
      (existing.selectedModel ?? null) === requestedModel
    ) {
      return {
        entry: existing,
        reusedLive: true,
        resumed: false,
        degradedReset: false,
        sessionId: existing.sessionId,
      };
    }

    if (existing) {
      this.closeRole(workId, normRole);
    }

    const launchMode = normRole === 'builder' ? 'workspace-write' : 'read-only';
    let launchEnv;
    try {
      launchEnv = defaultProviderRegistry.buildLaunchEnv(profile, { mode: launchMode, cwd: resolvedCwd });
    } catch {
      launchEnv = { ...process.env };
    }
    launchEnv.ELECTRON_RUN_AS_NODE = '1';
    launchEnv.ORCA_DUO_ROLE = normRole;
    launchEnv.ORCA_DUO_WORK_ID = workId;

    const child = fork(workerScriptPath, [], {
      cwd: resolvedCwd,
      detached: true,
      execArgv: [],
      env: launchEnv,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });

    const entry = {
      key,
      workId,
      role: normRole,
      agentId: profile.id,
      agentName: profile.name || profile.id,
      selectedModel: requestedModel,
      cwd: resolvedCwd,
      child,
      pid: child.pid ?? null,
      childPid: null,
      sessionId: null,
      supportsLoadSession: false,
      modes: [],
      closing: false,
      activeTurn: null,
    };
    this.sessions.set(key, entry);

    const readyInfo = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        this.closeRole(workId, normRole);
        reject(new Error(`双 Agent 会话启动超时（${normRole === 'lead' ? '主导者' : '施工方'}）`));
      }, Math.min(timeoutMs, 90000));

      const onMsg = msg => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanupListeners();
          entry.sessionId = msg.sessionId || null;
          entry.childPid = msg.childPid ?? null;
          entry.supportsLoadSession = Boolean(msg.supportsLoadSession);
          entry.modes = Array.isArray(msg.modes) ? msg.modes : [];
          resolve({
            resumed: Boolean(msg.resumed),
            degradedReset: Boolean(msg.degradedReset),
            supportsLoadSession: entry.supportsLoadSession,
            sessionId: entry.sessionId,
          });
        } else if (msg.type === 'init_failed') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanupListeners();
          this.closeRole(workId, normRole);
          reject(new Error(msg.error || 'DUO_WORKER_INIT_FAILED'));
        }
      };

      const onExit = code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        if (this.sessions.get(key) === entry) this.sessions.delete(key);
        reject(new Error(`双 Agent 工作进程提前退出 (code=${code ?? 'unknown'})`));
      };

      const onError = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        if (this.sessions.get(key) === entry) this.sessions.delete(key);
        reject(err);
      };

      function cleanupListeners() {
        child.off('message', onMsg);
        child.off('exit', onExit);
        child.off('error', onError);
      }

      child.on('message', onMsg);
      child.once('exit', onExit);
      child.once('error', onError);

      child.send({
        type: 'init',
        profile,
        cwd: resolvedCwd,
        role: normRole,
        resumeSessionId: resumeSessionId || null,
        sessionMode,
        runtimeMode: normalizeRuntimeMode(runtimeMode, DEFAULT_RUNTIME_MODE),
        interactionMode: normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE),
      });
    });

    child.on('message', msg => {
      this.#handleEntryMessage(entry, msg);
    });
    child.once('exit', code => {
      if (this.sessions.get(key) === entry) this.sessions.delete(key);
      this.#clearApprovalsForKey(key);
      if (entry.activeTurn) {
        const t = entry.activeTurn;
        entry.activeTurn = null;
        t.pauseTimer?.();
        t.reject(new Error(entry.closing ? 'DUO_TURN_CANCELLED' : `双 Agent 会话进程意外退出 (code=${code ?? 'unknown'})`));
      }
    });

    return {
      entry,
      reusedLive: false,
      resumed: readyInfo.resumed,
      degradedReset: readyInfo.degradedReset,
      sessionId: readyInfo.sessionId,
    };
  }

  #clearApprovalsForKey(key) {
    for (const [apId, bridge] of this.pendingApprovals.entries()) {
      if (bridge.key === key) {
        this.pendingApprovals.delete(apId);
        try {
          this.store?.cancelPendingApprovalsForTask?.(bridge.taskId);
        } catch {}
      }
    }
  }

  #handleEntryMessage(entry, msg) {
    if (!msg || typeof msg !== 'object') return;
    const turn = entry.activeTurn;

    if (msg.type === 'permission_request') {
      if (!turn || msg.turnId !== turn.turnId) return;
      const roleLabel = entry.role === 'lead' ? '主导者' : '施工方';
      const opts = Array.isArray(msg.options) ? msg.options : [];
      const allowOptionId = selectPermissionOptionId(opts, 'accept');
      const allowAlwaysOptionId = selectPermissionOptionId(opts, 'acceptForSession');
      const rejectOptionId = selectPermissionOptionId(opts, 'decline');
      const toolTitle = msg.summary || msg.toolCall?.title || msg.toolCall?.toolName || msg.toolCall?.kind || '操作';

      try {
        turn.pauseTimer?.();
        if (this.store && turn.taskId && turn.attemptId) {
          this.store.transitionTask(turn.taskId, 'WAITING_APPROVAL', {
            attemptId: turn.attemptId,
            waitingReason: `${roleLabel} · ${entry.agentName} 请求：${toolTitle}`,
          });
        }
        if (this.store && turn.runId) {
          const approval = this.store.createApproval({
            runId: turn.runId,
            taskId: turn.taskId ?? null,
            attemptId: turn.attemptId ?? null,
            kind: 'acp_permission',
            title: `${roleLabel} · ${entry.agentName} 请求权限：${toolTitle}`,
            description: `${msg.reason ? `${msg.reason}\n` : ''}角色：${roleLabel} (${entry.agentName}) · 参数：${JSON.stringify(msg.toolCall ?? {}).slice(0, 600)}`,
            payload: {
              duoWorkId: entry.workId,
              duoRole: entry.role,
              agentId: entry.agentId,
              agentName: entry.agentName,
              taskId: turn.taskId ?? null,
              requestId: msg.requestId,
              toolCall: msg.toolCall ?? {},
              allowOptionId,
              allowAlwaysOptionId,
              category: msg.category ?? 'other',
              toolKey: msg.toolKey ?? null,
              summary: toolTitle,
              hardRedline: Boolean(msg.hardRedline),
              reason: msg.reason ?? null,
            },
          });
          this.pendingApprovals.set(approval.id, {
            key: entry.key,
            workId: entry.workId,
            role: entry.role,
            taskId: turn.taskId ?? null,
            attemptId: turn.attemptId ?? null,
            requestId: msg.requestId,
            scopeKey: turn.scopeKey,
            toolKey: msg.toolKey ?? null,
            allowOptionId,
            allowAlwaysOptionId,
            rejectOptionId,
          });
          turn.onEvent?.({
            kind: 'permission',
            role: entry.role,
            agentName: entry.agentName,
            status: 'pending',
            approvalId: approval.id,
            toolName: toolTitle,
            category: msg.category ?? 'other',
          });
        } else {
          turn.resumeTimer?.();
          entry.child.send({ type: 'permission_response', requestId: msg.requestId, decision: 'rejected', optionId: rejectOptionId });
        }
      } catch {
        turn.resumeTimer?.();
        try {
          entry.child.send({ type: 'permission_response', requestId: msg.requestId, decision: 'rejected', optionId: rejectOptionId });
        } catch {}
      }
      return;
    }

    if (!turn || (msg.turnId && msg.turnId !== turn.turnId)) return;

    if (msg.type === 'activity') {
      turn.resetTimer?.();
      if (this.store && turn.taskId && turn.attemptId) {
        try {
          this.store.event(turn.taskId, turn.attemptId, 'message.delta', {
            text: msg.text,
            duoRole: entry.role,
          });
        } catch {}
      }
      turn.onEvent?.({ kind: 'activity', role: entry.role, text: msg.text, sessionId: msg.sessionId });
      return;
    }

    if (msg.type === 'tool') {
      turn.resetTimer?.();
      if (this.store && turn.taskId && turn.attemptId) {
        try {
          this.store.event(
            turn.taskId,
            turn.attemptId,
            msg.phase === 'started' ? 'tool.started' : 'tool.finished',
            {
              toolName: msg.toolName,
              toolCallId: msg.toolCallId ?? null,
              kind: msg.kind ?? null,
              locations: Array.isArray(msg.locations) ? msg.locations : [],
              phase: msg.phase,
              duoRole: entry.role,
            },
          );
        } catch {}
      }
      turn.onEvent?.({
        kind: 'tool',
        role: entry.role,
        phase: msg.phase,
        toolName: msg.toolName,
        toolCallId: msg.toolCallId ?? null,
        toolKind: msg.kind ?? null,
        locations: Array.isArray(msg.locations) ? msg.locations : [],
      });
      return;
    }

    if (msg.type === 'permission_auto_approved' || msg.type === 'permission_denied') {
      turn.resetTimer?.();
      const evtType = msg.type === 'permission_auto_approved' ? 'permission.auto_approved' : 'permission.denied';
      if (this.store && turn.taskId && turn.attemptId) {
        try {
          this.store.event(turn.taskId, turn.attemptId, evtType, {
            toolName: msg.summary || msg.toolCall?.title || msg.toolCall?.kind || null,
            category: msg.category ?? null,
            toolKey: msg.toolKey ?? null,
            reason: msg.reason ?? null,
            duoRole: entry.role,
          });
        } catch {}
      }
      turn.onEvent?.({
        kind: 'permission',
        role: entry.role,
        status: msg.type === 'permission_auto_approved' ? 'auto_approved' : 'denied',
        toolName: msg.summary || msg.toolCall?.title || msg.toolCall?.kind || '操作',
        category: msg.category ?? 'other',
        reason: msg.reason ?? null,
      });
      return;
    }

    if (msg.type === 'turn_result') {
      entry.activeTurn = null;
      turn.pauseTimer?.();
      if (msg.sessionId) entry.sessionId = msg.sessionId;
      turn.resolve({
        sessionId: msg.sessionId || entry.sessionId,
        text: msg.text || '',
        usage: msg.usage || null,
        stopReason: msg.stopReason || 'end_turn',
        cancelled: Boolean(msg.cancelled),
      });
      return;
    }

    if (msg.type === 'turn_failed' || msg.type === 'worker_exited') {
      entry.activeTurn = null;
      turn.pauseTimer?.();
      const err = new Error(msg.error || `双 Agent 轮次失败 (exit ${msg.code ?? 'unknown'})`);
      if (msg.cancelled) err.code = 'TURN_CANCELLED';
      turn.reject(err);
    }
  }

  resolvePermissionApproval(approval) {
    const bridge = this.pendingApprovals.get(approval?.id);
    if (!bridge) return { forwarded: false };
    this.pendingApprovals.delete(approval.id);

    const entry = this.sessions.get(bridge.key);
    if (!entry || entry.closing) return { forwarded: false };

    if (approval.decision === 'approved' && approval.grantSession && bridge.scopeKey && bridge.toolKey) {
      this.sessionGrants.grant(bridge.scopeKey, bridge.toolKey);
    }

    try {
      if (this.store && bridge.taskId && bridge.attemptId) {
        const t = this.store.get(bridge.taskId);
        if (t?.state === 'WAITING_APPROVAL') {
          this.store.transitionTask(bridge.taskId, 'RUNNING', { attemptId: bridge.attemptId });
        }
      }
    } catch {}

    entry.activeTurn?.resumeTimer?.();

    const rawDecision = approval.rawDecision || (approval.decision === 'approved' ? 'accept' : 'cancel');
    const optionId = approval.decision === 'approved'
      ? (approval.grantSession ? (bridge.allowAlwaysOptionId || bridge.allowOptionId) : bridge.allowOptionId)
      : (rawDecision === 'decline' ? bridge.rejectOptionId : null);

    try {
      entry.child.send({
        type: 'permission_response',
        requestId: bridge.requestId,
        decision: approval.decision,
        rawDecision,
        toolKey: bridge.toolKey || null,
        optionId,
      });
      entry.activeTurn?.onEvent?.({
        kind: 'permission',
        role: entry.role,
        status: approval.decision === 'approved' ? 'approved' : 'denied',
        approvalId: approval.id,
        toolName: approval.payload?.summary || approval.title || '操作',
      });
      return { forwarded: true, grantSession: Boolean(approval.grantSession), toolKey: bridge.toolKey || null };
    } catch {
      return { forwarded: false };
    }
  }

  async runTurn({
    workId,
    role,
    profile,
    cwd,
    resumeSessionId = null,
    sessionMode = null,
    promptText,
    runtimeMode = DEFAULT_RUNTIME_MODE,
    interactionMode = DEFAULT_INTERACTION_MODE,
    scopeKey = null,
    runId = null,
    taskId = null,
    attemptId = null,
    timeoutMs = 300000,
    onEvent = null,
  }) {
    const ensured = await this.ensureSession({
      workId,
      role,
      profile,
      cwd,
      resumeSessionId,
      sessionMode,
      runtimeMode,
      interactionMode,
      timeoutMs,
    });
    const entry = ensured.entry;
    if (entry.activeTurn) {
      throw new Error(`DUO_SESSION_BUSY: ${entry.key}`);
    }

    const turnId = randomUUID();
    const effScope = scopeKey || `${workId}:${entry.role}`;
    const sessionGrantedKeys = this.sessionGrants.list(effScope);

    const turnResult = await new Promise((resolve, reject) => {
      let timer = null;
      let paused = false;

      const pauseTimer = () => {
        paused = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const resetTimer = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (!paused && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (entry.activeTurn?.turnId === turnId) {
              try { entry.child.send({ type: 'cancel', turnId }); } catch {}
              entry.activeTurn = null;
              reject(new Error(`双 Agent 轮次超时（${entry.agentName}）`));
            }
          }, timeoutMs);
        }
      };

      const resumeTimer = () => {
        paused = false;
        resetTimer();
      };

      entry.activeTurn = {
        turnId,
        runId,
        taskId,
        attemptId,
        scopeKey: effScope,
        onEvent,
        resolve: val => {
          pauseTimer();
          resolve(val);
        },
        reject: err => {
          pauseTimer();
          reject(err);
        },
        pauseTimer,
        resumeTimer,
        resetTimer,
      };

      resetTimer();

      try {
        entry.child.send({
          type: 'turn',
          turnId,
          promptText,
          runtimeMode: normalizeRuntimeMode(runtimeMode, DEFAULT_RUNTIME_MODE),
          interactionMode: normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE),
          sessionGrantedKeys,
          sessionMode,
        });
      } catch (err) {
        entry.activeTurn = null;
        pauseTimer();
        reject(err);
      }
    });

    return {
      ...turnResult,
      reusedLive: ensured.reusedLive,
      resumed: ensured.resumed,
      degradedReset: ensured.degradedReset,
      pid: entry.pid,
    };
  }

  cancelActiveTurn(workId, role = null) {
    const roles = role ? [role] : ['lead', 'builder'];
    let cancelledAny = false;
    for (const r of roles) {
      const key = keyFor(workId, r);
      const entry = this.sessions.get(key);
      if (!entry?.activeTurn) continue;
      cancelledAny = true;
      this.#clearApprovalsForKey(key);
      try { entry.child.send({ type: 'cancel', turnId: entry.activeTurn.turnId }); } catch {}
    }
    return cancelledAny;
  }

  closeRole(workId, role) {
    const key = keyFor(workId, role);
    const entry = this.sessions.get(key);
    if (!entry) return false;
    this.sessions.delete(key);
    entry.closing = true;
    this.#clearApprovalsForKey(key);
    if (entry.activeTurn) {
      const err = new Error('双 Agent 会话已停止');
      err.code = 'DUO_TURN_CANCELLED';
      entry.activeTurn.reject(err);
      entry.activeTurn = null;
    }
    try { entry.child.send({ type: 'shutdown' }); } catch {}
    try { entry.child.disconnect?.(); } catch {}
    try { entry.child.unref?.(); } catch {}
    setTimeout(() => {
      try { process.kill(-entry.child.pid, 'SIGKILL'); } catch {
        try { entry.child.kill('SIGKILL'); } catch {}
      }
    }, 300).unref();
    return true;
  }

  closeWork(workId) {
    const a = this.closeRole(workId, 'lead');
    const b = this.closeRole(workId, 'builder');
    return a || b;
  }

  shutdownAll() {
    let count = 0;
    for (const entry of [...this.sessions.values()]) {
      if (this.closeRole(entry.workId, entry.role)) count += 1;
    }
    return count;
  }
}
