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
}) => {
  const pendingPermissions = new Map();
  let pendingUserQuestion = null;
  let pendingTurnBoundary = null;
  let pendingFollowupConfirm = null;
  let cancelling = false;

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

    async function runPromptTurn(payload) {
      let turnOutput = '';
      let sawAcpResponse = false;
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
          if (update.sessionUpdate === 'tool_call') {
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
          } else {
            emitHeartbeat(update.sessionUpdate || 'session_update');
          }
          continue;
        }
        if (chunk.type === 'tool_call') {
          process.send({
            type: 'tool',
            phase: 'started',
            toolName: redactText(String(chunk.toolName ?? chunk.title ?? 'tool').slice(0, 160)),
            session: agent.connection.sessionId ?? null,
          });
          continue;
        }
        if (chunk.type === 'tool_result') {
          process.send({
            type: 'tool',
            phase: 'finished',
            toolName: redactText(String(chunk.toolName ?? chunk.title ?? 'tool').slice(0, 160)),
            session: agent.connection.sessionId ?? null,
          });
          continue;
        }
        if (chunk.type !== 'text') continue;
        const safeChunk = redactText(chunk.text);
        turnOutput += safeChunk;
        pending += safeChunk;
        if (turnOutput.length > 160000) throw new Error('Output limit exceeded');
      }
      const proc = agent.connection.agentProcess;
      if (!cancelling && proc && (proc.exitCode !== null || proc.signalCode !== null)) {
        const err = new Error(`ACP 执行进程在响应完成前退出 (code: ${proc.exitCode}, signal: ${proc.signalCode})`);
        err.code = 'ACP_PROCESS_LOST';
        throw err;
      }
      // Valid no-text ACP completion (session/prompt returned stopReason end_turn cleanly while agent stayed alive).
      if (!cancelling && !sawAcpResponse) {
        confirmPendingFollowup('prompt_completed');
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

    let currentPayload = initialPromptPayload;
    let output = '';
    let turnNo = 1;
    let questionRounds = 0;
    let followupRounds = 0;
    const MAX_QUESTION_ROUNDS = 8;
    while (true) {
      const turnOutput = await runPromptTurn(currentPayload);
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
    for (const [reqId, resolver] of pendingPermissions.entries()) {
      pendingPermissions.delete(reqId);
      resolver({ outcome: { outcome: 'cancelled' } });
    }
    try { agent.connection.disconnect(); } catch {}
    try { process.disconnect(); } catch {}
  }
});
