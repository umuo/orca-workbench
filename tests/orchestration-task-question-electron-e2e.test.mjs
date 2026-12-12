import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from '../runtime/orchestration-directive.mjs';
import {
  buildElectronTestEnv,
  spawnElectron,
  stopElectronChild,
  removeTempDir,
  resolveTestTempRoot,
  getFreePort,
  waitForPageTarget,
  CdpClient,
  waitForBootReady,
} from './electron-test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const questionFixturePath = path.join(repoRoot, 'tests', 'fixtures', 'orchestration-question-acp-fixture.mjs');

function initTempGitRepo(baseDir) {
  const dir = path.join(baseDir, 'repo');
  mkdirSync(dir, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(path.join(dir, 'README.md'), '# Orchestration Question E2E\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

async function waitForEval(cdp, expression, { timeoutMs = 20000, intervalMs = 80, label = 'eval condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(expression);
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('Real Electron E2E: /orchestration task question card click, reload persistence, busy/queue/stop, pagination fix, cross-session & draft isolation, same-session continuation, and light/dark/narrow screenshots', { timeout: 120000 }, async () => {
  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-tq-e2e-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectRoot = initTempGitRepo(runTmpDir);
  const worktreeDir = path.join(runTmpDir, 'worktrees');
  const tracePath = path.join(runTmpDir, 'trace-export.json');
  const evidenceDir = process.env.ORCA_TQ_EVIDENCE_DIR
    ? path.resolve(process.env.ORCA_TQ_EVIDENCE_DIR)
    : path.join(runTmpDir, 'screenshots');

  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    worktreeRootMode: 'custom',
    customWorktreeDir: worktreeDir,
    autoDispatchReady: false,
    desktopNotifications: false,
  }, null, 2));

  await writeFile(path.join(userDataDir, 'providers.json'), JSON.stringify({
    customInstances: [
      {
        id: 'tq-worker-a',
        name: '本地配置工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [
          questionFixturePath,
          '--vendor=tq-worker-a',
          '--ask-question=请确认导出模块使用 JSON 还是 YAML 格式？',
          '--ask-context=将决定配置文件结构与序列化逻辑',
          '--chunked',
          '--write-file=src/export-config.js',
          `--trace-file=${tracePath}`,
        ],
        defaultMode: 'workspace-write',
        enabled: true,
      },
      {
        id: 'tq-worker-b',
        name: '本地并行工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [
          questionFixturePath,
          '--vendor=tq-worker-b',
          '--write-file=src/parallel-sibling.js',
        ],
        defaultMode: 'workspace-write',
        enabled: true,
      },
      {
        id: 'tq-reviewer',
        name: '本地审查者',
        vendor: 'TestACP',
        command: process.execPath,
        args: [
          questionFixturePath,
          '--vendor=tq-reviewer',
        ],
        defaultMode: 'read-only',
        enabled: true,
      },
    ],
  }, null, 2), { mode: 0o600 });

  // Seed Conversation A (native /orchestration run), Conversation B (unrelated chat), and Conversation C (long history pagination regression)
  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const convA = randomUUID();
  const convB = randomUUID();
  const convLong = randomUUID();
  let runAId;
  let taskAId;
  let taskBId;
  let taskRevId;
  try {
    seedStore.upsertConversation({
      id: convLong,
      title: '长历史分页核验会话 C',
      projectRoot,
    });
    for (let i = 1; i <= 90; i += 1) {
      seedStore.addMessage({
        conversationId: convLong,
        runId: null,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `长历史第 ${i} 条消息内容`,
        metadata: { kind: i % 2 === 1 ? 'direct_user' : 'direct_reply' },
      });
    }

    seedStore.upsertConversation({
      id: convB,
      title: '无关会话 B（用于隔离核验）',
      projectRoot,
    });
    seedStore.addMessage({
      conversationId: convB,
      runId: null,
      role: 'user',
      content: '这是会话 B 的普通对话',
      metadata: { kind: 'direct_user' },
    });
    seedStore.addMessage({
      conversationId: convB,
      runId: null,
      role: 'assistant',
      content: '收到，这是会话 B 的回复。',
      metadata: { kind: 'direct_reply' },
    });

    const tasks = seedStore.record('多智能体协作实现配置导出并独立审查', [
      {
        id: 'export_mod',
        agentId: 'tq-worker-a',
        agent: '本地配置工程师',
        roleName: '研发工程师',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '实现配置导出模块（需确认格式）',
        acceptance: '按用户确认的格式生成 src/export-config.js',
        dependsOn: [],
      },
      {
        id: 'sibling_mod',
        agentId: 'tq-worker-b',
        agent: '本地并行工程师',
        roleName: '并行工程师',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '实现独立并行工具模块',
        acceptance: '生成 src/parallel-sibling.js',
        dependsOn: [],
      },
      {
        id: 'review_all',
        agentId: 'tq-reviewer',
        agent: '本地审查者',
        roleName: '审查官',
        kind: 'review',
        mode: 'read-only',
        objective: '独立审查两个模块变更',
        acceptance: '无冲突且满足验收条件',
        dependsOn: ['export_mod', 'sibling_mod'],
      },
    ], null, {
      conversation: convA,
      projectRoot,
      workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    });
    runAId = tasks[0].runId;
    taskAId = tasks.find(t => t.planKey === 'export_mod').taskId;
    taskBId = tasks.find(t => t.planKey === 'sibling_mod').taskId;
    taskRevId = tasks.find(t => t.planKey === 'review_all').taskId;
  } finally {
    seedStore.db.close();
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot });
  const child = spawnElectron(port, env, repoRoot);
  let cdp = null;

  try {
    const page = await waitForPageTarget(port, 30000);
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const bootOk = await waitForBootReady(
      cdp,
      `Boolean(window.desktop && typeof window.desktop.answerTaskQuestion === 'function' && document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item') && document.querySelector('#threads .thread-entry[data-thread-id="${convB}"] .thread-item'))`,
      { timeoutMs: 25000 },
    );
    assert.equal(bootOk, true, 'Electron renderer must boot with seeded conversations');

    // Verify default Electron security sandbox
    const sandboxInfo = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasAnswerApi: typeof window.desktop?.answerTaskQuestion === 'function',
    })`);
    assert.equal(sandboxInfo.hasRequire, false);
    assert.equal(sandboxInfo.hasProcess, false);
    assert.equal(sandboxInfo.hasAnswerApi, true);

    // Select Conversation A in sidebar
    const selectedA = await cdp.eval(`(() => {
      const item = document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item');
      if (!item) return false;
      item.click();
      return true;
    })()`);
    assert.equal(selectedA, true);

    await waitForEval(
      cdp,
      `document.querySelector('#agent-turn')?.dataset?.runId === ${JSON.stringify(runAId)}`,
      { label: 'Conversation A active run rendered' },
    );

    // Dispatch ready parallel tasks (export_mod asks question; sibling_mod completes in parallel)
    const dispatchRes = await cdp.eval(`window.desktop.dispatchParallel(${JSON.stringify(runAId)})`);
    assert.equal(dispatchRes.length, 2);

    // Wait for compact pending question card to render in-place inside Conversation A's task area
    const cardSnapshot = await waitForEval(cdp, `(() => {
      const wrap = document.querySelector('#exec-question-rows');
      if (!wrap || wrap.classList.contains('hidden')) return null;
      const card = wrap.querySelector('.exec-question-card');
      if (!card) return null;
      return {
        questionId: card.dataset.questionId,
        taskId: card.dataset.taskId,
        badge: card.querySelector('.task-question-badge')?.textContent?.trim(),
        taskLabel: card.querySelector('.exec-question-task')?.textContent?.trim(),
        metaText: card.querySelector('.exec-question-meta')?.textContent?.trim() || '',
        prompt: card.querySelector('.exec-question-prompt')?.textContent?.trim(),
        context: card.querySelector('.exec-question-context')?.textContent?.trim(),
        submitText: card.querySelector('.task-question-submit')?.textContent?.trim(),
        summaryText: document.querySelector('#plan-summary')?.textContent?.trim(),
        newerBarVisible: Boolean(document.querySelector('#turn-window-newer-bar') && !document.querySelector('#turn-window-newer-bar').classList.contains('hidden')),
        olderBarVisible: Boolean(document.querySelector('#turn-window-older-bar') && !document.querySelector('#turn-window-older-bar').classList.contains('hidden')),
      };
    })()`, { label: 'compact pending question card visible' });

    assert.equal(cardSnapshot.taskId, taskAId);
    assert.equal(cardSnapshot.badge, '待答复');
    assert.match(cardSnapshot.taskLabel, /任务：@研发工程师 · 实现配置导出模块/);
    assert.equal(cardSnapshot.taskLabel.includes('export_mod'), false, 'Card title must prioritize human-readable role/objective over internal key');
    assert.equal(cardSnapshot.metaText.includes('等待答复'), false, 'Card header must not duplicate waiting hint');
    assert.match(cardSnapshot.prompt, /请确认导出模块使用 JSON 还是 YAML 格式？/);
    assert.match(cardSnapshot.context, /将决定配置文件结构与序列化逻辑/);
    assert.equal(cardSnapshot.submitText, '回复并继续');
    assert.equal(cardSnapshot.newerBarVisible, false, 'Short orchestration conversation must NOT show phantom 加载后续消息 / 回到最新 bar');
    assert.equal(cardSnapshot.olderBarVisible, false);

    // Wait for parallel sibling task to finish while export_mod stays WAITING_USER_INPUT and review_all stays BLOCKED
    const midRun = await waitForEval(cdp, `(async () => {
      const r = await window.desktop.getRun(${JSON.stringify(runAId)});
      const tA = r.tasks.find(t => t.taskId === ${JSON.stringify(taskAId)});
      const tB = r.tasks.find(t => t.taskId === ${JSON.stringify(taskBId)});
      const tR = r.tasks.find(t => t.taskId === ${JSON.stringify(taskRevId)});
      if (tB?.state === 'SUCCEEDED' && tA?.state === 'WAITING_USER_INPUT') {
        const wsA = (r.workspaces || []).find(w => w.taskId === tA.taskId || (tA.workspaceId && w.id === tA.workspaceId));
        return { a: tA.state, aAttempt: tA.attemptId, aSess: tA.sessionRef, aWt: wsA?.rootPath || null, b: tB.state, r: tR.state };
      }
      return null;
    })()`, { label: 'parallel sibling finished while export_mod waits' });
    assert.equal(midRun.a, 'WAITING_USER_INPUT');
    assert.equal(midRun.b, 'SUCCEEDED');
    assert.equal(midRun.r, 'BLOCKED');
    assert.ok(midRun.aSess);
    assert.ok(
      midRun.aWt && path.resolve(midRun.aWt).startsWith(path.resolve(worktreeDir) + path.sep),
      `Expected temp worktree inside isolated worktreeDir (${worktreeDir}), got ${midRun.aWt}`,
    );

    // Verify busy state, queue button, stop button, and NO phantom pagination bar when ONLY WAITING_USER_INPUT remains
    const busyUiState = await waitForEval(cdp, `(() => {
      const assignLabel = document.querySelector('#assign-label')?.textContent?.trim();
      const stopBtn = document.querySelector('#btn-stop-turn');
      const newerBar = document.querySelector('#turn-window-newer-bar');
      if (assignLabel !== '加入队列') return null;
      return {
        assignLabel,
        stopVisible: Boolean(stopBtn && !stopBtn.classList.contains('hidden') && !stopBtn.disabled),
        newerBarVisible: Boolean(newerBar && !newerBar.classList.contains('hidden')),
      };
    })()`, { label: 'conversation with only WAITING_USER_INPUT stays busy with queue & stop controls' });
    assert.equal(busyUiState.assignLabel, '加入队列');
    assert.equal(busyUiState.stopVisible, true);
    assert.equal(busyUiState.newerBarVisible, false);

    // Screenshot 1: Light Theme with compact in-place pending question card
    await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);
    await new Promise(r => setTimeout(r, 150));
    await cdp.screenshot(path.join(evidenceDir, 'light-pending-question.png'));

    // Screenshot 2: Dark Theme with compact in-place pending question card
    await cdp.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await new Promise(r => setTimeout(r, 150));
    await cdp.screenshot(path.join(evidenceDir, 'dark-pending-question.png'));

    // Screenshot 3: Narrow Viewport (680px) with responsive compact question card
    await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 680,
      height: 820,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await new Promise(r => setTimeout(r, 180));
    const narrowLayout = await cdp.eval(`(() => {
      const card = document.querySelector('#exec-question-rows .exec-question-card');
      const form = card?.querySelector('.exec-question-form');
      const btn = card?.querySelector('.task-question-submit');
      if (!card || !form || !btn) return null;
      const cr = card.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      return { cardRight: cr.right, btnRight: br.right, overflowX: br.right - cr.right };
    })()`);
    assert.ok(narrowLayout && narrowLayout.overflowX <= 1, `Narrow card submit button must not overflow card: ${JSON.stringify(narrowLayout)}`);
    await cdp.screenshot(path.join(evidenceDir, 'narrow-pending-question.png'));
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await new Promise(r => setTimeout(r, 120));

    // Verify long-history pagination still works on Conversation C (55 messages -> 显示更早消息 visible)
    await cdp.eval(`document.querySelector('#threads .thread-entry[data-thread-id="${convLong}"] .thread-item')?.click()`);
    const longOlderText = await waitForEval(cdp, `(() => {
      const bar = document.querySelector('#turn-window-older-bar');
      if (!bar || bar.classList.contains('hidden')) return null;
      return bar.textContent.trim();
    })()`, { label: 'long history pagination older bar visible on Conversation C' });
    assert.match(longOlderText, /显示更早消息/);

    // Return to Conversation A before draft & cross-session checks
    await cdp.eval(`document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item')?.click()`);
    await waitForEval(
      cdp,
      `Boolean(document.querySelector('#exec-question-rows .exec-question-card[data-question-id="${cardSnapshot.questionId}"]'))`,
      { label: 'returned to Conversation A from long history check' },
    );

    // Protect composer chat draft in Conversation A & test cross-session isolation with Conversation B
    await cdp.eval(`(() => {
      const box = document.querySelector('#draft');
      box.value = '主聊天区未发送草稿-A';
      box.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    // Switch to Conversation B -> question card MUST hide and NOT leak into B
    await cdp.eval(`document.querySelector('#threads .thread-entry[data-thread-id="${convB}"] .thread-item')?.click()`);
    const bHidden = await waitForEval(
      cdp,
      `document.querySelector('#exec-question-rows')?.classList?.contains('hidden') === true`,
      { label: 'question card hidden in unrelated Conversation B' },
    );
    assert.equal(bHidden, true);

    // Cross-session answer attempt from Conversation B MUST be rejected by main process
    const crossErr = await cdp.eval(`(async () => {
      try {
        await window.desktop.answerTaskQuestion({
          questionId: ${JSON.stringify(cardSnapshot.questionId)},
          answer: '非法跨会话答复',
          conversationId: ${JSON.stringify(convB)},
        });
        return null;
      } catch (err) {
        return String(err?.message || err);
      }
    })()`);
    assert.match(crossErr || '', /不能跨会话答复/);

    // Switch back to Conversation A -> composer draft preserved & question card still visible
    await cdp.eval(`document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item')?.click()`);
    const backState = await waitForEval(cdp, `(() => {
      const card = document.querySelector('#exec-question-rows .exec-question-card');
      const draftVal = document.querySelector('#draft')?.value || '';
      if (!card) return null;
      return { qid: card.dataset.questionId, draftVal };
    })()`, { label: 'returned to Conversation A with draft & question intact' });
    assert.equal(backState.qid, cardSnapshot.questionId);
    assert.equal(backState.draftVal, '主聊天区未发送草稿-A');

    // Reload Electron renderer page -> persisted question MUST remain visible and interactive!
    await cdp.send('Page.reload');
    const reloaded = await waitForBootReady(
      cdp,
      `Boolean(window.desktop && document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item'))`,
      { timeoutMs: 25000 },
    );
    assert.equal(reloaded, true);

    await cdp.eval(`document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item')?.click()`);
    const postReloadCard = await waitForEval(cdp, `(() => {
      const card = document.querySelector('#exec-question-rows .exec-question-card');
      if (!card) return null;
      return {
        qid: card.dataset.questionId,
        prompt: card.querySelector('.exec-question-prompt')?.textContent?.trim(),
        draftVal: document.querySelector('#draft')?.value || '',
      };
    })()`, { label: 'persisted question card visible after reload' });
    assert.equal(postReloadCard.qid, cardSnapshot.questionId);
    assert.match(postReloadCard.prompt, /请确认导出模块使用 JSON 还是 YAML 格式？/);

    // Re-set a composer draft before answering to verify answering does NOT overwrite composer draft
    await cdp.eval(`(() => {
      const box = document.querySelector('#draft');
      box.value = '保留主聊天草稿-刷新后';
      box.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    // Test blank answer click -> inline error shown, card stays pending
    const blankErrText = await cdp.eval(`(() => {
      const card = document.querySelector('#exec-question-rows .exec-question-card');
      const inp = card.querySelector('.task-question-input');
      const btn = card.querySelector('.task-question-submit');
      inp.value = '   ';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      btn.click();
      const err = card.querySelector('.exec-question-error');
      return err && !err.classList.contains('hidden') ? err.textContent.trim() : '';
    })()`);
    assert.match(blankErrText, /请输入有效的答复内容/);

    // Type real answer & click「回复并继续」
    await cdp.eval(`(() => {
      const card = document.querySelector('#exec-question-rows .exec-question-card');
      const inp = card.querySelector('.task-question-input');
      const btn = card.querySelector('.task-question-submit');
      inp.value = '请使用 YAML 格式并输出 schema 注释';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      btn.click();
    })()`);

    // Wait for SAME attempt & SAME ACP session to resume and finish SUCCEEDED
    const finalRun = await waitForEval(cdp, `(async () => {
      const r = await window.desktop.getRun(${JSON.stringify(runAId)});
      const tA = r.tasks.find(t => t.taskId === ${JSON.stringify(taskAId)});
      const tR = r.tasks.find(t => t.taskId === ${JSON.stringify(taskRevId)});
      const q = (r.questions || []).find(x => x.id === ${JSON.stringify(cardSnapshot.questionId)});
      if (tA?.state === 'SUCCEEDED' && q?.status === 'answered') {
        return {
          aState: tA.state,
          aAttemptId: tA.attemptId,
          aAttemptNo: tA.attemptNo,
          aSessionRef: tA.sessionRef,
          aResult: tA.result,
          revState: tR?.state,
          qStatus: q.status,
          qAnswer: q.answer,
        };
      }
      return null;
    })()`, { label: 'export_mod resumed and succeeded' });

    assert.equal(finalRun.aState, 'SUCCEEDED');
    assert.equal(finalRun.aAttemptId, midRun.aAttempt);
    assert.equal(finalRun.aAttemptNo, 1);
    assert.equal(finalRun.aSessionRef, midRun.aSess);
    assert.match(finalRun.aResult, /RESUMED_OK/);
    assert.match(finalRun.aResult, /turns=2/);
    assert.match(finalRun.aResult, /请使用 YAML 格式并输出 schema 注释/);
    assert.equal(finalRun.revState, 'READY', 'Dependent review task must unblock only after taskA finishes');
    assert.equal(finalRun.qStatus, 'answered');
    assert.equal(finalRun.qAnswer, '请使用 YAML 格式并输出 schema 注释');

    // Verify pending question card disappeared AND composer draft was NEVER overwritten
    const postAnswerUi = await waitForEval(cdp, `(() => {
      const wrap = document.querySelector('#exec-question-rows');
      if (!wrap || !wrap.classList.contains('hidden')) return null;
      return {
        draftVal: document.querySelector('#draft')?.value || '',
      };
    })()`, { label: 'question card cleared after answer' });
    assert.equal(postAnswerUi.draftVal, '保留主聊天草稿-刷新后');

    // Verify local ACP fixture trace proves 2 turns on the exact same session & process
    const trace = JSON.parse(readFileSync(tracePath, 'utf8'));
    assert.equal(trace.turns.length, 2);
    assert.equal(trace.turns[0].sessionId, midRun.aSess);
    assert.equal(trace.turns[1].sessionId, midRun.aSess);

    // Expand task details panel and verify explicit visible UI task switching:
    // 1) switch via visible row click to another non-A task and prove task A's Q&A does NOT leak there;
    // 2) click back to target taskAId, confirm selection & detail match taskAId, and verify persisted Q&A.
    await cdp.eval(`(() => {
      const toggle = document.querySelector('#btn-toggle-exec-detail');
      if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    })()`);

    const visibleRowsReady = await waitForEval(cdp, `(() => {
      const findRow = tid => {
        for (const item of document.querySelectorAll('#agents-roster .pipeline-item')) {
          const snip = item.querySelector('.pipeline-oneliner');
          if (snip?.dataset?.taskSnippet === tid) {
            const row = item.querySelector('.pipeline-row');
            if (row && row.offsetParent !== null) {
              return { expanded: item.classList.contains('expanded') && item.getAttribute('aria-selected') === 'true' };
            }
          }
        }
        return null;
      };
      const rowA = findRow(${JSON.stringify(taskAId)});
      const rowB = findRow(${JSON.stringify(taskBId)});
      const rowR = findRow(${JSON.stringify(taskRevId)});
      if (!rowA || !rowB || !rowR) return null;
      return { rowA, rowB, rowR };
    })()`, { label: 'visible task rows rendered in expanded detail roster' });

    // Pick a non-A task that is NOT currently expanded so we always perform a real visible click switch
    const otherTaskId = visibleRowsReady.rowB.expanded ? taskRevId : taskBId;
    const clickedOther = await cdp.eval(`(() => {
      for (const item of document.querySelectorAll('#agents-roster .pipeline-item')) {
        const snip = item.querySelector('.pipeline-oneliner');
        if (snip?.dataset?.taskSnippet === ${JSON.stringify(otherTaskId)}) {
          const row = item.querySelector('.pipeline-row');
          if (row && row.offsetParent !== null) {
            row.click();
            return true;
          }
        }
      }
      return false;
    })()`);
    assert.equal(clickedOther, true, 'Must click another visible task row first');

    const otherDetail = await waitForEval(cdp, `(() => {
      const detail = document.querySelector('#agent-detail');
      if (!detail || detail.classList.contains('hidden')) return null;
      if (detail.dataset.taskId !== ${JSON.stringify(otherTaskId)}) return null;
      const item = [...document.querySelectorAll('#agents-roster .pipeline-item')]
        .find(el => el.querySelector('.pipeline-oneliner')?.dataset?.taskSnippet === ${JSON.stringify(otherTaskId)});
      if (!item || item.getAttribute('aria-selected') !== 'true' || !item.classList.contains('expanded') || !item.contains(detail)) {
        return null;
      }
      return {
        taskId: detail.dataset.taskId,
        hasQuestionsBlock: Boolean(detail.querySelector('.detail-questions-block')),
        text: detail.textContent.trim(),
      };
    })()`, { label: 'other task visibly selected with matching detail and no leaked Q&A' });
    assert.equal(otherDetail.taskId, otherTaskId);
    assert.equal(otherDetail.hasQuestionsBlock, false, 'Non-asking task detail must NOT render task A Q&A block');
    assert.equal(otherDetail.text.includes('请确认导出模块使用 JSON 还是 YAML 格式？'), false);
    assert.equal(otherDetail.text.includes('请使用 YAML 格式并输出 schema 注释'), false);

    // Explicitly click back to target taskAId via visible UI row
    const clickedTargetA = await cdp.eval(`(() => {
      for (const item of document.querySelectorAll('#agents-roster .pipeline-item')) {
        const snip = item.querySelector('.pipeline-oneliner');
        if (snip?.dataset?.taskSnippet === ${JSON.stringify(taskAId)}) {
          const row = item.querySelector('.pipeline-row');
          if (row && row.offsetParent !== null) {
            row.click();
            return true;
          }
        }
      }
      return false;
    })()`);
    assert.equal(clickedTargetA, true, 'Must click target taskAId visible row');

    const targetDetail = await waitForEval(cdp, `(() => {
      const detail = document.querySelector('#agent-detail');
      if (!detail || detail.classList.contains('hidden')) return null;
      if (detail.dataset.taskId !== ${JSON.stringify(taskAId)}) return null;
      const item = [...document.querySelectorAll('#agents-roster .pipeline-item')]
        .find(el => el.querySelector('.pipeline-oneliner')?.dataset?.taskSnippet === ${JSON.stringify(taskAId)});
      if (!item || item.getAttribute('aria-selected') !== 'true' || !item.classList.contains('expanded') || !item.contains(detail)) {
        return null;
      }
      const blk = detail.querySelector('.detail-questions-block');
      if (!blk || blk.offsetParent === null) return null;
      return {
        taskId: detail.dataset.taskId,
        qaText: blk.textContent.trim(),
      };
    })()`, { label: 'target taskAId visibly selected with persisted answered Q&A' });
    assert.equal(targetDetail.taskId, taskAId);
    assert.match(targetDetail.qaText, /已答复/);
    assert.match(targetDetail.qaText, /请确认导出模块使用 JSON 还是 YAML 格式？/);
    assert.match(targetDetail.qaText, /请使用 YAML 格式并输出 schema 注释/);

    await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await cdp.screenshot(path.join(evidenceDir, 'light-resumed-detail.png'));

    assert.equal(cdp.exceptions.length, 0, `Unexpected renderer exceptions: ${cdp.exceptions.join('; ')}`);
  } finally {
    await stopElectronChild(child, cdp);
    if (!process.env.ORCA_TQ_KEEP_TMP) {
      await removeTempDir(runTmpDir);
    }
  }
});
