import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mdPath = fileURLToPath(new URL('../ui/markdown.js', import.meta.url));

function createMiniDom() {
  class MiniClassList {
    constructor(el) { this.el = el; this._set = new Set(); }
    add(...cls) { for (const c of cls) if (c) this._set.add(c); this.el._className = [...this._set].join(' '); }
    [Symbol.iterator]() { return this._set[Symbol.iterator](); }
  }

  class MiniNode {
    constructor(nodeType, tagName = '') {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.childNodes = [];
      this.parentNode = null;
      this.dataset = {};
      this.classList = new MiniClassList(this);
      this._textContent = '';
      this._className = '';
    }
    set className(v) {
      this._className = String(v || '');
      this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get className() { return this._className; }
    get children() { return this.childNodes.filter(c => c.nodeType === 1); }
    get lastElementChild() {
      const ch = this.children;
      return ch.length ? ch[ch.length - 1] : null;
    }
    get firstElementChild() {
      const ch = this.children;
      return ch.length ? ch[0] : null;
    }
    get nodeValue() { return this._textContent; }
    set textContent(v) {
      this._textContent = String(v ?? '');
      if (this.nodeType === 1) {
        this.childNodes = this._textContent ? [new MiniNode(3, '')] : [];
        if (this.childNodes[0]) {
          this.childNodes[0]._textContent = this._textContent;
          this.childNodes[0].parentNode = this;
        }
      }
    }
    get textContent() {
      if (this.nodeType === 3) return this._textContent;
      if (this.childNodes.length) return this.childNodes.map(c => c.textContent).join('');
      return this._textContent;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.nodeType === 11) {
          this.append(...[...n.childNodes]);
          continue;
        }
        if (n.parentNode) n.remove();
        n.parentNode = this;
        this.childNodes.push(n);
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.childNodes = this.parentNode.childNodes.filter(c => c !== this);
      this.parentNode = null;
    }
    cloneNode(deep = false) {
      const copy = new MiniNode(this.nodeType, this.tagName);
      copy._textContent = this._textContent;
      copy.className = this._className;
      copy.dataset = { ...this.dataset };
      if (deep) {
        for (const c of this.childNodes) copy.append(c.cloneNode(true));
      }
      return copy;
    }
  }

  let hlCalls = 0;
  const document = {
    createElement: tag => new MiniNode(1, tag.toUpperCase()),
    createDocumentFragment: () => new MiniNode(11, ''),
    createTextNode: txt => {
      const n = new MiniNode(3, '');
      n._textContent = String(txt ?? '');
      return n;
    },
  };

  class MiniDOMParser {
    parseFromString(html) {
      const body = new MiniNode(1, 'BODY');
      const pre = new MiniNode(1, 'PRE');
      const span = new MiniNode(1, 'SPAN');
      span.className = 'hljs-keyword';
      span.append(document.createTextNode(html.replace(/<[^>]+>/g, '')));
      pre.append(span);
      body.append(pre);
      return { body };
    }
  }

  const sandbox = {
    globalThis: null,
    window: null,
    document,
    DOMParser: MiniDOMParser,
    navigator: {},
    hljs: {
      getLanguage: lang => lang === 'python',
      highlight: (code, opts) => {
        hlCalls += 1;
        return { value: `<span class="hljs-keyword">${code}</span>`, language: opts.language };
      },
      highlightAuto: () => ({ relevance: 0 }),
    },
    setTimeout,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(readFileSync(mdPath, 'utf8'), sandbox, { filename: 'ui/markdown.js' });
  return {
    container: new MiniNode(1, 'DIV'),
    preContainer: new MiniNode(1, 'PRE'),
    renderSafeMarkdown: sandbox.renderSafeMarkdown,
    renderSafeMarkdownInto: sandbox.renderSafeMarkdownInto,
    renderHighlightedCodeLinesInto: sandbox.renderHighlightedCodeLinesInto,
    getHlCalls: () => hlCalls,
  };
}

test('renderSafeMarkdownInto preserves completed block DOM nodes and caches syntax highlighting across streams', () => {
  const { container, renderSafeMarkdownInto, getHlCalls } = createMiniDom();

  // 1. Streaming incomplete paragraph + unclosed python fence (should NOT run hljs yet)
  renderSafeMarkdownInto(container, '# 标题\n\n第一段文字\n\n```python\ndef bubble():', { streaming: true });
  assert.equal(container.children.length, 3);
  assert.equal(getHlCalls(), 0);
  const headingNode = container.children[0];
  const paraNode = container.children[1];
  const openCodeNode = container.children[2];

  // 2. Fence closes & trailing paragraph arrives -> completed heading & paragraph keep exact DOM identity!
  const withClosedCode = '# 标题\n\n第一段文字\n\n```python\ndef bubble():\n    return 1\n```\n\n第二段结束';
  renderSafeMarkdownInto(container, withClosedCode, { streaming: true });
  assert.equal(container.children.length, 4);
  assert.equal(container.children[0], headingNode);
  assert.equal(container.children[1], paraNode);
  assert.notEqual(container.children[2], openCodeNode);
  assert.equal(getHlCalls(), 1);
  const closedCodeNode = container.children[2];

  // 3. Re-render with more text after closed code block -> closed code block keeps DOM node AND zero extra hljs calls
  renderSafeMarkdownInto(container, withClosedCode + '补充更多内容', { streaming: true });
  assert.equal(container.children[0], headingNode);
  assert.equal(container.children[1], paraNode);
  assert.equal(container.children[2], closedCodeNode);
  assert.equal(getHlCalls(), 1);

  // 4. Fresh container rendering the exact same code block hits highlightCache!
  const secondContainer = createMiniDom();
  // Verify same-sandbox LRU cache hit in a second container element:
  const container2 = container.cloneNode(false);
  renderSafeMarkdownInto(container2, withClosedCode, { streaming: false });
  assert.equal(getHlCalls(), 1);
  void secondContainer;
});

test('renderSafeMarkdown parses file:// links, line ranges, and rejects unsafe protocols across tables and paragraphs', () => {
  const { container, preContainer, renderSafeMarkdownInto, renderHighlightedCodeLinesInto } = createMiniDom();

  const md = [
    '| 模块 | 说明 |',
    '| --- | --- |',
    '| [desktop.mjs](file:///Volumes/Data%201/github/orca-workbench/desktop.mjs) / [preload.cjs](file:///Volumes/Data%201/github/orca-workbench/preload.cjs#L10-L20) | Electron 主进程 |',
    '| [ui/](file:///Volumes/Data%201/github/orca-workbench/ui/index.html) | 渲染进程 |',
    '',
    '另参考 [app.js](ui/app.js#L5) 与 [unsafe](javascript:alert(1)) 以及 [bad](data:text/html,hi) 和 [doc](https://example.com/docs)。',
  ].join('\n');

  renderSafeMarkdownInto(container, md, { streaming: false });

  function collectByClass(root, cls, out = []) {
    for (const c of root.childNodes || []) {
      if (c.nodeType === 1) {
        if ((c.className || '').split(/\s+/).includes(cls)) out.push(c);
        collectByClass(c, cls, out);
      }
    }
    return out;
  }

  const fileLinks = collectByClass(container, 'md-file-link');
  assert.equal(fileLinks.length, 4);
  assert.equal(fileLinks[0].textContent, 'desktop.mjs');
  assert.equal(fileLinks[0].dataset.fileHref, 'file:///Volumes/Data%201/github/orca-workbench/desktop.mjs');
  assert.equal(fileLinks[0].title, '点击预览 /Volumes/Data 1/github/orca-workbench/desktop.mjs');

  assert.equal(fileLinks[1].textContent, 'preload.cjs');
  assert.equal(fileLinks[1].dataset.fileStartLine, '10');
  assert.equal(fileLinks[1].dataset.fileEndLine, '20');

  assert.equal(fileLinks[2].textContent, 'ui/');
  assert.equal(fileLinks[2].dataset.fileHref, 'file:///Volumes/Data%201/github/orca-workbench/ui/index.html');

  assert.equal(fileLinks[3].textContent, 'app.js');
  assert.equal(fileLinks[3].dataset.fileHref, 'ui/app.js');
  assert.equal(fileLinks[3].dataset.fileStartLine, '5');

  const extLinks = collectByClass(container, 'md-ext-link');
  assert.equal(extLinks.length, 1);
  assert.equal(extLinks[0].dataset.extHref, 'https://example.com/docs');

  // Unsafe javascript: and data: links MUST NOT produce clickable buttons
  const allButtons = collectByClass(container, 'md-file-link').concat(collectByClass(container, 'md-ext-link'));
  assert.equal(allButtons.some(b => String(b.dataset.fileHref || b.dataset.extHref || '').includes('javascript:')), false);
  assert.equal(allButtons.some(b => String(b.dataset.fileHref || b.dataset.extHref || '').includes('data:')), false);

  // Line-highlighted file preview renderer marks lines cleanly and preserves text
  const firstHl = renderHighlightedCodeLinesInto(preContainer, 'line1\nline2\nline3', 'ui/app.js', { startLine: 2, endLine: 3 });
  assert.ok(firstHl);
  assert.equal(preContainer.children.length, 3);
  assert.equal(preContainer.children[0].className, 'fv-line');
  assert.equal(preContainer.children[1].className, 'fv-line is-highlighted');
  assert.equal(preContainer.children[2].className, 'fv-line is-highlighted');
  assert.match(preContainer.textContent, /line2/);
});
