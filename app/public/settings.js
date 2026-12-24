(function () {
  'use strict';

  const FIELDS = ['chatModel', 'chatReasoning', 'newsModel', 'newsReasoning'];
  const SLOT_FIELDS = {
    chat: { model: 'chatModel', reasoning: 'chatReasoning' },
    news: { model: 'newsModel', reasoning: 'newsReasoning' },
  };
  const SLOT_MARKUP = {
    chat: {
      modelField: 'data-settings-field="chatModel"',
      reasoningField: 'data-settings-field="chatReasoning"',
      testAction: 'data-settings-action="test-chat"',
      resetAction: 'data-settings-action="reset-chat"',
    },
    news: {
      modelField: 'data-settings-field="newsModel"',
      reasoningField: 'data-settings-field="newsReasoning"',
      testAction: 'data-settings-action="test-news"',
      resetAction: 'data-settings-action="reset-news"',
    },
  };
  const SOURCE_LABELS = {
    web: '已自定义',
    server: '默认配置',
    default: '默认配置',
  };
  const REASONING_LABELS = {
    none: '关闭',
    low: '轻度',
    medium: '适中',
    high: '深度',
  };

  let state = {
    data: null,
    draft: emptyDraft(),
    loading: false,
    loadError: '',
    busyAction: '',
    testStatus: { chat: null, news: null },
    feedback: null,
    agent: {
      data: null,
      loading: false,
      busy: false,
      freshToken: '',
      feedback: null,
    },
    prefs: {
      busy: false,
      feedback: null,
    },
    portability: {
      format: 'json',
      csvKind: 'projects',
      fileName: '',
      rawText: '',
      preview: null,
      strategy: 'skip',
      busy: false,
      feedback: null,
    },
  };

  function emptyDraft() {
    return { chatModel: '', chatReasoning: '', newsModel: '', newsReasoning: '' };
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function draftFromOverrides(overrides) {
    const source = overrides && typeof overrides === 'object' ? overrides : {};
    const draft = emptyDraft();
    for (const field of FIELDS) {
      draft[field] = typeof source[field] === 'string' ? source[field] : '';
    }
    return draft;
  }

  function isDirty() {
    if (!state.data) return false;
    const saved = draftFromOverrides(state.data.overrides);
    return FIELDS.some(function (field) {
      return String(state.draft[field] || '') !== String(saved[field] || '');
    });
  }

  function reasoningLabel(value) {
    const key = String(value || '');
    if (!key) return '关闭';
    return REASONING_LABELS[key] || key;
  }

  function combinedSource(data, slot) {
    const fields = SLOT_FIELDS[slot];
    const sources = data && data.sources && typeof data.sources === 'object' ? data.sources : {};
    const modelSource = sources[fields.model] || 'default';
    const reasoningSource = sources[fields.reasoning] || 'default';
    if (modelSource === 'web' || reasoningSource === 'web') return 'web';
    if (modelSource === 'server' || reasoningSource === 'server') return 'server';
    return 'default';
  }

  function normalizeCatalogEntries(data) {
    const raw = data && data.catalog && Array.isArray(data.catalog.models) ? data.catalog.models : [];
    const entries = [];
    const seen = new Set();
    for (const item of raw) {
      let id = '';
      let label = '';
      let group = '';
      if (typeof item === 'string') {
        id = item.trim();
        label = id;
      } else if (item && typeof item === 'object' && typeof item.id === 'string') {
        id = item.id.trim();
        label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
        group = typeof item.group === 'string' ? item.group.trim() : '';
      }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      entries.push({ id: id, label: label || id, group: group });
    }
    return entries;
  }

  function modelEntriesFor(slot, data) {
    const fields = SLOT_FIELDS[slot];
    const defaults = data && data.defaults ? data.defaults : {};
    const effective = data && data.effective ? data.effective : {};
    const entries = normalizeCatalogEntries(data);
    const seen = new Set(entries.map(function (entry) { return entry.id; }));
    const extras = [
      state.draft[fields.model],
      effective[fields.model],
      defaults[fields.model],
    ];
    for (const value of extras) {
      if (typeof value !== 'string') continue;
      const id = value.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      entries.push({ id: id, label: id, group: '当前可用' });
    }
    return entries;
  }

  function renderModelOptions(slot, data) {
    const defaults = data && data.defaults ? data.defaults : {};
    const fields = SLOT_FIELDS[slot];
    const defaultModel = slot === 'chat' ? defaults.chatModel : defaults.newsModel;
    const fallbackDefault = state.data ? (defaultModel || '') : (state.loading ? '加载中…' : '');
    const selected = String(state.draft[fields.model] || '');
    let html = '<option value=""' + (selected === '' ? ' selected' : '') + '>使用默认（' + escapeHtml(fallbackDefault) + '）</option>';
    const entries = modelEntriesFor(slot, data);
    if (!entries.length) return html;
    const order = [];
    const groups = new Map();
    for (const entry of entries) {
      const key = entry.group || '可选模型';
      if (!groups.has(key)) {
        groups.set(key, []);
        order.push(key);
      }
      groups.get(key).push(entry);
    }
    for (const key of order) {
      html += '<optgroup label="' + escapeHtml(key) + '">';
      for (const entry of groups.get(key)) {
        const label = entry.label && entry.label !== entry.id
          ? entry.label + '（' + entry.id + '）'
          : entry.id;
        html += '<option value="' + escapeHtml(entry.id) + '"' + (selected === entry.id ? ' selected' : '') + '>' + escapeHtml(label) + '</option>';
      }
      html += '</optgroup>';
    }
    return html;
  }

  function renderReasoningOptions(slot, data) {
    const defaults = data && data.defaults ? data.defaults : {};
    const fields = SLOT_FIELDS[slot];
    const followLabel = slot === 'chat'
      ? '默认'
      : '默认（' + reasoningLabel(defaults.newsReasoning) + '）';
    const options = [
      { value: '', label: followLabel },
      { value: 'none', label: '关闭（更快）' },
      { value: 'low', label: '轻度' },
      { value: 'medium', label: '适中' },
      { value: 'high', label: '深度' },
    ];
    const selected = String(state.draft[fields.reasoning] || '');
    return options.map(function (option) {
      return '<option value="' + escapeHtml(option.value) + '"' + (selected === option.value ? ' selected' : '') + '>' + escapeHtml(option.label) + '</option>';
    }).join('');
  }

  function testStatusView(slot) {
    const entry = state.testStatus[slot];
    if (!entry) return { kind: 'idle', text: '' };
    return entry;
  }

  function renderSlot(slot, data, disabled) {
    const isChat = slot === 'chat';
    const markup = SLOT_MARKUP[slot];
    const title = isChat ? '日常助手' : '新闻整理';
    const description = isChat
      ? '用于日常问答、项目跟进、看图和文章讨论'
      : '用于自动整理新闻要点、翻译标题和补充标签';
    const source = combinedSource(data, slot);
    const sourceLabel = SOURCE_LABELS[source] || SOURCE_LABELS.default;
    const testState = testStatusView(slot);
    const testClass = 'settings-test-status is-' + escapeHtml(testState.kind || 'idle');
    const testBusy = state.busyAction === 'test-' + slot;
    const disabledAttr = disabled ? ' disabled' : '';

    return '<section class="settings-slot" data-settings-slot="' + escapeHtml(slot) + '">' +
      '<div class="settings-slot-head">' +
        '<div class="settings-slot-title">' +
          '<h3>' + title + '</h3>' +
          '<p class="muted small">' + description + '</p>' +
        '</div>' +
        '<span class="badge settings-source-badge" data-settings-source="' + escapeHtml(source) + '">' + escapeHtml(sourceLabel) + '</span>' +
      '</div>' +
      '<label class="settings-field">' +
        '<span class="settings-field-label">模型</span>' +
        '<select ' + markup.modelField + ' aria-label="' + title + '模型"' + disabledAttr + '>' +
          renderModelOptions(slot, data) +
        '</select>' +
      '</label>' +
      '<label class="settings-field">' +
        '<span class="settings-field-label">思考深度</span>' +
        '<select ' + markup.reasoningField + ' aria-label="' + title + '思考深度"' + disabledAttr + '>' +
          renderReasoningOptions(slot, data) +
        '</select>' +
      '</label>' +
      '<div class="settings-slot-actions">' +
        '<button type="button" class="btn small" ' + markup.testAction + (disabled || testBusy ? ' disabled' : '') + '>' +
          (testBusy ? '测试中…' : '测试一下') +
        '</button>' +
        '<button type="button" class="btn small ghost" ' + markup.resetAction + (disabled ? ' disabled' : '') + '>' +
          '恢复默认' +
        '</button>' +
      '</div>' +
      (testState.text
        ? '<div class="' + testClass + '" data-settings-status="' + escapeHtml(slot) + '" role="status">' + escapeHtml(testState.text) + '</div>'
        : '<div class="' + testClass + '" data-settings-status="' + escapeHtml(slot) + '" role="status"></div>') +
    '</section>';
  }

  function queueValue(stats, keys) {
    if (!stats || typeof stats !== 'object') return '—';
    const nested = stats.queue && typeof stats.queue === 'object' ? stats.queue : {};
    const merged = Object.assign({}, nested, stats);
    for (const key of keys) {
      if (merged[key] === undefined || merged[key] === null) continue;
      const value = Number(merged[key]);
      if (Number.isFinite(value)) return String(Math.max(0, Math.round(value)));
    }
    return '0';
  }

  function queueItem(label, value, key) {
    return '<div class="settings-queue-item" data-settings-queue="' + escapeHtml(key) + '">' +
      '<span class="settings-queue-value">' + escapeHtml(value) + '</span>' +
      '<span class="settings-queue-label">' + label + '</span>' +
    '</div>';
  }

  function feedbackHtml() {
    if (!state.feedback || !state.feedback.text) {
      return '<span class="settings-feedback small" data-settings-feedback role="status"></span>';
    }
    const kind = state.feedback.kind || 'info';
    return '<span class="settings-feedback small is-' + escapeHtml(kind) + '" data-settings-feedback role="status">' + escapeHtml(state.feedback.text) + '</span>';
  }

  function render() {
    const data = state.data || null;
    const defaults = data && data.defaults ? data.defaults : {};
    const effective = data && data.effective ? data.effective : {};
    const catalogModels = data && data.catalog && Array.isArray(data.catalog.models) ? data.catalog.models : [];
    const dirty = isDirty();
    const formDisabled = state.loading || Boolean(state.busyAction) || !data;
    const disabledAttr = formDisabled ? ' disabled' : '';

    const loadingBanner = state.loading && !data
      ? '<div class="settings-alert settings-alert-info" role="status">正在加载设置…</div>'
      : '';
    const errorBanner = state.loadError
      ? '<div class="settings-alert settings-alert-error" role="alert">' + escapeHtml(state.loadError) + '</div>'
      : '';
    const unsavedClass = 'settings-unsaved small' + (dirty ? '' : ' hidden');

    const modelCard = '<section class="card card-pad settings-card" data-settings-card="models">' +
      '<div class="settings-card-head">' +
        '<div>' +
          '<h2>AI 模型</h2>' +
          '<p class="muted small">调整后只对新的对话和新闻整理生效，不影响已有项目与笔记。</p>' +
        '</div>' +
      '</div>' +
      loadingBanner +
      errorBanner +
      '<div class="settings-grid">' +
        renderSlot('chat', data, formDisabled) +
        renderSlot('news', data, formDisabled) +
      '</div>' +
      '<div class="settings-footer">' +
        '<div class="settings-footer-info">' +
          '<span class="muted small">选择即自动保存，仅对新对话与后续新闻整理生效</span>' +
          feedbackHtml() +
        '</div>' +
        '<div class="settings-footer-actions">' +
          '<button type="button" class="btn small ghost" data-settings-action="reset-all"' + disabledAttr + '>恢复全部默认</button>' +
        '</div>' +
      '</div>' +
    '</section>';

    const online = Boolean(data && data.online === true);
    const onlinePill = '<span class="settings-status-pill ' + (online ? 'is-online' : 'is-offline') + '" data-settings-online="' + (online ? 'online' : 'offline') + '">' +
      (online ? '助手在线' : '助手离线') +
    '</span>';
    const chatModelText = effective.chatModel || (data ? '未设置' : '加载中…');
    const chatReasoningText = effective.chatReasoning ? reasoningLabel(effective.chatReasoning) : '默认';
    const newsModelText = effective.newsModel || (data ? '未设置' : '加载中…');
    const newsReasoningText = effective.newsReasoning ? reasoningLabel(effective.newsReasoning) : '默认';
    const catalogCount = data ? String(catalogModels.length) : '—';
    const refreshDisabled = state.loading ? ' disabled' : '';
    const stats = data && data.newsStats && typeof data.newsStats === 'object' ? data.newsStats : null;

    const statusCard = '<section class="card card-pad settings-card" data-settings-card="status">' +
      '<div class="settings-card-head settings-status-head">' +
        '<div>' +
          '<h2>运行状态</h2>' +
        '</div>' +
        '<div class="settings-status-actions">' +
          onlinePill +
          '<button type="button" class="btn small" data-settings-action="refresh"' + refreshDisabled + '>刷新</button>' +
        '</div>' +
      '</div>' +
      '<div class="settings-status-grid">' +
        '<div class="settings-status-block">' +
          '<h3>当前使用中</h3>' +
          '<div class="settings-summary-list">' +
            '<div class="settings-summary-row"><span class="settings-summary-label">日常助手</span><span class="settings-summary-value">' +
              escapeHtml(chatModelText) + ' · 思考 ' + escapeHtml(chatReasoningText) +
            '</span></div>' +
            '<div class="settings-summary-row"><span class="settings-summary-label">新闻整理</span><span class="settings-summary-value">' +
              escapeHtml(newsModelText) + ' · 思考 ' + escapeHtml(newsReasoningText) +
            '</span></div>' +
            '<div class="settings-summary-row"><span class="settings-summary-label">可用模型</span><span class="settings-summary-value">' +
              escapeHtml(catalogCount) + ' 个' +
            '</span></div>' +
          '</div>' +
        '</div>' +
        '<div class="settings-status-block">' +
          '<h3>新闻整理进度</h3>' +
          '<div class="settings-queue-grid">' +
            queueItem('已整理', queueValue(stats, ['readyOverviews', 'done']), 'ready') +
            queueItem('待整理', queueValue(stats, ['queued']), 'queued') +
            queueItem('整理中', queueValue(stats, ['runningJobs', 'running']), 'running') +
            queueItem('异常', queueValue(stats, ['failedJobs', 'failed']), 'failed') +
          '</div>' +
        '</div>' +
      '</div>' +
      '<p class="settings-security-note">模型接口与访问密钥由服务端统一保管，浏览器不会存留任何凭据。AI 提出的项目或任务修改，仍需你确认后才会生效。</p>' +
    '</section>';

    return '<div class="settings-page">' +
      renderCapabilitiesCard() +
      renderPrefsCard() +
      modelCard +
      statusCard +
      renderAgentCard() +
      renderPortabilityCard() +
    '</div>';
  }

  function applyModuleNavVisibility(modules) {
    const m = modules && typeof modules === 'object' ? modules : { news: true, learning: true };
    const newsNav = document.querySelector('.nav-item[data-view="news"]');
    const learnNav = document.querySelector('.nav-item[data-view="learning"]');
    const newsPluginEnabled = document.body.classList.contains('news-enabled');
    if (newsNav) newsNav.classList.toggle('hidden', !newsPluginEnabled || m.news === false);
    if (learnNav) learnNav.classList.toggle('hidden', m.learning === false);
  }

  function renderCapabilitiesCard() {
    const data = state.data || {};
    const caps = data.capabilities && typeof data.capabilities === 'object'
      ? data.capabilities
      : { memoryHistory: false, docCollaboration: false };
    const mods = data.modules && typeof data.modules === 'object'
      ? data.modules
      : { news: true, learning: true };
    const disabled = state.saving || state.loading;
    return '<section class="card card-pad settings-card" id="assistant-capabilities-card">' +
      '<div class="settings-card-head">' +
        '<div><h2>助手协作能力与功能插件</h2><p class="muted small">统一经由工作台助手通道生效，可随时按需开关，无需修改配置文件或重启服务。</p></div>' +
      '</div>' +
      '<div class="settings-v22-row">' +
        '<div>' +
          '<div class="settings-v22-label">参考记忆与过往工作记录</div>' +
          '<div class="muted small">开启后，助手会自动结合你的长期记忆、个人偏好和已授权的项目历史记录回答，无需反复交代背景；私密项目仍严格隔离。</div>' +
        '</div>' +
        '<label class="settings-switch">' +
          '<input type="checkbox" data-ai-cap="memoryHistory"' + (caps.memoryHistory ? ' checked' : '') + (disabled ? ' disabled' : '') + '>' +
          '<span class="settings-switch-track" aria-hidden="true"></span>' +
          '<span class="small settings-switch-text">' + (caps.memoryHistory ? '已开启' : '仅当前页') + '</span>' +
        '</label>' +
      '</div>' +
      '<div class="settings-v22-row">' +
        '<div>' +
          '<div class="settings-v22-label">项目文档协作与草稿续写</div>' +
          '<div class="muted small">开启后，助手可读取授权项目目录里的文档并生成新版草稿（不覆盖原文件）；工作台任务与进度变更仍需你点击确认。</div>' +
        '</div>' +
        '<label class="settings-switch">' +
          '<input type="checkbox" data-ai-cap="docCollaboration"' + (caps.docCollaboration ? ' checked' : '') + (disabled ? ' disabled' : '') + '>' +
          '<span class="settings-switch-track" aria-hidden="true"></span>' +
          '<span class="small settings-switch-text">' + (caps.docCollaboration ? '已开启' : '已关闭') + '</span>' +
        '</label>' +
      '</div>' +
      '<div class="settings-v22-row">' +
        '<div>' +
          '<div class="settings-v22-label">每日一知</div>' +
          '<div class="muted small">每天 10:00 自动生成 4 张认知拓展卡片；停用后隐藏侧栏入口并停跑，不消耗额度。</div>' +
        '</div>' +
        '<label class="settings-switch">' +
          '<input type="checkbox" data-ai-module="learning"' + (mods.learning !== false ? ' checked' : '') + (disabled ? ' disabled' : '') + '>' +
          '<span class="settings-switch-track" aria-hidden="true"></span>' +
          '<span class="small settings-switch-text">' + (mods.learning !== false ? '已启用' : '已停用') + '</span>' +
        '</label>' +
      '</div>' +
      (mods.learning !== false ? (window.wbLearning?.inlineControls?.() || '') : '') +
      '<div class="settings-v22-row" data-settings-module-row="news">' +
        '<div>' +
          '<div class="settings-v22-label">新闻</div>' +
          '<div class="muted small">资讯聚合、AI 概述与收藏归档；停用后隐藏侧栏入口。</div>' +
        '</div>' +
        '<label class="settings-switch">' +
          '<input type="checkbox" data-ai-module="news"' + (mods.news !== false ? ' checked' : '') + (disabled ? ' disabled' : '') + '>' +
          '<span class="settings-switch-track" aria-hidden="true"></span>' +
          '<span class="small settings-switch-text">' + (mods.news !== false ? '已启用' : '已停用') + '</span>' +
        '</label>' +
      '</div>' +
      '<div class="settings-v22-row">' +
        '<div>' +
          '<div class="settings-v22-label">应用导航</div>' +
          '<div class="muted small">在左侧边栏显示常用应用与快捷入口。</div>' +
        '</div>' +
        '<label class="settings-switch">' +
          '<input type="checkbox" data-prefs-field="showAppsNav"' + (readWbState().settings?.showAppsNav !== false ? ' checked' : '') + (state.prefs.busy ? ' disabled' : '') + '>' +
          '<span class="settings-switch-track" aria-hidden="true"></span>' +
          '<span class="small settings-switch-text">' + (readWbState().settings?.showAppsNav !== false ? '已启用' : '已停用') + '</span>' +
        '</label>' +
      '</div>' +
    '</section>';
  }

  async function saveAiToggle(payload, successText) {
    state.saving = true;
    rerender();
    try {
      const data = await requestJson('/api/settings/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      state.data = data;
      applyModuleNavVisibility(data.modules);
      showSaveToast('已保存 · ' + successText, 'success');
    } catch (error) {
      if (error && error.unauthorized) return;
      showSaveToast('保存失败：' + (error.message || '请稍后重试'), 'error');
    } finally {
      state.saving = false;
      rerender();
    }
  }

  function readWbState() {
    if (window.wb && typeof window.wb.getState === 'function') {
      return window.wb.getState() || {};
    }
    return {};
  }

  function renderPrefsCard() {
    const wbState = readWbState();
    const s = wbState.settings && typeof wbState.settings === 'object' ? wbState.settings : {};
    const sentinel = s.sentinel && typeof s.sentinel === 'object' ? s.sentinel : {};
    const staleDays = Number.isFinite(Number(sentinel.staleDays)) ? Number(sentinel.staleDays) : 7;
    const nearDueDays = Number.isFinite(Number(sentinel.nearDueDays)) ? Number(sentinel.nearDueDays) : 3;
    const showAppsNav = s.showAppsNav !== false;
    const policy = s.todayPolicy && typeof s.todayPolicy === 'object' ? s.todayPolicy : {};
    const allowTaskAdjust = policy.allowTaskAdjust !== false;
    const allowGapCreateTask = policy.allowGapCreateTask !== false;
    const allowAutoSchedule = policy.allowAutoSchedule === true;
    const fb = state.prefs.feedback;
    return '<section class="card card-pad settings-card">' +
      '<div class="settings-card-head">' +
        '<div><h2>提醒与显示</h2><p class="muted small">设置首页提醒天数、导航显示，以及「今日建议」的整理范围。</p></div>' +
      '</div>' +
      (fb ? '<div class="settings-feedback ' + escapeHtml(fb.kind || 'info') + '" role="status">' + escapeHtml(fb.text) + '</div>' : '') +
      '<div class="settings-v22-grid">' +
        '<label class="field"><span>项目停滞提醒（超过几天无更新）</span><input type="number" min="1" max="90" data-prefs-field="staleDays" value="' + escapeHtml(staleDays) + '"></label>' +
        '<label class="field"><span>临期无待办提醒（截止前几天）</span><input type="number" min="1" max="30" data-prefs-field="nearDueDays" value="' + escapeHtml(nearDueDays) + '"></label>' +
      '</div>' +
      '<div class="settings-policy-section">' +
        '<div class="settings-policy-head">' +
          '<span class="settings-policy-title">今日建议与日程</span>' +
          '<span class="muted small">同日重复点击时会自动替换未处理的旧建议，避免越积越多</span>' +
        '</div>' +
        '<div class="settings-v22-row">' +
          '<div>' +
            '<div class="settings-v22-label">允许微调已有任务</div>' +
            '<div class="muted small">点「今日建议」时，优先建议顺延截止日、调优先级或转等待，减少重复建任务。</div>' +
          '</div>' +
          '<label class="settings-switch">' +
            '<input type="checkbox" data-prefs-field="allowTaskAdjust"' + (allowTaskAdjust ? ' checked' : '') + (state.prefs.busy ? ' disabled' : '') + '>' +
            '<span class="settings-switch-track" aria-hidden="true"></span>' +
            '<span class="small settings-switch-text">' + (allowTaskAdjust ? '已开启' : '已关闭') + '</span>' +
          '</label>' +
        '</div>' +
        '<div class="settings-v22-row">' +
          '<div>' +
            '<div class="settings-v22-label">缺漏项目允许补建兜底任务</div>' +
            '<div class="muted small">只在临期或高风险项目还没有待办时，最多补 1–2 条任务，并自动过滤重复项。</div>' +
          '</div>' +
          '<label class="settings-switch">' +
            '<input type="checkbox" data-prefs-field="allowGapCreateTask"' + (allowGapCreateTask ? ' checked' : '') + (state.prefs.busy ? ' disabled' : '') + '>' +
            '<span class="settings-switch-track" aria-hidden="true"></span>' +
            '<span class="small settings-switch-text">' + (allowGapCreateTask ? '已开启' : '已关闭') + '</span>' +
          '</label>' +
        '</div>' +
        '<div class="settings-v22-row">' +
          '<div>' +
            '<div class="settings-v22-label">允许 AI 主动规划日程时间块</div>' +
            '<div class="muted small">关闭时，日程表只放真实约定的会议或你明确要求排的时间，不自动填满日程。</div>' +
          '</div>' +
          '<label class="settings-switch">' +
            '<input type="checkbox" data-prefs-field="allowAutoSchedule"' + (allowAutoSchedule ? ' checked' : '') + (state.prefs.busy ? ' disabled' : '') + '>' +
            '<span class="settings-switch-track" aria-hidden="true"></span>' +
            '<span class="small settings-switch-text">' + (allowAutoSchedule ? '已开启' : '已关闭') + '</span>' +
          '</label>' +
        '</div>' +
      '</div>' +

    '</section>';
  }

  function renderAgentCard() {
    const ag = state.agent;
    const d = ag.data || {};
    const fb = ag.feedback;
    const auditItems = Array.isArray(d.recentAudit) ? d.recentAudit : [];
    const auditSummary = auditItems.length
      ? '<details class="settings-audit-fold"><summary class="muted small">查看最近记录（' + auditItems.length + ' 条）</summary>' +
          '<ul class="settings-audit-list">' + auditItems.slice(0, 6).map(function (row) {
            return '<li><span class="badge ' + (row.ok ? 'badge-success' : 'badge-danger') + '">' + (row.ok ? '已执行' : '已拦截') + '</span>' +
              '<code>' + escapeHtml(row.action) + '</code>' +
              '<span class="muted small">' + escapeHtml(row.actor) + (row.detail ? ' · ' + escapeHtml(row.detail) : '') + '</span></li>';
          }).join('') + '</ul>' +
        '</details>'
      : '';
    return '<section class="card card-pad settings-card">' +
      '<div class="settings-card-head">' +
        '<div><h2>外部助手接入</h2><p class="muted small">让自己的 Agent 读写工作台，默认先进入「待确认建议」由你把关。</p></div>' +
        '<button type="button" class="btn small ghost" data-settings-action="agent-refresh"' + (ag.loading ? ' disabled' : '') + '>刷新</button>' +
      '</div>' +
      (fb ? '<div class="settings-feedback ' + escapeHtml(fb.kind || 'info') + '" role="status">' + escapeHtml(fb.text) + '</div>' : '') +
      (ag.freshToken
        ? '<div class="settings-token-reveal">' +
            '<div class="small"><strong>新密钥仅显示这一次，请立即复制保存：</strong></div>' +
            '<div class="settings-token-row"><code id="wb-fresh-agent-token">' + escapeHtml(ag.freshToken) + '</code>' +
              '<button type="button" class="btn small primary" data-settings-action="agent-copy-token">复制</button>' +
            '</div>' +
          '</div>'
        : '') +
      '<div class="settings-v22-row">' +
        '<div>' +
          '<div class="settings-v22-label">访问密钥</div>' +
          '<div class="muted small">' + (d.hasToken ? '已启用（' + escapeHtml(d.tokenPrefix || '已配置') + '）' : '尚未生成') + '</div>' +
        '</div>' +
        '<div class="settings-v22-actions">' +
          '<button type="button" class="btn small ' + (d.hasToken ? '' : 'primary') + '" data-settings-action="agent-rotate-token"' + (ag.busy ? ' disabled' : '') + '>' + (d.hasToken ? '重新生成' : '生成密钥') + '</button>' +
          (d.hasToken ? '<button type="button" class="btn small ghost" data-settings-action="agent-revoke-token"' + (ag.busy ? ' disabled' : '') + '>停用</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="settings-v22-row">' +
        '<div>' +
          '<div class="settings-v22-label">允许直接修改数据</div>' +
          '<div class="muted small">关闭时，外部助手只能提交建议卡，不能直接改动项目、任务或文档。</div>' +
        '</div>' +
        '<label class="settings-switch">' +
          '<input type="checkbox" data-agent-direct-write="1"' + (d.directWriteEnabled ? ' checked' : '') + (ag.busy ? ' disabled' : '') + '>' +
          '<span class="settings-switch-track" aria-hidden="true"></span>' +
          '<span class="small">' + (d.directWriteEnabled ? '已允许' : '仅建议') + '</span>' +
        '</label>' +
      '</div>' +
      auditSummary +
    '</section>';
  }

  function renderPortabilityCard() {
    const p = state.portability;
    const fb = p.feedback;
    let previewHtml = '';
    if (p.preview && p.preview.summary) {
      const s = p.preview.summary;
      const errHtml = Array.isArray(p.preview.errors) && p.preview.errors.length
        ? '<div class="muted small text-danger">将跳过 ' + p.preview.errors.length + ' 条格式异常记录：' + escapeHtml(p.preview.errors.slice(0, 3).map(function (e) { return e.reason; }).join('；')) + '</div>'
        : '';
      previewHtml = '<div class="settings-import-preview">' +
        '<div class="settings-import-stats">' +
          '<span><strong>预检结果</strong></span>' +
          '<span>项目 +' + s.projects.add + (s.projects.conflict ? '（跳过/冲突 ' + s.projects.conflict + '）' : '') + '</span>' +
          '<span>任务 +' + s.tasks.add + (s.tasks.conflict ? '（冲突 ' + s.tasks.conflict + '）' : '') + '</span>' +
          '<span>随手记 +' + s.notes.add + '</span>' +
          '<span>日程 +' + s.events.add + '</span>' +
          '<span>文档 ' + s.documents + '</span>' +
        '</div>' +
        errHtml +
        '<div class="settings-import-apply-row">' +
          '<label class="small">遇重复记录：<select data-import-field="strategy">' +
            '<option value="skip"' + (p.strategy === 'skip' ? ' selected' : '') + '>跳过保留现有（推荐）</option>' +
            '<option value="overwrite"' + (p.strategy === 'overwrite' ? ' selected' : '') + '>覆盖更新</option>' +
          '</select></label>' +
          '<button type="button" class="btn small primary" data-settings-action="import-apply"' + (p.busy ? ' disabled' : '') + '>' + (p.busy ? '导入中…' : '确认导入') + '</button>' +
        '</div>' +
      '</div>';
    }
    return '<section class="card card-pad settings-card">' +
      '<div class="settings-card-head">' +
        '<div><h2>备份与迁移</h2><p class="muted small">随时导出全部项目、任务与文档，或从 JSON / CSV 文件合并导入。</p></div>' +
      '</div>' +
      (fb ? '<div class="settings-feedback ' + escapeHtml(fb.kind || 'info') + '" role="status">' + escapeHtml(fb.text) + '</div>' : '') +
      '<div class="settings-port-grid">' +
        '<div class="settings-port-block">' +
          '<div class="settings-v22-label">导出当前数据</div>' +
          '<p class="muted small">生成完整 JSON 备份或易读 Markdown 归档，不改变现有内容。</p>' +
          '<div class="settings-v22-actions">' +
            '<button type="button" class="btn small" data-settings-action="export-json"' + (p.busy ? ' disabled' : '') + '>导出 JSON</button>' +
            '<button type="button" class="btn small" data-settings-action="export-md"' + (p.busy ? ' disabled' : '') + '>导出 Markdown</button>' +
          '</div>' +
        '</div>' +
        '<div class="settings-port-block">' +
          '<div class="settings-v22-label">从文件导入</div>' +
          '<p class="muted small">导入前会先预览核对，不会清空已有项目。</p>' +
          '<div class="settings-import-controls">' +
            '<select data-import-field="format" aria-label="导入格式">' +
              '<option value="json"' + (p.format === 'json' ? ' selected' : '') + '>JSON 备份</option>' +
              '<option value="csv"' + (p.format === 'csv' ? ' selected' : '') + '>CSV 表格</option>' +
            '</select>' +
            (p.format === 'csv'
              ? '<select data-import-field="csvKind" aria-label="CSV 类型">' +
                  '<option value="projects"' + (p.csvKind === 'projects' ? ' selected' : '') + '>项目表</option>' +
                  '<option value="tasks"' + (p.csvKind === 'tasks' ? ' selected' : '') + '>任务表</option>' +
                '</select>'
              : '') +
            '<label class="btn small settings-file-pick">' + (p.fileName ? escapeHtml(p.fileName) : '选择文件') +
              '<input type="file" class="hidden" data-import-file="1" accept=".json,.csv,application/json,text/csv">' +
            '</label>' +
            '<button type="button" class="btn small primary" data-settings-action="import-preview"' + (p.busy || !p.rawText ? ' disabled' : '') + '>预览</button>' +
          '</div>' +
          '<div class="settings-template-links">' +
            '<span class="muted small">CSV 模板：</span>' +
            '<button type="button" class="btn small ghost" data-settings-action="template-projects-csv">项目表</button>' +
            '<button type="button" class="btn small ghost" data-settings-action="template-tasks-csv">任务表</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      previewHtml +
    '</section>';
  }

  let saveToastEl = null;
  let saveToastTimer = null;
  function showSaveToast(text, kind = 'success') {
    if (!text) return;
    if (!saveToastEl || !saveToastEl.isConnected) {
      saveToastEl = document.createElement('div');
      saveToastEl.id = 'settings-save-toast';
      saveToastEl.className = 'settings-save-toast';
      saveToastEl.setAttribute('role', 'status');
      saveToastEl.setAttribute('aria-live', 'polite');
      (document.querySelector('.main') || document.body).appendChild(saveToastEl);
    }
    saveToastEl.textContent = text;
    saveToastEl.className = 'settings-save-toast is-visible' + (kind === 'error' ? ' is-error' : kind === 'pending' ? ' is-pending' : '');
    clearTimeout(saveToastTimer);
    if (kind !== 'pending') {
      saveToastTimer = setTimeout(function () {
        if (saveToastEl) saveToastEl.classList.remove('is-visible');
      }, 2400);
    }
  }

  function rerender() {
    const root = document.getElementById('view-root');
    if (!root || !root.querySelector('.settings-page')) return;
    const scrollTop = root.scrollTop;
    root.innerHTML = render();
    root.scrollTop = scrollTop;
  }

  async function requestJson(url, options) {
    const opts = options || {};
    const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    const init = {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: headers,
    };
    if (opts.cache) init.cache = opts.cache;
    if (opts.body !== undefined) init.body = opts.body;
    let response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      throw new Error('网络请求失败，请检查连接后重试');
    }
    if (response.status === 401) {
      window.location.replace('/login');
      const unauthorized = new Error('登录已过期');
      unauthorized.unauthorized = true;
      throw unauthorized;
    }
    let body = null;
    try { body = await response.json(); } catch (error) { body = null; }
    if (!response.ok) {
      const message = body && body.error && typeof body.error.message === 'string'
        ? body.error.message
        : '请求失败（HTTP ' + response.status + '）';
      const failure = new Error(message);
      failure.status = response.status;
      throw failure;
    }
    return body && typeof body === 'object' ? body : {};
  }

  function dispatchChanged(data) {
    window.dispatchEvent(new CustomEvent('wb:ai-settings-changed', { detail: data }));
  }

  function applySaved(data, message, kind) {
    state.busyAction = '';
    state.data = data && typeof data === 'object' ? data : state.data;
    state.draft = draftFromOverrides(state.data && state.data.overrides);
    state.loadError = '';
    state.loading = false;
    state.testStatus = { chat: null, news: null };
    state.feedback = { text: message, kind: kind || 'success' };
    dispatchChanged(state.data);
    rerender();
  }

  async function loadSettings(options) {
    const opts = options || {};
    if (state.loading) return;
    state.loading = true;
    if (!state.data) {
      state.loadError = '';
      rerender();
    }
    try {
      const data = await requestJson('/api/settings/ai', { cache: 'no-store' });
      const dirty = isDirty();
      state.data = data;
      if (!dirty || opts.resetDraft) state.draft = draftFromOverrides(data.overrides);
      state.loading = false;
      state.loadError = '';
      if (opts.feedback) state.feedback = { text: opts.feedback, kind: 'info' };
      rerender();
    } catch (error) {
      state.loading = false;
      if (error && error.unauthorized) return;
      state.loadError = '加载设置失败：' + (error && error.message ? error.message : '请稍后重试');
      rerender();
    }
  }

  function refresh() {
    return loadSettings({ feedback: '状态已刷新' });
  }

  async function saveSettings() {
    if (state.busyAction) return;
    state.busyAction = 'save';
    state.feedback = null;
    rerender();
    const payload = {};
    for (const field of FIELDS) payload[field] = String(state.draft[field] || '');
    try {
      const data = await requestJson('/api/settings/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      applySaved(data, '');
      showSaveToast('已保存 · AI 模型设置', 'success');
    } catch (error) {
      if (error && error.unauthorized) return;
      state.busyAction = '';
      state.feedback = { text: '保存失败：' + (error && error.message ? error.message : '请稍后重试'), kind: 'error' };
      rerender();
    }
  }

  async function resetSettings(scope, message) {
    if (state.busyAction) return;
    state.busyAction = scope === 'all' ? 'reset-all' : 'reset-' + scope;
    state.feedback = null;
    rerender();
    const body = scope === 'all' ? { reset: true } : { reset: scope };
    try {
      const data = await requestJson('/api/settings/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      applySaved(data, message);
    } catch (error) {
      if (error && error.unauthorized) return;
      state.busyAction = '';
      state.feedback = { text: '恢复默认失败：' + (error && error.message ? error.message : '请稍后重试'), kind: 'error' };
      rerender();
    }
  }

  async function testSlot(slot) {
    if (state.busyAction) return;
    const fields = SLOT_FIELDS[slot];
    state.busyAction = 'test-' + slot;
    state.testStatus[slot] = { kind: 'pending', text: '正在测试连接…' };
    rerender();
    try {
      const data = await requestJson('/api/settings/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slot: slot,
          model: state.draft[fields.model] || '',
          reasoning: state.draft[fields.reasoning] || '',
        }),
      });
      const latency = data && Number.isFinite(Number(data.latencyMs))
        ? Math.max(0, Number(data.latencyMs))
        : null;
      const seconds = latency !== null ? (latency < 1000 ? latency + ' 毫秒' : (latency / 1000).toFixed(1) + ' 秒') : '';
      state.testStatus[slot] = { kind: 'success', text: seconds ? '响应正常（' + seconds + '）' : '响应正常' };
    } catch (error) {
      if (error && error.unauthorized) return;
      state.testStatus[slot] = {
        kind: 'error',
        text: '测试未通过：' + (error && error.message ? error.message : '请稍后重试'),
      };
    } finally {
      state.busyAction = '';
      rerender();
    }
  }

  function triggerDownload(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  async function loadAgentSettings() {
    if (state.agent.loading) return;
    state.agent.loading = true;
    try {
      const data = await requestJson('/api/settings/agent', { cache: 'no-store' });
      state.agent.data = data;
      state.agent.loading = false;
      rerender();
    } catch (error) {
      state.agent.loading = false;
      if (error && error.unauthorized) return;
      state.agent.feedback = { kind: 'error', text: '读取 Agent 配置失败：' + (error.message || '请重试') };
      rerender();
    }
  }

  async function savePrefs(root) {
    if (state.prefs.busy || !window.wb || typeof window.wb.save !== 'function') return;
    const staleInput = root.querySelector('[data-prefs-field="staleDays"]');
    const nearInput = root.querySelector('[data-prefs-field="nearDueDays"]');
    const showAppsInput = root.querySelector('[data-prefs-field="showAppsNav"]');
    const adjustInput = root.querySelector('[data-prefs-field="allowTaskAdjust"]');
    const gapInput = root.querySelector('[data-prefs-field="allowGapCreateTask"]');
    const schedInput = root.querySelector('[data-prefs-field="allowAutoSchedule"]');
    const staleDays = Math.max(1, Math.min(90, Math.round(Number(staleInput && staleInput.value) || 7)));
    const nearDueDays = Math.max(1, Math.min(30, Math.round(Number(nearInput && nearInput.value) || 3)));
    const showAppsNav = showAppsInput ? Boolean(showAppsInput.checked) : true;
    const todayPolicy = {
      allowTaskAdjust: adjustInput ? Boolean(adjustInput.checked) : true,
      allowGapCreateTask: gapInput ? Boolean(gapInput.checked) : true,
      allowAutoSchedule: schedInput ? Boolean(schedInput.checked) : false,
    };
    state.prefs.busy = true;
    state.prefs.feedback = null;
    rerender();
    try {
      const current = JSON.parse(JSON.stringify(readWbState()));
      if (!current.settings || typeof current.settings !== 'object') current.settings = {};
      current.settings.sentinel = { staleDays: staleDays, nearDueDays: nearDueDays };
      current.settings.showAppsNav = showAppsNav;
      current.settings.todayPolicy = todayPolicy;
      await window.wb.save(current);
      showSaveToast('已保存 · 提醒与建议设置', 'success');
    } catch (error) {
      showSaveToast('保存失败：' + (error && error.message ? error.message : '请稍后重试'), 'error');
    } finally {
      state.prefs.busy = false;
      rerender();
    }
  }

  async function rotateAgentToken() {
    if (state.agent.busy) return;
    state.agent.busy = true;
    state.agent.feedback = null;
    rerender();
    try {
      const data = await requestJson('/api/settings/agent/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      state.agent.freshToken = data.token || '';
      state.agent.data = data;
      state.agent.feedback = { kind: 'success', text: '新密钥已生成，请复制保存，退出页面后将不再展示明文。' };
    } catch (error) {
      if (error && error.unauthorized) return;
      state.agent.feedback = { kind: 'error', text: '生成 Token 失败：' + (error.message || '请稍后重试') };
    } finally {
      state.agent.busy = false;
      rerender();
    }
  }

  async function revokeAgentToken() {
    if (state.agent.busy) return;
    state.agent.busy = true;
    state.agent.feedback = null;
    rerender();
    try {
      const data = await requestJson('/api/settings/agent/token', { method: 'DELETE' });
      state.agent.freshToken = '';
      state.agent.data = data;
      state.agent.feedback = { kind: 'info', text: '已撤销当前 Agent Token。' };
    } catch (error) {
      if (error && error.unauthorized) return;
      state.agent.feedback = { kind: 'error', text: '撤销失败：' + (error.message || '请稍后重试') };
    } finally {
      state.agent.busy = false;
      rerender();
    }
  }

  async function toggleAgentDirectWrite(enabled) {
    if (state.agent.busy) return;
    state.agent.busy = true;
    state.agent.feedback = null;
    rerender();
    try {
      const data = await requestJson('/api/settings/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directWriteEnabled: Boolean(enabled) }),
      });
      state.agent.data = data;
      state.agent.feedback = {
        kind: 'success',
        text: data.directWriteEnabled ? '已开启受信任 Agent 直写权限（所有操作均有审计记录）' : '已切回仅建议模式（Agent 仅能提交至建议收件箱）',
      };
    } catch (error) {
      if (error && error.unauthorized) return;
      state.agent.feedback = { kind: 'error', text: '切换失败：' + (error.message || '请稍后重试') };
    } finally {
      state.agent.busy = false;
      rerender();
    }
  }

  async function runExport(format) {
    if (state.portability.busy) return;
    state.portability.busy = true;
    state.portability.feedback = null;
    rerender();
    try {
      const data = await requestJson('/api/export?format=' + encodeURIComponent(format), { cache: 'no-store' });
      const dateStr = new Date().toISOString().slice(0, 10);
      if (format === 'json') {
        triggerDownload('workbench-backup-' + dateStr + '.json', JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
        state.portability.feedback = { kind: 'success', text: '已导出 JSON 备份（含 ' + (data.counts ? data.counts.projects : 0) + ' 个项目、' + (data.counts ? data.counts.documents : 0) + ' 篇文档）' };
      } else {
        triggerDownload('workbench-archive-' + dateStr + '.md', data.bundleMarkdown || '', 'text/markdown;charset=utf-8');
        state.portability.feedback = { kind: 'success', text: '已导出可读 Markdown 归档（共汇总 ' + (data.fileCount || 0) + ' 份文件）' };
      }
    } catch (error) {
      if (error && error.unauthorized) return;
      state.portability.feedback = { kind: 'error', text: '导出失败：' + (error.message || '请稍后重试') };
    } finally {
      state.portability.busy = false;
      rerender();
    }
  }

  async function runImportPreview() {
    const p = state.portability;
    if (p.busy || !p.rawText) return;
    p.busy = true;
    p.feedback = null;
    rerender();
    try {
      const body = p.format === 'csv'
        ? { format: 'csv', kind: p.csvKind, text: p.rawText }
        : { format: 'json', payload: p.rawText };
      const data = await requestJson('/api/import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      p.preview = data;
      p.feedback = { kind: 'info', text: '预检完成，请核对数量与冲突策略后点击「确认导入合并」。' };
    } catch (error) {
      if (error && error.unauthorized) return;
      p.preview = null;
      p.feedback = { kind: 'error', text: '预检失败：' + (error.message || '请检查文件格式') };
    } finally {
      p.busy = false;
      rerender();
    }
  }

  async function runImportApply() {
    const p = state.portability;
    if (p.busy || !p.rawText || !p.preview) return;
    p.busy = true;
    p.feedback = null;
    rerender();
    try {
      const body = p.format === 'csv'
        ? { format: 'csv', kind: p.csvKind, text: p.rawText, strategy: p.strategy, baseRevision: p.preview.revision }
        : { format: 'json', payload: p.rawText, strategy: p.strategy, baseRevision: p.preview.revision };
      const data = await requestJson('/api/import/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (window.wb && typeof window.wb.refresh === 'function') {
        try { await window.wb.refresh(); } catch { /* non-fatal */ }
      }
      const imp = data.imported || {};
      p.preview = null;
      p.rawText = '';
      p.fileName = '';
      p.feedback = {
        kind: 'success',
        text: '导入完成（版本 v' + data.revision + '）：项目 ' + (imp.projects || 0) + '、任务 ' + (imp.tasks || 0) + '、随手记 ' + (imp.notes || 0) + '、日程 ' + (imp.events || 0) + '、文档 ' + (imp.documents || 0) + '，跳过 ' + (imp.skipped || 0) + '。',
      };
    } catch (error) {
      if (error && error.unauthorized) return;
      p.feedback = { kind: 'error', text: '导入失败：' + (error.message || '请稍后重试') };
    } finally {
      p.busy = false;
      rerender();
    }
  }

  async function handleAction(action, root) {
    if (!action) return;
    if (action === 'refresh') { await refresh(); return; }
    if (action === 'save') { await saveSettings(); return; }
    if (action === 'reset-chat') { await resetSettings('chat', '已恢复日常助手默认设置'); return; }
    if (action === 'reset-news') { await resetSettings('news', '已恢复新闻整理默认设置'); return; }
    if (action === 'reset-all') { await resetSettings('all', '已恢复全部默认设置'); return; }
    if (action === 'test-chat') { await testSlot('chat'); return; }
    if (action === 'test-news') { await testSlot('news'); return; }
    if (action === 'save-prefs') { await savePrefs(root); return; }
    if (action === 'agent-refresh') { await loadAgentSettings(); return; }
    if (action === 'agent-rotate-token') { await rotateAgentToken(); return; }
    if (action === 'agent-revoke-token') { await revokeAgentToken(); return; }
    if (action === 'agent-copy-token') {
      if (state.agent.freshToken && navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(state.agent.freshToken);
          state.agent.feedback = { kind: 'success', text: '已复制到剪贴板' };
          rerender();
        } catch { /* ignore */ }
      }
      return;
    }
    if (action === 'export-json') { await runExport('json'); return; }
    if (action === 'export-md') { await runExport('markdown'); return; }
    if (action === 'template-projects-csv') {
      triggerDownload('projects-template.csv', '\uFEFFname,client,owner,type,stage,priority,risk,due,bidDue,progress,nextStep\n示例售前项目,示例客户,我,客户方案交流,方案编制,高,中,2026-12-30,,已完成架构初稿,本周五提交报价\n', 'text/csv;charset=utf-8');
      return;
    }
    if (action === 'template-tasks-csv') {
      triggerDownload('tasks-template.csv', '\uFEFFtitle,projectName,module,priority,status,due,waiting,waitingFor,followUp\n确认核心交换机规格,示例售前项目,技术,高,todo,2026-12-25,false,,\n', 'text/csv;charset=utf-8');
      return;
    }
    if (action === 'import-preview') { await runImportPreview(); return; }
    if (action === 'import-apply') { await runImportApply(); return; }
  }

  function updateDirtyUi(root) {
    if (!root) return;
    const hint = root.querySelector('[data-settings-unsaved]');
    if (hint) hint.classList.toggle('hidden', !isDirty());
  }

  function afterRender(root) {
    if (!root) return;
    if (!root.dataset.wbSettingsBound) {
      root.dataset.wbSettingsBound = '1';
      root.addEventListener('click', function (event) {
        const button = event.target && event.target.closest
          ? event.target.closest('[data-settings-action]')
          : null;
        if (!button || !root.contains(button)) return;
        event.preventDefault();
        handleAction(button.dataset.settingsAction, root);
      });
      root.addEventListener('change', function (event) {
        const target = event.target;
        if (target && target.matches && target.matches('[data-prefs-field]')) {
          if (target.type === 'checkbox') {
            const wrap = target.closest('.settings-switch');
            const label = wrap ? wrap.querySelector('.settings-switch-text') : null;
            if (label) label.textContent = target.checked ? (target.dataset.prefsField === 'showAppsNav' ? '已启用' : '已开启') : (target.dataset.prefsField === 'showAppsNav' ? '已停用' : '已关闭');
          }
          savePrefs(root);
          return;
        }
        if (target && target.matches && target.matches('[data-ai-cap]')) {
          const capKey = target.dataset.aiCap;
          const label = capKey === 'memoryHistory' ? '参考记忆与过往工作记录' : '项目文档协作与草稿续写';
          saveAiToggle({ capabilities: { [capKey]: Boolean(target.checked) } }, label + (target.checked ? '已开启' : '已关闭'));
          return;
        }
        if (target && target.matches && target.matches('[data-ai-module]')) {
          const modKey = target.dataset.aiModule;
          const label = modKey === 'learning' ? '每日一知插件' : '新闻插件';
          saveAiToggle({ modules: { [modKey]: Boolean(target.checked) } }, label + (target.checked ? '已启用' : '已停用'));
          return;
        }
        if (target && target.matches && target.matches('[data-agent-direct-write]')) {
          toggleAgentDirectWrite(Boolean(target.checked));
          return;
        }
        if (target && target.matches && target.matches('[data-import-file]')) {
          const file = target.files && target.files[0];
          if (!file) return;
          state.portability.fileName = file.name;
          if (/\.csv$/i.test(file.name)) state.portability.format = 'csv';
          else if (/\.json$/i.test(file.name)) state.portability.format = 'json';
          const reader = new FileReader();
          reader.onload = function () {
            state.portability.rawText = typeof reader.result === 'string' ? reader.result : '';
            state.portability.preview = null;
            state.portability.feedback = { kind: 'info', text: '文件已加载，请点击「预览检查」。' };
            rerender();
          };
          reader.readAsText(file, 'utf-8');
          return;
        }
        if (target && target.matches && target.matches('[data-import-field]')) {
          const key = target.dataset.importField;
          if (key === 'format' || key === 'csvKind' || key === 'strategy') {
            state.portability[key] = target.value;
            if (key === 'format' || key === 'csvKind') state.portability.preview = null;
            rerender();
          }
          return;
        }
        const field = target && target.closest
          ? target.closest('[data-settings-field]')
          : null;
        if (!field || !root.contains(field)) return;
        const key = field.dataset.settingsField;
        if (!FIELDS.includes(key)) return;
        state.draft[key] = field.value;
        saveSettings();
      });
    }
    if (!state.data && !state.loading) loadSettings({});
    if (!state.agent.data && !state.agent.loading) loadAgentSettings();
  }

  // Sync optional plugin visibility on initial load without waiting to open Settings
  fetch('/api/settings/ai', { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null)
    .then(d => { if (d && d.modules) applyModuleNavVisibility(d.modules); })
    .catch(() => {});

  window.wbSettings = {
    render: render,
    afterRender: afterRender,
    refresh: refresh,
    toast: showSaveToast,
  };
})();
