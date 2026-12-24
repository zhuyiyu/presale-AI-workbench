(() => {
  const $ = s => document.querySelector(s);
  const html = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const btn = (action, label, extra = '', cls = 'btn small') =>
    `<button type="button" class="${cls}" data-learn="${action}" ${extra}>${html(label)}</button>`;
  const select = (name, label, values, v) =>
    `<label class="learn-select-label"><span>${html(label)}</span><select name="${name}">${values.map(x => `<option ${v === x ? 'selected' : ''}>${html(x)}</option>`).join('')}</select></label>`;

  let data = null;
  let recordsCache = null;
  let viewMode = 'list'; // 'list' | 'detail' | 'archive' | 'records'
  let activeId = '';
  let serial = 0;
  let quote = '';

  async function api(path, body) {
    const res = await fetch('/api/learning/' + path, body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {});
    const result = await res.json();
    if (!res.ok) throw Error(result.error?.message || '请求失败');
    return result;
  }

  function renderRichText(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (window.wbMarkdown && typeof window.wbMarkdown.renderToHtml === 'function') {
      return window.wbMarkdown.renderToHtml(s);
    }
    return `<p>${html(s).replace(/\n/g, '<br>')}</p>`;
  }

  function inlineControls() {
    const s = data?.settings || { enabled: true, minutes: '6–10', explore: '混合' };
    return `<div id="learning-settings" class="settings-inline-sub">
      <input type="hidden" name="enabled" value="1">
      ${select('minutes', '单篇时长（分钟）', ['3–5', '6–10', '11–15'], s.minutes)}
      ${select('explore', '探索偏好', ['熟悉', '混合', '跨界'], s.explore)}
    </div>`;
  }
  function settings() {
    return inlineControls();
  }

  function clearAssistantChat() {
    $('#assistant > .news-chat-section')?.remove();
  }

  function topTabs() {
    const tab = (mode, action, label) =>
      `<button type="button" class="news-tab${viewMode === mode ? ' active' : ''}" data-learn="${action}">${html(label)}</button>`;
    const count = Array.isArray(data?.items) ? data.items.length : 0;
    const statusText = data?.status || '等待今日更新';
    const pendingRetry = data && data.today !== data.day && statusText !== '已发布' && data.settings?.enabled && !['生成中', '等待重试'].includes(statusText);
    return `<div class="news-status">
      <div class="news-status-row">
        <div class="news-tabs" role="tablist" aria-label="每日一知视图">
          ${tab('list', 'list', count ? `今日卡片（${count}）` : '今日卡片')}
          ${tab('archive', 'archive', '往期')}
          ${tab('records', 'records', '学习记录')}
        </div>
        <div class="learn-status-meta muted small">
          <span>${html(data?.day || data?.today || '')}</span>
          <span>·</span>
          <span>${html(statusText)}</span>
          ${pendingRetry ? btn('retry', '立即重试', '', 'btn small ghost') : ''}
        </div>
      </div>
    </div>`;
  }

  function renderCard(item, showRecordMeta = false) {
    const badges = [];
    if (item.domain) badges.push(`<span class="badge">${html(item.domain)}</span>`);
    if (item.favorite) badges.push('<span class="badge badge-success">已收藏</span>');
    if (item.skipped) badges.push('<span class="badge">已跳过</span>');
    else if (item.doneCount >= 3) badges.push(`<span class="badge badge-accent">已测 ${item.rightCount}/3</span>`);
    else if (item.read) badges.push('<span class="badge">已读</span>');
    else badges.push('<span class="badge badge-accent">新知</span>');

    const attrs = `data-day="${html(item.day)}" data-id="${html(item.id || '')}"`;
    const recordLine = showRecordMeta
      ? `<div class="learn-record-line small muted">${item.skipped ? '已跳过' : (item.results || []).map(x => x ? `${x.assisted ? '提示' : '独立'}${x.correct ? '✓' : '×'}` : '未答').join(' / ')}${item.rating ? ` · 自评：${html(item.rating)}` : ''}</div>`
      : '';

    return `<article class="news-card learn-card${item.read ? ' is-read' : ''}" data-learn="open" ${attrs} tabindex="0">
      <div class="news-card-main">
        <div class="news-card-text">
          <div class="news-card-badges">${badges.join('')}</div>
          <button type="button" class="news-card-title" data-learn="open" ${attrs}>${html(item.title)}</button>
          <div class="news-card-meta">
            <span>${html(item.day)}</span>
            <span>·</span>
            <span>约 ${Number(item.minutes) || 6} 分钟</span>
          </div>
          ${item.summary ? `<p class="news-card-summary">${html(item.summary)}</p>` : ''}
          ${recordLine}
        </div>
      </div>
      <div class="news-card-foot">
        <div class="news-card-actions">
          <button type="button" class="btn small ghost" data-learn="open" ${attrs}>阅读与自测 →</button>
        </div>
      </div>
    </article>`;
  }

  function quizHtml(q, i) {
    const answer = data.progress?.answers?.[i];
    const isCorrect = answer && answer.value === q.answer;
    return `<section class="news-section learn-quiz-item">
      <h3 class="learn-quiz-q">${i + 1}. ${html(q.prompt)}</h3>
      <div class="learn-quiz-options">
        ${q.options.map((v, j) => {
          const picked = answer?.value === j;
          const right = answer && j === q.answer;
          const cls = answer ? (right ? ' is-right' : (picked ? ' is-wrong' : '')) : '';
          return `<label class="learn-opt${cls}"><input type="radio" name="q${i}" value="${j}" ${answer ? 'disabled' : ''} ${picked ? 'checked' : ''}><span>${html(v)}</span></label>`;
        }).join('')}
      </div>
      ${answer
        ? `<div class="learn-quiz-feedback ${isCorrect ? 'ok' : 'bad'}">
            <strong>${isCorrect ? '回答正确' : `正确答案：${html(q.options[q.answer])}`}</strong>
            <span class="muted small">· ${answer.assisted ? '使用提示' : '独立作答'}</span>
            <p>${html(q.explanation)}</p>
          </div>`
        : `<div class="learn-quiz-actions">
            ${q.hint ? `<p class="learn-hint small">提示：${html(q.hint)}</p>` : btn('hint', '看提示', `data-i="${i}"`, 'btn small ghost')}
            ${btn('answer', '提交答案', `data-i="${i}"`, 'btn small primary')}
          </div>`}
    </section>`;
  }

  function renderListView(root) {
    clearAssistantChat();
    const items = Array.isArray(data?.items) ? data.items : [];
    const body = items.length
      ? `<div class="news-grid">${items.map(item => renderCard(item, false)).join('')}</div>`
      : `<div class="card card-pad muted">今天还没有生成学习卡片。${data?.settings?.enabled ? ` ${btn('retry', '立即生成', '', 'btn small primary')}` : '当前已暂停每日更新，可在「设置 → 每日一知」重新开启。'}</div>`;
    root.innerHTML = `<div class="news-page learn-page">${topTabs()}${body}</div>`;
  }

  function renderArchiveView(root, showRecordMeta) {
    clearAssistantChat();
    const rows = Array.isArray(recordsCache) ? recordsCache : [];
    const body = rows.length
      ? `<div class="news-grid">${rows.map(item => renderCard(item, showRecordMeta)).join('')}</div>`
      : '<div class="card card-pad muted">还没有历史学习记录。</div>';
    root.innerHTML = `<div class="news-page learn-page">${topTabs()}${body}</div>`;
  }

  function renderDetailView(root) {
    const { day, id, domain, minutes, title, paragraphs, progress: p, questions, items } = data;
    const checked = [...root.querySelectorAll('input:checked')].map(x => [x.name, x.value]);
    const assistant = $('#assistant');
    const old = assistant?.querySelector('.news-chat-section');
    const same = old?.dataset.day === day && old?.dataset.id === (id || '');
    const input = same ? old.querySelector('#learning-question')?.value : '';
    const pid = same ? old.querySelector('#learning-project')?.value || '' : '';
    const draft = root.querySelector('#learning-draft')?.value;
    old?.remove();

    const badges = [];
    if (domain) badges.push(`<span class="badge">${html(domain)}</span>`);
    if (p.favorite) badges.push('<span class="badge badge-success">已收藏</span>');
    if (p.saved) badges.push('<span class="badge badge-success">已存草稿</span>');
    if (p.skipped) badges.push('<span class="badge">已跳过</span>');

    const richParagraphs = (paragraphs || []).map(x =>
      `<div class="learn-para"><div class="md-body">${renderRichText(x.text)}</div><a class="learn-cite small" target="_blank" rel="noreferrer" href="${html(x.url)}">来源 · ${html(x.citation)} ↗</a></div>`
    ).join('');

    const siblingBar = Array.isArray(items) && items.length > 1
      ? `<div class="learn-siblings" role="navigation" aria-label="今日卡片切换">${items.map((it, idx) => `<button type="button" class="news-chip${it.id === id ? ' active' : ''}" data-learn="open" data-day="${html(it.day)}" data-id="${html(it.id)}" title="${html(it.title)}"><span class="learn-chip-num">0${idx + 1}</span><span>${html(it.domain || (it.title.length > 12 ? it.title.slice(0, 12) + '…' : it.title))}</span></button>`).join('')}</div>`
      : '';

    const actionsHtml = `<div class="news-detail-actions learn-detail-actions">
      ${btn('favorite', p.favorite ? '★ 已收藏' : '☆ 收藏', '', p.favorite ? 'btn small primary' : 'btn small')}
      ${btn('note', '批注选区', '', 'btn small')}
      ${btn('draft', p.saved ? '重新生成草稿' : '存入知识库草稿', '', 'btn small')}
      ${p.skipped ? '<span class="badge">已跳过本篇</span>' : btn('skip', '已学过，跳过', '', 'btn small ghost')}
    </div>`;

    root.innerHTML = `<div class="news-detail learn-detail">
      <div class="news-detail-top">
        ${btn('list', '← 返回今日卡片', '', 'btn small')}
        ${siblingBar}
      </div>
      <article class="card card-pad news-detail-card">
        <div class="news-detail-badges">${badges.join('')}</div>
        <h1 class="news-detail-title">${html(title)}</h1>
        <div class="news-detail-meta">
          <span>${html(day)}</span>
          <span>·</span>
          <span>约 ${Number(minutes) || 6} 分钟阅读</span>
          ${p.rating ? `<span>·</span><span>自评：${html(p.rating)}</span>` : ''}
        </div>
        ${actionsHtml}
        ${p.saved ? `<div class="news-success-note">已存草稿：<code>trial-vault/learning/${html(p.saved)}</code>（本地试用目录，不直接改动正式 Obsidian 库）</div>` : ''}
        <div class="news-article-body learn-body">${richParagraphs}</div>
        ${(p.notes || []).length ? `<section class="news-section"><h3>我的批注</h3>${(p.notes || []).map(n => `<blockquote class="md-quote"><p>${html(n.quote)}</p><p class="learn-note-val">${html(n.value)}</p></blockquote>`).join('')}</section>` : ''}
        ${p.draft ? `<section class="news-section"><h3>知识库草稿</h3><textarea id="learning-draft" class="input" rows="10" aria-label="知识库草稿">${html(p.draft)}</textarea><div class="learn-quiz-actions">${btn('confirm', '确认保存到试用库', '', 'btn small primary')}</div></section>` : ''}
        ${p.skipped ? '' : `<div class="learn-quiz-wrap"><h2 class="learn-section-h">理解自测</h2>${(questions || []).map(quizHtml).join('')}</div>`}
        <div class="learn-rating-bar">
          <span class="muted small">这篇难度如何？</span>
          <div class="news-detail-actions learn-rating-btns">${['吃力', '合适', '轻松'].map(x => btn('rating', (x === p.rating ? '✓ ' : '') + x, `data-i="${x}"`, `btn small${x === p.rating ? ' primary' : ''}`)).join('')}</div>
        </div>
      </article>
    </div>`;

    for (const [name, value] of checked) {
      const el = root.querySelector(`input[name="${name}"][value="${value}"]:enabled`);
      if (el) el.checked = true;
    }

    if (assistant) {
      const chatMsgs = (p.chat || []).filter(m => (m.projectId || '') === pid);
      const chatBody = chatMsgs.length
        ? chatMsgs.map(m => `<div class="news-chat-msg ${m.role === 'user' ? 'user' : 'assistant'}"><div class="news-chat-role muted small">${m.role === 'user' ? '我' : 'AI 助手'}</div><div class="news-chat-content md-body">${renderRichText(m.content)}</div></div>`).join('')
        : '<div class="muted small learn-chat-empty">对文中概念、算例或跨领域类比有疑问，可以直接在下方追问。</div>';

      const projects = (window.wb?.getState?.()?.projects || []).filter(x =>
        !x.private && !x.sensitive && !x.aiScopePolicy?.excludeFromGlobalAi && !x.aiScopePolicy?.forbidCrossProject
      );
      const projectSelect = projects.length
        ? `<select id="learning-project" class="learn-project-select" aria-label="本次追问关联项目"><option value="">只讨论本篇</option>${projects.map(pr => `<option value="${html(pr.id)}">结合项目 · ${html(pr.name)}</option>`).join('')}</select>`
        : '';

      assistant.insertAdjacentHTML('beforeend', `<section class="news-chat-section learn-chat-section">
        <div class="learn-chat-head">
          <h2>讨论本篇</h2>
          ${projectSelect}
        </div>
        <div class="news-chat-messages">${chatBody}</div>
        <div class="news-chat-form learn-chat-form">
          <textarea id="learning-question" placeholder="哪里没看懂？可以让我换个例子。" rows="2" aria-label="关于本篇的问题">${html(input || '')}</textarea>
          ${btn('ask', '发送', '', 'btn small primary')}
        </div>
      </section>`);
      const sec = assistant.querySelector('.news-chat-section');
      sec.dataset.day = day;
      sec.dataset.id = id || '';
      if (draft !== undefined && $('#learning-draft')) $('#learning-draft').value = draft;
      const list = assistant.querySelector('.news-chat-messages');
      list.scrollTop = list.scrollHeight;
      const choice = $('#learning-project');
      if (choice) {
        choice.value = projects.some(x => x.id === pid) ? pid : '';
        choice.addEventListener('change', () => { $('#learning-question').value = ''; render(root); });
      }
    }
  }

  function render(root) {
    if (!root?.isConnected) return;
    if (viewMode === 'archive') return renderArchiveView(root, false);
    if (viewMode === 'records') return renderArchiveView(root, true);
    if (viewMode === 'detail' && data?.day && data?.title) return renderDetailView(root);
    return renderListView(root);
  }

  function badge(d) {
    $('#learning-dot')?.classList.toggle('hidden', !d?.unread);
  }

  async function run(action, el) {
    const root = $('#lesson');
    const seq = ++serial;
    const day = el?.dataset?.day || data?.day;
    const id = el?.dataset?.id || activeId || data?.id || '';
    const i = el?.dataset?.i ?? '';
    let value, result;

    if (action === 'archive' || action === 'records') {
      viewMode = action;
      recordsCache = await api('records');
      if (seq !== serial) return;
      render(root);
      return;
    }

    if (action === 'list' || action === 'today' || action === 'refresh') {
      if (action === 'list' || action === 'today') viewMode = 'list';
      result = await api('read');
      quote = '';
    } else if (action === 'open') {
      viewMode = 'detail';
      activeId = id;
      const qs = new URLSearchParams();
      if (day) qs.set('day', day);
      if (id) qs.set('id', id);
      result = await api('read?' + qs.toString());
      quote = '';
    } else {
      if (action === 'settings') {
        const field = n => $('#learning-settings [name=' + n + ']');
        const en = field('enabled');
        value = { enabled: en ? (en.type === 'checkbox' ? en.checked : en.value !== '0') : true, minutes: field('minutes').value, explore: field('explore').value };
      }
      if (action === 'answer') {
        const selected = $(`input[name=q${i}]:checked`);
        if (!selected) throw Error('请先选择答案');
        value = Number(selected.value);
      }
      if (action === 'note') {
        if (!quote) throw Error('请先在正文内选择一段文字');
        value = prompt('批注 · ' + quote);
        if (!value) return;
      }
      if (action === 'favorite') value = !data.progress.favorite;
      if (action === 'rating') value = i;
      if (action === 'confirm') value = $('#learning-draft').value;
      if (action === 'ask') value = $('#learning-question').value.trim();
      result = await api(action, {
        day,
        id,
        i: Number(i),
        value,
        quote,
        confirm: action === 'confirm',
        projectId: action === 'ask' ? $('#learning-project')?.value : undefined,
      });
    }

    if (serial !== seq) return;
    data = result;
    if (data?.id) activeId = data.id;
    badge(data);
    if ($('#learning-settings')) $('#learning-settings').outerHTML = inlineControls();
    if (action === 'settings') {
      window.wbSettings?.toast?.('已保存 · 每日一知偏好', 'success');
    }
    if (!root?.isConnected) return;
    if (action === 'ask' && $('#learning-question')) $('#learning-question').value = '';
    render(root);
    if (viewMode === 'detail' && data.day && !data.progress?.read) {
      const seen = await api('seen', { day: data.day, id: data.id });
      if (serial === seq) {
        data = seen;
        badge(seen);
      }
    }
  }

  const report = e => {
    if (window.wb?.toast) window.wb.toast(e.message);
    else alert(e.message);
  };

  document.addEventListener('selectionchange', () => {
    const s = getSelection();
    if (s?.toString() && $('#lesson .news-article-body')?.contains(s.anchorNode)) {
      quote = s.toString().trim();
    }
  });

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-learn]');
    if (!el) return;
    if (el.tagName === 'ARTICLE' && e.target.closest('button,a,input,label')) return;
    el.disabled = true;
    run(el.dataset.learn, el).catch(report).finally(() => { el.disabled = false; });
  });

  document.addEventListener('change', e => {
    if (e.target?.closest?.('#learning-settings select')) {
      run('settings').catch(report);
    }
  });

  window.wbLearning = {
    settings,
    inlineControls,
    open: () => run('list').catch(e => {
      if ($('#lesson')) $('#lesson').innerHTML = `<div class="card card-pad">${html(e.message)} ${btn('list', '重试')}</div>`;
    }),
  };

  run('refresh').catch(() => {});
  setInterval(async () => {
    try {
      const latest = await api('status');
      badge(latest);
      if ($('#lesson') && viewMode === 'list' && (data?.today !== latest.today || data?.status !== latest.status)) {
        window.wbLearning.open();
      }
    } catch { /* 下次刷新重试 */ }
  }, 60000);
})();

