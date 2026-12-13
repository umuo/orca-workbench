import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from '../runtime/orchestration-directive.mjs';
import {
  CdpClient,
  buildElectronTestEnv,
  getFreePort,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForBootReady,
  waitForPageTarget,
} from './electron-test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function createRichGitFixture(baseDir) {
  const bareDir = path.join(baseDir, 'origin.git');
  const bareSameDir = path.join(baseDir, 'origin-same.git');
  const repoDir = path.join(baseDir, 'repo-rich');
  const sameNameRepoDir = path.join(baseDir, 'repo-same-branch');
  const emptyRepoDir = path.join(baseDir, 'repo-empty');
  const nonGitDir = path.join(baseDir, 'dir-non-git');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(bareSameDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(sameNameRepoDir, { recursive: true });
  mkdirSync(emptyRepoDir, { recursive: true });
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(path.join(nonGitDir, 'notes.txt'), 'not a git repository\n', 'utf8');

  // Clean empty git repo
  const git = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git(['init', '-b', 'main'], emptyRepoDir);
  git(['config', 'user.email', 'u3-test@example.com'], emptyRepoDir);
  git(['config', 'user.name', 'U3 Test'], emptyRepoDir);
  writeFileSync(path.join(emptyRepoDir, 'README.md'), '# Clean Repo\n', 'utf8');
  git(['add', '-A'], emptyRepoDir);
  git(['commit', '-m', 'init clean'], emptyRepoDir);

  // Second dirty git repo with SAME branch name (feat/u3-changes-review) and SAME file path (src/diff-engine.js)
  git(['init', '--bare', '-b', 'main'], bareSameDir);
  git(['init', '-b', 'main'], sameNameRepoDir);
  git(['config', 'user.email', 'u3-test@example.com'], sameNameRepoDir);
  git(['config', 'user.name', 'U3 Test'], sameNameRepoDir);
  mkdirSync(path.join(sameNameRepoDir, 'src'), { recursive: true });
  writeFileSync(path.join(sameNameRepoDir, 'src', 'diff-engine.js'), 'export const repoC = "baseline";\n', 'utf8');
  git(['add', '-A'], sameNameRepoDir);
  git(['commit', '-m', 'init repo C'], sameNameRepoDir);
  git(['remote', 'add', 'origin', bareSameDir], sameNameRepoDir);
  git(['push', '-u', 'origin', 'main'], sameNameRepoDir);
  git(['checkout', '-b', 'feat/u3-changes-review'], sameNameRepoDir);
  writeFileSync(path.join(sameNameRepoDir, 'src', 'diff-engine.js'), 'export const repoC = "REPO_C_UNIQUE_CONTENT";\n', 'utf8');

  // Rich git repo with bare origin, feature branch, 4 secondary worktrees, dual-scope & long Chinese path
  git(['init', '--bare', '-b', 'main'], bareDir);
  git(['init', '-b', 'main'], repoDir);
  git(['config', 'user.email', 'u3-test@example.com'], repoDir);
  git(['config', 'user.name', 'U3 Test'], repoDir);
  git(['config', 'core.quotepath', 'false'], repoDir);

  const cnDir = path.join(repoDir, 'src', '模块管理', '差异审查与工作区变更');
  mkdirSync(cnDir, { recursive: true });
  mkdirSync(path.join(repoDir, 'ui'), { recursive: true });
  mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

  writeFileSync(path.join(repoDir, 'README.md'), '# U3 Changes & Diff Fixture\n', 'utf8');
  writeFileSync(path.join(repoDir, 'src', 'diff-engine.js'), [
    'export function parseBlock(input) {',
    '  const lines = String(input || "").split("\\n");',
    '  return lines.filter(Boolean);',
    '}',
    '',
    'export function formatHeader(name) {',
    '  return `file:${name}`;',
    '}',
    '',
    'export function computeSummary(a, b) {',
    '  return { added: a, removed: b };',
    '}',
    '',
  ].join('\n'), 'utf8');
  writeFileSync(path.join(cnDir, '超长中文目录路径下的配置文件校验器.js'), 'export const validateConfig = cfg => Boolean(cfg);\n', 'utf8');
  writeFileSync(path.join(repoDir, 'src', 'obsolete-legacy.js'), 'export const legacy = true;\n', 'utf8');
  writeFileSync(path.join(repoDir, 'src', 'old-name.js'), 'export const helperName = "old";\n', 'utf8');
  writeFileSync(path.join(repoDir, 'ui', 'panel-a.js'), 'export const panelA = 1;\n', 'utf8');
  writeFileSync(path.join(repoDir, 'ui', 'panel-b.js'), 'export const panelB = 2;\n', 'utf8');

  git(['add', '-A'], repoDir);
  git(['commit', '-m', 'init baseline'], repoDir);
  git(['remote', 'add', 'origin', bareDir], repoDir);
  git(['push', '-u', 'origin', 'main'], repoDir);

  git(['checkout', '-b', 'feat/u3-changes-review'], repoDir);
  writeFileSync(path.join(repoDir, 'README.md'), '# U3 Changes & Diff Fixture\n\nFeature branch ready.\n', 'utf8');
  git(['add', 'README.md'], repoDir);
  git(['commit', '-m', 'feat: branch commit'], repoDir);

  const wtRoot = path.join(baseDir, 'linked-worktrees');
  mkdirSync(wtRoot, { recursive: true });
  for (let i = 1; i <= 4; i++) {
    const wtPath = path.join(wtRoot, `wt-branch-${i}`);
    git(['worktree', 'add', '-b', `sa/u3/worker-slot-0${i}`, wtPath], repoDir);
    if (i === 1) {
      writeFileSync(path.join(wtPath, 'wt-dirty.txt'), 'uncommitted worktree change\n', 'utf8');
    }
  }

  // Stage subset (diff-engine.js staged hunk + new-helper.js + renamed-util.js)
  writeFileSync(path.join(repoDir, 'src', 'diff-engine.js'), [
    'export function parseBlock(input) {',
    '  // Staged hunk: normalize CRLF before splitting lines',
    '  const lines = String(input || "").replace(/\\r\\n/g, "\\n").split("\\n");',
    '  return lines.filter(Boolean);',
    '}',
    '',
    'export function formatHeader(name) {',
    '  return `file:${name}`;',
    '}',
    '',
    'export function computeSummary(a, b) {',
    '  return { added: a, removed: b };',
    '}',
    '',
  ].join('\n'), 'utf8');
  writeFileSync(path.join(repoDir, 'src', 'new-helper.js'), 'export const stagedNewHelper = () => "ready";\n', 'utf8');
  git(['mv', 'src/old-name.js', 'src/renamed-util.js'], repoDir);
  git(['add', 'src/diff-engine.js', 'src/new-helper.js', 'src/renamed-util.js'], repoDir);

  // Unstaged edits (including 2 unstaged hunks + 185-char long line on diff-engine.js)
  writeFileSync(path.join(repoDir, 'src', 'diff-engine.js'), [
    'export function parseBlock(input) {',
    '  // Staged hunk: normalize CRLF before splitting lines',
    '  const lines = String(input || "").replace(/\\r\\n/g, "\\n").split("\\n");',
    '  return lines.filter(Boolean);',
    '}',
    '',
    'export function formatHeader(name) {',
    '  const longAuditDescriptor = "u3_horizontal_scroll_isolation_verification_token_abcdefghijklmnopqrstuvwxyz_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_long_line_must_scroll_only_inside_diff_code_viewport";',
    '  return `${longAuditDescriptor}:${name}`;',
    '}',
    '',
    'export function computeSummary(a, b) {',
    '  const total = Number(a || 0) + Number(b || 0);',
    '  return { added: a, removed: b, total };',
    '}',
    '',
  ].join('\n'), 'utf8');
  writeFileSync(path.join(cnDir, '超长中文目录路径下的配置文件校验器.js'), 'export const validateConfig = cfg => Boolean(cfg && cfg.version >= 2);\n', 'utf8');
  unlinkSync(path.join(repoDir, 'src', 'obsolete-legacy.js'));
  writeFileSync(path.join(repoDir, 'docs', '新增审阅说明.md'), '# 新增审阅说明\n\n未跟踪文件验证。\n', 'utf8');
  writeFileSync(path.join(repoDir, 'ui', 'panel-a.js'), 'export const panelA = 101;\n', 'utf8');
  writeFileSync(path.join(repoDir, 'ui', 'panel-b.js'), 'export const panelB = 202;\n', 'utf8');

  return { repoDir, sameNameRepoDir, emptyRepoDir, nonGitDir, wtRoot };
}

const MEASURE_CHANGES_EXPR = `(() => {
  const pane = document.getElementById('ins-changes');
  const viewport = document.querySelector('.inspector-body') || pane;
  const ins = document.getElementById('inspector');
  const vpRect = viewport ? viewport.getBoundingClientRect() : null;
  const insRect = ins ? ins.getBoundingClientRect() : null;
  const listEl = document.getElementById('changed-files-list');
  const listRect = listEl ? listEl.getBoundingClientRect() : vpRect;
  const clipTop = vpRect && listRect ? Math.max(vpRect.top, listRect.top) : 0;
  const clipBottom = vpRect && listRect ? Math.min(vpRect.bottom, listRect.bottom) : 0;
  const rows = [...document.querySelectorAll('#changed-files-list .file-change-row')];
  const visibleFirstScreenRows = rows.filter(r => {
    const rect = r.getBoundingClientRect();
    return rect.height > 0 && rect.top >= clipTop - 1 && rect.bottom <= clipBottom + 1;
  });
  const diffBox = document.getElementById('diff-viewer-box');
  const diffOpen = Boolean(diffBox && !diffBox.classList.contains('hidden'));
  const diffRect = diffOpen ? diffBox.getBoundingClientRect() : null;
  const diffBody = document.getElementById('diff-viewer-body');
  const headBtns = [...document.querySelectorAll('#diff-viewer-box .diff-viewer-head button')]
    .filter(b => !b.classList.contains('hidden') && getComputedStyle(b).display !== 'none')
    .map(b => {
      const r = b.getBoundingClientRect();
      return {
        id: b.id || '',
        text: b.textContent.trim(),
        clipped: Boolean(diffRect && (r.right > diffRect.right + 1 || r.left < diffRect.left - 1)),
      };
    });
  const headerBtns = [...document.querySelectorAll('#ins-changes .changes-header button')]
    .filter(b => !b.classList.contains('hidden') && getComputedStyle(b).display !== 'none')
    .map(b => {
      const r = b.getBoundingClientRect();
      return {
        id: b.id || '',
        clipped: Boolean(vpRect && (r.right > vpRect.right + 1 || r.left < vpRect.left - 1)),
      };
    });
  return {
    inspectorWidth: insRect ? Math.round(insRect.width) : 0,
    viewportWidth: vpRect ? Math.round(vpRect.width) : 0,
    viewportHeight: vpRect ? Math.round(vpRect.height) : 0,
    paneHorizontalOverflow: pane ? pane.scrollWidth > pane.clientWidth + 1 : false,
    totalFileRows: rows.length,
    firstScreenVisibleFiles: visibleFirstScreenRows.length,
    firstFileTopRelViewport: rows[0] && vpRect ? Math.round(rows[0].getBoundingClientRect().top - vpRect.top) : null,
    diffOpen,
    diffTopRelViewport: diffRect && vpRect ? Math.round(diffRect.top - vpRect.top) : null,
    diffVisibleInFirstScreen: Boolean(diffRect && vpRect && diffRect.top < vpRect.bottom - 20 && diffRect.bottom > vpRect.top),
    diffBodyHorizontalScroll: diffBody ? diffBody.scrollWidth > diffBody.clientWidth + 1 : false,
    diffHeadButtons: headBtns,
    anyDiffHeadButtonClipped: headBtns.some(b => b.clipped),
    anyHeaderButtonClipped: headerBtns.some(b => b.clipped),
    drawersCollapsed: {
      commit: document.getElementById('git-commit-box')?.classList.contains('is-collapsed') ?? null,
      pr: document.getElementById('git-pr-box')?.classList.contains('is-collapsed') ?? null,
      runWt: document.getElementById('run-worktrees-box')?.classList.contains('is-collapsed') ?? null,
      projWt: document.getElementById('project-worktrees-box')?.classList.contains('is-collapsed') ?? null,
    },
  };
})()`;

test('Static contract: U3 #ins-changes IDs, fine-line SVG icons, CSP, safe DOM APIs, scoped CSS, and reduced motion', async () => {
  const html = await readFile(path.join(repoRoot, 'ui', 'index.html'), 'utf8');
  const gitJs = await readFile(path.join(repoRoot, 'ui', 'git-workbench.js'), 'utf8');
  const styleCss = await readFile(path.join(repoRoot, 'ui', 'style.css'), 'utf8');

  const insStart = html.indexOf('<div id="ins-changes"');
  const insEnd = html.indexOf('<div id="ins-files"');
  assert.ok(insStart > 0 && insEnd > insStart, 'Must locate #ins-changes section');
  const insSection = html.slice(insStart, insEnd);

  for (const id of [
    'ins-changes', 'diff-branch-btn', 'diff-branch', 'diff-ahead-badge', 'branch-popover', 'diff-stats',
    'run-tests-btn', 'refresh-changes', 'changed-file-count', 'changed-files-list',
    'diff-viewer-box', 'diff-viewer-path', 'diff-viewer-scope', 'diff-mode-switch',
    'diff-mode-unified', 'diff-mode-split', 'diff-viewer-copy', 'diff-viewer-close',
    'diff-review-bar', 'diff-review-count', 'diff-send-review-btn', 'diff-clear-review-btn', 'diff-viewer-body',
    'git-commit-box', 'git-gen-msg-btn', 'git-commit-msg', 'git-commit-btn', 'git-push-btn',
    'git-push-confirm-row', 'git-push-confirm-btn', 'git-push-cancel-btn', 'git-action-status',
    'git-pr-box', 'git-pr-refresh-btn', 'git-pr-body',
    'run-worktrees-box', 'btn-cleanup-worktrees', 'ws-list',
    'project-worktrees-box', 'refresh-worktrees-btn', 'project-worktrees-list',
  ]) {
    assert.ok(insSection.includes(`id="${id}"`), `Missing required element id="${id}" inside #ins-changes`);
  }

  assert.ok(insSection.indexOf('id="changed-files-list"') < insSection.indexOf('id="diff-viewer-box"'), 'Changed files must appear before Diff viewer');
  assert.ok(insSection.indexOf('id="diff-viewer-box"') < insSection.indexOf('id="git-commit-box"'), 'Diff viewer must appear before secondary Commit drawer');
  assert.ok(insSection.indexOf('id="diff-viewer-box"') < insSection.indexOf('id="project-worktrees-box"'), 'Diff viewer must appear before secondary Worktrees drawer');
  assert.equal(insSection.includes('⎇'), false, '#ins-changes must use SVG instead of ⎇ glyph');
  assert.equal(insSection.includes('↻'), false, '#ins-changes must use SVG instead of ↻ glyph');

  assert.match(html, /script-src 'self'/);
  assert.match(html, /style-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(gitJs, /\.(?:innerHTML|outerHTML)\s*=/, 'ui/git-workbench.js must not assign innerHTML/outerHTML');
  assert.doesNotMatch(gitJs, /insertAdjacentHTML\s*\(/, 'ui/git-workbench.js must not call insertAdjacentHTML');
  assert.match(gitJs, /diffRequestSeq/);
  assert.match(gitJs, /changesRequestSeq/);

  assert.match(styleCss, /container-name:\s*changes-pane;/);
  assert.match(styleCss, /@container changes-pane \(max-width:\s*320px\)/);
  assert.match(styleCss, /#ins-changes button:focus-visible/);
  assert.match(styleCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?#ins-changes \.changes-drawer-caret/);
});

test('Real Electron U3: first-screen files & diff, non-color status, zero-shift hover, async race safety, refresh stability, empty/non-git, and responsive widths', async () => {
  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u3-ux-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const worktreeDir = path.join(runTmpDir, 'worktrees');
  const screenshotDir = process.env.SAVE_U3_SCREENSHOTS ? path.resolve(process.env.SAVE_U3_SCREENSHOTS) : '';

  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

  const { repoDir, sameNameRepoDir, emptyRepoDir, nonGitDir, wtRoot } = createRichGitFixture(runTmpDir);

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    worktreeRootMode: 'custom',
    customWorktreeDir: worktreeDir,
    autoDispatchReady: false,
    desktopNotifications: false,
    recentProjects: [repoDir, sameNameRepoDir, emptyRepoDir, nonGitDir],
  }, null, 2));

  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const convId = randomUUID();
  const convSameNameId = randomUUID();
  const convEmptyId = randomUUID();
  const convNonGitId = randomUUID();
  try {
    seedStore.upsertConversation({ id: convSameNameId, title: 'U3 同分支同路径仓库 C', projectRoot: sameNameRepoDir });
    seedStore.upsertConversation({ id: convEmptyId, title: 'U3 干净空仓库验收', projectRoot: emptyRepoDir });
    seedStore.upsertConversation({ id: convNonGitId, title: 'U3 非 Git 目录验收', projectRoot: nonGitDir });
    seedStore.upsertConversation({ id: convId, title: 'U3 文件变更与 Diff 专项验收', projectRoot: repoDir });
    const tasks = seedStore.record('多 Worktree 并行任务与文件变更审阅', [
      { id: 'u3_t1', agentId: 'codex', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '实现差异解析引擎', acceptance: '通过', dependsOn: [] },
      { id: 'u3_t2', agentId: 'claude', agent: 'Claude', roleName: '前端工程师', kind: 'execute', mode: 'workspace-write', objective: '完善 Diff 检查器界面', acceptance: '通过', dependsOn: [] },
      { id: 'u3_t3', agentId: 'codex', agent: 'Codex', roleName: '测试工程师', kind: 'execute', mode: 'workspace-write', objective: '补充并发回归用例', acceptance: '通过', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: repoDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const runId = tasks[0].runId;
    for (let i = 0; i < tasks.length; i++) {
      const att = seedStore.startAttempt(tasks[i].taskId, { maxConcurrency: 10 }).attemptId;
      seedStore.finish(tasks[i].taskId, att, 'SUCCEEDED', '完成');
      seedStore.recordWorkspace({
        runId,
        taskId: tasks[i].taskId,
        projectRoot: repoDir,
        rootPath: path.join(wtRoot, `wt-branch-${i + 1}`),
        branch: `sa/u3/worker-slot-0${i + 1}`,
        baseCommit: '1111111',
        headCommit: '2222222',
        status: 'COMPLETED',
      });
    }
  } finally {
    seedStore.db?.close?.();
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: repoDir });
  const child = spawnElectron(port, env, repoRoot);
  let cdp = null;
  const metrics = {};

  try {
    const target = await waitForPageTarget(port, 25000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });

    const booted = await waitForBootReady(
      cdp,
      `Boolean(window.desktop && document.querySelector('#threads .thread-entry[data-thread-id="${convId}"] .thread-item'))`,
      { timeoutMs: 25000 },
    );
    assert.equal(booted, true, 'Electron did not boot with seeded conversation');

    // Verify Electron default sandbox
    const sandbox = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasDesktop: typeof window.desktop === 'object' && window.desktop !== null,
    })`);
    assert.equal(sandbox.hasRequire, false);
    assert.equal(sandbox.hasProcess, false);
    assert.equal(sandbox.hasDesktop, true);

    // Open conversation & inspector changes tab
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convId}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 260));
      showSidebar(true, false);
      showInspector(true, false);
      switchInspectorTab('changes');
      for (let i = 0; i < 60; i++) {
        const rows = document.querySelectorAll('#changed-files-list .file-change-row');
        const wts = document.querySelectorAll('#project-worktrees-list .wt-row');
        if (rows.length >= 9 && wts.length >= 4) break;
        await new Promise(r => setTimeout(r, 100));
      }
    })()`);

    // 1. Viewport & inspector width matrix (1100 narrowest 300px / default 380px, 1280 default 380px / widened 580px, 1440 widened 680px)
    const configs = [
      { key: 'changes-1100-narrow300-list-dark', w: 1100, h: 860, left: true, insW: 300, theme: 'dark', openDiff: false, mode: 'unified' },
      { key: 'changes-1100-default380-list-light', w: 1100, h: 860, left: true, insW: 380, theme: 'light', openDiff: false, mode: 'unified' },
      { key: 'changes-1100-narrow300-diff-dark', w: 1100, h: 860, left: true, insW: 300, theme: 'dark', openDiff: true, mode: 'unified' },
      { key: 'changes-1280-default380-diff-light', w: 1280, h: 860, left: true, insW: 380, theme: 'light', openDiff: true, mode: 'unified' },
      { key: 'changes-1280-wide580-split-dark', w: 1280, h: 860, left: true, insW: 580, theme: 'dark', openDiff: true, mode: 'split' },
      { key: 'changes-1440-wide680-split-light', w: 1440, h: 900, left: true, insW: 680, theme: 'light', openDiff: true, mode: 'split' },
    ];
    for (const cfg of configs) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: cfg.w, height: cfg.h, deviceScaleFactor: 2, mobile: false });
      await cdp.eval(`(async () => {
        if (${JSON.stringify(cfg.theme)} === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
        else document.documentElement.removeAttribute('data-theme');
        showSidebar(${cfg.left}, false);
        showInspector(true, false);
        layoutShell.applyInspectorWidth(${cfg.insW}, { persist: false });
        const vp = document.querySelector('.inspector-body');
        if (vp) vp.scrollTop = 0;
        if (${cfg.openDiff}) {
          gitWorkbench.setDiffMode(${JSON.stringify(cfg.mode)});
          const row = [...document.querySelectorAll('#changed-files-list .file-change-row[data-scope="unstaged"]')]
            .find(r => r.dataset.path === 'src/diff-engine.js');
          if (row) row.click();
          for (let i = 0; i < 40; i++) {
            if (document.querySelector('#diff-viewer-body .diff-table')) break;
            await new Promise(r => setTimeout(r, 60));
          }
        } else {
          gitWorkbench.clearSelection();
        }
        await new Promise(r => setTimeout(r, 240));
      })()`);
      const m = await cdp.eval(MEASURE_CHANGES_EXPR);
      metrics[cfg.key] = m;
      assert.equal(m.paneHorizontalOverflow, false, `${cfg.key}: #ins-changes must not overflow horizontally`);
      assert.equal(m.anyHeaderButtonClipped, false, `${cfg.key}: header buttons must stay reachable`);
      assert.ok(m.firstFileTopRelViewport !== null && m.firstFileTopRelViewport <= 140, `${cfg.key}: changed files must start near top (got ${m.firstFileTopRelViewport}px)`);
      if (!cfg.openDiff) {
        assert.ok(m.firstScreenVisibleFiles >= 6, `${cfg.key}: expected >=6 changed files visible on first screen (got ${m.firstScreenVisibleFiles})`);
        assert.equal(m.drawersCollapsed.projWt, true, `${cfg.key}: secondary project worktrees drawer should start collapsed`);
        assert.equal(m.drawersCollapsed.runWt, true, `${cfg.key}: secondary run worktrees drawer should start collapsed`);
        assert.equal(m.drawersCollapsed.commit, true, `${cfg.key}: secondary commit drawer should start collapsed`);
      } else {
        assert.equal(m.diffOpen, true);
        assert.equal(m.diffVisibleInFirstScreen, true, `${cfg.key}: opened Diff must be visible on first screen (top=${m.diffTopRelViewport}px)`);
        assert.equal(m.anyDiffHeadButtonClipped, false, `${cfg.key}: Diff toolbar buttons must remain reachable without clipping`);
        assert.equal(m.diffBodyHorizontalScroll, true, `${cfg.key}: long code line must scroll horizontally inside diff body`);
      }
      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `${cfg.key}.png`));
      }
    }

    // 2. Verify file list UX: non-color status badges, same-path staged vs unstaged distinction, long Chinese path, zero-shift hover actions, drawer toggles & risk auto-expand
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });
    const listUxCheck = await cdp.eval(`(async () => {
      layoutShell.applyInspectorWidth(380, { persist: false });
      await new Promise(r => requestAnimationFrame(r));

      const stagedEngine = [...document.querySelectorAll('#changed-files-list .file-change-row[data-scope="staged"]')]
        .find(r => r.dataset.path === 'src/diff-engine.js');
      const unstagedEngine = [...document.querySelectorAll('#changed-files-list .file-change-row[data-scope="unstaged"]')]
        .find(r => r.dataset.path === 'src/diff-engine.js');
      const cnRow = [...document.querySelectorAll('#changed-files-list .file-change-row')]
        .find(r => (r.dataset.path || '').includes('超长中文目录路径下的配置文件校验器.js'));
      const delRow = [...document.querySelectorAll('#changed-files-list .file-change-row')]
        .find(r => (r.dataset.path || '').includes('obsolete-legacy.js'));
      const newRow = [...document.querySelectorAll('#changed-files-list .file-change-row')]
        .find(r => (r.dataset.path || '').includes('新增审阅说明.md'));

      // Measure hover/focus shift on file-name
      const item = unstagedEngine?.closest('.git-file-item');
      const nameEl = unstagedEngine?.querySelector('.file-name');
      const rectBefore = nameEl ? nameEl.getBoundingClientRect() : null;
      item?.querySelector('.git-mini-btn')?.focus();
      await new Promise(r => requestAnimationFrame(r));
      const rectFocused = nameEl ? nameEl.getBoundingClientRect() : null;
      const hoverNameShiftPx = (rectBefore && rectFocused)
        ? Math.max(Math.abs(rectFocused.left - rectBefore.left), Math.abs(rectFocused.width - rectBefore.width))
        : 99;

      // Test drawer expand/collapse & worktree dirty badge + push risk auto-open
      const wtPill = document.getElementById('project-worktrees-summary-pill')?.textContent?.trim() || '';
      const wtToggle = document.getElementById('project-worktrees-toggle');
      const wtBox = document.getElementById('project-worktrees-box');
      wtToggle?.click();
      await new Promise(r => requestAnimationFrame(r));
      const wtOpened = wtBox ? !wtBox.classList.contains('is-collapsed') : false;
      wtToggle?.click();
      await new Promise(r => requestAnimationFrame(r));
      const wtClosedAgain = wtBox ? wtBox.classList.contains('is-collapsed') : false;

      // Open commit drawer and click push -> push confirm prompt stays visible (never auto-pushes)
      const commitToggle = document.getElementById('git-commit-toggle');
      const commitBox = document.getElementById('git-commit-box');
      commitToggle?.click();
      await new Promise(r => requestAnimationFrame(r));
      document.getElementById('git-push-btn')?.click();
      await new Promise(r => requestAnimationFrame(r));
      const pushConfirmVisible = !document.getElementById('git-push-confirm-row')?.classList.contains('hidden');
      const commitOpenDuringConfirm = !commitBox?.classList.contains('is-collapsed');
      document.getElementById('git-push-cancel-btn')?.click();
      commitToggle?.click();

      // Sticky hunk reachability when horizontally scrolled on long line
      const body = document.getElementById('diff-viewer-body');
      if (body) body.scrollLeft = 260;
      await new Promise(r => requestAnimationFrame(r));
      const bodyRect = body ? body.getBoundingClientRect() : null;
      const stageHunkBtn = body?.querySelector('[data-hunk-action="stage"]');
      const hunkRect = stageHunkBtn ? stageHunkBtn.getBoundingClientRect() : null;
      const stickyHunkReachable = Boolean(bodyRect && hunkRect && hunkRect.left >= bodyRect.left - 1 && hunkRect.right <= bodyRect.right + 1);
      if (body) body.scrollLeft = 0;

      // Verify saved diff mode persistence
      gitWorkbench.setDiffMode('split');
      const savedSplit = localStorage.getItem('orca.gitDiffMode');
      gitWorkbench.setDiffMode('unified');
      const savedUnified = localStorage.getItem('orca.gitDiffMode');

      return {
        hasDualScopeTags: Boolean(
          stagedEngine?.querySelector('.file-scope-tag')?.textContent?.trim() === '暂存'
          && unstagedEngine?.querySelector('.file-scope-tag')?.textContent?.trim() === '工作区',
        ),
        cnFileName: cnRow?.querySelector('.file-name')?.textContent?.trim() || '',
        cnFullPathInTitle: Boolean(cnRow?.title?.includes('src/模块管理/差异审查与工作区变更/超长中文目录路径下的配置文件校验器.js')),
        statusBadges: {
          modified: unstagedEngine?.querySelector('.file-status')?.textContent?.trim(),
          deleted: delRow?.querySelector('.file-status')?.textContent?.trim(),
          deletedLineThrough: delRow ? getComputedStyle(delRow.querySelector('.file-name')).textDecorationLine.includes('line-through') : false,
          untracked: newRow?.querySelector('.file-status')?.textContent?.trim(),
          untrackedDashed: newRow ? getComputedStyle(newRow.querySelector('.file-status')).borderTopStyle === 'dashed' : false,
        },
        hoverNameShiftPx: Number(hoverNameShiftPx.toFixed(2)),
        wtPill,
        wtOpened,
        wtClosedAgain,
        pushConfirmVisible,
        commitOpenDuringConfirm,
        stickyHunkReachable,
        savedSplit,
        savedUnified,
      };
    })()`);

    assert.equal(listUxCheck.hasDualScopeTags, true, 'Same-path staged & unstaged rows must be visually distinguished');
    assert.equal(listUxCheck.cnFileName, '超长中文目录路径下的配置文件校验器.js');
    assert.equal(listUxCheck.cnFullPathInTitle, true, 'Long Chinese path must be fully inspectable via title');
    assert.equal(listUxCheck.statusBadges.modified, '改');
    assert.equal(listUxCheck.statusBadges.deleted, '删');
    assert.equal(listUxCheck.statusBadges.deletedLineThrough, true, 'Deleted file must have non-color strikethrough cue');
    assert.equal(listUxCheck.statusBadges.untracked, '新');
    assert.equal(listUxCheck.statusBadges.untrackedDashed, true, 'Untracked file must have non-color dashed border cue');
    assert.ok(listUxCheck.hoverNameShiftPx <= 0.5, `Hover/focus action must not shift filename (got ${listUxCheck.hoverNameShiftPx}px)`);
    assert.match(listUxCheck.wtPill, /需关注/);
    assert.equal(listUxCheck.wtOpened, true);
    assert.equal(listUxCheck.wtClosedAgain, true);
    assert.equal(listUxCheck.pushConfirmVisible, true, 'Push must preserve explicit confirmation step');
    assert.equal(listUxCheck.commitOpenDuringConfirm, true);
    assert.equal(listUxCheck.stickyHunkReachable, true, 'Hunk action button must stay reachable while scrolled horizontally');
    assert.equal(listUxCheck.savedSplit, 'split');
    assert.equal(listUxCheck.savedUnified, 'unified');

    // 3. Identical-data refresh stability: 10 consecutive refreshProjectChanges() preserve selection, DOM identity, focus, scrollTop, and inline comment draft!
    const refreshStability = await cdp.eval(`(async () => {
      const listEl = document.getElementById('changed-files-list');
      const bodyEl = document.getElementById('diff-viewer-body');
      const targetRow = [...listEl.querySelectorAll('.file-change-row[data-scope="unstaged"]')]
        .find(r => r.dataset.path === 'src/diff-engine.js');
      targetRow.click();
      for (let i = 0; i < 40; i++) {
        if (bodyEl.querySelector('.diff-comment-trigger')) break;
        await new Promise(r => setTimeout(r, 50));
      }

      // Open inline comment editor and enter draft text
      bodyEl.querySelector('.diff-comment-trigger').click();
      await new Promise(r => requestAnimationFrame(r));
      const commentInput = bodyEl.querySelector('.diff-comment-input');
      commentInput.value = '请保留这段批注草稿在多次刷新后不丢失';
      commentInput.dispatchEvent(new Event('input', { bubbles: true }));
      commentInput.focus();

      // Scroll both list & diff viewport to non-zero positions
      listEl.scrollTop = Math.min(48, Math.max(0, listEl.scrollHeight - listEl.clientHeight));
      bodyEl.scrollTop = Math.min(36, Math.max(0, bodyEl.scrollHeight - bodyEl.clientHeight));
      bodyEl.scrollLeft = 40;
      const listTop0 = listEl.scrollTop;
      const diffTop0 = bodyEl.scrollTop;
      const diffLeft0 = bodyEl.scrollLeft;

      let maxListDrift = 0;
      let maxDiffTopDrift = 0;
      let maxDiffLeftDrift = 0;
      for (let i = 0; i < 10; i++) {
        await gitWorkbench.refreshProjectChanges();
        maxListDrift = Math.max(maxListDrift, Math.abs(listEl.scrollTop - listTop0));
        maxDiffTopDrift = Math.max(maxDiffTopDrift, Math.abs(bodyEl.scrollTop - diffTop0));
        maxDiffLeftDrift = Math.max(maxDiffLeftDrift, Math.abs(bodyEl.scrollLeft - diffLeft0));
      }

      const rowAfter = [...listEl.querySelectorAll('.file-change-row[data-scope="unstaged"]')]
        .find(r => r.dataset.path === 'src/diff-engine.js');
      const inputAfter = bodyEl.querySelector('.diff-comment-input');
      return {
        rowNodeReused: targetRow === rowAfter,
        stillSelected: rowAfter?.classList.contains('selected') && rowAfter?.getAttribute('aria-current') === 'true',
        draftPreserved: inputAfter?.value === '请保留这段批注草稿在多次刷新后不丢失',
        focusPreserved: document.activeElement === inputAfter,
        maxListDrift: Number(maxListDrift.toFixed(2)),
        maxDiffTopDrift: Number(maxDiffTopDrift.toFixed(2)),
        maxDiffLeftDrift: Number(maxDiffLeftDrift.toFixed(2)),
      };
    })()`);
    metrics.refreshStability = refreshStability;
    assert.equal(refreshStability.rowNodeReused, true, 'Identical refresh must reuse file list DOM nodes');
    assert.equal(refreshStability.stillSelected, true);
    assert.equal(refreshStability.draftPreserved, true, 'Inline comment draft must survive identical refresh');
    assert.equal(refreshStability.focusPreserved, true, 'Focus inside comment draft must survive identical refresh');
    assert.ok(refreshStability.maxListDrift <= 1, `List scroll drift must be <=1px (got ${refreshStability.maxListDrift}px)`);
    assert.ok(refreshStability.maxDiffTopDrift <= 1, `Diff vertical drift must be <=1px (got ${refreshStability.maxDiffTopDrift}px)`);
    assert.ok(refreshStability.maxDiffLeftDrift <= 1, `Diff horizontal drift must be <=1px (got ${refreshStability.maxDiffLeftDrift}px)`);

    // 4. Per-project isolation: A -> B (clean Git) -> A restoration, plus direct Git A -> Git C (same branch + same path) confirmation isolation, plus Non-Git
    const crossRepoIsolation = await cdp.eval(`(async () => {
      const checkBranchBtn = async expectGit => {
        const btn = document.getElementById('diff-branch-btn');
        const pop = document.getElementById('branch-popover');
        const visible = Boolean(btn && btn.getClientRects().length > 0 && !btn.classList.contains('hidden'));
        const disabled = Boolean(btn?.disabled);
        let popoverOpened = false;
        let popoverOptions = 0;
        if (expectGit && btn && !disabled) {
          btn.click();
          await new Promise(r => requestAnimationFrame(r));
          popoverOpened = Boolean(pop && !pop.classList.contains('hidden'));
          popoverOptions = pop ? pop.querySelectorAll('.branch-option').length : 0;
          btn.click();
          await new Promise(r => requestAnimationFrame(r));
        }
        return { visible, disabled, popoverOpened, popoverOptions };
      };

      // In Repo A right after refreshStability (comment editor is still open with draft):
      // Set Repo A commit message and save 1 review comment
      const commitToggle = document.getElementById('git-commit-toggle');
      const commitBox = document.getElementById('git-commit-box');
      if (commitBox?.classList.contains('is-collapsed')) commitToggle?.click();
      const msgEl = document.getElementById('git-commit-msg');
      msgEl.value = 'PROJECT_A_ONLY';
      msgEl.dispatchEvent(new Event('input', { bubbles: true }));

      const saveCommentBtn = document.querySelector('#diff-viewer-body .diff-comment-editor-foot .accent');
      saveCommentBtn?.click();
      await new Promise(r => requestAnimationFrame(r));
      const repoASaved = {
        commitMsg: document.getElementById('git-commit-msg')?.value || '',
        reviewCount: document.getElementById('diff-review-count')?.textContent?.trim() || '',
        reviewBarHidden: Boolean(document.getElementById('diff-review-bar')?.classList.contains('hidden')),
      };

      // Switch A -> B (clean Git repo): must NOT show Repo A's commit message or review comments, and must NOT send A's comments in B
      document.querySelector('#threads .thread-entry[data-thread-id="${convEmptyId}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        const listReady = (document.getElementById('changed-files-list')?.textContent || '').includes('当前工作区干净');
        const wtDone = document.getElementById('project-worktrees-box')?.classList.contains('hidden');
        if (listReady && wtDone) break;
        await new Promise(r => setTimeout(r, 80));
      }
      document.getElementById('draft').value = '';
      document.getElementById('diff-send-review-btn')?.click();
      const emptyBranchBtn = await checkBranchBtn(true);
      const emptyState = {
        branch: document.getElementById('diff-branch')?.textContent?.trim(),
        branchBtn: emptyBranchBtn,
        listText: document.getElementById('changed-files-list')?.textContent?.trim(),
        diffHidden: document.getElementById('diff-viewer-box')?.classList.contains('hidden'),
        wtHidden: document.getElementById('project-worktrees-box')?.classList.contains('hidden'),
        commitMsg: document.getElementById('git-commit-msg')?.value || '',
        reviewCount: document.getElementById('diff-review-count')?.textContent?.trim() || '',
        reviewBarHidden: Boolean(document.getElementById('diff-review-bar')?.classList.contains('hidden')),
        draftAfterSendAttempt: document.getElementById('draft')?.value || '',
      };

      // Switch B -> A: Repo A's commit message & saved review comment MUST restore cleanly!
      document.querySelector('#threads .thread-entry[data-thread-id="${convId}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelectorAll('#changed-files-list .file-change-row').length >= 9) break;
        await new Promise(r => setTimeout(r, 80));
      }
      const restoredABranchBtn = await checkBranchBtn(true);
      const restoredA = {
        branchBtn: restoredABranchBtn,
        commitMsg: document.getElementById('git-commit-msg')?.value || '',
        reviewCount: document.getElementById('diff-review-count')?.textContent?.trim() || '',
        reviewBarHidden: Boolean(document.getElementById('diff-review-bar')?.classList.contains('hidden')),
      };

      // Arm ALL confirmations in Repo A (discard file, hunk discard, push confirm, worktree remove confirm) on same-name branch & same-path file
      const engineRowA = [...document.querySelectorAll('#changed-files-list .file-change-row[data-scope="unstaged"]')]
        .find(r => r.dataset.path === 'src/diff-engine.js');
      engineRowA?.click();
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('#diff-viewer-body [data-hunk-action="discard"]')) break;
        await new Promise(r => setTimeout(r, 60));
      }
      // Arm hunk discard confirm
      document.querySelector('#diff-viewer-body [data-hunk-action="discard"]')?.click();
      await new Promise(r => requestAnimationFrame(r));
      const armedHunkInA = document.querySelector('#diff-viewer-body [data-hunk-action="discard"]')?.textContent?.trim();
      // Arm file discard confirm on src/diff-engine.js
      engineRowA?.closest('.git-file-item')?.querySelector('[data-file-action="discard"]')?.click();
      await new Promise(r => requestAnimationFrame(r));
      const armedDiscardInA = document.querySelectorAll('#changed-files-list .git-discard-confirm').length;
      // Arm push confirm on origin/feat/u3-changes-review
      if (document.getElementById('git-commit-box')?.classList.contains('is-collapsed')) {
        document.getElementById('git-commit-toggle')?.click();
      }
      document.getElementById('git-push-btn')?.click();
      await new Promise(r => requestAnimationFrame(r));
      const armedPushInA = !document.getElementById('git-push-confirm-row')?.classList.contains('hidden');

      // Direct switch Git A -> Git C (SAME branch feat/u3-changes-review, SAME path src/diff-engine.js, NO non-Git step!)
      document.querySelector('#threads .thread-entry[data-thread-id="${convSameNameId}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        const rows = [...document.querySelectorAll('#changed-files-list .file-change-row')];
        if (rows.length === 1 && rows[0].dataset.path === 'src/diff-engine.js') break;
        await new Promise(r => setTimeout(r, 80));
      }
      const sameNameCBranchBtn = await checkBranchBtn(true);
      const sameNameCBeforeOpen = {
        branch: document.getElementById('diff-branch')?.textContent?.trim(),
        branchBtn: sameNameCBranchBtn,
        commitMsg: document.getElementById('git-commit-msg')?.value || '',
        reviewCount: document.getElementById('diff-review-count')?.textContent?.trim() || '',
        reviewBarHidden: Boolean(document.getElementById('diff-review-bar')?.classList.contains('hidden')),
        discardConfirmCount: document.querySelectorAll('#changed-files-list .git-discard-confirm').length,
        pushConfirmHidden: Boolean(document.getElementById('git-push-confirm-row')?.classList.contains('hidden')),
        diffHidden: Boolean(document.getElementById('diff-viewer-box')?.classList.contains('hidden')),
      };
      // Open Repo C's same-path src/diff-engine.js -> must show Repo C content and ZERO leaked hunk confirm or review comments
      document.querySelector('#changed-files-list .file-change-row[data-path="src/diff-engine.js"]')?.click();
      for (let i = 0; i < 40; i++) {
        if ((document.getElementById('diff-viewer-body')?.textContent || '').includes('REPO_C_UNIQUE_CONTENT')) break;
        await new Promise(r => setTimeout(r, 60));
      }
      const sameNameCAfterOpen = {
        hasRepoCContent: (document.getElementById('diff-viewer-body')?.textContent || '').includes('REPO_C_UNIQUE_CONTENT'),
        hunkDiscardText: document.querySelector('#diff-viewer-body [data-hunk-action="discard"]')?.textContent?.trim() || '',
        savedCommentRows: document.querySelectorAll('#diff-viewer-body .diff-comment-saved-row').length,
        reviewBarHidden: Boolean(document.getElementById('diff-review-bar')?.classList.contains('hidden')),
      };

      // Switch to Non-Git Directory
      document.querySelector('#threads .thread-entry[data-thread-id="${convNonGitId}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        const bTxt = document.getElementById('diff-branch')?.textContent || '';
        const lTxt = document.getElementById('changed-files-list')?.textContent || '';
        if (bTxt.includes('非 Git 目录') && lTxt && !lTxt.includes('正在读取工作区变更')) break;
        await new Promise(r => setTimeout(r, 80));
      }
      const nonGitBranchBtn = await checkBranchBtn(false);
      const nonGitState = {
        branch: document.getElementById('diff-branch')?.textContent?.trim(),
        branchBtn: nonGitBranchBtn,
        branchDisabled: Boolean(document.getElementById('diff-branch-btn')?.disabled),
        listText: document.getElementById('changed-files-list')?.textContent?.trim(),
        diffHidden: document.getElementById('diff-viewer-box')?.classList.contains('hidden'),
        commitHidden: document.getElementById('git-commit-box')?.classList.contains('hidden'),
        prHidden: document.getElementById('git-pr-box')?.classList.contains('hidden'),
        wtHidden: document.getElementById('project-worktrees-box')?.classList.contains('hidden'),
        commitMsg: document.getElementById('git-commit-msg')?.value || '',
        reviewBarHidden: Boolean(document.getElementById('diff-review-bar')?.classList.contains('hidden')),
      };

      // Return to Repo A for final verification & race suite
      document.querySelector('#threads .thread-entry[data-thread-id="${convId}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelectorAll('#changed-files-list .file-change-row').length >= 9) break;
        await new Promise(r => setTimeout(r, 80));
      }
      const finalRestoredABranchBtn = await checkBranchBtn(true);
      const finalRestoredA = {
        branchBtn: finalRestoredABranchBtn,
        commitMsg: document.getElementById('git-commit-msg')?.value || '',
        reviewCount: document.getElementById('diff-review-count')?.textContent?.trim() || '',
        reviewBarHidden: Boolean(document.getElementById('diff-review-bar')?.classList.contains('hidden')),
        pushConfirmHidden: Boolean(document.getElementById('git-push-confirm-row')?.classList.contains('hidden')),
        discardConfirmCount: document.querySelectorAll('#changed-files-list .git-discard-confirm').length,
      };

      return {
        repoASaved,
        emptyState,
        restoredA,
        armedHunkInA,
        armedDiscardInA,
        armedPushInA,
        sameNameCBeforeOpen,
        sameNameCAfterOpen,
        nonGitState,
        finalRestoredA,
      };
    })()`);

    assert.equal(crossRepoIsolation.repoASaved.commitMsg, 'PROJECT_A_ONLY');
    assert.equal(crossRepoIsolation.repoASaved.reviewCount, '已记 1 条审阅批注');
    assert.equal(crossRepoIsolation.repoASaved.reviewBarHidden, false);

    assert.equal(crossRepoIsolation.emptyState.branch, 'main');
    assert.equal(crossRepoIsolation.emptyState.branchBtn.visible, true, 'Branch button must stay visible after switching to Repo B');
    assert.equal(crossRepoIsolation.emptyState.branchBtn.disabled, false, 'Branch button must be enabled in Git Repo B');
    assert.equal(crossRepoIsolation.emptyState.branchBtn.popoverOpened, true, 'Clicking branch button in Repo B must open branch popover');
    assert.ok(crossRepoIsolation.emptyState.branchBtn.popoverOptions >= 1);
    assert.match(crossRepoIsolation.emptyState.listText, /当前工作区干净/);
    assert.equal(crossRepoIsolation.emptyState.diffHidden, true);
    assert.equal(crossRepoIsolation.emptyState.wtHidden, true);
    assert.equal(crossRepoIsolation.emptyState.commitMsg, '', 'Clean Repo B must NOT inherit Repo A commit message');
    assert.equal(crossRepoIsolation.emptyState.reviewCount, '0 条审阅批注', 'Clean Repo B must NOT show Repo A review count');
    assert.equal(crossRepoIsolation.emptyState.reviewBarHidden, true, 'Clean Repo B must hide review bar');
    assert.equal(crossRepoIsolation.emptyState.draftAfterSendAttempt, '', 'Repo B must NOT send Repo A review comments');

    assert.equal(crossRepoIsolation.restoredA.branchBtn.visible, true, 'Branch button must stay visible after returning B->A');
    assert.equal(crossRepoIsolation.restoredA.branchBtn.disabled, false);
    assert.equal(crossRepoIsolation.restoredA.branchBtn.popoverOpened, true, 'Clicking branch button after B->A must open branch popover');
    assert.equal(crossRepoIsolation.restoredA.commitMsg, 'PROJECT_A_ONLY', 'Switching back B->A must restore Repo A commit message');
    assert.equal(crossRepoIsolation.restoredA.reviewCount, '已记 1 条审阅批注', 'Switching back B->A must restore Repo A review comments');
    assert.equal(crossRepoIsolation.restoredA.reviewBarHidden, false);

    assert.equal(crossRepoIsolation.armedHunkInA, '确认撤销?');
    assert.equal(crossRepoIsolation.armedDiscardInA, 1);
    assert.equal(crossRepoIsolation.armedPushInA, true);

    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.branch, 'feat/u3-changes-review');
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.branchBtn.visible, true, 'Branch button must stay visible after direct Git A->Git C switch');
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.branchBtn.disabled, false);
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.branchBtn.popoverOpened, true, 'Clicking branch button in Repo C must open branch popover');
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.commitMsg, '', 'Same-branch Git Repo C must NOT inherit Repo A commit message');
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.reviewCount, '0 条审阅批注');
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.reviewBarHidden, true);
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.discardConfirmCount, 0, 'File discard confirm must NOT carry over to same-path file in Repo C');
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.pushConfirmHidden, true, 'Push confirm must NOT carry over to same-branch Repo C');
    assert.equal(crossRepoIsolation.sameNameCBeforeOpen.diffHidden, true);
    assert.equal(crossRepoIsolation.sameNameCAfterOpen.hasRepoCContent, true);
    assert.equal(crossRepoIsolation.sameNameCAfterOpen.hunkDiscardText, '撤销此块', 'Hunk discard confirm must NOT carry over to same-path file in Repo C');
    assert.equal(crossRepoIsolation.sameNameCAfterOpen.savedCommentRows, 0, 'Repo A saved comments must NOT render on same-path file in Repo C');
    assert.equal(crossRepoIsolation.sameNameCAfterOpen.reviewBarHidden, true);

    assert.equal(crossRepoIsolation.nonGitState.branch, '非 Git 目录');
    assert.equal(crossRepoIsolation.nonGitState.branchBtn.visible, true, 'Branch button must remain visible (disabled) in Non-Git directory');
    assert.equal(crossRepoIsolation.nonGitState.branchDisabled, true);
    assert.match(crossRepoIsolation.nonGitState.listText, /不是 Git 仓库/);
    assert.equal(crossRepoIsolation.nonGitState.diffHidden, true);
    assert.equal(crossRepoIsolation.nonGitState.commitHidden, true);
    assert.equal(crossRepoIsolation.nonGitState.prHidden, true);
    assert.equal(crossRepoIsolation.nonGitState.wtHidden, true);
    assert.equal(crossRepoIsolation.nonGitState.commitMsg, '');
    assert.equal(crossRepoIsolation.nonGitState.reviewBarHidden, true);

    assert.equal(crossRepoIsolation.finalRestoredA.branchBtn.visible, true, 'Branch button must be visible after Non-Git -> Repo A');
    assert.equal(crossRepoIsolation.finalRestoredA.branchBtn.disabled, false);
    assert.equal(crossRepoIsolation.finalRestoredA.branchBtn.popoverOpened, true);
    assert.equal(crossRepoIsolation.finalRestoredA.commitMsg, 'PROJECT_A_ONLY');
    assert.equal(crossRepoIsolation.finalRestoredA.reviewCount, '已记 1 条审阅批注');
    assert.equal(crossRepoIsolation.finalRestoredA.reviewBarHidden, false);
    assert.equal(crossRepoIsolation.finalRestoredA.pushConfirmHidden, true, 'Push confirmation must remain revoked after round-trip');
    assert.equal(crossRepoIsolation.finalRestoredA.discardConfirmCount, 0, 'Discard confirmation must remain revoked after round-trip');

    // 5. Async race safety (real createGitWorkbench + real Git diffs via deferred desktop wrapper — zero real push/destructive/remote calls):
    // Includes A->B late success/failure, same-path staged vs unstaged, A->clearSelection, stale refreshProjectChanges,
    // branch/remote change push-confirm revocation, late runHunkAction not clearing another file's confirm, and late genMsg/PR/worktrees across repo switch!
    const raceCheck = await cdp.eval(`(async () => {
      const makeDeferred = () => {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
      };
      const realChanges = await window.desktop.projectChanges();
      const realDiffPanelA = await window.desktop.projectFileDiff('ui/panel-a.js', { scope: 'unstaged' });
      const realDiffPanelB = await window.desktop.projectFileDiff('ui/panel-b.js', { scope: 'unstaged' });
      const realDiffEngineUnstaged = await window.desktop.projectFileDiff('src/diff-engine.js', { scope: 'unstaged' });
      const realDiffEngineStaged = await window.desktop.projectFileDiff('src/diff-engine.js', { scope: 'staged' });

      const diffQueue = [];
      const changesQueue = [];
      const hunkQueue = [];
      const genMsgQueue = [];
      const prQueue = [];
      const wtQueue = [];
      const proxyDesktop = Object.assign({}, window.desktop, {
        projectFileDiff: (filePath, opts) => {
          const entry = { filePath, scope: opts?.scope || null, ...makeDeferred() };
          diffQueue.push(entry);
          return entry.promise;
        },
        projectChanges: () => {
          const entry = makeDeferred();
          changesQueue.push(entry);
          return entry.promise;
        },
        applyProjectHunk: payload => {
          const entry = { payload, ...makeDeferred() };
          hunkQueue.push(entry);
          return entry.promise;
        },
        generateCommitMessage: () => {
          const entry = makeDeferred();
          genMsgQueue.push(entry);
          return entry.promise;
        },
        getPrStatus: () => {
          const entry = makeDeferred();
          prQueue.push(entry);
          return entry.promise;
        },
        listProjectWorktrees: () => {
          const entry = makeDeferred();
          wtQueue.push(entry);
          return entry.promise;
        },
        pushProjectBranch: async () => { throw new Error('NEVER_CALL_REAL_PUSH'); },
      });

      // Detach original gitWorkbench listeners on the few buttons driven by raceWb at end of test
      for (const id of ['git-push-btn', 'git-push-cancel-btn', 'git-push-confirm-btn', 'git-gen-msg-btn']) {
        const node = document.getElementById(id);
        if (node && node.parentNode) {
          const clone = node.cloneNode(true);
          node.parentNode.replaceChild(clone, node);
        }
      }

      const raceWb = window.createGitWorkbench({
        el,
        desktop: proxyDesktop,
        copyToClipboard: () => {},
        renderHighlightedLines: (lines, fp) => window.highlightLinesToNodes?.(lines, fp),
      });
      raceWb.setProjectRoot('/virtual/repo-a');

      // Seed initial changes so lastData is populated
      const pInit = raceWb.refreshProjectChanges();
      changesQueue.shift().resolve(realChanges);
      await pInit;
      prQueue.forEach(x => x.resolve({ isGit: true, branch: 'feat/u3-changes-review', baseBranch: 'main', hasRemote: true, pr: null }));
      prQueue.length = 0;
      wtQueue.forEach(x => x.resolve({ isGit: true, worktrees: [] }));
      wtQueue.length = 0;

      // Case 1: A -> B where A resolves LATE (loading must immediately detach A's hunk buttons)
      const pA1 = raceWb.openFileDiff('ui/panel-a.js', null, 'unstaged');
      diffQueue.shift().resolve(realDiffPanelA);
      await pA1;
      const hadHunkForA = document.querySelectorAll('#diff-viewer-body [data-hunk-action="stage"]').length > 0;

      const pA1Slow = raceWb.openFileDiff('ui/panel-a.js', null, 'unstaged');
      const dA1Slow = diffQueue.shift();
      const pB1 = raceWb.openFileDiff('ui/panel-b.js', null, 'unstaged');
      const dB1 = diffQueue.shift();
      const loadingClearsHunks = document.querySelectorAll('#diff-viewer-body [data-hunk-action]').length === 0;
      dB1.resolve(realDiffPanelB);
      await pB1;
      dA1Slow.resolve(realDiffPanelA);
      await pA1Slow;
      const case1Path = document.getElementById('diff-viewer-path')?.textContent?.trim();
      const case1HasPanelB = (document.getElementById('diff-viewer-body')?.textContent || '').includes('202');

      // Case 2: A -> B where A REJECTS LATE (must NOT overwrite B with error)
      const pA2 = raceWb.openFileDiff('ui/panel-a.js', null, 'unstaged');
      const dA2 = diffQueue.shift();
      const pB2 = raceWb.openFileDiff('ui/panel-b.js', null, 'unstaged');
      const dB2 = diffQueue.shift();
      dB2.resolve(realDiffPanelB);
      await pB2;
      dA2.reject(new Error('late A failure'));
      await pA2;
      const case2Path = document.getElementById('diff-viewer-path')?.textContent?.trim();
      const case2NoError = !(document.getElementById('diff-viewer-body')?.textContent || '').includes('读取差异失败');

      // Case 3: Same path different scope (unstaged slow -> staged fast)
      const pUn = raceWb.openFileDiff('src/diff-engine.js', null, 'unstaged');
      const dUn = diffQueue.shift();
      const pSt = raceWb.openFileDiff('src/diff-engine.js', null, 'staged');
      const dSt = diffQueue.shift();
      dSt.resolve(realDiffEngineStaged);
      await pSt;
      dUn.resolve(realDiffEngineUnstaged);
      await pUn;
      const case3ScopeText = document.getElementById('diff-viewer-scope')?.textContent?.trim();
      const case3HasUnstageHunk = Boolean(document.querySelector('#diff-viewer-body [data-hunk-action="unstage"]'));
      const case3HasStageHunk = Boolean(document.querySelector('#diff-viewer-body [data-hunk-action="stage"]'));

      // Case 4: Open A -> clearSelection() before A settles (both late resolve and late reject must stay hidden)
      const pClose1 = raceWb.openFileDiff('ui/panel-a.js', null, 'unstaged');
      const dClose1 = diffQueue.shift();
      raceWb.clearSelection();
      dClose1.resolve(realDiffPanelA);
      await pClose1;
      const case4HiddenAfterResolve = document.getElementById('diff-viewer-box')?.classList.contains('hidden');

      const pClose2 = raceWb.openFileDiff('ui/panel-a.js', null, 'unstaged');
      const dClose2 = diffQueue.shift();
      raceWb.clearSelection();
      dClose2.reject(new Error('late failure after close'));
      await pClose2;
      const case4HiddenAfterReject = document.getElementById('diff-viewer-box')?.classList.contains('hidden');

      // Case 5: Stale refreshProjectChanges resolves AFTER newer refreshProjectChanges
      const rOld = raceWb.refreshProjectChanges();
      const cOld = changesQueue.shift();
      const rNew = raceWb.refreshProjectChanges();
      const cNew = changesQueue.shift();
      cNew.resolve(realChanges);
      await rNew;
      cOld.resolve({ isGit: false, branch: null, files: [], totalAdditions: 0, totalDeletions: 0 });
      await rOld;
      const case5Branch = document.getElementById('diff-branch')?.textContent?.trim();
      const case5RowCount = document.querySelectorAll('#changed-files-list .file-change-row').length;

      // Case 6: Late runHunkAction from File A must NOT clear File B's newly armed hunk discard confirmation or overwrite File B's diff
      const pOpenA = raceWb.openFileDiff('ui/panel-a.js', null, 'unstaged');
      diffQueue.shift().resolve(realDiffPanelA);
      await pOpenA;
      // Trigger File A hunk stage (delayed!)
      document.querySelector('#diff-viewer-body [data-hunk-action="stage"]')?.click();
      const delayedHunkA = hunkQueue.shift();
      // Immediately switch to File B and arm File B's discard confirmation
      const pOpenB = raceWb.openFileDiff('ui/panel-b.js', null, 'unstaged');
      diffQueue.shift().resolve(realDiffPanelB);
      await pOpenB;
      document.querySelector('#diff-viewer-body [data-hunk-action="discard"]')?.click();
      const confirmArmedOnB = document.querySelector('#diff-viewer-body [data-hunk-action="discard"]')?.textContent?.trim();
      // Now settle File A's delayed hunk stage (and its follow-up refreshProjectChanges)
      delayedHunkA.resolve({ ok: true, diff: realDiffPanelA.diff });
      await new Promise(r => setTimeout(r, 30));
      while (changesQueue.length) changesQueue.shift().resolve(realChanges);
      await new Promise(r => setTimeout(r, 30));
      const case6PathAfterLateHunk = document.getElementById('diff-viewer-path')?.textContent?.trim();
      const case6BConfirmPreserved = document.querySelector('#diff-viewer-body [data-hunk-action="discard"]')?.textContent?.trim();
      const case6StillHasPanelB = (document.getElementById('diff-viewer-body')?.textContent || '').includes('202');

      // Case 7: Same-repo branch change revokes ALL confirmations (push, same-path file discard, same-path hunk discard),
      // closes stale diff, blocks delayed old-branch diff from reopening, keeps #diff-branch-btn visible, and preserves same-repo draft;
      // same-branch refresh preserves open diff & DOM nodes; remote change revokes push confirmation.
      const branchBtnVisibleBeforeBranchChange = Boolean(
        document.getElementById('diff-branch-btn')
        && document.getElementById('diff-branch-btn').getClientRects().length > 0
        && !document.getElementById('diff-branch-btn').classList.contains('hidden'),
      );
      // Arm file discard confirmation on the same-path file ui/panel-b.js (WITHOUT clicking yes!)
      const panelBItem = [...document.querySelectorAll('#changed-files-list .git-file-item')]
        .find(n => n.dataset.rowKey === 'unstaged:ui/panel-b.js');
      panelBItem?.querySelector('[data-file-action="discard"]')?.click();
      const fileDiscardArmedBeforeBranchChange = document.querySelectorAll('#changed-files-list .git-discard-confirm').length;

      // Preserve a commit draft inside same repo across branch switch
      const commitMsgInput = document.getElementById('git-commit-msg');
      if (commitMsgInput) {
        commitMsgInput.value = 'KEEP_SAME_REPO_DRAFT';
        commitMsgInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (document.getElementById('git-commit-box')?.classList.contains('is-collapsed')) {
        document.getElementById('git-commit-toggle')?.click();
      }
      document.getElementById('git-push-btn')?.click();
      const pushArmedBeforeBranchChange = !document.getElementById('git-push-confirm-row')?.classList.contains('hidden');

      // Queue a delayed openFileDiff on the OLD branch (same active path ui/panel-b.js) before branch switch
      const pOldBranchDiff = raceWb.openFileDiff('ui/panel-b.js', null, 'unstaged');
      const dOldBranchDiff = diffQueue.pop();

      const rBranchSwitch = raceWb.refreshProjectChanges();
      changesQueue.shift().resolve({ ...realChanges, branch: 'main' });
      await rBranchSwitch;

      const branchBtnVisibleAfterBranchChange = Boolean(
        document.getElementById('diff-branch-btn')
        && document.getElementById('diff-branch-btn').getClientRects().length > 0
        && !document.getElementById('diff-branch-btn').classList.contains('hidden')
        && !document.getElementById('diff-branch-btn').disabled,
      );
      const branchTextAfterBranchChange = document.getElementById('diff-branch')?.textContent?.trim();
      const pushRevokedOnBranchChange = Boolean(document.getElementById('git-push-confirm-row')?.classList.contains('hidden'));
      const fileDiscardRevokedOnBranchChange = document.querySelectorAll('#changed-files-list .git-discard-confirm').length === 0;
      const diffHiddenOnBranchChange = Boolean(document.getElementById('diff-viewer-box')?.classList.contains('hidden'));
      const hunkBtnsClearedOnBranchChange = document.querySelectorAll('#diff-viewer-body [data-hunk-action]').length === 0;
      const draftPreservedOnSameRepoBranch = document.getElementById('git-commit-msg')?.value || '';

      // Now settle the delayed old-branch openFileDiff -> MUST NOT reopen diff or restore old-branch hunk confirm!
      dOldBranchDiff.resolve(realDiffPanelB);
      await pOldBranchDiff;
      const diffStillHiddenAfterLateOldBranchDiff = Boolean(document.getElementById('diff-viewer-box')?.classList.contains('hidden'));
      const hunkCountAfterLateOldBranchDiff = document.querySelectorAll('#diff-viewer-body [data-hunk-action]').length;

      // Verify same-branch same-data refresh STILL preserves open diff & reused DOM nodes
      const pMainOpenB = raceWb.openFileDiff('ui/panel-b.js', null, 'unstaged');
      diffQueue.pop().resolve(realDiffPanelB);
      await pMainOpenB;
      const mainRowBeforeSameRefresh = document.querySelector('#changed-files-list .file-change-row[data-path="ui/panel-b.js"]');
      const rSameBranch = raceWb.refreshProjectChanges();
      changesQueue.shift().resolve({ ...realChanges, branch: 'main' });
      await rSameBranch;
      const sameBranchPreservedDiffAndRow = Boolean(
        !document.getElementById('diff-viewer-box')?.classList.contains('hidden')
        && document.querySelector('#changed-files-list .file-change-row[data-path="ui/panel-b.js"]') === mainRowBeforeSameRefresh,
      );

      document.getElementById('git-push-btn')?.click();
      const pushArmedBeforeRemoteChange = !document.getElementById('git-push-confirm-row')?.classList.contains('hidden');
      const rRemoteSwitch = raceWb.refreshProjectChanges();
      changesQueue.shift().resolve({ ...realChanges, branch: 'main', remoteName: 'upstream' });
      await rRemoteSwitch;
      const pushRevokedOnRemoteChange = Boolean(document.getElementById('git-push-confirm-row')?.classList.contains('hidden'));

      // Case 8: Delayed generateCommitMessage / getPrStatus / listProjectWorktrees from Repo A settle AFTER setProjectRoot('/virtual/repo-b')
      prQueue.length = 0;
      wtQueue.length = 0;
      genMsgQueue.length = 0;
      document.getElementById('git-gen-msg-btn')?.click();
      const staleGenA = genMsgQueue.pop();
      const pStalePrA = raceWb.refreshPrWorkbench();
      const stalePrA = prQueue.pop();
      const pStaleWtA = raceWb.refreshProjectWorktrees();
      const staleWtA = wtQueue.pop();

      raceWb.setProjectRoot('/virtual/repo-b');
      const rRepoB = raceWb.refreshProjectChanges();
      changesQueue.pop().resolve({ ...realChanges, branch: 'repo-b-branch', files: [], stagedCount: 0, unstagedCount: 0 });
      await rRepoB;

      // Resolve Repo A's stale delayed payloads AFTER Repo B is active
      staleGenA.resolve({ message: 'STALE_REPO_A_GENERATED_MSG' });
      stalePrA.resolve({ isGit: true, branch: 'feat/u3-changes-review', baseBranch: 'main', hasRemote: true, pr: { number: 999, title: 'STALE_REPO_A_PR', state: 'OPEN', checks: [], failedChecksCount: 1 } });
      staleWtA.resolve({ isGit: true, worktrees: [{ path: '/stale/wt-a', branch: 'sa/stale-a', isMain: false, exists: true, dirtyCount: 1 }] });
      await Promise.all([pStalePrA, pStaleWtA, new Promise(r => setTimeout(r, 40))]);

      const case8CommitMsgInB = document.getElementById('git-commit-msg')?.value || '';
      const case8PrTextInB = document.getElementById('git-pr-body')?.textContent || '';
      const case8WtHiddenInB = Boolean(document.getElementById('project-worktrees-box')?.classList.contains('hidden'));

      return {
        hadHunkForA,
        loadingClearsHunks,
        case1Path,
        case1HasPanelB,
        case2Path,
        case2NoError,
        case3ScopeText,
        case3HasUnstageHunk,
        case3HasStageHunk,
        case4HiddenAfterResolve,
        case4HiddenAfterReject,
        case5Branch,
        case5RowCount,
        confirmArmedOnB,
        case6PathAfterLateHunk,
        case6BConfirmPreserved,
        case6StillHasPanelB,
        branchBtnVisibleBeforeBranchChange,
        fileDiscardArmedBeforeBranchChange,
        pushArmedBeforeBranchChange,
        branchBtnVisibleAfterBranchChange,
        branchTextAfterBranchChange,
        pushRevokedOnBranchChange,
        fileDiscardRevokedOnBranchChange,
        diffHiddenOnBranchChange,
        hunkBtnsClearedOnBranchChange,
        draftPreservedOnSameRepoBranch,
        diffStillHiddenAfterLateOldBranchDiff,
        hunkCountAfterLateOldBranchDiff,
        sameBranchPreservedDiffAndRow,
        pushArmedBeforeRemoteChange,
        pushRevokedOnRemoteChange,
        case8CommitMsgInB,
        case8PrLeaked: case8PrTextInB.includes('STALE_REPO_A_PR'),
        case8WtHiddenInB,
      };
    })()`);

    assert.equal(raceCheck.hadHunkForA, true);
    assert.equal(raceCheck.loadingClearsHunks, true, 'Switching files must immediately detach previous file hunk actions');
    assert.equal(raceCheck.case1Path, 'ui/panel-b.js');
    assert.equal(raceCheck.case1HasPanelB, true, 'Late A success must never overwrite B');
    assert.equal(raceCheck.case2Path, 'ui/panel-b.js');
    assert.equal(raceCheck.case2NoError, true, 'Late A failure must never overwrite B');
    assert.equal(raceCheck.case3ScopeText, '已暂存', 'Late unstaged response must never overwrite same-path staged scope');
    assert.equal(raceCheck.case3HasUnstageHunk, true);
    assert.equal(raceCheck.case3HasStageHunk, false);
    assert.equal(raceCheck.case4HiddenAfterResolve, true, 'Late resolve after close must not reopen diff');
    assert.equal(raceCheck.case4HiddenAfterReject, true, 'Late reject after close must not reopen diff');
    assert.equal(raceCheck.case5Branch, 'feat/u3-changes-review', 'Stale projectChanges must not overwrite newer project state');
    assert.ok(raceCheck.case5RowCount >= 9);
    assert.equal(raceCheck.confirmArmedOnB, '确认撤销?');
    assert.equal(raceCheck.case6PathAfterLateHunk, 'ui/panel-b.js', 'Late hunk response from File A must not overwrite File B');
    assert.equal(raceCheck.case6BConfirmPreserved, '确认撤销?', 'Late hunk response from File A must not clear File B hunk confirmation');
    assert.equal(raceCheck.case6StillHasPanelB, true);
    assert.equal(raceCheck.branchBtnVisibleBeforeBranchChange, true, 'Branch button must be visible before branch change');
    assert.equal(raceCheck.fileDiscardArmedBeforeBranchChange, 1);
    assert.equal(raceCheck.pushArmedBeforeBranchChange, true);
    assert.equal(raceCheck.branchBtnVisibleAfterBranchChange, true, 'Branch button must remain visible and enabled after branch change');
    assert.equal(raceCheck.branchTextAfterBranchChange, 'main');
    assert.equal(raceCheck.pushRevokedOnBranchChange, true, 'Push confirmation must revoke when branch changes');
    assert.equal(raceCheck.fileDiscardRevokedOnBranchChange, true, 'Same-path file discard confirmation must revoke when branch changes');
    assert.equal(raceCheck.diffHiddenOnBranchChange, true, 'Stale diff must close when branch changes');
    assert.equal(raceCheck.hunkBtnsClearedOnBranchChange, true, 'Stale hunk discard confirmation must clear when branch changes');
    assert.equal(raceCheck.draftPreservedOnSameRepoBranch, 'KEEP_SAME_REPO_DRAFT', 'Same-repo branch switch must preserve commit draft');
    assert.equal(raceCheck.diffStillHiddenAfterLateOldBranchDiff, true, 'Delayed old-branch openFileDiff must NOT reopen diff after branch switch');
    assert.equal(raceCheck.hunkCountAfterLateOldBranchDiff, 0);
    assert.equal(raceCheck.sameBranchPreservedDiffAndRow, true, 'Same-branch identical refresh must preserve open diff and file row DOM node');
    assert.equal(raceCheck.pushArmedBeforeRemoteChange, true);
    assert.equal(raceCheck.pushRevokedOnRemoteChange, true, 'Push confirmation must revoke when remote changes');
    assert.equal(raceCheck.case8CommitMsgInB, '', 'Late generateCommitMessage from Repo A must not write into Repo B');
    assert.equal(raceCheck.case8PrLeaked, false, 'Late getPrStatus from Repo A must not render into Repo B');
    assert.equal(raceCheck.case8WtHiddenInB, true, 'Late listProjectWorktrees from Repo A must not show in Repo B');

    if (screenshotDir) {
      await writeFile(path.join(screenshotDir, 'metrics.json'), JSON.stringify(metrics, null, 2), 'utf8');
    }

    assert.deepEqual(cdp.exceptions, [], `Unexpected renderer exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(runTmpDir);
  }
});
