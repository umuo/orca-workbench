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

/**
 * Open a short-lived, strictly read-only ACP Supervisor session in an isolated temp workspace.
 * Permission requests are always rejected so the Supervisor ACP agent never directly mutates files.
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
    onPermissionRequest = null,
    onRegisterLive = null,
    onProgress = null,
  } = {},
) {
  if (!profile?.command || !profile.canExecute) {
    const err = new Error(`ACP 主 Agent 不可用：${profile?.name || profile?.id || '未选择'}`);
    err.code = 'ACP_SUPERVISOR_UNAVAILABLE';
    throw err;
  }

  const complianceLease = await defaultAcpComplianceGuard.acquire(profile.id, { operation: 'supervisor' });
  const tempDir = projectRoot ? null : await mkdtemp(path.join(tmpdir(), 'super-agent-sup-acp-'));
  const cwd = projectRoot || tempDir;
  const effRuntimeMode = normalizeRuntimeMode(runtimeMode, DEFAULT_RUNTIME_MODE);
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const launchMode = projectRoot && effInteractionMode !== 'plan' ? 'workspace-write' : 'read-only';
  const launchEnv = defaultProviderRegistry.buildLaunchEnv(profile, { mode: launchMode, cwd });
  if (profile.command === process.execPath || profile.environment?.ELECTRON_RUN_AS_NODE) {
    launchEnv.ELECTRON_RUN_AS_NODE = '1';
  }

  let child = null;
  let activeChunkSink = null;
  let stderrBuf = '';
  let sessionId = null;
  let timer = null;
  let pausedForApproval = false;
  let watchdogReject = null;
  let stage = 'initializing';
  let receivedChunks = 0;
  let manuallyAborted = false;
  let connection = null;
  let abortReject = null;
  let unregisterLive = null;
  let sessionErrMsg = '';

  try {
    child = spawn(profile.command, profile.args ?? [], {
      env: launchEnv,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

  const abortedPromise = new Promise((_, reject) => {
    abortReject = reject;
  });

  const abortFn = () => {
    if (manuallyAborted) return;
    manuallyAborted = true;
    if (sessionId && connection) {
      void connection.cancel({ sessionId }).catch(() => {});
    }
    try { child?.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { child?.kill('SIGKILL'); } catch {} }, 400).unref();
    const err = new Error('用户手动停止当前任务');
    err.code = 'TURN_CANCELLED';
    abortReject?.(err);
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

    const exited = new Promise((_, reject) => {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        stderrBuf = (stderrBuf + chunk).slice(-2000);
        if (chunk.includes('IneligibleTierError')) reject(new Error('ACP_AUTH_UNAVAILABLE'));
      });
      child.once('error', reject);
      child.once('exit', code => {
        if (manuallyAborted) {
          const err = new Error('用户手动停止当前任务');
          err.code = 'TURN_CANCELLED';
          reject(err);
          return;
        }
        reject(new Error(`ACP 主 Agent 提前退出 (code=${code})`));
      });
    });

    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    const toolNames = new Map();
    const emitProgress = payload => {
      if (typeof onProgress !== 'function') return;
      try {
        onProgress(payload);
      } catch {}
    };

    const fireTimeout = () => {
      if (sessionId && connection) {
        void connection.cancel({ sessionId }).catch(() => {});
      }
      const stageHint = stage === 'awaiting_prompt_response'
        ? (receivedChunks > 0 ? `流式输出中断（已收到 ${receivedChunks} 段）` : '已建立会话并发送指令，但未收到模型返回（请检查该 CLI 网络/WebSocket 连接）')
        : `卡在阶段 ${stage}`;
      watchdogReject?.(new Error(`ACP 主 Agent (${profile.name}) 响应超时：${stageHint}`));
    };

    const resetWatchdog = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (!pausedForApproval && watchdogReject && timeoutMs > 0) {
        timer = setTimeout(fireTimeout, timeoutMs);
      }
    };

    const pauseWatchdog = () => {
      pausedForApproval = true;
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const resumeWatchdog = () => {
      pausedForApproval = false;
      resetWatchdog();
    };

    connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async notification => {
          resetWatchdog();
          const update = notification?.update;
          if (!update || typeof update !== 'object') return;

          if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
            receivedChunks++;
            if (activeChunkSink) activeChunkSink(update.content.text);
            return;
          }

          if (update.sessionUpdate === 'agent_thought_chunk') {
            const thoughtText = typeof update.content?.text === 'string'
              ? update.content.text
              : (typeof update.text === 'string' ? update.text : '');
            if (thoughtText) {
              emitProgress({ kind: 'thought', delta: redactText(thoughtText) });
            }
            return;
          }

          if (update.sessionUpdate === 'tool_call') {
            const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
            const toolName = redactText(String(update.title || update.kind || 'tool').slice(0, 160));
            const toolKind = typeof update.kind === 'string' ? update.kind : null;
            const locations = Array.isArray(update.locations)
              ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
              : [];
            if (toolCallId) toolNames.set(toolCallId, { toolName, toolKind, locations });
            emitProgress({ kind: 'tool', phase: 'started', toolCallId, toolName, toolKind, locations });
            return;
          }

          if (update.sessionUpdate === 'tool_call_update') {
            const status = String(update.status || '');
            if (status === 'completed' || status === 'failed') {
              const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
              const prev = toolCallId ? toolNames.get(toolCallId) : null;
              const toolName = redactText(String(
                update.title ||
                prev?.toolName ||
                update.kind ||
                'tool',
              ).slice(0, 160));
              const toolKind = typeof update.kind === 'string' ? update.kind : (prev?.toolKind || null);
              const locations = Array.isArray(update.locations)
                ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
                : (prev?.locations || []);
              emitProgress({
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
            if (entries.length) {
              emitProgress({ kind: 'plan', entries });
            }
          }
        },
        requestPermission: async params => {
          if (manuallyAborted) return { outcome: { outcome: 'cancelled' } };
          const safeToolCall = redactSecrets(params?.toolCall ?? {});
          const safeOptions = Array.isArray(params?.options) ? redactSecrets(params.options) : [];
          const evaluation = evaluatePermissionRequest(safeToolCall, {
            runtimeMode: effRuntimeMode,
            interactionMode: effInteractionMode,
            cwd,
            sessionGrants,
            scopeKey,
          });

          if (evaluation.disposition === 'allow') {
            const optId = selectPermissionOptionId(
              safeOptions,
              evaluation.isSessionGranted ? 'acceptForSession' : 'accept',
            );
            if (optId) {
              emitProgress({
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

          if (evaluation.disposition === 'deny' || typeof onPermissionRequest !== 'function') {
            emitProgress({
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

          pauseWatchdog();
          let decision;
          try {
            decision = await onPermissionRequest({
              toolCall: safeToolCall,
              options: safeOptions,
              evaluation,
              agentName: profile.name,
              agentId: profile.id,
            });
          } finally {
            resumeWatchdog();
          }
          const optId = selectPermissionOptionId(safeOptions, decision || 'cancel');
          const approved = decision === 'accept' || decision === 'acceptForSession' || decision === 'approved';
          if (decision === 'acceptForSession' && sessionGrants && scopeKey && evaluation.toolKey) {
            sessionGrants.grant(scopeKey, evaluation.toolKey);
          }
          emitProgress({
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

    const runWork = async () => {
      stage = 'initialize';
      emitProgress({ kind: 'stage', stage, label: `正在连接 ${profile.name}…` });
      await connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'super-agent-supervisor', version: '0.1.0' },
      });
      stage = 'new_session';
      emitProgress({ kind: 'stage', stage, label: '正在建立会话…' });
      const sess = await connection.newSession({ cwd, mcpServers: [] });
      sessionId = sess?.sessionId;
      if (!sessionId) throw new Error('ACP 主 Agent 未返回有效 sessionId');
      const targetModel = modelId || profile.selectedModel || null;
      logger.info('acp-supervisor', 'ACP supervisor session created', {
        agentId: profile.id,
        sessionId,
        modelId: targetModel,
      });
      const mergedConfig = { ...(profile.selectedConfig || {}), ...(configValues || {}) };
      stage = 'configure_session';
      emitProgress({ kind: 'stage', stage, label: '正在配置模型…' });
      if (effInteractionMode === 'plan') {
        await applyAcpSessionMode(connection, sessionId, 'plan').catch(() => {});
      }
      await applyAcpSessionConfig(connection, sessionId, {
        modelId: targetModel,
        configValues: mergedConfig,
      });

      const prompt = async text => {
        let out = '';
        let lastPreviewText = '';
        let lastPreviewAction = null;
        receivedChunks = 0;
        stage = 'awaiting_prompt_response';
        resetWatchdog();
        emitProgress({ kind: 'stage', stage, label: `${profile.name} 正在思考…` });
        activeChunkSink = chunk => {
          out += chunk;
          if (rawMarkdownStream) {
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
        try {
          await connection.prompt({
            sessionId,
            prompt: [{ type: 'text', text: `${ACP_COMPLIANCE_SYSTEM_NOTICE}\n\n${text}` }],
          });
          stage = 'prompt_completed';
          logger.info('acp-supervisor', 'ACP supervisor prompt completed', {
            agentId: profile.id,
            sessionId,
            modelId: targetModel,
            receivedChunks,
            outputChars: out.length,
          });
          return redactText(out).trim();
        } finally {
          activeChunkSink = null;
        }
      };

      return await callback({ prompt, sessionId });
    };

    const timeoutPromise = new Promise((_, reject) => {
      watchdogReject = reject;
      resetWatchdog();
    });

    return await Promise.race([runWork(), exited, timeoutPromise, abortedPromise]);
  } catch (err) {
    sessionErrMsg = err?.message || String(err);
    logger.error('acp-supervisor', 'ACP supervisor session failed', {
      agentId: profile.id,
      error: err?.message,
      stderr: stderrBuf.slice(-300),
    });
    throw err;
  } finally {
    clearTimeout(timer);
    complianceLease.release({
      ok: !sessionErrMsg,
      errorMessage: [sessionErrMsg, stderrBuf].filter(Boolean).join('\n'),
    });
    if (typeof unregisterLive === 'function') {
      try { unregisterLive(); } catch {}
    }
    try { child?.stdin?.end(); } catch {}
    try { child?.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { child?.kill('SIGKILL'); } catch {} }, 1500).unref();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function formatTeamCatalog(team, roles) {
  return JSON.stringify(
    team.map(({ id, name, vendor, capabilities }) => ({
      id,
      name,
      vendor,
      capabilities,
      roles: roles.filter(r => r.profileId === id).map(r => ({ id: r.id, name: r.name, mode: r.mode })),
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
  }, { timeoutMs, modelId: model.acpModel ?? null });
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
  goalMode = false,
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
}) {
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const isPlanOnly = effInteractionMode === 'plan';
  const mustDelegate = !isPlanOnly && (resolvedMentions.length > 0 || (goalMode && team.length > 0));
  const mentionHint = resolvedMentions.length
    ? `\n用户明确指派了以下成员（必须选择 action="create_plan" 并分配给对应执行者，禁止静默替换）：${resolvedMentions.map(m => `${m.label} -> agentId="${m.agentId}"${m.roleId ? ` (roleId="${m.roleId}")` : ''}`).join('；')}。`
    : '';
  const skillsHint = skillContexts.length
    ? `\n【本次启用的技能 Skills（请遵循规范，并在委派子任务 objective 中传达关键要求）】\n${skillContexts.map(s => `### Skill: ${s.name}\n${s.instructions.slice(0, 1500)}`).join('\n\n')}`
    : '';
  const goalHint = goalMode
    ? '\n【/goal 持续自治目标模式】用户期望彻底达成目标：请拆解为可验证、可闭环执行的清晰子任务（含实现与验收），不要半途而废。'
    : '';
  const planModeHint = isPlanOnly
    ? '\n【Plan 仅规划模式】你当前只能调研、分析并输出清晰的结构化方案，严禁修改文件、执行命令或返回 action="create_plan"，请返回 {"action":"direct","reply":"你的结构化实施计划"}。'
    : '';
  const historyText = historyMessages.slice(-8)
    .map(m => `${m.role === 'user' ? '用户' : 'Orca'}: ${m.content.slice(0, 400)}`)
    .join('\n');

  const initialPrompt = [
    '你是用户的私人 AI 管家（Orca），随时响应用户的对话、咨询与团队管理需求。',
    team.length ? `你手底下当前可用的执行团队与职位绑定：\n${formatTeamCatalog(team, roles)}` : '当前暂无可用手下执行 Agent（请直接作为私人 AI 回答用户）。',
    isPlanOnly
      ? planModeHint
      : (mustDelegate
          ? '本次需要委派手下执行：请返回 action="create_plan" 及合法 tasks 数组（每个子任务目标清晰、验收明确）。'
          : '请先自然判断用户意图类型，不要强行拆解规划：\n' +
            '- 日常交流、概念咨询、方案讨论、头脑风暴、询问建议或询问手下团队情况：直接返回 {"action":"direct","reply":"你的自然中文回复"}，绝不强行建任务！\n' +
            '- 明确要求写代码、改造项目、审查代码、多步骤工程落地或明确委派执行：返回 {"action":"create_plan","reply":"向用户简短汇报你将安排哪些手下去做","tasks":[...]}（独立任务 dependsOn 为空以便并行）。'),
    mentionHint,
    goalHint,
    skillsHint,
    historyText ? `近期对话：\n${historyText}` : '',
    `用户消息：\n${goal}`,
    '',
    '请仅输出一个 ```json 代码块：',
    '```json',
    isPlanOnly
      ? '{"action":"direct","reply":"结构化的只读分析与实现方案"}'
      : (mustDelegate
          ? '{"action":"create_plan","reply":"简短中文说明","tasks":[{"id":"t1","agentId":"...","roleId":null,"kind":"execute","mode":"read-only","objective":"...","acceptance":"...","dependsOn":[]}]}'
          : '{"action":"direct","reply":"自然清晰的中文回复"}  或  {"action":"create_plan","reply":"简短中文说明","tasks":[{"id":"t1","agentId":"...","roleId":null,"kind":"execute","mode":"read-only","objective":"...","acceptance":"...","dependsOn":[]}]}'),
    '```',
  ].filter(Boolean).join('\n');

  const configValues = { ...(model.acpConfig || {}) };
  if (acpCommand === 'plan' || isPlanOnly) configValues.collaboration_mode = 'plan';

  // T3-Code Direct-First UX: unless user explicitly @mentions an Agent/Role or triggers /goal,
  // run directly in the workspace via the active ACP Agent without creating delegated sub-tasks (t1).
  if (!mustDelegate) {
    const directPrompt = [
      isPlanOnly
        ? '【当前处于 Plan 仅规划模式】你只能读取并分析当前工作区，输出清晰的结构化实施方案，严禁修改文件或执行写命令。'
        : '',
      skillsHint,
      historyText ? `近期对话：\n${historyText}` : '',
      goal,
    ].filter(Boolean).join('\n\n');

    return withAcpSupervisorSession(model.agentProfile, async ({ prompt, sessionId }) => {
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
      onPermissionRequest,
      onRegisterLive,
      onProgress,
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
        if (attempt === 1) throw new Error('ACP 主 Agent 未返回合法 JSON 计划');
        onProgress?.({ kind: 'reset' });
        raw = await prompt('请仅输出一个包含 action 和 tasks 的合法 ```json 代码块。');
        continue;
      }

      if (isPlanOnly || (parsed.action === 'direct' && !mustDelegate)) {
        const reply = String(parsed.reply || raw || '').trim();
        if (!reply) throw new Error('Empty supervisor response');
        return { mode: 'direct', plan: null, resolvedMentions, reply, sessionId };
      }

      if (parsed.action === 'create_plan' || Array.isArray(parsed.tasks)) {
        try {
          const validated = validatePlan({ tasks: parsed.tasks }, team, { roles, resolvedMentions });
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
            wrapped.code = 'ACP_SUPERVISOR_INVALID_RESPONSE';
            throw wrapped;
          }
          onProgress?.({ kind: 'reset' });
          raw = await prompt(`计划校验失败：${err.message}。\n请修正并仅重新输出合法的 \`\`\`json 代码块。`);
          continue;
        }
      }

      if (!mustDelegate && typeof parsed.reply === 'string' && parsed.reply.trim()) {
        return { mode: 'direct', plan: null, resolvedMentions, reply: parsed.reply.trim(), sessionId };
      }
      if (attempt === 1) throw new Error('No validated plan created for explicit @mention delegation');
      onProgress?.({ kind: 'reset' });
      raw = await prompt('本次需要委派执行，请输出合法的 {"action":"create_plan","tasks":[...]} JSON 代码块。');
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
        if (parsed.action === 'add_tasks' && Array.isArray(parsed.tasks)) {
          const validated = validateAdditionalTasks({ tasks: parsed.tasks }, existingKeys, team, { roles, resolvedMentions });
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
  timeoutMs = 120000,
  onRegisterLive = null,
}) {
  let turns = 0;
  let lastSummary = '';

  while (turns < maxTurns) {
    turns++;
    const run = store.getRun(runId);
    if (['CANCELLED', 'CANCELLING', 'COMPLETED', 'REPAIR_LIMIT_REACHED'].includes(run.status)) {
      break;
    }
    if (run.approvals.some(a => a.decision === 'pending')) {
      break;
    }

    const claimedSteers = typeof store.claimPendingSteersForRun === 'function'
      ? store.claimPendingSteersForRun(runId)
      : [];
    const steerNote = claimedSteers.length
      ? `\n\n【用户实时引导（高优先级，请立即据此调整方向）】\n${claimedSteers.map(s => `- ${s.content}`).join('\n')}`
      : '';

    const existingKeys = run.tasks.map(t => t.planKey);
    const digest = buildEvidenceDigest(store, runId) + steerNote;
    const decisionPrompt = [
      '你是常驻 Orca 监督主循环（ACP 驱动）。根据下方真实运行状态与硬证据，仅输出一个下一步动作 ```json 块：',
      `可用执行团队：\n${formatTeamCatalog(team, roles)}`,
      `\n${digest}`,
      '',
      '可选动作（每轮执行一个最优动作）：',
      '1) {"action":"dispatch_parallel","taskIds":["可选，留空派发全部READY任务"],"reply":"简短进展说明"}',
      '2) {"action":"run_workspace_tests","command":"可选","taskId":"可选","reply":"简短进展说明"}',
      '3) {"action":"add_tasks","tasks":[...],"reply":"说明为何追加修复/后续任务"}',
      '4) {"action":"request_review","objective":"可选","acceptance":"可选","reply":"说明发起独立审查"}',
      '5) {"action":"request_merge","targetBranch":"可选","reply":"说明生成合并审批单"}',
      '6) {"action":"finish","reply":"全部完成、等待审批或需人工介入时的简洁中文结论"}',
    ].join('\n');

    const decision = await withAcpSupervisorSession(model.agentProfile, async ({ prompt }) => {
      const raw = await prompt(decisionPrompt);
      return extractJsonObject(raw) || { action: 'finish', reply: raw };
    }, { timeoutMs, modelId: model.acpModel ?? null, onRegisterLive });

    const action = decision?.action || 'finish';
    let tookAction = false;

    if (action === 'dispatch_parallel') {
      tookAction = true;
      const dispatched = Array.isArray(decision.taskIds) && decision.taskIds.length
        ? await orchestrator.dispatchParallel(decision.taskIds, { agents: allAgents })
        : await orchestrator.dispatchAllReady(runId, { agents: allAgents });
      if (dispatched.length) {
        await orchestrator.awaitTasks(dispatched.map(d => d.taskId), { timeoutMs });
      }
    } else if (action === 'run_workspace_tests') {
      tookAction = true;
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
      const validated = validateAdditionalTasks({ tasks: decision.tasks }, existingKeys, team, { roles });
      store.appendTasksToRun(runId, validated);
    } else if (action === 'request_review') {
      tookAction = true;
      const { reviewTask } = await orchestrator.requestReview(runId, {
        objective: decision.objective,
        acceptance: decision.acceptance,
        agents: allAgents,
      });
      await orchestrator.dispatchTask(reviewTask.taskId, { agents: allAgents });
      const [settled] = await orchestrator.awaitTasks([reviewTask.taskId], { timeoutMs });
      if (settled.state === 'SUCCEEDED') {
        orchestrator.evaluateReviewOutcome(reviewTask.taskId, { autoCreateRepair: false });
      }
    } else if (action === 'request_merge') {
      tookAction = true;
      await orchestrator.requestMerge(runId, { targetBranch: decision.targetBranch });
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
          metadata: { kind: 'supervisor_turn', turn: turns, transport: 'acp', agentId: model.agentProfile.id },
        });
      }
    }

    const hasMoreSteers = typeof store.hasPendingSteersForRun === 'function' && store.hasPendingSteersForRun(runId);
    if (!tookAction && !hasMoreSteers) break;
  }

  const finalRun = store.getRun(runId);
  if (
    finalRun.status === 'ACTIVE' &&
    finalRun.tasks.length > 0 &&
    finalRun.tasks.every(t => t.state === 'SUCCEEDED') &&
    !finalRun.approvals.some(a => a.decision === 'pending')
  ) {
    store.setRunStatus(runId, 'COMPLETED');
  }
  return { run: store.getRun(runId), turns, summary: lastSummary };
}
