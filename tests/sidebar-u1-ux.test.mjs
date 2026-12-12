import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../ui/sidebar-model.js';
import { TaskStore } from '../runtime/task-store.mjs';
import {
  CdpClient,
  buildElectronTestEnv,
  getFreePort,
  isProcessGroupAlive,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForPageTarget,
} from './electron-test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const {
  countAttentionThreads,
  groupThreadsByProject,
} = globalThis.SuperAgentSidebar;

function seedSidebarU1Db(userDataDir, projectA, projectB) {
  const dbPath = path.join(userDataDir, 'super-agent.sqlite');
  const store = new TaskStore(dbPath);
  const baseTs = Date.now() - 240 * 60_000;

  const insertConv = store.db.prepare(`
    INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
    VALUES(?,?,?,?,0,1,?,?)
  `);
  const insertMsg = store.db.prepare(`
    INSERT INTO sa_messages(id, conversation_id, run_id, role, content, mentions_json, metadata_json, created)
    VALUES(?,?,?,?,?,?,?,?)
  `);
  const insertRun = store.db.prepare(`
    INSERT INTO sa_runs(id, conversation, goal, status, project_root, created, updated)
    VALUES(?,?,?,?,?,?,?)
  `);
  const insertTask = store.db.prepare(`
    INSERT INTO sa_tasks(id, run, plan_key, spec, state, kind, waiting_reason, created, updated)
    VALUES(?,?,?,?,?,?,?,?,?)
  `);
  const insertApproval = store.db.prepare(`
    INSERT INTO sa_approvals(id, run_id, task_id, kind, title, description, action_digest, payload_json, decision, expires_at, created)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertQuestion = store.db.prepare(`
    INSERT INTO sa_task_questions(id, run_id, conversation_id, task_id, attempt_id, request_id, question, context, status, created, updated)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
  `);
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();

  const ids = {
    approvalConv: 'u1-conv-approval',
    questionConv: 'u1-conv-question',
    runningConv: 'u1-conv-running',
    failedConv: 'u1-conv-failed',
    longZhConv: 'u1-conv-long-zh',
    longEnConv: 'u1-conv-long-en',
    projBFailedConv: 'u1-conv-projb-failed',
    projBRecentConv: 'u1-conv-projb-recent',
  };

  store.db.exec('BEGIN');
  try {
    // 1. Project A: Approval pending (with subtasks: waiting + completed)
    const ts1 = new Date(baseTs + 239 * 60_000).toISOString();
    insertConv.run(
      ids.approvalConv,
      '跨工作区权限策略与主分支合并审批超长中文标题验证完整性',
      projectA,
      'u1-run-approval',
      ts1,
      ts1,
    );
    insertRun.run('u1-run-approval', ids.approvalConv, '合并权限策略改动到 main', 'WAITING_APPROVAL', projectA, ts1, ts1);
    insertMsg.run('m-ap-1', ids.approvalConv, 'u1-run-approval', 'user', '准备合并主分支前先跑回归测试并提交审批', '[]', '{}', ts1);
    insertMsg.run('m-ap-2', ids.approvalConv, 'u1-run-approval', 'assistant', '回归测试已通过，已提交合并审批请求。', '[]', '{}', ts1);
    insertTask.run(
      'u1-task-ap-1',
      'u1-run-approval',
      'T1',
      JSON.stringify({ objective: '补齐权限边界单测', agentId: 'codex', roleName: '测试工程师' }),
      'SUCCEEDED',
      'execute',
      null,
      ts1,
      ts1,
    );
    insertTask.run(
      'u1-task-ap-2',
      'u1-run-approval',
      'T2',
      JSON.stringify({ objective: '合并改动到 main 分支', agentId: 'codex', roleName: '发布经理' }),
      'WAITING_APPROVAL',
      'merge',
      '等待批准合并到 main',
      ts1,
      ts1,
    );
    insertApproval.run(
      'u1-ap-1',
      'u1-run-approval',
      'u1-task-ap-2',
      'git_merge',
      '批准合并到 main',
      '将验证通过的分支合并到 main',
      'digest-u1-ap-1',
      JSON.stringify({ targetBranch: 'main' }),
      'pending',
      expiresAt,
      ts1,
    );

    // 2. Project A: Question waiting for user input (long English title)
    const ts2 = new Date(baseTs + 238 * 60_000).toISOString();
    insertConv.run(
      ids.questionConv,
      'ClarifyBackwardCompatibilityContractForIncrementalSidebarStateReconciliation',
      projectA,
      'u1-run-question',
      ts2,
      ts2,
    );
    insertRun.run('u1-run-question', ids.questionConv, '确认向后兼容策略', 'ACTIVE', projectA, ts2, ts2);
    insertMsg.run('m-q-1', ids.questionConv, 'u1-run-question', 'user', 'Check backward compatibility for sidebar state', '[]', '{}', ts2);
    insertTask.run(
      'u1-task-q-1',
      'u1-run-question',
      'T1',
      JSON.stringify({ objective: '确认是否保留旧版配置字段', agentId: 'codex', roleName: '架构师' }),
      'WAITING_USER_INPUT',
      'execute',
      '等待用户答复',
      ts2,
      ts2,
    );
    insertQuestion.run(
      'u1-q-1',
      'u1-run-question',
      ids.questionConv,
      'u1-task-q-1',
      'u1-att-q-1',
      'u1-req-q-1',
      '是否需要继续兼容旧版侧栏折叠存储格式？',
      '需要确认旧版 localStorage key 是否继续保留',
      'pending',
      ts2,
      ts2,
    );

    // 3. Project A: Failed task
    const ts3 = new Date(baseTs + 237 * 60_000).toISOString();
    insertConv.run(
      ids.failedConv,
      '夜间集成测试回归排查与失败修复',
      projectA,
      'u1-run-failed',
      ts3,
      ts3,
    );
    insertRun.run('u1-run-failed', ids.failedConv, '夜间回归修复', 'ACTIVE', projectA, ts3, ts3);
    insertMsg.run('m-f-1', ids.failedConv, 'u1-run-failed', 'user', '排查夜间回归失败原因', '[]', '{}', ts3);
    insertTask.run(
      'u1-task-f-1',
      'u1-run-failed',
      'T1',
      JSON.stringify({ objective: '执行端到端回归套件', agentId: 'codex', roleName: '后端工程师' }),
      'FAILED',
      'execute',
      null,
      ts3,
      ts3,
    );

    // 4. Project A: Running task
    const ts4 = new Date(baseTs + 236 * 60_000).toISOString();
    insertConv.run(
      ids.runningConv,
      '重构左侧栏会话列表渲染性能与增量更新',
      projectA,
      'u1-run-running',
      ts4,
      ts4,
    );
    insertRun.run('u1-run-running', ids.runningConv, '优化侧栏渲染性能', 'RUNNING', projectA, ts4, ts4);
    insertMsg.run('m-r-1', ids.runningConv, 'u1-run-running', 'user', '优化两百会话渲染耗时', '[]', '{}', ts4);
    insertTask.run(
      'u1-task-r-1',
      'u1-run-running',
      'T1',
      JSON.stringify({ objective: '运行侧栏回归测试', agentId: 'codex', roleName: '前端工程师' }),
      'RUNNING',
      'execute',
      null,
      ts4,
      ts4,
    );

    // 5. Project A: Regular conversations with long Chinese & long English titles
    const ts5 = new Date(baseTs + 235 * 60_000).toISOString();
    insertConv.run(
      ids.longZhConv,
      '超长中文会话标题用于验证左侧栏单行省略号截断以及悬浮提示可查看完整全文内容无溢出',
      projectA,
      null,
      ts5,
      ts5,
    );
    insertMsg.run('m-zh-1', ids.longZhConv, null, 'user', '验证长中文标题展示效果', '[]', '{}', ts5);
    insertMsg.run('m-zh-2', ids.longZhConv, null, 'assistant', '长中文标题应在列表中单行省略并通过提示显示全文。', '[]', '{}', ts5);

    const ts6 = new Date(baseTs + 234 * 60_000).toISOString();
    insertConv.run(
      ids.longEnConv,
      'DeterministicElectronSidebarLayoutVerificationWithLongUnbrokenEnglishIdentifierName2026',
      projectA,
      null,
      ts6,
      ts6,
    );
    insertMsg.run('m-en-1', ids.longEnConv, null, 'user', 'Verify long English title truncation', '[]', '{}', ts6);
    insertMsg.run('m-en-2', ids.longEnConv, null, 'assistant', 'Long English titles should truncate cleanly without horizontal overflow.', '[]', '{}', ts6);

    // 6. Project B: 1 attention thread + 1 regular thread
    const ts7 = new Date(baseTs + 233 * 60_000).toISOString();
    insertConv.run(
      ids.projBFailedConv,
      '支付回调幂等校验异常修复',
      projectB,
      'u1-run-projb-failed',
      ts7,
      ts7,
    );
    insertRun.run('u1-run-projb-failed', ids.projBFailedConv, '修复支付回调异常', 'ACTIVE', projectB, ts7, ts7);
    insertMsg.run('m-pb-1', ids.projBFailedConv, 'u1-run-projb-failed', 'user', '修复支付回调重试冲突', '[]', '{}', ts7);
    insertTask.run(
      'u1-task-pb-1',
      'u1-run-projb-failed',
      'T1',
      JSON.stringify({ objective: '验证幂等锁回滚', agentId: 'codex', roleName: '支付研发' }),
      'INTERRUPTED',
      'execute',
      null,
      ts7,
      ts7,
    );

    const ts8 = new Date(baseTs + 232 * 60_000).toISOString();
    insertConv.run(ids.projBRecentConv, '接口文档整理与示例补充', projectB, null, ts8, ts8);
    insertMsg.run('m-pb-2', ids.projBRecentConv, null, 'user', '整理接口示例', '[]', '{}', ts8);
    insertMsg.run('m-pb-3', ids.projBRecentConv, null, 'assistant', '已整理完成。', '[]', '{}', ts8);

    // 7. Seed 192 additional conversations to reach 200 total threads
    for (let i = 0; i < 192; i++) {
      const id = `u1-bg-${String(i).padStart(3, '0')}`;
      const ts = new Date(baseTs + i * 60_000).toISOString();
      const root = i % 11 === 0 ? projectB : projectA;
      const title = i % 2 === 0
        ? `常规研发任务会话 #${i + 1}：模块边界整理`
        : `Regular Engineering Thread #${i + 1}: Module Cleanup`;
      insertConv.run(id, title, root, null, ts, ts);
      insertMsg.run(`${id}-m0`, id, null, 'user', `请求 #${i + 1}`, '[]', '{}', ts);
      insertMsg.run(`${id}-m1`, id, null, 'assistant', `回复 #${i + 1}`, '[]', '{}', ts);
    }

    store.db.exec('COMMIT');
    store.event('u1-task-r-1', null, 'tool.started', { toolName: 'npm test' }, { runId: 'u1-run-running' });
  } catch (err) {
    store.db.exec('ROLLBACK');
    throw err;
  } finally {
    store.db.close();
  }

  return ids;
}

test('Static contract: U1 sidebar IDs, CSP, safe DOM APIs, and zero badge margin-right hover jitter', async () => {
  const html = await readFile(path.join(repoRoot, 'ui', 'index.html'), 'utf8');
  const appJs = await readFile(path.join(repoRoot, 'ui', 'app.js'), 'utf8');
  const sidebarModelJs = await readFile(path.join(repoRoot, 'ui', 'sidebar-model.js'), 'utf8');
  const styleCss = await readFile(path.join(repoRoot, 'ui', 'style.css'), 'utf8');

  for (const id of [
    'threads', 'thread-count', 'toggle-attention-filter-btn', 'attention-filter-count',
    'toggle-thread-filter-btn', 'add-project-btn', 'sidebar-filter-row', 'search-threads',
    'close-thread-filter-btn', 'sidebar-error', 'sidebar-resizer',
    'thread-action-menu', 'project-action-menu',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing required sidebar element id="${id}"`);
  }

  assert.match(html, /Content-Security-Policy" content="default-src 'self'/);
  for (const [name, src] of [['ui/app.js', appJs], ['ui/sidebar-model.js', sidebarModelJs]]) {
    assert.equal(
      /\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(src),
      false,
      `${name} must not assign innerHTML/outerHTML/insertAdjacentHTML`,
    );
  }

  assert.equal(
    /\.thread-row:hover\s+\.thread-badge[\s\S]{0,120}margin-right\s*:/.test(styleCss),
    false,
    'ui/style.css must not shift .thread-badge margin-right on hover',
  );
  assert.match(styleCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

test('sidebar-model pure attention filter counts attention threads and composes with search and project grouping', () => {
  const projA = '/virtual/orca-workbench';
  const projB = '/virtual/billing-service';
  const projEmpty = '/virtual/docs-only';

  const drafts = [
    { id: 'd-recent', title: '普通历史对话', projectRoot: projA, orderTs: 500, messages: [{ role: 'user', content: 'hi' }] },
    {
      id: 'd-running',
      title: '运行中任务',
      projectRoot: projA,
      orderTs: 400,
      plan: [{ taskId: 'tr1', state: 'RUNNING', objective: '跑测试' }],
    },
    {
      id: 'd-approval',
      title: '合并主分支',
      projectRoot: projA,
      orderTs: 300,
      plan: [{ taskId: 'ta1', state: 'WAITING_APPROVAL' }],
      approvals: [{ id: 'ap1', kind: 'git_merge', decision: 'pending', payload: { targetBranch: 'main' } }],
    },
    {
      id: 'd-question',
      title: '接口兼容确认',
      projectRoot: projA,
      orderTs: 200,
      plan: [{ taskId: 'tq1', state: 'WAITING_USER_INPUT' }],
      questions: [{ id: 'q1', taskId: 'tq1', status: 'pending', question: '是否保留旧参数？' }],
    },
    {
      id: 'd-failed',
      title: '支付回调异常',
      projectRoot: projB,
      orderTs: 100,
      plan: [{ taskId: 'tf1', state: 'FAILED', roleName: '后端' }],
    },
    { id: 'd-blank-inactive', body: '', messages: [], projectRoot: projB, orderTs: 900 },
    { id: 'd-failed', title: '重复ID忽略', projectRoot: projB, orderTs: 999, plan: [{ taskId: 'tf2', state: 'FAILED' }] },
  ];

  assert.equal(countAttentionThreads(drafts, { activeId: 'd-recent' }), 3);

  const onlyAttn = groupThreadsByProject(drafts, {
    projects: [projA, projB, projEmpty],
    activeProjectRoot: projA,
    attentionOnly: true,
    activeId: 'd-recent',
  });
  assert.deepEqual(onlyAttn.map(f => f.projectRoot), [projA, projB]);
  assert.deepEqual(onlyAttn[0].items.map(i => i.draft.id), ['d-approval', 'd-question']);
  assert.deepEqual(onlyAttn[1].items.map(i => i.draft.id), ['d-failed']);

  // Folder name search + attentionOnly must NOT leak non-attention threads
  const folderSearchAttn = groupThreadsByProject(drafts, {
    projects: [projA, projB, projEmpty],
    activeProjectRoot: projA,
    query: 'orca-workbench',
    attentionOnly: true,
    activeId: 'd-recent',
  });
  assert.equal(folderSearchAttn.length, 1);
  assert.deepEqual(folderSearchAttn[0].items.map(i => i.draft.id), ['d-approval', 'd-question']);

  // Thread search + attentionOnly narrows accurately
  const threadSearchAttn = groupThreadsByProject(drafts, {
    projects: [projA, projB],
    activeProjectRoot: projA,
    query: '支付回调',
    attentionOnly: true,
    activeId: 'd-recent',
  });
  assert.equal(threadSearchAttn.length, 1);
  assert.deepEqual(threadSearchAttn[0].items.map(i => i.draft.id), ['d-failed']);

  // Unmatched search + attentionOnly returns empty array cleanly
  const emptySearchAttn = groupThreadsByProject(drafts, {
    projects: [projA, projB],
    activeProjectRoot: projA,
    query: '不存在关键词',
    attentionOnly: true,
    activeId: 'd-recent',
  });
  assert.equal(emptySearchAttn.length, 0);
});

test('Electron E2E U1 Sidebar UX: density, non-color cues, <=1px hover stability, 200 threads, IME/keyboard, live status, and attention filter lifecycle', async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-sidebar-u1-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectA = path.join(baseTmp, 'orca-workbench');
  const projectB = path.join(baseTmp, 'analytics-service-monorepo-long-workspace-name');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectA, { recursive: true });
  await mkdir(projectB, { recursive: true });
  await writeFile(path.join(projectA, 'README.md'), '# Project A\n');
  await writeFile(path.join(projectB, 'README.md'), '# Project B\n');

  const ids = seedSidebarU1Db(userDataDir, projectA, projectB);
  const screenshotDir = process.env.SAVE_U1_SCREENSHOTS || '';
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: projectA });
  const child = spawnElectron(port, env, repoRoot);

  let cdp = null;
  let testErr = null;
  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 2,
      mobile: false,
    });

    const bootInfo = await cdp.eval(`(async () => {
      for (let i = 0; i < 200; i++) {
        if (
          typeof drafts !== 'undefined'
          && Array.isArray(drafts)
          && drafts.length >= 200
          && document.querySelector('[data-thread-id="${ids.approvalConv}"] .thread-row')
          && document.querySelector('[data-thread-id="${ids.projBFailedConv}"] .thread-row')
        ) {
          return {
            draftCount: drafts.length,
            hasRequire: typeof require !== 'undefined',
            hasProcess: typeof process !== 'undefined',
            attentionBtnCount: document.getElementById('attention-filter-count')?.textContent || '',
            threadCountText: document.getElementById('thread-count')?.textContent || '',
          };
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return null;
    })()`);
    assert.ok(bootInfo, 'App did not boot with 200 seeded conversations');
    assert.equal(bootInfo.hasRequire, false, 'Default Electron sandbox must remain active');
    assert.equal(bootInfo.hasProcess, false, 'Default Electron sandbox must remain active');
    assert.ok(bootInfo.draftCount >= 200);

    // Hydrate live in-session task question (startup recovery marks persisted WAITING_USER_INPUT tasks as INTERRUPTED)
    const hydratedAttnCount = await cdp.eval(`(async () => {
      const qDraft = drafts.find(d => d.id === '${ids.questionConv}');
      if (qDraft) {
        qDraft.plan = [{
          taskId: 'u1-task-q-1',
          state: 'WAITING_USER_INPUT',
          roleName: '架构师',
          objective: '确认是否保留旧版配置字段',
          pendingQuestion: {
            id: 'u1-q-1',
            taskId: 'u1-task-q-1',
            status: 'pending',
            question: '是否需要继续兼容旧版侧栏折叠存储格式？',
          },
        }];
        qDraft.questions = [{
          id: 'u1-q-1',
          taskId: 'u1-task-q-1',
          status: 'pending',
          question: '是否需要继续兼容旧版侧栏折叠存储格式？',
        }];
      }
      renderSidebarThreads();
      await new Promise(r => requestAnimationFrame(r));
      return document.getElementById('attention-filter-count')?.textContent || '';
    })()`);
    assert.equal(hydratedAttnCount, '4', 'Expected 4 initial attention threads across both projects');

    // 1. Viewport matrix: 1100 two-column (~464px center), 1280, 1440 x light/dark
    const captureScene = async (name, width, theme, inspectorOpen) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 820,
        deviceScaleFactor: 2,
        mobile: false,
      });
      const metrics = await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = '${theme}';
        showSidebar(true, false);
        showInspector(${inspectorOpen}, false);
        document.getElementById('threads').scrollTop = 0;
        await new Promise(r => setTimeout(r, 200));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

        const sidebarRect = document.querySelector('.sidebar').getBoundingClientRect();
        const mainRect = document.querySelector('.main-area').getBoundingClientRect();
        const approvalRow = document.querySelector('[data-thread-id="${ids.approvalConv}"] .thread-row');
        const questionRow = document.querySelector('[data-thread-id="${ids.questionConv}"] .thread-row');
        const runningRow = document.querySelector('[data-thread-id="${ids.runningConv}"] .thread-row');
        const failedRow = document.querySelector('[data-thread-id="${ids.failedConv}"] .thread-row');
        const recentZhRow = document.querySelector('[data-thread-id="${ids.longZhConv}"] .thread-row');
        const recentEnRow = document.querySelector('[data-thread-id="${ids.longEnConv}"] .thread-row');

        const rectOf = node => {
          const r = node.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        const menuRect = rectOf(approvalRow.querySelector('.thread-menu-btn'));
        const folderMenuRect = rectOf(document.querySelector('.project-folder-menu-btn'));

        return {
          sidebarW: Math.round(sidebarRect.width),
          mainW: Math.round(mainRect.width),
          recentZhH: Math.round(recentZhRow.getBoundingClientRect().height * 10) / 10,
          recentEnH: Math.round(recentEnRow.getBoundingClientRect().height * 10) / 10,
          recentSubDisplay: getComputedStyle(recentZhRow.querySelector('.thread-sub')).display,
          approvalH: Math.round(approvalRow.getBoundingClientRect().height * 10) / 10,
          questionH: Math.round(questionRow.getBoundingClientRect().height * 10) / 10,
          runningH: Math.round(runningRow.getBoundingClientRect().height * 10) / 10,
          failedH: Math.round(failedRow.getBoundingClientRect().height * 10) / 10,
          menuBtnW: Math.round(menuRect.w),
          menuBtnH: Math.round(menuRect.h),
          folderMenuBtnW: Math.round(folderMenuRect.w),
          folderMenuBtnH: Math.round(folderMenuRect.h),
          longZhTruncated: recentZhRow.querySelector('.thread-title').scrollWidth > recentZhRow.querySelector('.thread-title').clientWidth,
          longEnTruncated: recentEnRow.querySelector('.thread-title').scrollWidth > recentEnRow.querySelector('.thread-title').clientWidth,
          longZhFullTitle: recentZhRow.querySelector('.thread-item').title,
          longEnFullTitle: recentEnRow.querySelector('.thread-item').title,
          cues: {
            approval: approvalRow.querySelector('.thread-dot')?.dataset?.cueKind || '',
            question: questionRow.querySelector('.thread-dot')?.dataset?.cueKind || '',
            running: runningRow.querySelector('.thread-dot')?.dataset?.cueKind || '',
            failed: failedRow.querySelector('.thread-dot')?.dataset?.cueKind || '',
          },
          cueSvgSignatures: {
            approval: approvalRow.querySelector('.thread-dot svg')?.outerHTML || '',
            question: questionRow.querySelector('.thread-dot svg')?.outerHTML || '',
            running: runningRow.querySelector('.thread-dot svg')?.outerHTML || '',
            failed: failedRow.querySelector('.thread-dot svg')?.outerHTML || '',
          },
          sidebarHorizontalOverflow: document.getElementById('threads').scrollWidth > document.getElementById('threads').clientWidth + 1,
        };
      })()`);
      if (screenshotDir && name) {
        await cdp.screenshot(path.join(screenshotDir, `${name}.png`));
      }
      return metrics;
    };

    const m1100Light = await captureScene('after-1100-two-col-light', 1100, 'light', true);
    const m1100Dark = await captureScene('after-1100-two-col-dark', 1100, 'dark', true);
    const m1280Light = await captureScene('after-1280-light', 1280, 'light', false);
    const m1280Dark = await captureScene('after-1280-dark', 1280, 'dark', false);
    const m1440Light = await captureScene('after-1440-light', 1440, 'light', false);
    const m1440Dark = await captureScene('after-1440-dark', 1440, 'dark', false);

    assert.ok(Math.abs(m1100Light.mainW - 464) <= 4, `Expected 1100 two-col main ~464px, got ${m1100Light.mainW}`);
    assert.ok(Math.abs(m1100Dark.mainW - 464) <= 4, `Expected 1100 two-col dark main ~464px, got ${m1100Dark.mainW}`);

    for (const [label, m] of [
      ['1100-light', m1100Light],
      ['1100-dark', m1100Dark],
      ['1280-light', m1280Light],
      ['1280-dark', m1280Dark],
      ['1440-light', m1440Light],
      ['1440-dark', m1440Dark],
    ]) {
      assert.ok(m.recentZhH >= 32 && m.recentZhH <= 36, `${label}: regular zh row height ${m.recentZhH}px out of 32-36px`);
      assert.ok(m.recentEnH >= 32 && m.recentEnH <= 36, `${label}: regular en row height ${m.recentEnH}px out of 32-36px`);
      assert.equal(m.recentSubDisplay, 'none', `${label}: regular row must stay single-line`);
      assert.ok(m.approvalH <= 56 && m.questionH <= 56 && m.runningH <= 56 && m.failedH <= 56, `${label}: active/attention rows must be <= 2 lines`);
      assert.ok(m.menuBtnW >= 28 && m.menuBtnH >= 28, `${label}: thread menu click target ${m.menuBtnW}x${m.menuBtnH} < 28px`);
      assert.ok(m.folderMenuBtnW >= 28 && m.folderMenuBtnH >= 28, `${label}: folder menu click target ${m.folderMenuBtnW}x${m.folderMenuBtnH} < 28px`);
      assert.equal(m.longZhTruncated, true, `${label}: long zh title should truncate with ellipsis`);
      assert.equal(m.longEnTruncated, true, `${label}: long en title should truncate with ellipsis`);
      assert.ok(m.longZhFullTitle.includes('超长中文会话标题用于验证左侧栏单行省略号截断以及悬浮提示可查看完整全文内容无溢出'));
      assert.ok(m.longEnFullTitle.includes('DeterministicElectronSidebarLayoutVerificationWithLongUnbrokenEnglishIdentifierName2026'));
      assert.deepEqual(m.cues, { approval: 'approval', question: 'question', running: 'running', failed: 'failed' });
      const uniqueCueSvgs = new Set(Object.values(m.cueSvgSignatures));
      assert.equal(uniqueCueSvgs.size, 4, `${label}: running/question/approval/failed must have 4 distinct non-color SVG cues`);
      assert.equal(m.sidebarHorizontalOverflow, false, `${label}: sidebar list must not overflow horizontally`);
    }

    // 2. Real mouse hover, focus-within, and menu-open coordinate stability (<= 1px delta!)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await cdp.eval(`(async () => {
      document.documentElement.dataset.theme = 'light';
      showSidebar(true, false);
      showInspector(false, false);
      document.getElementById('threads').scrollTop = 0;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);

    // Move mouse away first so nothing is hovered
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 400 });
    await new Promise(r => setTimeout(r, 180));

    const measureRowCoords = async threadId => cdp.eval(`(() => {
      const entry = document.querySelector('[data-thread-id="${threadId}"]');
      const row = entry.querySelector('.thread-row');
      const nextEntry = entry.nextElementSibling;
      const pick = el => {
        if (!el || el.classList.contains('hidden')) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        row: pick(row),
        title: pick(row.querySelector('.thread-title')),
        dot: pick(row.querySelector('.thread-dot')),
        badge: pick(row.querySelector('.thread-badge')),
        sub: pick(row.querySelector('.thread-sub')),
        menuBtn: pick(row.querySelector('.thread-menu-btn')),
        nextRow: pick(nextEntry?.querySelector('.thread-row') || null),
      };
    })()`);

    const assertZeroJitter = (label, before, after) => {
      for (const part of ['row', 'title', 'dot', 'badge', 'nextRow']) {
        if (!before[part] && !after[part]) continue;
        assert.ok(before[part] && after[part], `${label}: ${part} presence changed`);
        for (const k of ['left', 'top', 'width', 'height']) {
          const delta = Math.abs(after[part][k] - before[part][k]);
          assert.ok(delta <= 1, `${label}: ${part}.${k} shifted by ${delta.toFixed(2)}px (>1px)`);
        }
      }
    };

    for (const tid of [ids.approvalConv, ids.questionConv, ids.runningConv, ids.longZhConv]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 400 });
      await new Promise(r => setTimeout(r, 160));
      const beforeHover = await measureRowCoords(tid);

      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(beforeHover.row.left + beforeHover.row.width / 2),
        y: Math.round(beforeHover.row.top + beforeHover.row.height / 2),
      });
      await new Promise(r => setTimeout(r, 200));
      const duringHover = await measureRowCoords(tid);
      assertZeroJitter(`hover:${tid}`, beforeHover, duringHover);

      // Focus-within check
      await cdp.eval(`document.querySelector('[data-thread-id="${tid}"] .thread-item').focus({ preventScroll: true })`);
      await new Promise(r => setTimeout(r, 150));
      const duringFocus = await measureRowCoords(tid);
      assertZeroJitter(`focus:${tid}`, beforeHover, duringFocus);

      // Menu-open check
      await cdp.eval(`document.querySelector('[data-thread-id="${tid}"] .thread-menu-btn').click()`);
      await new Promise(r => setTimeout(r, 150));
      const duringMenu = await measureRowCoords(tid);
      assertZeroJitter(`menu-open:${tid}`, beforeHover, duringMenu);

      if (screenshotDir && tid === ids.approvalConv) {
        await cdp.screenshot(path.join(screenshotDir, 'after-1280-hover-menu-light.png'));
      }

      // Close menu with Escape
      await cdp.eval(`document.getElementById('thread-action-menu').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
      await new Promise(r => setTimeout(r, 80));
    }

    // 3. Real-time status transition (running -> waiting approval -> completed recent)
    const liveStatusRes = await cdp.eval(`(async () => {
      const target = drafts.find(d => d.id === '${ids.runningConv}');
      const getSnap = () => {
        const row = document.querySelector('[data-thread-id="${ids.runningConv}"] .thread-row');
        return {
          group: row.dataset.group,
          cue: row.querySelector('.thread-dot')?.dataset?.cueKind || '',
          badge: row.querySelector('.thread-badge:not(.hidden)')?.textContent || '',
          height: Math.round(row.getBoundingClientRect().height * 10) / 10,
          attnCount: document.getElementById('attention-filter-count')?.textContent || '',
        };
      };
      const sRunning = getSnap();

      target.plan = [{ taskId: 'u1-task-r-1', state: 'WAITING_APPROVAL', kind: 'merge', waitingReason: '等待批准合并到 main' }];
      target.approvals = [{ id: 'ap-live-1', kind: 'git_merge', decision: 'pending', payload: { targetBranch: 'main' } }];
      target.runStatus = 'WAITING_APPROVAL';
      renderSidebarThreads();
      await new Promise(r => requestAnimationFrame(r));
      const sApproval = getSnap();

      target.plan = [{ taskId: 'u1-task-r-1', state: 'SUCCEEDED', objective: '运行侧栏回归测试' }];
      target.approvals = [];
      target.runStatus = 'COMPLETED';
      renderSidebarThreads();
      await new Promise(r => requestAnimationFrame(r));
      const sCompleted = getSnap();

      // Restore to running so subsequent checks stay clean
      target.plan = [{ taskId: 'u1-task-r-1', state: 'RUNNING', roleName: '前端工程师', objective: '运行侧栏回归测试', latestTool: 'npm test' }];
      target.runStatus = 'RUNNING';
      renderSidebarThreads();
      await new Promise(r => requestAnimationFrame(r));

      return { sRunning, sApproval, sCompleted };
    })()`);
    assert.equal(liveStatusRes.sRunning.cue, 'running');
    assert.equal(liveStatusRes.sRunning.attnCount, '4');
    assert.equal(liveStatusRes.sApproval.group, 'attention');
    assert.equal(liveStatusRes.sApproval.cue, 'approval');
    assert.equal(liveStatusRes.sApproval.badge, '待审批');
    assert.equal(liveStatusRes.sApproval.attnCount, '5');
    assert.equal(liveStatusRes.sCompleted.group, 'recent');
    assert.equal(liveStatusRes.sCompleted.cue, 'none');
    assert.ok(liveStatusRes.sCompleted.height >= 32 && liveStatusRes.sCompleted.height <= 36);
    assert.equal(liveStatusRes.sCompleted.attnCount, '4');

    // 4. Keyboard navigation, subtask expand, inline rename + IME, and search IME
    const kbdImeRes = await cdp.eval(`(async () => {
      const nav = document.getElementById('threads');
      const firstFolder = nav.querySelector('.project-folder-toggle');
      firstFolder.focus();
      firstFolder.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      const movedToThread = document.activeElement?.classList?.contains('thread-item') || false;

      // Expand subtasks with ArrowRight on approval thread
      const apItem = document.querySelector('[data-thread-id="${ids.approvalConv}"] .thread-item');
      apItem.focus();
      apItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));
      const subExpanded = document.querySelector('[data-thread-id="${ids.approvalConv}"] .thread-expand-btn')?.getAttribute('aria-expanded') === 'true';
      apItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));
      const subCollapsedAgain = document.querySelector('[data-thread-id="${ids.approvalConv}"] .thread-expand-btn')?.getAttribute('aria-expanded') === 'false';

      // Inline rename IME guard: Enter/Escape during composition must NOT commit or cancel
      const zhEntry = document.querySelector('[data-thread-id="${ids.longZhConv}"]');
      zhEntry.querySelector('.thread-menu-btn').click();
      await new Promise(r => setTimeout(r, 40));
      const renameBtn = [...document.querySelectorAll('#thread-action-menu .thread-menu-item')].find(b => b.textContent.includes('重命名'));
      renameBtn.click();
      await new Promise(r => setTimeout(r, 40));
      const renameInput = zhEntry.querySelector('.thread-rename-input');
      renameInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      renameInput.value = 'zhongwen';
      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
      const stillEditingDuringIme = editingThreadId === '${ids.longZhConv}';
      renameInput.value = '中文输入法重命名验证';
      renameInput.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));
      const closedAfterEsc = editingThreadId === null;

      // Search input IME guard
      document.getElementById('toggle-thread-filter-btn').click();
      await new Promise(r => setTimeout(r, 40));
      const searchEl = document.getElementById('search-threads');
      const countBeforeIme = document.querySelectorAll('#threads .thread-entry').length;
      searchEl.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      searchEl.value = 'zhifu';
      searchEl.dispatchEvent(new Event('input', { bubbles: true }));
      const countDuringIme = document.querySelectorAll('#threads .thread-entry').length;
      searchEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
      const filterStillOpenDuringIme = !document.getElementById('sidebar-filter-row').classList.contains('hidden');
      searchEl.value = '支付回调';
      searchEl.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
      const countAfterImeCommit = document.querySelectorAll('#threads .thread-entry').length;
      searchEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));

      return {
        movedToThread,
        subExpanded,
        subCollapsedAgain,
        stillEditingDuringIme,
        closedAfterEsc,
        countBeforeIme,
        countDuringIme,
        filterStillOpenDuringIme,
        countAfterImeCommit,
      };
    })()`);
    assert.equal(kbdImeRes.movedToThread, true);
    assert.equal(kbdImeRes.subExpanded, true);
    assert.equal(kbdImeRes.subCollapsedAgain, true);
    assert.equal(kbdImeRes.stillEditingDuringIme, true);
    assert.equal(kbdImeRes.closedAfterEsc, true);
    assert.equal(kbdImeRes.countDuringIme, kbdImeRes.countBeforeIme, 'IME pre-commit input should not prematurely filter');
    assert.equal(kbdImeRes.filterStillOpenDuringIme, true, 'Escape during IME composition must not close search bar');
    assert.equal(kbdImeRes.countAfterImeCommit, 1);

    // 4b. Sidebar resizer drag/keyboard still works and restores default on dblclick
    const resizeRes = await cdp.eval(`(async () => {
      const resizer = document.getElementById('sidebar-resizer');
      const sidebarEl = document.querySelector('.sidebar');
      const wBefore = Math.round(sidebarEl.getBoundingClientRect().width);
      resizer.focus();
      resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }));
      await new Promise(r => requestAnimationFrame(r));
      const wWider = Math.round(sidebarEl.getBoundingClientRect().width);
      resizer.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      await new Promise(r => requestAnimationFrame(r));
      const wReset = Math.round(sidebarEl.getBoundingClientRect().width);
      return { wBefore, wWider, wReset };
    })()`);
    assert.ok(resizeRes.wWider > resizeRes.wBefore, `Sidebar should widen via resizer (${resizeRes.wBefore} -> ${resizeRes.wWider})`);
    assert.equal(resizeRes.wReset, 256, `Sidebar dblclick should restore default 256px, got ${resizeRes.wReset}`);

    // 5. Attention filter lifecycle: preserve active, draft, collapse preference, scroll restore, search combo, empty clear, switch, and delete
    const filterLifecycle = await cdp.eval(`(async () => {
      const nav = document.getElementById('threads');
      const draftTa = document.getElementById('draft');
      const attnBtn = document.getElementById('toggle-attention-filter-btn');

      // Select a regular conversation and type unsent draft
      document.querySelector('[data-thread-id="${ids.longZhConv}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 80));
      draftTa.value = '未发送草稿_U1_PRESERVE';
      draftTa.dispatchEvent(new Event('input', { bubbles: true }));
      const activeBefore = active;

      // Collapse Project B
      const projBFolder = [...nav.querySelectorAll('.project-folder')].find(f => f.dataset.projectRoot === ${JSON.stringify(projectB)});
      projBFolder.querySelector('.project-folder-toggle').click();
      await new Promise(r => setTimeout(r, 40));
      const projBCollapsedBefore = projBFolder.querySelector('.project-folder-toggle').getAttribute('aria-expanded') === 'false';

      // Scroll sidebar down inside 200-thread list
      nav.scrollTop = 260;
      await new Promise(r => setTimeout(r, 40));
      const scrollBeforeFilter = nav.scrollTop;
      const persistedStorageBefore = localStorage.getItem('orca.collapsedProjects');

      // Enable attention filter
      attnBtn.click();
      await new Promise(r => setTimeout(r, 50));
      const attnPressed = attnBtn.getAttribute('aria-pressed');
      const attnVisibleIds = [...nav.querySelectorAll('.thread-entry')].map(e => e.dataset.threadId);
      const activeUnchanged = active === activeBefore;
      const draftUnchanged = draftTa.value === '未发送草稿_U1_PRESERVE';
      const projAFolder = [...nav.querySelectorAll('.project-folder')]
        .find(f => f.dataset.projectRoot === ${JSON.stringify(projectA)});
      const projBFolderFiltered = [...nav.querySelectorAll('.project-folder')]
        .find(f => f.dataset.projectRoot === ${JSON.stringify(projectB)});
      const projBExpandedWhileFiltered = projBFolderFiltered
        ?.querySelector('.project-folder-toggle')?.getAttribute('aria-expanded') === 'true';
      const collapsePrefUntouched = collapsedProjects.has(${JSON.stringify(projectB)})
        && !collapsedProjects.has(${JSON.stringify(projectA)});
      const threadCountHiddenDuringAttn = document.getElementById('thread-count').classList.contains('hidden');
      const attnBadgeText = document.getElementById('attention-filter-count').textContent;

      // Mouse click temporary collapse/expand on Project A while filtered (must NOT touch localStorage)
      const projAToggle = projAFolder.querySelector('.project-folder-toggle');
      projAToggle.click();
      await new Promise(r => setTimeout(r, 40));
      const projATempCollapsed = projAToggle.getAttribute('aria-expanded') === 'false'
        && projAFolder.querySelector('.project-folder-list').classList.contains('hidden');
      const storageAfterMouseCollapse = localStorage.getItem('orca.collapsedProjects');
      const persistentHasProjA = collapsedProjects.has(${JSON.stringify(projectA)});
      projAToggle.click();
      await new Promise(r => setTimeout(r, 40));
      const projATempReExpanded = projAToggle.getAttribute('aria-expanded') === 'true'
        && !projAFolder.querySelector('.project-folder-list').classList.contains('hidden');

      // Keyboard ArrowLeft / ArrowRight temporary collapse/expand on Project B while filtered
      const projBToggle = projBFolderFiltered.querySelector('.project-folder-toggle');
      projBToggle.focus();
      projBToggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));
      const projBTempCollapsedByLeft = projBToggle.getAttribute('aria-expanded') === 'false'
        && projBFolderFiltered.querySelector('.project-folder-list').classList.contains('hidden');
      projBToggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));
      const projBTempExpandedByRight = projBToggle.getAttribute('aria-expanded') === 'true'
        && !projBFolderFiltered.querySelector('.project-folder-list').classList.contains('hidden');
      const storageAfterKbdCollapse = localStorage.getItem('orca.collapsedProjects');

      return {
        projBCollapsedBefore,
        scrollBeforeFilter,
        persistedStorageBefore,
        attnPressed,
        attnVisibleIds,
        activeUnchanged,
        draftUnchanged,
        projBExpandedWhileFiltered,
        collapsePrefUntouched,
        threadCountHiddenDuringAttn,
        attnBadgeText,
        projATempCollapsed,
        storageAfterMouseCollapse,
        persistentHasProjA,
        projATempReExpanded,
        projBTempCollapsedByLeft,
        projBTempExpandedByRight,
        storageAfterKbdCollapse,
      };
    })()`);

    assert.equal(filterLifecycle.projBCollapsedBefore, true);
    assert.ok(filterLifecycle.scrollBeforeFilter >= 250, `Expected scrolled list >=250, got ${filterLifecycle.scrollBeforeFilter}`);
    assert.equal(filterLifecycle.attnPressed, 'true');
    assert.deepEqual(
      new Set(filterLifecycle.attnVisibleIds),
      new Set([ids.approvalConv, ids.questionConv, ids.failedConv, ids.projBFailedConv]),
    );
    assert.equal(filterLifecycle.activeUnchanged, true, 'Toggling attention filter must not alter active conversation');
    assert.equal(filterLifecycle.draftUnchanged, true, 'Toggling attention filter must not alter composer draft');
    assert.equal(filterLifecycle.projBExpandedWhileFiltered, true, 'Collapsed project with matching attention threads must initially show expanded');
    assert.equal(filterLifecycle.collapsePrefUntouched, true, 'Collapsed preference must remain untouched');
    assert.equal(filterLifecycle.threadCountHiddenDuringAttn, true, 'Duplicate #thread-count badge must hide while attention filter is active');
    assert.equal(filterLifecycle.attnBadgeText, '4', 'Attention badge must show single clear match count');
    assert.equal(filterLifecycle.projATempCollapsed, true, 'Mouse click must temporarily collapse folder during filter');
    assert.equal(filterLifecycle.persistentHasProjA, false, 'Temporary collapse during filter must not mutate persistent collapsedProjects');
    assert.equal(filterLifecycle.storageAfterMouseCollapse, filterLifecycle.persistedStorageBefore, 'Temporary mouse collapse must not write localStorage');
    assert.equal(filterLifecycle.projATempReExpanded, true, 'Mouse click must re-expand temporarily collapsed folder during filter');
    assert.equal(filterLifecycle.projBTempCollapsedByLeft, true, 'ArrowLeft must temporarily collapse folder during filter');
    assert.equal(filterLifecycle.projBTempExpandedByRight, true, 'ArrowRight must temporarily expand folder during filter');
    assert.equal(filterLifecycle.storageAfterKbdCollapse, filterLifecycle.persistedStorageBefore, 'Temporary keyboard collapse must not write localStorage');

    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'after-1280-attention-filter-light.png'));
    }

    // Empty filter state + combined attention/search single match ratio + clear button + restore
    const emptyAndRestore = await cdp.eval(`(async () => {
      const nav = document.getElementById('threads');
      document.getElementById('toggle-thread-filter-btn').click();
      await new Promise(r => setTimeout(r, 40));
      const searchEl = document.getElementById('search-threads');
      searchEl.value = '支付回调';
      searchEl.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
      const matchedComboCount = document.getElementById('attention-filter-count').textContent;
      const threadCountHiddenCombo = document.getElementById('thread-count').classList.contains('hidden');

      searchEl.value = 'NoSuchAttentionMatchXYZ';
      searchEl.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 50));
      const hasEmptyBox = Boolean(nav.querySelector('.sidebar-empty-filter'));
      const clearBtn = document.getElementById('clear-sidebar-filter-btn');
      const clearBtnLabel = clearBtn?.textContent || '';
      const emptyComboCount = document.getElementById('attention-filter-count').textContent;
      return { matchedComboCount, threadCountHiddenCombo, hasEmptyBox, clearBtnLabel, emptyComboCount };
    })()`);
    assert.equal(emptyAndRestore.matchedComboCount, '1/4');
    assert.equal(emptyAndRestore.threadCountHiddenCombo, true);
    assert.equal(emptyAndRestore.hasEmptyBox, true);
    assert.equal(emptyAndRestore.clearBtnLabel, '清除筛选');
    assert.equal(emptyAndRestore.emptyComboCount, '0/4');

    if (screenshotDir) {
      await cdp.eval(`document.documentElement.dataset.theme = 'dark'`);
      await new Promise(r => setTimeout(r, 200));
      await cdp.screenshot(path.join(screenshotDir, 'after-1280-attention-filter-empty-dark.png'));
      await cdp.eval(`document.documentElement.dataset.theme = 'light'`);
      await new Promise(r => setTimeout(r, 200));
    }

    // Clear via empty state button -> restores scroll, collapse pref, localStorage, visible #thread-count, active, draft
    const afterClear = await cdp.eval(`(async () => {
      const nav = document.getElementById('threads');
      document.getElementById('clear-sidebar-filter-btn').click();
      await new Promise(r => setTimeout(r, 60));
      const projAFolder = [...nav.querySelectorAll('.project-folder')].find(f => f.dataset.projectRoot === ${JSON.stringify(projectA)});
      const projBFolder = [...nav.querySelectorAll('.project-folder')].find(f => f.dataset.projectRoot === ${JSON.stringify(projectB)});
      return {
        attnPressed: document.getElementById('toggle-attention-filter-btn').getAttribute('aria-pressed'),
        searchVal: document.getElementById('search-threads').value,
        threadCountVisibleAgain: !document.getElementById('thread-count').classList.contains('hidden'),
        projAExpandedRestored: projAFolder?.querySelector('.project-folder-toggle')?.getAttribute('aria-expanded') === 'true',
        projBCollapsedRestored: projBFolder?.querySelector('.project-folder-toggle')?.getAttribute('aria-expanded') === 'false',
        storageAfterRestore: localStorage.getItem('orca.collapsedProjects'),
        scrollRestored: nav.scrollTop,
        activeId: active,
        draftVal: document.getElementById('draft').value,
      };
    })()`);
    assert.equal(afterClear.attnPressed, 'false');
    assert.equal(afterClear.searchVal, '');
    assert.equal(afterClear.threadCountVisibleAgain, true);
    assert.equal(afterClear.projAExpandedRestored, true, 'Project A expanded preference must restore after clearing filter');
    assert.equal(afterClear.projBCollapsedRestored, true, 'Project B collapse preference must restore after clearing filter');
    assert.equal(afterClear.storageAfterRestore, filterLifecycle.persistedStorageBefore, 'localStorage collapse preference must stay identical after filter lifecycle');
    assert.ok(Math.abs(afterClear.scrollRestored - filterLifecycle.scrollBeforeFilter) <= 2, `Expected scroll restored ~${filterLifecycle.scrollBeforeFilter}, got ${afterClear.scrollRestored}`);
    assert.equal(afterClear.activeId, ids.longZhConv);
    assert.equal(afterClear.draftVal, '未发送草稿_U1_PRESERVE');

    // 5b. Query-only filter temporary collapse & restore without touching localStorage
    const queryTempCollapse = await cdp.eval(`(async () => {
      const nav = document.getElementById('threads');
      const storageBefore = localStorage.getItem('orca.collapsedProjects');
      document.getElementById('toggle-thread-filter-btn').click();
      await new Promise(r => setTimeout(r, 40));
      const searchEl = document.getElementById('search-threads');
      searchEl.value = 'orca-workbench';
      searchEl.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
      const projAFolder = [...nav.querySelectorAll('.project-folder')].find(f => f.dataset.projectRoot === ${JSON.stringify(projectA)});
      const toggle = projAFolder.querySelector('.project-folder-toggle');
      toggle.click();
      await new Promise(r => setTimeout(r, 40));
      const collapsedInQuery = toggle.getAttribute('aria-expanded') === 'false';
      const storageInQuery = localStorage.getItem('orca.collapsedProjects');
      // Clear search via Escape -> restores persistent Project A expanded & Project B collapsed
      searchEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 60));
      const projAExpandedAfter = [...nav.querySelectorAll('.project-folder')]
        .find(f => f.dataset.projectRoot === ${JSON.stringify(projectA)})
        ?.querySelector('.project-folder-toggle')?.getAttribute('aria-expanded') === 'true';
      const projBCollapsedAfter = [...nav.querySelectorAll('.project-folder')]
        .find(f => f.dataset.projectRoot === ${JSON.stringify(projectB)})
        ?.querySelector('.project-folder-toggle')?.getAttribute('aria-expanded') === 'false';
      return { collapsedInQuery, storageUnchanged: storageInQuery === storageBefore, projAExpandedAfter, projBCollapsedAfter };
    })()`);
    assert.equal(queryTempCollapse.collapsedInQuery, true);
    assert.equal(queryTempCollapse.storageUnchanged, true);
    assert.equal(queryTempCollapse.projAExpandedAfter, true);
    assert.equal(queryTempCollapse.projBCollapsedAfter, true);

    // 5c. Minimum 200px sidebar width with 3-digit counts: header search & add buttons must NOT overflow or overlap
    const narrowHeaderRes = await cdp.eval(`(async () => {
      applySidebarWidth(200, { persist: false, updatePreferred: true });
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const measureHeader = () => {
        const sidebarRect = document.querySelector('.sidebar').getBoundingClientRect();
        const head = document.querySelector('.sidebar-projects-head');
        const headRect = head.getBoundingClientRect();
        const titleRect = head.querySelector('.sidebar-projects-title').getBoundingClientRect();
        const attnRect = document.getElementById('toggle-attention-filter-btn').getBoundingClientRect();
        const countEl = document.getElementById('thread-count');
        const countRect = countEl.classList.contains('hidden') ? null : countEl.getBoundingClientRect();
        const searchRect = document.getElementById('toggle-thread-filter-btn').getBoundingClientRect();
        const addRect = document.getElementById('add-project-btn').getBoundingClientRect();
        return {
          sidebarW: Math.round(sidebarRect.width),
          headOverflow: head.scrollWidth > head.clientWidth + 1,
          headRightInside: headRect.right <= sidebarRect.right + 0.5,
          searchInside: searchRect.left >= sidebarRect.left && searchRect.right <= sidebarRect.right + 0.5,
          addInside: addRect.left >= sidebarRect.left && addRect.right <= sidebarRect.right + 0.5,
          noOverlapTitleAttn: titleRect.right <= attnRect.left + 0.5,
          noOverlapAttnNext: countRect
            ? (attnRect.right <= countRect.left + 0.5 && countRect.right <= searchRect.left + 0.5)
            : (attnRect.right <= searchRect.left + 0.5),
          noOverlapSearchAdd: searchRect.right <= addRect.left + 0.5,
          addRightDeltaFromSidebar: Math.round((sidebarRect.right - addRect.right) * 10) / 10,
        };
      };

      // Simulate 3-digit attention count + 3-digit total count simultaneously at 200px sidebar
      const attnCountEl = document.getElementById('attention-filter-count');
      const threadCountEl = document.getElementById('thread-count');
      const origAttn = attnCountEl.textContent;
      const origThread = threadCountEl.textContent;
      attnCountEl.textContent = '128';
      threadCountEl.textContent = '200';
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const threeDigitUnfiltered = measureHeader();

      // Also verify 3-digit filtered ratio (128/128) at 200px sidebar
      threadCountEl.classList.add('hidden');
      attnCountEl.textContent = '128/128';
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const threeDigitFiltered = measureHeader();

      attnCountEl.textContent = origAttn;
      threadCountEl.textContent = origThread;
      threadCountEl.classList.remove('hidden');
      return { threeDigitUnfiltered, threeDigitFiltered };
    })()`);

    for (const [label, m] of [
      ['200px-3digit-unfiltered', narrowHeaderRes.threeDigitUnfiltered],
      ['200px-3digit-filtered', narrowHeaderRes.threeDigitFiltered],
    ]) {
      assert.equal(m.sidebarW, 200, `${label}: sidebar width should be 200px`);
      assert.equal(m.headOverflow, false, `${label}: header must not overflow horizontally`);
      assert.equal(m.headRightInside, true, `${label}: header right edge must stay within sidebar`);
      assert.equal(m.searchInside, true, `${label}: search button must stay within sidebar`);
      assert.equal(m.addInside, true, `${label}: add-project button must stay within sidebar`);
      assert.equal(m.noOverlapTitleAttn, true, `${label}: title and attention chip must not overlap`);
      assert.equal(m.noOverlapAttnNext, true, `${label}: attention chip and next element must not overlap`);
      assert.equal(m.noOverlapSearchAdd, true, `${label}: search and add-project buttons must not overlap`);
    }

    if (screenshotDir) {
      await cdp.eval(`(async () => {
        document.getElementById('attention-filter-count').textContent = '128';
        document.getElementById('thread-count').textContent = '200';
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
      await cdp.screenshot(path.join(screenshotDir, 'after-200px-3digit-light.png'));
      await cdp.eval(`(async () => {
        applySidebarWidth(256, { persist: false, updatePreferred: true });
        renderSidebarThreads();
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
    } else {
      await cdp.eval(`applySidebarWidth(256, { persist: false, updatePreferred: true })`);
    }

    // Switch & Delete while filtered, then restore
    const filterSwitchDelete = await cdp.eval(`(async () => {
      const nav = document.getElementById('threads');
      const attnBtn = document.getElementById('toggle-attention-filter-btn');
      attnBtn.click();
      await new Promise(r => setTimeout(r, 50));

      // Switch to questionConv while filtered
      document.querySelector('[data-thread-id="${ids.questionConv}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 80));
      const switchedActive = active === '${ids.questionConv}';

      // Delete failedConv while filtered
      const failedEntry = document.querySelector('[data-thread-id="${ids.failedConv}"]');
      failedEntry.querySelector('.thread-menu-btn').click();
      await new Promise(r => setTimeout(r, 40));
      const delBtn = [...document.querySelectorAll('#thread-action-menu .thread-menu-item')].find(b => b.textContent.includes('删除'));
      delBtn.click();
      await new Promise(r => setTimeout(r, 50));
      document.getElementById('confirm-dialog-confirm').click();

      for (let i = 0; i < 40; i++) {
        if (!drafts.some(d => d.id === '${ids.failedConv}')) break;
        await new Promise(r => setTimeout(r, 60));
      }
      await new Promise(r => setTimeout(r, 60));

      const countAfterDelete = document.getElementById('attention-filter-count').textContent;
      const stillFilteredAfterDelete = attnBtn.getAttribute('aria-pressed') === 'true';
      const remainingAttnIds = [...nav.querySelectorAll('.thread-entry')].map(e => e.dataset.threadId);

      // Toggle off filter -> full list restored (199 remaining), Project B still collapsed
      attnBtn.click();
      await new Promise(r => setTimeout(r, 60));
      const totalAfterRestore = drafts.length;
      const projBCollapsedAfterRestore = [...nav.querySelectorAll('.project-folder')]
        .find(f => f.dataset.projectRoot === ${JSON.stringify(projectB)})
        ?.querySelector('.project-folder-toggle')?.getAttribute('aria-expanded') === 'false';

      return {
        switchedActive,
        countAfterDelete,
        stillFilteredAfterDelete,
        remainingAttnIds,
        totalAfterRestore,
        projBCollapsedAfterRestore,
      };
    })()`);

    assert.equal(filterSwitchDelete.switchedActive, true);
    assert.equal(filterSwitchDelete.countAfterDelete, '3');
    assert.equal(filterSwitchDelete.stillFilteredAfterDelete, true);
    assert.equal(filterSwitchDelete.remainingAttnIds.includes(ids.failedConv), false);
    assert.equal(filterSwitchDelete.remainingAttnIds.length, 3);
    assert.equal(filterSwitchDelete.totalAfterRestore, bootInfo.draftCount - 1);
    assert.equal(filterSwitchDelete.projBCollapsedAfterRestore, true);

    assert.deepEqual(cdp.exceptions, [], `Unexpected page exceptions: ${cdp.exceptions.join('; ')}`);
  } catch (err) {
    testErr = err;
    throw err;
  } finally {
    await stopElectronChild(child, cdp);
    assert.equal(isProcessGroupAlive(child.pid), false, 'Electron child process group must exit cleanly');
    if (!testErr) {
      await removeTempDir(baseTmp);
    }
  }
});
