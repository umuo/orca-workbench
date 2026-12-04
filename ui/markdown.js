/**
 * Pure-DOM, zero-innerHTML Markdown renderer for Orca assistant replies.
 * Safe against XSS by construction: every text node uses textContent only.
 */
(function attachSafeMarkdown() {
  function copyText(text, btn) {
    const prev = btn.textContent;
    const done = () => {
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => {});
    }
  }

  function renderInline(text) {
    const frag = document.createDocumentFragment();
    const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
    let last = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > last) {
        frag.append(document.createTextNode(text.slice(last, match.index)));
      }
      const token = match[0];
      if (token.startsWith('`') && token.endsWith('`')) {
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

  // Syntax highlighting is delegated to highlight.js (window.hljs, loaded from node_modules).
  // hljs returns an escaped HTML string; we parse it in an inert DOMParser document and
  // rebuild only <span class="hljs-*"> + text nodes, so this renderer never assigns innerHTML.
  const HL_MAX_CHARS = 100000;
  const HL_AUTO_MAX_CHARS = 20000;
  const PLAIN_LANGS = new Set(['text', 'txt', 'plain', 'plaintext', 'log', 'output']);

  function cloneHighlightedNodes(src, out) {
    for (const node of src.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        out.append(document.createTextNode(node.nodeValue));
      } else if (node.nodeType === Node.ELEMENT_NODE) {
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

  function highlightCodeInto(code, text, lang) {
    const hljs = window.hljs;
    const name = String(lang || '').trim().toLowerCase().split(/[\s{]/)[0];
    if (!hljs || !text || text.length > HL_MAX_CHARS || PLAIN_LANGS.has(name)) {
      code.textContent = text;
      return;
    }
    try {
      let result = null;
      if (name && hljs.getLanguage(name)) {
        result = hljs.highlight(text, { language: name, ignoreIllegals: true });
      } else if (!name && text.length <= HL_AUTO_MAX_CHARS) {
        const auto = hljs.highlightAuto(text);
        if (auto.relevance >= 5) result = auto;
      }
      if (!result) {
        code.textContent = text;
        return;
      }
      // Inert document: no script execution, no resource loading.
      const doc = new DOMParser().parseFromString(`<pre>${result.value}</pre>`, 'text/html');
      const holder = doc.body.firstElementChild;
      const frag = document.createDocumentFragment();
      cloneHighlightedNodes(holder, frag);
      code.replaceChildren(frag);
      code.classList.add('hljs');
      if (result.language) code.dataset.lang = result.language;
    } catch {
      code.textContent = text;
    }
  }

  function buildCodeBlock(lang, codeText) {
    const wrap = document.createElement('div');
    wrap.className = 'md-code-block';

    const head = document.createElement('div');
    head.className = 'md-code-head';
    const badge = document.createElement('span');
    badge.className = 'md-code-lang';
    badge.textContent = lang || 'text';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'text-btn md-copy-btn';
    copyBtn.textContent = '复制';
    copyBtn.onclick = () => copyText(codeText, copyBtn);
    head.append(badge, copyBtn);

    const pre = document.createElement('pre');
    const code = document.createElement('code');
    highlightCodeInto(code, codeText, lang);
    pre.append(code);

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

  function renderSafeMarkdown(rawText) {
    const frag = document.createDocumentFragment();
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
        if (i < lines.length) i += 1;
        frag.append(buildCodeBlock(lang, codeLines.join('\n')));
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
        const h = document.createElement(`h${level + 1}`);
        h.className = `md-h md-h${level}`;
        h.append(renderInline(headMatch[2].trim()));
        frag.append(h);
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^([-*_])\1{2,}\s*$/.test(line.trim())) {
        const hr = document.createElement('hr');
        hr.className = 'md-hr';
        frag.append(hr);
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
        const bq = document.createElement('blockquote');
        bq.className = 'md-quote';
        bq.append(renderInline(qLines.join('\n')));
        frag.append(bq);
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
        frag.append(buildTable(tableLines));
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const ul = document.createElement('ul');
        ul.className = 'md-list';
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const li = document.createElement('li');
          li.append(renderInline(lines[i].replace(/^\s*[-*+]\s+/, '')));
          ul.append(li);
          i += 1;
        }
        frag.append(ul);
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = document.createElement('ol');
        ol.className = 'md-list';
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = document.createElement('li');
          li.append(renderInline(lines[i].replace(/^\s*\d+\.\s+/, '')));
          ol.append(li);
          i += 1;
        }
        frag.append(ol);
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
      const p = document.createElement('p');
      p.className = 'md-p';
      pLines.forEach((pl, idx) => {
        if (idx > 0) p.append(document.createElement('br'));
        p.append(renderInline(pl));
      });
      frag.append(p);
    }

    return frag;
  }

  window.renderSafeMarkdown = renderSafeMarkdown;
})();
