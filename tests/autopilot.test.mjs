import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

function initTempGitRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-autopilot-git-'));
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@local']);
  writeFileSync(path.join(dir, 'README.md'), '# Autopilot Repo\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'Initial commit']);
  return dir;
}

function makeWriterAgent(id, file, content) {
  return {
    id,
    name: id,
    vendor: 'Fixture',
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [fixturePath, `--vendor=${id}`, `--write-file=${file}`, `--write-content=${content}`],
    environment: { PATH: process.env.PATH },
    nativeAcp: true,
    canExecute: true,
    enabled: true,
    capabilities: { sessions: true, resumeSession: false, cancel: true, steering: false, approval: false, usage: false, planMode: true, delegate: false },
  };
}

test('TaskStore persists per-conversation autopilotMode and exposes pendingApproval.hardRedline in snapshot', () => {
  const store = new TaskStore(':memory:');
  try {
    const convA = 'conv-auto-on';
    const convB = 'conv-auto-inherit';
    store.upsertConversation({ id: convA, title: '无人值守会话' });
    store.upsertConversation({ id: convB, title: '继承会话' });

    store.setConversationModes(convA, { autopilotMode: true, interactionMode: 'default' });
    assert.deepEqual(store.getConversationModes(convA), {
      runtimeMode: null,
      interactionMode: 'default',
      autopilotMode: true,
    });
    assert.equal(store.getConversationModes(convB).autopilotMode, null);

    const [t1] = store.record('测试快照硬红线标志', [{ id: 's1', kind: 'execute', state: 'WAITING_APPROVAL' }], 'req-ap', {
      conversation: convA,
    });
    store.createApproval({
      runId: t1.runId,
      taskId: t1.taskId,
      kind: 'acp_permission',
      title: '请求 git push',
      description: '安全红线',
      payload: { hardRedline: true, toolKey: 'command:git' },
    });

    const run = store.getRun(t1.runId);
    assert.equal(run.autopilotMode, true);

    const hist = store.history({ includeEvents: false, includeWorkspaces: false, includeUsage: false });
    assert.equal(hist.find(c => c.id === convA)?.autopilotMode, true);
    assert.equal(hist.find(c => c.id === convB)?.autopilotMode, null);

    const snap = store.getTaskSnapshot({ scope: 'all' });
    const card = snap.tasks.find(t => t.taskId === t1.taskId);
    assert.equal(card?.pendingApproval?.hardRedline, true);

    store.setConversationModes(convA, { autopilotMode: false });
    assert.equal(store.getConversationModes(convA).autopilotMode, false);
    store.setConversationModes(convA, { autopilotMode: null });
    assert.equal(store.getConversationModes(convA).autopilotMode, null);
  } finally {
    store.db.close();
  }
});

test('Autopilot mode auto-merges clean Git worktrees locally and auto-accepts delivery, while falling back safely on dirty worktree', { timeout: 60000 }, async () => {
  const repoDir = initTempGitRepo();
  const wtBase = mkdtempSync(path.join(tmpdir(), 'sa-autopilot-wt-'));
  const store = new TaskStore(':memory:');
  try {
    const agents = [
      makeWriterAgent('worker-1', 'src/feature.js', 'export const feature = 42;\n'),
      makeWriterAgent('worker-2', 'src/second.js', 'export const second = "ok";\n'),
    ];
    const orch = new Orchestrator(store, { getAgents: async () => agents, worktreeBaseDir: wtBase });

    // 1) Default behavior (requireMergeApproval: true) pauses in WAITING_APPROVAL
    const [tDefault] = store.record('默认审批模式合入', [
      { id: 'impl-def', kind: 'execute', mode: 'workspace-write', objective: 'Implement feature', acceptance: 'File exists', agentId: 'worker-1', agent: 'worker-1', state: 'READY' },
    ], null, { projectRoot: repoDir, conversation: 'conv-default' });
    await orch.dispatchTask(tDefault.taskId);
    await orch.awaitTasks([tDefault.taskId]);
    const defMerge = await orch.requestMerge(tDefault.runId, { targetBranch: 'main' });
    assert.equal(defMerge.autoMerged, false);
    assert.equal(defMerge.approval.decision, 'pending');
    assert.equal(existsSync(path.join(repoDir, 'src/feature.js')), false);

    // 2) Per-conversation autopilotMode = true auto-merges locally (never pushes) & auto-accepts delivery!
    store.setConversationModes('conv-autopilot', { autopilotMode: true });
    const [tAuto] = store.record('无人值守全自动交付', [
      { id: 'impl-auto', kind: 'execute', mode: 'workspace-write', objective: 'Autopilot feature', acceptance: 'Merged locally', agentId: 'worker-1', agent: 'worker-1', state: 'READY' },
    ], null, { projectRoot: repoDir, conversation: 'conv-autopilot' });
    await orch.dispatchTask(tAuto.taskId);
    await orch.awaitTasks([tAuto.taskId]);

    const autoMerge = await orch.requestMerge(tAuto.runId, { targetBranch: 'main' });
    assert.equal(autoMerge.autoMerged, true);
    assert.equal(autoMerge.autoAccepted, true);
    assert.equal(autoMerge.approval.decision, 'approved');
    assert.equal(readFileSync(path.join(repoDir, 'src/feature.js'), 'utf8'), 'export const feature = 42;\n');
    const runAfter = store.getRun(tAuto.runId);
    assert.equal(runAfter.status, 'COMPLETED');
    assert.equal(runAfter.delivery?.acceptanceStatus, 'accepted');

    // 3) Dirty working tree protection still triggers safe fallback to WAITING_APPROVAL!
    const dirtyFile = path.join(repoDir, 'uncommitted-wip.txt');
    writeFileSync(dirtyFile, 'do not clobber me\n', 'utf8');

    store.setConversationModes('conv-dirty-auto', { autopilotMode: true });
    const [tDirty] = store.record('脏工作区保护降级', [
      { id: 'impl-dirty', kind: 'execute', mode: 'workspace-write', objective: 'Dirty fallback check', acceptance: 'Protects WIP', agentId: 'worker-2', agent: 'worker-2', state: 'READY' },
    ], null, { projectRoot: repoDir, conversation: 'conv-dirty-auto' });
    await orch.dispatchTask(tDirty.taskId);
    await orch.awaitTasks([tDirty.taskId]);

    const dirtyRes = await orch.requestMerge(tDirty.runId, { targetBranch: 'main' });
    assert.equal(dirtyRes.autoMerged, false);
    assert.equal(dirtyRes.fallbackReason, 'DIRTY_WORKTREE_PROTECTED');
    assert.equal(dirtyRes.approval.decision, 'pending');
    assert.equal(readFileSync(dirtyFile, 'utf8'), 'do not clobber me\n');
    assert.equal(existsSync(path.join(repoDir, 'src/second.js')), false);
    assert.equal(store.getRun(tDirty.runId).status, 'WAITING_APPROVAL');
  } finally {
    store.db.close();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});
