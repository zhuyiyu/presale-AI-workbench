(function (globalScope) {
  'use strict';

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || /[\s<>"'`]/.test(trimmed)) return '';
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      return parsed.href;
    } catch {
      return '';
    }
  }

  function renderInline(rawText) {
    const source = String(rawText === null || rawText === undefined ? '' : rawText);
    if (!source) return '';

    const tokens = [];
    const stash = html => {
      const idx = tokens.length;
      tokens.push(html);
      return `\u0000MDTOK${idx}\u0000`;
    };

    // 1. Protect inline code spans first so formatting inside code is untouched.
    let work = source.replace(/``([^`\n]+?)``|`([^`\n]+?)`/g, (_, dbl, sgl) => {
      const code = dbl !== undefined ? dbl : sgl;
      return stash(`<code class="md-inline-code">${escapeHtml(code)}</code>`);
    });

    // 2. Protect Markdown links [label](url) with strict http/https allowlist.
    work = work.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (_, label, href) => {
      const safe = sanitizeUrl(href);
      const safeLabel = formatEmphasis(escapeHtml(label));
      if (!safe) return stash(safeLabel);
      return stash(
        `<a class="md-link" href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`
      );
    });

    // 3. Escape remaining raw HTML before applying emphasis markup.
    work = escapeHtml(work);
    work = formatEmphasis(work);

    // 4. Restore protected tokens.
    return work.replace(/\u0000MDTOK(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || '');
  }

  function formatEmphasis(escaped) {
    let out = escaped;
    // Bold + italic ***text***
    out = out.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    // Bold **text**
    out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
    // Strikethrough ~~text~~
    out = out.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
    // Italic *text* (require non-space boundaries to avoid breaking math like 2 * 3 * 4)
    out = out.replace(/(^|[^*\w])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?=$|[^*\w])/g, '$1<em>$2</em>');
    return out;
  }

  function splitTableRow(line) {
    let trimmed = String(line || '').trim();
    if (!trimmed.includes('|')) return null;
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
    const cells = [];
    let current = '';
    for (let i = 0; i < trimmed.length; i += 1) {
      if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
        current += '|';
        i += 1;
      } else if (trimmed[i] === '|') {
        cells.push(current.trim());
        current = '';
      } else {
        current += trimmed[i];
      }
    }
    cells.push(current.trim());
    return cells.length >= 2 ? cells : null;
  }

  function parseTableAlignments(line, expectedCols) {
    const cells = splitTableRow(line);
    if (!cells || cells.length !== expectedCols) return null;
    const aligns = [];
    for (const cell of cells) {
      if (!/^:?-{2,}:?$/.test(cell)) return null;
      const left = cell.startsWith(':');
      const right = cell.endsWith(':');
      aligns.push(left && right ? 'center' : right ? 'right' : 'left');
    }
    return aligns;
  }

  const LIST_LINE_RE = /^(\s*)([-*+•]|\d+[.)])\s+(.*)$/;
  const HR_LINE_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;

  function renderListBlock(items) {
    let html = '';
    const stack = [];
    for (const item of items) {
      while (stack.length > 1 && item.indent < stack[stack.length - 1].indent) {
        html += `</${stack.pop().type}>`;
      }
      const top = stack[stack.length - 1];
      if (!top) {
        stack.push({ type: item.type, indent: item.indent });
        html += `<${item.type} class="md-list">`;
      } else if (item.indent > top.indent) {
        stack.push({ type: item.type, indent: item.indent });
        html += `<${item.type} class="md-list md-list-nested">`;
      } else if (item.type !== top.type) {
        html += `</${stack.pop().type}>`;
        stack.push({ type: item.type, indent: item.indent });
        html += `<${item.type} class="md-list">`;
      }

      const taskMatch = item.text.match(/^\[([ xX])\]\s+(.*)$/);
      if (taskMatch) {
        const done = taskMatch[1].toLowerCase() === 'x';
        const body = taskMatch[2].split('\n').map(renderInline).join('<br>');
        html += `<li class="md-task-item${done ? ' is-done' : ''}">`
          + `<span class="md-check${done ? ' is-done' : ''}" aria-hidden="true">${done ? '✓' : ''}</span>`
          + `<span class="md-task-text">${body}</span></li>`;
      } else {
        const body = item.text.split('\n').map(renderInline).join('<br>');
        html += `<li>${body}</li>`;
      }
    }
    while (stack.length) {
      html += `</${stack.pop().type}>`;
    }
    return html;
  }

  function renderToHtml(rawText, depth = 0) {
    const source = String(rawText === null || rawText === undefined ? '' : rawText)
      .replace(/\r\n?/g, '\n');
    if (!source.trim()) return '';
    if (depth > 5) return `<p class="md-p">${renderInline(source)}</p>`;

    const lines = source.split('\n');
    const isTableStart = idx => {
      if (idx + 1 >= lines.length) return false;
      const head = splitTableRow(lines[idx]);
      if (!head) return false;
      return Boolean(parseTableAlignments(lines[idx + 1], head.length));
    };
    const isBlockStart = idx => {
      const l = lines[idx];
      return /^\s{0,3}(?:#{1,6}\s|```|~~~|>\s?)/.test(l)
        || HR_LINE_RE.test(l)
        || LIST_LINE_RE.test(l)
        || isTableStart(idx);
    };

    let html = '';
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Fenced code block (``` or ~~~)
      const fence = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([\w.+#-]*)\s*$/);
      if (fence) {
        const marker = fence[1][0];
        const len = fence[1].length;
        const lang = fence[2].replace(/[^\w.+#-]/g, '');
        const codeLines = [];
        i += 1;
        while (i < lines.length) {
          const close = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
          if (close && close[1][0] === marker && close[1].length >= len) {
            i += 1;
            break;
          }
          codeLines.push(lines[i]);
          i += 1;
        }
        const langLabel = lang || '代码';
        html += '<div class="md-code-wrap">'
          + `<div class="md-code-head"><span class="md-code-lang">${escapeHtml(langLabel)}</span>`
          + '<button type="button" class="md-copy-code-btn" data-md-copy-code="1">复制</button></div>'
          + `<pre class="md-code-block"><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(codeLines.join('\n'))}</code></pre>`
          + '</div>';
        continue;
      }

      // Headings (# to ######, capped visually at h4)
      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (heading) {
        const level = Math.min(heading[1].length, 4);
        html += `<div class="md-h md-h${level}" role="heading" aria-level="${level}">${renderInline(heading[2])}</div>`;
        i += 1;
        continue;
      }

      // Horizontal rule
      if (HR_LINE_RE.test(line)) {
        html += '<hr class="md-hr">';
        i += 1;
        continue;
      }

      // GFM pipe table
      if (isTableStart(i)) {
        const headers = splitTableRow(lines[i]);
        const aligns = parseTableAlignments(lines[i + 1], headers.length);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          if (/^\s{0,3}(?:```|~~~|#{1,6}\s|>\s?)/.test(lines[i])) break;
          const cells = splitTableRow(lines[i]);
          if (!cells) break;
          rows.push(cells);
          i += 1;
        }
        const thead = '<thead><tr>' + headers.map((cell, colIdx) => {
          const align = aligns[colIdx] || 'left';
          return `<th style="text-align:${align}">${renderInline(cell)}</th>`;
        }).join('') + '</tr></thead>';
        const tbody = rows.length
          ? '<tbody>' + rows.map(row => '<tr>' + headers.map((_, colIdx) => {
              const align = aligns[colIdx] || 'left';
              return `<td style="text-align:${align}">${renderInline(row[colIdx] || '')}</td>`;
            }).join('') + '</tr>').join('') + '</tbody>'
          : '';
        html += `<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`;
        continue;
      }

      // Blockquote
      if (/^\s{0,3}>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i += 1;
        }
        html += `<blockquote class="md-quote">${renderToHtml(quoteLines.join('\n'), depth + 1)}</blockquote>`;
        continue;
      }

      // Lists (unordered / ordered / nested / checklists)
      if (LIST_LINE_RE.test(line)) {
        const items = [];
        while (i < lines.length) {
          const match = lines[i].match(LIST_LINE_RE);
          if (match) {
            const indent = match[1].replace(/\t/g, '  ').length;
            const type = /\d/.test(match[2]) ? 'ol' : 'ul';
            items.push({ indent, type, text: match[3].trim() });
            i += 1;
            continue;
          }
          if (!lines[i].trim()) {
            let next = i + 1;
            while (next < lines.length && !lines[next].trim()) next += 1;
            if (next < lines.length && LIST_LINE_RE.test(lines[next])) {
              i = next;
              continue;
            }
            break;
          }
          if (/^\s+/.test(lines[i]) && items.length && !isBlockStart(i)) {
            const last = items[items.length - 1];
            const indent = lines[i].match(/^\s*/)[0].replace(/\t/g, '  ').length;
            if (indent > last.indent) {
              last.text += '\n' + lines[i].trim();
              i += 1;
              continue;
            }
          }
          break;
        }
        html += renderListBlock(items);
        continue;
      }

      // Paragraph
      const pLines = [];
      while (i < lines.length && lines[i].trim()) {
        if (pLines.length && isBlockStart(i)) break;
        pLines.push(lines[i]);
        i += 1;
      }
      html += `<p class="md-p">${pLines.map(renderInline).join('<br>')}</p>`;
    }
    return html;
  }

  function renderInto(containerEl, rawText) {
    if (!containerEl) return;
    const text = String(rawText === null || rawText === undefined ? '' : rawText);
    if (!text.trim()) {
      containerEl.replaceChildren();
      return;
    }
    containerEl.classList.add('md-body');
    containerEl.innerHTML = renderToHtml(text);
  }

  async function copyText(text) {
    const value = String(text === null || text === undefined ? '' : text);
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch {
        // Fall through to execCommand fallback for non-HTTPS LAN preview.
      }
    }
    if (typeof document === 'undefined' || !document.body) return false;
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  function flashButtonLabel(btn, nextLabel, ms = 1400) {
    if (!btn) return;
    const prev = btn.dataset.origLabel || btn.textContent || '';
    btn.dataset.origLabel = prev;
    btn.textContent = nextLabel;
    btn.classList.add('is-copied');
    if (btn._copyTimer) clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.textContent = prev;
      btn.classList.remove('is-copied');
      btn._copyTimer = null;
    }, ms);
  }

  let boundDocument = false;
  function bindInteractiveActions(rootEl) {
    const targetRoot = rootEl || (typeof document !== 'undefined' ? document : null);
    if (!targetRoot || typeof targetRoot.addEventListener !== 'function') return;
    if (targetRoot === document) {
      if (boundDocument) return;
      boundDocument = true;
    }
    targetRoot.addEventListener('click', event => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const copyBtn = target.closest('[data-md-copy-code]');
      if (!copyBtn) return;
      const wrap = copyBtn.closest('.md-code-wrap');
      const codeEl = wrap ? wrap.querySelector('pre code') : null;
      if (!codeEl) return;
      copyText(codeEl.textContent || '').then(ok => {
        flashButtonLabel(copyBtn, ok ? '已复制' : '复制失败');
      });
    });
  }

  if (typeof document !== 'undefined') {
    bindInteractiveActions(document);
  }

  globalScope.wbMarkdown = {
    escapeHtml,
    sanitizeUrl,
    renderInline,
    renderToHtml,
    renderInto,
    copyText,
    flashButtonLabel,
    bindInteractiveActions,
  };
})(typeof window !== 'undefined' ? window : globalThis);
