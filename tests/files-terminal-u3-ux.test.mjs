import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CdpClient,
  buildElectronTestEnv,
  getFreePort,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForPageTarget,
} from './electron-test-helpers.mjs';
import { TaskStore } from '../runtime/task-store.mjs';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveScreenshotDir() {
  const raw = String(process.env.SAVE_U3_SCREENSHOTS || '').trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') return null;
  if (raw === '1' || raw.toLowerCase() === 'true') {
    return path.join(APP_ROOT, 'evidence');
  }
  return path.isAbsolute(raw) ? raw : path.resolve(APP_ROOT, raw);
}

async function seedFixtureProject(projectDir) {
  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(path.join(projectDir, 'packages/workspace-inspector-long-directory-name/sub-module'), { recursive: true });
  await mkdir(path.join(projectDir, 'assets'), { recursive: true });
  await mkdir(path.join(projectDir, 'docs'), { recursive: true });

  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({
    name: 'u3-inspector-fixture',
    version: '0.1.0',
    scripts: {
      test: 'echo fixture-test',
      lint: 'echo fixture-lint',
      build: 'echo fixture-build',
      typecheck: 'echo fixture-types',
      preview: 'echo fixture-preview',
    },
  }, null, 2));

  await writeFile(path.join(projectDir, 'README.md'), '# U3 Inspector Fixture\n\n安全本地只读文件与终端测试项目。\n');

  const sampleLines = [
    '// U3 文件预览与多行引用测试样本',
    'export function createPreviewController(options = {}) {',
    '  const state = { activePath: "", requestSeq: 0, selectedRange: null };',
    '  return {',
    '    open(relPath) {',
    '      state.requestSeq += 1;',
    '      state.activePath = relPath;',
    '      return { seq: state.requestSeq, path: relPath };',
    '    },',
  ];
  for (let i = 1; i <= 95; i += 1) {
    sampleLines.push(`    step_${String(i).padStart(2, '0')}: () => "line_${i}_inspector_preview_payload_check_${i}",`);
  }
  sampleLines.push('  };', '}', '');
  await writeFile(path.join(projectDir, 'src/sample.mjs'), sampleLines.join('\n'));
  for (let i = 1; i <= 18; i += 1) {
    await writeFile(path.join(projectDir, `src/module-${String(i).padStart(2, '0')}.mjs`), `export const mod_${i} = ${i};\n`);
  }
  await writeFile(
    path.join(projectDir, 'packages/workspace-inspector-long-directory-name/sub-module/very-long-inspector-preview-service-implementation.mjs'),
    'export const LONG_PATH_MODULE = "very-long-inspector-preview-service-implementation.mjs";\nexport function verifyLongPath() {\n  return LONG_PATH_MODULE.length;\n}\n',
  );
  await writeFile(path.join(projectDir, 'assets/logo.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02, 0x03, 0x00, 0xff]));
  const chunk = '0123456789abcdef_truncated_preview_line_check\n';
  await writeFile(path.join(projectDir, 'docs/large-log.txt'), chunk.repeat(5200));
}

function seedFixtureDb(userDataDir, projectDir) {
  const store = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const now = new Date().toISOString();
  try {
    store.db.prepare(
      `INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated) VALUES(?,?,?,?,0,1,?,?)`,
    ).run('u3-conv-main', 'U3 检查器文件与终端实测', projectDir, null, now, now);
    store.db.prepare(
      `INSERT INTO sa_messages(id, conversation_id, run_id, role, content, mentions_json, metadata_json, created) VALUES(?,?,?,?,?,?,?,?)`,
    ).run('u3-m-1', 'u3-conv-main', null, 'user', '核对检查器标签、只读文件预览与内置终端。', '[]', '{}', now);
  } finally {
    store.db.close();
  }
}

test('U3 static contract: CSP, safe DOM, required IDs, #ins-files CSS isolation, and reduced-motion', async () => {
  const [html, filesJs, termJs, appJs, styleCss, termCss] = await Promise.all([
    readFile(path.join(APP_ROOT, 'ui/index.html'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/project-files.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/terminal-panel.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/app.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/style.css'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/styles/terminal-pr.css'), 'utf8'),
  ]);

  assert.match(html, /default-src 'self'/, 'CSP default-src self must stay intact');
  assert.match(html, /connect-src 'none'/, 'CSP connect-src none must stay intact');
  for (const id of [
    'ins-files',
    'file-tree-breadcrumb',
    'refresh-tree',
    'file-tree-list',
    'file-viewer-box',
    'file-viewer-path',
    'file-viewer-notice',
    'file-viewer-quote-btn',
    'file-viewer-copy',
    'file-viewer-close',
    'file-viewer-body',
    'ins-terminal',
    'term-tabs',
    'term-new-btn',
    'term-clear-btn',
    'term-widen-btn',
    'term-send-chat-btn',
    'term-scripts-bar',
    'term-viewport',
    'term-status-bar',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `ui/index.html must preserve #${id}`);
  }

  const unsafeDomRe = /\.(?:innerHTML|outerHTML)\s*=|\binsertAdjacentHTML\s*\(/;
  assert.equal(unsafeDomRe.test(filesJs), false, 'ui/project-files.js must use safe DOM APIs only');
  assert.equal(unsafeDomRe.test(termJs), false, 'ui/terminal-panel.js must use safe DOM APIs only');
  assert.equal(unsafeDomRe.test(appJs), false, 'ui/app.js must use safe DOM APIs only');

  assert.match(styleCss, /#ins-files\s+\.file-change-row/, 'file browser row styling must be scoped under #ins-files');
  assert.match(styleCss, /#ins-files\s+\.file-breadcrumb/, 'file breadcrumb styling must be scoped under #ins-files');
  assert.match(termCss, /prefers-reduced-motion:\s*reduce/, 'terminal styles must honor prefers-reduced-motion');
});

test('U3 Electron E2E: inspector tabs keyboard, files UX & async races, terminal concurrency/focus/safety across narrow/default/wide', { timeout: 90_000 }, async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-u3-files-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectDir = path.join(baseTmp, 'proj');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await seedFixtureProject(projectDir);
  seedFixtureDb(userDataDir, projectDir);

  const screenshotDir = resolveScreenshotDir();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: projectDir });
  const child = spawnElectron(port, env, APP_ROOT);
  let cdp = null;

  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });

    const booted = await cdp.eval(`(async () => {
      for (let i = 0; i < 200; i++) {
        if (
          typeof drafts !== 'undefined'
          && Boolean(projectInfo?.rootPath)
          && typeof projectFileBrowser !== 'undefined'
          && projectFileBrowser !== null
          && typeof terminalPanel !== 'undefined'
          && terminalPanel !== null
        ) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(booted, true, 'Electron app must boot with isolated U3 fixture');

    // Verify Electron default sandbox
    const sandbox = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasDesktop: typeof window.desktop === 'object' && window.desktop !== null,
      projectRoot: projectInfo?.rootPath || '',
    })`);
    assert.equal(sandbox.hasRequire, false);
    assert.equal(sandbox.hasProcess, false);
    assert.equal(sandbox.hasDesktop, true);
    assert.equal(sandbox.projectRoot, projectDir);

    // 1. Inspector tabs WAI-ARIA keyboard navigation: arrows/Home/End move focus only; NEVER launch terminal when arrowing past it; Enter/Space activates
    const tabKeyboard = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      showSidebar(true, false);
      showInspector(true, false);
      switchInspectorTab('changes');
      await wait(60);
      const beforeSessions = (await window.desktop.listTerminals()).length;
      const changesTab = document.querySelector('.ins-tab[data-tab="changes"]');
      changesTab.focus();
      const sendKey = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      sendKey('ArrowRight');
      const f1 = document.activeElement?.dataset?.tab;
      sendKey('ArrowRight');
      const f2 = document.activeElement?.dataset?.tab;
      sendKey('ArrowRight');
      const f3 = document.activeElement?.dataset?.tab;
      sendKey('End');
      const fEnd = document.activeElement?.dataset?.tab;
      sendKey('Home');
      const fHome = document.activeElement?.dataset?.tab;
      sendKey('ArrowRight');
      const fBeforeEnter = document.activeElement?.dataset?.tab;
      await wait(120);
      const sessionsAfterArrow = (await window.desktop.listTerminals()).length;
      const activeBeforeEnter = document.querySelector('.ins-tab.active')?.dataset?.tab;
      sendKey('Enter');
      await wait(80);
      const activeAfterEnter = document.querySelector('.ins-tab.active')?.dataset?.tab;
      // Space activates another non-terminal tab (agents)
      sendKey('ArrowRight'); // terminal (focus only)
      sendKey('ArrowRight'); // agents (focus only)
      await wait(80);
      const sessionsAfterSecondPass = (await window.desktop.listTerminals()).length;
      sendKey(' ');
      await wait(60);
      const activeAfterSpace = document.querySelector('.ins-tab.active')?.dataset?.tab;
      return {
        f1,
        f2,
        f3,
        fEnd,
        fHome,
        fBeforeEnter,
        activeBeforeEnter,
        activeAfterEnter,
        activeAfterSpace,
        terminalLaunchesWhileArrowing: Math.max(sessionsAfterArrow, sessionsAfterSecondPass) - beforeSessions,
      };
    })()`);
    assert.equal(tabKeyboard.f1, 'files');
    assert.equal(tabKeyboard.f2, 'terminal');
    assert.equal(tabKeyboard.f3, 'agents');
    assert.equal(tabKeyboard.fEnd, 'events');
    assert.equal(tabKeyboard.fHome, 'changes');
    assert.equal(tabKeyboard.fBeforeEnter, 'files');
    assert.equal(tabKeyboard.activeBeforeEnter, 'changes', 'arrow keys must move focus without activating');
    assert.equal(tabKeyboard.terminalLaunchesWhileArrowing, 0, 'arrowing past terminal tab must NEVER launch terminal');
    assert.equal(tabKeyboard.activeAfterEnter, 'files', 'Enter must activate focused tab');
    assert.equal(tabKeyboard.activeAfterSpace, 'agents', 'Space must activate focused tab');

    // 2. Files browser: hierarchy, long path tooltip, hover stability, line jump/multi-line quote, copy SVG, binary & truncated notices, same-project tab preservation
    const filesUx = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const raf2 = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      switchInspectorTab('files');
      await projectFileBrowser.loadProjectTree('packages/workspace-inspector-long-directory-name/sub-module');
      await wait(60);
      const longRow = document.querySelector('#file-tree-list .file-change-row[data-entry-kind="file"]');
      const longRowTitle = longRow?.title || '';
      const beforeRect = longRow?.getBoundingClientRect();
      longRow?.focus();
      await raf2();
      const afterFocusRect = longRow?.getBoundingClientRect();
      const rowFocusDriftPx = beforeRect && afterFocusRect
        ? Math.max(Math.abs(afterFocusRect.top - beforeRect.top), Math.abs(afterFocusRect.left - beforeRect.left))
        : 99;
      const crumbTitle = document.getElementById('file-tree-breadcrumb')?.title || '';

      // Navigate via back button
      const upBtn = document.querySelector('#file-tree-list .file-change-row.is-up');
      upBtn.click();
      await wait(80);
      const dirAfterBack = projectFileBrowser.getCurrentTreeDir();

      // Open binary file -> notice & copy disabled & quote hidden
      await projectFileBrowser.openProjectFile('assets/logo.bin');
      await wait(60);
      const binaryText = document.getElementById('file-viewer-body')?.textContent || '';
      const binaryNotice = document.getElementById('file-viewer-notice')?.textContent || '';
      const binaryCopyDisabled = Boolean(document.getElementById('file-viewer-copy')?.disabled);

      // Open truncated > 200KB file -> truncation notice shown
      await projectFileBrowser.openProjectFile('docs/large-log.txt');
      await wait(80);
      const truncNotice = document.getElementById('file-viewer-notice')?.textContent || '';
      const truncCopyDisabled = Boolean(document.getElementById('file-viewer-copy')?.disabled);

      // Open src/sample.mjs with line jump, multi-line Shift-click selection, quote to composer, scroll preservation across tab switches
      await projectFileBrowser.loadProjectTree('src');
      await projectFileBrowser.openProjectFile('src/sample.mjs', { startLine: 2, endLine: 4 });
      await wait(80);
      const selectedRow = document.querySelector('#file-tree-list .file-change-row.selected');
      const selectedRowPath = selectedRow?.dataset?.entryPath || '';
      const pathTitle = document.getElementById('file-viewer-path')?.title || '';
      const copyHasSvg = Boolean(document.querySelector('#file-viewer-copy svg.ico'));

      const viewerBody = document.getElementById('file-viewer-body');
      const ln5 = viewerBody.querySelector('.fv-line[data-line="5"] .fv-ln');
      const ln8 = viewerBody.querySelector('.fv-line[data-line="8"] .fv-ln');
      ln5.click();
      ln8.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
      await raf2();
      const quoteLabel = document.getElementById('file-viewer-quote-btn')?.textContent || '';
      document.getElementById('file-viewer-quote-btn').click();
      await wait(50);
      const draftAfterQuote = document.getElementById('draft')?.value || '';

      // Scroll both tree and viewer, then switch tabs away and back in SAME project
      const treeList = document.getElementById('file-tree-list');
      treeList.scrollTop = 90;
      viewerBody.scrollTop = 210;
      await raf2();
      const treeTopBefore = treeList.scrollTop;
      const viewerTopBefore = viewerBody.scrollTop;
      const rowRefBefore = treeList.querySelector('.file-change-row');

      switchInspectorTab('changes');
      await wait(50);
      switchInspectorTab('files');
      await wait(80);
      await raf2();

      return {
        longRowTitle,
        crumbTitle,
        rowFocusDriftPx,
        dirAfterBack,
        binaryText,
        binaryNotice,
        binaryCopyDisabled,
        truncNotice,
        truncCopyDisabled,
        selectedRowPath,
        pathTitle,
        copyHasSvg,
        quoteLabel,
        draftAfterQuote,
        sameTreeDom: treeList.querySelector('.file-change-row') === rowRefBefore,
        treeScrollDiff: Math.abs(treeList.scrollTop - treeTopBefore),
        viewerScrollDiff: Math.abs(viewerBody.scrollTop - viewerTopBefore),
        lineRangeStillSelected: Boolean(viewerBody.querySelector('.fv-line[data-line="5"].is-selected') && viewerBody.querySelector('.fv-line[data-line="8"].is-selected')),
        quoteStillVisible: !document.getElementById('file-viewer-quote-btn').classList.contains('hidden'),
      };
    })()`);
    assert.ok(filesUx.longRowTitle.includes('very-long-inspector-preview-service-implementation.mjs'));
    assert.ok(filesUx.crumbTitle.includes('workspace-inspector-long-directory-name/sub-module'));
    assert.ok(filesUx.rowFocusDriftPx <= 1, `file row focus drift ${filesUx.rowFocusDriftPx}px > 1px`);
    assert.equal(filesUx.dirAfterBack, 'packages/workspace-inspector-long-directory-name');
    assert.ok(filesUx.binaryText.includes('二进制文件'));
    assert.ok(filesUx.binaryNotice.includes('二进制文件'));
    assert.equal(filesUx.binaryCopyDisabled, true);
    assert.ok(filesUx.truncNotice.includes('截断'));
    assert.equal(filesUx.truncCopyDisabled, false);
    assert.equal(filesUx.selectedRowPath, 'src/sample.mjs');
    assert.equal(filesUx.pathTitle, 'src/sample.mjs#L2-L4');
    assert.equal(filesUx.copyHasSvg, true);
    assert.equal(filesUx.quoteLabel, '引用 L5-L8');
    assert.ok(filesUx.draftAfterQuote.includes('src/sample.mjs#L5-L8'));
    assert.equal(filesUx.sameTreeDom, true, 'same-project tab switch must preserve file tree DOM');
    assert.ok(filesUx.treeScrollDiff <= 2, `tree scroll diff ${filesUx.treeScrollDiff}px`);
    assert.ok(filesUx.viewerScrollDiff <= 2, `viewer scroll diff ${filesUx.viewerScrollDiff}px`);
    assert.equal(filesUx.lineRangeStillSelected, true, 'same-project tab switch must preserve line selection');
    assert.equal(filesUx.quoteStillVisible, true, 'same-project tab switch must preserve quote button');

    // 3. Deterministic async race tests for project-files:
    //    - A->B tree & file races, delayed failure
    //    - A open -> B slow load: copy/line-click/quote blocked during load -> B succeeds & fails cleanly
    //    - close during load, cross-project cleanup (tree + preview cleared), onTabShown scroll restore guard
    const fileRaces = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const raf2 = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const mk = tag => document.createElement(tag);
      const wrap = mk('div');
      wrap.style.position = 'fixed';
      wrap.style.left = '-9999px';
      wrap.style.top = '0';
      wrap.style.width = '360px';
      wrap.style.height = '400px';
      const mapEl = {
        'ins-files': mk('div'),
        'file-tree-breadcrumb': mk('div'),
        'file-tree-list': mk('div'),
        'file-viewer-box': mk('div'),
        'file-viewer-path': mk('strong'),
        'file-viewer-notice': mk('div'),
        'file-viewer-body': mk('pre'),
        'file-viewer-quote-btn': mk('button'),
        'file-viewer-copy': mk('button'),
        'file-viewer-close': mk('button'),
        'refresh-tree': mk('button'),
      };
      mapEl['file-tree-list'].style.height = '80px';
      mapEl['file-tree-list'].style.overflow = 'auto';
      mapEl['file-viewer-body'].style.height = '80px';
      mapEl['file-viewer-body'].style.overflow = 'auto';
      mapEl['file-viewer-box'].className = 'hidden';
      mapEl['file-viewer-quote-btn'].className = 'hidden';
      mapEl['file-viewer-box'].append(
        mapEl['file-viewer-path'],
        mapEl['file-viewer-quote-btn'],
        mapEl['file-viewer-copy'],
        mapEl['file-viewer-close'],
        mapEl['file-viewer-notice'],
        mapEl['file-viewer-body'],
      );
      mapEl['ins-files'].append(mapEl['file-tree-breadcrumb'], mapEl['file-tree-list'], mapEl['file-viewer-box']);
      wrap.append(mapEl['ins-files']);
      document.body.append(wrap);

      let mockRoot = '/tmp/proj-alpha';
      const copiedTexts = [];
      const quotedRanges = [];
      const manyLines = prefix => Array.from({ length: 40 }, (_, i) => \`const \${prefix}_\${i + 1} = \${i + 1};\`).join('\\n');
      const mockDesktop = {
        projectTree: async dir => {
          if (dir === 'slow-a') { await wait(100); return { entries: [{ name: 'stale-a.js', path: 'slow-a/stale-a.js', kind: 'file' }] }; }
          if (dir === 'many-dir') {
            await wait(10);
            return { entries: Array.from({ length: 24 }, (_, i) => ({ name: \`file-\${i}.js\`, path: \`many-dir/file-\${i}.js\`, kind: 'file' })) };
          }
          await wait(15);
          return { entries: [{ name: 'fresh-b.js', path: dir ? dir + '/fresh-b.js' : 'fresh-b.js', kind: 'file' }] };
        },
        projectReadFile: async rel => {
          if (rel === 'file-a.js') { await wait(10); return { path: rel, content: manyLines('fileA'), binary: false, truncated: false, sizeBytes: 400 }; }
          if (rel === 'slow-b-ok.js') { await wait(90); return { path: rel, content: manyLines('fileB'), binary: false, truncated: false, sizeBytes: 420 }; }
          if (rel === 'slow-b-fail.js') { await wait(90); throw new Error('EACCES denied B'); }
          if (rel === 'slow-fail-a.js') { await wait(100); throw new Error('ENOENT stale A'); }
          if (rel === 'slow-close.js') { await wait(90); return { path: rel, content: 'should not reopen', binary: false, truncated: false, sizeBytes: 17 }; }
          if (rel === 'slow-proj-switch.js') { await wait(90); return { path: rel, content: 'old project content', binary: false, truncated: false, sizeBytes: 19 }; }
          await wait(15);
          return { path: rel, content: 'const fastB = 2;\\nconst line2 = 3;', binary: false, truncated: false, sizeBytes: 34 };
        },
      };
      const fb = window.createProjectFileBrowser({
        el: id => mapEl[id] || null,
        desktop: mockDesktop,
        showInspector: () => {},
        switchInspectorTab: () => {},
        copyToClipboard: txt => copiedTexts.push(txt),
        showSaveStatus: () => {},
        getProjectRoot: () => mockRoot,
        onQuoteFileRange: q => quotedRanges.push(q),
      });

      try {
        // Race 1: loadProjectTree slow-a -> fast-b
        const t1 = fb.loadProjectTree('slow-a');
        const t2 = fb.loadProjectTree('fast-b');
        await Promise.allSettled([t1, t2]);
        const treeAfterAB = mapEl['file-tree-list'].textContent;

        // Race 2: openProjectFile slow-fail-a (with line range) -> fast-b
        const f1 = fb.openProjectFile('slow-fail-a.js', { startLine: 1, endLine: 2 });
        const f2 = fb.openProjectFile('fast-b.js');
        await Promise.allSettled([f1, f2]);
        const pathAfterAB = mapEl['file-viewer-path'].textContent;
        const bodyAfterAB = mapEl['file-viewer-body'].textContent;
        const quoteHiddenAfterAB = mapEl['file-viewer-quote-btn'].classList.contains('hidden');

        // Race 3: A already open with line selected -> slow load B -> copy/line-click/quote MUST be blocked during B load!
        await fb.openProjectFile('file-a.js', { startLine: 2, endLine: 4 });
        const pendingB = fb.openProjectFile('slow-b-ok.js');
        await wait(15);
        const copyDisabledDuringBLoad = Boolean(mapEl['file-viewer-copy'].disabled);
        const quoteHiddenDuringBLoad = mapEl['file-viewer-quote-btn'].classList.contains('hidden');
        const isLoadingClassDuringBLoad = mapEl['file-viewer-box'].classList.contains('is-loading');
        mapEl['file-viewer-copy'].click();
        const oldLn = mapEl['file-viewer-body'].querySelector('.fv-line[data-line="3"] .fv-ln');
        if (oldLn) oldLn.click();
        mapEl['file-viewer-quote-btn'].click();
        const copiedDuringBLoad = copiedTexts.length;
        const quotedDuringBLoad = quotedRanges.length;
        const quoteStillHiddenAfterOldLineClick = mapEl['file-viewer-quote-btn'].classList.contains('hidden');

        // Wait for B to succeed -> copy & quote now work for B!
        await pendingB;
        const copyEnabledAfterBSuccess = !mapEl['file-viewer-copy'].disabled;
        mapEl['file-viewer-copy'].click();
        const copiedBContent = copiedTexts[copiedTexts.length - 1] || '';
        const bLn = mapEl['file-viewer-body'].querySelector('.fv-line[data-line="2"] .fv-ln');
        if (bLn) bLn.click();
        mapEl['file-viewer-quote-btn'].click();
        const quotedBPath = quotedRanges[quotedRanges.length - 1]?.path || '';

        // Race 4: B already open -> slow fail C -> blocked during load & disabled after failure
        const copiedBeforeFail = copiedTexts.length;
        const quotedBeforeFail = quotedRanges.length;
        const pendingFail = fb.openProjectFile('slow-b-fail.js');
        await wait(15);
        mapEl['file-viewer-copy'].click();
        const prevLn = mapEl['file-viewer-body'].querySelector('.fv-line[data-line="4"] .fv-ln');
        if (prevLn) prevLn.click();
        await pendingFail;
        const copyDisabledAfterFail = Boolean(mapEl['file-viewer-copy'].disabled);
        const quoteHiddenAfterFail = mapEl['file-viewer-quote-btn'].classList.contains('hidden');
        const copiedDuringOrAfterFail = copiedTexts.length - copiedBeforeFail;
        const quotedDuringOrAfterFail = quotedRanges.length - quotedBeforeFail;

        // Race 5: close viewer while slow-close.js is in flight
        const fClose = fb.openProjectFile('slow-close.js');
        await wait(15);
        mapEl['file-viewer-close'].click();
        await fClose;
        const viewerStayedClosed = mapEl['file-viewer-box'].classList.contains('hidden');

        // Race 6: onTabShown deferred scroll restore MUST NOT overwrite newly opened directory/file scrollTop!
        await fb.loadProjectTree('many-dir');
        await fb.openProjectFile('file-a.js');
        mapEl['file-tree-list'].scrollTop = 140;
        mapEl['file-viewer-body'].scrollTop = 180;
        fb.onTabHidden();
        await fb.onTabShown(); // schedules rAF scroll restore to 140 / 180
        // Immediately load a new tree & file BEFORE rAF fires
        const fastTreeP = fb.loadProjectTree('fast-b');
        const fastFileP = fb.openProjectFile('fast-b.js');
        await Promise.all([fastTreeP, fastFileP]);
        await raf2();
        const newTreeScrollAfterGuardedRaf = mapEl['file-tree-list'].scrollTop;
        const newFileScrollAfterGuardedRaf = mapEl['file-viewer-body'].scrollTop;

        // Race 7: cross-project switch clears old tree rows, breadcrumb, preview, AND ignores late old-project read
        const fProj = fb.openProjectFile('slow-proj-switch.js');
        await wait(15);
        mockRoot = '/tmp/proj-beta';
        fb.clearFileViewer();
        const oldRowsClearedOnSwitch = mapEl['file-tree-list'].querySelectorAll('.file-change-row').length === 0;
        const oldBreadcrumbClearedOnSwitch = mapEl['file-tree-breadcrumb'].childNodes.length === 0;
        const oldViewerBodyClearedOnSwitch = mapEl['file-viewer-body'].textContent === '';
        await fProj;
        const viewerIgnoredOldProject = mapEl['file-viewer-box'].classList.contains('hidden');

        return {
          treeAfterAB,
          pathAfterAB,
          bodyAfterAB,
          quoteHiddenAfterAB,
          copyDisabledDuringBLoad,
          quoteHiddenDuringBLoad,
          isLoadingClassDuringBLoad,
          copiedDuringBLoad,
          quotedDuringBLoad,
          quoteStillHiddenAfterOldLineClick,
          copyEnabledAfterBSuccess,
          copiedBContent,
          quotedBPath,
          copyDisabledAfterFail,
          quoteHiddenAfterFail,
          copiedDuringOrAfterFail,
          quotedDuringOrAfterFail,
          viewerStayedClosed,
          newTreeScrollAfterGuardedRaf,
          newFileScrollAfterGuardedRaf,
          oldRowsClearedOnSwitch,
          oldBreadcrumbClearedOnSwitch,
          oldViewerBodyClearedOnSwitch,
          viewerIgnoredOldProject,
        };
      } finally {
        wrap.remove();
      }
    })()`);
    assert.ok(fileRaces.treeAfterAB.includes('fresh-b.js') && !fileRaces.treeAfterAB.includes('stale-a.js'));
    assert.equal(fileRaces.pathAfterAB, 'fast-b.js');
    assert.ok(fileRaces.bodyAfterAB.includes('fastB') && !fileRaces.bodyAfterAB.includes('ENOENT'));
    assert.equal(fileRaces.quoteHiddenAfterAB, true, 'old line quote from A must not leak onto B');
    assert.equal(fileRaces.copyDisabledDuringBLoad, true, 'copy button must disable immediately when loading B');
    assert.equal(fileRaces.quoteHiddenDuringBLoad, true, 'quote button must hide immediately when loading B');
    assert.equal(fileRaces.isLoadingClassDuringBLoad, true, 'viewer box must reflect loading state');
    assert.equal(fileRaces.copiedDuringBLoad, 0, 'clicking copy while B loads must not copy A');
    assert.equal(fileRaces.quotedDuringBLoad, 0, 'clicking quote while B loads must not quote A');
    assert.equal(fileRaces.quoteStillHiddenAfterOldLineClick, true, 'clicking old line of A while B loads must not re-enable quote');
    assert.equal(fileRaces.copyEnabledAfterBSuccess, true, 'copy button must re-enable after B loads');
    assert.ok(fileRaces.copiedBContent.includes('fileB_1'), 'copy after B loads must copy B content');
    assert.equal(fileRaces.quotedBPath, 'slow-b-ok.js', 'quote after B loads must reference B');
    assert.equal(fileRaces.copyDisabledAfterFail, true, 'copy button must stay disabled after B fails');
    assert.equal(fileRaces.quoteHiddenAfterFail, true, 'quote button must stay hidden after B fails');
    assert.equal(fileRaces.copiedDuringOrAfterFail, 0);
    assert.equal(fileRaces.quotedDuringOrAfterFail, 0);
    assert.equal(fileRaces.viewerStayedClosed, true, 'late file response must not reopen closed viewer');
    assert.equal(fileRaces.newTreeScrollAfterGuardedRaf, 0, 'stale onTabShown rAF must not overwrite new directory scrollTop');
    assert.equal(fileRaces.newFileScrollAfterGuardedRaf, 0, 'stale onTabShown rAF must not overwrite new file scrollTop');
    assert.equal(fileRaces.oldRowsClearedOnSwitch, true, 'project switch must clear old file tree rows');
    assert.equal(fileRaces.oldBreadcrumbClearedOnSwitch, true, 'project switch must clear old breadcrumb');
    assert.equal(fileRaces.oldViewerBodyClearedOnSwitch, true, 'project switch must clear old viewer body');
    assert.equal(fileRaces.viewerIgnoredOldProject, true, 'late file response from old project must be discarded');

    // 4. Deterministic terminal concurrency, verbatim multi-line preview, control-char blocking,
    //    session-switch abort, focus-steal guard, and closed-session non-reopen
    const termFixture = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const pane = document.createElement('div');
      pane.id = 'mock-ins-terminal';
      const inspector = document.createElement('div');
      const tabs = document.createElement('div');
      const scripts = document.createElement('div');
      const preview = document.createElement('div');
      preview.className = 'hidden';
      const previewTitle = document.createElement('span');
      const previewCode = document.createElement('pre');
      const previewCopy = document.createElement('button');
      const previewClose = document.createElement('button');
      preview.append(previewTitle, previewCopy, previewClose, previewCode);
      const viewport = document.createElement('div');
      const status = document.createElement('div');
      const newBtn = document.createElement('button');
      const clearBtn = document.createElement('button');
      const widenBtn = document.createElement('button');
      const sendBtn = document.createElement('button');
      pane.append(tabs, scripts, preview, viewport, status);
      inspector.append(pane);
      document.body.append(inspector);

      const mapEl = {
        'ins-terminal': pane,
        'inspector': inspector,
        'term-tabs': tabs,
        'term-scripts-bar': scripts,
        'term-prefill-preview': preview,
        'term-prefill-title': previewTitle,
        'term-prefill-code': previewCode,
        'term-prefill-copy': previewCopy,
        'term-prefill-close': previewClose,
        'term-viewport': viewport,
        'term-status-bar': status,
        'term-new-btn': newBtn,
        'term-clear-btn': clearBtn,
        'term-widen-btn': widenBtn,
        'term-send-chat-btn': sendBtn,
      };
      let createCount = 0;
      let shouldFailWrite = false;
      const writes = [];
      const killed = [];
      const sessions = new Map();
      let seq = 0;
      const mockDesktop = {
        listProjectScripts: async () => [{ name: 'test', command: 'echo ok' }],
        listTerminals: async () => [...sessions.values()],
        createTerminal: async (opts = {}) => {
          createCount += 1;
          await wait(60);
          const id = 'mock-s-' + (++seq);
          const meta = { id, title: opts.title || ('终端 ' + seq), cwd: '/tmp/proj', shell: '/bin/zsh', pty: true, status: 'running' };
          sessions.set(id, meta);
          return meta;
        },
        getTerminalScrollback: async (id) => {
          await wait(80);
          return 'scrollback-' + id;
        },
        writeTerminal: async (payload) => {
          if (shouldFailWrite) throw new Error('PTY_WRITE_FAILED');
          writes.push(payload);
          return { ok: true };
        },
        resizeTerminal: async () => ({ ok: true }),
        killTerminal: async (id) => { killed.push(id); sessions.delete(id); return { ok: true }; },
        getTerminalTail: async () => 'tail output',
        onTerminalData: () => () => {},
        onTerminalExit: () => () => {},
      };

      const tp = window.createTerminalPanel({
        el: id => mapEl[id] || null,
        desktop: mockDesktop,
        getProjectRoot: () => '/tmp/proj',
        onSendToComposer: () => {},
      });

      // A) Concurrent onTabShown + single-line prefillCommand -> creates ONLY 1 session and sends exact printable single line WITHOUT CR/LF
      const p1 = tp.onTabShown();
      const p2 = tp.prefillCommand('echo "single line ok"\\n');
      const [, singleRes] = await Promise.all([p1, p2]);
      const createCountAfterConcurrent = createCount;
      const singlePayload = writes[0]?.data || '';
      const singleContainsNewline = /[\\r\\n]/.test(singlePayload);

      // B) Truly multi-line script with CRLF, blank line, comment, quotes, conditional, backslash continuation, and trailing newline ->
      //    0 PTY writes, NEVER rewritten with &&, verbatim preview shown, copy button copies exact original script, and closable
      const writesBeforeMultiline = writes.length;
      const multiScript = [
        '# keep comment intact',
        'if [ -n "hello world" ]; then',
        '  echo "line one" \\\\',
        '    "line two"',
        '',
        'fi',
        '',
      ].join('\\r\\n');
      const copiedMultiline = [];
      const origClipboard = navigator.clipboard;
      const origWriteText = origClipboard && typeof origClipboard.writeText === 'function'
        ? origClipboard.writeText.bind(origClipboard)
        : null;
      let redefinedClipboard = false;
      try {
        try {
          if (origClipboard) {
            origClipboard.writeText = async txt => { copiedMultiline.push(String(txt)); };
          } else {
            throw new Error('no_clipboard');
          }
        } catch {
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: async txt => { copiedMultiline.push(String(txt)); } },
          });
          redefinedClipboard = true;
        }
        const multiRes = await tp.prefillCommand(multiScript);
        const writesAfterMultiline = writes.length - writesBeforeMultiline;
        const previewVisibleForMultiline = !preview.classList.contains('hidden');
        const previewCodeVerbatim = previewCode.textContent;
        previewCopy.click();
        await wait(20);
        const copiedMultilineVerbatim = copiedMultiline[copiedMultiline.length - 1] ?? '';
        previewClose.click();
        const previewClosedAfterClick = preview.classList.contains('hidden');
        var _multiCheck = {
          multiRes,
          writesAfterMultiline,
          previewVisibleForMultiline,
          previewCodeVerbatim,
          copiedMultilineVerbatim,
          previewClosedAfterClick,
        };
      } finally {
        if (redefinedClipboard) {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
        } else if (origClipboard && origWriteText) {
          origClipboard.writeText = origWriteText;
        }
      }
      const {
        multiRes,
        writesAfterMultiline,
        previewVisibleForMultiline,
        previewCodeVerbatim,
        copiedMultilineVerbatim,
        previewClosedAfterClick,
      } = _multiCheck;

      // C) Control characters (ESC / Ctrl-C / Tab on single line) -> 0 PTY writes, blocked status
      const writesBeforeControl = writes.length;
      const ctrlEscRes = await tp.prefillCommand('echo hi\\x1b[31mred');
      const ctrlTabRes = await tp.prefillCommand('echo\\tfoo');
      const ctrlRawRes = await tp.prefillCommand('echo a\\x03b');
      const writesAfterControl = writes.length - writesBeforeControl;
      const controlNoticeVisible = !preview.classList.contains('hidden') && preview.classList.contains('is-control');
      previewClose.click();

      // D) Switching to another session or hiding pane while prefillCommand awaits -> aborts, 0 writes into wrong session
      const writesBeforeAbort = writes.length;
      const hiddenPrefillP = tp.prefillCommand('echo should-abort');
      pane.classList.add('hidden');
      tp.onTabHidden();
      const abortRes = await hiddenPrefillP;
      const writesAfterAbort = writes.length - writesBeforeAbort;
      pane.classList.remove('hidden');

      // E) Write failure reports status: 'failed' truthfully
      shouldFailWrite = true;
      const failRes = await tp.prefillCommand('echo will-fail');
      shouldFailWrite = false;

      // F) Focus guard: hide pane before createNewSession finishes -> must not steal focus from #draft
      const draftTa = document.getElementById('draft');
      const pCreateHidden = tp.createNewSession({ title: 'hidden-create' });
      pane.classList.add('hidden');
      tp.onTabHidden();
      draftTa.focus();
      await pCreateHidden;
      await wait(60);
      const focusStolenWhenHidden = document.activeElement !== draftTa;

      tp.dispose();
      inspector.remove();

      // G) Stale scrollback must not reopen a closed session
      const pane2 = document.createElement('div');
      const insp2 = document.createElement('div');
      const tabs2 = document.createElement('div');
      const vp2 = document.createElement('div');
      const st2 = document.createElement('div');
      pane2.append(tabs2, vp2, st2);
      insp2.append(pane2);
      document.body.append(insp2);
      const mapEl2 = { 'ins-terminal': pane2, 'inspector': insp2, 'term-tabs': tabs2, 'term-viewport': vp2, 'term-status-bar': st2 };
      const existingMeta = { id: 'preexisting-1', title: '旧会话', cwd: '/tmp/proj', shell: '/bin/zsh', pty: true, status: 'running' };
      const mockDesktop2 = {
        listProjectScripts: async () => [],
        listTerminals: async () => [existingMeta],
        getTerminalScrollback: async () => { await wait(90); return 'old output'; },
        createTerminal: async () => ({ id: 'should-not-create', title: 'x', cwd: '/tmp/proj', shell: '/bin/zsh', pty: true, status: 'running' }),
        writeTerminal: async () => ({ ok: true }),
        resizeTerminal: async () => ({ ok: true }),
        killTerminal: async () => ({ ok: true }),
        onTerminalData: () => () => {},
        onTerminalExit: () => () => {},
      };
      const tp2 = window.createTerminalPanel({
        el: id => mapEl2[id] || null,
        desktop: mockDesktop2,
        getProjectRoot: () => '/tmp/proj',
        onSendToComposer: () => {},
      });
      const shownP = tp2.onTabShown();
      await wait(20);
      await tp2.closeSession('preexisting-1');
      await shownP;
      const closedSessionReopened = tabs2.querySelectorAll('.term-tab').length > 0;
      tp2.dispose();
      insp2.remove();

      return {
        createCountAfterConcurrent,
        singleResStatus: singleRes?.status,
        singlePayload,
        singleContainsNewline,
        multiResStatus: multiRes?.status,
        writesAfterMultiline,
        previewVisibleForMultiline,
        previewCodeVerbatim,
        copiedMultilineVerbatim,
        expectedMultiVerbatim: multiScript,
        previewClosedAfterClick,
        ctrlEscStatus: ctrlEscRes?.status,
        ctrlTabStatus: ctrlTabRes?.status,
        ctrlRawStatus: ctrlRawRes?.status,
        writesAfterControl,
        controlNoticeVisible,
        abortStatus: abortRes?.status,
        writesAfterAbort,
        failStatus: failRes?.status,
        focusStolenWhenHidden,
        closedSessionReopened,
      };
    })()`);
    assert.equal(termFixture.createCountAfterConcurrent, 1, 'concurrent onTabShown + single-line prefillCommand must create exactly 1 session');
    assert.equal(termFixture.singleResStatus, 'prefilled');
    assert.equal(termFixture.singlePayload, 'echo "single line ok"');
    assert.equal(termFixture.singleContainsNewline, false, 'single-line prefillCommand must never append CR/LF');
    assert.equal(termFixture.multiResStatus, 'preview_multiline');
    assert.equal(termFixture.writesAfterMultiline, 0, 'multi-line script must NEVER write to PTY');
    assert.equal(termFixture.previewVisibleForMultiline, true, 'multi-line script must open verbatim preview');
    assert.equal(termFixture.previewCodeVerbatim, termFixture.expectedMultiVerbatim, 'multi-line preview must preserve CRLF/blank lines/comments/quotes/conditionals/continuations/trailing newline verbatim');
    assert.equal(termFixture.copiedMultilineVerbatim, termFixture.expectedMultiVerbatim, 'clicking copy on multi-line preview must copy exact original script verbatim including trailing newline');
    assert.equal(termFixture.previewClosedAfterClick, true, 'multi-line preview must be closable');
    assert.equal(termFixture.ctrlEscStatus, 'blocked_control');
    assert.equal(termFixture.ctrlTabStatus, 'blocked_control');
    assert.equal(termFixture.ctrlRawStatus, 'blocked_control');
    assert.equal(termFixture.writesAfterControl, 0, 'commands with control characters must NEVER write to PTY');
    assert.equal(termFixture.controlNoticeVisible, true);
    assert.equal(termFixture.abortStatus, 'aborted');
    assert.equal(termFixture.writesAfterAbort, 0, 'aborted prefill after switching away must not write to PTY');
    assert.equal(termFixture.failStatus, 'failed');
    assert.equal(termFixture.focusStolenWhenHidden, false, 'terminal must not steal focus after switching away');
    assert.equal(termFixture.closedSessionReopened, false, 'stale async scrollback must not reopen a closed session');

    // 5. Real Electron terminal integration (concurrent prefill, widen/restore, clear, long session names, send to composer)
    const realTerm = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      switchInspectorTab('terminal');
      const p = terminalPanel.prefillCommand('echo U3_REAL_TERM_SAFE_PREFILL');
      await p;
      await wait(250);
      const countAfterPrefill = (await window.desktop.listTerminals()).length;
      const tabCountAfterPrefill = document.querySelectorAll('#term-tabs .term-tab').length;

      // Test widen / restore preserves SVG icon
      document.getElementById('term-widen-btn').click();
      await wait(60);
      const wideOn = document.getElementById('inspector').classList.contains('is-wide-terminal');
      const wideLabel = document.getElementById('term-widen-btn').textContent.trim();
      const wideHasSvg = Boolean(document.querySelector('#term-widen-btn svg.ico'));
      document.getElementById('term-widen-btn').click();
      await wait(60);
      const wideOff = !document.getElementById('inspector').classList.contains('is-wide-terminal');

      // Explicit new session with long name + clear + send to composer
      await terminalPanel.createNewSession({ title: 'very-long-workspace-watcher-session-alpha-01' });
      await wait(150);
      const longSessionTab = [...document.querySelectorAll('#term-tabs .term-tab-btn')]
        .find(b => b.textContent.includes('very-long-workspace'));
      const longSessionTitleTooltip = longSessionTab?.title || '';
      const sessions = await window.desktop.listTerminals();
      const activeSid = sessions[sessions.length - 1].id;
      await window.desktop.writeTerminal({ sessionId: activeSid, data: 'echo U3_SAFE_TAIL_MARKER\\r' });
      let tail = '';
      for (let i = 0; i < 40; i++) {
        tail = await window.desktop.getTerminalTail({ sessionId: activeSid, maxChars: 2000 });
        if (tail.includes('U3_SAFE_TAIL_MARKER')) break;
        await wait(80);
      }
      document.getElementById('term-clear-btn').click();
      document.getElementById('term-send-chat-btn').click();
      await wait(60);
      const draftWithTermTail = document.getElementById('draft')?.value || '';

      return {
        countAfterPrefill,
        tabCountAfterPrefill,
        wideOn,
        wideLabel,
        wideHasSvg,
        wideOff,
        longSessionTitleTooltip,
        draftHasTailMarker: draftWithTermTail.includes('U3_SAFE_TAIL_MARKER'),
      };
    })()`);
    assert.equal(realTerm.countAfterPrefill, 1, 'real Electron concurrent switch + prefill must create exactly 1 session');
    assert.equal(realTerm.tabCountAfterPrefill, 1);
    assert.equal(realTerm.wideOn, true);
    assert.equal(realTerm.wideLabel, '还原宽度');
    assert.equal(realTerm.wideHasSvg, true);
    assert.equal(realTerm.wideOff, true);
    assert.ok(realTerm.longSessionTitleTooltip.includes('very-long-workspace-watcher-session-alpha-01'));
    assert.equal(realTerm.draftHasTailMarker, true);

    // 5b. Real Electron orca:send-to-terminal event: multi-line script shows verbatim preview, isolated copy & truthful #saved feedback (no PTY write)
    const sendToTermE2E = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const sessions = await window.desktop.listTerminals();
      const sid = sessions[sessions.length - 1]?.id;
      const tailBefore = sid ? await window.desktop.getTerminalTail({ sessionId: sid, maxChars: 2000 }) : '';
      const script = '# u3 multiline check\\r\\nif [ -f README.md ]; then\\r\\n  echo "U3_NEVER_AUTO_RUN"\\r\\n\\r\\nfi\\r\\n';
      const savedEl = document.getElementById('saved');
      if (savedEl) savedEl.textContent = '';

      const copiedTexts = [];
      const origClipboard = navigator.clipboard;
      const origWriteText = origClipboard && typeof origClipboard.writeText === 'function'
        ? origClipboard.writeText.bind(origClipboard)
        : null;
      let redefinedClipboard = false;
      try {
        try {
          if (origClipboard) {
            origClipboard.writeText = async txt => { copiedTexts.push(String(txt)); };
          } else {
            throw new Error('no_clipboard');
          }
        } catch {
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: async txt => { copiedTexts.push(String(txt)); } },
          });
          redefinedClipboard = true;
        }

        document.dispatchEvent(new CustomEvent('orca:send-to-terminal', { detail: { command: script } }));
        let saveStatusMultiline = '';
        for (let i = 0; i < 30; i += 1) {
          saveStatusMultiline = document.getElementById('saved')?.textContent?.trim() || '';
          if (saveStatusMultiline) break;
          await wait(30);
        }
        const previewVisible = !document.getElementById('term-prefill-preview').classList.contains('hidden');
        const previewText = document.getElementById('term-prefill-code').textContent;
        document.getElementById('term-prefill-copy')?.click();
        await wait(30);
        const copiedRealText = copiedTexts[copiedTexts.length - 1] ?? '';
        const tailAfter = sid ? await window.desktop.getTerminalTail({ sessionId: sid, maxChars: 2000 }) : '';
        const pane = document.getElementById('ins-terminal');
        const previewOverflowPx = Math.max(0, Math.round(pane.scrollWidth - pane.clientWidth));
        return {
          previewVisible,
          previewText,
          copiedRealText,
          expectedText: script,
          saveStatusMultiline,
          wroteToPty: tailAfter.includes('U3_NEVER_AUTO_RUN') && !tailBefore.includes('U3_NEVER_AUTO_RUN'),
          previewOverflowPx,
        };
      } finally {
        if (redefinedClipboard) {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
        } else if (origClipboard && origWriteText) {
          origClipboard.writeText = origWriteText;
        }
      }
    })()`);
    assert.equal(sendToTermE2E.previewVisible, true, 'orca:send-to-terminal with multi-line script must open verbatim preview');
    assert.equal(sendToTermE2E.previewText, sendToTermE2E.expectedText, 'multi-line preview must preserve exact script verbatim including trailing CRLF and blank lines');
    assert.equal(sendToTermE2E.copiedRealText, sendToTermE2E.expectedText, 'clicking #term-prefill-copy must copy exact original script verbatim including trailing newline');
    assert.equal(sendToTermE2E.wroteToPty, false, 'multi-line script must never be written to real PTY');
    assert.equal(sendToTermE2E.previewOverflowPx, 0, 'terminal pane with multi-line preview must not overflow horizontally');
    assert.ok(
      sendToTermE2E.saveStatusMultiline.includes('多行脚本') && sendToTermE2E.saveStatusMultiline.includes('未写入终端'),
      `#saved must positively report multiline preview without terminal write, got: ${sendToTermE2E.saveStatusMultiline}`,
    );
    assert.ok(
      !sendToTermE2E.saveStatusMultiline.includes('已填入项目终端'),
      `multi-line feedback must not falsely claim prefilled: ${sendToTermE2E.saveStatusMultiline}`,
    );
    if (screenshotDir) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
      await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = 'light';
        showSidebar(true, false);
        showInspector(true, false);
        document.documentElement.style.setProperty('--inspector-w', '380px');
        switchInspectorTab('terminal');
        await new Promise(r => setTimeout(r, 150));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
      await cdp.screenshot(path.join(screenshotDir, 'files-verify-1280-terminal-multiline-preview-light.png'));
    }
    await cdp.eval(`document.getElementById('term-prefill-close')?.click();`);

    // 6. Viewport & narrowest/default/widened inspector layout checks + optional SAVE_U3_SCREENSHOTS (prefixed with files-)
    const scenes = [
      ['files-verify-1100-narrow-light', 1100, 300, 'files', false, 'light'],
      ['files-verify-1100-narrow-dark', 1100, 300, 'files', false, 'dark'],
      ['files-verify-1280-default-files-light', 1280, 380, 'files', false, 'light'],
      ['files-verify-1280-default-files-dark', 1280, 380, 'files', false, 'dark'],
      ['files-verify-1280-terminal-light', 1280, 380, 'terminal', false, 'light'],
      ['files-verify-1280-terminal-dark', 1280, 380, 'terminal', false, 'dark'],
      ['files-verify-1440-wide-terminal-light', 1440, 380, 'terminal', true, 'light'],
      ['files-verify-1440-wide-files-dark', 1440, 580, 'files', false, 'dark'],
    ];
    for (const [name, winW, insW, tab, wideTerm, theme] of scenes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: winW, height: 820, deviceScaleFactor: 2, mobile: false });
      const m = await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = '${theme}';
        showSidebar(true, false);
        showInspector(true, false);
        document.documentElement.style.setProperty('--inspector-w', '${insW}px');
        switchInspectorTab('${tab}');
        if ('${tab}' === 'terminal') terminalPanel.toggleWide(${wideTerm});
        await new Promise(r => setTimeout(r, 120));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const header = document.querySelector('.inspector-tabs');
        const hRect = header.getBoundingClientRect();
        const tabs = [...header.querySelectorAll('.ins-tab')];
        const clipped = tabs.filter(t => {
          const r = t.getBoundingClientRect();
          return r.right > hRect.right + 1 || r.left < hRect.left - 1;
        }).length;
        const pane = document.getElementById('ins-${tab}');
        return {
          tabsOverflowPx: Math.max(0, Math.round(header.scrollWidth - header.clientWidth)),
          clipped,
          paneOverflowPx: Math.max(0, Math.round(pane.scrollWidth - pane.clientWidth)),
          inspectorW: Math.round(document.getElementById('inspector').getBoundingClientRect().width),
        };
      })()`);
      assert.equal(m.tabsOverflowPx, 0, `${name} inspector tabs must not overflow`);
      assert.equal(m.clipped, 0, `${name} all 5 inspector tabs must be visible`);
      assert.equal(m.paneOverflowPx, 0, `${name} active pane must not horizontally overflow`);
      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `${name}.png`));
      }
    }

    // Clean up all test terminal sessions cleanly
    await cdp.eval(`(async () => {
      const list = await window.desktop.listTerminals().catch(() => []);
      for (const s of list) {
        await terminalPanel.closeSession(s.id);
      }
    })()`);
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(baseTmp);
  }
});
