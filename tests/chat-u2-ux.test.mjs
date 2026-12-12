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
  const raw = String(process.env.SAVE_U2_SCREENSHOTS || '').trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') return null;
  if (raw === '1' || raw.toLowerCase() === 'true') {
    return path.join(APP_ROOT, 'evidence');
  }
  return path.isAbsolute(raw) ? raw : path.resolve(APP_ROOT, raw);
}

function seedChatU2Db(userDataDir, projectDir) {
  const store = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const baseTs = Date.now() - 180 * 60_000;
  const insertConv = store.db.prepare(
    `INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated) VALUES(?,?,?,?,0,1,?,?)`,
  );
  const insertMsg = store.db.prepare(
    `INSERT INTO sa_messages(id, conversation_id, run_id, role, content, mentions_json, metadata_json, created) VALUES(?,?,?,?,?,?,?,?)`,
  );

  const longRichMd = [
    '# 流式阅读与正文排版架构梳理',
    '',
    '在长对话与多轮代码协作场景中，中文正文的阅读节奏取决于**行高、段距、标题层级与代码块边界**的克制配合。尤其在 1100px 双栏展开检查器（中区约 464px）的窄屏下，需要避免表格撑爆容器、代码行意外折断或悬停动作引起正文跳动。',
    '',
    '## 一、关键优化维度',
    '',
    '- **前缀稳定**：已闭合的段落、标题、列表与代码块保持原有 DOM 引用，不因尾部流式增量被重复重建。',
    '- **离底防抢滚**：当用户向上滚动阅读历史代码或文档时，流式更新与落盘切换保持阅读锚点偏移 `<= 2px`。',
    '- **无装饰噪音**：减少边框堆叠与悬停位移，保留复制、编辑、回滚、分叉与终端填入的完整键盘可达性。',
    '',
    '> 提示：引用块保持轻盈左边界与柔和背景对比，在浅色与深色主题下都应维持清晰可读性，不与正文代码块抢夺视觉焦点。',
    '',
    '## 二、宽窄屏排版对照表',
    '',
    '| 区域模块 | 窄屏行为（约 464px） | 宽屏行为（1280 / 1440） | 核心文件 |',
    '| --- | --- | --- | --- |',
    '| 中文长段落与列表 | 行高 1.74，自然换行不挤压 | 居中阅读栏 `<= 780px` | [style.css](ui/style.css#L4767-L4830) |',
    '| 代码块与横向滚动 | `<pre>` 独立横滚，保留 `scrollLeft` | 语法高亮缓存复用 | [markdown.js](ui/markdown.js#L485-L507) |',
    '| 流式实时回复 | 增量更新尾部块，未变文本零重绘 | 自动追底与离底锚定隔离 | [app.js](ui/app.js#L17045-L17192) |',
    '',
    '```javascript',
    'export function reconcileStreamingPrefixBlocks(existingChildren, nextBlocks, preservedScrollByIndex) {',
    '  const stablePrefixLength = computeStablePrefixMatch(existingChildren, nextBlocks, { strictSignature: true, keepSelection: true });',
    '  return { stablePrefixLength, preservedCount: preservedScrollByIndex.size };',
    '}',
    '```',
    '',
    '```bash',
    'node --test tests/chat-u2-ux.test.mjs tests/markdown-streaming.test.mjs',
    '```',
    '',
    '1. 确认已闭合代码块在后续流式帧中保留横向滚动位置。',
    '2. 确认用户选中文本在前缀稳定块内不被后续增量清空。',
    '3. 确认最终落盘替换后正文完整、工作日志可展开且无重复消息。',
  ].join('\n');

  const workLogEvents = [
    { kind: 'tool', phase: 'started', toolCallId: 'wl-1', toolName: '读取查看：ui/markdown.js', toolKind: 'read', locations: ['ui/markdown.js'], ts: baseTs + 1000 },
    { kind: 'tool', phase: 'finished', toolCallId: 'wl-1', toolName: '读取查看：ui/markdown.js', toolKind: 'read', locations: ['ui/markdown.js'], ts: baseTs + 1400 },
    { kind: 'tool', phase: 'started', toolCallId: 'wl-2', toolName: '修改文件：ui/style.css', toolKind: 'edit', locations: ['ui/style.css'], ts: baseTs + 2300 },
    { kind: 'tool', phase: 'finished', toolCallId: 'wl-2', toolName: '修改文件：ui/style.css', toolKind: 'edit', locations: ['ui/style.css'], ts: baseTs + 3600 },
    { kind: 'permission', status: 'auto_approved', toolName: '运行命令：node --test tests/markdown-streaming.test.mjs', category: 'command', reason: '按自动改文件模式放行', ts: baseTs + 3700 },
    { kind: 'tool', phase: 'started', toolCallId: 'wl-3', toolName: '运行命令：node --test tests/markdown-streaming.test.mjs', toolKind: 'execute', locations: [], ts: baseTs + 3800 },
    { kind: 'tool', phase: 'finished', toolCallId: 'wl-3', toolName: '运行命令：node --test tests/markdown-streaming.test.mjs', toolKind: 'execute', locations: [], ts: baseTs + 5400 },
  ];

  store.db.exec('BEGIN');
  try {
    const tsA = new Date(baseTs + 170 * 60_000).toISOString();
    insertConv.run('u2-conv-rich', '聊天正文与流式阅读排版实测', projectDir, null, tsA, tsA);
    insertMsg.run('u2-m-1', 'u2-conv-rich', null, 'user', '请帮我梳理 Orca 聊天正文在窄屏（1100 双栏中区 464px）与宽屏下的排版节奏，并分析流式 Markdown 渲染时的前缀稳定性与离底防抢滚策略。', '[]', JSON.stringify({ kind: 'direct_user' }), new Date(baseTs + 160 * 60_000).toISOString());
    insertMsg.run('u2-m-2', 'u2-conv-rich', null, 'assistant', longRichMd, '[]', JSON.stringify({ workLogEvents }), new Date(baseTs + 161 * 60_000).toISOString());
    insertMsg.run('u2-m-3', 'u2-conv-rich', null, 'user', '再补充一段包含长代码与表格的流式回复，验证滚动锚点与选区稳定性。', '[]', JSON.stringify({ kind: 'direct_user' }), new Date(baseTs + 165 * 60_000).toISOString());
    insertMsg.run('u2-m-4', 'u2-conv-rich', null, 'assistant', '好的，下面进入流式实测与对比环节，请保持观察正文排版节奏、代码横滚和工作日志展开效果。', '[]', '{}', new Date(baseTs + 166 * 60_000).toISOString());

    const tsB = new Date(baseTs + 150 * 60_000).toISOString();
    insertConv.run('u2-conv-duo', '双 Agent 协作正文与工作日志保护', projectDir, null, tsB, tsB);
    insertMsg.run('u2-duo-1', 'u2-conv-duo', null, 'user', '使用双 Agent 协作完成聊天正文排版优化并独立验收。', '[]', '{}', new Date(baseTs + 140 * 60_000).toISOString());
    insertMsg.run('u2-duo-2', 'u2-conv-duo', null, 'assistant', '请仅在聊天正文与流式阅读范围内优化排版节奏与增量渲染，不要触及侧栏、输入区与后端，完成后提交实测数据与对比截图。', '[]', JSON.stringify({ kind: 'duo_instruction', duoRole: 'lead', leadAgentName: 'Codex', builderAgentName: 'Antigravity', roundNo: 1, instruction: '请仅在聊天正文与流式阅读范围内优化排版节奏与增量渲染，不要触及侧栏、输入区与后端，完成后提交实测数据与对比截图。' }), new Date(baseTs + 141 * 60_000).toISOString());
    insertMsg.run('u2-duo-3', 'u2-conv-duo', null, 'assistant', '已完成流式渲染增量复用、离底锚点防抢滚以及宽窄屏中文正文排版调优。\n\n- 60+ 帧连续流式渲染稳定前缀保留\n- 窄屏 464px 与宽屏 1280/1440 均无溢出', '[]', JSON.stringify({ kind: 'duo_builder_report', duoRole: 'builder', agentName: 'Antigravity', roundNo: 1, changedFiles: ['ui/app.js', 'ui/markdown.js', 'ui/style.css'], tools: ['edit_file', 'run_command'], testResult: { ok: true }, diffSummary: ' ui/app.js | 85 ++++---\n ui/markdown.js | 62 ++++--\n ui/style.css | 48 +++--' }), new Date(baseTs + 142 * 60_000).toISOString());
    insertMsg.run('u2-duo-4', 'u2-conv-duo', null, 'assistant', '独立验收通过：正文排版清晰、流式前缀稳定且工作日志完整保留。', '[]', JSON.stringify({ kind: 'duo_accept', duoRole: 'lead', leadAgentName: 'Codex', checks: [{ name: '流式前缀与选区', result: 'pass' }, { name: '离底阅读防抢滚', result: 'pass' }] }), new Date(baseTs + 143 * 60_000).toISOString());

    const tsC = new Date(baseTs + 130 * 60_000).toISOString();
    insertConv.run('u2-conv-hist', '长历史分页会话（120条消息）', projectDir, null, tsC, tsC);
    for (let i = 0; i < 120; i += 1) {
      const isUser = i % 2 === 0;
      const turn = Math.floor(i / 2) + 1;
      const t = new Date(baseTs + i * 15_000).toISOString();
      const content = isUser
        ? `历史第 ${turn} 轮提问：核对模块 ${turn} 的流式缓冲边界。`
        : `历史第 ${turn} 轮回复：已确认模块 ${turn} 在分页加载与滚动恢复下保持稳定。`;
      insertMsg.run(`u2-hist-m-${String(i).padStart(3, '0')}`, 'u2-conv-hist', null, isUser ? 'user' : 'assistant', content, '[]', '{}', t);
    }

    store.db.exec('COMMIT');
  } finally {
    store.db.close();
  }
}

test('U2 chat static contract: CSP, safe DOM, required IDs and reduced-motion', async () => {
  const [html, appJs, mdJs, css] = await Promise.all([
    readFile(path.join(APP_ROOT, 'ui/index.html'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/app.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/markdown.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/style.css'), 'utf8'),
  ]);

  assert.match(html, /default-src 'self'/, 'CSP default-src self must stay intact');
  assert.match(html, /connect-src 'none'/, 'CSP connect-src none must stay intact');
  assert.match(html, /id="timeline-scroll"/);
  assert.match(html, /id="conversation-turns"/);
  assert.match(html, /id="conversation-live-turn"/);

  const unsafeDomRe = /\.(?:innerHTML|outerHTML)\s*=|\binsertAdjacentHTML\s*\(/;
  assert.equal(unsafeDomRe.test(appJs), false, 'ui/app.js must not use innerHTML/outerHTML/insertAdjacentHTML');
  assert.equal(unsafeDomRe.test(mdJs), false, 'ui/markdown.js must not use innerHTML/outerHTML/insertAdjacentHTML');

  assert.match(css, /prefers-reduced-motion:\s*reduce/, 'reduced-motion media query must exist');
  assert.match(css, /\.conversation-live-turn[\s\S]*?overflow-anchor:\s*none/, 'live turn must set overflow-anchor: none');
});

test('U2 chat reading rhythm, 60+ streaming stability, scroll follow and Duo/worklog preservation in real Electron', { timeout: 90_000 }, async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-u2-chat-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectDir = path.join(baseTmp, 'proj');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(projectDir, 'README.md'), '# U2 Chat E2E Fixture\n');
  seedChatU2Db(userDataDir, projectDir);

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
        if (typeof drafts !== 'undefined' && drafts.some(d => d.id === 'u2-conv-rich') && document.querySelector('[data-thread-id="u2-conv-rich"] .thread-item')) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(booted, true, 'Electron app must boot and hydrate local fixture conversations');

    // Verify Electron default sandbox isolation
    const sandboxState = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasDesktop: typeof window.desktop === 'object' && window.desktop !== null,
    })`);
    assert.equal(sandboxState.hasRequire, false, 'sandbox must hide Node require');
    assert.equal(sandboxState.hasProcess, false, 'sandbox must hide Node process');
    assert.equal(sandboxState.hasDesktop, true, 'preload bridge window.desktop must exist');

    // Open rich conversation and verify 1100 two-col (~464px), 1280, 1440 x light & dark
    await cdp.eval(`(async () => {
      document.querySelector('[data-thread-id="u2-conv-rich"] .thread-item').click();
      await new Promise(r => setTimeout(r, 120));
    })()`);

    const scenes = [
      ['1100-two-col-light', 1100, 'light', true],
      ['1100-two-col-dark', 1100, 'dark', true],
      ['1280-light', 1280, 'light', false],
      ['1280-dark', 1280, 'dark', false],
      ['1440-light', 1440, 'light', false],
      ['1440-dark', 1440, 'dark', false],
    ];
    for (const [name, width, theme, insp] of scenes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 2, mobile: false });
      const m = await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = '${theme}';
        showSidebar(true, false);
        showInspector(${insp}, false);
        document.getElementById('timeline-scroll').scrollTop = 0;
        await new Promise(r => setTimeout(r, 160));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const mainArea = document.querySelector('.main-area').getBoundingClientRect();
        const scroller = document.getElementById('timeline-scroll');
        const body = document.querySelector('.assistant-body');
        const cs = getComputedStyle(body);
        const tableWrap = document.querySelector('.md-table-wrap');
        const codePre = document.querySelector('.md-code-block pre');
        return {
          mainW: Math.round(mainArea.width),
          fontSize: cs.fontSize,
          lineHeight: parseFloat(cs.lineHeight),
          timelineHorizontalOverflow: scroller.scrollWidth > scroller.clientWidth + 1,
          tableWrapExists: Boolean(tableWrap),
          codePreOverflowX: codePre ? getComputedStyle(codePre).overflowX : '',
        };
      })()`);
      if (width === 1100) {
        assert.ok(m.mainW >= 440 && m.mainW <= 500, `1100 two-col main area should be ~464px, got ${m.mainW}`);
      }
      assert.equal(m.fontSize, '14.5px', `${name} assistant fontSize`);
      assert.ok(m.lineHeight >= 24.5 && m.lineHeight <= 27, `${name} readable Chinese line-height: ${m.lineHeight}`);
      assert.equal(m.timelineHorizontalOverflow, false, `${name} must not horizontally overflow timeline`);
      assert.equal(m.tableWrapExists, true, `${name} table wrapper must exist`);
      assert.equal(m.codePreOverflowX, 'auto', `${name} code block pre must allow horizontal scrolling`);
      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `u2-verify-${name}.png`));
      }
    }

    // Verify hover/focus stability, keyboard action reachability, SVG copy icon preservation, and worklog expansion
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
    const interaction = await cdp.eval(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      document.documentElement.dataset.theme = 'light';
      showSidebar(true, false);
      showInspector(false, false);
      const scroller = document.getElementById('timeline-scroll');
      scroller.scrollTop = 0;
      await wait(120);

      const userTurn = document.querySelector('#conversation-turns .user-turn');
      const assistantTurn = document.querySelector('#conversation-turns .assistant-turn');
      const userBody = userTurn?.querySelector('.user-turn-body');
      const assistantBody = assistantTurn?.querySelector('.assistant-body');
      const uBefore = userBody.getBoundingClientRect();
      const aBefore = assistantBody.getBoundingClientRect();

      const uBtn = userTurn.querySelector('.turn-act-btn');
      const aBtn = assistantTurn.querySelector('.turn-act-btn');
      uBtn.focus({ preventScroll: true });
      await wait(180);
      const uFocus = userBody.getBoundingClientRect();
      const uMetaOpacity = Number(getComputedStyle(userTurn.querySelector('.turn-meta-float')).opacity);

      aBtn.focus({ preventScroll: true });
      await wait(180);
      const aFocus = assistantBody.getBoundingClientRect();
      const aActionsOpacity = Number(getComputedStyle(assistantTurn.querySelector('.turn-actions')).opacity);

      // Verify assistant copy button & user action buttons use thin SVG icons + labels
      const svgBefore = Boolean(aBtn.querySelector('svg.ico'));
      const labelBefore = aBtn.textContent.trim();
      const userBtns = [...userTurn.querySelectorAll('.turn-act-btn')];
      const editHasSvg = userBtns.length > 0 && userBtns.every(btn => Boolean(btn.querySelector('svg.ico')));

      // Expand work-log group and check full content preserved
      const wl = assistantTurn.querySelector('.worklog-group');
      if (wl) wl.open = true;
      await wait(60);
      const wlOpen = Boolean(wl && wl.open);
      const wlRowCount = wl ? wl.querySelectorAll('.worklog-row').length : 0;

      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      return {
        userDriftPx: Math.max(Math.abs(uFocus.top - uBefore.top), Math.abs(uFocus.left - uBefore.left)),
        assistantDriftPx: Math.max(Math.abs(aFocus.top - aBefore.top), Math.abs(aFocus.left - aBefore.left)),
        uMetaOpacity,
        aActionsOpacity,
        svgBefore,
        labelBefore,
        editHasSvg,
        wlOpen,
        wlRowCount,
      };
    })()`);
    assert.ok(interaction.userDriftPx <= 1, `user turn focus drift ${interaction.userDriftPx}px > 1px`);
    assert.ok(interaction.assistantDriftPx <= 1, `assistant turn focus drift ${interaction.assistantDriftPx}px > 1px`);
    assert.ok(interaction.uMetaOpacity >= 0.9, 'user turn actions must become visible on keyboard focus');
    assert.ok(interaction.aActionsOpacity >= 0.9, 'assistant turn actions must become visible on keyboard focus');
    assert.equal(interaction.svgBefore, true, 'assistant action button should render thin-line SVG');
    assert.equal(interaction.editHasSvg, true, 'user edit action button should render thin-line SVG');
    assert.equal(interaction.wlOpen, true, 'work-log details must be expandable');
    assert.ok(interaction.wlRowCount >= 3, `work-log should preserve all tool/permission rows, got ${interaction.wlRowCount}`);

    // Verify Duo conversation protection
    const duoState = await cdp.eval(`(async () => {
      document.querySelector('[data-thread-id="u2-conv-duo"] .thread-item').click();
      await new Promise(r => setTimeout(r, 150));
      const det = document.querySelector('.duo-builder-worklog');
      if (det) det.open = true;
      await new Promise(r => setTimeout(r, 80));
      return {
        hasInstruction: Boolean(document.querySelector('.duo-instruction-row')),
        hasBuilderWorklogOpen: Boolean(det && det.open),
        hasDiffPre: Boolean(document.querySelector('.duo-builder-detail-body pre')),
        acceptChecksCount: document.querySelectorAll('.duo-check-pill').length,
      };
    })()`);
    assert.equal(duoState.hasInstruction, true, 'Duo instruction card must stay intact');
    assert.equal(duoState.hasBuilderWorklogOpen, true, 'Duo builder worklog must stay expandable');
    assert.equal(duoState.hasDiffPre, true, 'Duo builder diff summary must stay intact');
    assert.equal(duoState.acceptChecksCount, 2, 'Duo accept checks must stay intact');
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'u2-verify-1280-duo-light.png'));
    }

    // Run 60+ consecutive real streaming renders on u2-conv-rich
    await cdp.eval(`(async () => {
      document.querySelector('[data-thread-id="u2-conv-rich"] .thread-item').click();
      await new Promise(r => setTimeout(r, 140));
    })()`);

    const stream = await cdp.eval(`(async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      const scroller = document.getElementById('timeline-scroll');
      const draft = drafts.find(d => d.id === 'u2-conv-rich');
      scroller.scrollTop = scroller.scrollHeight;
      await raf();

      replyingConversations.add(draft.id);
      replyingStartedAt.set(draft.id, Date.now());
      draft.isReplying = true;
      const st = ensureLiveTurnState(draft.id);
      st.stageLabel = '正在流式生成分析与代码示例…';
      st.thought = '先验证前缀 DOM 稳定，再检查代码横滚与选区保持。';
      st.thoughtOpen = false;
      st.workLogEvents = [
        { kind: 'tool', phase: 'started', toolCallId: 's-1', toolName: '读取查看：ui/markdown.js', toolKind: 'read', locations: ['ui/markdown.js'], ts: Date.now() - 800 },
        { kind: 'tool', phase: 'finished', toolCallId: 's-1', toolName: '读取查看：ui/markdown.js', toolKind: 'read', locations: ['ui/markdown.js'], ts: Date.now() - 300 },
      ];

      const chunks = [];
      const prefixHeader = '# 流式增量渲染深度实测报告\\n\\n这是一段用于选区保持测试的稳定中文前缀段落，包含**加粗强调**与 \`renderSafeMarkdownInto\` 内联代码片段。\\n\\n- 第一条：前缀已完成节点不应被重复销毁重建\\n- 第二条：代码块横向滚动条位置应保持稳定\\n\\n';
      const closedJsCode = '\`\`\`javascript\\nconst veryLongHorizontalCodeLineForScrollPreservationCheck = "abcdefghijklmnopqrstuvwxyz_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_END_MARKER";\\nexport function stablePrefixKeep(node) { return node; }\\n\`\`\`\\n\\n';
      chunks.push('# 流式增量');
      chunks.push('# 流式增量渲染深度实测报告\\n\\n这是一段用于选区保持测试的稳定中文前缀段落');
      chunks.push(prefixHeader);
      chunks.push(prefixHeader + '\`\`\`javascript\\nconst veryLongHorizontalCodeLineForScrollPreservationCheck = "abc');
      chunks.push(prefixHeader + closedJsCode);

      let acc = prefixHeader + closedJsCode + '## 未闭合代码块与中文流式阶段\\n\\n\`\`\`python\\ndef stream_pipeline_worker(items):\\n';
      chunks.push(acc);
      for (let i = 1; i <= 30; i++) {
        acc += \`    step_\${String(i).padStart(2, '0')} = validate_long_horizontal_streaming_payload_segment_\${i}("中文流式片段_\${i}_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789")\\n\`;
        chunks.push(acc);
      }
      acc += '    return True\\n\`\`\`\\n\\n正在收尾，先输出一个未闭合加粗 **流式校验阶段';
      chunks.push(acc);
      acc += '尚未结束** 与未闭合代码 \`inline_token_streaming';
      chunks.push(acc);
      acc += '_closed\` 之后继续输出完整段落。\\n\\n';
      chunks.push(acc);
      for (let i = 1; i <= 26; i++) {
        acc += \`第 \${i} 条实测补充说明：验证中文长回复在连续流式推送下保持稳定节奏与零闪烁。\`;
        if (i % 6 === 0) acc += '\\n\\n';
        chunks.push(acc);
      }

      const liveBox = document.getElementById('conversation-live-turn');
      st.replyText = chunks[4];
      renderLiveConversationTurn(draft);
      await raf();

      const bodyMd = liveBox.querySelector('.live-turn-md');
      const headingRef = bodyMd.children[0];
      const paraRef = bodyMd.children[1];
      const listRef = bodyMd.children[2];
      const closedCodeRef = bodyMd.children[3];
      const closedCodePre = closedCodeRef?.querySelector('pre');
      if (closedCodePre) closedCodePre.scrollLeft = 90;
      const initialCodeScrollLeft = closedCodePre ? closedCodePre.scrollLeft : 0;

      const sel = window.getSelection();
      sel.removeAllRanges();
      const firstTextNode = paraRef?.firstChild;
      if (firstTextNode && firstTextNode.nodeType === 3) {
        const range = document.createRange();
        range.setStart(firstTextNode, 0);
        range.setEnd(firstTextNode, Math.min(8, firstTextNode.length));
        sel.addRange(range);
      }
      const initialSelectedText = sel.toString();

      let addedElements = 0;
      let removedElements = 0;
      const mo = new MutationObserver(records => {
        for (const r of records) {
          for (const n of r.addedNodes) if (n.nodeType === 1) addedElements++;
          for (const n of r.removedNodes) if (n.nodeType === 1) removedElements++;
        }
      });
      mo.observe(bodyMd, { childList: true, subtree: true });

      const chunkTimes = [];
      let openCodeNodeBefore = null;
      let openCodeSameNode = false;
      let openCodeScrollPreserved = false;
      let openCodeCloseScrollPreserved = false;

      // Bottom-follow phase (31 chunks including 30 growing unclosed python code chunks)
      for (let idx = 5; idx <= 35; idx++) {
        st.replyText = chunks[idx];
        const t0 = performance.now();
        renderLiveConversationTurn(draft);
        chunkTimes.push(performance.now() - t0);
        if (idx === 10) {
          openCodeNodeBefore = bodyMd.lastElementChild;
          const openPre = openCodeNodeBefore?.querySelector('pre');
          if (openPre) openPre.scrollLeft = 64;
        }
        if (idx === 20 && openCodeNodeBefore) {
          openCodeSameNode = bodyMd.lastElementChild === openCodeNodeBefore;
          const openPre = bodyMd.lastElementChild?.querySelector('pre');
          openCodeScrollPreserved = Boolean(openPre && openPre.scrollLeft >= 60);
        }
      }
      await raf();
      const nearBottomAfterFollow = isTimelineNearBottom(scroller);

      // Off-bottom reading phase (29 chunks including fence closure & unclosed inline markdown)
      scroller.scrollTop = 120;
      await raf();
      const offBottomStartTop = scroller.scrollTop;
      let maxOffBottomDrift = 0;
      for (let idx = 36; idx < chunks.length; idx++) {
        st.replyText = chunks[idx];
        const t0 = performance.now();
        renderLiveConversationTurn(draft);
        chunkTimes.push(performance.now() - t0);
        if (idx === 36) {
          const pyCodePre = bodyMd.children[5]?.querySelector('pre');
          openCodeCloseScrollPreserved = Boolean(pyCodePre && pyCodePre.scrollLeft >= 60);
        }
        const drift = Math.abs(scroller.scrollTop - offBottomStartTop);
        if (drift > maxOffBottomDrift) maxOffBottomDrift = drift;
      }
      await raf();
      await raf();
      const postRafDrift = Math.abs(scroller.scrollTop - offBottomStartTop);
      if (postRafDrift > maxOffBottomDrift) maxOffBottomDrift = postRafDrift;

      // Unchanged-text no-op check
      const addedBeforeNoop = addedElements;
      const removedBeforeNoop = removedElements;
      for (let k = 0; k < 10; k++) {
        renderLiveConversationTurn(draft);
      }
      const noopAdded = addedElements - addedBeforeNoop;
      const noopRemoved = removedElements - removedBeforeNoop;
      mo.disconnect();

      const prefixPreserved = {
        heading: bodyMd.children[0] === headingRef,
        para: bodyMd.children[1] === paraRef,
        list: bodyMd.children[2] === listRef,
        closedCode: bodyMd.children[3] === closedCodeRef,
      };
      const finalSelectedText = window.getSelection()?.toString() || '';
      const finalClosedCodeScrollLeft = closedCodePre ? closedCodePre.scrollLeft : 0;

      // Stale-frame check 1: conversation switch before pending follow rAF fires
      document.querySelector('[data-thread-id="u2-conv-hist"] .thread-item').click();
      await raf();
      await raf();
      scroller.scrollTop = 900;
      scroller.dispatchEvent(new Event('scroll'));
      await raf();
      const histSavedTarget = scroller.scrollTop;

      document.querySelector('[data-thread-id="u2-conv-rich"] .thread-item').click();
      await raf();
      await raf();
      scroller.scrollTop = scroller.scrollHeight;
      await raf();
      st.replyText = chunks[chunks.length - 1] + ' 尾帧触发追底';
      renderLiveConversationTurn(draft);
      document.querySelector('[data-thread-id="u2-conv-hist"] .thread-item').click();
      await raf();
      await raf();
      await raf();
      const switchStaleScrollDrift = Math.abs(scroller.scrollTop - histSavedTarget);

      // Stale-frame check 2: historical anchor page (mode === 'anchor')
      const histDraft = drafts.find(d => d.id === 'u2-conv-hist');
      turnPageByConv.set('u2-conv-hist', { mode: 'anchor', start: 0, end: 36, anchorId: 'u2-hist-m-010' });
      displayDrafts({ skipAnimation: true });
      await raf();
      await raf();
      const anchorPageMode = turnPageByConv.get('u2-conv-hist')?.mode || '';
      scroller.scrollTop = 420;
      await raf();
      const anchorTopBefore = scroller.scrollTop;
      replyingConversations.add('u2-conv-hist');
      histDraft.isReplying = true;
      const hSt = ensureLiveTurnState('u2-conv-hist');
      hSt.replyText = '后台正在生成新回复，历史锚点页不应抢滚也不应插入错位实时卡片。';
      renderLiveConversationTurn(histDraft);
      await raf();
      await raf();
      const anchorPageStaleDrift = Math.abs(scroller.scrollTop - anchorTopBefore);
      const anchorPageLiveHidden = liveBox.classList.contains('hidden');
      clearConversationReplyingState('u2-conv-hist', histDraft);

      // Final persistence handoff while off-bottom
      document.querySelector('[data-thread-id="u2-conv-rich"] .thread-item').click();
      await raf();
      await raf();
      const finalReplyText = st.replyText;
      scroller.scrollTop = 140;
      await raf();
      const prePersistTop = scroller.scrollTop;
      draft.messages.push({
        id: 'u2-m-stream-final',
        role: 'assistant',
        content: finalReplyText,
        metadata: { workLogEvents: st.workLogEvents },
        created: new Date().toISOString(),
      });
      clearConversationReplyingState(draft.id, draft);
      displayDrafts({ skipAnimation: true });
      await raf();
      await raf();
      const postPersistTop = scroller.scrollTop;
      const liveHiddenAfterPersist = liveBox.classList.contains('hidden');
      const finalCardsWithMarker = [...document.querySelectorAll('#conversation-turns .assistant-turn')]
        .filter(c => c.textContent.includes('流式增量渲染深度实测报告')).length;
      const finalCardComplete = [...document.querySelectorAll('#conversation-turns .assistant-turn')]
        .some(c => c.textContent.includes('尾帧触发追底') && Boolean(c.querySelector('.worklog-group')));

      return {
        chunkCount: chunkTimes.length,
        addedElements,
        removedElements,
        prefixPreserved,
        selectionPreserved: initialSelectedText.length > 0 && finalSelectedText === initialSelectedText,
        closedCodeScrollPreserved: initialCodeScrollLeft > 0 && finalClosedCodeScrollLeft === initialCodeScrollLeft,
        openCodeSameNode,
        openCodeScrollPreserved,
        openCodeCloseScrollPreserved,
        nearBottomAfterFollow,
        maxOffBottomDrift,
        noopAdded,
        noopRemoved,
        switchStaleScrollDrift,
        anchorPageMode,
        anchorPageStaleDrift,
        anchorPageLiveHidden,
        persistOffBottomDrift: Math.abs(postPersistTop - prePersistTop),
        liveHiddenAfterPersist,
        finalCardsWithMarker,
        finalCardComplete,
      };
    })()`);

    assert.ok(stream.chunkCount >= 60, `must execute at least 60 streaming renders, ran ${stream.chunkCount}`);
    assert.deepEqual(stream.prefixPreserved, { heading: true, para: true, list: true, closedCode: true });
    assert.equal(stream.selectionPreserved, true, 'active selection inside stable prefix must be preserved');
    assert.equal(stream.closedCodeScrollPreserved, true, 'closed code block scrollLeft must be preserved');
    assert.equal(stream.openCodeSameNode, true, 'growing unclosed code block must patch in-place');
    assert.equal(stream.openCodeScrollPreserved, true, 'growing unclosed code block must preserve scrollLeft');
    assert.equal(stream.openCodeCloseScrollPreserved, true, 'closing a code fence must carry over scrollLeft');
    assert.ok(stream.addedElements <= 20, `incremental rendering should keep added elements low, got ${stream.addedElements}`);
    assert.ok(stream.removedElements <= 6, `incremental rendering should avoid churn, got ${stream.removedElements}`);
    assert.equal(stream.noopAdded, 0, 'unchanged text must add 0 DOM elements');
    assert.equal(stream.noopRemoved, 0, 'unchanged text must remove 0 DOM elements');
    assert.equal(stream.nearBottomAfterFollow, true, 'bottom-follow phase must stay pinned to bottom');
    assert.ok(stream.maxOffBottomDrift <= 2, `off-bottom streaming drift ${stream.maxOffBottomDrift}px > 2px`);
    assert.ok(stream.switchStaleScrollDrift <= 2, `conversation switch stale-frame drift ${stream.switchStaleScrollDrift}px > 2px`);
    assert.equal(stream.anchorPageMode, 'anchor', 'historical page must enter anchor mode');
    assert.ok(stream.anchorPageStaleDrift <= 2, `historical anchor page stale-frame drift ${stream.anchorPageStaleDrift}px > 2px`);
    assert.equal(stream.anchorPageLiveHidden, true, 'live turn card must stay hidden on historical anchor page');
    assert.ok(stream.persistOffBottomDrift <= 2, `final persistence handoff off-bottom drift ${stream.persistOffBottomDrift}px > 2px`);
    assert.equal(stream.liveHiddenAfterPersist, true, '#conversation-live-turn must hide after final persistence');
    assert.equal(stream.finalCardsWithMarker, 1, 'final persisted reply must not duplicate');
    assert.equal(stream.finalCardComplete, true, 'final persisted reply must preserve complete body and work-log');

    // Verify real DOM Range selection preservation on SAME growing text node (plain paragraph & open code block),
    // plus rewrite/shorten correctness and code-block copy button reading latest code text
    const sameNodePatch = await cdp.eval(`(async () => {
      const host = document.createElement('div');
      host.className = 'markdown-body';
      document.body.append(host);
      const copied = [];
      const origClipboard = navigator.clipboard;
      const origWriteText = origClipboard && typeof origClipboard.writeText === 'function'
        ? origClipboard.writeText.bind(origClipboard)
        : null;
      let restoredClipboard = false;
      try {
        try {
          if (origClipboard) {
            origClipboard.writeText = async (txt) => { copied.push(String(txt)); };
          }
        } catch {
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: async (txt) => { copied.push(String(txt)); } },
          });
          restoredClipboard = true;
        }

        // 1) Plain-text paragraph: pure append preserves selection on the SAME growing Text node
        window.renderSafeMarkdownInto(host, '正在持续输出中文正文前缀', { streaming: true });
        const pNode = host.children[0];
        const pTextNode = pNode.firstChild;
        const sel = window.getSelection();
        sel.removeAllRanges();
        const pRange = document.createRange();
        pRange.setStart(pTextNode, 0);
        pRange.setEnd(pTextNode, 6);
        sel.addRange(pRange);
        const pSelInitial = sel.toString();

        for (const suffix of ['，第一段增量', '，第二段增量', '，第三段增量', '，第四段增量。']) {
          const next = pNode.textContent + suffix;
          window.renderSafeMarkdownInto(host, next, { streaming: true });
        }
        const pSameElement = host.children[0] === pNode;
        const pSameTextNode = host.children[0].firstChild === pTextNode;
        const pSelAfterAppend = window.getSelection().toString();
        const pTextAfterAppend = pNode.textContent;

        // Rewrite & shorten paragraph
        window.renderSafeMarkdownInto(host, '改写后的全新段落内容', { streaming: true });
        const pTextAfterRewrite = host.children[0].textContent;
        window.renderSafeMarkdownInto(host, '缩短段落', { streaming: true });
        const pTextAfterShorten = host.children[0].textContent;

        // 2) Unclosed code block: pure append preserves selection on the SAME growing code Text node
        const openBase = '\`\`\`python\\ndef compute_stream():\\n    total = 1\\n';
        window.renderSafeMarkdownInto(host, openBase, { streaming: true });
        const codeWrap = host.children[0];
        const codeEl = codeWrap.querySelector('code');
        const codeTextNode = codeEl.firstChild;
        sel.removeAllRanges();
        const cRange = document.createRange();
        cRange.setStart(codeTextNode, 0);
        cRange.setEnd(codeTextNode, 18);
        sel.addRange(cRange);
        const cSelInitial = sel.toString();

        let codeMd = openBase;
        for (let i = 2; i <= 5; i++) {
          codeMd += \`    total += \${i}\\n\`;
          window.renderSafeMarkdownInto(host, codeMd, { streaming: true });
        }
        const cSameWrap = host.children[0] === codeWrap;
        const cSameTextNode = host.children[0].querySelector('code').firstChild === codeTextNode;
        const cSelAfterAppend = window.getSelection().toString();

        // Click copy after append
        codeWrap.querySelector('.md-copy-btn').click();
        await new Promise(r => setTimeout(r, 20));
        const copiedAfterAppend = copied[copied.length - 1] || '';

        // Rewrite & shorten unclosed code block and verify copy gets latest text
        const rewrittenCode = 'def rewritten_stream():\\n    return 42\\n';
        window.renderSafeMarkdownInto(host, '\`\`\`python\\n' + rewrittenCode, { streaming: true });
        const cTextAfterRewrite = host.children[0].querySelector('code').textContent;
        host.children[0].querySelector('.md-copy-btn').click();
        await new Promise(r => setTimeout(r, 20));
        const copiedAfterRewrite = copied[copied.length - 1] || '';

        const shortenedCode = 'return 7';
        window.renderSafeMarkdownInto(host, '\`\`\`python\\n' + shortenedCode, { streaming: true });
        const cTextAfterShorten = host.children[0].querySelector('code').textContent;
        host.children[0].querySelector('.md-copy-btn').click();
        await new Promise(r => setTimeout(r, 20));
        const copiedAfterShorten = copied[copied.length - 1] || '';

        sel.removeAllRanges();
        return {
          pSameElement,
          pSameTextNode,
          pSelInitial,
          pSelAfterAppend,
          pTextAfterAppend,
          pTextAfterRewrite,
          pTextAfterShorten,
          cSameWrap,
          cSameTextNode,
          cSelInitial,
          cSelAfterAppend,
          copiedAfterAppend,
          cTextAfterRewrite,
          copiedAfterRewrite,
          cTextAfterShorten,
          copiedAfterShorten,
        };
      } finally {
        if (restoredClipboard) {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
        } else if (origClipboard && origWriteText) {
          origClipboard.writeText = origWriteText;
        }
        host.remove();
      }
    })()`);

    assert.equal(sameNodePatch.pSameElement, true, 'growing paragraph must keep same <p> element');
    assert.equal(sameNodePatch.pSameTextNode, true, 'growing paragraph must keep same Text node');
    assert.equal(sameNodePatch.pSelInitial, '正在持续输出');
    assert.equal(sameNodePatch.pSelAfterAppend, sameNodePatch.pSelInitial, 'same-node prefix selection in growing paragraph must survive pure appends');
    assert.equal(sameNodePatch.pTextAfterAppend, '正在持续输出中文正文前缀，第一段增量，第二段增量，第三段增量，第四段增量。');
    assert.equal(sameNodePatch.pTextAfterRewrite, '改写后的全新段落内容', 'paragraph rewrite must replace text accurately');
    assert.equal(sameNodePatch.pTextAfterShorten, '缩短段落', 'paragraph shorten must update text accurately');

    assert.equal(sameNodePatch.cSameWrap, true, 'growing unclosed code block must keep same wrapper');
    assert.equal(sameNodePatch.cSameTextNode, true, 'growing unclosed code block must keep same Text node');
    assert.equal(sameNodePatch.cSelInitial, 'def compute_stream');
    assert.equal(sameNodePatch.cSelAfterAppend, sameNodePatch.cSelInitial, 'same-node prefix selection in growing open code block must survive pure appends');
    assert.ok(sameNodePatch.copiedAfterAppend.includes('total += 5'), 'copy button must copy latest appended open code');
    assert.equal(sameNodePatch.cTextAfterRewrite, 'def rewritten_stream():\n    return 42\n', 'open code rewrite must update rendered code');
    assert.equal(sameNodePatch.copiedAfterRewrite, 'def rewritten_stream():\n    return 42\n', 'copy button must copy latest rewritten open code');
    assert.equal(sameNodePatch.cTextAfterShorten, 'return 7', 'open code shorten must update rendered code');
    assert.equal(sameNodePatch.copiedAfterShorten, 'return 7', 'copy button must copy latest shortened open code');

    if (screenshotDir) {
      await cdp.eval(`(async () => {
        const draft = drafts.find(d => d.id === 'u2-conv-rich');
        replyingConversations.add(draft.id);
        replyingStartedAt.set(draft.id, Date.now() - 3000);
        draft.isReplying = true;
        const st = ensureLiveTurnState(draft.id);
        st.stageLabel = '正在生成增量代码与校验说明…';
        st.replyText = '## 实时流式输出预览\\n\\n当前段落正在流式增量推送中。\\n\\n\`\`\`javascript\\nfunction followSafely() { return true; }';
        const scroller = document.getElementById('timeline-scroll');
        scroller.scrollTop = scroller.scrollHeight;
        renderLiveConversationTurn(draft);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        scroller.scrollTop = scroller.scrollHeight;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
      await cdp.screenshot(path.join(screenshotDir, 'u2-verify-1280-streaming-light.png'));
    }
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(baseTmp);
  }
});
