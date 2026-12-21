(function () {
  'use strict';

  const CATEGORIES = ['全部', '科技与职业', '兴趣与生活', '全球与社会', '财经与商业'];
  const SORT_OPTIONS = [
    { key: 'recommended', label: '推荐' },
    { key: 'latest', label: '最新' },
    { key: 'hot', label: '热门' },
  ];
  const FILTER_OPTIONS = [
    { key: 'all', label: '全部' },
    { key: 'later', label: '稍后阅读' },
    { key: 'favorite', label: '已收藏' },
    { key: 'archived', label: '已入知识库' },
  ];
  const MAX_CHAT_MESSAGE_CHARS = 20000;
  const REFRESH_POLL_INITIAL_MS = 1200;
  const REFRESH_POLL_INTERVAL_MS = 5000;
  const REFRESH_POLL_TIMEOUT_MS = 180000;

  const ui = {
    view: 'list',
    sort: 'recommended',
    category: 'all',
    filter: 'all',
    q: '',
    list: null,
    listLoading: false,
    listLoaded: false,
    listError: '',
    listScrollTop: 0,
    detailId: '',
    detail: null,
    detailLoading: false,
    detailError: '',
    detailWarnings: [],
    detailScrollTop: 0,
    detailInitializedFor: '',
    bilingMode: 'compare',
    modal: null,
    notesDraft: '',
    highlightText: '',
    highlightNote: '',
    chatDraft: '',
    chatSending: false,
    chatError: '',
    analysisBusy: false,
    analysisError: '',
    tagsBusy: false,
    valueBusy: false,
    valueError: '',
    enrichBusy: false,
    overviewPollTimer: null,
    overviewPollCount: 0,
    refreshBusy: false,
    refreshMessage: '',
    refreshError: '',
    refreshPolling: false,
    refreshRequestId: '',
    refreshRequestedAt: '',
    refreshPollStartedAt: 0,
    refreshPollTimer: null,
    refreshDeadlineTimer: null,
    refreshPollToken: 0,
    refreshBeforeIds: null,
    updateInfo: null,
    lastKnownUpdatedAt: '',
    progressTimer: null,
    toastTimer: null,
    pollingStarted: false,
    rawChatKeys: new Set(),
  };

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function safeHttpUrl(value) {
    const text = String(value || '').trim();
    if (!text || /\s/.test(text)) return '';
    return /^https?:\/\//i.test(text) ? text : '';
  }

  function safeMarkdownUrl(value) {
    const text = String(value === null || value === undefined ? '' : value).trim();
    if (!text || /[\u0000-\u0020\u007f]/.test(text) || /\\/.test(text)) return '';
    if (!/^https?:\/\//i.test(text)) return '';
    const rest = text.replace(/^https?:\/\//i, '');
    if (!rest || rest.startsWith('/')) return '';
    const authority = rest.split(/[/?#]/, 1)[0];
    if (!authority || authority.includes('@')) return '';
    return text;
  }

  function safeMarkdownImageUrl(value) {
    const url = safeMarkdownUrl(value);
    return /^https:\/\//i.test(url) ? url : '';
  }

  function renderInlineMarkdown(value, depth) {
    const src = String(value === null || value === undefined ? '' : value);
    const level = depth || 0;
    let html = '';
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '`') {
        let run = 1;
        while (src[i + run] === '`') run += 1;
        const fence = src.slice(i, i + run);
        const end = src.indexOf(fence, i + run);
        if (end !== -1) {
          let content = src.slice(i + run, end);
          if (content.length > 1 && content.startsWith(' ') && content.endsWith(' ')) {
            content = content.slice(1, -1);
          }
          html += '<code>' + escapeHtml(content) + '</code>';
          i = end + run;
          continue;
        }
      }
      if ((ch === '*' && src[i + 1] === '*') || (ch === '_' && src[i + 1] === '_')) {
        const delimiter = ch + ch;
        const end = src.indexOf(delimiter, i + 2);
        if (end > i + 2 && level < 8) {
          const inner = src.slice(i + 2, end);
          if (inner.trim()) {
            html += '<strong>' + renderInlineMarkdown(inner, level + 1) + '</strong>';
            i = end + 2;
            continue;
          }
        }
      }
      if ((ch === '*' || ch === '_') && src[i + 1] !== ch && level < 8) {
        const end = src.indexOf(ch, i + 1);
        const inner = end > i + 1 ? src.slice(i + 1, end) : '';
        const valid = end > i + 1 && inner.trim() && (ch !== '_' || !/[A-Za-z0-9]$/.test(inner) || !/[A-Za-z0-9]/.test(inner[0] || ''));
        if (valid) {
          html += '<em>' + renderInlineMarkdown(inner, level + 1) + '</em>';
          i = end + 1;
          continue;
        }
      }
      if (ch === '!' && src[i + 1] === '[') {
        const close = src.indexOf(']', i + 2);
        if (close >= i + 2 && src[close + 1] === '(') {
          const end = src.indexOf(')', close + 2);
          if (end > close + 2) {
            const alt = src.slice(i + 2, close).trim().slice(0, 180);
            const imageUrl = safeMarkdownImageUrl(src.slice(close + 2, end).trim());
            if (imageUrl) {
              html += '<img class="news-inline-image" src="' + escapeHtml(imageUrl) + '" alt="' + escapeHtml(alt) + '" loading="lazy" decoding="async" referrerpolicy="no-referrer">';
              i = end + 1;
              continue;
            }
          }
        }
      }
      if (ch === '[') {
        const close = src.indexOf(']', i + 1);
        if (close > i + 1 && src[close + 1] === '(') {
          let end = close + 2;
          let depth = 1;
          while (end < src.length && depth > 0) {
            if (src[end] === '(') depth += 1;
            else if (src[end] === ')') depth -= 1;
            if (depth > 0) end += 1;
          }
          if (depth === 0 && src[end] === ')') {
            const label = src.slice(i + 1, close);
            let target = src.slice(close + 2, end).trim();
            if (target.startsWith('<')) {
              const gt = target.indexOf('>');
              target = gt === -1 ? '' : target.slice(1, gt);
            } else {
              const match = target.match(/^(\S+)(?:\s+["'][\s\S]*["'])?$/);
              target = match ? match[1] : '';
            }
            const url = safeMarkdownUrl(target);
            if (url) {
              html += '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">'
                + renderInlineMarkdown(label, level + 1) + '</a>';
            } else {
              html += renderInlineMarkdown(label, level + 1);
            }
            i = end + 1;
            continue;
          }
        }
      }
      html += escapeHtml(ch);
      i += 1;
    }
    return html;
  }

  function renderListItems(items) {
    let cursor = 0;
    function parseList(indent) {
      const first = items[cursor];
      const type = first.type;
      const start = first.start;
      let lis = '';
      while (cursor < items.length && items[cursor].indent === indent && items[cursor].type === type) {
        const item = items[cursor];
        cursor += 1;
        let children = '';
        while (cursor < items.length && items[cursor].indent > indent) {
          children += parseList(items[cursor].indent);
        }
        const text = item.text.split('\n').map(function (line) {
          return renderInlineMarkdown(line);
        }).join('<br>');
        lis += '<li>' + text + children + '</li>';
      }
      const startAttr = type === 'ol' && Number.isFinite(start) && start !== 1 ? ' start="' + start + '"' : '';
      return '<' + type + startAttr + '>' + lis + '</' + type + '>';
    }
    let html = '';
    while (cursor < items.length) {
      const before = cursor;
      html += parseList(items[cursor].indent);
      if (cursor === before) cursor += 1;
    }
    return html;
  }

  function renderMarkdown(value, nest=0) {
    if(nest>8) return '<p>'+escapeHtml(value)+'</p>';
    const source = String(value === null || value === undefined ? '' : value)
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, '  ');
    const lines = source.split('\n');
    const listPattern = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
    const isBlockLine = function (line) {
      return /^\s{0,3}(?:#{1,6}\s|```|~~~|>\s?)/.test(line)
        || /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)
        || listPattern.test(line);
    };
    let html = '';
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }
      const fence = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([\w.+#-]*)\s*$/);
      if (fence) {
        const marker = fence[1][0];
        const length = fence[1].length;
        const lang = fence[2].replace(/[^\w.+#-]/g, '');
        const code = [];
        i += 1;
        while (i < lines.length) {
          const close = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
          if (close && close[1][0] === marker && close[1].length >= length) {
            i += 1;
            break;
          }
          code.push(lines[i]);
          i += 1;
        }
        html += '<pre><code' + (lang ? ' class="language-' + escapeHtml(lang) + '"' : '') + '>'
          + escapeHtml(code.join('\n')) + '</code></pre>';
        continue;
      }
      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (heading) {
        const level = heading[1].length;
        const tag = 'h' + level;
        html += '<' + tag + '>' + renderInlineMarkdown(heading[2].trim()) + '</' + tag + '>';
        i += 1;
        continue;
      }
      if (/^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) {
        html += '<hr>';
        i += 1;
        continue;
      }
      if (listPattern.test(line)) {
        const items = [];
        while (i < lines.length) {
          const match = lines[i].match(listPattern);
          if (match) {
            const indent = match[1].replace(/\t/g, '  ').length;
            const marker = match[2];
            const type = /\d/.test(marker) ? 'ol' : 'ul';
            items.push({
              indent,
              type,
              text: match[3].trim(),
              start: type === 'ol' ? parseInt(marker, 10) || 1 : 1,
            });
            i += 1;
            continue;
          }
          if (!lines[i].trim()) {
            let next = i + 1;
            while (next < lines.length && !lines[next].trim()) next += 1;
            if (next < lines.length && listPattern.test(lines[next])) {
              i = next;
              continue;
            }
            break;
          }
          if (/^\s+/.test(lines[i]) && items.length) {
            const last = items[items.length - 1];
            const indent = lines[i].match(/^\s*/)[0].replace(/\t/g, '  ').length;
            if (indent > last.indent && !isBlockLine(lines[i])) {
              last.text += '\n' + lines[i].trim();
              i += 1;
              continue;
            }
          }
          break;
        }
        html += renderListItems(items);
        continue;
      }
      if (/^\s{0,3}>\s?/.test(line)) {
        const quote = [];
        while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i += 1;
        }
        html += '<blockquote>' + renderMarkdown(quote.join('\n'), nest+1) + '</blockquote>';
        continue;
      }
      const paragraph = [];
      while (i < lines.length && lines[i].trim()) {
        if (paragraph.length && isBlockLine(lines[i])) break;
        paragraph.push(lines[i].trim());
        i += 1;
      }
      html += '<p>' + paragraph.map(function (part) { return renderInlineMarkdown(part); }).join('<br>') + '</p>';
    }
    return html;
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function formatDateTime(iso) {
    if (!iso) return '时间未知';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '时间未知';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function isProbablyForeign(text) {
    if (typeof text !== 'string' || !text.trim()) return false;
    const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    if (latin < 10) return false;
    if (cjk === 0) return true;
    return cjk / (cjk + latin) < 0.15;
  }

  function getRoot() {
    return document.getElementById('view-root');
  }

  function wbRender() {
    if (window.wb && typeof window.wb.render === 'function') window.wb.render();
  }

  function toast(message, kind) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'toast ' + (kind || 'info');
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 3200);
  }

  async function api(path, options) {
    const init = Object.assign({ credentials: 'same-origin', headers: { Accept: 'application/json' } }, options || {});
    if (init.body !== undefined && init.body !== null && !init.headers['Content-Type']) {
      init.headers = Object.assign({}, init.headers, { 'Content-Type': 'application/json' });
    }
    let response;
    try {
      response = await fetch(path, init);
    } catch (err) {
      const error = new Error('网络请求失败，请检查连接后重试');
      error.status = 0;
      throw error;
    }
    if (response.status === 401) {
      window.location.replace('/login');
      const error = new Error('登录已过期');
      error.status = 401;
      throw error;
    }
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (err) { data = null; }
    }
    if (!response.ok) {
      const message = data && data.error && typeof data.error.message === 'string'
        ? data.error.message
        : '请求失败（HTTP ' + response.status + '）';
      const error = new Error(message);
      error.status = response.status;
      error.code = data && data.error ? data.error.code : '';
      error.data = data;
      throw error;
    }
    return data;
  }

  function getProjectOptions() {
    try {
      if (!window.wb || typeof window.wb.getState !== 'function') return [];
      const state = window.wb.getState();
      if (!state || !Array.isArray(state.projects)) return [];
      return state.projects
        .filter(function (p) { return p && typeof p.id === 'string' && p.id; })
        .map(function (p) { return { id: p.id, name: p.name ? String(p.name) : p.id }; });
    } catch (err) {
      return [];
    }
  }

  function updateSidebarBadge(count) {
    const el = document.getElementById('news-nav-badge');
    if (!el) return;
    if (count > 0) {
      el.textContent = String(count);
      el.classList.remove('hidden');
    } else if (count === 0) {
      el.textContent = '新';
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  function buildListQuery() {
    let query = 'sort=' + encodeURIComponent(ui.sort)
      + '&category=' + encodeURIComponent(ui.category)
      + '&filter=' + encodeURIComponent(ui.filter);
    if (ui.q.trim()) query += '&q=' + encodeURIComponent(ui.q.trim());
    return query;
  }

  async function fetchListData() {
    return api('/api/news?' + buildListQuery());
  }

  async function loadList() {
    if (ui.listLoading) return;
    ui.listLoading = true;
    ui.listError = '';
    if (ui.view === 'list') wbRender();
    try {
      const data = await fetchListData();
      ui.list = data;
      ui.listLoaded = true;
      ui.listLoading = false;
      ui.listError = '';
      ui.lastKnownUpdatedAt = data && data.updatedAt ? data.updatedAt : '';
      if (ui.updateInfo && data && data.updatedAt === ui.updateInfo.updatedAt) {
        ui.updateInfo = null;
        updateSidebarBadge(-1);
      }
      if (ui.view === 'list') wbRender();
    } catch (err) {
      ui.listLoading = false;
      if (err && err.status === 401) return;
      ui.listError = err && err.message ? err.message : '新闻加载失败，请稍后重试';
      if (ui.view === 'list') wbRender();
    }
  }

  async function checkUpdates(manual) {
    if (!document.body.classList.contains('news-enabled')) return;
    const since = ui.list && ui.list.updatedAt ? ui.list.updatedAt : ui.lastKnownUpdatedAt;
    try {
      const data = await api('/api/news/status' + (since ? '?since=' + encodeURIComponent(since) : ''));
      if (!since) {
        if (data.updatedAt) ui.lastKnownUpdatedAt = data.updatedAt;
        if (manual && ui.view === 'list') {
          ui.refreshMessage = '已是最新内容，暂时没有新增资讯。';
          wbRender();
        }
        return;
      }
      if (data.changed || data.newCount > 0) {
        ui.updateInfo = {
          updatedAt: data.updatedAt || '',
          newCount: data.newCount || 0,
          changed: Boolean(data.changed),
        };
        updateSidebarBadge(data.newCount > 0 ? data.newCount : 0);
        if (ui.view === 'list' && manual) {
          ui.refreshMessage = data.newCount > 0
            ? '发现 ' + data.newCount + ' 篇新内容，列表暂未重排，可点击“更新列表”查看。'
            : '发现新内容，列表暂未重排，可点击“更新列表”查看。';
          wbRender();
        }
      } else if (manual && ui.view === 'list') {
        ui.refreshMessage = '已是最新内容，暂时没有新增资讯。';
        wbRender();
      }
    } catch (err) {
      if (manual && ui.view === 'list' && err && err.status !== 401) {
        ui.refreshError = err.message || '检查更新失败，请稍后重试';
        wbRender();
      }
    }
  }

  function collectArticleIds(list) {
    const ids = new Set();
    if (!list || !Array.isArray(list.items)) return ids;
    for (const item of list.items) {
      if (!item) continue;
      if (typeof item.id === 'string' && item.id) ids.add(item.id);
      if (Array.isArray(item.sources)) {
        for (const source of item.sources) {
          if (source && typeof source.id === 'string' && source.id) ids.add(source.id);
        }
      }
    }
    return ids;
  }

  function extractRefreshReceipt(data) {
    if (!data) return null;
    const candidates = [
      data.refreshReceipt,
      data.receipt,
      data.refresh && data.refresh.receipt,
    ];
    for (const candidate of candidates) {
      if (candidate && typeof candidate === 'object') return candidate;
    }
    return null;
  }

  function clearRefreshPollTimer() {
    if (ui.refreshPollTimer) {
      clearTimeout(ui.refreshPollTimer);
      ui.refreshPollTimer = null;
    }
  }

  function clearRefreshTimers() {
    clearRefreshPollTimer();
    if (ui.refreshDeadlineTimer) {
      clearTimeout(ui.refreshDeadlineTimer);
      ui.refreshDeadlineTimer = null;
    }
  }

  function finishRefreshTimeout(token) {
    if (token !== ui.refreshPollToken || !ui.refreshPolling) return;
    ui.refreshPolling = false;
    clearRefreshTimers();
    ui.refreshRequestId = '';
    ui.refreshRequestedAt = '';
    ui.refreshBeforeIds = null;
    ui.refreshMessage = '';
    ui.refreshError = '刷新超时，仍保留当前列表。请稍后检查更新。';
    if (ui.view === 'list') wbRender();
    else toast(ui.refreshError, 'error');
  }

  function nextRefreshPollDelay() {
    const elapsed = Date.now() - ui.refreshPollStartedAt;
    if (elapsed < REFRESH_POLL_INTERVAL_MS) return Math.max(0, REFRESH_POLL_INTERVAL_MS - elapsed);
    const remainder = elapsed % REFRESH_POLL_INTERVAL_MS;
    return remainder === 0 ? REFRESH_POLL_INTERVAL_MS : (REFRESH_POLL_INTERVAL_MS - remainder);
  }

  function scheduleRefreshPoll(token, delay) {
    if (token !== ui.refreshPollToken || !ui.refreshPolling) return;
    clearRefreshPollTimer();
    const elapsed = Date.now() - ui.refreshPollStartedAt;
    const remaining = REFRESH_POLL_TIMEOUT_MS - elapsed;
    if (remaining <= 0) {
      finishRefreshTimeout(token);
      return;
    }
    ui.refreshPollTimer = setTimeout(function () {
      ui.refreshPollTimer = null;
      pollRefresh(token);
    }, Math.min(delay, remaining));
  }

  function receiptIsPartial(receipt) {
    const status = String(receipt && receipt.status || '').toLowerCase();
    const failedSources = Array.isArray(receipt && receipt.failedSources) ? receipt.failedSources : [];
    const errors = Array.isArray(receipt && receipt.errors) ? receipt.errors : [];
    return ['partial', 'failed', 'error'].includes(status) || failedSources.length > 0 || errors.length > 0;
  }

  async function completeManualRefresh(receipt, token) {
    if (token !== ui.refreshPollToken || !ui.refreshPolling) return;
    ui.refreshPolling = false;
    clearRefreshTimers();
    const beforeIds = ui.refreshBeforeIds || new Set();
    let data = null;
    let reloadError = '';
    try {
      data = await fetchListData();
    } catch (err) {
      reloadError = err && err.message ? err.message : '列表加载失败';
      if (err && err.status === 401) return;
    }
    if (data) {
      ui.list = data;
      ui.listLoaded = true;
      ui.listLoading = false;
      ui.listError = '';
      ui.lastKnownUpdatedAt = data.updatedAt || '';
      ui.updateInfo = null;
      updateSidebarBadge(-1);
    }
    const newIds = new Set();
    if (data) {
      const afterIds = collectArticleIds(data);
      afterIds.forEach(function (id) {
        if (!beforeIds.has(id)) newIds.add(id);
      });
    }
    if (!data && receipt && Array.isArray(receipt.newIds)) {
      receipt.newIds.forEach(function (id) {
        if (typeof id === 'string' && id && !beforeIds.has(id)) newIds.add(id);
      });
    }
    const partial = receiptIsPartial(receipt);
    const failedSources = [];
    if (receipt && Array.isArray(receipt.failedSources)) {
      for (const source of receipt.failedSources) {
        if (typeof source === 'string' && source && !failedSources.includes(source)) failedSources.push(source);
      }
    }
    if (receipt && Array.isArray(receipt.errors)) {
      for (const source of receipt.errors) {
        if (typeof source === 'string' && source && !failedSources.includes(source)) failedSources.push(source);
      }
    }
    let message;
    if (partial) {
      const detail = failedSources.slice(0, 3).join('、');
      message = '刷新完成，部分失败' + (detail ? '（' + detail + '）' : '')
        + '；' + (newIds.size > 0 ? '新增 ' + newIds.size + ' 篇内容。' : '无新增内容。');
    } else if (newIds.size > 0) {
      message = '刷新完成：新增 ' + newIds.size + ' 篇内容。';
    } else {
      message = '刷新完成：无新增内容。';
    }
    if (data && !newIds.size && receipt?.newIds?.length) message += ' 其他分类有更新，可清除筛选查看。';
    if (reloadError) message = '来源检查结束，列表重载失败，请重试。';
    ui.refreshRequestId = '';
    ui.refreshRequestedAt = '';
    ui.refreshBeforeIds = null;
    ui.refreshError = '';
    ui.refreshMessage = message;
    if (ui.view === 'list') wbRender();
    else toast(message, partial || reloadError ? 'error' : 'success');
  }

  async function pollRefresh(token) {
    if (token !== ui.refreshPollToken || !ui.refreshPolling) return;
    if (Date.now() - ui.refreshPollStartedAt >= REFRESH_POLL_TIMEOUT_MS) {
      finishRefreshTimeout(token);
      return;
    }
    const requestId = ui.refreshRequestId;
    const since = ui.lastKnownUpdatedAt || (ui.list && ui.list.updatedAt) || '';
    const params = [];
    if (since) params.push('since=' + encodeURIComponent(since));
    if (requestId) params.push('requestId=' + encodeURIComponent(requestId));
    let data;
    try {
      data = await api('/api/news/status' + (params.length ? '?' + params.join('&') : ''));
    } catch (err) {
      if (token !== ui.refreshPollToken || !ui.refreshPolling) return;
      if (err && err.status === 401) {
        ui.refreshPolling = false;
        clearRefreshTimers();
        return;
      }
      scheduleRefreshPoll(token, nextRefreshPollDelay());
      return;
    }
    if (token !== ui.refreshPollToken || !ui.refreshPolling) return;
    const receipt = extractRefreshReceipt(data);
    const matches = Boolean(receipt) && (
      (requestId && (receipt.requestId === requestId || receipt.id === requestId))
      || (!requestId && ui.refreshRequestedAt && receipt.requestedAt === ui.refreshRequestedAt)
    );
    if (matches) {
      await completeManualRefresh(receipt, token);
      return;
    }
    scheduleRefreshPoll(token, nextRefreshPollDelay());
  }

  async function requestRefresh() {
    if (ui.refreshBusy || ui.refreshPolling) return;
    const beforeIds = collectArticleIds(ui.list);
    ui.refreshBusy = true;
    ui.refreshError = '';
    ui.refreshMessage = '正在拉取最新资讯…';
    if (ui.view === 'list') wbRender();
    let data;
    try {
      data = await api('/api/news/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
      });
    } catch (err) {
      ui.refreshBusy = false;
      ui.refreshError = err && err.message ? err.message : '发起刷新失败，请稍后重试';
      if (ui.view === 'list') wbRender();
      else toast(ui.refreshError, 'error');
      return;
    }
    ui.refreshBusy = false;
    const requestId = String((data && (
      data.requestId
      || data.lastRefreshRequestId
      || (data.request && data.request.id)
      || (data.refresh && data.refresh.requestId)
    )) || '');
    const requestedAt = String((data && (data.requestedAt || data.lastRefreshRequestedAt)) || '');
    if (ui.list) {
      ui.list.lastRefreshRequestedAt = requestedAt;
      if (data && data.refresh) ui.list.refresh = data.refresh;
    }
    ui.refreshRequestId = requestId;
    ui.refreshRequestedAt = requestedAt;
    ui.refreshBeforeIds = beforeIds;
    ui.refreshPolling = Boolean(requestId || requestedAt);
    if (!ui.refreshPolling) {
      ui.refreshMessage = data && data.message
        ? data.message
        : '已开始拉取最新资讯，有新内容时会自动提示。';
      if (ui.view === 'list') wbRender();
      else toast(ui.refreshMessage, 'info');
      return;
    }
    ui.refreshMessage = '正在拉取最新资讯，完成后会自动更新列表…';
    ui.refreshPollStartedAt = Date.now();
    ui.refreshPollToken += 1;
    clearRefreshTimers();
    const token = ui.refreshPollToken;
    ui.refreshDeadlineTimer = setTimeout(function () {
      ui.refreshDeadlineTimer = null;
      finishRefreshTimeout(token);
    }, REFRESH_POLL_TIMEOUT_MS);
    if (ui.view === 'list') wbRender();
    else toast(ui.refreshMessage, 'info');
    scheduleRefreshPoll(token, REFRESH_POLL_INITIAL_MS);
  }

  function findListState(id) {
    if (!ui.list || !Array.isArray(ui.list.items)) return null;
    const item = ui.list.items.find(function (entry) { return entry && entry.id === id; });
    return item ? item.state : null;
  }

  function applyStateLocally(id, state) {
    if (ui.detail && ui.detailId === id && ui.detail.article) {
      ui.detail.article.state = state;
    }
    if (ui.list && Array.isArray(ui.list.items)) {
      ui.list.items.forEach(function (item) {
        if (item && item.id === id) item.state = state;
      });
    }
  }

  async function patchState(id, patch, options) {
    const opts = options || {};
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(id) + '/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(patch),
      });
      if (data && data.state) applyStateLocally(id, data.state);
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'notes') && ui.detailId === id) {
        ui.notesDraft = data.state.notes || '';
      }
      if (!opts.silent) wbRender();
      return data ? data.state : null;
    } catch (err) {
      if (!opts.silent) toast(err && err.message ? err.message : '保存失败，请稍后重试', 'error');
      throw err;
    }
  }

  function stopOverviewPoll() {
    if (ui.overviewPollTimer) {
      clearTimeout(ui.overviewPollTimer);
      ui.overviewPollTimer = null;
    }
    ui.overviewPollCount = 0;
  }

  function scheduleOverviewPoll(id) {
    stopOverviewPoll();
    if (!id || ui.view !== 'detail' || ui.detailId !== id) return;
    function step() {
      if (ui.view !== 'detail' || ui.detailId !== id) {
        stopOverviewPoll();
        return;
      }
      if (ui.overviewPollCount >= 20) {
        stopOverviewPoll();
        return;
      }
      ui.overviewPollCount += 1;
      api('/api/news/articles/' + encodeURIComponent(id) + '?fast=1').then(function (fresh) {
        if (ui.view !== 'detail' || ui.detailId !== id || !fresh) {
          stopOverviewPoll();
          return;
        }
        ui.detail = Object.assign({}, ui.detail || {}, {
          article: fresh.article || (ui.detail && ui.detail.article),
          ai: fresh.ai || (ui.detail && ui.detail.ai),
          configured: fresh.configured !== undefined ? fresh.configured : (ui.detail && ui.detail.configured),
          messages: Array.isArray(fresh.messages) ? fresh.messages : (ui.detail && ui.detail.messages),
        });
        const status = fresh.ai && fresh.ai.overviewStatus ? fresh.ai.overviewStatus : '';
        wbRender();
        if (status === 'queued' || status === 'running') {
          ui.overviewPollTimer = setTimeout(step, 3000);
        } else {
          stopOverviewPoll();
        }
      }).catch(function () {
        stopOverviewPoll();
      });
    }
    ui.overviewPollTimer = setTimeout(step, 3000);
  }

  async function loadDetail(id) {
    if (ui.detailId !== id) return;
    stopOverviewPoll();
    ui.enrichBusy=false;
    ui.detailLoading = true;
    ui.detailError = '';
    ui.detail = null;
    wbRender();
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(id) + '?fast=1');
      if (ui.detailId !== id || ui.view !== 'detail') return;
      ui.detail = data;
      ui.detailLoading = false;
      ui.detailError = '';
      ui.detailWarnings = Array.isArray(data.aiWarnings) ? data.aiWarnings : [];
      ui.notesDraft = data.article && data.article.state ? (data.article.state.notes || '') : '';
      ui.highlightText = '';
      ui.highlightNote = '';
      ui.chatDraft = '';
      ui.chatError = '';
      ui.analysisError = '';
      ui.valueBusy = false;
      ui.valueError = '';
      ui.bilingMode = data.ai && data.ai.translation ? 'compare' : 'original';
      wbRender();
      patchState(id, { read: true }, { silent: true }).catch(function () {});
      const status = data.ai && data.ai.overviewStatus ? data.ai.overviewStatus : (data.ai && data.ai.overview ? 'ready' : 'unavailable');
      if (data.configured && (status === 'queued' || status === 'running')) {
        scheduleOverviewPoll(id);
      }
    } catch (err) {
      if (ui.detailId !== id || ui.view !== 'detail') return;
      ui.detailLoading = false;
      if (err && err.status === 401) return;
      ui.detailError = err && err.message ? err.message : '文章加载失败，请稍后重试';
      wbRender();
    }
  }

  function detailHashId() {
    const hash = location.hash || '';
    const match = hash.match(/^#news\/([0-9a-f]{24})$/);
    return match ? match[1] : '';
  }

  function openDetail(id, options) {
    const opts = options || {};
    if (!/^[0-9a-f]{24}$/.test(String(id || ''))) return;
    if (ui.view === 'detail' && ui.detailId === id && (ui.detail || ui.detailLoading)) return;
    const root = getRoot();
    if (ui.view !== 'detail' && root) ui.listScrollTop = root.scrollTop;
    ui.view = 'detail';
    ui.detailId = id;
    ui.detail = null;
    ui.enrichBusy=false;
    ui.detailLoading = true;
    ui.detailError = '';
    ui.detailWarnings = [];
    ui.detailScrollTop = 0;
    ui.detailInitializedFor = '';
    ui.bilingMode = 'compare';
    ui.analysisBusy = false;
    ui.analysisError = '';
    ui.valueBusy = false;
    ui.valueError = '';
    ui.chatSending = false;
    ui.chatError = '';
    ui.chatDraft = '';
    ui.modal = null;
    const target = '#news/' + id;
    if (!opts.fromHash && location.hash !== target) {
      try {
        history.pushState({ newsDetail: id }, '', target);
      } catch (err) {
        location.hash = target;
      }
    }
    wbRender();
    loadDetail(id);
  }

  function showListInternal(options) {
    const opts = options || {};
    stopOverviewPoll();
    ui.view = 'list';
    ui.detailId = '';
    ui.detail = null;
    ui.detailLoading = false;
    ui.detailError = '';
    ui.modal = null;
    ui.analysisBusy = false;
    ui.chatSending = false;
    if (opts.updateHash !== false && location.hash !== '#news') {
      try {
        history.replaceState(null, '', '#news');
      } catch (err) {
        location.hash = '#news';
      }
    }
    wbRender();
    if (!ui.listLoaded && !ui.listLoading) loadList();
  }

  function backToList() {
    if (history.state && history.state.newsDetail === ui.detailId) {
      history.back();
    } else {
      showListInternal({ updateHash: true });
    }
  }

  function syncFromHash() {
    const hash = location.hash || '';
    if (hash === '#news' || hash === '') {
      if (hash === '#news' && ui.view !== 'list') showListInternal({ updateHash: false });
      return;
    }
    if (hash.indexOf('#news/') === 0) {
      const id = detailHashId();
      if (id) {
        if (ui.view !== 'detail' || ui.detailId !== id || (!ui.detail && !ui.detailLoading)) {
          openDetail(id, { fromHash: true });
        }
      } else if (ui.view !== 'list') {
        showListInternal({ updateHash: false });
      }
    }
  }

  function queueProgress() {
    if (ui.view !== 'detail' || !ui.detailId || !ui.detail || ui.detailLoading) return;
    const root = getRoot();
    if (!root || !root.querySelector('.news-detail')) return;
    const max = root.scrollHeight - root.clientHeight;
    const percent = max > 0 ? Math.max(0, Math.min(100, (root.scrollTop / max) * 100)) : 100;
    const value = Math.round(percent * 100) / 100;
    if (ui.detail.article && ui.detail.article.state) {
      ui.detail.article.state.progress = value;
    }
    if (ui.progressTimer) clearTimeout(ui.progressTimer);
    const id = ui.detailId;
    ui.progressTimer = setTimeout(function () {
      if (ui.view !== 'detail' || ui.detailId !== id) return;
      patchState(id, { progress: value }, { silent: true }).catch(function () {});
    }, 900);
  }

  function statusBarHtml() {
    const list = ui.list;
    const updatedAt = list && list.updatedAt ? formatDateTime(list.updatedAt) : '尚未更新';
    const todayCount = list && Number.isFinite(Number(list.todayCount)) ? Number(list.todayCount) : 0;
    const errors = list && Array.isArray(list.errors) ? list.errors : [];
    return '<section class="news-status card card-pad" aria-label="新闻状态">'
      + '<div class="news-status-row">'
      + '<div class="news-status-meta">'
      + '<span><strong>最近更新：</strong>' + escapeHtml(updatedAt) + '</span>'
      + '<span class="news-dot">·</span>'
      + '<span>今日新增 <strong>' + todayCount + '</strong> 篇</span>'
      + '</div>'
      + '<div class="news-status-actions">'
      + '<button type="button" class="btn primary small" data-news-action="refresh"' + (ui.refreshBusy || ui.refreshPolling ? ' disabled' : '') + '>'
      + (ui.refreshPolling ? '刷新中…' : (ui.refreshBusy ? '提交中…' : '手动刷新')) + '</button>'
      + '</div></div>'
      + (errors.length
        ? '<div class="news-source-warning" role="status">来源异常提示：' + escapeHtml(errors.join('、')) + '</div>'
        : '')
      + '<div class="news-status-note muted small">'
      + (ui.refreshPolling ? '刷新中，当前筛选会保留。' : '有新文章时，可点击更新列表。')
      + '</div>'
      + '</section>';
  }

  function controlsHtml() {
    const tabs = SORT_OPTIONS.map(function (option) {
      return '<button type="button" role="tab" class="news-tab' + (ui.sort === option.key ? ' active' : '')
        + '" aria-selected="' + (ui.sort === option.key ? 'true' : 'false')
        + '" data-news-action="sort" data-news-sort="' + option.key + '">' + option.label + '</button>';
    }).join('');
    const categories = CATEGORIES.map(function (category) {
      const value = category === '全部' ? 'all' : category;
      return '<button type="button" class="news-chip' + (ui.category === value ? ' active' : '')
        + '" data-news-action="category" data-news-category="' + escapeHtml(value) + '">' + escapeHtml(category) + '</button>';
    }).join('');
    const filters = FILTER_OPTIONS.map(function (option) {
      return '<button type="button" class="news-filter-btn' + (ui.filter === option.key ? ' active' : '')
        + '" data-news-action="filter" data-news-filter="' + option.key + '">' + option.label + '</button>';
    }).join('');
    return '<section class="news-controls">'
      + '<div class="news-tabs" role="tablist" aria-label="排序">' + tabs + '</div>'
      + '<div class="news-toolbar">'
      + '<div class="news-chips" aria-label="新闻主题">' + categories + '</div>'
      + '<form class="news-search" data-news-form="search" role="search">'
      + '<input type="search" id="news-search-input" name="q" value="' + escapeHtml(ui.q) + '" placeholder="搜索标题、摘要、来源…" aria-label="搜索新闻">'
      + '<button type="submit" class="btn small">搜索</button>'
      + (ui.q ? '<button type="button" class="btn small ghost" data-news-action="clear-search">清除</button>' : '')
      + '</form></div>'
      + '<div class="news-filters" role="group" aria-label="阅读状态筛选">' + filters + '</div>'
      + '</section>';
  }

  function cardBadgeHtml(item, state) {
    const parts = [];
    if (item.category) parts.push('<span class="badge badge-info">' + escapeHtml(item.category) + '</span>');
    if (item.channel) parts.push('<span class="badge badge-muted">' + escapeHtml(item.channel) + '</span>');
    if (Number.isFinite(Number(item.heat)) && Number(item.heat) >= 85) {
      parts.push('<span class="badge badge-warn">热点 ' + Math.round(Number(item.heat)) + '</span>');
    }
    if (state.read) parts.push('<span class="badge badge-muted">已读</span>');
    if (state.later) parts.push('<span class="badge badge-accent">稍后读</span>');
    if (state.favorite) parts.push('<span class="badge badge-success">已收藏</span>');
    if (state.archived) parts.push('<span class="badge badge-success">已存草稿</span>');
    return parts.join('');
  }

  function renderCard(item) {
    const state = item.state || {};
    const title = item.titleZh || item.title || '未命名新闻';
    const originalTitle = item.titleZh && item.title && item.titleZh !== item.title ? item.title : '';
    const summary = item.summary || (/^(?:Article URL:|[-.\s]*$)/.test(item.excerpt||'') ? '' : item.excerpt);
    const imageUrl = item.imageUrl && /^\/api\/news\/image\/[A-Za-z0-9._-]+\.jpg$/.test(item.imageUrl) ? item.imageUrl : '';
    const sources = Array.isArray(item.sources) ? item.sources : [];
    const otherSources = sources.filter(function (source) { return source && source.id !== item.id; });
    return '<article class="news-card' + (state.read ? ' is-read' : '') + '" data-news-action="open" data-news-id="' + escapeHtml(item.id) + '" tabindex="0" aria-label="打开新闻：' + escapeHtml(title) + '">'
      + '<div class="news-card-main">'
      + '<div class="news-card-text">'
      + '<div class="news-card-badges">' + cardBadgeHtml(item, state) + '</div>'
      + '<button type="button" class="news-card-title" data-news-action="open" data-news-id="' + escapeHtml(item.id) + '">' + escapeHtml(title) + '</button>'
      + (originalTitle ? '<div class="news-card-original muted small">' + escapeHtml(originalTitle) + '</div>' : '')
      + '<div class="news-card-meta"><span>' + escapeHtml(item.source || '未知来源') + '</span><span>·</span><time>' + escapeHtml(formatDateTime(item.publishedAt)) + '</time>'
      + (sources.length > 1 ? '<span class="news-source-count">共 ' + sources.length + ' 家来源</span>' : '')
      + '</div>'
      + (summary ? '<p class="news-card-summary">' + escapeHtml(summary) + '</p>' : '')
      + '</div>'
      + (imageUrl ? '<img class="news-card-thumb" src="' + escapeHtml(imageUrl) + '" alt="" loading="lazy">' : '')
      + '</div>'
      + '<div class="news-card-foot">'
      + '<div class="news-card-actions">'
      + '<button type="button" class="btn small ghost" data-news-action="toggle-later" data-news-id="' + escapeHtml(item.id) + '">' + (state.later ? '已稍后读' : '稍后阅读') + '</button>'
      + '<button type="button" class="btn small ghost" data-news-action="toggle-favorite" data-news-id="' + escapeHtml(item.id) + '">' + (state.favorite ? '已收藏' : '收藏') + '</button>'
      + '</div>'
      + (otherSources.length
        ? '<div class="news-card-sources muted small">同事件来源：' + otherSources.map(function (source) {
          return '<button type="button" class="news-source-link" data-news-action="open" data-news-id="' + escapeHtml(source.id) + '">' + escapeHtml(source.source || '来源') + '</button>';
        }).join('、') + '</div>'
        : '')
      + '</div>'
      + '</article>';
  }

  function renderList() {
    let content = '';
    if (ui.listError && !ui.list) {
      content = '<section class="card card-pad news-empty"><h2>新闻加载失败</h2><p class="news-error" role="alert">' + escapeHtml(ui.listError) + '</p>'
        + '<button type="button" class="btn primary" data-news-action="retry-list">重新加载</button></section>';
    } else if (!ui.list && ui.listLoading) {
      content = '<section class="card card-pad news-empty"><p class="muted">正在加载新闻…</p></section>';
    } else if (!ui.list) {
      content = '<section class="card card-pad news-empty"><p class="muted">正在准备新闻…</p></section>';
    } else if (ui.listError) {
      content = '<section class="card card-pad news-empty"><p class="news-error" role="alert">' + escapeHtml(ui.listError) + '</p>'
        + '<button type="button" class="btn primary" data-news-action="retry-list">重新加载</button></section>';
    } else if (!ui.list.items || !ui.list.items.length) {
      const offline = ui.list.available === false;
      content = '<section class="card card-pad news-empty"><h2>' + (offline ? '暂无可用新闻数据' : '暂无符合条件的新闻') + '</h2>'
        + '<p class="muted">' + (offline
          ? '新闻源暂时离线或尚未更新。可稍后点击“手动刷新”提交请求，或查看已收藏/已入知识库内容。'
          : '可以切换主题、清除搜索条件或稍后手动刷新。') + '</p>'
        + (ui.filter !== 'all' || ui.category !== 'all' || ui.q
          ? '<button type="button" class="btn" data-news-action="reset-filters">清除筛选</button>'
          : '')
        + '</section>';
    } else {
      content = '<div class="news-grid">' + ui.list.items.map(renderCard).join('') + '</div>';
    }
    const updateBanner = ui.updateInfo
      ? '<div class="news-update-banner" role="status"><span>检测到新闻更新'
        + (ui.updateInfo.newCount > 0 ? '（' + ui.updateInfo.newCount + ' 篇新内容）' : '')
        + '；阅读时不会自动重排当前列表。</span><button type="button" class="btn small primary" data-news-action="load-updates">更新列表</button></div>'
      : '';
    return '<div class="news-page">'
      + statusBarHtml()
      + controlsHtml()
      + (ui.refreshMessage ? '<div class="news-notice" role="status">' + escapeHtml(ui.refreshMessage) + '</div>' : '')
      + (ui.refreshError ? '<div class="news-error-box" role="alert">' + escapeHtml(ui.refreshError) + '</div>' : '')
      + updateBanner
      + content
      + '</div>';
  }

  function renderHighlighted(text, highlights) {
    const terms = Array.isArray(highlights)
      ? highlights.map(function (item) { return item && typeof item.text === 'string' ? item.text : ''; }).filter(Boolean)
        .sort(function (a, b) { return b.length - a.length; })
      : [];
    if (!terms.length) return escapeHtml(text);
    let remaining = String(text || '');
    let html = '';
    let guard = 0;
    while (remaining.length && guard < 2000) {
      guard += 1;
      let bestIndex = -1;
      let bestTerm = '';
      for (const term of terms) {
        const index = remaining.indexOf(term);
        if (index === -1) continue;
        if (bestIndex === -1 || index < bestIndex || (index === bestIndex && term.length > bestTerm.length)) {
          bestIndex = index;
          bestTerm = term;
        }
      }
      if (bestIndex === -1) {
        html += escapeHtml(remaining);
        break;
      }
      html += escapeHtml(remaining.slice(0, bestIndex));
      html += '<mark class="news-highlight">' + escapeHtml(bestTerm) + '</mark>';
      remaining = remaining.slice(bestIndex + bestTerm.length);
    }
    return html;
  }

  function renderBodyHtml(article, ai, state) {
    const body = String(article.body || '');
    const url = safeHttpUrl(article.url);
    if (!body.trim()) {
      return '<div class="news-empty-card"><p>未能获取完整正文，无法在站内展示。</p>'
        + (url
          ? '<a class="btn small primary" href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">查看原文</a>'
          : '<p class="muted small">原文链接不可用，可稍后重试或返回列表。</p>')
        + '</div>';
    }
    const translation = ai && typeof ai.translation === 'string' ? ai.translation.trim() : '';
    if (!translation) {
      const foreign = isProbablyForeign(body);
      return '<div class="news-body-single news-article-body news-body-text" data-news-body>'
        + renderMarkdown(renderHighlighted(body, state.highlights))
        + '</div>'
        + (foreign
          ? '<p class="muted small">外文正文译文暂不可用，可点击“补充摘要和翻译”稍后生成译文，或直接查看原文。</p>'
          : '');
    }
    const controls = '<div class="news-body-controls" role="group" aria-label="正文语言">'
      + '<button type="button" class="news-lang-btn' + (ui.bilingMode === 'compare' ? ' active' : '') + '" data-news-action="bilingual" data-mode="compare">中英对照</button>'
      + '<button type="button" class="news-lang-btn' + (ui.bilingMode === 'translation' ? ' active' : '') + '" data-news-action="bilingual" data-mode="translation">仅中文译文</button>'
      + '<button type="button" class="news-lang-btn' + (ui.bilingMode === 'original' ? ' active' : '') + '" data-news-action="bilingual" data-mode="original">仅原文</button>'
      + '</div>';
    if (ui.bilingMode === 'translation') {
      return controls + '<div class="news-body-single news-article-body news-body-text">' + renderMarkdown(translation) + '</div>';
    }
    if (ui.bilingMode === 'original') {
      return controls + '<div class="news-body-single news-article-body news-body-text" data-news-body>'
        + renderMarkdown(renderHighlighted(body, state.highlights)) + '</div>';
    }
    return controls + '<div class="news-bilingual">'
      + '<div class="news-bilingual-col"><h3>原文</h3><div class="news-article-body news-body-text" data-news-body>'
      + renderMarkdown(renderHighlighted(body, state.highlights)) + '</div></div>'
      + '<div class="news-bilingual-col"><h3>中文译文</h3><div class="news-article-body news-body-text">'
      + renderMarkdown(translation) + '</div></div>'
      + '</div>';
  }

  function renderChatHtml(detail) {
    const messages = Array.isArray(detail.messages) ? detail.messages : [];
    const configured = detail.configured !== false;
    const articleId = detail && detail.article && detail.article.id ? String(detail.article.id) : '';
    const md = window.wbMarkdown;
    let html = '<div class="news-chat-messages" role="log" aria-live="polite">';
    if (!messages.length && !ui.chatSending) {
      html += '<p class="muted small"></p>';
    }
    for (let idx = 0; idx < messages.length; idx += 1) {
      const message = messages[idx];
      const role = message && message.role === 'assistant' ? 'assistant' : 'user';
      const raw = message && message.content ? String(message.content) : '';
      if (role === 'assistant') {
        const key = articleId + ':' + idx;
        const isRaw = ui.rawChatKeys.has(key);
        const bodyHtml = isRaw
          ? '<div class="news-chat-content"><pre class="md-raw-source">' + escapeHtml(raw) + '</pre></div>'
          : '<div class="news-chat-content md-body">' + (md && typeof md.renderToHtml === 'function' ? md.renderToHtml(raw) : renderMarkdown(raw)) + '</div>';
        html += '<div class="news-chat-msg assistant" data-msg-idx="' + idx + '">'
          + '<div class="assistant-msg-head">'
          + '<div class="news-chat-role muted small">Hermes 助手</div>'
          + '<div class="assistant-msg-tools">'
          + '<button type="button" class="msg-tool-btn" data-news-action="chat-toggle-raw" data-msg-idx="' + idx + '" title="切换 Markdown 原文与预览">' + (isRaw ? '预览' : '原文') + '</button>'
          + '<button type="button" class="msg-tool-btn" data-news-action="chat-copy" data-msg-idx="' + idx + '" title="复制回复原文">复制</button>'
          + '</div></div>'
          + bodyHtml
          + '</div>';
      } else {
        html += '<div class="news-chat-msg user">'
          + '<div class="news-chat-role muted small">我</div>'
          + '<div class="news-chat-content">' + escapeHtml(raw) + '</div>'
          + '</div>';
      }
    }
    if (ui.chatSending) {
      html += '<div class="news-chat-msg assistant pending"><div class="news-chat-role muted small">Hermes 助手</div><div class="news-chat-content">正在思考…</div></div>';
    }
    html += '</div>';
    if (ui.chatError) html += '<div class="news-error-box" role="alert">' + escapeHtml(ui.chatError) + '</div>';
    if (!configured) {
      html += '<p class="muted small">助手暂时不可用，已有文章会话仍会保留；恢复后可继续提问。</p>';
    }
    html += '<form class="news-chat-form" data-news-form="chat">'
      + '<textarea id="news-chat-input" name="message" rows="2" maxlength="' + MAX_CHAT_MESSAGE_CHARS + '" placeholder="围绕本文提问…" aria-label="围绕本文提问"'
      + (ui.chatSending ? ' disabled' : '') + '>' + escapeHtml(ui.chatDraft) + '</textarea>'
      + '<button type="submit" class="btn primary small"' + (ui.chatSending || !configured ? ' disabled' : '') + '>'
      + (ui.chatSending ? '发送中…' : '发送') + '</button>'
      + '</form>';
    return html;
  }

  function detailMetaHtml(article, ai, state) {
    const tags = Array.from(new Set([
      ...(Array.isArray(article.tags) ? article.tags : []),
      ...(Array.isArray(state.aiTags) ? state.aiTags : []),
    ]));
    const projects = getProjectOptions();
    const projectValue = state.projectId || '';
    let projectHtml = '';
    if (projects.length) {
      projectHtml = '<label class="news-project-field"><span class="muted small">关联项目</span>'
        + '<select data-news-change="project" aria-label="关联项目"><option value="">不关联项目</option>'
        + projects.map(function (p) {
          return '<option value="' + escapeHtml(p.id) + '"' + (p.id === projectValue ? ' selected' : '') + '>' + escapeHtml(p.name) + '</option>';
        }).join('')
        + '</select></label>';
    } else {
      projectHtml = '<div class="muted small"></div>';
    }
    return '<div class="news-detail-meta">'
      + '<span>' + escapeHtml(article.source || '未知来源') + '</span>'
      + '<span>·</span><time>' + escapeHtml(formatDateTime(article.publishedAt)) + '</time>'
      + (article.category ? '<span class="badge badge-info">' + escapeHtml(article.category) + '</span>' : '')
      + (article.channel ? '<span class="badge badge-muted">' + escapeHtml(article.channel) + '</span>' : '')
      + (Number(article.heat)>0 ? '<span class="badge badge-warn">热度 ' + Math.round(Number(article.heat)) + '</span>' : '')
      + '<span class="badge badge-muted">已读 ' + Math.round(Number(state.progress) || 0) + '%</span>'
      + '</div>'
      + '<div class="news-tags">' + (tags.length
        ? tags.map(function (tag) { return '<span class="news-tag">' + escapeHtml(tag) + '</span>'; }).join('')
        : '<span class="muted small">暂无主题标签</span>') + '</div>'
      + projectHtml;
  }

  function renderModalHtml() {
    const modal = ui.modal;
    if (!modal || modal.type !== 'vault') return '';
    const projects = Array.isArray(modal.projects) ? modal.projects : [];
    const projectId = modal.projectId || '';
    let inner = '';
    if (modal.loading) {
      inner = '<p class="muted">正在生成笔记草稿…</p>';
    } else {
      inner = '<label class="news-modal-draft-label" for="news-modal-draft">笔记草稿（可检查或微调）</label>'
        + '<textarea id="news-modal-draft" rows="12" maxlength="200000">' + escapeHtml(modal.draft || '') + '</textarea>'
        + '<label class="news-modal-project" for="news-modal-project-select"><span>关联项目</span>'
        + '<select id="news-modal-project-select" data-news-change="modal-project"><option value="">不关联项目</option>'
        + projects.map(function (p) {
          return '<option value="' + escapeHtml(p.id) + '"' + (p.id === projectId ? ' selected' : '') + '>' + escapeHtml(p.name) + '</option>';
        }).join('')
        + '</select></label>'
        + (projects.length ? '' : '<p class="muted small">可以不关联项目，直接保存。</p>')
        + (modal.error ? '<div class="news-error-box" role="alert">' + escapeHtml(modal.error) + '</div>' : '')
        + '<div class="news-modal-actions">'
        + '<button type="button" class="btn" data-news-action="close-modal">取消</button>'
        + '<button type="button" class="btn primary" data-news-action="confirm-vault"' + (modal.saving ? ' disabled' : '') + '>'
        + (modal.saving ? '正在写入…' : '确认存入') + '</button>'
        + '</div>';
    }
    return '<div class="news-modal-backdrop" data-news-action="close-modal-backdrop">'
      + '<div class="news-modal" role="dialog" aria-modal="true" aria-labelledby="news-modal-title" tabindex="-1">'
      + '<div class="news-modal-head"><h2 id="news-modal-title">存入知识库草稿</h2>'
      + '<button type="button" class="btn small ghost" data-news-action="close-modal">关闭</button></div>'
      + '<div class="news-notice">当前保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库。确认后建立主题链接。</div>'
      + inner
      + '</div></div>';
  }

  function renderDetail() {
    if (ui.detailLoading) {
      return '<div class="news-detail"><div class="news-detail-top">'
        + '<button type="button" class="btn small" data-news-action="back">← 返回新闻列表</button></div>'
        + '<section class="card card-pad news-empty"><p class="muted">正在加载文章，并自动补齐缺失的摘要与译文…</p></section>'
        + '</div>';
    }
    if (ui.detailError || !ui.detail) {
      return '<div class="news-detail"><div class="news-detail-top">'
        + '<button type="button" class="btn small" data-news-action="back">← 返回新闻列表</button></div>'
        + '<section class="card card-pad news-empty"><h2>文章加载失败</h2>'
        + '<p class="news-error" role="alert">' + escapeHtml(ui.detailError || '文章不存在或已过期') + '</p>'
        + '<button type="button" class="btn primary" data-news-action="retry-detail">重新加载</button></section></div>';
    }
    const detail = ui.detail;
    const article = detail.article || {};
    const state = article.state || {};
    const ai = detail.ai || {};
    const title = ai.titleZh || article.titleZh || article.title || '未命名新闻';
    const originalTitle = (ai.titleZh || article.titleZh) && article.title && (ai.titleZh || article.titleZh) !== article.title ? article.title : '';
    const url = safeHttpUrl(article.url);
    const warnings = ui.detailWarnings || [];
    const archivedNotice = state.archived
      ? '<div class="news-success-note">已存草稿：当前保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库。' + (state.vaultPath ? '（' + escapeHtml(state.vaultPath) + '）' : '') + '</div>'
      : '';
    const warningHtml = warnings.length
      ? '<div class="news-warning" role="status">部分 AI 内容暂未补齐：' + escapeHtml(warnings.join('；')) + '，可稍后重试或查看原文。</div>'
      : '';
    const actionButtons = '<div class="news-detail-actions">'
      + (url
        ? '<a class="btn primary small" href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">查看原文</a>'
        : '<span class="news-disabled-note">原文链接不可用，可查看已保存正文</span>')
      + '<button type="button" class="btn small" data-news-action="toggle-favorite">' + (state.favorite ? '已收藏' : '收藏') + '</button>'
      + '<button type="button" class="btn small" data-news-action="toggle-later">' + (state.later ? '已稍后读' : '稍后阅读') + '</button>'
      + '<button type="button" class="btn small" data-news-action="open-vault">' + (state.archived ? '查看已存草稿' : '存入 Obsidian') + '</button>'
      + '</div>';

    const highlights = Array.isArray(state.highlights) ? state.highlights : [];
    const highlightItems = highlights.map(function (item) {
      return '<li class="news-highlight-item"><div class="news-highlight-text">' + escapeHtml(item.text) + '</div>'
        + (item.note ? '<div class="muted small">批注：' + escapeHtml(item.note) + '</div>' : '')
        + '<button type="button" class="btn small ghost" data-news-action="delete-highlight" data-highlight-id="' + escapeHtml(item.id) + '">删除摘录</button></li>';
    }).join('');

    const header = '<article class="news-detail-card card card-pad">'
      + '<div class="news-detail-badges">'
      + (state.archived ? '<span class="badge badge-success">已存草稿</span>' : '')
      + (state.favorite ? '<span class="badge badge-success">已收藏</span>' : '')
      + (state.later ? '<span class="badge badge-accent">稍后阅读</span>' : '')
      + '</div>'
      + '<h1 class="news-detail-title">' + escapeHtml(title) + '</h1>'
      + (originalTitle ? '<div class="news-detail-original muted">' + escapeHtml(originalTitle) + '</div>' : '')
      + detailMetaHtml(article, ai, state)
      + actionButtons
      + archivedNotice
      + warningHtml
      + '</article>';

    const overviewStatus = ai.overviewStatus || (ai.overview ? 'ready' : 'unavailable');
    const overviewReady = overviewStatus === 'ready' && Boolean(ai.overview);
    let overviewBadge = '';
    if (!overviewReady) {
      if (overviewStatus === 'queued' || overviewStatus === 'running') {
        overviewBadge = '<span class="badge badge-accent">整理中</span>';
      } else if (overviewStatus === 'failed') {
        overviewBadge = '<span class="badge badge-warn">未生成</span>';
      }
    }
    const fallbackSummaryHtml = !overviewReady && ai.summary
      ? '<div class="news-overview-fallback"><div class="news-overview-fallback-label">原文导语</div><p class="news-summary">' + escapeHtml(ai.summary) + '</p></div>'
      : '';
    const overviewBodyHtml = overviewReady
      ? '<div class="news-overview news-body-text" data-news-overview>' + renderMarkdown(ai.overview) + '</div>'
      : (overviewStatus === 'queued' || overviewStatus === 'running')
        ? '<div class="news-overview-pending" role="status">正在为你整理这篇文章的要点，稍候片刻会自动显示。</div>' + fallbackSummaryHtml
        : overviewStatus === 'failed'
          ? '<div class="news-overview-pending" role="status">暂时没能整理出完整要点，你可以点右上角“重新生成”，或直接看原文。</div>' + fallbackSummaryHtml
          : '<div class="news-overview-pending" role="status">暂时还没有 AI 概述，你可以点右上角“生成概述”，或直接查看原文。</div>' + fallbackSummaryHtml;
    const overviewNoticeText = ai.overviewNotice || '以上内容由 AI 根据已抓取资料整理，关键信息请以原文为准。';
    const overviewSection = '<section class="card card-pad news-section news-overview-section" data-overview-status="' + escapeHtml(overviewStatus) + '">'
      + '<div class="news-section-head"><h2>AI 概述</h2>'
      + overviewBadge
      + '<button type="button" class="btn small ghost" data-news-action="enrich"' + (ui.enrichBusy ? ' disabled' : '') + '>'
      + (ui.enrichBusy ? '生成中…' : (overviewReady || overviewStatus === 'failed' ? '重新生成' : '生成概述')) + '</button></div>'
      + overviewBodyHtml
      + '<div class="news-overview-note">' + escapeHtml(overviewNoticeText) + '</div>'
      + '</section>';

    const tags = Array.from(new Set([
      ...(Array.isArray(article.tags) ? article.tags : []),
      ...(Array.isArray(state.aiTags) ? state.aiTags : []),
    ]));
    const tagsSection = '<section class="card card-pad news-section">'
      + '<div class="news-section-head"><h2>主题标签</h2>'
      + '<button type="button" class="btn small ghost" data-news-action="generate-tags"' + (ui.tagsBusy ? ' disabled' : '') + '>'
      + (ui.tagsBusy ? '生成中…' : 'AI 生成标签') + '</button></div>'
      + (tags.length
        ? '<div class="news-tags">' + tags.map(function (tag) { return '<span class="news-tag">' + escapeHtml(tag) + '</span>'; }).join('') + '</div>'
        : '<p class="muted small">暂无主题标签，可点击“AI 生成标签”。</p>')
      + '</section>';

    const notesSection = '<section class="card card-pad news-section">'
      + '<div class="news-section-head"><h2>摘录与批注</h2>'
      + '<button type="button" class="btn small" data-news-action="capture-selection">摘录选中文本</button></div>'
      + '<form class="news-form" data-news-form="notes">'
      + '<label class="news-field-label" for="news-notes-input">个人批注</label>'
      + '<textarea id="news-notes-input" name="notes" rows="4" maxlength="20000" placeholder="记录个人批注、思考或待跟进事项…">' + escapeHtml(ui.notesDraft) + '</textarea>'
      + '<div class="news-form-actions"><button type="submit" class="btn small primary">保存笔记</button></div>'
      + '</form>'
      + '<form class="news-form news-highlight-form" data-news-form="highlight">'
      + '<label class="news-field-label" for="news-highlight-text">摘录正文</label>'
      + '<textarea id="news-highlight-text" name="text" rows="2" maxlength="2000" placeholder="在正文中选中文字后点击“摘录选中文本”，或在此输入摘录…">' + escapeHtml(ui.highlightText) + '</textarea>'
      + '<label class="news-field-label" for="news-highlight-note">摘录批注（可选）</label>'
      + '<input type="text" id="news-highlight-note" name="note" maxlength="2000" placeholder="补充这条摘录的要点…" value="' + escapeHtml(ui.highlightNote) + '">'
      + '<div class="news-form-actions"><button type="submit" class="btn small">添加摘录</button></div>'
      + '</form>'
      + (highlights.length ? '<ul class="news-highlight-list">' + highlightItems + '</ul>' : '<p class="muted small">暂无摘录，可在正文划线或输入摘录保存。</p>')
      + '</section>';

    const valueLevelLabel = ai.value
      ? ({ high: '高', medium: '中', low: '低' }[ai.value.level] || ai.value.level)
      : '';
    const vaultSection = '<section class="card card-pad news-section news-vault-section">'
      + '<div class="news-section-head"><h2>知识归档</h2>'
      + (state.archived ? '<span class="badge badge-success">已存草稿</span>' : '') + '</div>'
      + (state.archived ? '<div class="news-success-note">已存草稿：当前保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库。</div>' : '')
      + '<p class="muted small">收藏不会自动入库。确认草稿后，笔记和主题链接保存在工作台本地草稿目录。</p>'
      + '<div class="news-value-box">'
      + (ai.value
        ? '<div class="news-value-result"><strong>长期知识价值：' + escapeHtml(valueLevelLabel) + '</strong><p>' + escapeHtml(ai.value.reason) + '</p></div>'
        : '<p class="muted small">可让 AI 评估本文的长期知识价值。</p>')
      + (ui.valueError ? '<div class="news-error-box" role="alert">' + escapeHtml(ui.valueError) + '</div>' : '')
      + '<button type="button" class="btn small ghost" data-news-action="evaluate-value"' + (ui.valueBusy ? ' disabled' : '') + '>'
      + (ui.valueBusy ? '评估中…' : (ai.value ? '重新评估知识价值' : 'AI 评估知识价值')) + '</button>'
      + '</div>'
      + '<div class="news-section-actions"><button type="button" class="btn small" data-news-action="open-vault">'
      + (state.archived ? '查看或更新草稿' : '存入 Obsidian') + '</button></div>'
      + '</section>';

    const chatSection = '<section class="card card-pad news-section news-chat-section">'
      + '<div class="news-section-head"><h2>围绕本文提问</h2><span class="badge badge-muted">当前文章</span></div>'
      + '<p class="muted small">可以问我文章的背景、要点或疑问。</p>'
      + renderChatHtml(detail)
      + '</section>';

    return '<div class="news-detail">'
      + '<div class="news-detail-top"><button type="button" class="btn small" data-news-action="back">← 返回新闻列表</button>'
      + '<span class="muted small">新闻详情</span></div>'
      + header + overviewSection + tagsSection + notesSection + vaultSection + chatSection
      + renderModalHtml()
      + '</div>';
  }

  function render() {
    return ui.view === 'detail' ? renderDetail() : renderList();
  }

  function afterRender(root) {
    if (!root) return;
    const chat=root.querySelector('.news-chat-section');
    if(chat){document.getElementById('assistant').append(chat);const list=chat.querySelector('.news-chat-messages');if(list)list.scrollTop=list.scrollHeight;}
    if (ui.view === 'list') {
      root.onscroll = function () {
        if (ui.view === 'list') ui.listScrollTop = root.scrollTop;
      };
      root.scrollTop = ui.listScrollTop;
      if (!ui.listLoaded && !ui.listLoading) loadList();
    } else if (ui.view === 'detail') {
      root.onscroll = function () {
        if (ui.view !== 'detail' || !root.querySelector('.news-detail')) return;
        ui.detailScrollTop = root.scrollTop;
        queueProgress();
      };
      if (ui.detail && !ui.detailLoading) {
        const id = ui.detailId;
        if (ui.detailInitializedFor !== id) {
          const progress = ui.detail.article && ui.detail.article.state ? Number(ui.detail.article.state.progress) || 0 : 0;
          const max = Math.max(0, root.scrollHeight - root.clientHeight);
          const target = progress > 0 && progress < 100 ? (progress / 100) * max : 0;
          root.scrollTop = target;
          ui.detailScrollTop = target;
          ui.detailInitializedFor = id;
        } else {
          root.scrollTop = ui.detailScrollTop;
        }
      }
    }
  }

  function onHashChange() {
    syncFromHash();
  }

  function currentDetailState() {
    return ui.detail && ui.detail.article ? ui.detail.article.state : null;
  }

  async function toggleArticleFlag(id, field, label) {
    let state = ui.detail && ui.detailId === id ? currentDetailState() : findListState(id);
    if (!state) {
      try {
        const data = await api('/api/news/articles/' + encodeURIComponent(id) + '?fast=1');
        state = data.article.state;
        if (ui.detail && ui.detailId === id) ui.detail = data;
      } catch (err) {
        toast(err && err.message ? err.message : '操作失败，请稍后重试', 'error');
        return;
      }
    }
    const next = !Boolean(state[field]);
    try {
      await patchState(id, { [field]: next });
      toast(next ? (label === 'favorite' ? '已收藏' : '已加入稍后阅读') : (label === 'favorite' ? '已取消收藏' : '已移出稍后阅读'), 'success');
    } catch (err) {
      /* patchState 已经提示错误 */
    }
  }

  async function openVaultModal(articleId) {
    if (!articleId) return;
    const existing = ui.modal;
    if (existing && existing.loading) return;
    ui.modal = {
      type: 'vault',
      articleId,
      draft: '',
      projects: getProjectOptions(),
      projectId: ui.detail && ui.detail.article && ui.detail.article.state ? (ui.detail.article.state.projectId || '') : '',
      notice: '当前保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库',
      error: '',
      loading: true,
      saving: false,
    };
    wbRender();
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(articleId) + '/vault/draft');
      if (!ui.modal || ui.modal.articleId !== articleId) return;
      ui.modal = {
        type: 'vault',
        articleId,
        draft: (data.draft || '').replace(/^---\n[\s\S]*?\n---\n+/,''),
        projects: Array.isArray(data.projects) ? data.projects : [],
        projectId: data.projectId || '',
        notice: data.notice || '当前保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库',
        error: '',
        loading: false,
        saving: false,
      };
      wbRender();
    } catch (err) {
      if (!ui.modal || ui.modal.articleId !== articleId) return;
      ui.modal.error = err && err.message ? err.message : '生成草稿失败，请稍后重试';
      ui.modal.loading = false;
      wbRender();
    }
  }

  function closeModal() {
    if (!ui.modal) return;
    ui.modal = null;
    wbRender();
  }

  async function confirmVault() {
    const modal = ui.modal;
    if (!modal || modal.type !== 'vault' || modal.loading || modal.saving) return;
    const draftEl = document.getElementById('news-modal-draft');
    if (draftEl) modal.draft = draftEl.value;
    modal.saving = true;
    modal.error = '';
    wbRender();
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(modal.articleId) + '/vault/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ confirmed: true, draft: modal.draft, projectId: modal.projectId || '' }),
      });
      if (data && data.state) applyStateLocally(modal.articleId, data.state);
      ui.modal = null;
      toast('已存入本地草稿目录', 'success');
      wbRender();
    } catch (err) {
      if (ui.modal) {
        ui.modal.saving = false;
        ui.modal.error = err && err.message ? err.message : '写入笔记目录失败，请稍后重试';
        wbRender();
      }
    }
  }

  async function retryEnrich(force) {
    if (ui.enrichBusy || !ui.detailId) return;
    stopOverviewPoll();
    const id = ui.detailId;
    ui.enrichBusy = true;
    wbRender();
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(id) + '/enrich', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(force ? { force: true } : {}),
      });
      if (ui.detailId !== id) return;
      ui.enrichBusy = false;
      ui.detail = Object.assign({}, ui.detail, {
        article: data.article || ui.detail.article,
        ai: data.ai || ui.detail.ai,
        configured: data.configured !== undefined ? data.configured : ui.detail.configured,
        messages: Array.isArray(data.messages) ? data.messages : ui.detail.messages,
      });
      ui.detailWarnings = Array.isArray(data.warnings) ? data.warnings : (Array.isArray(data.aiWarnings) ? data.aiWarnings : []);
      ui.bilingMode=ui.detail.ai.translation?'compare':'original';
      wbRender();
    } catch (err) {
      if (ui.detailId !== id) return;
      ui.enrichBusy = false;
      toast(err && err.message ? err.message : '补齐失败，请稍后重试', 'error');
      wbRender();
    }
  }

  async function runAnalysis() {
    if (ui.analysisBusy || !ui.detailId) return;
    const id = ui.detailId;
    ui.analysisBusy = true;
    ui.analysisError = '';
    wbRender();
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(id) + '/analysis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
      });
      if (ui.detailId !== id) return;
      ui.analysisBusy = false;
      if (ui.detail && ui.detail.ai) ui.detail.ai.analysis = data.analysis || '';
      wbRender();
    } catch (err) {
      if (ui.detailId !== id) return;
      ui.analysisBusy = false;
      ui.analysisError = err && err.status === 503
        ? '助手暂时不可用，无法生成深度分析。'
        : (err && err.message ? err.message : '分析失败，请稍后重试');
      wbRender();
    }
  }

  async function generateTags() {
    if (ui.tagsBusy || !ui.detailId) return;
    const id = ui.detailId;
    ui.tagsBusy = true;
    wbRender();
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(id) + '/tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
      });
      if (ui.detailId !== id) return;
      ui.tagsBusy = false;
      if (data && data.state) applyStateLocally(id, data.state);
      if (ui.detail && ui.detail.ai && data && Array.isArray(data.tags)) ui.detail.ai.tags = data.tags;
      toast('主题标签已更新', 'success');
      wbRender();
    } catch (err) {
      if (ui.detailId !== id) return;
      ui.tagsBusy = false;
      toast(err && err.status === 503 ? '助手暂时不可用，无法生成主题标签。' : (err && err.message ? err.message : '生成标签失败'), 'error');
      wbRender();
    }
  }

  async function saveNotes() {
    if (!ui.detailId) return;
    const id = ui.detailId;
    const input = document.getElementById('news-notes-input');
    const notes = input ? input.value : ui.notesDraft;
    ui.notesDraft = notes;
    try {
      await patchState(id, { notes }, { silent: true });
      toast('笔记已保存', 'success');
      wbRender();
    } catch (err) {
      /* patchState 已提示 */
    }
  }

  async function evaluateValue() {
    if (ui.valueBusy || !ui.detailId) return;
    const id = ui.detailId;
    ui.valueBusy = true;
    ui.valueError = '';
    wbRender();
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(id) + '/value', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
      });
      if (ui.detailId !== id) return;
      ui.valueBusy = false;
      if (ui.detail && ui.detail.ai) {
        ui.detail.ai.value = data.value || null;
        ui.detail.ai.valueSource = data.value ? 'cache' : '';
      }
      wbRender();
    } catch (err) {
      if (ui.detailId !== id) return;
      ui.valueBusy = false;
      ui.valueError = err && err.status === 503
        ? '助手暂时不可用，无法评估知识价值。'
        : (err && err.message ? err.message : '评估失败，请稍后重试');
      wbRender();
    }
  }

  async function addHighlight() {
    if (!ui.detailId) return;
    const id = ui.detailId;
    const textEl = document.getElementById('news-highlight-text');
    const noteEl = document.getElementById('news-highlight-note');
    const text = String(textEl ? textEl.value : ui.highlightText || '').trim();
    const note = String(noteEl ? noteEl.value : ui.highlightNote || '').trim();
    if (!text) {
      toast('请先在正文中选中文字，或输入要摘录的文字。', 'info');
      return;
    }
    if (text.length > 2000 || note.length > 2000) {
      toast('摘录和批注各最多 2000 个字符。', 'error');
      return;
    }
    try {
      await patchState(id, { addHighlight: { text, note } }, { silent: true });
      ui.highlightText = '';
      ui.highlightNote = '';
      toast('摘录已添加', 'success');
      wbRender();
    } catch (err) {
      /* patchState 已提示 */
    }
  }

  async function deleteHighlight(highlightId) {
    if (!ui.detailId || !highlightId) return;
    try {
      await patchState(ui.detailId, { deleteHighlightId: highlightId }, { silent: true });
      toast('摘录已删除', 'success');
      wbRender();
    } catch (err) {
      /* patchState 已提示 */
    }
  }

  async function sendChat(message) {
    if (ui.chatSending || !ui.detailId) return;
    const text = String(message || '').trim();
    if (!text) {
      toast('请输入要围绕本文提问的问题。', 'info');
      return;
    }
    if (text.length > MAX_CHAT_MESSAGE_CHARS) {
      ui.chatError = '问题最多 ' + MAX_CHAT_MESSAGE_CHARS + ' 个字符。';
      wbRender();
      return;
    }
    const id = ui.detailId;
    ui.chatSending = true;
    ui.chatError = '';
    ui.chatDraft = text;
    wbRender();
    try {
      const data = await api('/api/news/articles/' + encodeURIComponent(id) + '/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ message: text }),
      });
      if (ui.detailId !== id || !ui.detail) return;
      ui.detail.messages = Array.isArray(data.messages) ? data.messages : ui.detail.messages;
      if (data && typeof data.configured === 'boolean') ui.detail.configured = data.configured;
      ui.chatSending = false;
      ui.chatDraft = '';
      ui.chatError = '';
      wbRender();
    } catch (err) {
      if (ui.detailId !== id) return;
      ui.chatSending = false;
      if (err && err.status === 503) {
        ui.chatError = '助手暂时不可用，草稿已保留。';
      } else {
        ui.chatError = '发送失败：' + (err && err.message ? err.message : '请稍后重试') + '（草稿已保留）';
      }
      wbRender();
    }
  }

  function captureSelection() {
    const selection = window.getSelection ? window.getSelection() : null;
    let text = selection ? String(selection).trim() : '';
    if (!text) {
      toast('请先在正文中选中要摘录的文字。', 'info');
      return;
    }
    const bodyEl = selection?.anchorNode?.parentElement?.closest('.news-article-body, .news-overview');if(!bodyEl){toast('请先在概述或正文中选中文字。','info');return;}
    if (bodyEl && selection && selection.anchorNode) {
      const anchor = selection.anchorNode.nodeType === 1 ? selection.anchorNode : selection.anchorNode.parentNode;
      if (anchor && !bodyEl.contains(anchor)) {
        toast('请只在正文区域中选择要摘录的文字。', 'info');
        return;
      }
    }
    if (text.length > 2000) text = text.slice(0, 2000);
    ui.highlightText = text;
    const textarea = document.getElementById('news-highlight-text');
    if (textarea) {
      textarea.value = text;
      textarea.focus();
    } else {
      wbRender();
    }
    toast('已填入选中文字，可补充批注后添加摘录。', 'success');
  }

  async function changeProject(projectId) {
    if (!ui.detailId || !ui.detail) return;
    const id = ui.detailId;
    try {
      await patchState(id, { projectId: projectId || '' }, { silent: true });
      toast(projectId ? '已关联项目' : '已取消项目关联', 'success');
      wbRender();
    } catch (err) {
      toast(err && err.message ? err.message : '关联项目失败', 'error');
      wbRender();
    }
  }

  function resetFilters() {
    ui.sort = 'recommended';
    ui.category = 'all';
    ui.filter = 'all';
    ui.q = '';
    ui.listScrollTop = 0;
    wbRender();
    loadList();
  }

  async function handleAction(el, event) {
    const action = el.dataset.newsAction;
    if (!action) return;
    if (action === 'open') {
      openDetail(el.dataset.newsId);
      return;
    }
    if (action === 'sort') {
      ui.sort = el.dataset.newsSort || 'recommended';
      ui.listScrollTop = 0;
      loadList();
      return;
    }
    if (action === 'category') {
      ui.category = el.dataset.newsCategory || 'all';
      ui.listScrollTop = 0;
      loadList();
      return;
    }
    if (action === 'filter') {
      ui.filter = el.dataset.newsFilter || 'all';
      ui.listScrollTop = 0;
      loadList();
      return;
    }
    if (action === 'clear-search') {
      ui.q = '';
      ui.listScrollTop = 0;
      loadList();
      return;
    }
    if (action === 'reset-filters') {
      resetFilters();
      return;
    }
    if (action === 'refresh') {
      await requestRefresh();
      return;
    }
    if (action === 'load-updates') {
      ui.updateInfo = null;
      updateSidebarBadge(-1);
      ui.listScrollTop = 0;
      loadList();
      return;
    }
    if (action === 'retry-list') {
      loadList();
      return;
    }
    if (action === 'back') {
      backToList();
      return;
    }
    if (action === 'retry-detail') {
      if (ui.detailId) {
        ui.detail = null;
        ui.detailError = '';
        loadDetail(ui.detailId);
      }
      return;
    }
    if (action === 'toggle-favorite') {
      const id = el.dataset.newsId || ui.detailId;
      if (id) await toggleArticleFlag(id, 'favorite', 'favorite');
      return;
    }
    if (action === 'toggle-later') {
      const id = el.dataset.newsId || ui.detailId;
      if (id) await toggleArticleFlag(id, 'later', 'later');
      return;
    }
    if (action === 'bilingual') {
      ui.bilingMode = el.dataset.mode === 'translation' || el.dataset.mode === 'original' ? el.dataset.mode : 'compare';
      wbRender();
      return;
    }
    if (action === 'enrich') {
      await retryEnrich(true);
      return;
    }
    if (action === 'analysis') {
      await runAnalysis();
      return;
    }
    if (action === 'generate-tags') {
      await generateTags();
      return;
    }
    if (action === 'evaluate-value') {
      await evaluateValue();
      return;
    }
    if (action === 'capture-selection') {
      captureSelection();
      return;
    }
    if (action === 'delete-highlight') {
      await deleteHighlight(el.dataset.highlightId);
      return;
    }
    if (action === 'open-vault') {
      const id = ui.detailId || el.dataset.newsId;
      await openVaultModal(id);
      return;
    }
    if (action === 'close-modal') {
      closeModal();
      return;
    }
    if (action === 'close-modal-backdrop') {
      if (event && event.target === el) closeModal();
      return;
    }
    if (action === 'chat-toggle-raw') {
      const idx = Number(el.dataset.msgIdx);
      const messages = ui.detail && Array.isArray(ui.detail.messages) ? ui.detail.messages : [];
      const articleId = ui.detail && ui.detail.article && ui.detail.article.id ? String(ui.detail.article.id) : '';
      const msg = Number.isInteger(idx) ? messages[idx] : null;
      if (!msg) return;
      const key = articleId + ':' + idx;
      const nextRaw = !ui.rawChatKeys.has(key);
      if (nextRaw) ui.rawChatKeys.add(key);
      else ui.rawChatKeys.delete(key);
      const card = el.closest('.news-chat-msg');
      const contentEl = card ? card.querySelector('.news-chat-content') : null;
      if (contentEl) {
        const raw = String(msg.content || '');
        if (nextRaw) {
          contentEl.classList.remove('md-body');
          contentEl.innerHTML = '<pre class="md-raw-source">' + escapeHtml(raw) + '</pre>';
        } else {
          const md = window.wbMarkdown;
          contentEl.classList.add('md-body');
          contentEl.innerHTML = md && typeof md.renderToHtml === 'function' ? md.renderToHtml(raw) : renderMarkdown(raw);
        }
      }
      el.textContent = nextRaw ? '预览' : '原文';
      return;
    }
    if (action === 'chat-copy') {
      const idx = Number(el.dataset.msgIdx);
      const messages = ui.detail && Array.isArray(ui.detail.messages) ? ui.detail.messages : [];
      const msg = Number.isInteger(idx) ? messages[idx] : null;
      if (!msg) return;
      const raw = String(msg.content || '');
      const md = window.wbMarkdown;
      if (md && typeof md.copyText === 'function') {
        const ok = await md.copyText(raw);
        md.flashButtonLabel(el, ok ? '已复制' : '失败');
      }
      return;
    }
    if (action === 'confirm-vault') {
      await confirmVault();
    }
  }

  function onClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const actionEl = target.closest('[data-news-action]');
    if (!actionEl) return;
    if (actionEl.dataset.newsAction === 'close-modal-backdrop') {
      if (target === actionEl) closeModal();
      return;
    }
    Promise.resolve(handleAction(actionEl, event)).catch(function (err) {
      toast(err && err.message ? err.message : '操作失败，请稍后重试', 'error');
    });
  }

  function onSubmit(event) {
    const form = event.target;
    if (!form || typeof form.closest !== 'function') return;
    if (!form.matches('form[data-news-form]')) return;
    const kind = form.dataset.newsForm;
    event.preventDefault();
    if (kind === 'search') {
      const input = form.querySelector('input[name="q"]');
      ui.q = input ? String(input.value || '').trim() : '';
      ui.listScrollTop = 0;
      loadList();
      return;
    }
    if (kind === 'chat') {
      const input = form.querySelector('textarea[name="message"]');
      const message = input ? input.value : ui.chatDraft;
      ui.chatDraft = message;
      Promise.resolve(sendChat(message)).catch(function () {});
      return;
    }
    if (kind === 'notes') {
      Promise.resolve(saveNotes()).catch(function () {});
      return;
    }
    if (kind === 'highlight') {
      Promise.resolve(addHighlight()).catch(function () {});
    }
  }

  function onInput(event) {
    const el = event.target;
    if (!el || !el.id) return;
    if (el.id === 'news-notes-input') ui.notesDraft = el.value;
    else if (el.id === 'news-highlight-text') ui.highlightText = el.value;
    else if (el.id === 'news-highlight-note') ui.highlightNote = el.value;
    else if (el.id === 'news-chat-input') ui.chatDraft = el.value;
    else if (el.id === 'news-modal-draft' && ui.modal) ui.modal.draft = el.value;
  }

  function onChange(event) {
    const el = event.target;
    if (!el || !el.dataset) return;
    if (el.dataset.newsChange === 'project') {
      Promise.resolve(changeProject(el.value)).catch(function () {});
      return;
    }
    if (el.dataset.newsChange === 'modal-project' && ui.modal) {
      ui.modal.projectId = el.value || '';
    }
  }

  function onKeydown(event) {
    if (event.key === 'Escape' && ui.modal) {
      event.preventDefault();
      closeModal();
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target && event.target.matches && event.target.matches('.news-card')) {
      event.preventDefault();
      openDetail(event.target.dataset.newsId);
    }
  }

  function onImageError(event) {
    const target = event.target;
    if (target && target.matches && target.matches('img.news-card-thumb')) {
      target.remove();
    }
  }

  function maybeStartPolling() {
    if (ui.pollingStarted) return;
    ui.pollingStarted = true;
    setTimeout(function () {
      if (!document.hidden) checkUpdates(false);
    }, 3000);
    setInterval(function () {
      if (!document.hidden) checkUpdates(false);
    }, 60000);
  }

  function init() {
    if (location.hash === '#news' || location.hash.indexOf('#news/') === 0) {
      const id = detailHashId();
      if (id) {
        ui.view = 'detail';
        ui.detailId = id;
        ui.detailLoading = true;
      } else {
        ui.view = 'list';
      }
    }
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('popstate', onHashChange);
    document.addEventListener('mousedown',e=>{if(e.target.closest('[data-news-action=capture-selection]'))e.preventDefault()});
    document.addEventListener('click', onClick);
    document.addEventListener('submit', onSubmit);
    document.addEventListener('input', onInput);
    document.addEventListener('change', onChange);
    document.addEventListener('keydown', onKeydown);
    document.addEventListener('error', onImageError, true);
    if (window.wb && typeof window.wb.render === 'function') window.wb.render();
    if (ui.view === 'detail' && ui.detailId) loadDetail(ui.detailId);
    maybeStartPolling();
  }

  // 在 app.js 初始化前先解析深链 #news 或 #news/<文章id>，避免首次渲染错位。
  (function setInitialHashState() {
    const hash = location.hash || '';
    if (hash === '#news' || hash.indexOf('#news/') === 0) {
      const match = hash.match(/^#news\/([0-9a-f]{24})$/);
      if (match) {
        ui.view = 'detail';
        ui.detailId = match[1];
        ui.detailLoading = true;
      } else {
        ui.view = 'list';
      }
    }
  })();

  window.wbNews = {
    render: render,
    afterRender: afterRender,
    onHashChange: onHashChange,
    renderMarkdown: renderMarkdown,
    renderAnalysis: renderMarkdown,
    _internals: {
      ui: ui,
      requestRefresh: requestRefresh,
      checkUpdates: checkUpdates,
      pollRefresh: pollRefresh,
      collectArticleIds: collectArticleIds,
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();