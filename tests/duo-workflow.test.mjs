import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { sanitizeAppSettings } from '../runtime/app-settings.mjs';
import { evaluatePermissionRequest } from '../runtime/permission-policy.mjs';
import {
  WORKFLOW_MODE_DUO,
  LEGACY_WORKFLOW_MODE_AGY_CODEX,
  DuoWorkflowRunner,
  resolveSessionModeForProfile,
  normalizeDuoWorkflowConfig,
  parseLeadAction,
  buildLeadPrompt,
  buildBuilderPrompt,
} from '../runtime/duo-workflow.mjs';

const execFileAsync = promisify(execFile);
const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/duo-acp-fixture.mjs', import.meta.url));

async function initTempGitRepo(dir) {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@local'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), '# duo test\n', 'utf8');
  await execFileAsync('git', ['add', '-A'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
}

function makeFixtureAgent({
  id,
  name,
  role,
  scenario = 'one_round_accept',
  logPath = '',
  loadSession = true,
  available = true,
  permCommand = '',
  modes = null,
  selectedModel = null,
}) {
  const args = [
    FIXTURE_PATH,
    `--role=${role}`,
    `--scenario=${scenario}`,
    `--load-session=${loadSession ? '1' : '0'}`,
  ];
  if (logPath) args.push(`--log=${logPath}`);
  if (permCommand) args.push(`--perm-command=${permCommand}`);
  return {
    id,
    name,
    vendor: 'Fixture',
    driverKind: 'acp',
    command: process.execPath,
    args,
    available,
    canExecute: true,
    capabilities: { mcp: true, git: true, resumeSession: loadSession },
    modes: modes || undefined,
    selectedModel,
  };
}

function readJsonLines(filePath) {
  try {
    return readFileSync(filePath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

test('resolveSessionModeForProfile inspects modes/capabilities neutrally and never checks driverKind', () => {
  const withModes = {
    driverKind: 'arbitrary-custom',
    modes: [
      { id: 'architect-review', name: 'Review' },
      { id: 'code-edit', name: 'Edit' },
    ],
  };
  assert.equal(resolveSessionModeForProfile(withModes, 'lead'), 'architect-review');
  assert.equal(resolveSessionModeForProfile(withModes, 'builder'), 'code-edit');

  const withCaps = {
    driverKind: 'codex-acp', // even if set, capabilities override blindly
    capabilities: { readOnlySessionMode: 'ro-cap', writeSessionMode: 'rw-cap' },
  };
  assert.equal(resolveSessionModeForProfile(withCaps, 'lead'), 'ro-cap');
  assert.equal(resolveSessionModeForProfile(withCaps, 'builder'), 'rw-cap');
});

test('normalizeDuoWorkflowConfig enforces explicit selection, blocks unavailable agents, and migrates legacy mode', () => {
  const alpha = makeFixtureAgent({ id: 'alpha', name: 'Alpha', role: 'lead' });
  const unavailable = makeFixtureAgent({ id: 'broken', name: 'Broken', role: 'builder', available: false });
  unavailable.unavailableReason = 'CLI 未完成登录认证';

  assert.throws(
    () => normalizeDuoWorkflowConfig({}, { settings: {}, agents: [alpha] }),
    err => err.code === 'DUO_AGENTS_NOT_CONFIGURED',
  );

  assert.throws(
    () => normalizeDuoWorkflowConfig({ leadAgentId: 'alpha', builderAgentId: 'broken' }, { agents: [alpha, unavailable] }),
    err => err.code === 'DUO_AGENT_UNAVAILABLE' && err.message.includes('CLI 未完成登录认证'),
  );

  const codexAgent = makeFixtureAgent({ id: 'codex', name: 'Codex', role: 'lead' });
  const agyAgent = makeFixtureAgent({ id: 'antigravity', name: 'Antigravity', role: 'builder' });
  const migrated = normalizeDuoWorkflowConfig(
    { mode: LEGACY_WORKFLOW_MODE_AGY_CODEX },
    { agents: [codexAgent, agyAgent] },
  );
  assert.equal(migrated.mode, WORKFLOW_MODE_DUO);
  assert.equal(migrated.leadAgentId, 'codex');
  assert.equal(migrated.builderAgentId, 'antigravity');
});

test('parseLeadAction parses all 4 actions cleanly and downgrades contradictory accept with failing cases', () => {
  const instruct = parseLeadAction('分析完成\n```json\n{"action":"instruct","message":"修复边界","checks":[]}\n```');
  assert.equal(instruct.parseError, false);
  assert.equal(instruct.action, 'instruct');
  assert.equal(instruct.message, '修复边界');

  const downgraded = parseLeadAction('```json\n{"action":"accept","message":"ok","checks":[{"name":"ut","result":"fail","evidence":"1 fail"}],"failingCases":["edge"]}\n```');
  assert.equal(downgraded.action, 'instruct');

  assert.equal(parseLeadAction('```json\n{"action":"ask_user","message":"选A还是B?"}\n```').action, 'ask_user');
  assert.equal(parseLeadAction('```json\n{"action":"abort","message":"缺失依赖"}\n```').action, 'abort');
  assert.equal(parseLeadAction('纯文字无 JSON').parseError, true);
});

test('prompt templates inject role names via variables without hardcoded brand names', () => {
  const lp = buildLeadPrompt({ goal: '实现功能X', leadName: 'Alpha', builderName: 'Beta' });
  const bp = buildBuilderPrompt({ instruction: '动手实现', goal: '实现功能X', leadName: 'Alpha', builderName: 'Beta' });
  assert.ok(lp.includes('Alpha') && lp.includes('Beta'));
  assert.ok(bp.includes('Alpha') && bp.includes('Beta') && bp.includes('动手实现'));
  assert.ok(!/antigravity|反重力|codex/i.test(lp));
  assert.ok(!/antigravity|反重力|codex/i.test(bp));
});

test('Duo 4 agent combinations + persistent round-2 session reuse + verbatim instruct delivery', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'duo-combos-'));
  const repoDir = path.join(root, 'repo');
  const wtBase = path.join(root, 'wt');
  const logFile = path.join(root, 'fixture.jsonl');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await execFileAsync('mkdir', ['-p', repoDir]);
  await initTempGitRepo(repoDir);

  const dbPath = path.join(root, 'store.sqlite');
  const store = new TaskStore(dbPath);
  t.after(() => store.db.close());

  const runner = new DuoWorkflowRunner({
    store,
    orchestrator: { worktreeBaseDir: wtBase, activeWorkflows: new Set() },
  });
  t.after(() => runner.shutdownAll());

  // Combo 1: 2-round flow verifying verbatim instruct + same sessionId & pid reuse across rounds
  const lead1 = makeFixtureAgent({ id: 'agent-a', name: 'Agent A', role: 'lead', scenario: 'two_round_accept', logPath: logFile });
  const builder1 = makeFixtureAgent({ id: 'agent-b', name: 'Agent B', role: 'builder', scenario: 'two_round_accept', logPath: logFile });

  const s1 = await runner.start({
    goal: '实现两轮功能',
    projectRoot: repoDir,
    conversationId: 'conv-1',
    leadAgentId: 'agent-a',
    builderAgentId: 'agent-b',
    agents: [lead1, builder1],
  });
  assert.equal(s1.phase, 'waiting_user_confirmation');
  assert.equal(s1.currentRoundNo, 2);
  assert.ok(s1.tokenUsage?.totalTokens > 0);
  const { stdout: mainHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoDir });
  const { stdout: branchList } = await execFileAsync('git', ['branch'], { cwd: repoDir });
  assert.ok(branchList.includes('* main'));
  assert.ok(mainHead);

  const logs1 = readJsonLines(logFile);
  const builderPrompts = logs1.filter(e => e.role === 'builder' && e.event === 'prompt');
  assert.equal(builderPrompts.length, 2);
  assert.equal(builderPrompts[0].sessionId, builderPrompts[1].sessionId, 'Builder round 2 must reuse round 1 sessionId');
  assert.equal(builderPrompts[0].pid, builderPrompts[1].pid, 'Builder round 2 must reuse same live worker PID');
  assert.equal(builderPrompts[1].historyLen, 2, 'Builder session preserves prior turn memory');
  assert.ok(builderPrompts[0].promptText.includes('ROUND1_INSTRUCTION_TOKEN_XYZ: 创建基础实现文件'));
  assert.ok(builderPrompts[1].promptText.includes('ROUND2_INSTRUCTION_TOKEN_ABC: 追加边界测试与导出'));

  const handoff1 = store.listHandoffsForWork(s1.workId)[0];
  assert.equal(handoff1.verdict, 'passed');
  const delivery1 = store.getDelivery(handoff1.deliveryId);
  assert.ok(delivery1);

  runner.stop(s1.workId, 'done');

  // Combo 2: Reversed roles (B Lead + A Builder)
  const lead2 = makeFixtureAgent({ id: 'agent-b', name: 'Agent B', role: 'lead', scenario: 'one_round_accept' });
  const builder2 = makeFixtureAgent({ id: 'agent-a', name: 'Agent A', role: 'builder', scenario: 'one_round_accept' });
  const s2 = await runner.start({
    goal: '反向组合协作',
    projectRoot: repoDir,
    conversationId: 'conv-2',
    leadAgentId: 'agent-b',
    builderAgentId: 'agent-a',
    agents: [lead2, builder2],
  });
  assert.equal(s2.phase, 'waiting_user_confirmation');
  runner.stop(s2.workId, 'done');

  // Combo 3: Same Agent ID for both Lead and Builder -> 2 separate processes & sessions!
  const sameLog = path.join(root, 'same-agent.jsonl');
  const sameLeadProfile = makeFixtureAgent({ id: 'codex', name: 'Codex', role: 'lead', scenario: 'one_round_accept', logPath: sameLog });
  // Note: use wrapper script OR single profile array where lead/builder share id='same-id' —
  // pass explicit agents list where same-id points to smart echo/role? Let's pass same-agent via DUO_FIXTURE!
  // For unit test with same ID cleanly, our fixture defaults role if unspecified or infer by prompt!
  // Wait: lead prompts contain '担任【主导者', builder prompts contain '第 1/4 轮 · 主导者'. Let's check with separate test or smart profile:
  const smartScript = path.join(root, 'smart-same-agent.mjs');
  writeFileSync(smartScript, `
import { appendFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION } from '${path.resolve('runtime/node_modules/@agentclientprotocol/sdk/dist/acp.js').replace(/\\/g, '\\\\')}';

const logFile = process.argv[2];
const sessions = new Map();
class SmartAgent {
  constructor(conn) { this.conn = conn; }
  async initialize() { return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }; }
  async authenticate() { return {}; }
  async newSession(params) {
    const sid = 'same-' + randomUUID().slice(0, 8);
    sessions.set(sid, { cwd: params.cwd, turn: 0 });
    appendFileSync(logFile, JSON.stringify({ pid: process.pid, event: 'newSession', sessionId: sid, cwd: params.cwd }) + '\\n');
    return { sessionId: sid };
  }
  async prompt(params) {
    const st = sessions.get(params.sessionId);
    st.turn += 1;
    const text = (params.prompt || []).filter(p => p?.type === 'text').map(p => p.text).join('\\n');
    const isLead = text.includes('担任【主导者（Lead');
    appendFileSync(logFile, JSON.stringify({ pid: process.pid, event: 'prompt', isLead, sessionId: params.sessionId, turn: st.turn }) + '\\n');
    let out = '';
    if (isLead) {
      out = st.turn === 1
        ? '\`\`\`json\\n{"action":"instruct","message":"同模型双会话构建","checks":[]}\\n\`\`\`'
        : '\`\`\`json\\n{"action":"accept","message":"同模型双会话验收通过","checks":[{"name":"ok","result":"pass","evidence":"ok"}]}\\n\`\`\`';
    } else {
      await writeFile(path.join(st.cwd, 'same-agent.txt'), 'ok', 'utf8');
      out = '施工完成';
    }
    await this.conn.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: out } } });
    return { stopReason: 'end_turn' };
  }
}
const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
new AgentSideConnection(c => new SmartAgent(c), stream);
`, 'utf8');

  const sameAgent = {
    id: 'same-agent',
    name: 'Same Agent',
    vendor: 'Custom',
    driverKind: 'acp',
    command: process.execPath,
    args: [smartScript, sameLog],
    available: true,
    canExecute: true,
    capabilities: { resumeSession: true },
  };
  const s3 = await runner.start({
    goal: '同类双会话验证',
    projectRoot: repoDir,
    conversationId: 'conv-3',
    leadAgentId: 'same-agent',
    builderAgentId: 'same-agent',
    agents: [sameAgent],
  });
  assert.equal(s3.phase, 'waiting_user_confirmation');
  assert.notEqual(s3.leadSessionRef, s3.builderSessionRef);
  const sameLogs = readJsonLines(sameLog).filter(e => e.event === 'prompt');
  const leadPids = new Set(sameLogs.filter(e => e.isLead).map(e => e.pid));
  const builderPids = new Set(sameLogs.filter(e => !e.isLead).map(e => e.pid));
  assert.equal(leadPids.size, 1);
  assert.equal(builderPids.size, 1);
  assert.notEqual([...leadPids][0], [...builderPids][0], 'Same agent ID must run in two isolated worker processes');
  runner.stop(s3.workId, 'done');

  // Combo 4: Arbitrary Custom ACP Agent IDs
  const customLead = makeFixtureAgent({ id: 'my-custom-acp-lead', name: 'Custom Lead', role: 'lead', scenario: 'one_round_accept' });
  const customBuilder = makeFixtureAgent({ id: 'my-custom-acp-builder', name: 'Custom Builder', role: 'builder', scenario: 'one_round_accept' });
  const s4 = await runner.start({
    goal: '自定义 ACP 协作',
    projectRoot: repoDir,
    conversationId: 'conv-4',
    leadAgentId: 'my-custom-acp-lead',
    builderAgentId: 'my-custom-acp-builder',
    agents: [customLead, customBuilder],
  });
  assert.equal(s4.phase, 'waiting_user_confirmation');
  runner.stop(s4.workId, 'done');
});

test('Session persistence across restart: loadSession recovery and non-loadSession degraded reset notice', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'duo-resume-'));
  const repoDir = path.join(root, 'repo');
  const wtBase = path.join(root, 'wt');
  const logLoad = path.join(root, 'load.jsonl');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await execFileAsync('mkdir', ['-p', repoDir]);
  await initTempGitRepo(repoDir);
  const store = new TaskStore(path.join(root, 'store.sqlite'));
  t.after(() => store.db.close());

  const runner = new DuoWorkflowRunner({
    store,
    orchestrator: { worktreeBaseDir: wtBase, activeWorkflows: new Set() },
  });
  t.after(() => runner.shutdownAll());

  // 1) loadSession = true: pause on ask_user -> kill workers -> resume -> loadSession restores same sessionId
  const leadLoad = makeFixtureAgent({ id: 'l1', name: 'Lead1', role: 'lead', scenario: 'ask_user_then_accept', logPath: logLoad, loadSession: true });
  const builderLoad = makeFixtureAgent({ id: 'b1', name: 'Builder1', role: 'builder', scenario: 'one_round_accept', logPath: logLoad, loadSession: true });

  const sLoad = await runner.start({
    goal: '需求有歧义需要提问',
    projectRoot: repoDir,
    conversationId: 'conv-load',
    leadAgentId: 'l1',
    builderAgentId: 'b1',
    agents: [leadLoad, builderLoad],
  });
  assert.equal(sLoad.phase, 'waiting_user_input');
  assert.ok(sLoad.pendingQuestion.includes('JSON 还是 Markdown'));
  const originalLeadSessionId = sLoad.leadSessionRef;

  // Simulate worker exit / app restart
  runner.sessionPool.closeWork(sLoad.workId);

  const resumedLoad = await runner.resume(sLoad.workId, {
    userMessage: '使用 Markdown 格式',
    agents: [leadLoad, builderLoad],
  });
  assert.equal(resumedLoad.phase, 'waiting_user_confirmation');
  const loadEvents = readJsonLines(logLoad).filter(e => e.role === 'lead' && e.event === 'loadSession');
  assert.equal(loadEvents.length, 1);
  assert.equal(loadEvents[0].sessionId, originalLeadSessionId);
  runner.stop(sLoad.workId, 'done');

  // 2) loadSession = false: kill workers -> resume -> falls back to newSession + emits duo_session_reset notice
  const leadNoLoad = makeFixtureAgent({ id: 'l2', name: 'LeadNoLoad', role: 'lead', scenario: 'ask_user_then_accept', loadSession: false });
  const builderNoLoad = makeFixtureAgent({ id: 'b2', name: 'BuilderNoLoad', role: 'builder', scenario: 'one_round_accept', loadSession: false });
  const sNoLoad = await runner.start({
    goal: '降级重置提示验证',
    projectRoot: repoDir,
    conversationId: 'conv-noload',
    leadAgentId: 'l2',
    builderAgentId: 'b2',
    agents: [leadNoLoad, builderNoLoad],
  });
  assert.equal(sNoLoad.phase, 'waiting_user_input');
  const oldSid = sNoLoad.leadSessionRef;
  runner.sessionPool.closeWork(sNoLoad.workId);

  const resumedNoLoad = await runner.resume(sNoLoad.workId, {
    userMessage: '用 JSON',
    agents: [leadNoLoad, builderNoLoad],
  });
  assert.notEqual(resumedNoLoad.leadSessionRef, oldSid);
  const msgs = store.listMessages('conv-noload');
  assert.ok(msgs.some(m => m.metadata?.kind === 'duo_session_reset' && m.content.includes('已重新开会话')));
  runner.stop(sNoLoad.workId, 'done');
});

test('Lead abort, JSON parse retry/failure, maxRounds, consecutiveNoProgress, guidance routing & role permission approval', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'duo-guards-'));
  const repoDir = path.join(root, 'repo');
  const wtBase = path.join(root, 'wt');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await execFileAsync('mkdir', ['-p', repoDir]);
  await initTempGitRepo(repoDir);
  const store = new TaskStore(path.join(root, 'store.sqlite'));
  t.after(() => store.db.close());

  const runner = new DuoWorkflowRunner({
    store,
    orchestrator: { worktreeBaseDir: wtBase, activeWorkflows: new Set() },
  });
  t.after(() => runner.shutdownAll());

  // 1) abort action
  const abortLead = makeFixtureAgent({ id: 'al', name: 'AbortLead', role: 'lead', scenario: 'abort_immediately' });
  const okBuilder = makeFixtureAgent({ id: 'ob', name: 'OkBuilder', role: 'builder' });
  const sAbort = await runner.start({
    goal: '测试 abort',
    projectRoot: repoDir,
    conversationId: 'conv-abort',
    leadAgentId: 'al',
    builderAgentId: 'ob',
    agents: [abortLead, okBuilder],
  });
  assert.equal(sAbort.phase, 'aborted');
  assert.ok(sAbort.pauseReason.includes('环境变量'));
  runner.stop(sAbort.workId, 'done');

  // 2) JSON parse error -> 1 retry succeeds on same session
  const retryLog = path.join(root, 'retry.jsonl');
  const retryLead = makeFixtureAgent({ id: 'rl', name: 'RetryLead', role: 'lead', scenario: 'invalid_json_once_then_accept', logPath: retryLog });
  const sRetry = await runner.start({
    goal: '测试纠错重试',
    projectRoot: repoDir,
    conversationId: 'conv-retry',
    leadAgentId: 'rl',
    builderAgentId: 'ob',
    agents: [retryLead, okBuilder],
  });
  assert.equal(sRetry.phase, 'waiting_user_confirmation');
  const retryPrompts = readJsonLines(retryLog).filter(e => e.event === 'prompt');
  assert.equal(retryPrompts.length, 2);
  assert.equal(retryPrompts[0].sessionId, retryPrompts[1].sessionId);
  runner.stop(sRetry.workId, 'done');

  // 3) JSON parse always invalid -> pauses with lead_protocol_error
  const badLead = makeFixtureAgent({ id: 'bl', name: 'BadLead', role: 'lead', scenario: 'invalid_json_always' });
  const sBad = await runner.start({
    goal: '测试连续解析失败',
    projectRoot: repoDir,
    conversationId: 'conv-badjson',
    leadAgentId: 'bl',
    builderAgentId: 'ob',
    agents: [badLead, okBuilder],
  });
  assert.equal(sBad.phase, 'paused');
  assert.equal(sBad.pauseReason, 'lead_protocol_error');
  runner.stop(sBad.workId, 'done');

  // 4) maxRounds = 1 guard
  const loopLead = makeFixtureAgent({ id: 'll', name: 'LoopLead', role: 'lead', scenario: 'always_instruct' });
  const sMax = await runner.start({
    goal: '测试最大轮次',
    projectRoot: repoDir,
    conversationId: 'conv-max',
    leadAgentId: 'll',
    builderAgentId: 'ob',
    maxRounds: 1,
    agents: [loopLead, okBuilder],
  });
  assert.equal(sMax.phase, 'max_rounds_reached');
  runner.stop(sMax.workId, 'done');

  // 5) consecutiveNoProgress guard
  const noProgBuilder = makeFixtureAgent({ id: 'npb', name: 'NoProgBuilder', role: 'builder', scenario: 'no_progress' });
  const sNoProg = await runner.start({
    goal: '测试连续无进展',
    projectRoot: repoDir,
    conversationId: 'conv-noprog',
    leadAgentId: 'll',
    builderAgentId: 'npb',
    maxRounds: 6,
    noProgressLimit: 2,
    agents: [loopLead, noProgBuilder],
  });
  assert.equal(sNoProg.phase, 'paused');
  assert.equal(sNoProg.pauseReason, 'no_progress');

  // 6) @施工方 vs default Lead guidance routing
  const gBuilder = runner.addGuidance(sNoProg.workId, '@施工方 请写一个文件');
  assert.equal(gBuilder.targetRole, 'builder');
  const gLead = runner.addGuidance(sNoProg.workId, '请加强检查');
  assert.equal(gLead.targetRole, 'lead');
  runner.stop(sNoProg.workId, 'done');

  // 7) Role-attributed permission approval + UNSAFE_AUTO_PERMISSION_RE / lead edit denial
  const permBuilder = makeFixtureAgent({ id: 'pb', name: 'BetaBuilder', role: 'builder', permCommand: 'python3 -V' });
  const oneLead = makeFixtureAgent({ id: 'ol', name: 'AlphaLead', role: 'lead', scenario: 'one_round_accept' });
  let sawBuilderApproval = false;
  const sPerm = await runner.start({
    goal: '测试权限审批角色标识',
    projectRoot: repoDir,
    conversationId: 'conv-perm',
    leadAgentId: 'ol',
    builderAgentId: 'pb',
    agents: [oneLead, permBuilder],
    onEvent: evt => {
      if (evt?.kind === 'permission' && evt.status === 'pending' && evt.approvalId) {
        sawBuilderApproval = true;
        const ap = store.getApproval(evt.approvalId);
        assert.ok(ap.title.startsWith('施工方 · BetaBuilder 请求权限：'));
        const resolved = store.resolveApproval(ap.id, 'approved', ap.actionDigest);
        runner.resolvePermissionApproval(resolved);
      }
    },
  });
  assert.equal(sawBuilderApproval, true);
  assert.equal(sPerm.phase, 'waiting_user_confirmation');
  runner.stop(sPerm.workId, 'done');

  // Direct unit check on lead read-only restriction & UNSAFE_AUTO_PERMISSION_RE
  const leadEditEval = evaluatePermissionRequest(
    { kind: 'edit', title: 'Write file', locations: [{ path: path.join(repoDir, 'a.txt') }] },
    { runtimeMode: 'auto-accept-edits', cwd: repoDir, role: 'lead' },
  );
  assert.equal(leadEditEval.disposition, 'deny');

  const unsafeEval = evaluatePermissionRequest(
    { kind: 'execute', title: 'git push origin main', command: 'git push origin main' },
    { runtimeMode: 'full-access', cwd: repoDir, role: 'builder' },
  );
  assert.equal(unsafeEval.disposition, 'ask');
  assert.equal(unsafeEval.hardRedline, true);
});

test('SQLite legacy agy_codex_accept row hydrates cleanly as Duo mode with Codex Lead + Antigravity Builder', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'duo-legacy-db-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new TaskStore(path.join(root, 'legacy.sqlite'));
  t.after(() => store.db.close());

  const tasks = store.record('旧模式任务', [{ id: 't1', title: 'legacy', objective: 'x', kind: 'execute' }], 'req-1', {
    conversation: 'conv-leg',
    workflowMode: LEGACY_WORKFLOW_MODE_AGY_CODEX,
  });
  const now = new Date().toISOString();
  store.db.prepare(`
    INSERT INTO sa_workflow_sessions(work_id, conversation_id, mode, project_root, original_goal, current_run_id, executor_agent_id, verifier_agent_id, created, updated)
    VALUES(?,?,?,?,?,?,?,?,?,?)
  `).run('work-legacy-1', 'conv-leg', LEGACY_WORKFLOW_MODE_AGY_CODEX, root, '旧模式任务', tasks[0].runId, '', '', now, now);

  const hydrated = store.getWorkflowSession('work-legacy-1');
  assert.equal(hydrated.mode, WORKFLOW_MODE_DUO);
  assert.equal(hydrated.rawMode, LEGACY_WORKFLOW_MODE_AGY_CODEX);
  assert.equal(hydrated.leadAgentId, 'codex');
  assert.equal(hydrated.builderAgentId, 'antigravity');
});

test('Role-level model selection forwards distinct models to Lead and Builder ACP sessions and persists settings/presets', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'duo-model-cfg-'));
  const repoDir = path.join(root, 'repo');
  const wtBase = path.join(root, 'wt');
  const logFile = path.join(root, 'model-events.jsonl');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await execFileAsync('mkdir', ['-p', repoDir]);
  await initTempGitRepo(repoDir);
  const store = new TaskStore(path.join(root, 'store.sqlite'));
  t.after(() => store.db.close());

  const runner = new DuoWorkflowRunner({
    store,
    orchestrator: { worktreeBaseDir: wtBase, activeWorkflows: new Set() },
  });
  t.after(() => runner.shutdownAll());

  // 1) AppSettings sanitization for role default models & preset models
  const sanitized = sanitizeAppSettings({
    duoDefaultLeadAgentId: 'agent-a',
    duoDefaultBuilderAgentId: 'agent-a',
    duoDefaultLeadModel: '  fixture-lead-pro\n ',
    duoDefaultBuilderModel: 'fixture-builder-fast\x00',
    duoPresets: [
      {
        id: 'preset-custom-models',
        name: '模型测试预设',
        leadAgentId: 'agent-a',
        builderAgentId: 'agent-b',
        leadModel: 'anthropic/claude-opus-4\r',
        builderModel: 'gpt-5-mini',
        maxRounds: 5,
      },
    ],
  });
  assert.equal(sanitized.duoDefaultLeadModel, 'fixture-lead-pro');
  assert.equal(sanitized.duoDefaultBuilderModel, 'fixture-builder-fast');
  assert.equal(sanitized.duoPresets[0].leadModel, 'anthropic/claude-opus-4');
  assert.equal(sanitized.duoPresets[0].builderModel, 'gpt-5-mini');

  // 2) Same Agent used for both roles with different explicit models
  const dualAgent = makeFixtureAgent({
    id: 'dual-model-agent',
    name: 'DualModelAgent',
    role: 'lead',
    scenario: 'ask_user_then_accept',
    logPath: logFile,
    loadSession: true,
    selectedModel: 'fixture-default',
  });
  // Normalize fallback should pick profile.selectedModel if no explicit override
  const fallbackCfg = normalizeDuoWorkflowConfig(
    { leadAgentId: 'dual-model-agent', builderAgentId: 'dual-model-agent' },
    { agents: [dualAgent] },
  );
  assert.equal(fallbackCfg.leadModel, 'fixture-default');
  assert.equal(fallbackCfg.builderModel, 'fixture-default');

  const started = await runner.start({
    goal: '双角色同 Agent 不同模型测试',
    projectRoot: repoDir,
    conversationId: 'conv-models',
    leadAgentId: 'dual-model-agent',
    builderAgentId: 'dual-model-agent',
    leadModel: 'fixture-lead-pro',
    builderModel: 'fixture-builder-fast',
    agents: [dualAgent],
  });
  assert.equal(started.phase, 'waiting_user_input');
  assert.equal(started.leadModel, 'fixture-lead-pro');
  assert.equal(started.builderModel, 'fixture-builder-fast');

  const modelConfigs = readJsonLines(logFile).filter(
    e => e.event === 'setSessionConfigOption' && e.configId === 'model',
  );
  const leadModelEvent = modelConfigs.find(e => e.sessionId === started.leadSessionRef);
  const builderModelEvent = modelConfigs.find(e => e.sessionId === started.builderSessionRef);
  assert.equal(leadModelEvent?.value, 'fixture-lead-pro');
  assert.equal(builderModelEvent?.value, 'fixture-builder-fast');

  // Kill live workers -> resume should preserve leadModel / builderModel and re-apply them
  runner.sessionPool.closeWork(started.workId);
  const resumed = await runner.resume(started.workId, {
    userMessage: '确认继续',
    agents: [dualAgent],
  });
  assert.equal(resumed.leadModel, 'fixture-lead-pro');
  assert.equal(resumed.builderModel, 'fixture-builder-fast');
  const afterResumeConfigs = readJsonLines(logFile).filter(
    e => e.event === 'setSessionConfigOption' && e.configId === 'model' && e.sessionId === resumed.leadSessionRef,
  );
  assert.ok(afterResumeConfigs.length >= 2);
  assert.equal(afterResumeConfigs.at(-1).value, 'fixture-lead-pro');
  runner.stop(started.workId, 'done');
});

test('Duo workflow with autopilotMode=true auto-approves routine checks, merges locally into main, and auto-accepts delivery', { timeout: 60000 }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'duo-autopilot-'));
  const repoDir = path.join(root, 'repo');
  const wtBase = path.join(root, 'wt');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await execFileAsync('mkdir', ['-p', repoDir]);
  await initTempGitRepo(repoDir);
  const store = new TaskStore(path.join(root, 'store.sqlite'));
  t.after(() => store.db.close());

  const leadAgent = makeFixtureAgent({
    id: 'auto-lead',
    name: 'AutoLead',
    role: 'lead',
    scenario: 'one_round_accept',
    permCommand: 'npm run lint',
  });
  const builderAgent = makeFixtureAgent({
    id: 'auto-builder',
    name: 'AutoBuilder',
    role: 'builder',
    scenario: 'one_round_accept',
    permCommand: 'python3 -V',
  });

  const orch = new Orchestrator(store, {
    getAgents: async () => [leadAgent, builderAgent],
    worktreeBaseDir: wtBase,
  });
  t.after(() => orch.duoWorkflow.shutdownAll());

  let sawManualPermissionPrompt = false;
  const session = await orch.startDuoWorkflow({
    goal: '无人值守双 Agent 自动交付到主分支',
    projectRoot: repoDir,
    conversationId: 'conv-duo-auto',
    leadAgentId: 'auto-lead',
    builderAgentId: 'auto-builder',
    autopilotMode: true,
    agents: [leadAgent, builderAgent],
    onEvent: evt => {
      if (evt?.kind === 'permission' && evt.status === 'pending') {
        sawManualPermissionPrompt = true;
      }
    },
  });

  assert.equal(sawManualPermissionPrompt, false);
  assert.equal(session.phase, 'completed');
  const run = store.getRun(session.currentRunId);
  assert.equal(run.status, 'COMPLETED');
  assert.equal(run.delivery?.acceptanceStatus, 'accepted');
  assert.ok(readFileSync(path.join(repoDir, 'duo-output.txt'), 'utf8').includes('builder turn=1'));
});
