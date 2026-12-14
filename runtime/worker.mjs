// Runs with an allowlisted executor environment, strictly isolated from supervisor credentials.
import { randomUUID } from 'node:crypto';
import { AcpAgent } from '@mastra/acp';
import { applyAcpSessionConfig, applyAcpSessionMode } from './providers/acp-runtime.mjs';
import { redactText, redactSecrets } from './policy.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  evaluatePermissionRequest,
  normalizeRuntimeMode,
  normalizeInteractionMode,
  selectPermissionOptionId,
} from './permission-policy.mjs';
import {
  parseExclusiveTaskQuestionOutput,
  buildTaskQuestionContinuationPrompt,
} from './task-question-protocol.mjs';
import {
  MAX_TASK_FOLLOWUP_ROUNDS,
  buildTaskFollowupContinuationPrompt,
} from './task-control-protocol.mjs';
import {
  CODEX_CONTINUE_PROMPT,
  MAX_SESSION_INFO_UPDATES,
  buildCodexQuotaManualError,
  buildTerminalSessionFailureError,
  detectCodexQuotaWait,
  extractTerminalSessionFailure,
  buildQuotaContinuationPrompt,
} from './quota-worker.mjs';
import { stripVerifiedTrailingQuotaError } from './codex-quota-wait.mjs';

const PLAN_MODE_SYSTEM_NOTICE = [
  '【当前处于 Plan 仅规划模式】',
  '你只能读取或分析代码/文件并输出结构化方案与建议；严禁修改、写入、删除文件，也严禁执行写命令或状态变更命令。',
].join('\n');

process.once('message', async ({
  profile,
  cwd,
  context,
  mode,
  enablePermissionBridge,
  promptText = null,
  sessionMode = null,
  runtimeMode = null,
  interactionMode = null,
  sessionGrantedKeys = [],
  autoApprovePermissions = false,
  allowUserQuestions = false,
  allowTaskControl = false,
  allowQuotaWait = false,
}) => {
  const pendingPermissions = new Map();
  let pendingUserQuestion = null;
  let pendingTurnBoundary = null;
  let pendingQuotaWait = null;
  let pendingFollowupConfirm = null;
  let pendingQuotaResumeAck = null;
  let cancelling = false;

  function confirmPendingQuotaResume(evidence = 'first_chunk') {
    if (!pendingQuotaResumeAck || pendingQuotaResumeAck.confirmed) return;
    pendingQuotaResumeAck.confirmed = true;
    try {
      process.send({
        type: 'quota_resumed_ack',
        requestId: pendingQuotaResumeAck.requestId,
        turnNo: pendingQuotaResumeAck.turnNo,
        evidence,
        session: agent.connection.sessionId ?? null,
      });
    } catch {}
  }

  function confirmPendingFollowup(evidence = 'first_chunk') {
    if (!pendingFollowupConfirm || pendingFollowupConfirm.confirmed) return;
    pendingFollowupConfirm.confirmed = true;
    try {
      process.send({
        type: 'followup_ack',
        directiveId: pendingFollowupConfirm.directiveId,
        turnNo: pendingFollowupConfirm.turnNo,
        evidence,
        session: agent.connection.sessionId ?? null,
      });
    } catch {}
  }

  const effectiveRuntimeMode = autoApprovePermissions === true
    ? 'full-access'
    : normalizeRuntimeMode(runtimeMode, DEFAULT_RUNTIME_MODE);
  const effectiveInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const grantedToolKeys = new Set(Array.isArray(sessionGrantedKeys) ? sessionGrantedKeys : []);

  const allowInteractivePermission = mode === 'workspace-write' || enablePermissionBridge === true;

  const agent = new AcpAgent({
    id: profile.id,
    name: profile.name,
    description: mode === 'workspace-write' ? 'Isolated workspace delegated task' : 'Read-only delegated task',
    command: profile.command,
    args: profile.args,
    cwd,
    initialize: { clientCapabilities: {} },
    createClient: base => ({
      sessionUpdate: update => base.sessionUpdate(update),
      requestPermission: async params => {
        if (cancelling) {
          return { outcome: { outcome: 'cancelled' } };
        }
        // An incoming ACP requestPermission on a follow-up turn is verifiable proof the ACP session received the turn.
        // Emit followup_ack BEFORE permission events so persisted replay order stays strictly chronological.
        confirmPendingFollowup('permission_request');
        confirmPendingQuotaResume('permission_request');
        const safeToolCall = redactSecrets(params?.toolCall ?? {});
        const safeOptions = Array.isArray(params?.options) ? redactSecrets(params.options) : [];
        const evaluation = evaluatePermissionRequest(safeToolCall, {
          runtimeMode: effectiveRuntimeMode,
          interactionMode: effectiveInteractionMode,
          cwd,
          sessionGrants: grantedToolKeys,
        });

        if (evaluation.disposition === 'allow') {
          const optId = selectPermissionOptionId(
            safeOptions,
            evaluation.isSessionGranted ? 'acceptForSession' : 'accept',
          );
          if (optId) {
            try {
              process.send({
                type: 'permission_auto_approved',
                toolCall: safeToolCall,
                optionId: optId,
                category: evaluation.category,
                toolKey: evaluation.toolKey,
                summary: evaluation.summary,
                reason: evaluation.reason,
                session: agent.connection.sessionId ?? null,
              });
            } catch {}
            return { outcome: { outcome: 'selected', optionId: optId } };
          }
          if (!allowInteractivePermission) {
            return { outcome: { outcome: 'cancelled' } };
          }
        }

        if (evaluation.disposition === 'deny') {
          try {
            process.send({
              type: 'permission_denied',
              toolCall: safeToolCall,
              category: evaluation.category,
              toolKey: evaluation.toolKey,
              summary: evaluation.summary,
              reason: evaluation.reason,
              session: agent.connection.sessionId ?? null,
            });
          } catch {}
          const rejectOptId = selectPermissionOptionId(safeOptions, 'decline');
          return rejectOptId
            ? { outcome: { outcome: 'selected', optionId: rejectOptId } }
            : { outcome: { outcome: 'cancelled' } };
        }

        if (!allowInteractivePermission) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const requestId = randomUUID();
        return new Promise(resolve => {
          pendingPermissions.set(requestId, resolve);
          try {
            process.send({
              type: 'permission_request',
              requestId,
              toolCall: safeToolCall,
              options: safeOptions,
              category: evaluation.category,
              toolKey: evaluation.toolKey,
              summary: evaluation.summary,
              hardRedline: evaluation.hardRedline,
              reason: evaluation.reason,
              session: agent.connection.sessionId ?? null,
            });
          } catch {
            pendingPermissions.delete(requestId);
            resolve({ outcome: { outcome: 'cancelled' } });
          }
        });
      },
    }),
  });

  process.on('message', message => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'permission_response' && message.requestId) {
      const resolver = pendingPermissions.get(message.requestId);
      if (!resolver) return;
      pendingPermissions.delete(message.requestId);
      if (message.rawDecision === 'acceptForSession' && message.toolKey) {
        grantedToolKeys.add(String(message.toolKey));
      }
      if (message.decision === 'approved' && message.optionId) {
        resolver({ outcome: { outcome: 'selected', optionId: message.optionId } });
      } else if (message.decision === 'rejected' && message.optionId) {
        resolver({ outcome: { outcome: 'selected', optionId: message.optionId } });
      } else {
        resolver({ outcome: { outcome: 'cancelled' } });
      }
      return;
    }
    if (message.type === 'user_answer' && message.requestId) {
      if (pendingUserQuestion && pendingUserQuestion.requestId === message.requestId) {
        const active = pendingUserQuestion;
        pendingUserQuestion = null;
        active.cleanup?.();
        active.resolve(String(message.answer ?? ''));
      }
      return;
    }
    if (message.type === 'user_question_rejected' && message.requestId) {
      if (pendingUserQuestion && pendingUserQuestion.requestId === message.requestId) {
        const active = pendingUserQuestion;
        pendingUserQuestion = null;
        active.cleanup?.();
        active.reject(new Error(message.reason || 'Task question rejected by main process'));
      }
      return;
    }
    if (message.type === 'turn_boundary_decision' && message.requestId) {
      if (pendingTurnBoundary && pendingTurnBoundary.requestId === message.requestId) {
        const active = pendingTurnBoundary;
        pendingTurnBoundary = null;
        active.cleanup?.();
        active.resolve({
          action: typeof message.action === 'string' ? message.action : 'finish',
          directiveId: typeof message.directiveId === 'string' ? message.directiveId : null,
          instruction: typeof message.instruction === 'string' ? message.instruction : '',
        });
      }
      return;
    }
    if (message.type === 'quota_wait_decision' && message.requestId) {
      if (pendingQuotaWait && pendingQuotaWait.requestId === message.requestId) {
        const active = pendingQuotaWait;
        pendingQuotaWait = null;
        active.cleanup?.();
        active.resolve({
          requestId: message.requestId,
          action: typeof message.action === 'string' ? message.action : 'abort',
          reason: typeof message.reason === 'string' ? message.reason : '',
          directiveId: typeof message.directiveId === 'string' ? message.directiveId : null,
          instruction: typeof message.instruction === 'string' ? message.instruction : '',
          manualResume: Boolean(message.manualResume),
        });
      }
      return;
    }
    if (message.type === 'cancel') {
      cancelling = true;
      for (const [reqId, resolver] of pendingPermissions.entries()) {
        pendingPermissions.delete(reqId);
        resolver({ outcome: { outcome: 'cancelled' } });
      }
      if (pendingUserQuestion) {
        const active = pendingUserQuestion;
        pendingUserQuestion = null;
        active.cleanup?.();
        active.reject(new Error('Task cancelled while waiting for user answer'));
      }
      if (pendingTurnBoundary) {
        const active = pendingTurnBoundary;
        pendingTurnBoundary = null;
        active.cleanup?.();
        active.reject(new Error('Task cancelled while parked at turn boundary'));
      }
      if (pendingQuotaWait) {
        const active = pendingQuotaWait;
        pendingQuotaWait = null;
        active.cleanup?.();
        active.reject(new Error('Task cancelled while waiting for Codex quota reset'));
      }
      void agent.connection.cancel().catch(() => {});
    }
  });

  let pending = '';
  let sessionSent = false;
  let lastHeartbeatAt = 0;

  function emitHeartbeat(kind = 'session_update') {
    const now = Date.now();
    if (now - lastHeartbeatAt < 2000) return;
    lastHeartbeatAt = now;
    try {
      process.send({ type: 'heartbeat', kind, session: agent.connection.sessionId ?? null });
    } catch {}
  }

  function flush() {
    const sid = agent.connection.sessionId ?? null;
    if (sid && !sessionSent) {
      sessionSent = true;
      process.send({ type: 'session', session: sid });
    }
    if (pending) {
      process.send({ type: 'activity', text: redactText(pending), session: sid });
      pending = '';
    }
  }

  const interval = setInterval(flush, 120);
  try {
    const effectiveSessionMode = sessionMode || (effectiveInteractionMode === 'plan' ? 'plan' : null);
    const hasConfig = Boolean(
      effectiveSessionMode ||
      profile.selectedModel ||
      (profile.selectedConfig && Object.keys(profile.selectedConfig).length > 0),
    );
    if (hasConfig) {
      await agent.connection.ensureConnected();
      if (effectiveSessionMode) {
        await applyAcpSessionMode(agent.connection.connection, agent.connection.sessionId, effectiveSessionMode);
      }
      if (profile.selectedModel || (profile.selectedConfig && Object.keys(profile.selectedConfig).length > 0)) {
        await applyAcpSessionConfig(agent.connection.connection, agent.connection.sessionId, {
          modelId: profile.selectedModel || null,
          configValues: profile.selectedConfig || {},
        });
      }
    }
    const basePromptPayload = typeof promptText === 'string' && promptText.trim()
      ? promptText
      : JSON.stringify(context);
    const initialPromptPayload = effectiveInteractionMode === 'plan'
      ? `${PLAN_MODE_SYSTEM_NOTICE}\n\n${basePromptPayload}`
      : basePromptPayload;
    const toolMeta = new Map();
    let lastPromptResponseMeta = null;

    function installPromptResponseMetaObserver() {
      const conn = agent.connection?.connection;
      if (!conn || typeof conn.prompt !== 'function' || conn.__orcaPromptMetaObserved) return;
      const origPrompt = conn.prompt.bind(conn);
      conn.prompt = async (...promptArgs) => {
        const response = await origPrompt(...promptArgs);
        lastPromptResponseMeta =
          response && typeof response === 'object' && response._meta && typeof response._meta === 'object'
            ? response._meta
            : null;
        return response;
      };
      conn.__orcaPromptMetaObserved = true;
    }

    async function runPromptTurn(payload) {
      let turnOutput = '';
      let lastTextChunk = '';
      let sawAcpResponse = false;
      let sawVerifiableQuotaProgress = false;
      const promptSessionInfoUpdates = [];
      lastPromptResponseMeta = null;
      await agent.connection.ensureConnected();
      installPromptResponseMetaObserver();
      try {
        for await (const chunk of agent.connection.promptStream(payload)) {
          if (agent.connection.sessionId && !sessionSent) {
            sessionSent = true;
            process.send({ type: 'session', session: agent.connection.sessionId });
          }
          if (chunk && typeof chunk === 'object' && ['session-update', 'tool_call', 'tool_result', 'text'].includes(chunk.type)) {
            sawAcpResponse = true;
            // Confirm follow-up delivery on the VERY FIRST verifiable ACP event BEFORE emitting tool/activity,
            // guaranteeing seq(task.control_followup_delivered) < seq(Turn 2 first output/tool).
            confirmPendingFollowup('first_chunk');
          }
          if (chunk.type === 'session-update' && chunk.update && typeof chunk.update === 'object') {
            const update = chunk.update;
            if (update.sessionUpdate === 'session_info_update') {
              if (promptSessionInfoUpdates.length >= MAX_SESSION_INFO_UPDATES) {
                promptSessionInfoUpdates.shift();
              }
              promptSessionInfoUpdates.push(update);
              emitHeartbeat('session_info_update');
              continue;
            }
            if (update.sessionUpdate === 'tool_call') {
              sawVerifiableQuotaProgress = true;
              confirmPendingQuotaResume('tool_activity');
              flush();
              const name = String(update.title || update.kind || 'tool').slice(0, 160);
              const locations = Array.isArray(update.locations)
                ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
                : [];
              const kind = typeof update.kind === 'string' ? update.kind : null;
              if (update.toolCallId) toolMeta.set(update.toolCallId, { name, kind, locations });
              process.send({
                type: 'tool',
                phase: 'started',
                toolCallId: update.toolCallId ?? null,
                kind,
                locations,
                toolName: redactText(name),
                session: agent.connection.sessionId ?? null,
              });
            } else if (
              update.sessionUpdate === 'tool_call_update' &&
              (update.status === 'completed' || update.status === 'failed')
            ) {
              sawVerifiableQuotaProgress = true;
              confirmPendingQuotaResume('tool_activity');
              const prev = update.toolCallId ? toolMeta.get(update.toolCallId) : null;
              const name = String(update.title || prev?.name || update.kind || 'tool').slice(0, 160);
              const locations = Array.isArray(update.locations)
                ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
                : (prev?.locations || []);
              const kind = typeof update.kind === 'string' ? update.kind : (prev?.kind || null);
              process.send({
                type: 'tool',
                phase: update.status === 'failed' ? 'failed' : 'finished',
                toolCallId: update.toolCallId ?? null,
                kind,
                locations,
                toolName: redactText(name),
                session: agent.connection.sessionId ?? null,
              });
            } else if (update.sessionUpdate === 'tool_call_update') {
              sawVerifiableQuotaProgress = true;
              confirmPendingQuotaResume('tool_activity');
              emitHeartbeat('tool_call_update');
            } else {
              emitHeartbeat(update.sessionUpdate || 'session_update');
            }
            continue;
          }
          if (chunk.type === 'tool_call') {
            sawVerifiableQuotaProgress = true;
            confirmPendingQuotaResume('tool_activity');
            process.send({
              type: 'tool',
              phase: 'started',
              toolName: redactText(String(chunk.toolName ?? chunk.title ?? 'tool').slice(0, 160)),
              session: agent.connection.sessionId ?? null,
            });
            continue;
          }
          if (chunk.type === 'tool_result') {
            sawVerifiableQuotaProgress = true;
            confirmPendingQuotaResume('tool_activity');
            process.send({
              type: 'tool',
              phase: 'finished',
              toolName: redactText(String(chunk.toolName ?? chunk.title ?? 'tool').slice(0, 160)),
              session: agent.connection.sessionId ?? null,
            });
            continue;
          }
          if (chunk.type !== 'text') continue;
          if (typeof chunk.text === 'string' && chunk.text.length > 0) {
            sawVerifiableQuotaProgress = true;
            confirmPendingQuotaResume('first_text');
          }
          const safeChunk = redactText(chunk.text);
          lastTextChunk = safeChunk;
          turnOutput += safeChunk;
          pending += safeChunk;
          if (turnOutput.length > 160000) throw new Error('Output limit exceeded');
        }
      } catch (turnErr) {
        if (turnErr && typeof turnErr === 'object') {
          try {
            Object.defineProperty(turnErr, '__promptSessionInfoUpdates', {
              value: promptSessionInfoUpdates,
              enumerable: false,
              configurable: true,
            });
            Object.defineProperty(turnErr, '__lastTextChunk', {
              value: lastTextChunk,
              enumerable: false,
              configurable: true,
            });
          } catch {}
        }
        throw turnErr;
      }
      const proc = agent.connection.agentProcess;
      if (!cancelling && proc && (proc.exitCode !== null || proc.signalCode !== null)) {
        const err = new Error(`ACP 执行进程在响应完成前退出 (code: ${proc.exitCode}, signal: ${proc.signalCode})`);
        err.code = 'ACP_PROCESS_LOST';
        throw err;
      }
      // ACP v2 terminalFailurePromptResponse / session_info_update terminal sessionFailure:
      // @mastra/acp promptStream resolves normally on stopReason='end_turn' and drops PromptResponse._meta.
      // Inspect both observed PromptResponse._meta and same-turn session_info_update metadata BEFORE treating as success!
      if (!cancelling) {
        const terminalFailure = extractTerminalSessionFailure(lastPromptResponseMeta, promptSessionInfoUpdates);
        if (terminalFailure) {
          const termErr = buildTerminalSessionFailureError(terminalFailure, promptSessionInfoUpdates);
          try {
            Object.defineProperty(termErr, '__lastTextChunk', {
              value: lastTextChunk,
              enumerable: false,
              configurable: true,
            });
          } catch {}
          throw termErr;
        }
      }
      // Valid no-text ACP completion (session/prompt returned stopReason end_turn cleanly while agent stayed alive).
      if (!cancelling && !sawAcpResponse) {
        confirmPendingFollowup('prompt_completed');
      }
      // Only confirm quota resume on error-free completion if no earlier real output/tool/permission confirmed it.
      if (!cancelling && !sawVerifiableQuotaProgress) {
        confirmPendingQuotaResume('prompt_completed');
      }
      return turnOutput;
    }

    function waitForUserAnswer(parsedQuestion) {
      if (cancelling) {
        return Promise.reject(new Error('Task cancelled while waiting for user answer'));
      }
      const proc = agent.connection.agentProcess;
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
        const err = new Error(`ACP agent process exited before user answered (code: ${proc.exitCode}, signal: ${proc.signalCode})`);
        err.code = 'ACP_PROCESS_LOST';
        return Promise.reject(err);
      }
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const onProcExit = (code, signal) => {
          if (pendingUserQuestion?.requestId !== requestId) return;
          pendingUserQuestion = null;
          cleanup();
          const err = new Error(`ACP 执行进程在等待用户答复期间退出 (code: ${code}, signal: ${signal})`);
          err.code = 'ACP_PROCESS_LOST';
          reject(err);
        };
        const onProcError = procErr => {
          if (pendingUserQuestion?.requestId !== requestId) return;
          pendingUserQuestion = null;
          cleanup();
          const err = new Error(`ACP 执行进程在等待用户答复期间出错：${procErr?.message || procErr}`);
          err.code = 'ACP_PROCESS_LOST';
          reject(err);
        };
        const cleanup = () => {
          try { proc?.off('exit', onProcExit); } catch {}
          try { proc?.off('error', onProcError); } catch {}
        };
        proc?.once('exit', onProcExit);
        proc?.once('error', onProcError);
        pendingUserQuestion = { requestId, resolve, reject, cleanup };
        try {
          process.send({
            type: 'user_question',
            requestId,
            question: parsedQuestion.question,
            context: parsedQuestion.context ?? null,
            placeholder: parsedQuestion.placeholder ?? null,
            session: agent.connection.sessionId ?? null,
          });
        } catch (sendErr) {
          pendingUserQuestion = null;
          cleanup();
          reject(sendErr);
        }
      });
    }

    function waitForTurnBoundary(currentTurnNo) {
      if (cancelling) {
        return Promise.reject(new Error('Task cancelled while parked at turn boundary'));
      }
      const proc = agent.connection.agentProcess;
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
        const err = new Error(`ACP agent process exited at turn boundary (code: ${proc.exitCode}, signal: ${proc.signalCode})`);
        err.code = 'ACP_PROCESS_LOST';
        return Promise.reject(err);
      }
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const onProcExit = (code, signal) => {
          if (pendingTurnBoundary?.requestId !== requestId) return;
          pendingTurnBoundary = null;
          cleanup();
          const err = new Error(`ACP 执行进程在轮次边界暂停期间退出 (code: ${code}, signal: ${signal})`);
          err.code = 'ACP_PROCESS_LOST';
          reject(err);
        };
        const onProcError = procErr => {
          if (pendingTurnBoundary?.requestId !== requestId) return;
          pendingTurnBoundary = null;
          cleanup();
          const err = new Error(`ACP 执行进程在轮次边界暂停期间出错：${procErr?.message || procErr}`);
          err.code = 'ACP_PROCESS_LOST';
          reject(err);
        };
        const cleanup = () => {
          try { proc?.off('exit', onProcExit); } catch {}
          try { proc?.off('error', onProcError); } catch {}
        };
        proc?.once('exit', onProcExit);
        proc?.once('error', onProcError);
        pendingTurnBoundary = { requestId, resolve, reject, cleanup };
        try {
          process.send({
            type: 'turn_boundary',
            requestId,
            turnNo: currentTurnNo,
            session: agent.connection.sessionId ?? null,
          });
        } catch (sendErr) {
          pendingTurnBoundary = null;
          cleanup();
          reject(sendErr);
        }
      });
    }

    function waitForQuotaResume({ resetAtMs, resetAt, currentTurnNo, expectedSessionId }) {
      if (cancelling) {
        return Promise.reject(new Error('Task cancelled while waiting for Codex quota reset'));
      }
      const proc = agent.connection.agentProcess;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
        const err = new Error('Codex 执行进程在进入额度等待前已断开，已停止自动续跑，请核查后手动处理。');
        err.code = 'ACP_PROCESS_LOST';
        return Promise.reject(err);
      }
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const onProcExit = (code, signal) => {
          if (pendingQuotaWait?.requestId !== requestId) return;
          pendingQuotaWait = null;
          cleanup();
          const err = new Error(`Codex 执行进程在等待额度恢复期间退出 (code: ${code}, signal: ${signal})，已停止自动续跑，请核查后手动处理。`);
          err.code = 'ACP_PROCESS_LOST';
          reject(err);
        };
        const onProcError = procErr => {
          if (pendingQuotaWait?.requestId !== requestId) return;
          pendingQuotaWait = null;
          cleanup();
          const err = new Error(`Codex 执行进程在等待额度恢复期间出错：${procErr?.message || procErr}，已停止自动续跑，请核查后手动处理。`);
          err.code = 'ACP_PROCESS_LOST';
          reject(err);
        };
        const cleanup = () => {
          try { proc?.off('exit', onProcExit); } catch {}
          try { proc?.off('error', onProcError); } catch {}
        };
        proc.once('exit', onProcExit);
        proc.once('error', onProcError);
        pendingQuotaWait = { requestId, resolve, reject, cleanup };
        try {
          process.send({
            type: 'quota_wait_request',
            requestId,
            provider: 'codex',
            resetAt,
            resetAtMs,
            turnNo: currentTurnNo,
            session: expectedSessionId,
          });
        } catch (sendErr) {
          pendingQuotaWait = null;
          cleanup();
          reject(sendErr);
        }
      });
    }

    let currentPayload = initialPromptPayload;
    let output = '';
    let turnNo = 1;
    let questionRounds = 0;
    let followupRounds = 0;
    let quotaAutoContinueUsed = false;
    const lockedModelId = profile.selectedModel || null;
    const MAX_QUESTION_ROUNDS = 8;
    while (true) {
      let turnOutput;
      try {
        turnOutput = await runPromptTurn(currentPayload);
      } catch (turnErr) {
        if (!cancelling && allowQuotaWait === true) {
          const updates = Array.isArray(turnErr?.__promptSessionInfoUpdates)
            ? turnErr.__promptSessionInfoUpdates
            : [];
          const detected = detectCodexQuotaWait(turnErr, {
            profile,
            updates,
            nowMs: Date.now(),
          });
          if (detected !== null) {
            if (pending) {
              const cleanedPending = stripVerifiedTrailingQuotaError(pending, {
                verifiedQuotaEvent: true,
                lastChunk: typeof turnErr?.__lastTextChunk === 'string' ? turnErr.__lastTextChunk : '',
                failureSignal: turnErr,
                updates,
                transformCandidate: redactText,
              });
              if (cleanedPending.stripped) {
                pending = cleanedPending.text;
              }
            }
            const proc = agent.connection.agentProcess;
            if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
              const lostErr = buildCodexQuotaManualError('connection_lost');
              lostErr.code = 'ACP_PROCESS_LOST';
              throw lostErr;
            }
            if (quotaAutoContinueUsed) {
              throw buildCodexQuotaManualError('second_exhaustion', { resetAtMs: detected.resetAtMs });
            }
            if (!Number.isFinite(detected.resetAtMs)) {
              throw buildCodexQuotaManualError('unknown_reset_time');
            }
            const lockedSessionId = agent.connection.sessionId ?? null;
            if (!lockedSessionId) {
              const staleErr = buildCodexQuotaManualError('stale_session');
              staleErr.code = 'ACP_PROCESS_LOST';
              throw staleErr;
            }
            quotaAutoContinueUsed = true;
            flush();
            const resetAtIso = new Date(detected.resetAtMs).toISOString();
            const decision = await waitForQuotaResume({
              resetAtMs: detected.resetAtMs,
              resetAt: resetAtIso,
              currentTurnNo: turnNo,
              expectedSessionId: lockedSessionId,
            });
            if (cancelling || decision?.action === 'cancel') {
              throw new Error('ACP prompt cancelled');
            }
            if (decision?.action !== 'continue') {
              throw new Error(decision?.reason || buildCodexQuotaManualError('manual_required', { resetAtMs: detected.resetAtMs }).message);
            }
            const procAfterWait = agent.connection.agentProcess;
            const sessionAfterWait = agent.connection.sessionId ?? null;
            if (
              !procAfterWait ||
              procAfterWait.exitCode !== null ||
              procAfterWait.signalCode !== null ||
              sessionAfterWait !== lockedSessionId ||
              (profile.selectedModel || null) !== lockedModelId
            ) {
              const lostErr = buildCodexQuotaManualError('stale_session');
              lostErr.code = 'ACP_PROCESS_LOST';
              throw lostErr;
            }
            turnNo += 1;
            if (decision.directiveId && typeof decision.instruction === 'string' && decision.instruction.trim()) {
              followupRounds += 1;
              pendingFollowupConfirm = {
                directiveId: decision.directiveId,
                turnNo,
                confirmed: false,
              };
              currentPayload = buildTaskFollowupContinuationPrompt({
                instruction: decision.instruction,
                turnNo,
                interactionMode: effectiveInteractionMode,
                mode,
                isOrchestrationReview: allowUserQuestions === true && context?.kind === 'review',
              });
            } else {
              if (!decision.manualResume) {
                pendingQuotaResumeAck = {
                  requestId: decision.requestId,
                  turnNo,
                  confirmed: false,
                };
              }
              currentPayload = buildQuotaContinuationPrompt({
                basePrompt: CODEX_CONTINUE_PROMPT,
                interactionMode: effectiveInteractionMode,
                mode,
                isOrchestrationReview: allowUserQuestions === true && context?.kind === 'review',
              });
            }
            continue;
          }
        }
        throw turnErr;
      }
      flush();
      if (cancelling) {
        throw new Error('ACP prompt cancelled');
      }
      const parsedQuestion = allowUserQuestions === true
        ? parseExclusiveTaskQuestionOutput(turnOutput)
        : null;
      if (parsedQuestion) {
        questionRounds += 1;
        if (questionRounds > MAX_QUESTION_ROUNDS) {
          throw new Error(`单次任务向用户提问次数超过上限（${MAX_QUESTION_ROUNDS}）`);
        }
        const userAnswer = await waitForUserAnswer(parsedQuestion);
        if (cancelling) {
          throw new Error('ACP prompt cancelled');
        }
        turnNo += 1;
        currentPayload = buildTaskQuestionContinuationPrompt({
          question: parsedQuestion.question,
          context: parsedQuestion.context,
          answer: userAnswer,
          interactionMode: effectiveInteractionMode,
          mode,
          isOrchestrationReview: allowUserQuestions === true && context?.kind === 'review',
        });
        continue;
      }

      if (allowTaskControl === true) {
        const decision = await waitForTurnBoundary(turnNo);
        if (cancelling || decision?.action === 'cancel') {
          throw new Error('ACP prompt cancelled');
        }
        if (decision?.action === 'followup' && typeof decision.instruction === 'string' && decision.instruction.trim()) {
          if (followupRounds >= MAX_TASK_FOLLOWUP_ROUNDS) {
            try {
              process.send({
                type: 'followup_rejected',
                directiveId: decision.directiveId,
                reason: `单次任务补充轮次已达上限（${MAX_TASK_FOLLOWUP_ROUNDS}）`,
                session: agent.connection.sessionId ?? null,
              });
            } catch {}
            output = turnOutput;
            break;
          }
          followupRounds += 1;
          turnNo += 1;
          // Do NOT send followup_ack here before promptStream starts!
          // Defer confirmation until ACP emits a verifiable event or completes session/prompt cleanly.
          pendingFollowupConfirm = {
            directiveId: decision.directiveId,
            turnNo,
            confirmed: false,
          };
          currentPayload = buildTaskFollowupContinuationPrompt({
            instruction: decision.instruction,
            turnNo,
            interactionMode: effectiveInteractionMode,
            mode,
            isOrchestrationReview: allowUserQuestions === true && context?.kind === 'review',
          });
          continue;
        }
      }

      output = turnOutput;
      break;
    }
    flush();
    process.send({
      type: 'result',
      text: output,
      session: agent.connection.sessionId ?? null,
      usage: {
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        costUsd: null,
        source: 'unavailable',
        isEstimate: false,
      },
    });
  } catch (error) {
    flush();
    const message = String(error?.message ?? '');
    const isProcessLost = error?.code === 'ACP_PROCESS_LOST';
    const acknowledged = cancelling && (
      message.includes('cancelled') ||
      message.includes('canceled')
    );
    process.send({
      type: acknowledged ? 'cancelled' : (isProcessLost ? 'process_lost' : 'failed'),
      session: agent.connection.sessionId ?? null,
      error: redactText(message),
    });
  } finally {
    clearInterval(interval);
    if (pendingUserQuestion) {
      const active = pendingUserQuestion;
      pendingUserQuestion = null;
      active.cleanup?.();
    }
    if (pendingTurnBoundary) {
      const active = pendingTurnBoundary;
      pendingTurnBoundary = null;
      active.cleanup?.();
    }
    if (pendingQuotaWait) {
      const active = pendingQuotaWait;
      pendingQuotaWait = null;
      active.cleanup?.();
    }
    for (const [reqId, resolver] of pendingPermissions.entries()) {
      pendingPermissions.delete(reqId);
      resolver({ outcome: { outcome: 'cancelled' } });
    }
    try { agent.connection.disconnect(); } catch {}
    try { process.disconnect(); } catch {}
  }
});
