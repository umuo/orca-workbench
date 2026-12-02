import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../runtime/task-store.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const electronBin = path.join(repoRoot, 'node_modules', '.bin', 'electron');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForPageTarget(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find(t => t.type === 'page' && t.url.includes('ui/index.html') && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('Timed out waiting for Electron page CDP target');
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    this.exceptions = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params?.exceptionDetails?.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.consoleErrors.push(JSON.stringify(msg.params.args));
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

test('Real Electron Desktop E2E: security sandbox, settings persistence, file browser, markdown, and thread lifecycle', async () => {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-data-'));
  const projectDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-proj-'));
  await writeFile(path.join(projectDir, 'README.md'), '# E2E Project\nHello Super Agent\n');
  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({
    name: 'e2e-proj',
    scripts: { test: 'node -e "console.log(\'E2E_TEST_OK\')"' },
  }));
  await mkdir(path.join(projectDir, '.agents', 'skills', 'e2e-review'), { recursive: true });
  await writeFile(path.join(projectDir, '.agents', 'skills', 'e2e-review', 'SKILL.md'), [
    '---',
    'name: e2e-review',
    'description: "E2E 专项代码审查技能"',
    '---',
    '检查安全边界与测试覆盖。',
  ].join('\n'));

  // Seed a delegated 3-task run (1 running, 1 waiting approval, 1 succeeded) + multi-turn messages for UX reconciliation E2E
  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const uxConvId = randomUUID();
  const uxReqId = randomUUID();
  seedStore.reserve(uxReqId, uxConvId, 'E2E 增量渲染与待审批验证', ['codex']);
  const uxTasks = seedStore.record(
    'E2E 增量渲染与待审批验证',
    [
      { id: 't1', agentId: 'codex', roleId: 'architect', roleName: '架构师', kind: 'plan', mode: 'read-only', objective: '设计方案', acceptance: '清晰', dependsOn: [] },
      { id: 't2', agentId: 'codex', roleId: 'frontend', roleName: '前端工程师', kind: 'execute', mode: 'workspace-write', objective: '实现增量更新', acceptance: '通过', dependsOn: ['t1'] },
      { id: 't3', agentId: 'codex', roleId: 'reviewer', roleName: '审查官', kind: 'merge', mode: 'workspace-write', objective: '合并分支', acceptance: '人工审批', dependsOn: ['t1'] },
    ],
    uxReqId,
    { conversation: uxConvId },
  );
  const uxRunId = uxTasks[0].runId;
  seedStore.addMessage({
    conversationId: uxConvId,
    runId: uxRunId,
    role: 'assistant',
    content: Array.from({ length: 10 }, (_, i) => `### 验证段落 ${i + 1}\n这是一段用于验证选区保留与阅读位置恢复的长文本内容（第 ${i + 1} 段）。`).join('\n\n'),
  });
  const nowIso = new Date().toISOString();
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', updated=? WHERE id=?`).run(nowIso, uxTasks[0].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='RUNNING', updated=? WHERE id=?`).run(nowIso, uxTasks[1].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', waiting_reason='等待审批合并', updated=? WHERE id=?`).run(nowIso, uxTasks[2].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='WAITING_APPROVAL' WHERE id=?`).run(uxRunId);
  seedStore.recordArtifact({
    runId: uxRunId,
    taskId: uxTasks[1].taskId,
    kind: 'integration_diff',
    content: 'diff --git a/src/app.js b/src/app.js\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;',
    metadata: { branch: 'feat/e2e', diffSummary: '1 file changed, 1 insertion(+), 1 deletion(-)', changedFiles: ['src/app.js'] },
  });
  seedStore.recordArtifact({
    runId: uxRunId,
    taskId: uxTasks[1].taskId,
    kind: 'test_output',
    content: '# tests 3\n# pass 3\n# fail 0',
    metadata: { branch: 'feat/e2e', ok: true, command: 'npm test', exitCode: 0, durationMs: 120 },
  });
  seedStore.createApproval({
    runId: uxRunId,
    taskId: uxTasks[2].taskId,
    kind: 'merge',
    title: 'E2E 待审批合并项',
    description: '验证摘要条旁直接露出待审批与操作按钮',
    payload: { branch: 'feat/e2e' },
  });

  // Seed a same-run cross-branch regression case:
  // Branch A has diff/test/review artifacts; Pending Approval B (feat/branch-b) has NO evidence and MUST NOT display A's content!
  const crossConvId = randomUUID();
  const crossReqId = randomUUID();
  seedStore.reserve(crossReqId, crossConvId, 'E2E 同运行跨分支证据隔离验证', ['codex']);
  const crossTasks = seedStore.record(
    'E2E 同运行跨分支证据隔离验证',
    [
      { id: 'exec-a', agentId: 'codex', roleId: 'backend', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '分支 A 实现', acceptance: '完成', dependsOn: [] },
      { id: 'review-a', agentId: 'codex', roleId: 'reviewer', roleName: '审查官', kind: 'review', mode: 'read-only', objective: '分支 A 审查', acceptance: '通过', dependsOn: ['exec-a'], integrationBranch: 'feat/branch-a', integrationHeadCommit: 'aaaa1111aaaa1111' },
      { id: 'merge-b', agentId: 'super-agent', roleId: null, roleName: null, kind: 'merge', mode: 'read-only', objective: '合并 feat/branch-b 到 main', acceptance: '人工审批', dependsOn: [] },
    ],
    crossReqId,
    { conversation: crossConvId },
  );
  const crossRunId = crossTasks[0].runId;
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', updated=? WHERE id=?`).run(nowIso, crossTasks[0].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result=?, updated=? WHERE id=?`).run('ONLY_BRANCH_A_REVIEW_OK', nowIso, crossTasks[1].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', waiting_reason='等待审批合并 B', updated=? WHERE id=?`).run(nowIso, crossTasks[2].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='WAITING_APPROVAL' WHERE id=?`).run(crossRunId);
  const crossWsA = seedStore.recordWorkspace({
    runId: crossRunId,
    taskId: crossTasks[0].taskId,
    projectRoot: projectDir,
    rootPath: path.join(projectDir, '.wt-a'),
    branch: 'feat/branch-a',
    baseCommit: '0000000000000000',
    headCommit: 'aaaa1111aaaa1111',
    status: 'INTEGRATED',
    diffSummary: 'ONLY_BRANCH_A_DIFF_SUMMARY',
  });
  seedStore.recordArtifact({
    runId: crossRunId,
    taskId: crossTasks[0].taskId,
    kind: 'integration_diff',
    content: 'diff --git a/branchA.js b/branchA.js\n@@ -1 +1 @@\n-oldA\n+ONLY_BRANCH_A_DIFF_PATCH',
    metadata: {
      workspaceId: crossWsA.id,
      integrationBranch: 'feat/branch-a',
      branch: 'feat/branch-a',
      headCommit: 'aaaa1111aaaa1111',
      diffSummary: 'ONLY_BRANCH_A_DIFF_SUMMARY',
      changedFiles: ['branchA.js'],
      sourceTaskIds: [crossTasks[0].taskId],
      sourceBranches: ['feat/branch-a'],
      sourceCommits: ['aaaa1111aaaa1111'],
    },
  });
  seedStore.recordArtifact({
    runId: crossRunId,
    taskId: crossTasks[0].taskId,
    kind: 'test_output',
    content: 'ONLY_BRANCH_A_TEST_PASS',
    metadata: {
      workspaceId: crossWsA.id,
      branch: 'feat/branch-a',
      headCommit: 'aaaa1111aaaa1111',
      ok: true,
      command: 'npm test',
      exitCode: 0,
      durationMs: 42,
    },
  });
  seedStore.createApproval({
    runId: crossRunId,
    taskId: crossTasks[2].taskId,
    kind: 'git_merge',
    title: '批准合并到 main',
    description: '将 feat/branch-b 合并到 main',
    payload: {
      projectRoot: projectDir,
      targetBranch: 'main',
      branch: 'feat/branch-b',
      integrationBranch: 'feat/branch-b',
      expectedHeadCommit: 'bbbb2222bbbb2222',
    },
  });

  // Seed Scenario 7d: same workspace advancing commit1 -> commit2
  const advConvId = randomUUID();
  const advReqId = randomUUID();
  seedStore.reserve(advReqId, advConvId, 'E2E 同工作区多提交推进隔离', ['codex']);
  const advTasks = seedStore.record(
    'E2E 同工作区多提交推进隔离',
    [
      { id: 'adv-exec', agentId: 'codex', roleId: 'backend', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: 'impl', acceptance: 'done', dependsOn: [] },
      { id: 'adv-merge-1', agentId: 'super-agent', kind: 'merge', mode: 'read-only', objective: 'merge v1', acceptance: 'ok', dependsOn: [] },
      { id: 'adv-merge-2', agentId: 'super-agent', kind: 'merge', mode: 'read-only', objective: 'merge v2', acceptance: 'ok', dependsOn: [] },
    ],
    advReqId,
    { conversation: advConvId },
  );
  const advRunId = advTasks[0].runId;
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', updated=? WHERE id=?`).run(nowIso, advTasks[0].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', updated=? WHERE id=?`).run(nowIso, advTasks[1].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', updated=? WHERE id=?`).run(nowIso, advTasks[2].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='WAITING_APPROVAL' WHERE id=?`).run(advRunId);
  const c1Adv = '1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa';
  const c2Adv = '2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb';
  const wsAdv = seedStore.recordWorkspace({
    runId: advRunId,
    taskId: advTasks[0].taskId,
    projectRoot: projectDir,
    rootPath: path.join(projectDir, '.wt-adv'),
    branch: 'feat/advance',
    baseCommit: '0000000000000000',
    headCommit: c1Adv,
    status: 'INTEGRATED',
    diffSummary: 'ADV_SUMMARY_V1',
  });
  const advArt1 = seedStore.recordArtifact({
    runId: advRunId,
    taskId: advTasks[0].taskId,
    kind: 'integration_diff',
    content: 'diff --git a/v1.js b/v1.js\n@@ -1 +1 @@\n-old\n+DIFF_COMMIT_1',
    metadata: { workspaceId: wsAdv.id, integrationBranch: 'feat/advance', branch: 'feat/advance', headCommit: c1Adv, diffSummary: 'ADV_SUMMARY_V1' },
  });
  seedStore.recordArtifact({
    runId: advRunId,
    taskId: advTasks[0].taskId,
    kind: 'test_output',
    content: 'TEST_COMMIT_1',
    metadata: { workspaceId: wsAdv.id, branch: 'feat/advance', headCommit: c1Adv, ok: true, command: 'npm test v1' },
  });
  const advRev1 = seedStore.addTaskToRun(advRunId, {
    id: 'adv-rev-1',
    agentId: 'codex',
    roleId: 'reviewer',
    roleName: '审查官V1',
    kind: 'review',
    mode: 'read-only',
    objective: 'review v1',
    acceptance: 'ok',
    dependsOn: [],
    artifactIds: [advArt1.id],
    integrationWorkspaceId: wsAdv.id,
    integrationBranch: 'feat/advance',
    integrationHeadCommit: c1Adv,
    integrationArtifactId: advArt1.id,
  });
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result=?, updated=? WHERE id=?`).run('REVIEW_COMMIT_1', nowIso, advRev1.taskId);

  seedStore.updateWorkspace(wsAdv.id, { headCommit: c2Adv, diffSummary: 'ADV_SUMMARY_V2' });
  const advArt2 = seedStore.recordArtifact({
    runId: advRunId,
    taskId: advTasks[0].taskId,
    kind: 'integration_diff',
    content: 'diff --git a/v2.js b/v2.js\n@@ -1 +1 @@\n-old\n+DIFF_COMMIT_2',
    metadata: { workspaceId: wsAdv.id, integrationBranch: 'feat/advance', branch: 'feat/advance', headCommit: c2Adv, diffSummary: 'ADV_SUMMARY_V2' },
  });
  seedStore.recordArtifact({
    runId: advRunId,
    taskId: advTasks[0].taskId,
    kind: 'test_output',
    content: 'TEST_COMMIT_2',
    metadata: { workspaceId: wsAdv.id, branch: 'feat/advance', headCommit: c2Adv, ok: false, command: 'npm test v2' },
  });
  const advRev2 = seedStore.addTaskToRun(advRunId, {
    id: 'adv-rev-2',
    agentId: 'codex',
    roleId: 'reviewer',
    roleName: '审查官V2',
    kind: 'review',
    mode: 'read-only',
    objective: 'review v2',
    acceptance: 'ok',
    dependsOn: [],
    artifactIds: [advArt2.id],
    integrationWorkspaceId: wsAdv.id,
    integrationBranch: 'feat/advance',
    integrationHeadCommit: c2Adv,
    integrationArtifactId: advArt2.id,
  });
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='failed', result=?, updated=? WHERE id=?`).run('REVIEW_COMMIT_2', nowIso, advRev2.taskId);

  seedStore.createApproval({
    runId: advRunId,
    taskId: advTasks[1].taskId,
    kind: 'git_merge',
    title: '合并 v1',
    description: 'v1',
    payload: { targetBranch: 'main', integrationBranch: 'feat/advance', expectedHeadCommit: c1Adv, workspaceId: wsAdv.id },
  });
  seedStore.createApproval({
    runId: advRunId,
    taskId: advTasks[2].taskId,
    kind: 'git_merge',
    title: '合并 v2',
    description: 'v2',
    payload: { targetBranch: 'main', integrationBranch: 'feat/advance', expectedHeadCommit: c2Adv, workspaceId: wsAdv.id },
  });

  // Seed Scenario 7e: explicit integrationArtifactId pinned to older artifact + conflicting commit
  const pinConvId = randomUUID();
  const pinReqId = randomUUID();
  seedStore.reserve(pinReqId, pinConvId, 'E2E 精确产物ID与冲突隔离', ['codex']);
  const pinTasks = seedStore.record(
    'E2E 精确产物ID与冲突隔离',
    [
      { id: 'pin-exec', agentId: 'codex', roleId: 'backend', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: 'impl', acceptance: 'done', dependsOn: [] },
      { id: 'pin-merge-old', agentId: 'super-agent', kind: 'merge', mode: 'read-only', objective: 'merge pinned old', acceptance: 'ok', dependsOn: [] },
      { id: 'pin-merge-conflict', agentId: 'super-agent', kind: 'merge', mode: 'read-only', objective: 'merge conflict', acceptance: 'ok', dependsOn: [] },
    ],
    pinReqId,
    { conversation: pinConvId },
  );
  const pinRunId = pinTasks[0].runId;
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', updated=? WHERE id=?`).run(nowIso, pinTasks[0].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', updated=? WHERE id=?`).run(nowIso, pinTasks[1].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', updated=? WHERE id=?`).run(nowIso, pinTasks[2].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='WAITING_APPROVAL' WHERE id=?`).run(pinRunId);
  const c1Pin = 'aaaa9999aaaa9999aaaa9999aaaa9999aaaa9999';
  const wsPin = seedStore.recordWorkspace({
    runId: pinRunId,
    taskId: pinTasks[0].taskId,
    projectRoot: projectDir,
    rootPath: path.join(projectDir, '.wt-pin'),
    branch: 'feat/pinned',
    baseCommit: '0000000000000000',
    headCommit: c1Pin,
    status: 'INTEGRATED',
    diffSummary: 'WS_PIN_SUMMARY',
  });
  const artPinOld = seedStore.recordArtifact({
    runId: pinRunId,
    taskId: pinTasks[0].taskId,
    kind: 'integration_diff',
    content: 'diff --git a/old.js b/old.js\n@@ -1 +1 @@\n-old\n+PINNED_OLD_ARTIFACT',
    metadata: { workspaceId: wsPin.id, integrationBranch: 'feat/pinned', branch: 'feat/pinned', headCommit: c1Pin, diffSummary: 'PIN_OLD_SUMMARY' },
  });
  const revPinOld = seedStore.addTaskToRun(pinRunId, {
    id: 'pin-rev-old',
    agentId: 'codex',
    roleId: 'reviewer',
    roleName: '旧审查官',
    kind: 'review',
    mode: 'read-only',
    objective: 'review old',
    acceptance: 'ok',
    dependsOn: [],
    artifactIds: [artPinOld.id],
    integrationWorkspaceId: wsPin.id,
    integrationBranch: 'feat/pinned',
    integrationHeadCommit: c1Pin,
    integrationArtifactId: artPinOld.id,
  });
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result=?, updated=? WHERE id=?`).run('OLD_ARTIFACT_REVIEW_PASSED', nowIso, revPinOld.taskId);

  const artPinNew = seedStore.recordArtifact({
    runId: pinRunId,
    taskId: pinTasks[0].taskId,
    kind: 'integration_diff',
    content: 'diff --git a/new.js b/new.js\n@@ -1 +1 @@\n-old\n+NEWER_ARTIFACT_SHADOW',
    metadata: { workspaceId: wsPin.id, integrationBranch: 'feat/pinned', branch: 'feat/pinned', headCommit: c1Pin, diffSummary: 'PIN_NEW_SUMMARY' },
  });
  const revPinNew = seedStore.addTaskToRun(pinRunId, {
    id: 'pin-rev-new',
    agentId: 'codex',
    roleId: 'reviewer',
    roleName: '新审查官',
    kind: 'review',
    mode: 'read-only',
    objective: 'review new',
    acceptance: 'ok',
    dependsOn: [],
    artifactIds: [artPinNew.id],
    integrationWorkspaceId: wsPin.id,
    integrationBranch: 'feat/pinned',
    integrationHeadCommit: c1Pin,
    integrationArtifactId: artPinNew.id,
  });
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result=?, updated=? WHERE id=?`).run('NEWER_REVIEW_SHADOW', nowIso, revPinNew.taskId);

  seedStore.createApproval({
    runId: pinRunId,
    taskId: pinTasks[1].taskId,
    kind: 'git_merge',
    title: '合并 pinned old',
    description: 'pinned old',
    payload: {
      targetBranch: 'main',
      integrationBranch: 'feat/pinned',
      expectedHeadCommit: c1Pin,
      workspaceId: wsPin.id,
      integrationArtifactId: artPinOld.id,
    },
  });
  seedStore.createApproval({
    runId: pinRunId,
    taskId: pinTasks[2].taskId,
    kind: 'git_merge',
    title: '合并 conflict',
    description: 'conflict',
    payload: {
      targetBranch: 'main',
      integrationBranch: 'feat/pinned',
      expectedHeadCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      workspaceId: wsPin.id,
      integrationArtifactId: artPinOld.id,
    },
  });

  // Seed Scenario 7g: Sidebar delete confirmation, active-task stop warning, backend-first removal & SQLite failure preservation
  const delRunConvId = randomUUID();
  const delRunReqId = randomUUID();
  seedStore.reserve(delRunReqId, delRunConvId, 'E2E 待删进行中会话', ['codex']);
  const delRunTasks = seedStore.record(
    'E2E 待删进行中会话',
    [
      { id: 'dr-1', agentId: 'codex', roleId: 'backend', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '执行待停止任务', acceptance: 'ok', dependsOn: [] },
      { id: 'dr-2', agentId: 'codex', roleId: 'tester', roleName: '测试工程师', kind: 'execute', mode: 'read-only', objective: '等待执行任务', acceptance: 'ok', dependsOn: ['dr-1'] },
    ],
    delRunReqId,
    { conversation: delRunConvId },
  );
  const delRunId = delRunTasks[0].runId;
  seedStore.db.prepare(`UPDATE sa_tasks SET state='RUNNING', updated=? WHERE id=?`).run(nowIso, delRunTasks[0].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='RUNNING' WHERE id=?`).run(delRunId);

  const delActiveConvId = randomUUID();
  seedStore.upsertConversation({ id: delActiveConvId, title: 'E2E 删除当前选中会话' });
  seedStore.addMessage({ conversationId: delActiveConvId, role: 'user', content: 'E2E 删除当前选中会话' });
  seedStore.addMessage({ conversationId: delActiveConvId, role: 'assistant', content: '确认删除后会切换到下一条会话。' });

  const delFailRunConvId = randomUUID();
  const delFailRunReqId = randomUUID();
  seedStore.reserve(delFailRunReqId, delFailRunConvId, 'E2E 删除失败运行中会话', ['codex']);
  const delFailRunTasks = seedStore.record(
    'E2E 删除失败运行中会话',
    [
      { id: 'dfr-1', agentId: 'codex', roleId: 'tester', roleName: '测试工程师', kind: 'execute', mode: 'workspace-write', objective: '运行测试待中断', acceptance: 'ok', dependsOn: [] },
      { id: 'dfr-2', agentId: 'codex', roleId: 'reviewer', roleName: '审查官', kind: 'review', mode: 'read-only', objective: '待取消后续任务', acceptance: 'ok', dependsOn: [] },
    ],
    delFailRunReqId,
    { conversation: delFailRunConvId },
  );
  const delFailRunId = delFailRunTasks[0].runId;
  seedStore.db.prepare(`UPDATE sa_tasks SET state='RUNNING', updated=? WHERE id=?`).run(nowIso, delFailRunTasks[0].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='RUNNING' WHERE id=?`).run(delFailRunId);

  const delFailIdleConvId = randomUUID();
  seedStore.upsertConversation({ id: delFailIdleConvId, title: 'E2E 删除失败普通会话' });
  seedStore.addMessage({ conversationId: delFailIdleConvId, role: 'user', content: 'E2E 删除失败普通会话' });

  for (const extraTitle of ['E2E 列表填充会话 A', 'E2E 列表填充会话 B']) {
    const extraId = randomUUID();
    seedStore.upsertConversation({ id: extraId, title: extraTitle });
    seedStore.addMessage({ conversationId: extraId, role: 'user', content: extraTitle });
  }

  seedStore.db.exec(`
    CREATE TRIGGER e2e_block_delete_run_conv
    BEFORE DELETE ON sa_conversations
    WHEN OLD.id = '${delFailRunConvId}'
    BEGIN
      SELECT RAISE(ABORT, '磁盘写保护：无法删除该会话');
    END;
    CREATE TRIGGER e2e_block_delete_idle_conv
    BEFORE DELETE ON sa_conversations
    WHEN OLD.id = '${delFailIdleConvId}'
    BEGIN
      SELECT RAISE(ABORT, '存储锁定：删除被拒绝');
    END;
  `);

  const port = await getFreePort();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SUPER_AGENT_E2E = '1';
  env.SUPER_AGENT_USER_DATA = userDataDir;
  env.SUPER_AGENT_PROJECT_ROOT = projectDir;

  const child = spawn(electronBin, [`--remote-debugging-port=${port}`, repoRoot], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let cdp = null;
  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    // Wait for boot sequence + deferred scripts + initial scan() to finish loading
    const bootOk = await cdp.eval(`(async () => {
      for (let i = 0; i < 100; i++) {
        if (
          document.readyState === 'complete' &&
          typeof window.renderSafeMarkdown === 'function' &&
          typeof window.desktop === 'object' &&
          document.querySelectorAll('#threads .thread-row').length > 0 &&
          document.querySelectorAll('#agents .member').length > 0
        ) {
          return true;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(bootOk, true);

    // 1. Verify Renderer Security Sandbox Invariants (TDD §10)
    const sec = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasDesktop: typeof window.desktop === 'object',
      hasSafeMarkdown: typeof window.renderSafeMarkdown === 'function',
      title: document.title,
    })`);
    assert.equal(sec.hasRequire, false, 'nodeIntegration must be disabled');
    assert.equal(sec.hasProcess, false, 'sandbox must hide Node process');
    assert.equal(sec.hasDesktop, true, 'preload contextBridge API must be exposed');
    assert.equal(sec.hasSafeMarkdown, true, 'safe markdown renderer must be loaded');
    assert.equal(sec.title, 'Super Agent');

    // 2. Verify Safe Markdown XSS resistance (zero script execution)
    const mdCheck = await cdp.eval(`(() => {
      const wrap = document.createElement('div');
      wrap.append(window.renderSafeMarkdown('### 标题\\n\\n<img src=x onerror="window.__xss=1">\\n\\n\`\`\`js\\nconst a = 1;\\n\`\`\`'));
      return {
        xss: Boolean(window.__xss),
        hasCodeBlock: Boolean(wrap.querySelector('.md-code-block')),
        hasHeading: Boolean(wrap.querySelector('.md-h3')),
        textIncludesRawTag: wrap.textContent.includes('<img src=x'),
      };
    })()`);
    assert.equal(mdCheck.xss, false);
    assert.equal(mdCheck.hasCodeBlock, true);
    assert.equal(mdCheck.hasHeading, true);
    assert.equal(mdCheck.textIncludesRawTag, true);

    // 3. Test Default-Hidden Right Inspector, Collapsible Left Sidebar, Linked Source->Model Picker, @ Mention & / Slash Skills
    const uiPolishCheck = await cdp.eval(`(async () => {
      // 3a. Right inspector must be hidden by default
      const inspectorHiddenByDefault = document.getElementById('inspector').hidden && document.body.classList.contains('closed');

      // 3b. Left sidebar collapse & expand
      const sidebarExpandedInitially = !document.body.classList.contains('sidebar-collapsed');
      document.getElementById('collapse-sidebar').click();
      const sidebarCollapsedAfterClick = document.body.classList.contains('sidebar-collapsed');
      document.getElementById('toggle-sidebar').click();
      const sidebarExpandedAfterRestore = !document.body.classList.contains('sidebar-collapsed');

      // 3c. Wait briefly for linked composer source/model picker & skills to finish loading
      for (let i = 0; i < 50; i++) {
        const srcOpts = [...document.getElementById('composer-source-select').options].map(o => o.value).filter(Boolean);
        if (srcOpts.length > 0) break;
        await new Promise(r => setTimeout(r, 120));
      }
      const sourceLabels = [...document.getElementById('composer-source-select').options].map(o => o.textContent);
      const modelOptCount = document.getElementById('composer-model-select').options.length;

      // 3d. @ Mention autocomplete & execution mode toggle
      const ta = document.getElementById('draft');
      ta.value = '@';
      ta.selectionStart = ta.selectionEnd = 1;
      ta.dispatchEvent(new Event('input'));
      const popVisible = !document.getElementById('mention-popover').classList.contains('hidden');
      const optionCount = document.querySelectorAll('#mention-popover .mention-option').length;

      // 3e. / Slash command & local project Skill popover
      ta.value = '/';
      ta.selectionStart = ta.selectionEnd = 1;
      ta.dispatchEvent(new Event('input'));
      const slashVisible = !document.getElementById('slash-popover').classList.contains('hidden');
      const slashLabels = [...document.querySelectorAll('#slash-popover .mention-option strong')].map(el => el.textContent);
      const goalOpt = [...document.querySelectorAll('#slash-popover .mention-option')].find(b => b.textContent.includes('/goal'));
      if (goalOpt) goalOpt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      const hasGoalChip = Boolean(document.querySelector('#directive-chips .goal-chip'));
      // Clear goal chip cleanly
      const rmGoal = document.querySelector('#directive-chips .goal-chip button');
      if (rmGoal) rmGoal.click();
      ta.value = '';
      ta.dispatchEvent(new Event('input'));

      const modeBefore = document.getElementById('composer-mode-label').textContent;
      document.getElementById('composer-settings-btn').click();
      document.getElementById('composer-mode-pill').click();
      const modeAfter = document.getElementById('composer-mode-label').textContent;
      document.getElementById('composer-settings-btn').click();
      const skillsFromIpc = await window.desktop.listSkills();

      return {
        inspectorHiddenByDefault,
        sidebarExpandedInitially,
        sidebarCollapsedAfterClick,
        sidebarExpandedAfterRestore,
        sourceLabels,
        modelOptCount,
        popVisible,
        optionCount,
        slashVisible,
        slashLabels,
        hasGoalChip,
        modeBefore,
        modeAfter,
        hasProjectSkillInIpc: skillsFromIpc.some(s => s.id === 'e2e-review'),
      };
    })()`);
    assert.equal(uiPolishCheck.inspectorHiddenByDefault, true, 'Right inspector must be hidden by default');
    assert.equal(uiPolishCheck.sidebarExpandedInitially, true);
    assert.equal(uiPolishCheck.sidebarCollapsedAfterClick, true, 'Left sidebar must collapse on click');
    assert.equal(uiPolishCheck.sidebarExpandedAfterRestore, true, 'Left sidebar must restore on topbar toggle');
    assert.equal(uiPolishCheck.popVisible, true);
    assert.ok(uiPolishCheck.optionCount >= 4, 'Should list default @Role options');
    assert.equal(uiPolishCheck.slashVisible, true, 'Typing / should open slash command & skills popover');
    assert.ok(uiPolishCheck.slashLabels.some(l => l.includes('/goal')), 'Slash popover must include /goal');
    assert.ok(uiPolishCheck.slashLabels.some(l => l.includes('e2e-review')), 'Slash popover must include discovered project skill');
    assert.equal(uiPolishCheck.hasGoalChip, true, 'Selecting /goal must show goal chip');
    assert.equal(uiPolishCheck.hasProjectSkillInIpc, true);
    assert.notEqual(uiPolishCheck.modeBefore, uiPolishCheck.modeAfter);
    assert.ok(!uiPolishCheck.sourceLabels.some(l => l.includes('OpenAI') && !l.includes('Codex')), 'Unconfigured OpenAI must be hidden from linked source picker');
    assert.ok(!uiPolishCheck.sourceLabels.some(l => l.includes('Anthropic')), 'Unconfigured Anthropic must be hidden from linked source picker');
    assert.ok(uiPolishCheck.modelOptCount >= 1, 'Linked model picker should populate models for active source');

    // 4. Test Settings Panel: open, cycle all 6 sections, save concurrency, read diagnostics logs
    const settingsCheck = await cdp.eval(`(async () => {
      document.getElementById('open-settings').click();
      const visibleSections = [];
      for (const sec of ['general', 'models', 'orchestration', 'workspace', 'security', 'agents']) {
        document.querySelector('.settings-nav-item[data-section="' + sec + '"]').click();
        await new Promise(r => setTimeout(r, 80));
        if (!document.getElementById('set-sec-' + sec).classList.contains('hidden')) {
          visibleSections.push(sec);
        }
      }
      // Verify switching Supervisor provider to "Local ACP Agent (No API Key)" hides API key buttons & fetches real ACP models
      document.querySelector('.settings-nav-item[data-section="models"]').click();
      await new Promise(r => setTimeout(r, 120));
      const provSelect = document.getElementById('sm-provider');
      provSelect.value = 'acp';
      provSelect.dispatchEvent(new Event('change'));
      for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 200));
        if (!document.getElementById('sm-refresh-models').disabled && document.getElementById('sm-model-select').options.length >= 2) {
          break;
        }
      }
      const acpKeyBtnHidden = document.getElementById('sm-enter-key').classList.contains('hidden');
      const acpOptionsCount = document.getElementById('sm-model-select').options.length;
      const acpOptionValues = [...document.getElementById('sm-model-select').options].map(o => o.value);
      const modelsHint = document.getElementById('sm-models-hint').textContent;
      const listedAgents = await window.desktop.listAgents();

      // Change concurrency setting and verify persistence via IPC
      document.querySelector('.settings-nav-item[data-section="orchestration"]').click();
      const concInput = document.getElementById('set-max-concurrency');
      concInput.value = '4';
      concInput.dispatchEvent(new Event('change'));
      await new Promise(r => setTimeout(r, 150));
      const saved = await window.desktop.readSettings();
      const logs = await window.desktop.readLogs(20);
      document.getElementById('settings-back').click();
      return {
        visibleSections,
        acpKeyBtnHidden,
        acpOptionsCount,
        acpOptionValues,
        modelsHint,
        hasAntigravityDriver: listedAgents.some(a => a.id === 'antigravity' && a.driverKind === 'antigravity-acp'),
        hasLegacyGeminiDriver: listedAgents.some(a => a.id === 'gemini'),
        savedConcurrency: saved.maxConcurrency,
        logCount: logs.length,
        hasBootLog: logs.some(l => l.message && l.message.includes('Super Agent starting')),
      };
    })()`);
    assert.deepEqual(settingsCheck.visibleSections, ['general', 'models', 'orchestration', 'workspace', 'security', 'agents']);
    assert.equal(settingsCheck.acpKeyBtnHidden, true, 'ACP supervisor mode must hide API key button');
    assert.ok(
      settingsCheck.acpOptionsCount >= 2,
      `ACP supervisor mode must list local ACP agents (got count=${settingsCheck.acpOptionsCount}, values=${JSON.stringify(settingsCheck.acpOptionValues)}, hint=${settingsCheck.modelsHint})`,
    );
    assert.equal(settingsCheck.hasAntigravityDriver, true, 'Built-in driver registry must include antigravity-acp');
    assert.equal(settingsCheck.hasLegacyGeminiDriver, false, 'Legacy gemini built-in driver must be replaced');
    assert.equal(settingsCheck.savedConcurrency, 4);
    assert.ok(settingsCheck.logCount >= 1);
    assert.equal(settingsCheck.hasBootLog, true);

    // 5. Open Right Inspector on demand & Test Read-Only Project File Browser + Safe File Viewer
    const filesCheck = await cdp.eval(`(async () => {
      if (document.getElementById('inspector').hidden) {
        document.getElementById('toggle').click();
        await new Promise(r => setTimeout(r, 80));
      }
      const inspectorOpened = !document.getElementById('inspector').hidden;
      document.querySelector('.ins-tab[data-tab="files"]').click();
      await new Promise(r => setTimeout(r, 200));
      const items = [...document.querySelectorAll('#file-tree-list .file-change-row')];
      const readmeBtn = items.find(b => b.textContent.includes('README.md'));
      if (readmeBtn) readmeBtn.click();
      await new Promise(r => setTimeout(r, 150));
      return {
        inspectorOpened,
        fileCount: items.length,
        viewerVisible: !document.getElementById('file-viewer-box').classList.contains('hidden'),
        viewerText: document.getElementById('file-viewer-body').textContent,
      };
    })()`);
    assert.equal(filesCheck.inspectorOpened, true);
    assert.ok(filesCheck.fileCount >= 2);
    assert.equal(filesCheck.viewerVisible, true);
    assert.match(filesCheck.viewerText, /Hello Super Agent/);

    // 6. Test Workspace Safe Test Runner via IPC
    const testRunRes = await cdp.eval(`window.desktop.runWorkspaceTests({})`);
    assert.equal(testRunRes.ok, true);
    assert.match(testRunRes.output, /E2E_TEST_OK/);

    // 7. Test Conversation Rename, Fork, Rollback & Delete via IPC
    const convCheck = await cdp.eval(`(async () => {
      const id = crypto.randomUUID();
      await window.desktop.renameConversation(id, 'E2E 专项对话');
      const hist1 = await window.desktop.history();
      const found = hist1.find(h => h.id === id);
      const forked = await window.desktop.forkConversation(id, null);
      const histAfterFork = await window.desktop.history();
      const forkedFound = histAfterFork.find(h => h.id === forked.id);
      await window.desktop.deleteConversation(forked.id);
      await window.desktop.deleteConversation(id);
      const hist2 = await window.desktop.history();
      return {
        foundTitle: found?.title || null,
        forkedTitle: forkedFound?.title || null,
        afterDeleteExists: hist2.some(h => h.id === id || h.id === forked.id),
      };
    })()`);
    assert.equal(convCheck.foundTitle, 'E2E 专项对话');
    assert.match(convCheck.forkedTitle || '', /E2E 专项对话（分叉）/);
    assert.equal(convCheck.afterDeleteExists, false);

    // 7b. Verify Keyed Message Reuse, Selection/Edit/Scroll Preservation, Collapsed Summary Bar & Rapid View Switching
    const uxCheck = await cdp.eval(`(async () => {
      const delRow = [...document.querySelectorAll('#threads .thread-item')].find(b => b.textContent.includes('E2E 增量渲染与待审批验证'));
      delRow.click();
      for (let i = 0; i < 40; i++) {
        if (document.getElementById('plan-summary')?.textContent?.includes('3 个任务') &&
            document.getElementById('exec-approval-rows')?.textContent?.includes('将 feat/e2e 合并到 main')) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const collapsedByDefault = document.getElementById('exec-detail-body').classList.contains('hidden');
      const hasInlineApproval = document.getElementById('exec-approval-rows').textContent.includes('将 feat/e2e 合并到 main');
      const hasDuplicateYou = Boolean(document.querySelector('#conversation-turns .user-turn .user-av'));

      // Verify inline approval evidence strip & drawer (Diff + Test directly accessible from approval row)
      const diffPill = document.querySelector('#exec-approval-rows .approval-ev-pill[data-evidence-tab="diff"]');
      const testPill = document.querySelector('#exec-approval-rows .approval-ev-pill[data-evidence-tab="test"]');
      if (diffPill) diffPill.click();
      await new Promise(r => setTimeout(r, 40));
      const approvalDiffVisible = Boolean(document.querySelector('#exec-approval-rows .approval-diff-code')?.textContent?.includes('+const a = 2;'));
      if (testPill) testPill.click();
      await new Promise(r => setTimeout(r, 40));
      const approvalTestVisible = Boolean(document.querySelector('#exec-approval-rows .approval-evidence-pre')?.textContent?.includes('# pass 3'));
      if (testPill) testPill.click(); // close drawer cleanly

      // Scroll up and select text, then refresh -> verify node reuse, selection & scroll preserved
      const scroller = document.getElementById('timeline-scroll');
      const targetTop = Math.max(40, Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.4));
      scroller.scrollTop = targetTop;
      const pNode = [...document.querySelectorAll('#conversation-turns .assistant-turn .md-p')].find(p => p.textContent.includes('验证选区保留'));
      const asstCardBefore = pNode.closest('.assistant-turn');
      const range = document.createRange();
      range.selectNodeContents(pNode);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const selBefore = sel.toString();

      await refreshActiveRun();
      const asstCardAfter = document.querySelector(\`#conversation-turns .assistant-turn[data-render-key="\${asstCardBefore.dataset.renderKey}"]\`);
      const sameDomNode = asstCardBefore === asstCardAfter;
      const selectionPreserved = window.getSelection().toString() === selBefore && selBefore.length > 5;
      const scrollPreservedOnRefresh = Math.abs(scroller.scrollTop - targetTop) <= 2;

      // Start inline editing, type partial draft + cursor, refresh -> verify preserved
      const editBtn = [...document.querySelectorAll('#conversation-turns .user-turn .turn-act-btn')].find(b => b.textContent.includes('编辑'));
      editBtn.click();
      await new Promise(r => setTimeout(r, 60));
      const ta = document.querySelector('.inline-edit-box');
      ta.focus();
      ta.value = '半途草稿_123';
      ta.setSelectionRange(4, 4);
      ta.dispatchEvent(new Event('input'));
      await refreshActiveRun();
      const editPreserved = document.activeElement === ta && ta.value === '半途草稿_123' && ta.selectionStart === 4;
      const cancelBtn = [...document.querySelectorAll('.inline-edit-wrap button')].find(b => b.textContent === '取消');
      if (cancelBtn) cancelBtn.click();

      // Expand details, refresh -> verify expanded choice kept
      document.getElementById('btn-toggle-exec-detail').click();
      await refreshActiveRun();
      const expandKept = document.getElementById('btn-toggle-exec-detail').getAttribute('aria-expanded') === 'true';

      // Rapid view switches -> verify scroll restored
      scroller.scrollTop = targetTop;
      document.getElementById('open-settings').click();
      await new Promise(r => setTimeout(r, 20));
      document.querySelector('.side-link-btn[data-view="roles"]').click();
      await new Promise(r => setTimeout(r, 20));
      document.getElementById('roles-back').click();
      await new Promise(r => setTimeout(r, 250));
      const scrollRestoredAfterSwitch = Math.abs(scroller.scrollTop - targetTop) <= 2;

      return {
        collapsedByDefault,
        hasInlineApproval,
        approvalDiffVisible,
        approvalTestVisible,
        hasDuplicateYou,
        sameDomNode,
        selectionPreserved,
        scrollPreservedOnRefresh,
        editPreserved,
        expandKept,
        scrollRestoredAfterSwitch,
      };
    })()`);
    assert.equal(uxCheck.collapsedByDefault, true);
    assert.equal(uxCheck.hasInlineApproval, true);
    assert.equal(uxCheck.approvalDiffVisible, true, 'Approval row must expose real Diff inline');
    assert.equal(uxCheck.approvalTestVisible, true, 'Approval row must expose real Test output inline');
    assert.equal(uxCheck.hasDuplicateYou, false);
    assert.equal(uxCheck.sameDomNode, true);
    assert.equal(uxCheck.selectionPreserved, true);
    assert.equal(uxCheck.scrollPreservedOnRefresh, true);
    assert.equal(uxCheck.editPreserved, true);
    assert.equal(uxCheck.expandKept, true);
    assert.equal(uxCheck.scrollRestoredAfterSwitch, true);

    // 7c. Same-run cross-branch regression: Approval B (feat/branch-b) MUST NOT display Branch A's Diff/Test/Review!
    const crossBranchCheck = await cdp.eval(`(async () => {
      const crossThread = [...document.querySelectorAll('#threads .thread-item')].find(b => b.textContent.includes('E2E 同运行跨分支证据隔离验证'));
      crossThread.click();
      for (let i = 0; i < 40; i++) {
        if (document.getElementById('exec-approval-rows')?.textContent?.includes('feat/branch-b')) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const rowB = [...document.querySelectorAll('#exec-approval-rows .exec-approval-row')].find(r => r.textContent.includes('feat/branch-b'));
      if (!rowB) return { foundRowB: false };
      const stripText = rowB.querySelector('.approval-evidence-strip')?.textContent || '';
      const tabs = ['diff', 'test', 'review'];
      const drawerTexts = {};
      for (const tab of tabs) {
        const pill = rowB.querySelector(\`.approval-ev-pill[data-evidence-tab="\${tab}"]\`);
        if (!pill) continue;
        pill.click();
        await new Promise(r => setTimeout(r, 40));
        drawerTexts[tab] = rowB.querySelector('.approval-evidence-drawer')?.textContent || '';
      }
      const leakedFromA = [stripText, drawerTexts.diff, drawerTexts.test, drawerTexts.review]
        .some(txt => /ONLY_BRANCH_A_/.test(txt || ''));
      const missingEmptyNotice = !stripText.includes('当前版本暂无证据') ||
        tabs.some(t => !(drawerTexts[t] || '').includes('当前版本暂无证据'));
      return {
        foundRowB: true,
        rowBBranchText: rowB.querySelector('.exec-approval-text')?.textContent || '',
        stripText,
        drawerTexts,
        leakedFromA,
        missingEmptyNotice,
      };
    })()`);
    assert.equal(crossBranchCheck.foundRowB, true, 'Approval B row must be rendered');
    assert.equal(crossBranchCheck.leakedFromA, false, `Approval B leaked Branch A evidence: ${JSON.stringify(crossBranchCheck)}`);
    assert.equal(crossBranchCheck.missingEmptyNotice, false, `Approval B must clearly show "当前版本暂无证据": ${JSON.stringify(crossBranchCheck)}`);

    // 7d. Same workspace advancing commit1 -> commit2 regression in Electron DOM
    const advCheck = await cdp.eval(`(async () => {
      const th = [...document.querySelectorAll('#threads .thread-item')].find(b => b.textContent.includes('E2E 同工作区多提交推进隔离'));
      th.click();
      for (let i = 0; i < 40; i++) {
        const cur = [...document.querySelectorAll('#exec-approval-rows .exec-approval-row')];
        if (cur.length === 2 && cur.every(r => r.dataset.approvalKey?.startsWith('ap:') && r.querySelectorAll('.approval-ev-pill').length === 3)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const rows = [...document.querySelectorAll('#exec-approval-rows .exec-approval-row')];
      if (rows.length !== 2) return { count: rows.length };
      const readTabs = async row => {
        const out = {};
        for (const tab of ['diff', 'test', 'review']) {
          const pill = row.querySelector(\`.approval-ev-pill[data-evidence-tab="\${tab}"]\`);
          pill?.click();
          await new Promise(r => setTimeout(r, 40));
          out[tab] = row.querySelector('.approval-evidence-drawer')?.textContent || '';
        }
        return out;
      };
      const r1 = await readTabs(rows[0]);
      const r2 = await readTabs(rows[1]);
      return { count: rows.length, r1, r2 };
    })()`);
    assert.equal(advCheck.count, 2);
    assert.match(advCheck.r1.diff, /DIFF_COMMIT_1/);
    assert.match(advCheck.r1.test, /TEST_COMMIT_1/);
    assert.match(advCheck.r1.review, /REVIEW_COMMIT_1/);
    assert.doesNotMatch(advCheck.r1.diff + advCheck.r1.test + advCheck.r1.review, /COMMIT_2/);
    assert.match(advCheck.r2.diff, /DIFF_COMMIT_2/);
    assert.match(advCheck.r2.test, /TEST_COMMIT_2/);
    assert.match(advCheck.r2.review, /REVIEW_COMMIT_2/);

    // 7e. Explicit integrationArtifactId pinned to older artifact + conflicting commit in Electron DOM
    const pinCheck = await cdp.eval(`(async () => {
      const th = [...document.querySelectorAll('#threads .thread-item')].find(b => b.textContent.includes('E2E 精确产物ID与冲突隔离'));
      th.click();
      for (let i = 0; i < 40; i++) {
        const cur = [...document.querySelectorAll('#exec-approval-rows .exec-approval-row')];
        if (cur.length === 2 && cur.every(r => r.dataset.approvalKey?.startsWith('ap:') && r.querySelectorAll('.approval-ev-pill').length === 3)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const rows = [...document.querySelectorAll('#exec-approval-rows .exec-approval-row')];
      if (rows.length !== 2) return { count: rows.length };
      const readTabs = async row => {
        const out = {};
        for (const tab of ['diff', 'test', 'review']) {
          const pill = row.querySelector(\`.approval-ev-pill[data-evidence-tab="\${tab}"]\`);
          pill?.click();
          await new Promise(r => setTimeout(r, 40));
          out[tab] = row.querySelector('.approval-evidence-drawer')?.textContent || '';
        }
        return out;
      };
      const pinned = await readTabs(rows[0]);
      const conflicted = await readTabs(rows[1]);
      return { count: rows.length, pinned, conflicted };
    })()`);
    assert.equal(pinCheck.count, 2);
    assert.match(pinCheck.pinned.diff, /PINNED_OLD_ARTIFACT/);
    assert.match(pinCheck.pinned.review, /OLD_ARTIFACT_REVIEW_PASSED/);
    assert.doesNotMatch(pinCheck.pinned.diff + pinCheck.pinned.review, /SHADOW/);
    assert.match(pinCheck.conflicted.diff, /当前版本暂无证据/);
    assert.match(pinCheck.conflicted.review, /当前版本暂无证据/);
    assert.doesNotMatch(pinCheck.conflicted.diff + pinCheck.conflicted.review, /PINNED_OLD_ARTIFACT|SHADOW/);

    // 7f. Verify Sidebar Grouped Work Tracking, Independent Expand, Subtask Jump, '...' Menu & Rename/Scroll Preservation
    const sidebarCheck = await cdp.eval(`(async () => {
      const nav = document.getElementById('threads');
      const groups = [...nav.querySelectorAll('.thread-group')].map(g => ({
        id: g.dataset.group,
        count: Number(g.querySelector('.thread-group-count')?.textContent || '0'),
        entries: g.querySelectorAll('.thread-entry').length,
      }));
      const allIds = [...nav.querySelectorAll('.thread-entry')].map(e => e.dataset.threadId);
      const uniqueIds = new Set(allIds);

      // Activate another thread first so 'E2E 增量渲染与待审批验证' is inactive when expanded
      const otherBtn = [...nav.querySelectorAll('.thread-item')].find(b => b.textContent.includes('E2E 同运行跨分支证据隔离验证'));
      otherBtn.click();
      await new Promise(r => setTimeout(r, 80));
      const activeBeforeExpand = active;

      const uxEntry = [...nav.querySelectorAll('.thread-entry')].find(e => e.textContent.includes('E2E 增量渲染与待审批验证'));
      const expandBtn = uxEntry.querySelector('.thread-expand-btn');
      expandBtn.click();
      await new Promise(r => setTimeout(r, 40));

      const activeAfterExpand = active;
      const expandedAttr = expandBtn.getAttribute('aria-expanded');
      const priorityActions = [...uxEntry.querySelectorAll('.subthread-priority-list .subthread-action')].map(n => n.textContent);
      const doneToggleText = uxEntry.querySelector('.subthread-done-toggle .subthread-done-label')?.textContent || '';
      const doneListInitiallyHidden = uxEntry.querySelector('.subthread-done-list')?.classList.contains('hidden');

      // Click a specific subtask inside inactive expanded thread -> jumps directly to that thread + task detail
      const targetSubBtn = [...uxEntry.querySelectorAll('.subthread-priority-list .subthread-item')].find(b => b.textContent.includes('实现增量更新'));
      targetSubBtn.click();
      await new Promise(r => setTimeout(r, 120));
      const jumpedToThread = active === uxEntry.dataset.threadId;
      const jumpedDetailVisible = !document.getElementById('exec-detail-body').classList.contains('hidden');
      const jumpedDetailTitle = document.getElementById('agent-detail')?.textContent || '';

      // Verify scroll + inline rename draft/focus preservation across background refreshActiveRun()
      nav.style.maxHeight = '140px';
      nav.scrollTop = 42;
      await new Promise(r => setTimeout(r, 60));
      const uxRow = uxEntry.querySelector('.thread-row');
      const menuBtn = uxEntry.querySelector('.thread-menu-btn');
      menuBtn.click();
      await new Promise(r => setTimeout(r, 40));
      const menuVisible = !document.getElementById('thread-action-menu').classList.contains('hidden');
      const renameMenuItem = [...document.querySelectorAll('#thread-action-menu .thread-menu-item')].find(b => b.textContent.includes('重命名'));
      renameMenuItem?.click();
      await new Promise(r => setTimeout(r, 60));

      const renameInput = uxRow.querySelector('.thread-rename-input');
      renameInput.focus();
      renameInput.value = '我的实时命名草稿';
      renameInput.setSelectionRange(2, 2);
      renameInput.dispatchEvent(new Event('input'));

      await refreshActiveRun();
      const renamePreserved = document.activeElement === renameInput &&
        renameInput.value === '我的实时命名草稿' &&
        renameInput.selectionStart === 2;
      const scrollPreserved = Math.abs(nav.scrollTop - 42) <= 2;

      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expandBtn.click(); // restore collapsed
      nav.style.maxHeight = '';

      return {
        groups,
        noEmptyGroups: groups.every(g => g.entries > 0 && g.entries === g.count),
        uniqueEntriesCount: allIds.length === uniqueIds.size && allIds.length > 0,
        uxBadge: uxEntry.querySelector('.thread-badge')?.textContent || '',
        uxSub: uxEntry.querySelector('.thread-sub')?.textContent || '',
        didNotSwitchOnChevron: activeBeforeExpand === activeAfterExpand,
        expandedAttr,
        priorityActions,
        doneToggleText,
        doneListInitiallyHidden,
        jumpedToThread,
        jumpedDetailVisible,
        jumpedDetailHasTask: jumpedDetailTitle.includes('实现增量更新'),
        menuVisible,
        renamePreserved,
        scrollPreserved,
      };
    })()`);
    assert.equal(sidebarCheck.noEmptyGroups, true);
    assert.equal(sidebarCheck.uniqueEntriesCount, true);
    assert.equal(sidebarCheck.groups[0].id, 'attention');
    assert.equal(sidebarCheck.uxBadge, '待审批');
    assert.match(sidebarCheck.uxSub, /等你批准合并到/);
    assert.equal(sidebarCheck.didNotSwitchOnChevron, true);
    assert.equal(sidebarCheck.expandedAttr, 'true');
    assert.ok(sidebarCheck.priorityActions.some(a => a.includes('实现增量更新')));
    assert.equal(sidebarCheck.doneToggleText, '已完成 1 项');
    assert.equal(sidebarCheck.doneListInitiallyHidden, true);
    assert.equal(sidebarCheck.jumpedToThread, true);
    assert.equal(sidebarCheck.jumpedDetailVisible, true);
    assert.equal(sidebarCheck.jumpedDetailHasTask, true);
    assert.equal(sidebarCheck.menuVisible, true);
    assert.equal(sidebarCheck.renamePreserved, true);
    assert.equal(sidebarCheck.scrollPreserved, true);

    // 7g. Verify Sidebar Delete Flow across 3 Scenarios: Cancel, Success (after backend confirms), Backend Failure (preserve state + error + task refresh)
    const deleteFlowCheck = await cdp.eval(`(async () => {
      const nav = document.getElementById('threads');
      const draftBox = document.getElementById('draft');
      const backdrop = document.getElementById('confirm-dialog-backdrop');
      const descEl = document.getElementById('confirm-dialog-desc');
      const warnEl = document.getElementById('confirm-dialog-warning');
      const cancelBtn = document.getElementById('confirm-dialog-cancel');
      const confirmBtn = document.getElementById('confirm-dialog-confirm');
      const errBanner = document.getElementById('sidebar-error');
      const errText = document.getElementById('sidebar-error-text');

      const findEntry = title => [...nav.querySelectorAll('.thread-entry')].find(e => e.querySelector('.thread-title')?.textContent?.includes(title));
      const getGroupPos = id => {
        for (const grp of nav.querySelectorAll('.thread-group')) {
          const entries = [...grp.querySelectorAll('.thread-entry')];
          const idx = entries.findIndex(e => e.dataset.threadId === id);
          if (idx >= 0) return { group: grp.dataset.group, index: idx };
        }
        return null;
      };
      const waitFor = async (fn, tries = 40) => {
        for (let i = 0; i < tries; i++) {
          const val = await fn();
          if (val) return val;
          await new Promise(r => setTimeout(r, 80));
        }
        return null;
      };
      const openDeleteModalFor = async entry => {
        entry.querySelector('.thread-menu-btn').click();
        await new Promise(r => setTimeout(r, 30));
        const delBtn = [...document.querySelectorAll('#thread-action-menu .thread-menu-item')].find(b => b.textContent.includes('删除'));
        delBtn.click();
        await new Promise(r => setTimeout(r, 40));
      };

      // Constrain sidebar height to exercise real scroll preservation
      nav.style.maxHeight = '140px';
      await new Promise(r => setTimeout(r, 40));

      // --- Scenario 1: 取消删除 ---
      const activeKeepTitle = 'E2E 删除当前选中会话';
      const activeKeepEntry = findEntry(activeKeepTitle);
      activeKeepEntry.querySelector('.thread-item').click();
      await new Promise(r => setTimeout(r, 60));
      const activeIdBeforeCancel = active;
      draftBox.value = '草稿保留检查_cancel';
      draftBox.dispatchEvent(new Event('input'));

      const delRunEntry = findEntry('E2E 待删进行中会话');
      const delRunId = delRunEntry.dataset.threadId;
      delRunEntry.querySelector('.thread-expand-btn').click();
      await new Promise(r => setTimeout(r, 40));
      nav.scrollTop = 55;
      await new Promise(r => setTimeout(r, 30));

      await openDeleteModalFor(delRunEntry);
      const cancelDialogShownTitle = descEl.textContent.includes('E2E 待删进行中会话');
      const cancelDialogWarnsRunning = !warnEl.classList.contains('hidden') &&
        warnEl.textContent.includes('正在执行') &&
        warnEl.textContent.includes('尝试停止');

      cancelBtn.click();
      await new Promise(r => setTimeout(r, 50));
      const cancelClosed = backdrop.classList.contains('hidden');

      // Also verify Escape cancels cleanly
      await openDeleteModalFor(delRunEntry);
      const escapeReopened = !backdrop.classList.contains('hidden');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 50));
      const escapeClosed = backdrop.classList.contains('hidden');

      const expandedStoredAfterCancel = JSON.parse(localStorage.getItem('super-agent.expandedThreads.v1') || '[]');
      const cancelRunFromBackend = await window.desktop.getRun(
        drafts.find(d => d.id === delRunId).runId,
      );
      const scenario1 = {
        cancelDialogShownTitle,
        cancelDialogWarnsRunning,
        cancelClosed,
        escapeReopened,
        escapeClosed,
        stillInDom: Boolean(findEntry('E2E 待删进行中会话')),
        expandPreservedDom: findEntry('E2E 待删进行中会话')?.querySelector('.thread-expand-btn')?.getAttribute('aria-expanded') === 'true',
        expandPreservedStorage: expandedStoredAfterCancel.includes(delRunId),
        activeUnchanged: active === activeIdBeforeCancel,
        draftUnchanged: draftBox.value === '草稿保留检查_cancel',
        scrollUnchanged: Math.abs(nav.scrollTop - 55) <= 2,
        taskStillRunning: cancelRunFromBackend.tasks.some(t => t.state === 'RUNNING'),
      };

      // --- Scenario 2: 删除成功 ---
      await openDeleteModalFor(findEntry('E2E 待删进行中会话'));
      confirmBtn.click();
      const deletedFromDom = await waitFor(() => !findEntry('E2E 待删进行中会话') && backdrop.classList.contains('hidden'));
      const histAfterDelRun = await window.desktop.history();
      const expandedStoredAfterDel = JSON.parse(localStorage.getItem('super-agent.expandedThreads.v1') || '[]');

      // Also verify deleting the CURRENTLY ACTIVE thread switches cleanly
      const activeDelEntry = findEntry('E2E 删除当前选中会话');
      const activeDelId = activeDelEntry.dataset.threadId;
      activeDelEntry.querySelector('.thread-item').click();
      await new Promise(r => setTimeout(r, 60));
      await openDeleteModalFor(findEntry('E2E 删除当前选中会话'));
      const activeModalHidesWarning = warnEl.classList.contains('hidden');
      confirmBtn.click();
      const activeDeletedAndSwitched = await waitFor(() => !findEntry('E2E 删除当前选中会话') && active !== activeDelId);
      const histAfterDelActive = await window.desktop.history();

      const scenario2 = {
        deletedFromDom: Boolean(deletedFromDom),
        deletedExpandCleared: !expandedStoredAfterDel.includes(delRunId),
        deletedFromSqlite: !histAfterDelRun.some(h => h.id === delRunId),
        activeModalHidesWarning,
        activeDeletedAndSwitched: Boolean(activeDeletedAndSwitched),
        activeSwitchedToValidDraft: Boolean(active && drafts.some(d => d.id === active)),
        activeDeletedFromSqlite: !histAfterDelActive.some(h => h.id === activeDelId),
      };

      // --- Scenario 3a: 后端删除失败（带运行中任务 -> 保留状态/选区/草稿/滚动 + 显示错误 + 刷新任务状态）---
      const uxDraftBtn = [...nav.querySelectorAll('.thread-item')].find(b => b.textContent.includes('E2E 同工作区多提交推进隔离'));
      uxDraftBtn.click();
      await new Promise(r => setTimeout(r, 80));
      const activeBeforeFailRun = active;
      draftBox.value = '删除失败后草稿必须保留';
      draftBox.dispatchEvent(new Event('input'));

      const failRunEntry = findEntry('E2E 删除失败运行中会话');
      const failRunId = failRunEntry.dataset.threadId;
      failRunEntry.querySelector('.thread-expand-btn').click();
      await new Promise(r => setTimeout(r, 40));
      nav.scrollTop = 64;
      await new Promise(r => setTimeout(r, 40));

      await openDeleteModalFor(failRunEntry);
      const failRunWarnsActive = !warnEl.classList.contains('hidden') && warnEl.textContent.includes('正在执行');
      confirmBtn.click();

      const errShownRun = await waitFor(() => !errBanner.classList.contains('hidden') && errText.textContent.includes('磁盘写保护'));
      await new Promise(r => setTimeout(r, 200));
      const failRunDraftObj = drafts.find(d => d.id === failRunId);
      const expandedAfterFailRun = JSON.parse(localStorage.getItem('super-agent.expandedThreads.v1') || '[]');
      const scenario3a = {
        failRunWarnsActive,
        errShownRun: Boolean(errShownRun),
        errContainsTitle: errText.textContent.includes('E2E 删除失败运行中会话'),
        errContainsSpecificReason: errText.textContent.includes('磁盘写保护：无法删除该会话'),
        errStripsIpcPrefix: !errText.textContent.includes('Error invoking remote method'),
        stillInDom: Boolean(findEntry('E2E 删除失败运行中会话')),
        expandPreservedStorage: expandedAfterFailRun.includes(failRunId),
        expandPreservedDom: findEntry('E2E 删除失败运行中会话')?.querySelector('.thread-expand-btn')?.getAttribute('aria-expanded') === 'true',
        activeUnchanged: active === activeBeforeFailRun,
        draftPreserved: draftBox.value === '删除失败后草稿必须保留',
        scrollPreserved: Math.abs(nav.scrollTop - 64) <= 2,
        tasksRefreshedToInterruptedAndCancelled: Boolean(
          failRunDraftObj?.plan?.some(t => t.state === 'INTERRUPTED') &&
          failRunDraftObj?.plan?.some(t => t.state === 'CANCELLED')
        ),
        subtasksDomRefreshed: Boolean(
          findEntry('E2E 删除失败运行中会话')?.textContent?.includes('中断待核查') ||
          findEntry('E2E 删除失败运行中会话')?.textContent?.includes('已中断')
        ),
      };

      // Dismiss banner cleanly and test Scenario 3b: Idle conversation backend delete failure (strict group + index + scroll preservation)
      document.getElementById('sidebar-error-dismiss').click();
      await new Promise(r => setTimeout(r, 30));

      const failIdleEntry = findEntry('E2E 删除失败普通会话');
      const failIdleId = failIdleEntry.dataset.threadId;
      const idlePosBefore = getGroupPos(failIdleId);
      nav.scrollTop = 78;
      await new Promise(r => setTimeout(r, 40));
      draftBox.value = '普通会话失败保留草稿';
      draftBox.dispatchEvent(new Event('input'));

      await openDeleteModalFor(failIdleEntry);
      confirmBtn.click();
      const errShownIdle = await waitFor(() => !errBanner.classList.contains('hidden') && errText.textContent.includes('存储锁定'));
      await new Promise(r => setTimeout(r, 150));
      const idlePosAfter = getGroupPos(failIdleId);

      const scenario3b = {
        errShownIdle: Boolean(errShownIdle),
        errContainsReason: errText.textContent.includes('存储锁定：删除被拒绝'),
        activeUnchanged: active === activeBeforeFailRun,
        draftPreserved: draftBox.value === '普通会话失败保留草稿',
        scrollPreserved: Math.abs(nav.scrollTop - 78) <= 2,
        listPositionUnchanged: Boolean(idlePosBefore && idlePosAfter && idlePosBefore.group === idlePosAfter.group && idlePosBefore.index === idlePosAfter.index),
      };

      document.getElementById('sidebar-error-dismiss').click();
      nav.style.maxHeight = '';

      return { scenario1, scenario2, scenario3a, scenario3b };
    })()`);

    assert.equal(deleteFlowCheck.scenario1.cancelDialogShownTitle, true);
    assert.equal(deleteFlowCheck.scenario1.cancelDialogWarnsRunning, true);
    assert.equal(deleteFlowCheck.scenario1.cancelClosed, true);
    assert.equal(deleteFlowCheck.scenario1.escapeReopened, true);
    assert.equal(deleteFlowCheck.scenario1.escapeClosed, true);
    assert.equal(deleteFlowCheck.scenario1.stillInDom, true);
    assert.equal(deleteFlowCheck.scenario1.expandPreservedDom, true);
    assert.equal(deleteFlowCheck.scenario1.expandPreservedStorage, true);
    assert.equal(deleteFlowCheck.scenario1.activeUnchanged, true);
    assert.equal(deleteFlowCheck.scenario1.draftUnchanged, true);
    assert.equal(deleteFlowCheck.scenario1.scrollUnchanged, true);
    assert.equal(deleteFlowCheck.scenario1.taskStillRunning, true);

    assert.equal(deleteFlowCheck.scenario2.deletedFromDom, true);
    assert.equal(deleteFlowCheck.scenario2.deletedExpandCleared, true);
    assert.equal(deleteFlowCheck.scenario2.deletedFromSqlite, true);
    assert.equal(deleteFlowCheck.scenario2.activeModalHidesWarning, true);
    assert.equal(deleteFlowCheck.scenario2.activeDeletedAndSwitched, true);
    assert.equal(deleteFlowCheck.scenario2.activeSwitchedToValidDraft, true);
    assert.equal(deleteFlowCheck.scenario2.activeDeletedFromSqlite, true);

    assert.equal(deleteFlowCheck.scenario3a.failRunWarnsActive, true);
    assert.equal(deleteFlowCheck.scenario3a.errShownRun, true);
    assert.equal(deleteFlowCheck.scenario3a.errContainsTitle, true);
    assert.equal(deleteFlowCheck.scenario3a.errContainsSpecificReason, true);
    assert.equal(deleteFlowCheck.scenario3a.errStripsIpcPrefix, true);
    assert.equal(deleteFlowCheck.scenario3a.stillInDom, true);
    assert.equal(deleteFlowCheck.scenario3a.expandPreservedStorage, true);
    assert.equal(deleteFlowCheck.scenario3a.expandPreservedDom, true);
    assert.equal(deleteFlowCheck.scenario3a.activeUnchanged, true);
    assert.equal(deleteFlowCheck.scenario3a.draftPreserved, true);
    assert.equal(deleteFlowCheck.scenario3a.scrollPreserved, true);
    assert.equal(deleteFlowCheck.scenario3a.tasksRefreshedToInterruptedAndCancelled, true);
    assert.equal(deleteFlowCheck.scenario3a.subtasksDomRefreshed, true);

    assert.equal(deleteFlowCheck.scenario3b.errShownIdle, true);
    assert.equal(deleteFlowCheck.scenario3b.errContainsReason, true);
    assert.equal(deleteFlowCheck.scenario3b.activeUnchanged, true);
    assert.equal(deleteFlowCheck.scenario3b.draftPreserved, true);
    assert.equal(deleteFlowCheck.scenario3b.scrollPreserved, true);
    assert.equal(deleteFlowCheck.scenario3b.listPositionUnchanged, true);

    // 8. Assert ZERO uncaught exceptions and ZERO console errors throughout entire E2E session
    assert.deepEqual(cdp.exceptions, [], `Unexpected page exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    cdp?.close();
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch {}
    await rm(userDataDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  }
});

test('Real Electron Plugin Lifecycle E2E: discovery, settings, A/B handoff, SKILL.md pack, timeout, incompatible/duplicate, restart & disable persistence', async () => {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-plugin-data-'));
  const projectDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-plugin-proj-'));
  await writeFile(path.join(projectDir, 'README.md'), '# Plugin E2E Project\n');
  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({
    name: 'plugin-e2e-proj',
    scripts: { test: 'node -e "console.log(\'PLUGIN_E2E_OK\')"' },
  }));

  // Seed test project plugins (incompatible version, duplicate ID, and slow timeout)
  const pluginsRoot = path.join(projectDir, '.super-agent', 'plugins');
  await mkdir(path.join(pluginsRoot, 'bad-manifest-ver'), { recursive: true });
  await writeFile(path.join(pluginsRoot, 'bad-manifest-ver', 'plugin.json'), JSON.stringify({
    manifestVersion: 99,
    id: 'bad-manifest-ver',
    name: '高版本不兼容插件',
    version: '1.0.0',
    capabilities: ['conversation:read'],
    entry: './index.mjs',
    commands: [{ id: 'nope', title: 'Nope', entryPoints: ['slash'] }],
  }));
  await writeFile(path.join(pluginsRoot, 'bad-manifest-ver', 'index.mjs'), 'export async function executeCommand(){ return { markdown: "x" }; }');

  for (const [dirName, ver] of [['dup-a', '1.0.0'], ['dup-b', '1.0.1']]) {
    const dir = path.join(pluginsRoot, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'plugin.json'), JSON.stringify({
      manifestVersion: 1,
      id: 'dup-demo',
      name: '重复演示插件',
      version: ver,
      capabilities: ['conversation:read'],
      entry: './index.mjs',
      commands: [{ id: 'ping', title: 'Ping', entryPoints: ['slash'] }],
    }));
    await writeFile(path.join(dir, 'index.mjs'), 'export async function executeCommand(){ return { markdown: "ok" }; }');
  }

  await mkdir(path.join(pluginsRoot, 'slow-timeout'), { recursive: true });
  await writeFile(path.join(pluginsRoot, 'slow-timeout', 'plugin.json'), JSON.stringify({
    manifestVersion: 1,
    id: 'slow-timeout',
    name: '超时隔离验证插件',
    version: '1.0.0',
    timeoutMs: 600,
    capabilities: ['conversation:read'],
    entry: './index.mjs',
    commands: [{ id: 'slow', title: '触发超时测试', slash: 'slow', entryPoints: ['slash'] }],
  }));
  await writeFile(path.join(pluginsRoot, 'slow-timeout', 'index.mjs'), 'export async function executeCommand(){ await new Promise(r => setTimeout(r, 15000)); return { markdown: "never" }; }');

  // Seed Conversation A and Conversation B with distinct goals, tasks, approvals & commits
  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const nowIso = new Date().toISOString();

  const convA = randomUUID();
  const reqA = randomUUID();
  seedStore.reserve(reqA, convA, 'E2E 会话 A — 认证重构', ['codex']);
  const tasksA = seedStore.record(
    'E2E 会话 A — 认证重构',
    [
      { id: 'auth-exec', agentId: 'codex', roleName: '安全工程师', kind: 'execute', mode: 'workspace-write', objective: '实现会话密钥轮换', acceptance: '通过', dependsOn: [] },
      { id: 'auth-merge', agentId: 'super-agent', kind: 'merge', mode: 'read-only', objective: '合并认证重构分支', acceptance: '人工审批', dependsOn: ['auth-exec'] },
    ],
    reqA,
    { conversation: convA },
  );
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', updated=? WHERE id=?`).run(nowIso, tasksA[0].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', updated=? WHERE id=?`).run(nowIso, tasksA[1].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='WAITING_APPROVAL' WHERE id=?`).run(tasksA[0].runId);
  seedStore.recordWorkspace({
    runId: tasksA[0].runId,
    taskId: tasksA[0].taskId,
    projectRoot: projectDir,
    rootPath: path.join(projectDir, '.wt-auth-a'),
    branch: 'feat/auth-only-a',
    baseCommit: '0000000000000000',
    headCommit: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
    status: 'INTEGRATED',
    diffSummary: 'AUTH_DIFF_A',
  });
  seedStore.createApproval({
    runId: tasksA[0].runId,
    taskId: tasksA[1].taskId,
    kind: 'git_merge',
    title: '批准合并认证分支',
    description: '将 feat/auth-only-a 合并到 main',
    payload: { targetBranch: 'main', integrationBranch: 'feat/auth-only-a', expectedHeadCommit: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111' },
  });

  const convB = randomUUID();
  const reqB = randomUUID();
  seedStore.reserve(reqB, convB, 'E2E 会话 B — 支付退款修复', ['codex']);
  const tasksB = seedStore.record(
    'E2E 会话 B — 支付退款修复',
    [
      { id: 'refund-exec', agentId: 'codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '修复重复退款竞态', acceptance: '全部通过', dependsOn: [] },
      { id: 'refund-merge', agentId: 'super-agent', kind: 'merge', mode: 'read-only', objective: '合并支付退款修复分支', acceptance: '人工审批', dependsOn: ['refund-exec'] },
    ],
    reqB,
    { conversation: convB },
  );
  seedStore.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', updated=? WHERE id=?`).run(nowIso, tasksB[0].taskId);
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', updated=? WHERE id=?`).run(nowIso, tasksB[1].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='WAITING_APPROVAL' WHERE id=?`).run(tasksB[0].runId);
  seedStore.recordWorkspace({
    runId: tasksB[0].runId,
    taskId: tasksB[0].taskId,
    projectRoot: projectDir,
    rootPath: path.join(projectDir, '.wt-refund-b'),
    branch: 'feat/refund-fix-b',
    baseCommit: '0000000000000000',
    headCommit: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
    status: 'INTEGRATED',
    diffSummary: 'REFUND_DIFF_B',
  });
  seedStore.createApproval({
    runId: tasksB[0].runId,
    taskId: tasksB[1].taskId,
    kind: 'git_merge',
    title: '批准合并支付退款分支',
    description: '将 feat/refund-fix-b 合并到 main',
    payload: { targetBranch: 'main', integrationBranch: 'feat/refund-fix-b', expectedHeadCommit: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222' },
  });
  seedStore.db.close();

  const launchElectron = async () => {
    const port = await getFreePort();
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.SUPER_AGENT_E2E = '1';
    env.SUPER_AGENT_USER_DATA = userDataDir;
    env.SUPER_AGENT_PROJECT_ROOT = projectDir;

    const proc = spawn(electronBin, [`--remote-debugging-port=${port}`, repoRoot], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const target = await waitForPageTarget(port);
    const client = new CdpClient(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    const ready = await client.eval(`(async () => {
      for (let i = 0; i < 100; i++) {
        if (
          document.readyState === 'complete' &&
          typeof window.renderSafeMarkdown === 'function' &&
          typeof window.desktop?.listPlugins === 'function' &&
          document.querySelectorAll('#threads .thread-row').length >= 2 &&
          installedPlugins.length > 0 &&
          typeof lastPluginSnapshotRevision === 'number' &&
          lastPluginSnapshotRevision > 0
        ) {
          return true;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(ready, true, 'Electron boot did not finish loading plugins');
    return { proc, client };
  };

  const stopElectron = async (proc, client) => {
    client?.close();
    if (!proc) return;
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      proc.once('exit', finish);
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        finish();
      }, 4000);
    });
  };

  let boot1 = null;
  let boot2 = null;
  try {
    // ===== BOOT 1: Discover, Inspect Settings, Enable, Execute B from A, SKILL.md pack, Timeout Isolation =====
    boot1 = await launchElectron();
    const res1 = await boot1.client.eval(`(async () => {
      const convAId = ${JSON.stringify(convA)};
      const convBId = ${JSON.stringify(convB)};
      const waitFor = async (fn, tries = 80, label = 'condition') => {
        for (let i = 0; i < tries; i++) {
          const val = await fn();
          if (val) return val;
          await new Promise(r => setTimeout(r, 50));
        }
        return null;
      };
      const mustWaitFor = async (fn, label, tries = 80) => {
        const res = await waitFor(fn, tries, label);
        if (!res) {
          throw new Error(\`Timed out waiting for \${label} (rev=\${lastPluginSnapshotRevision}, cmds=\${JSON.stringify(enabledPluginCommands.map(c => c.pluginId + ':' + c.commandId))}, menuHidden=\${document.getElementById('thread-action-menu')?.classList.contains('hidden')}, menuThread=\${document.getElementById('thread-action-menu')?.dataset?.threadId})\`);
        }
        return res;
      };
      const openPluginsSettings = async () => {
        document.getElementById('open-settings').click();
        await mustWaitFor(() => !document.getElementById('view-settings').classList.contains('hidden'), 'settings view visible');
        document.querySelector('.settings-nav-item[data-section="plugins"]').click();
        await mustWaitFor(
          () => !document.getElementById('set-sec-plugins').classList.contains('hidden')
            && document.querySelectorAll('#settings-plugins-list .plugin-card').length >= 4,
          'plugins settings cards rendered',
        );
      };
      const closeSettingsToWorkspace = async () => {
        document.getElementById('settings-back').click();
        await mustWaitFor(() => !document.getElementById('view-workspace').classList.contains('hidden'), 'workspace view visible');
      };
      const setPluginToggle = async (id, wantEnabled, extraReady = () => true) => {
        const card = [...document.querySelectorAll('#settings-plugins-list .plugin-card')].find(
          c => c.dataset.pluginId === id && c.dataset.pluginStatus !== 'duplicate',
        );
        if (!card) throw new Error('Plugin card not found: ' + id);
        card.querySelector('input[type="checkbox"]').click();
        await mustWaitFor(() => {
          const updated = [...document.querySelectorAll('#settings-plugins-list .plugin-card')].find(
            c => c.dataset.pluginId === id && c.dataset.pluginStatus !== 'duplicate',
          );
          const inp = updated?.querySelector('input[type="checkbox"]');
          const pluginRec = installedPlugins.find(p => p.id === id && p.status !== 'duplicate');
          return (
            updated
            && updated.dataset.pluginPending === 'false'
            && updated.dataset.pluginStatus === (wantEnabled ? 'enabled' : 'disabled')
            && inp
            && inp.disabled === false
            && inp.checked === wantEnabled
            && Boolean(pluginRec?.enabled) === wantEnabled
            && extraReady()
          );
        }, \`toggle \${id} -> \${wantEnabled}\`);
      };
      const openSlashAndWait = async (pred, label) => {
        const pop = document.getElementById('slash-popover');
        if (pop.classList.contains('hidden')) {
          document.getElementById('composer-slash-btn').click();
        }
        await mustWaitFor(() => !pop.classList.contains('hidden') && pred(pop), label);
        return pop.textContent;
      };
      const closeSlashAndWait = async () => {
        const pop = document.getElementById('slash-popover');
        if (!pop.classList.contains('hidden')) {
          document.getElementById('draft').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await mustWaitFor(() => pop.classList.contains('hidden'), 'slash popover hidden');
        }
      };
      const openThreadMenuAndWait = async (convId, pred, label) => {
        const entry = document.querySelector(\`#threads .thread-entry[data-thread-id="\${convId}"]\`);
        if (!entry) throw new Error('Thread entry not found: ' + convId);
        const menu = document.getElementById('thread-action-menu');
        entry.querySelector('.thread-menu-btn').click();
        await mustWaitFor(() => (
          !menu.classList.contains('hidden')
          && menu.dataset.threadId === convId
          && menu.querySelectorAll('.thread-menu-item').length >= 2
          && pred(menu)
        ), label);
        return menu;
      };
      const closeThreadMenuAndWait = async () => {
        const menu = document.getElementById('thread-action-menu');
        if (!menu.classList.contains('hidden')) {
          menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await mustWaitFor(() => menu.classList.contains('hidden'), 'thread action menu hidden');
        }
      };

      // Verify entries are absent BEFORE enabling any plugin
      const slashBefore = await openSlashAndWait(
        pop => pop.querySelectorAll('.mention-option').length >= 3,
        'initial slash menu items',
      );
      await closeSlashAndWait();

      const menuBeforeEl = await openThreadMenuAndWait(
        convBId,
        menu => !menu.querySelector('.thread-menu-plugin-item'),
        'initial thread B menu without plugin items',
      );
      const threadMenuBefore = menuBeforeEl.textContent;
      await closeThreadMenuAndWait();

      // Open Settings -> Plugins tab and inspect cards
      await openPluginsSettings();

      const pluginCards = [...document.querySelectorAll('#settings-plugins-list .plugin-card')].map(c => ({
        id: c.dataset.pluginId,
        status: c.dataset.pluginStatus,
        text: c.textContent,
        toggleDisabled: Boolean(c.querySelector('input[type="checkbox"]')?.disabled),
        checked: Boolean(c.querySelector('input[type="checkbox"]')?.checked),
      }));

      // Enable conversation-handoff, release-checklist (SKILL.md-only), and slow-timeout
      await setPluginToggle(
        'conversation-handoff',
        true,
        () => enabledPluginCommands.some(c => c.pluginId === 'conversation-handoff' && c.entryPoints?.includes('thread_menu')),
      );
      await setPluginToggle(
        'release-checklist',
        true,
        () => installedSkills.some(s => s.id === 'release-checklist'),
      );
      await setPluginToggle(
        'slow-timeout',
        true,
        () => enabledPluginCommands.some(c => c.pluginId === 'slow-timeout' && c.slash === 'slow'),
      );

      await closeSettingsToWorkspace();

      // Open Conversation A, trigger '生成会话交接摘要' from Conversation B's '⋯' menu
      const entryA = document.querySelector(\`#threads .thread-entry[data-thread-id="\${convAId}"]\`);
      entryA.querySelector('.thread-item').click();
      await mustWaitFor(() => active === convAId, 'Conversation A selected');
      const activeA = active;

      const menuB = await openThreadMenuAndWait(
        convBId,
        menu => Boolean(menu.querySelector('[data-plugin-id="conversation-handoff"]')),
        'Conversation B thread menu with conversation-handoff command',
      );
      const handoffBtn = [...menuB.querySelectorAll('.thread-menu-item')].find(b => b.textContent.includes('生成会话交接摘要'));
      if (!handoffBtn) throw new Error('Expected 生成会话交接摘要 in B menu, got: ' + menuB.textContent);
      handoffBtn.click();

      const modalOpened = await waitFor(() => !document.getElementById('plugin-result-backdrop').classList.contains('hidden'), 80);
      const sidebarErrAfterB = document.getElementById('sidebar-error-text')?.textContent || '';
      const modalTitle = document.getElementById('plugin-result-title').textContent;
      const modalMeta = document.getElementById('plugin-result-meta').textContent;
      const modalBody = document.getElementById('plugin-result-body').textContent;
      const activeStayedOnA = active === activeA;
      document.getElementById('plugin-result-close').click();
      await mustWaitFor(() => document.getElementById('plugin-result-backdrop').classList.contains('hidden'), 'plugin result modal closed');

      // Check '/' menu now exposes both /handoff AND SKILL.md-only /release-checklist
      const slashAfterEnable = await openSlashAndWait(
        pop => pop.textContent.includes('/handoff') && pop.textContent.includes('/release-checklist'),
        'slash popover exposes /handoff and /release-checklist',
      );

      // Trigger /handoff from '/' menu directly inside Conversation A
      const slashHandoffItem = [...document.querySelectorAll('#slash-popover .mention-option')].find(b => b.textContent.includes('/handoff'));
      slashHandoffItem.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      const aTimelineHasHandoff = await waitFor(() => {
        const txt = document.getElementById('conversation-turns').textContent;
        return txt.includes('插件 · 会话交接') && txt.includes('aaaa1111aaaa1111');
      }, 80);

      // Trigger slow-timeout via '/' menu -> must timeout safely, record lastError, and NOT break chat or handoff
      await openSlashAndWait(
        pop => pop.textContent.includes('/slow'),
        'slash popover exposes /slow',
      );
      const slashSlowItem = [...document.querySelectorAll('#slash-popover .mention-option')].find(b => b.textContent.includes('/slow'));
      slashSlowItem.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      const timeoutErrorShown = await waitFor(() => {
        const fb = document.getElementById('direct-feedback')?.textContent || '';
        const err = drafts.find(d => d.id === activeA)?.error || '';
        return err.includes('超时') || fb.includes('超时');
      }, 80);

      // Verify Settings displays lastError on slow-timeout while chat & handoff still work
      await openPluginsSettings();
      const slowErrEl = await mustWaitFor(() => {
        const card = [...document.querySelectorAll('#settings-plugins-list .plugin-card')].find(c => c.dataset.pluginId === 'slow-timeout');
        const box = card?.querySelector('.plugin-error-box');
        return box && box.textContent.includes('超时') ? box : null;
      }, 'slow-timeout error box rendered');
      const slowCardError = slowErrEl.textContent || '';
      await closeSettingsToWorkspace();

      // Verify composer typing + switching still work seamlessly after timeout
      document.getElementById('draft').value = '超时隔离后输入仍正常';
      document.getElementById('draft').dispatchEvent(new Event('input'));
      const chatStillResponsive = document.getElementById('draft').value === '超时隔离后输入仍正常';

      return {
        slashBeforeHasHandoff: slashBefore.includes('/handoff') || slashBefore.includes('/release-checklist'),
        threadMenuBeforeHasHandoff: threadMenuBefore.includes('生成会话交接摘要'),
        pluginCards,
        modalOpened: Boolean(modalOpened),
        sidebarErrAfterB,
        modalTitle,
        modalMeta,
        modalBody,
        activeStayedOnA,
        slashAfterEnable,
        aTimelineHasHandoff: Boolean(aTimelineHasHandoff),
        timeoutErrorShown: Boolean(timeoutErrorShown),
        slowCardError,
        chatStillResponsive,
      };
    })()`);

    assert.equal(res1.slashBeforeHasHandoff, false);
    assert.equal(res1.threadMenuBeforeHasHandoff, false);

    const badCard = res1.pluginCards.find(c => c.id === 'bad-manifest-ver');
    assert.equal(badCard?.status, 'incompatible');
    assert.equal(badCard?.toggleDisabled, true);
    assert.match(badCard?.text || '', /manifestVersion=99/);

    const dupCards = res1.pluginCards.filter(c => c.id === 'dup-demo');
    assert.equal(dupCards.length, 2);
    assert.equal(dupCards.some(c => c.status === 'duplicate' && c.toggleDisabled && c.text.includes('重复插件 ID')), true);

    const handoffCard = res1.pluginCards.find(c => c.id === 'conversation-handoff');
    assert.ok(handoffCard);
    assert.match(handoffCard.text, /v1\.0\.0/);
    assert.match(handoffCard.text, /来源路径/);
    assert.match(handoffCard.text, /读取会话内容/);
    assert.match(handoffCard.text, /写入会话结果消息/);

    assert.equal(res1.modalOpened, true, `Plugin result modal did not open; sidebarErr="${res1.sidebarErrAfterB}"`);
    assert.equal(res1.activeStayedOnA, true, 'Triggering B thread menu must NOT hijack active A selection before opening result');
    assert.match(res1.modalMeta, /E2E 会话 B/);
    assert.match(res1.modalBody, /支付退款修复/);
    assert.match(res1.modalBody, /修复重复退款竞态/);
    assert.match(res1.modalBody, /批准合并支付退款分支/);
    assert.match(res1.modalBody, /bbbb2222bbbb2222/);
    assert.doesNotMatch(res1.modalBody, /认证重构|会话密钥轮换|批准合并认证分支|aaaa1111/);

    assert.match(res1.slashAfterEnable, /\/handoff/);
    assert.match(res1.slashAfterEnable, /\/release-checklist/);
    assert.equal(res1.aTimelineHasHandoff, true);
    assert.equal(res1.timeoutErrorShown, true);
    assert.match(res1.slowCardError, /超时/);
    assert.equal(res1.chatStillResponsive, true);

    assert.deepEqual(boot1.client.exceptions, [], `Boot1 exceptions: ${boot1.client.exceptions.join('; ')}`);
    assert.deepEqual(boot1.client.consoleErrors, [], `Boot1 consoleErrors: ${boot1.client.consoleErrors.join('; ')}`);

    await stopElectron(boot1.proc, boot1.client);
    boot1 = null;

    // ===== BOOT 2: Real Electron Restart -> Restore Enabled State -> Disable & Verify Entry Removal + Readable History =====
    boot2 = await launchElectron();
    const res2 = await boot2.client.eval(`(async () => {
      const convBId = ${JSON.stringify(convB)};
      const waitFor = async (fn, tries = 80) => {
        for (let i = 0; i < tries; i++) {
          const val = await fn();
          if (val) return val;
          await new Promise(r => setTimeout(r, 50));
        }
        return null;
      };
      const mustWaitFor = async (fn, label, tries = 80) => {
        const res = await waitFor(fn, tries);
        if (!res) throw new Error('Timed out waiting for ' + label);
        return res;
      };

      const restoredHandoff = installedPlugins.find(p => p.id === 'conversation-handoff')?.enabled === true;
      const restoredSkill = installedPlugins.find(p => p.id === 'release-checklist')?.enabled === true;
      const restoredSlowErr = installedPlugins.find(p => p.id === 'slow-timeout')?.lastError || '';

      // Entries must still be available immediately after restart
      const slashPop = document.getElementById('slash-popover');
      document.getElementById('composer-slash-btn').click();
      await mustWaitFor(
        () => !slashPop.classList.contains('hidden')
          && slashPop.textContent.includes('/handoff')
          && slashPop.textContent.includes('/release-checklist'),
        'slash popover restored after restart',
      );
      const slashAfterRestart = slashPop.textContent;
      document.getElementById('draft').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await mustWaitFor(() => slashPop.classList.contains('hidden'), 'slash popover closed');

      // Now disable conversation-handoff and release-checklist in Settings
      document.getElementById('open-settings').click();
      await mustWaitFor(() => !document.getElementById('view-settings').classList.contains('hidden'), 'settings view visible');
      document.querySelector('.settings-nav-item[data-section="plugins"]').click();
      await mustWaitFor(
        () => !document.getElementById('set-sec-plugins').classList.contains('hidden')
          && document.querySelectorAll('#settings-plugins-list .plugin-card').length >= 4,
        'plugins settings cards rendered',
      );

      const disablePlugin = async (id, extraReady = () => true) => {
        const card = [...document.querySelectorAll('#settings-plugins-list .plugin-card')].find(
          c => c.dataset.pluginId === id && c.dataset.pluginStatus !== 'duplicate',
        );
        if (!card) throw new Error('Plugin card not found: ' + id);
        card.querySelector('input[type="checkbox"]').click();
        await mustWaitFor(() => {
          const updated = [...document.querySelectorAll('#settings-plugins-list .plugin-card')].find(
            c => c.dataset.pluginId === id && c.dataset.pluginStatus !== 'duplicate',
          );
          const inp = updated?.querySelector('input[type="checkbox"]');
          const pluginRec = installedPlugins.find(p => p.id === id && p.status !== 'duplicate');
          return (
            updated
            && updated.dataset.pluginPending === 'false'
            && updated.dataset.pluginStatus === 'disabled'
            && inp
            && inp.disabled === false
            && inp.checked === false
            && pluginRec?.enabled === false
            && extraReady()
          );
        }, \`disable \${id}\`);
      };
      await disablePlugin('conversation-handoff', () => !enabledPluginCommands.some(c => c.pluginId === 'conversation-handoff'));
      await disablePlugin('release-checklist', () => !installedSkills.some(s => s.id === 'release-checklist'));
      document.getElementById('settings-back').click();
      await mustWaitFor(() => !document.getElementById('view-workspace').classList.contains('hidden'), 'workspace view visible');

      // Verify entries immediately disappeared from '/' menu and B's '⋯' menu
      document.getElementById('composer-slash-btn').click();
      await mustWaitFor(
        () => !slashPop.classList.contains('hidden') && slashPop.querySelectorAll('.mention-option').length >= 3,
        'slash popover reopened after disable',
      );
      const slashAfterDisable = slashPop.textContent;
      document.getElementById('draft').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await mustWaitFor(() => slashPop.classList.contains('hidden'), 'slash popover closed');

      const entryB = document.querySelector(\`#threads .thread-entry[data-thread-id="\${convBId}"]\`);
      const threadMenu = document.getElementById('thread-action-menu');
      entryB.querySelector('.thread-menu-btn').click();
      await mustWaitFor(
        () => !threadMenu.classList.contains('hidden')
          && threadMenu.dataset.threadId === convBId
          && threadMenu.querySelectorAll('.thread-menu-item').length >= 2
          && !threadMenu.querySelector('[data-plugin-id="conversation-handoff"]'),
        'thread B menu opened without disabled handoff command',
      );
      const threadMenuAfterDisable = threadMenu.textContent;
      threadMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await mustWaitFor(() => threadMenu.classList.contains('hidden'), 'thread menu closed');

      // Switch to B and verify historical handoff result message remains 100% readable after disable
      entryB.querySelector('.thread-item').click();
      const historyReadable = await waitFor(() => {
        const turnsText = document.getElementById('conversation-turns').textContent;
        return turnsText.includes('插件 · 会话交接') && turnsText.includes('bbbb2222bbbb2222');
      });

      return {
        restoredHandoff,
        restoredSkill,
        restoredSlowErr,
        slashAfterRestart,
        slashAfterDisableHasEntries: slashAfterDisable.includes('/handoff') || slashAfterDisable.includes('/release-checklist'),
        threadMenuAfterDisableHasHandoff: threadMenuAfterDisable.includes('生成会话交接摘要'),
        historyReadable: Boolean(historyReadable),
      };
    })()`);

    assert.equal(res2.restoredHandoff, true);
    assert.equal(res2.restoredSkill, true);
    assert.match(res2.restoredSlowErr, /超时/);
    assert.match(res2.slashAfterRestart, /\/handoff/);
    assert.match(res2.slashAfterRestart, /\/release-checklist/);
    assert.equal(res2.slashAfterDisableHasEntries, false);
    assert.equal(res2.threadMenuAfterDisableHasHandoff, false);
    assert.equal(res2.historyReadable, true);

    assert.deepEqual(boot2.client.exceptions, [], `Boot2 exceptions: ${boot2.client.exceptions.join('; ')}`);
    assert.deepEqual(boot2.client.consoleErrors, [], `Boot2 consoleErrors: ${boot2.client.consoleErrors.join('; ')}`);
  } finally {
    await stopElectron(boot1?.proc, boot1?.client);
    await stopElectron(boot2?.proc, boot2?.client);
    await rm(userDataDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  }
});

test('Real Electron Task Board Plugin E2E: bundled view, A/B parallel & approval flow, live card move, swimlanes, disable while background task continues & reopen restore', { timeout: 90000 }, async () => {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-tb-data-'));
  const projectDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-tb-proj-'));
  const otherProjDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-tb-other-'));

  await writeFile(path.join(projectDir, 'README.md'), '# Task Board E2E Project\n');
  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({
    name: 'tb-e2e-proj',
    scripts: { test: 'node -e "console.log(\'TB_E2E_OK\')"' },
  }));

  // Gated ACP v1 agent script so A's 2 parallel tasks stay genuinely RUNNING in separate child processes
  // until released independently via gate1 / gate2 flag files!
  const gate1File = path.join(userDataDir, 'release-a1.flag');
  const gate2File = path.join(userDataDir, 'release-a2.flag');
  const gatedAgentScript = path.join(userDataDir, 'gated-acp-agent.mjs');
  await writeFile(gatedAgentScript, `
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';

let gatePath = '';
let toolLabel = '运行测试';
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--gate=')) gatePath = a.slice('--gate='.length);
  else if (a.startsWith('--tool=')) toolLabel = a.slice('--tool='.length);
}

const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const lines = createInterface({ input: process.stdin });

lines.on('line', async raw => {
  if (!raw.trim()) return;
  const msg = JSON.parse(raw);
  const { id, method } = msg;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentInfo: { name: 'gated-fixture', version: '1.0.0' } } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 'gated-session' } });
  } else if (method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: toolLabel,
          status: 'in_progress',
        },
      },
    });
    while (gatePath && !existsSync(gatePath)) {
      await new Promise(r => setTimeout(r, 40));
    }
    send({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          title: toolLabel,
          status: 'completed',
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'GATED_TASK_DONE:' + toolLabel },
        },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
  } else if (method === 'session/cancel') {
    if (id !== undefined) send({ id, result: null });
  } else if (id !== undefined) {
    send({ id, result: {} });
  }
});
`);

  await writeFile(path.join(userDataDir, 'providers.json'), JSON.stringify({
    customInstances: [
      {
        id: 'tb-agent-1',
        name: '并行执行者 1',
        vendor: 'TestACP',
        command: process.execPath,
        args: [gatedAgentScript, `--gate=${gate1File}`, '--tool=npm test'],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'tb-agent-2',
        name: '并行审查者 2',
        vendor: 'TestACP',
        command: process.execPath,
        args: [gatedAgentScript, `--gate=${gate2File}`, '--tool=review diff'],
        defaultMode: 'read-only',
        enabled: true,
      },
    ],
  }, null, 2), { mode: 0o600 });

  // Seed same-project Conversation A (2 parallel READY tasks) + Conversation B (1 WAITING_APPROVAL) + Other-project Conversation C
  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const nowIso = new Date().toISOString();

  const convA = randomUUID();
  const reqA = randomUUID();
  seedStore.reserve(reqA, convA, 'E2E 看板会话 A — 并行任务', ['tb-agent-1', 'tb-agent-2']);
  const tasksA = seedStore.record(
    'E2E 看板会话 A — 并行任务',
    [
      { id: 'a-exec', agentId: 'tb-agent-1', agent: '并行执行者 1', roleName: '后端工程师', kind: 'execute', mode: 'read-only', objective: 'A1 修复折扣边界并发测试', acceptance: '测试全过', dependsOn: [] },
      { id: 'a-review', agentId: 'tb-agent-2', agent: '并行审查者 2', roleName: '独立审查官', kind: 'review', mode: 'read-only', objective: 'A2 独立审查并发安全逻辑', acceptance: '审查通过', dependsOn: [] },
    ],
    reqA,
    { conversation: convA, projectRoot: projectDir },
  );
  const runA = tasksA[0].runId;

  const convB = randomUUID();
  const reqB = randomUUID();
  seedStore.reserve(reqB, convB, 'E2E 看板会话 B — 等待审批', ['tb-agent-1']);
  const tasksB = seedStore.record(
    'E2E 看板会话 B — 等待审批',
    [
      { id: 'b-merge', agentId: 'super-agent', kind: 'merge', mode: 'read-only', objective: 'B1 将 feat/board-b 合并到 main', acceptance: '人工审批', dependsOn: [] },
    ],
    reqB,
    { conversation: convB, projectRoot: projectDir },
  );
  const runB = tasksB[0].runId;
  seedStore.db.prepare(`UPDATE sa_tasks SET state='WAITING_APPROVAL', waiting_reason='等待人工批准合并到 main', updated=? WHERE id=?`).run(nowIso, tasksB[0].taskId);
  seedStore.db.prepare(`UPDATE sa_runs SET status='WAITING_APPROVAL' WHERE id=?`).run(runB);
  seedStore.recordArtifact({
    runId: runB,
    taskId: tasksB[0].taskId,
    kind: 'integration_diff',
    content: 'diff --git a/pay.js b/pay.js\n@@ -1 +1 @@\n-old\n+BOARD_B_DIFF',
    metadata: { branch: 'feat/board-b', diffSummary: '1 file changed (+1/-1)', changedFiles: ['pay.js'] },
  });
  seedStore.createApproval({
    runId: runB,
    taskId: tasksB[0].taskId,
    kind: 'git_merge',
    title: '批准合并到 main',
    description: '将 feat/board-b 合并到 main',
    payload: { targetBranch: 'main', branch: 'feat/board-b', integrationBranch: 'feat/board-b' },
  });

  // Other-project conversation that MUST NOT appear in current-project task board
  const convOther = randomUUID();
  const reqOther = randomUUID();
  seedStore.reserve(reqOther, convOther, '其他项目会话 C', ['tb-agent-1']);
  seedStore.record(
    '其他项目会话 C',
    [{ id: 'c-other', agentId: 'tb-agent-1', kind: 'execute', mode: 'read-only', objective: 'OTHER_PROJECT_HIDDEN_TASK', acceptance: 'ok', dependsOn: [] }],
    reqOther,
    { conversation: convOther, projectRoot: otherProjDir },
  );
  seedStore.db.close();

  const port = await getFreePort();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SUPER_AGENT_E2E = '1';
  env.SUPER_AGENT_USER_DATA = userDataDir;
  env.SUPER_AGENT_PROJECT_ROOT = projectDir;

  const child = spawn(electronBin, [`--remote-debugging-port=${port}`, repoRoot], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cdp = null;

  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    const ready = await cdp.eval(`(async () => {
      for (let i = 0; i < 100; i++) {
        if (
          document.readyState === 'complete' &&
          typeof window.desktop?.getTaskSnapshot === 'function' &&
          document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]') &&
          document.querySelectorAll('#threads .thread-row').length >= 2
        ) {
          return true;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(ready, true, 'Electron did not boot with bundled task-board sidebar entry');

    // Step 1: Dispatch A's 2 parallel tasks (both genuinely RUNNING in forked ACP worker processes)
    await cdp.eval(`window.desktop.dispatchParallel(${JSON.stringify(runA)})`);
    const bothRunning = await cdp.eval(`(async () => {
      for (let i = 0; i < 60; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runA)});
        if (r.tasks.every(t => t.state === 'RUNNING')) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(bothRunning, true, 'Both parallel tasks in Conversation A must enter RUNNING state');

    // Step 2: Open '任务看板' via generic left-sidebar entry, verify project scope, A's 2 tasks vs Agent Review badge, B's Human Approval, and Swimlane/Session views
    const initialBoard = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 50) => {
        for (let i = 0; i < tries; i++) {
          const v = await fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 80));
        }
        return null;
      };

      // Select Conversation A first so '当前会话' scope tests filtering to A (2 tasks)
      const threadA = [...document.querySelectorAll('#threads .thread-entry')].find(e => e.textContent.includes('E2E 看板会话 A'));
      threadA.querySelector('.thread-item').click();
      await new Promise(r => setTimeout(r, 40));

      const boardBtn = document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]');
      boardBtn.click();

      const loaded = await waitFor(() => {
        const cards = document.querySelectorAll('#view-plugin-host .tb-card');
        return cards.length === 3 ? cards : null;
      });
      if (!loaded) return { loadedCount: document.querySelectorAll('#view-plugin-host .tb-card').length };

      const cardsInfo = [...document.querySelectorAll('#view-plugin-host .tb-card')].map(c => ({
        taskId: c.dataset.taskId,
        column: c.dataset.column,
        badge: c.querySelector('.tb-badge')?.textContent || '',
        text: c.textContent,
      }));

      // Test swimlanes toggle & conversation scope filter
      document.querySelector('#view-plugin-host [data-action="toggle-swimlane"]').click();
      await new Promise(r => setTimeout(r, 40));
      const swimlaneCount = document.querySelectorAll('#view-plugin-host .tb-swimlane').length;
      document.querySelector('#view-plugin-host [data-action="toggle-swimlane"]').click();
      await new Promise(r => setTimeout(r, 40));

      document.querySelector('#view-plugin-host [data-scope="conversation"]').click();
      const convOnlyCount = await waitFor(() => {
        const len = document.querySelectorAll('#view-plugin-host .tb-card').length;
        return len === 2 ? len : null;
      }, 25);
      document.querySelector('#view-plugin-host [data-scope="project"]').click();
      await waitFor(() => document.querySelectorAll('#view-plugin-host .tb-card').length === 3);

      // Step 3: Click Conversation B's waiting-approval card on the board -> enters existing approval UI
      const bCard = document.querySelector('#view-plugin-host .tb-card[data-task-id="${tasksB[0].taskId}"]');
      bCard.click();
      const approvalVisible = await waitFor(() => {
        const wsVisible = !document.getElementById('view-workspace').classList.contains('hidden');
        const row = document.querySelector('#exec-approval-rows .exec-approval-row');
        return wsVisible && row && row.textContent.includes('feat/board-b');
      });
      const activeAtApproval = active;

      // Step 4: Return to '任务看板' -> verify A's 2 tasks are still in '执行中' and store reference to a-review DOM node
      boardBtn.click();
      const returnedReady = await waitFor(() => {
        const runCols = [...document.querySelectorAll('#view-plugin-host .tb-column[data-column="running"] .tb-card')].map(c => c.dataset.taskId);
        return runCols.includes('${tasksA[0].taskId}') && runCols.includes('${tasksA[1].taskId}');
      });

      window.__tbReviewCardBefore = document.querySelector('#view-plugin-host .tb-card[data-task-id="${tasksA[1].taskId}"]');

      return {
        loadedCount: cardsInfo.length,
        cardsInfo,
        hasOtherProjTask: document.getElementById('view-plugin-host').textContent.includes('OTHER_PROJECT_HIDDEN_TASK'),
        swimlaneCount,
        convOnlyCount,
        approvalVisible: Boolean(approvalVisible),
        activeAtApproval,
        returnedReady: Boolean(returnedReady),
      };
    })()`);

    assert.equal(initialBoard.loadedCount, 3, 'Current-project board must show exact 3 tasks (2 from A, 1 from B; C hidden)');
    assert.equal(initialBoard.hasOtherProjTask, false, 'Tasks from other projectRoot must be excluded');
    const cExec = initialBoard.cardsInfo.find(c => c.taskId === tasksA[0].taskId);
    const cRev = initialBoard.cardsInfo.find(c => c.taskId === tasksA[1].taskId);
    const cAppr = initialBoard.cardsInfo.find(c => c.taskId === tasksB[0].taskId);
    assert.equal(cExec.column, 'running');
    assert.equal(cRev.column, 'running');
    assert.equal(cRev.badge, 'Agent 审查', 'Agent review task must be clearly labeled separately from human approval');
    assert.equal(cAppr.column, 'attention');
    assert.equal(cAppr.badge, '人工审批');
    assert.match(cExec.text, /后端工程师/);
    assert.match(cExec.text, /E2E 看板会话 A/);
    assert.equal(initialBoard.swimlaneCount, 2);
    assert.equal(initialBoard.convOnlyCount, 2, 'Conversation scope must show only Conversation A tasks (2)');
    assert.equal(initialBoard.approvalVisible, true, 'Clicking waiting-approval card must enter B existing approval UI');
    assert.equal(initialBoard.activeAtApproval, convB);
    assert.equal(initialBoard.returnedReady, true, 'A tasks must remain in 执行中 upon returning to board');

    // Step 5: Complete 1st parallel task (a-exec) -> ONLY that card moves to 已完成, 2nd card keeps same DOM node, each task appears once
    await writeFile(gate1File, 'release');
    const afterOneDone = await cdp.eval(`(async () => {
      for (let i = 0; i < 300; i++) {
        const doneCard = document.querySelector('#view-plugin-host .tb-column[data-column="done"] .tb-card[data-task-id="${tasksA[0].taskId}"]');
        if (doneCard) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const allCardIds = [...document.querySelectorAll('#view-plugin-host .tb-card')].map(c => c.dataset.taskId);
      const uniqueIds = new Set(allCardIds);
      const reviewCardAfter = document.querySelector('#view-plugin-host .tb-column[data-column="running"] .tb-card[data-task-id="${tasksA[1].taskId}"]');
      const runSnap = await window.desktop.getRun(${JSON.stringify(runA)}).catch(() => null);
      return {
        a1InDone: Boolean(document.querySelector('#view-plugin-host .tb-column[data-column="done"] .tb-card[data-task-id="${tasksA[0].taskId}"]')),
        a2StillRunning: Boolean(reviewCardAfter),
        sameReviewCardDomNode: Boolean(reviewCardAfter && reviewCardAfter === window.__tbReviewCardBefore),
        totalCards: allCardIds.length,
        uniqueCount: uniqueIds.size,
        taskStates: (runSnap?.tasks || []).map(t => ({ id: t.taskId, state: t.state })),
      };
    })()`);

    assert.equal(afterOneDone.a1InDone, true, `Completed task must move to 已完成 (taskStates=${JSON.stringify(afterOneDone.taskStates)})`);
    assert.equal(afterOneDone.a2StillRunning, true, 'Unfinished task must remain in 执行中');
    assert.equal(afterOneDone.sameReviewCardDomNode, true, 'Only completed card should move; running sibling DOM node stays untouched');
    assert.equal(afterOneDone.totalCards, 3);
    assert.equal(afterOneDone.uniqueCount, 3, 'Every task must appear strictly once');

    // Step 6: Disable '任务看板' while 2nd parallel task (a-review) is STILL running in background!
    // Entry must disappear, subscriptions must cancel cleanly, AND background task must continue & finish!
    const afterDisable = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 60) => {
        for (let i = 0; i < tries; i++) {
          const v = await fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 50));
        }
        return null;
      };
      document.getElementById('open-settings').click();
      await waitFor(() => !document.getElementById('view-settings').classList.contains('hidden'));
      document.querySelector('.settings-nav-item[data-section="plugins"]').click();
      const card = await waitFor(() => (
        !document.getElementById('set-sec-plugins').classList.contains('hidden')
          ? document.querySelector('#settings-plugins-list .plugin-card[data-plugin-id="task-board"]')
          : null
      ));
      card.querySelector('input[type="checkbox"]').click();
      await waitFor(() => {
        const updated = document.querySelector('#settings-plugins-list .plugin-card[data-plugin-id="task-board"]');
        return (
          updated?.dataset.pluginPending === 'false'
          && updated?.dataset.pluginStatus === 'disabled'
          && !document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]')
        );
      });
      const runBeforeRelease2 = await window.desktop.getRun(${JSON.stringify(runA)});
      return {
        sidebarEntryGone: !document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]'),
        pluginHostMountedChildren: document.getElementById('view-plugin-host').children.length,
        subCountAfterDisable: getActivePluginViewSubscriptionCount(),
        a2StillRunningAfterDisable: runBeforeRelease2.tasks.find(t => t.taskId === '${tasksA[1].taskId}')?.state === 'RUNNING',
      };
    })()`);

    assert.equal(afterDisable.sidebarEntryGone, true, 'Disabling task-board must remove sidebar entry');
    assert.equal(afterDisable.pluginHostMountedChildren, 0, 'Disabling task-board must unmount plugin view');
    assert.equal(afterDisable.subCountAfterDisable, 0, 'Disabling task-board must cancel all task event subscriptions');
    assert.equal(afterDisable.a2StillRunningAfterDisable, true, 'Disabling plugin must NOT interrupt background tasks');

    // Now release the 2nd background ACP worker while plugin is disabled -> must finish in background!
    await writeFile(gate2File, 'release');
    const bgFinishedWhileDisabled = await cdp.eval(`(async () => {
      for (let i = 0; i < 300; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runA)});
        if (r.tasks.every(t => t.state === 'SUCCEEDED')) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(bgFinishedWhileDisabled, true, 'Background task must continue to completion even while plugin is disabled');

    // Step 7: Re-enable '任务看板' and reopen -> must recover latest backend snapshot with BOTH A tasks in 已完成
    const afterReenable = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 150) => {
        for (let i = 0; i < tries; i++) {
          const v = await fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 80));
        }
        return null;
      };
      const card = [...document.querySelectorAll('#settings-plugins-list .plugin-card')].find(c => c.dataset.pluginId === 'task-board');
      card.querySelector('input[type="checkbox"]').click();
      const entryRestored = await waitFor(() => document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]'));
      entryRestored.click();

      const restoredDone = await waitFor(() => {
        const doneIds = [...document.querySelectorAll('#view-plugin-host .tb-column[data-column="done"] .tb-card')].map(c => c.dataset.taskId);
        return doneIds.includes('${tasksA[0].taskId}') && doneIds.includes('${tasksA[1].taskId}');
      });

      const allCardIds = [...document.querySelectorAll('#view-plugin-host .tb-card')].map(c => c.dataset.taskId);
      return {
        entryRestored: Boolean(entryRestored),
        restoredDone: Boolean(restoredDone),
        totalCards: allCardIds.length,
        uniqueCards: new Set(allCardIds).size,
        subCountReenabled: getActivePluginViewSubscriptionCount(),
      };
    })()`);

    assert.equal(afterReenable.entryRestored, true);
    assert.equal(afterReenable.restoredDone, true, 'Reopening task-board must reflect both completed tasks from latest snapshot');
    assert.equal(afterReenable.totalCards, 3);
    assert.equal(afterReenable.uniqueCards, 3);
    assert.equal(afterReenable.subCountReenabled, 1);

    assert.deepEqual(cdp.exceptions, [], `Unexpected page exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    await writeFile(gate1File, 'release').catch(() => {});
    await writeFile(gate2File, 'release').catch(() => {});
    cdp?.close();
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch {}
    await rm(userDataDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
    await rm(otherProjDir, { recursive: true, force: true });
  }
});

test('Real Electron Task Board Scope & Historical Run Navigation E2E: multi-round same conversation, strict project isolation excluding unbound tasks, and clicking older run opens its task detail', { timeout: 90000 }, async () => {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-tb-scope-data-'));
  const projA = await mkdtemp(path.join(tmpdir(), 'sa-e2e-tb-scope-a-'));
  const projB = await mkdtemp(path.join(tmpdir(), 'sa-e2e-tb-scope-b-'));
  await writeFile(path.join(projA, 'README.md'), '# Project A\n');
  await writeFile(path.join(projB, 'README.md'), '# Project B\n');

  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const convA = randomUUID();
  const reqA1 = randomUUID();
  seedStore.reserve(reqA1, convA, 'E2E 项目 A 同会话两轮', ['codex']);
  const [taskA1] = seedStore.record(
    '项目 A 第一轮修复目标',
    [{ id: 'a-old-round', agentId: 'codex', roleName: '首轮工程师', kind: 'execute', mode: 'read-only', objective: 'A_OLD_ROUND_TODO 修复第一轮任务', acceptance: '第一轮验收标准_R1', dependsOn: [] }],
    reqA1,
    { conversation: convA, projectRoot: projA },
  );
  const runA1 = taskA1.runId;

  const reqA2 = randomUUID();
  seedStore.reserve(reqA2, convA, 'E2E 项目 A 同会话两轮', ['codex']);
  const [taskA2] = seedStore.record(
    '项目 A 第二轮扩展目标',
    [{ id: 'a-new-round', agentId: 'codex', roleName: '次轮工程师', kind: 'execute', mode: 'read-only', objective: 'A_NEW_ROUND_TODO 补充第二轮任务', acceptance: '第二轮验收标准_R2', dependsOn: [] }],
    reqA2,
    { conversation: convA, projectRoot: projA },
  );
  const runA2 = taskA2.runId;
  seedStore.renameConversation(convA, 'E2E 项目 A 同会话两轮');

  const convB = randomUUID();
  const reqB = randomUUID();
  seedStore.reserve(reqB, convB, 'E2E 项目 B 会话', ['codex']);
  seedStore.record(
    '项目 B 目标',
    [{ id: 'b-task', agentId: 'codex', roleName: '工程师B', kind: 'execute', mode: 'read-only', objective: 'B_OTHER_PROJECT_TODO', acceptance: 'ok', dependsOn: [] }],
    reqB,
    { conversation: convB, projectRoot: projB },
  );

  const convU = randomUUID();
  const reqU = randomUUID();
  seedStore.reserve(reqU, convU, 'E2E 未绑定项目会话', ['codex']);
  seedStore.record(
    '未绑定项目目标',
    [{ id: 'u-task', agentId: 'codex', roleName: '未绑定工程师', kind: 'execute', mode: 'read-only', objective: 'UNBOUND_PROJECT_TODO', acceptance: 'ok', dependsOn: [] }],
    reqU,
    { conversation: convU, projectRoot: null },
  );
  seedStore.db.close();

  const port = await getFreePort();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SUPER_AGENT_E2E = '1';
  env.SUPER_AGENT_USER_DATA = userDataDir;
  env.SUPER_AGENT_PROJECT_ROOT = projA;

  const child = spawn(electronBin, [`--remote-debugging-port=${port}`, repoRoot], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cdp = null;

  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    const ready = await cdp.eval(`(async () => {
      for (let i = 0; i < 100; i++) {
        if (
          document.readyState === 'complete' &&
          typeof window.desktop?.getTaskSnapshot === 'function' &&
          document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]') &&
          [...document.querySelectorAll('#threads .thread-entry')].some(e => e.textContent.includes('E2E 项目 A 同会话两轮'))
        ) {
          return true;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(ready, true, 'Electron did not boot with seeded scope fixture');

    const outcome = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 80) => {
        for (let i = 0; i < tries; i++) {
          const v = await fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 60));
        }
        return null;
      };

      // Open convA first -> starts on its latest run (runA2)
      const threadA = [...document.querySelectorAll('#threads .thread-entry')].find(e => e.textContent.includes('E2E 项目 A 同会话两轮'));
      threadA.querySelector('.thread-item').click();
      await waitFor(() => active === ${JSON.stringify(convA)});

      // Open '任务看板'
      const boardBtn = document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]');
      boardBtn.click();

      const cardsLoaded = await waitFor(() => {
        const cards = [...document.querySelectorAll('#view-plugin-host .tb-card')];
        return cards.some(c => c.dataset.taskId === ${JSON.stringify(taskA1.taskId)}) ? cards : null;
      });
      if (!cardsLoaded) return { cardCount: document.querySelectorAll('#view-plugin-host .tb-card').length };

      const boardText = document.getElementById('view-plugin-host').textContent;
      const cardsInfo = [...document.querySelectorAll('#view-plugin-host .tb-card')].map(c => ({
        taskId: c.dataset.taskId,
        runId: c.dataset.runId,
        column: c.dataset.column,
        historicalRun: c.dataset.historicalRun,
      }));

      // Click Project A's OLDER run task card -> must open workspace into THAT older run's task detail!
      const oldCard = document.querySelector('#view-plugin-host .tb-card[data-task-id="${taskA1.taskId}"]');
      oldCard.click();

      const oldDetailReady = await waitFor(() => {
        const wsVisible = !document.getElementById('view-workspace').classList.contains('hidden');
        const detailEl = document.getElementById('agent-detail');
        return wsVisible
          && detailEl?.dataset.runId === ${JSON.stringify(runA1)}
          && detailEl?.dataset.taskId === ${JSON.stringify(taskA1.taskId)}
          && detailEl.textContent.includes('A_OLD_ROUND_TODO 修复第一轮任务');
      });

      const oldSnapshot = {
        activeConv: active,
        agentTurnRunId: document.getElementById('agent-turn')?.dataset.runId || '',
        agentTurnHistorical: document.getElementById('agent-turn')?.dataset.historicalRun || '',
        bannerHidden: document.getElementById('historical-run-banner')?.classList.contains('hidden'),
        execDetailHidden: document.getElementById('exec-detail-body')?.classList.contains('hidden'),
        rosterText: document.getElementById('agents-roster')?.textContent || '',
        detailText: document.getElementById('agent-detail')?.textContent || '',
      };

      // Simulate background history + run sync while inspecting historical run -> must NOT overwrite back to runA2!
      const histRecords = await window.desktop.history();
      applyHistoryRecords(histRecords);
      await refreshActiveRun();
      const stillOnOldAfterSync = (
        document.getElementById('agent-detail')?.dataset.runId === ${JSON.stringify(runA1)}
        && document.getElementById('agent-detail')?.textContent.includes('A_OLD_ROUND_TODO 修复第一轮任务')
      );

      // Clicking '返回最新轮次' must switch back cleanly to runA2
      document.getElementById('btn-return-latest-run').click();
      const backToLatest = await waitFor(() => {
        const detailEl = document.getElementById('agent-detail');
        return detailEl?.dataset.runId === ${JSON.stringify(runA2)}
          && document.getElementById('historical-run-banner')?.classList.contains('hidden')
          && detailEl.textContent.includes('A_NEW_ROUND_TODO');
      });

      return {
        cardCount: cardsInfo.length,
        uniqueCardCount: new Set(cardsInfo.map(c => c.taskId)).size,
        cardsInfo,
        hasB: boardText.includes('B_OTHER_PROJECT_TODO'),
        hasUnbound: boardText.includes('UNBOUND_PROJECT_TODO'),
        oldDetailReady: Boolean(oldDetailReady),
        oldSnapshot,
        stillOnOldAfterSync,
        backToLatest: Boolean(backToLatest),
      };
    })()`);

    assert.equal(outcome.cardCount, 2, `Project A must show exact 2 cards (got ${outcome.cardCount})`);
    assert.equal(outcome.uniqueCardCount, 2, 'Each task must appear strictly once');
    assert.equal(outcome.hasB, false, 'Project B task must not appear in Project A board');
    assert.equal(outcome.hasUnbound, false, 'Unbound task must not appear in Project A board');
    const cOld = outcome.cardsInfo.find(c => c.taskId === taskA1.taskId);
    const cNew = outcome.cardsInfo.find(c => c.taskId === taskA2.taskId);
    assert.equal(cOld?.column, 'todo');
    assert.equal(cOld?.runId, runA1);
    assert.equal(cOld?.historicalRun, 'true');
    assert.equal(cNew?.column, 'todo');
    assert.equal(cNew?.runId, runA2);
    assert.equal(cNew?.historicalRun, 'false');

    assert.equal(outcome.oldDetailReady, true, 'Clicking A old task must open old run task detail');
    assert.equal(outcome.oldSnapshot.activeConv, convA);
    assert.equal(outcome.oldSnapshot.agentTurnRunId, runA1);
    assert.equal(outcome.oldSnapshot.agentTurnHistorical, 'true');
    assert.equal(outcome.oldSnapshot.bannerHidden, false);
    assert.equal(outcome.oldSnapshot.execDetailHidden, false);
    assert.match(outcome.oldSnapshot.rosterText, /a-old-round/);
    assert.doesNotMatch(outcome.oldSnapshot.rosterText, /a-new-round/);
    assert.match(outcome.oldSnapshot.detailText, /第一轮验收标准_R1/);
    assert.doesNotMatch(outcome.oldSnapshot.detailText, /A_NEW_ROUND_TODO/);
    assert.equal(outcome.stillOnOldAfterSync, true, 'Background sync must not clobber inspected historical run');
    assert.equal(outcome.backToLatest, true, 'Return-to-latest button must restore latest run');

    assert.deepEqual(cdp.exceptions, [], `Unexpected page exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    cdp?.close();
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch {}
    await rm(userDataDir, { recursive: true, force: true });
    await rm(projA, { recursive: true, force: true });
    await rm(projB, { recursive: true, force: true });
  }
});

test('Real Electron Queue & Steering E2E: busy queue, live steering, thread isolation, stop/resume, and stale-target guard', async () => {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-queue-data-'));
  const projectDir = await mkdtemp(path.join(tmpdir(), 'sa-e2e-queue-proj-'));
  await writeFile(path.join(projectDir, 'README.md'), '# Queue & Steer E2E\n');

  const requests = [];
  let markReq1Started;
  let markReq1Aborted;
  let markReq2Started;
  let markReq2Aborted;
  let markReq3Started;
  let releaseReq3;
  let markReq4Done;
  const req1Started = new Promise(r => { markReq1Started = r; });
  const req1Aborted = new Promise(r => { markReq1Aborted = r; });
  const req2Started = new Promise(r => { markReq2Started = r; });
  const req2Aborted = new Promise(r => { markReq2Aborted = r; });
  const req3Started = new Promise(r => { markReq3Started = r; });
  const req3Gate = new Promise(r => { releaseReq3 = r; });
  const req4Done = new Promise(r => { markReq4Done = r; });

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && String(req.url || '').includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-coord', object: 'model' }] }));
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      const idx = requests.length + 1;
      const entry = {
        index: idx,
        url: req.url,
        stream: Boolean(parsed.stream),
        messages: parsed.messages || [],
        aborted: false,
        startedAt: Date.now(),
        endedAt: null,
      };
      requests.push(entry);

      res.on('close', () => {
        if (!res.writableEnded) {
          entry.aborted = true;
          entry.endedAt = Date.now();
          if (idx === 1) markReq1Aborted?.();
          if (idx === 2) markReq2Aborted?.();
        }
      });

      const startStreaming = () => {
        if (res.headersSent || res.writableEnded) return;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        res.write(`data: ${JSON.stringify({
          id: `chatcmpl-e2e-${idx}`,
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: parsed.model || 'mock-coord',
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
        })}\n\n`);
      };

      const finishStreaming = (text) => {
        if (res.writableEnded || entry.aborted) return;
        startStreaming();
        const mkChunk = (delta, finish = null, usage = undefined) =>
          `data: ${JSON.stringify({
            id: `chatcmpl-e2e-${idx}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: parsed.model || 'mock-coord',
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(usage ? { usage } : {}),
          })}\n\n`;
        res.write(mkChunk({ content: text }));
        res.write(mkChunk({}, 'stop', { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }));
        res.write('data: [DONE]\n\n');
        res.end();
        entry.endedAt = Date.now();
      };

      if (idx === 1) {
        startStreaming();
        markReq1Started?.();
        return;
      }
      if (idx === 2) {
        startStreaming();
        markReq2Started?.();
        return;
      }
      if (idx === 3) {
        startStreaming();
        markReq3Started?.();
        void req3Gate.then(() => finishStreaming('E2E 完成：已按顺序执行「补文档」。'));
        return;
      }
      finishStreaming('E2E 完成：已按顺序执行「添加测试」。');
      if (idx === 4) markReq4Done?.();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const mockPort = server.address().port;
  const mockBaseUrl = `http://127.0.0.1:${mockPort}/v1`;

  await writeFile(path.join(userDataDir, 'supervisor.json'), JSON.stringify({
    provider: 'openai-compatible',
    model: 'mock-coord',
    baseUrl: mockBaseUrl,
    apiMode: 'chat',
    encryptedKeys: {},
    lastModelsBySource: { 'openai-compatible': 'mock-coord' },
  }));

  // Seed independent Conversation B to verify strict A/B thread isolation
  const convB = randomUUID();
  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  seedStore.upsertConversation({ id: convB, title: '独立会话 B', projectRoot: projectDir });
  seedStore.addMessage({ conversationId: convB, runId: null, role: 'user', content: '会话 B 原有消息' });
  seedStore.addMessage({ conversationId: convB, runId: null, role: 'assistant', content: '会话 B 原有回复' });
  seedStore.db.close();

  const port = await getFreePort();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SUPER_AGENT_E2E = '1';
  env.SUPER_AGENT_USER_DATA = userDataDir;
  env.SUPER_AGENT_PROJECT_ROOT = projectDir;

  const child = spawn(electronBin, [`--remote-debugging-port=${port}`, repoRoot], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cdp = null;

  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    const booted = await cdp.eval(`(async () => {
      for (let i = 0; i < 100; i++) {
        const ms = await window.desktop.modelSettings().catch(() => null);
        if (
          document.readyState === 'complete'
          && typeof window.desktop?.enqueueMessage === 'function'
          && ms?.provider === 'openai-compatible'
          && document.querySelector('#threads .thread-entry[data-thread-id="${convB}"] .thread-item')
        ) {
          return ms;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return null;
    })()`);
    assert.ok(booted && booted.provider === 'openai-compatible', 'Electron did not boot with loopback openai-compatible config');

    // Step 1: Create fresh Conversation A, send initial coding prompt while idle
    const convA = await cdp.eval(`(async () => {
      document.getElementById('new').click();
      await new Promise(r => setTimeout(r, 40));
      const ta = document.getElementById('draft');
      ta.value = '重构前端路由代码';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('assign').click();
      return JSON.parse(localStorage.getItem('super-agent.drafts.v2')).active;
    })()`);
    assert.ok(convA && convA !== convB);

    await req1Started;

    // Wait for busy state + unlocked composer + queue/steer controls
    const busyUi = await cdp.eval(`(async () => {
      for (let i = 0; i < 150; i++) {
        const assignLbl = document.getElementById('assign-label')?.textContent?.trim();
        const steerBtn = document.getElementById('btn-steer');
        const stopBtn = document.getElementById('btn-stop-turn');
        const ta = document.getElementById('draft');
        if (
          assignLbl === '加入队列'
          && steerBtn && !steerBtn.classList.contains('hidden')
          && stopBtn && !stopBtn.classList.contains('hidden')
          && ta && ta.readOnly === false
        ) {
          return { assignLbl, steerText: steerBtn.textContent.trim(), stopText: stopBtn.textContent.trim(), readOnly: ta.readOnly };
        }
        await new Promise(r => setTimeout(r, 50));
      }
      return null;
    })()`);
    assert.deepEqual(busyUi, {
      assignLbl: '加入队列',
      steerText: '引导当前任务',
      stopText: '停止',
      readOnly: false,
    });

    // Step 2: Enqueue "补文档" via default send button and "添加测试" via ⌘↵ shortcut, then test reorder & edit
    const queuedUi = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 150) => {
        for (let i = 0; i < tries; i++) {
          const v = await fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 50));
        }
        return null;
      };
      const ta = document.getElementById('draft');
      ta.value = '补文档';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('assign').click();
      await waitFor(() => document.querySelectorAll('#queue-list .queue-item').length === 1);

      ta.value = '添加测试';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => document.querySelectorAll('#queue-list .queue-item').length === 2);

      // Test inline edit + save + restore, and reorder down + up
      document.querySelector('#queue-list .queue-item [data-queue-action="edit"]').click();
      const editInput = await waitFor(() => document.querySelector('#queue-list .queue-edit-input'));
      editInput.value = '补接口文档';
      editInput.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#queue-list [data-queue-action="save-edit"]').click();
      await waitFor(() => document.querySelector('#queue-list .queue-item .queue-item-text')?.textContent === '补接口文档');

      document.querySelector('#queue-list .queue-item [data-queue-action="edit"]').click();
      const restoreInput = await waitFor(() => document.querySelector('#queue-list .queue-edit-input'));
      restoreInput.value = '补文档';
      restoreInput.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#queue-list [data-queue-action="save-edit"]').click();
      await waitFor(() => document.querySelector('#queue-list .queue-item .queue-item-text')?.textContent === '补文档');

      document.querySelector('#queue-list .queue-item [data-queue-action="move-down"]').click();
      const swapped = await waitFor(() => {
        const texts = [...document.querySelectorAll('#queue-list .queue-item-text')].map(n => n.textContent);
        return texts[0] === '添加测试' && texts[1] === '补文档' ? texts : null;
      });

      document.querySelectorAll('#queue-list .queue-item')[1].querySelector('[data-queue-action="move-up"]').click();
      const restoredOrder = await waitFor(() => {
        const texts = [...document.querySelectorAll('#queue-list .queue-item-text')].map(n => n.textContent);
        return texts[0] === '补文档' && texts[1] === '添加测试' ? texts : null;
      });

      return {
        title: document.getElementById('queue-panel-title')?.textContent,
        swapped,
        restoredOrder,
      };
    })()`);
    assert.equal(queuedUi.title, '待发送队列 (2)');
    assert.deepEqual(queuedUi.swapped, ['添加测试', '补文档']);
    assert.deepEqual(queuedUi.restoredOrder, ['补文档', '添加测试']);

    // Step 3: Send live steer "先检查前端缓存" while Request #1 is running
    await cdp.eval(`(() => {
      const ta = document.getElementById('draft');
      ta.value = '先检查前端缓存';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-steer').click();
    })()`);

    await Promise.all([req1Aborted, req2Started]);

    const steerUi = await cdp.eval(`(async () => {
      for (let i = 0; i < 150; i++) {
        const bar = document.getElementById('steer-status-bar');
        const bubbleTags = [...document.querySelectorAll('.steer-delivery-tag')].map(n => n.textContent);
        if (bar && !bar.classList.contains('hidden') && bar.textContent.includes('已即时投递') && bubbleTags.length > 0) {
          return {
            statusBarText: bar.textContent,
            bubbleTags,
            queueAfterSteer: [...document.querySelectorAll('#queue-list .queue-item-text')].map(n => n.textContent),
          };
        }
        await new Promise(r => setTimeout(r, 50));
      }
      return null;
    })()`);
    assert.ok(steerUi);
    assert.match(steerUi.statusBarText, /协调 Agent \(Super Agent\)/);
    assert.match(steerUi.statusBarText, /已即时投递/);
    assert.match(steerUi.statusBarText, /先检查前端缓存/);
    assert.ok(steerUi.bubbleTags.some(t => t.includes('已即时投递') && t.includes('协调 Agent')));
    assert.deepEqual(steerUi.queueAfterSteer, ['补文档', '添加测试']);

    // Step 4: Switch to Conversation B and back to Conversation A -> verify zero leakage & queue order intact
    const switchUi = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 150) => {
        for (let i = 0; i < tries; i++) {
          const v = await fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 50));
        }
        return null;
      };
      const bBtn = await waitFor(() => document.querySelector('#threads .thread-entry[data-thread-id="${convB}"] .thread-item'));
      bBtn?.click();
      const bView = await waitFor(() => {
        const activeId = JSON.parse(localStorage.getItem('super-agent.drafts.v2')).active;
        if (activeId !== '${convB}') return null;
        return {
          queueHidden: document.getElementById('queue-panel').classList.contains('hidden'),
          steerHidden: document.getElementById('steer-status-bar').classList.contains('hidden'),
          bText: document.getElementById('conversation-turns').textContent,
          bState: null,
        };
      });
      if (bView) bView.bState = await window.desktop.getQueueState('${convB}');

      const aBtn = await waitFor(() => document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item'));
      aBtn?.click();
      const aQueueRestored = await waitFor(() => {
        const activeId = JSON.parse(localStorage.getItem('super-agent.drafts.v2')).active;
        if (activeId !== '${convA}') return null;
        const texts = [...document.querySelectorAll('#queue-list .queue-item-text')].map(n => n.textContent);
        return texts.length === 2 ? texts : null;
      });
      const diag = {
        convA: '${convA}',
        convB: '${convB}',
        activeId: JSON.parse(localStorage.getItem('super-agent.drafts.v2')).active,
        isConvA: JSON.parse(localStorage.getItem('super-agent.drafts.v2')).active === '${convA}',
        aBtnFound: Boolean(aBtn),
        queueTexts: [...document.querySelectorAll('#queue-list .queue-item-text')].map(n => n.textContent),
      };
      return { bView, aQueueRestored, diag };
    })()`);
    switchUi.diag.requestsCount = requests.length;
    assert.ok(switchUi.bView, `Failed to switch to convB (diag=${JSON.stringify(switchUi.diag)})`);
    assert.equal(switchUi.bView.queueHidden, true);
    assert.equal(switchUi.bView.steerHidden, true);
    assert.equal(switchUi.bView.bText.includes('先检查前端缓存'), false);
    assert.equal(switchUi.bView.bText.includes('补文档'), false);
    assert.deepEqual(switchUi.bView.bState.queue.items, []);
    assert.deepEqual(switchUi.bView.bState.steers, []);
    assert.deepEqual(switchUi.aQueueRestored, ['补文档', '添加测试'], `Failed restoring convA queue (diag=${JSON.stringify(switchUi.diag)})`);

    // Step 5: Manual Stop Conversation A -> request #2 aborts, BOTH queued items remain paused with clear reason
    await cdp.eval(`document.getElementById('btn-stop-turn').click()`);
    await req2Aborted;

    const stoppedUi = await cdp.eval(`(async () => {
      for (let i = 0; i < 150; i++) {
        const pausePill = document.getElementById('queue-pause-pill');
        const resumeBtn = document.getElementById('btn-resume-queue');
        const reason = document.getElementById('queue-pause-reason');
        const items = [...document.querySelectorAll('#queue-list .queue-item-text')].map(n => n.textContent);
        if (
          pausePill && !pausePill.classList.contains('hidden')
          && resumeBtn && !resumeBtn.classList.contains('hidden')
          && items.length === 2
        ) {
          return {
            pauseText: pausePill.textContent,
            reasonText: reason?.textContent || '',
            items,
          };
        }
        await new Promise(r => setTimeout(r, 50));
      }
      return null;
    })()`);
    assert.ok(stoppedUi);
    assert.equal(stoppedUi.pauseText, '已暂停');
    assert.match(stoppedUi.reasonText, /停止/);
    assert.deepEqual(stoppedUi.items, ['补文档', '添加测试']);
    assert.equal(requests.length, 2, 'Manual stop must NOT trigger queued items');

    // Step 6: Click "恢复队列" -> strictly executes "补文档" first while "添加测试" stays in queue; then "添加测试" runs
    await cdp.eval(`document.getElementById('btn-resume-queue').click()`);
    await req3Started;

    const midConsumeUi = await cdp.eval(`(async () => {
      for (let i = 0; i < 40; i++) {
        const items = [...document.querySelectorAll('#queue-list .queue-item-text')].map(n => n.textContent);
        if (items.length === 1 && items[0] === '添加测试') return items;
        await new Promise(r => setTimeout(r, 50));
      }
      return null;
    })()`);
    assert.deepEqual(midConsumeUi, ['添加测试'], 'While #1 executes, #2 must remain queued (1 at a time)');
    assert.equal(requests.length, 3);

    releaseReq3();
    await req4Done;

    const settledUi = await cdp.eval(`(async () => {
      for (let i = 0; i < 100; i++) {
        const assignLbl = document.getElementById('assign-label')?.textContent?.trim();
        const queueHidden = document.getElementById('queue-panel').classList.contains('hidden');
        const turnsText = document.getElementById('conversation-turns').textContent;
        if (
          assignLbl === '发送'
          && queueHidden
          && turnsText.includes('E2E 完成：已按顺序执行「添加测试」。')
        ) {
          const bRun = await window.desktop.history();
          const bRec = bRun.find(r => r.id === '${convB}');
          const staleSteerRes = await window.desktop.steerConversation({
            conversationId: '${convA}',
            content: '目标结束后不得误投给下一轮',
            expectedTurnId: 'ended-turn-e2e',
          });
          const aStateAfterStale = await window.desktop.getQueueState('${convA}');
          return {
            assignLbl,
            queueHidden,
            turnsText,
            bMessages: bRec?.messages?.map(m => m.content) || [],
            bQueueLen: bRec?.queue?.items?.length || 0,
            staleSteerRes,
            aQueueLen: aStateAfterStale.queue.items.length,
            aSteerCount: aStateAfterStale.steers.length,
          };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return null;
    })()`);

    assert.ok(settledUi, 'Queue failed to finish draining cleanly in Electron UI');
    assert.equal(settledUi.assignLbl, '发送');
    assert.equal(settledUi.queueHidden, true);
    assert.match(settledUi.turnsText, /E2E 完成：已按顺序执行「补文档」。/);
    assert.match(settledUi.turnsText, /E2E 完成：已按顺序执行「添加测试」。/);
    assert.deepEqual(settledUi.bMessages, ['会话 B 原有消息', '会话 B 原有回复']);
    assert.equal(settledUi.bQueueLen, 0);
    assert.equal(settledUi.staleSteerRes.ok, false);
    assert.equal(settledUi.staleSteerRes.code, 'STEER_TARGET_ENDED');
    assert.equal(settledUi.staleSteerRes.originalText, '目标结束后不得误投给下一轮');
    assert.equal(settledUi.aQueueLen, 0);
    assert.equal(settledUi.aSteerCount, 1, 'Steer must execute exactly once across entire flow');

    assert.equal(requests.length, 4);
    assert.equal(requests[0].aborted, true);
    assert.equal(requests[1].aborted, true);
    assert.ok(requests[2].endedAt && requests[3].startedAt >= requests[2].endedAt, 'Item #2 must start strictly after Item #1 ends');
    assert.equal(requests.filter(r => JSON.stringify(r.messages).includes('用户实时引导')).length, 1);

    assert.deepEqual(cdp.exceptions, [], `Unexpected page exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    releaseReq3?.();
    server.closeAllConnections?.();
    server.close();
    cdp?.close();
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch {}
    await rm(userDataDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  }
});
