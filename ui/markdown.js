/**
 * Pure-DOM, zero-innerHTML Markdown renderer for Orca assistant replies.
 * Safe against XSS by construction: every text node uses textContent only.
 * Supports block-level incremental reconciliation + highlight LRU cache for streaming.
 */
(function attachSafeMarkdown(root) {
  function copyText(text, btn) {
    const prev = btn.textContent;
    const done = () => {
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    };
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => {});
    }
  }

  function decodeDisplayPath(rawPath) {
    try {
      return decodeURIComponent(rawPath);
    } catch {
      return rawPath;
    }
  }

  function parseMarkdownLinkTarget(rawHref) {
    const href = String(rawHref || '').trim();
    if (!href || href.startsWith('//')) return { kind: 'unsafe' };
    const schemeMatch = href.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme === 'http' || scheme === 'https') {
        return { kind: 'external', href };
      }
      if (scheme !== 'file') {
        return { kind: 'unsafe' };
      }
    }

    const hashIdx = href.indexOf('#');
    const cleanHref = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const hash = hashIdx >= 0 ? href.slice(hashIdx + 1) : '';
    const lineMatch = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
    const startLine = lineMatch ? Number(lineMatch[1]) : null;
    const endLine = lineMatch ? Number(lineMatch[2] || lineMatch[1]) : null;
    const decodedPath = cleanHref.startsWith('file://')
      ? decodeDisplayPath(cleanHref.slice('file://'.length))
      : decodeDisplayPath(cleanHref);
    const tooltip = lineMatch ? `${decodedPath}#L${startLine}${endLine && endLine !== startLine ? `-L${endLine}` : ''}` : decodedPath;
    return { kind: 'file', href: cleanHref, startLine, endLine, tooltip };
  }

  function renderInline(text) {
    const frag = document.createDocumentFragment();
    const tokenRe = /(\[[^\]\n]+\]\([^)\s\n]+\)|`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
    let last = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > last) {
        frag.append(document.createTextNode(text.slice(last, match.index)));
      }
      const token = match[0];
      if (token.startsWith('[')) {
        const linkMatch = token.match(/^\[([^\]\n]+)\]\(([^)\s\n]+)\)$/);
        if (linkMatch) {
          const rawLabel = linkMatch[1].trim();
          const label = rawLabel.startsWith('`') && rawLabel.endsWith('`') && rawLabel.length >= 2
            ? rawLabel.slice(1, -1)
            : rawLabel;
          const target = parseMarkdownLinkTarget(linkMatch[2]);
          if (target.kind === 'file') {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'md-file-link';
            btn.dataset.fileHref = target.href;
            if (Number.isInteger(target.startLine)) btn.dataset.fileStartLine = String(target.startLine);
            if (Number.isInteger(target.endLine)) btn.dataset.fileEndLine = String(target.endLine);
            btn.title = target.tooltip ? `点击预览 ${target.tooltip}` : '点击预览';
            btn.textContent = label;
            frag.append(btn);
          } else if (target.kind === 'external') {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'md-ext-link';
            btn.dataset.extHref = target.href;
            btn.title = target.href;
            btn.textContent = label;
            frag.append(btn);
          } else {
            frag.append(document.createTextNode(label));
          }
        } else {
          frag.append(document.createTextNode(token));
        }
      } else if (token.startsWith('`') && token.endsWith('`')) {
        const code = document.createElement('code');
        code.className = 'md-inline-code';
        code.textContent = token.slice(1, -1);
        frag.append(code);
      } else if (token.startsWith('**') && token.endsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        frag.append(strong);
      } else if (token.startsWith('*') && token.endsWith('*')) {
        const em = document.createElement('em');
        em.textContent = token.slice(1, -1);
        frag.append(em);
      }
      last = match.index + token.length;
    }
    if (last < text.length) {
      frag.append(document.createTextNode(text.slice(last)));
    }
    return frag;
  }

  // Syntax highlighting is delegated to highlight.js (root.hljs, loaded from node_modules).
  // hljs returns an escaped HTML string; we parse it in an inert DOMParser document and
  // rebuild only <span class="hljs-*"> + text nodes, so this renderer never assigns innerHTML.
  const HL_MAX_CHARS = 100000;
  const HL_AUTO_MAX_CHARS = 4000;
  const AUTO_LANG_SUBSET = [
    'javascript', 'typescript', 'python', 'bash', 'json',
    'sql', 'html', 'xml', 'css', 'yaml', 'markdown',
    'go', 'rust', 'java', 'cpp', 'diff',
  ];
  const PLAIN_LANGS = new Set(['text', 'txt', 'plain', 'plaintext', 'log', 'output']);
  const HIGHLIGHT_CACHE_MAX = 64;
  const highlightCache = new Map();

  function getCachedHighlight(key) {
    const hit = highlightCache.get(key);
    if (!hit) return null;
    highlightCache.delete(key);
    highlightCache.set(key, hit);
    return hit;
  }

  function setCachedHighlight(key, entry) {
    if (highlightCache.size >= HIGHLIGHT_CACHE_MAX) {
      const oldestKey = highlightCache.keys().next().value;
      if (oldestKey !== undefined) highlightCache.delete(oldestKey);
    }
    highlightCache.set(key, entry);
  }

  function cloneHighlightedNodes(src, out) {
    for (const node of src.childNodes) {
      if (node.nodeType === 3 /* TEXT_NODE */) {
        out.append(document.createTextNode(node.nodeValue));
      } else if (node.nodeType === 1 /* ELEMENT_NODE */) {
        if (node.tagName === 'SPAN') {
          const span = document.createElement('span');
          const cls = [...node.classList].filter(c => /^(hljs|language)-[\w-]+$/.test(c) || /^[\w-]+_$/.test(c));
          if (cls.length) span.className = cls.join(' ');
          cloneHighlightedNodes(node, span);
          out.append(span);
        } else {
          out.append(document.createTextNode(node.textContent || ''));
        }
      }
    }
  }

  function highlightCodeInto(code, text, lang, { plainOnly = false } = {}) {
    const hljs = root.hljs;
    const name = String(lang || '').trim().toLowerCase().split(/[\s{]/)[0];
    if (plainOnly || !hljs || !text || text.length > HL_MAX_CHARS || PLAIN_LANGS.has(name)) {
      code.textContent = text;
      return;
    }
    const cacheKey = `${name}\0${text}`;
    const cached = getCachedHighlight(cacheKey);
    if (cached) {
      const frag = document.createDocumentFragment();
      for (const n of cached.nodes) frag.append(n.cloneNode(true));
      code.replaceChildren(frag);
      code.classList.add('hljs');
      if (cached.language) code.dataset.lang = cached.language;
      return;
    }
    try {
      let result = null;
      if (name && hljs.getLanguage(name)) {
        result = hljs.highlight(text, { language: name, ignoreIllegals: true });
      } else if (!name && !plainOnly && text.length <= HL_AUTO_MAX_CHARS) {
        const auto = hljs.highlightAuto(text, AUTO_LANG_SUBSET);
        if (auto.relevance >= 5) result = auto;
      }
      if (!result) {
        code.textContent = text;
        return;
      }
      // Inert document: no script execution, no resource loading.
      const doc = new DOMParser().parseFromString(`<pre>${result.value}</pre>`, 'text/html');
      const holder = doc.body.firstElementChild;
      const builtNodes = [];
      const tmp = document.createDocumentFragment();
      cloneHighlightedNodes(holder, tmp);
      for (const child of [...tmp.childNodes]) {
        builtNodes.push(child.cloneNode(true));
      }
      setCachedHighlight(cacheKey, { nodes: builtNodes, language: result.language || null });
      code.replaceChildren(tmp);
      code.classList.add('hljs');
      if (result.language) code.dataset.lang = result.language;
    } catch {
      code.textContent = text;
    }
  }

  const SHELL_CODE_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console']);

  function buildCodeBlock(lang, codeText, { plainOnly = false } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'md-code-block';
    wrap._codeText = codeText;
    wrap._codeLang = lang || '';

    const head = document.createElement('div');
    head.className = 'md-code-head';
    const badge = document.createElement('span');
    badge.className = 'md-code-lang';
    const normLang = String(lang || '').trim().toLowerCase();
    badge.textContent = lang || 'text';
    const actions = document.createElement('div');
    actions.className = 'md-code-actions';
    if (!plainOnly && SHELL_CODE_LANGS.has(normLang) && String(codeText || '').trim()) {
      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'text-btn md-run-term-btn';
      runBtn.title = '填入项目终端（不会自动回车执行）';
      runBtn.textContent = '填入终端';
      runBtn.onclick = () => {
        const rawCmd = String(wrap._codeText ?? codeText ?? '');
        if (!rawCmd.trim()) return;
        wrap.dispatchEvent(new CustomEvent('orca:send-to-terminal', {
          bubbles: true,
          detail: { command: rawCmd },
        }));
      };
      actions.append(runBtn);
    }
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'text-btn md-copy-btn';
    copyBtn.textContent = '复制';
    copyBtn.onclick = () => copyText(wrap._codeText ?? codeText, copyBtn);
    actions.append(copyBtn);
    head.append(badge, actions);

    const pre = document.createElement('pre');
    const code = document.createElement('code');
    highlightCodeInto(code, codeText, lang, { plainOnly });
    pre.append(code);

    wrap._codePre = pre;
    wrap._codeEl = code;
    wrap.append(head, pre);
    return wrap;
  }

  function buildTable(lines) {
    const parseRow = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
    const headers = parseRow(lines[0]);
    const bodyRows = lines.slice(2).map(parseRow);

    const wrap = document.createElement('div');
    wrap.className = 'md-table-wrap';
    const table = document.createElement('table');
    table.className = 'md-table';

    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    for (const h of headers) {
      const th = document.createElement('th');
      th.append(renderInline(h));
      htr.append(th);
    }
    thead.append(htr);

    const tbody = document.createElement('tbody');
    for (const cols of bodyRows) {
      const tr = document.createElement('tr');
      for (let i = 0; i < headers.length; i++) {
        const td = document.createElement('td');
        td.append(renderInline(cols[i] ?? ''));
        tr.append(td);
      }
      tbody.append(tr);
    }

    table.append(thead, tbody);
    wrap.append(table);
    return wrap;
  }

  function parseMarkdownBlocks(rawText, { streaming = false } = {}) {
    const blocks = [];
    const lines = String(rawText ?? '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      const fenceMatch = line.match(/^```([\w.+-]*)\s*$/);
      if (fenceMatch) {
        const lang = fenceMatch[1] || '';
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        const closed = i < lines.length;
        if (closed) i += 1;
        const codeText = codeLines.join('\n');
        const plainOnly = Boolean(streaming && !closed);
        blocks.push({
          kind: plainOnly ? 'code-open' : 'code',
          lang,
          codeText,
          sig: `${plainOnly ? 'code-open' : 'code'}:${lang}:${codeText}`,
          build: () => buildCodeBlock(lang, codeText, { plainOnly }),
        });
        continue;
      }

      // Blank line
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Heading
      const headMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (headMatch) {
        const level = Math.min(4, headMatch[1].length);
        const text = headMatch[2].trim();
        blocks.push({
          sig: `h${level}:${text}`,
          build: () => {
            const h = document.createElement(`h${level + 1}`);
            h.className = `md-h md-h${level}`;
            h.append(renderInline(text));
            return h;
          },
        });
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^([-*_])\1{2,}\s*$/.test(line.trim())) {
        blocks.push({
          sig: `hr:${line.trim()}`,
          build: () => {
            const hr = document.createElement('hr');
            hr.className = 'md-hr';
            return hr;
          },
        });
        i += 1;
        continue;
      }

      // Blockquote
      if (line.startsWith('>')) {
        const qLines = [];
        while (i < lines.length && lines[i].startsWith('>')) {
          qLines.push(lines[i].replace(/^>\s?/, ''));
          i += 1;
        }
        const qText = qLines.join('\n');
        blocks.push({
          sig: `quote:${qText}`,
          build: () => {
            const bq = document.createElement('blockquote');
            bq.className = 'md-quote';
            bq.append(renderInline(qText));
            return bq;
          },
        });
        continue;
      }

      // Markdown table
      if (
        line.includes('|') &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
      ) {
        const tableLines = [line, lines[i + 1]];
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          tableLines.push(lines[i]);
          i += 1;
        }
        blocks.push({
          sig: `table:${tableLines.join('\n')}`,
          build: () => buildTable(tableLines),
        });
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
          i += 1;
        }
        blocks.push({
          sig: `ul:${items.join('\n')}`,
          build: () => {
            const ul = document.createElement('ul');
            ul.className = 'md-list';
            for (const itemText of items) {
              const li = document.createElement('li');
              li.append(renderInline(itemText));
              ul.append(li);
            }
            return ul;
          },
        });
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
          i += 1;
        }
        blocks.push({
          sig: `ol:${items.join('\n')}`,
          build: () => {
            const ol = document.createElement('ol');
            ol.className = 'md-list';
            for (const itemText of items) {
              const li = document.createElement('li');
              li.append(renderInline(itemText));
              ol.append(li);
            }
            return ol;
          },
        });
        continue;
      }

      // Paragraph (accumulate consecutive plain lines)
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^```/.test(lines[i]) &&
        !/^#{1,4}\s+/.test(lines[i]) &&
        !lines[i].startsWith('>') &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i])
      ) {
        pLines.push(lines[i]);
        i += 1;
      }
      blocks.push({
        kind: 'p',
        pLines,
        sig: `p:${pLines.join('\n')}`,
        build: () => {
          const p = document.createElement('p');
          p.className = 'md-p';
          pLines.forEach((pl, idx) => {
            if (idx > 0) p.append(document.createElement('br'));
            p.append(renderInline(pl));
          });
          return p;
        },
      });
    }

    return blocks;
  }

  function renderSafeMarkdown(rawText) {
    const frag = document.createDocumentFragment();
    for (const block of parseMarkdownBlocks(rawText, { streaming: false })) {
      const node = block.build();
      if (node.dataset) node.dataset.blockSig = block.sig;
      frag.append(node);
    }
    return frag;
  }

  const INLINE_TOKEN_HINT_RE = /[`*[]/;

  function patchTextNodeOrElement(el, text) {
    const nextText = String(text ?? '');
    const first = el.childNodes?.[0];
    if (el.childNodes?.length === 1 && first && first.nodeType === 3 && 'data' in first) {
      const prevText = first.data;
      if (prevText === nextText) return;
      if (nextText.startsWith(prevText) && typeof first.appendData === 'function') {
        first.appendData(nextText.slice(prevText.length));
        return;
      }
      first.data = nextText;
      return;
    }
    el.textContent = nextText;
  }

  function renderSafeMarkdownInto(container, rawText, { streaming = false } = {}) {
    if (!container) return;
    const normalizedRaw = String(rawText ?? '');
    const isStreaming = Boolean(streaming);
    if (
      container._mdLastRaw === normalizedRaw
      && container._mdLastStreaming === isStreaming
      && (container.children.length > 0 || !normalizedRaw.trim())
    ) {
      return;
    }

    const blocks = parseMarkdownBlocks(normalizedRaw, { streaming: isStreaming });
    const existing = container.children;
    let matched = 0;
    const minLen = Math.min(existing.length, blocks.length);
    while (matched < minLen && existing[matched]?.dataset?.blockSig === blocks[matched].sig) {
      matched += 1;
    }

    // Fast in-place update for a single growing trailing block during streaming
    if (isStreaming && matched === blocks.length - 1 && existing[matched]) {
      const targetNode = existing[matched];
      const nextBlock = blocks[matched];
      if (
        nextBlock.kind === 'code-open'
        && targetNode.dataset?.blockKind === 'code-open'
        && targetNode._codeLang === (nextBlock.lang || '')
        && targetNode._codeEl
      ) {
        while (container.children.length > matched + 1) {
          container.lastElementChild.remove();
        }
        patchTextNodeOrElement(targetNode._codeEl, nextBlock.codeText);
        targetNode._codeText = nextBlock.codeText;
        targetNode.dataset.blockSig = nextBlock.sig;
        container._mdLastRaw = normalizedRaw;
        container._mdLastStreaming = isStreaming;
        return;
      }
      if (
        nextBlock.kind === 'p'
        && targetNode.dataset?.blockKind === 'p'
      ) {
        while (container.children.length > matched + 1) {
          container.lastElementChild.remove();
        }
        const pLines = nextBlock.pLines || [];
        if (pLines.length === 1 && !INLINE_TOKEN_HINT_RE.test(pLines[0])) {
          patchTextNodeOrElement(targetNode, pLines[0]);
        } else {
          const frag = document.createDocumentFragment();
          pLines.forEach((pl, idx) => {
            if (idx > 0) frag.append(document.createElement('br'));
            frag.append(renderInline(pl));
          });
          targetNode.replaceChildren(frag);
        }
        targetNode.dataset.blockSig = nextBlock.sig;
        container._mdLastRaw = normalizedRaw;
        container._mdLastStreaming = isStreaming;
        return;
      }
    }

    // Preserve horizontal scrollLeft across code-block upgrades (e.g. open fence closing)
    const savedPreScrollByIdx = new Map();
    for (let idx = matched; idx < existing.length; idx += 1) {
      const pre = existing[idx]?._codePre;
      if (pre && Number.isFinite(pre.scrollLeft) && pre.scrollLeft > 0) {
        savedPreScrollByIdx.set(idx, pre.scrollLeft);
      }
    }

    while (container.children.length > matched) {
      container.lastElementChild.remove();
    }
    if (matched < blocks.length) {
      const frag = document.createDocumentFragment();
      const restoredPreNodes = [];
      for (let idx = matched; idx < blocks.length; idx += 1) {
        const block = blocks[idx];
        const node = block.build();
        if (node.dataset) {
          node.dataset.blockSig = block.sig;
          if (block.kind) node.dataset.blockKind = block.kind;
        }
        if (savedPreScrollByIdx.has(idx) && node._codePre) {
          restoredPreNodes.push([node._codePre, savedPreScrollByIdx.get(idx)]);
        }
        frag.append(node);
      }
      container.append(frag);
      for (const [pre, left] of restoredPreNodes) {
        pre.scrollLeft = left;
      }
    }

    container._mdLastRaw = normalizedRaw;
    container._mdLastStreaming = isStreaming;
  }

  const EXT_TO_LANG = {
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    py: 'python',
    html: 'xml',
    htm: 'xml',
    xml: 'xml',
    svg: 'xml',
    css: 'css',
    scss: 'scss',
    json: 'json',
    md: 'markdown',
    markdown: 'markdown',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    yml: 'yaml',
    yaml: 'yaml',
    sql: 'sql',
    rs: 'rust',
    go: 'go',
  };

  function inferLanguageFromPath(filePath) {
    const base = String(filePath || '').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    if (dot < 0) return '';
    const ext = base.slice(dot + 1).toLowerCase();
    return EXT_TO_LANG[ext] || '';
  }

  function splitHighlightedNodesByLine(nodeList) {
    const lines = [[]];
    const appendText = (txt, classChain) => {
      const parts = String(txt ?? '').split('\n');
      for (let i = 0; i < parts.length; i += 1) {
        if (i > 0) lines.push([]);
        const piece = parts[i];
        if (!piece) continue;
        let leaf = document.createTextNode(piece);
        for (let c = classChain.length - 1; c >= 0; c -= 1) {
          const span = document.createElement('span');
          span.className = classChain[c];
          span.append(leaf);
          leaf = span;
        }
        lines[lines.length - 1].push(leaf);
      }
    };
    const walk = (nodes, classChain) => {
      for (const n of nodes) {
        if (n.nodeType === 3) {
          appendText(n.nodeValue, classChain);
        } else if (n.nodeType === 1) {
          const nextChain = n.className ? [...classChain, n.className] : classChain;
          walk(n.childNodes, nextChain);
        }
      }
    };
    walk(nodeList, []);
    return lines;
  }

  function renderHighlightedCodeLinesInto(preEl, content, filePath, { startLine = null, endLine = null } = {}) {
    if (!preEl) return null;
    const text = String(content ?? '').replace(/\r\n/g, '\n');
    const lang = inferLanguageFromPath(filePath);
    const holder = document.createElement('code');
    highlightCodeInto(holder, text, lang, { plainOnly: text.length > 80 * 1024 });
    const splitLines = splitHighlightedNodesByLine(holder.childNodes);

    const hasRange = Number.isInteger(startLine) && startLine > 0;
    const rangeEnd = hasRange ? (Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine) : null;
    const frag = document.createDocumentFragment();
    let firstHighlighted = null;

    for (let idx = 0; idx < splitLines.length; idx += 1) {
      const lineNo = idx + 1;
      const inRange = hasRange && lineNo >= startLine && lineNo <= rangeEnd;
      const row = document.createElement('span');
      row.className = inRange ? 'fv-line is-highlighted' : 'fv-line';
      row.dataset.line = String(lineNo);

      const ln = document.createElement('span');
      ln.className = 'fv-ln';
      ln.textContent = String(lineNo);

      const codeSpan = document.createElement('span');
      codeSpan.className = 'fv-code';
      const nodes = splitLines[idx];
      if (nodes.length) {
        for (const n of nodes) codeSpan.append(n);
      }
      codeSpan.append(document.createTextNode('\n'));

      row.append(ln, codeSpan);
      if (inRange && !firstHighlighted) firstHighlighted = row;
      frag.append(row);
    }

    preEl.replaceChildren(frag);
    return firstHighlighted;
  }

  function highlightLinesToNodes(lines, filePath) {
    const arr = Array.isArray(lines) ? lines : [];
    const joined = arr.join('\n');
    const lang = inferLanguageFromPath(filePath);
    const holder = document.createElement('code');
    highlightCodeInto(holder, joined, lang, { plainOnly: joined.length > 80 * 1024 });
    return splitHighlightedNodesByLine(holder.childNodes);
  }

  root.renderSafeMarkdown = renderSafeMarkdown;
  root.renderSafeMarkdownInto = renderSafeMarkdownInto;
  root.renderHighlightedCodeLinesInto = renderHighlightedCodeLinesInto;
  root.highlightLinesToNodes = highlightLinesToNodes;
})(globalThis);
