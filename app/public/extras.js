(function () {
  'use strict';

  const POLL_INTERVAL_MS = 250;
  const MAX_MESSAGE_LENGTH = 20000;
  const MAX_IMAGES = 4;
  const MAX_IMAGE_RAW_BYTES = 10 * 1024 * 1024;
  const MAX_IMAGE_DATA_URL_CHARS = 1500000;
  const MAX_TOTAL_IMAGE_DATA_URL_CHARS = 3500000;
  const IMAGE_COMPRESS_MAX_SIDE = 1600;
  const IMAGE_COMPRESS_DIRECT_BYTES = 450 * 1024;
  const MAX_TEXT_FILES = 5;
  const MAX_TEXT_FILE_BYTES = 200 * 1024;
  const MAX_TEXT_FILE_CHARS = 30000;
  const MAX_TOTAL_TEXT_FILE_CHARS = 50000;
  const TEXT_FILE_ACCEPT = '.txt,.md,.markdown,.csv,.tsv,.json,.jsonl,.log,.yaml,.yml,.toml,.xml,.html,.htm,.css,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.sh,.bash,.sql,.ini,.conf,.cfg,.vue,.go,.rs,.java,.c,.cpp,.h,.hpp,text/plain,text/markdown,text/csv,application/json';
  const TEXT_FILE_EXT_RE = /\.(txt|md|markdown|csv|tsv|json|jsonl|log|yaml|yml|toml|xml|html|htm|css|js|mjs|cjs|ts|tsx|jsx|py|sh|bash|sql|ini|conf|cfg|vue|go|rs|java|c|cpp|h|hpp)$/i;
  const IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp|gif)$/i;
  const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

  const NOTE_CATEGORIES = ['客户沟通', '会议结论', '需求变更', '厂商反馈', '其他'];
  const PRIORITIES = ['高', '中', '低'];
  const RISKS = ['低', '中', '高', '紧急'];
  const PROJECT_STATUSES = [
    { value: 'active', label: '推进中' },
    { value: 'paused', label: '暂停' },
    { value: 'archived', label: '已归档' },
  ];
  const TASK_STATUSES = [
    { value: 'todo', label: '待办' },
    { value: 'doing', label: '进行中' },
    { value: 'done', label: '已完成' },
  ];
  const TYPE_LABELS = {
    create_task: '新建任务',
    update_task: '调整任务',
    create_project: '新建项目',
    project_progress: '更新进展',
    create_event: '新建日程',
    create_note: '新建随手记',
    decompose_tasks: '分解子任务',
    top3: '今日 TOP3',
    weekly_report: '周报草稿',
  };
  const SOURCE_LABELS = {
    chat: '对话',
    material: '材料分析',
    today: '今日建议',
    project_followup: '项目跟进',
    weekly: '周报生成',
  };

  let container = null;
  let scopeEl = null;
  let statusEl = null;
  let messagesEl = null;
  let inboxEl = null;
  let inboxCountEl = null;
  let selectAllEl = null;
  let bulkConfirmBtn = null;
  let bulkConfirmRoundBtn = null;
  let bulkIgnoreBtn = null;
  let inputEl = null;
  let sendBtn = null;
  let formEl = null;
  let quickModelSelect = null;
  let changesBtn = null;
  let changesDrawerEl = null;
  let changesListEl = null;
  let contextBarEl = null;
  let selectionPopEl = null;
  let attachmentsBarEl = null;
  let attachmentMetaEl = null;
  let plusBtn = null;
  let plusMenuEl = null;
  let plusMenuMainEl = null;
  let plusRefPanelEl = null;
  let plusRefSummaryEl = null;
  let refSelectEl = null;
  let refConsentEl = null;
  let refApplyBtn = null;
  let refClearBtn = null;
  let textFileInput = null;
  let imageFileInput = null;
  const generateButtons = new Map();

  let configured = false;
  let historyLoading = false;
  let sending = false;
  let generatingKind = '';
  let inboxBusy = false;
  let projectReady = false;
  let currentProjectId = '';
  let viewVersion = 0;
  let historyController = null;
  let sendController = null;
  let generateController = null;
  let actionController = null;

  let pendingInbox = [];
  let changeBatches = [];
  let changesDrawerOpen = false;
  let undoingBatchId = '';
  let selectedInboxIds = new Set();
  let currentRoundIds = new Set();
  let pendingImages = [];
  let pendingFiles = [];
  let activeReference = null;
  let activeScreenFocus = null;
  let pendingSelectionText = '';
  let latestUiContext = null;
  let plusMenuOpen = false;
  let plusRefMode = false;
  let dragDepth = 0;
  let pasteImageCounter = 0;

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function getState() {
    const wb = window.wb;
    if (!wb || typeof wb.getState !== 'function') {
      return { revision: 0, projects: [], tasks: [], notes: [], events: [], inbox: [], settings: {} };
    }
    try {
      const state = wb.getState();
      return isPlainObject(state) ? state : { revision: 0, projects: [], tasks: [], notes: [], events: [], inbox: [], settings: {} };
    } catch {
      return { revision: 0, projects: [], tasks: [], notes: [], events: [], inbox: [], settings: {} };
    }
  }

  function projectName(id) {
    if (!id) return '';
    const state = getState();
    const project = Array.isArray(state.projects)
      ? state.projects.find(item => item && item.id === id)
      : null;
    return project && project.name ? project.name : id;
  }

  function findProjectById(id) {
    if (!id) return null;
    const state = getState();
    return Array.isArray(state.projects)
      ? state.projects.find(item => item && item.id === id) || null
      : null;
  }

  function projectDisplay(id) {
    const project = findProjectById(id);
    if (!project) return id || '未指定项目';
    const num = project.num !== undefined && project.num !== null && project.num !== '' ? ` #${project.num}` : '';
    return `${project.name || project.id}${num}`;
  }

  function taskProjectId(task) {
    if (!task) return '';
    if (typeof task.projectId === 'string') return task.projectId;
    if (typeof task.pid === 'string') return task.pid;
    return '';
  }

  function projectStatusOf(project) {
    if (!project) return 'active';
    if (typeof project.status === 'string' && project.status) return project.status;
    return project.archived === true ? 'archived' : 'active';
  }

  function projectFieldValue(project, field) {
    if (!project) return '';
    if (field === 'stage') return typeof project.stage === 'string' ? project.stage : '';
    if (field === 'progress') return typeof project.progress === 'string' ? project.progress : '';
    if (field === 'nextStep') return typeof project.nextStep === 'string' ? project.nextStep : '';
    if (field === 'status') return projectStatusOf(project);
    if (field === 'waiting') {
      if (typeof project.waiting === 'boolean') return project.waiting;
      return Boolean(project.waitingFor || project.waitingOn);
    }
    if (field === 'waitingFor') return typeof project.waitingFor === 'string' && project.waitingFor
      ? project.waitingFor
      : typeof project.waitingOn === 'string' ? project.waitingOn : '';
    if (field === 'priority') return typeof project.priority === 'string' ? project.priority : '';
    if (field === 'risk') return typeof project.risk === 'string' ? project.risk : '';
    if (field === 'owner') return typeof project.owner === 'string' ? project.owner : '';
    if (field === 'client') return typeof project.client === 'string' ? project.client : '';
    if (field === 'followUp' || field === 'due' || field === 'bidDue') return typeof project[field] === 'string' ? project[field] : '';
    return '';
  }

  function progressDisplayValue(field, value) {
    if (field === 'waiting') return value ? '是' : '否';
    if (field === 'status') {
      const match = PROJECT_STATUSES.find(item => item.value === value);
      return match ? match.label : String(value || '');
    }
    return value === undefined || value === null ? '' : String(value);
  }

  function taskStatus(task) {
    if (task && task.status) return task.status;
    if (task && task.done) return 'done';
    return 'todo';
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function setStatus(text) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.state = text === '已连接' ? 'idle' : 'active';
  }

  function defaultStatus() {
    if (!configured) return '暂未连接';
    return '已连接';
  }

  function updateScopeLabel() {
    if (!scopeEl) return;
    if (currentProjectId) {
      const name = projectName(currentProjectId);
      scopeEl.textContent = name && name !== currentProjectId
        ? `项目：${name}`
        : `项目：${currentProjectId}`;
    } else {
      scopeEl.textContent = '全局会话';
    }
  }

  function hasComposerPayload() {
    return Boolean(
      (inputEl && inputEl.value.trim()) ||
      pendingImages.length ||
      pendingFiles.length ||
      pendingSelectionText
    );
  }

  function updateControls() {
    if (!container) return;
    container.dataset.configured = configured ? 'true' : 'false';
    const loading = historyLoading || !projectReady;
    const aiBusy = sending || Boolean(generatingKind);
    const inputDisabled = !configured || loading || aiBusy;
    if (inputEl) inputEl.disabled = inputDisabled;
    if (sendBtn) sendBtn.disabled = inputDisabled || !hasComposerPayload();
    if (plusBtn) plusBtn.disabled = inputDisabled;
    if (inputDisabled && plusMenuOpen) closePlusMenu();
    for (const [kind, button] of generateButtons.entries()) {
      const needsProject = kind === 'project_followup' && !currentProjectId;
      button.disabled = !configured || loading || aiBusy || needsProject;
    }
    if (textFileInput) textFileInput.disabled = aiBusy;
    if (imageFileInput) imageFileInput.disabled = aiBusy;
    if (inboxEl) {
      inboxEl.querySelectorAll('button').forEach(button => {
        button.disabled = inboxBusy;
      });
    }
    updateBulkControls();
  }

  function applyConfigured(value) {
    configured = Boolean(value);
    if (!configured) setStatus('聊天未连接 · 可在「设置 → 外部助手接入」配置你的 Agent');
    updateControls();
  }

  function scrollToBottom() {
    if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function renderMarkdownContent(containerEl, rawText) {
    const text = String(rawText || '');
    if (!text) {
      containerEl.replaceChildren();
      return;
    }
    const md = window.wbMarkdown;
    if (md && typeof md.renderInto === 'function') {
      md.renderInto(containerEl, text);
      return;
    }
    containerEl.replaceChildren();
    const p = makeElement('p', 'md-p', text);
    containerEl.append(p);
  }

  function renderMessageView(contentEl, role) {
    const text = String(contentEl._rawMarkdown || '');
    if (role === 'assistant') {
      if (contentEl._viewMode === 'raw') {
        contentEl.classList.remove('md-body');
        contentEl.replaceChildren();
        const pre = makeElement('pre', 'md-raw-source', text);
        contentEl.append(pre);
      } else {
        renderMarkdownContent(contentEl, text);
      }
    } else {
      contentEl.textContent = text;
    }
    contentEl.classList.toggle('hidden', !text);
  }

  function syncMessageTools(contentEl, role) {
    const toolsEl = contentEl && contentEl._toolsEl;
    if (!toolsEl) return;
    const text = String(contentEl._rawMarkdown || '').trim();
    const isPending = !text || text === '正在思考…' || text === '正在生成…';
    toolsEl.classList.toggle('hidden', role !== 'assistant' || isPending);
    const toggleBtn = contentEl._toggleBtn;
    if (toggleBtn) {
      toggleBtn.textContent = contentEl._viewMode === 'raw' ? '预览' : '原文';
    }
  }

  function setMessageContent(contentEl, role, content) {
    contentEl._rawMarkdown = String(content || '');
    if (role === 'assistant' && contentEl._viewMode !== 'raw') {
      contentEl._viewMode = 'rendered';
    }
    renderMessageView(contentEl, role);
    syncMessageTools(contentEl, role);
  }

  function appendMessage(role, content, meta = null) {
    const safeRole = role === 'user' || role === 'assistant' || role === 'error' ? role : 'assistant';
    const messageEl = makeElement('div', `assistant-msg assistant-msg-${safeRole}`);
    const contentEl = makeElement('div', 'assistant-msg-content');

    if (safeRole !== 'user') {
      const headEl = makeElement('div', 'assistant-msg-head');
      const roleEl = makeElement(
        'div',
        'assistant-msg-role muted small',
        safeRole === 'error' ? '提示' : 'Hermes'
      );
      headEl.append(roleEl);
      if (safeRole === 'assistant') {
        const toolsEl = makeElement('div', 'assistant-msg-tools hidden');
        const toggleBtn = makeElement('button', 'msg-tool-btn', '原文');
        toggleBtn.type = 'button';
        toggleBtn.title = '切换 Markdown 原文与预览';
        toggleBtn.addEventListener('click', () => {
          contentEl._viewMode = contentEl._viewMode === 'raw' ? 'rendered' : 'raw';
          renderMessageView(contentEl, 'assistant');
          syncMessageTools(contentEl, 'assistant');
        });
        const copyBtn = makeElement('button', 'msg-tool-btn', '复制');
        copyBtn.type = 'button';
        copyBtn.title = '复制回复原文';
        copyBtn.addEventListener('click', () => {
          const md = window.wbMarkdown;
          const raw = String(contentEl._rawMarkdown || '');
          if (md && typeof md.copyText === 'function') {
            md.copyText(raw).then(ok => md.flashButtonLabel(copyBtn, ok ? '已复制' : '失败'));
          } else if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(raw).catch(() => {});
          }
        });
        toolsEl.append(toggleBtn, copyBtn);
        headEl.append(toolsEl);
        contentEl._toolsEl = toolsEl;
        contentEl._toggleBtn = toggleBtn;
      }
      messageEl.append(headEl);
    }

    if (meta && isPlainObject(meta)) {
      const hasImages = Array.isArray(meta.images) && meta.images.length > 0;
      const hasFiles = Array.isArray(meta.files) && meta.files.length > 0;
      const hasRef = meta.reference && meta.reference.name;
      const hasFocus = meta.focused && meta.focused.label;
      const hasSelection = typeof meta.selectionText === 'string' && meta.selectionText.length > 0;
      if (hasImages || hasFiles || hasRef || hasFocus || hasSelection) {
        const metaRow = makeElement('div', 'assistant-msg-attachments');
        if (hasFocus) {
          const kLabel = meta.focused.kind === 'task' ? '聚焦任务' : meta.focused.kind === 'note' ? '聚焦随手记' : meta.focused.kind === 'review' ? '聚焦复盘' : '聚焦项目';
          metaRow.append(makeElement('span', 'assistant-msg-pill assistant-msg-pill-ctx', `${kLabel}：${meta.focused.label}`));
        }
        if (hasSelection) {
          metaRow.append(makeElement('span', 'assistant-msg-pill assistant-msg-pill-ctx', `引用选区（${meta.selectionText.length}字）`));
        }
        if (hasRef) {
          metaRow.append(makeElement('span', 'assistant-msg-pill assistant-msg-pill-ref', `引用：${meta.reference.name}`));
        }
        if (hasImages) {
          for (const image of meta.images) {
            const thumb = makeElement('span', 'assistant-msg-thumb');
            const img = document.createElement('img');
            img.src = image.dataUrl;
            img.alt = image.name || '图片';
            img.title = image.name || '图片';
            thumb.append(img);
            metaRow.append(thumb);
          }
        }
        if (hasFiles) {
          for (const file of meta.files) {
            metaRow.append(makeElement('span', 'assistant-msg-pill', `${file.name}（${file.chars}字）`));
          }
        }
        messageEl.append(metaRow);
      }
    }

    setMessageContent(contentEl, safeRole, content);
    messageEl.append(contentEl);
    if (safeRole === 'user') messagesEl.querySelectorAll('.assistant-retry').forEach(button => button.remove());
    messagesEl.append(messageEl);
    scrollToBottom();
    return { messageEl, contentEl };
  }

  function appendRelatedLinks(messageEl, links) {
    if (!messageEl || !Array.isArray(links) || !links.length) return;
    messageEl.querySelector('.assistant-msg-links')?.remove();
    const row = makeElement('div', 'assistant-msg-links');
    for (const link of links) {
      if (!link || !link.id || !link.label) continue;
      const btn = makeElement('button', 'assistant-link-chip');
      btn.type = 'button';
      btn.title = link.kind === 'project' ? `打开项目：${link.label}` : `定位任务：${link.label}`;
      btn.textContent = `↗ ${link.label}`;
      btn.addEventListener('click', () => {
        if (window.wb && typeof window.wb.navigate === 'function') {
          window.wb.navigate(link);
        }
      });
      row.append(btn);
    }
    if (row.childElementCount) messageEl.append(row);
  }

  function opBadgeInfo(op) {
    if (op === 'create') return { label: '+ 新增', cls: 'is-create' };
    if (op === 'complete') return { label: '✓ 完成', cls: 'is-complete' };
    if (op === 'archive') return { label: '✓ 归档', cls: 'is-archive' };
    return { label: '~ 修改', cls: 'is-update' };
  }

  function suggestionOpInfo(item) {
    const type = item.type || item.suggestionType || item.kind || '';
    const payload = isPlainObject(item.payload) ? item.payload : {};
    if (type === 'create_task' || type === 'decompose_tasks' || type === 'create_project' || type === 'create_event' || type === 'create_note') {
      return opBadgeInfo('create');
    }
    if (type === 'update_task' && payload.status === 'done') return opBadgeInfo('complete');
    if (type === 'project_progress' && payload.status === 'archived') return opBadgeInfo('archive');
    return opBadgeInfo('update');
  }

  function cleanSuggestionTitle(item) {
    const type = item.type || item.suggestionType || item.kind || '';
    const raw = String(item.title || TYPE_LABELS[type] || '待确认项').trim();
    const prefix = TYPE_LABELS[type] ? `${TYPE_LABELS[type]} · ` : '';
    if (prefix && raw.startsWith(prefix)) {
      const stripped = raw.slice(prefix.length).trim();
      if (stripped) return stripped;
    }
    return raw;
  }

  function buildStructuredDiffRows(rows) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const list = makeElement('div', 'assistant-diff-list');
    for (const row of rows) {
      if (!row) continue;
      const line = makeElement('div', 'assistant-diff-row');
      if (row.label) {
        line.append(makeElement('span', 'assistant-diff-key', row.label));
      }
      const valWrap = makeElement('span', 'assistant-diff-val');
      if (row.before !== undefined && row.before !== null) {
        valWrap.append(
          makeElement('span', 'assistant-diff-old', String(row.before || '（空）')),
          makeElement('span', 'assistant-diff-arrow', ' → '),
          makeElement('span', 'assistant-diff-new', String(row.after || '（空）'))
        );
      } else {
        valWrap.append(makeElement('span', 'assistant-diff-new', String(row.after || '')));
      }
      line.append(valWrap);
      list.append(line);
    }
    return list.childElementCount ? list : null;
  }

  function extractInboxDiffRows(item) {
    const type = item.type || item.suggestionType || item.kind || '';
    const payload = isPlainObject(item.payload) ? item.payload : {};
    const rows = [];

    if ((type === 'update_task' || type === 'project_progress') && Array.isArray(item.changes) && item.changes.length) {
      for (const ch of item.changes) {
        if (!ch) continue;
        const beforeText = ch.beforeLabel !== undefined ? ch.beforeLabel : String(ch.before ?? '（空）');
        const afterText = ch.afterLabel !== undefined ? ch.afterLabel : String(ch.after ?? '（空）');
        rows.push({
          label: ch.label || ch.field || '字段',
          before: beforeText || '（空）',
          after: afterText || '（空）',
        });
      }
      if (item.impact && item.impact.complete && item.impact.summary) {
        rows.push({ label: '连带影响', after: item.impact.summary });
      }
      return rows;
    }

    if (type === 'create_task') {
      if (payload.due) rows.push({ label: '截止日', after: payload.due });
      if (payload.priority) rows.push({ label: '优先级', after: payload.priority });
      if (payload.waiting && payload.waitingFor) rows.push({ label: '等待', after: payload.waitingFor });
      if (payload.followUp) rows.push({ label: '跟进日', after: payload.followUp });
      if (payload.module) rows.push({ label: '模块', after: payload.module });
      return rows;
    }

    if (type === 'create_project') {
      if (payload.type) rows.push({ label: '类型', after: payload.type });
      if (payload.stage) rows.push({ label: '阶段', after: payload.stage });
      if (payload.client) rows.push({ label: '客户', after: payload.client });
      if (payload.bidDue || payload.due) rows.push({ label: '截止', after: payload.bidDue || payload.due });
      return rows;
    }

    if (type === 'create_event') {
      const timeStr = [payload.date, payload.start ? `${payload.start}${payload.end ? `–${payload.end}` : ''}` : '全天'].filter(Boolean).join(' ');
      if (timeStr) rows.push({ label: '时间', after: timeStr });
      if (payload.note) rows.push({ label: '备注', after: String(payload.note).slice(0, 60) });
      return rows;
    }

    if (type === 'create_note') {
      if (payload.category) rows.push({ label: '分类', after: payload.category });
      if (payload.text && String(payload.text).length > 36) {
        rows.push({ label: '内容', after: String(payload.text).slice(0, 90) + (String(payload.text).length > 90 ? '…' : '') });
      }
      return rows;
    }

    if (type === 'decompose_tasks' && Array.isArray(payload.tasks)) {
      payload.tasks.slice(0, 6).forEach((t, idx) => {
        if (!t || !t.title) return;
        const meta = [t.priority, t.due].filter(Boolean).join(' · ');
        rows.push({ label: `#${idx + 1}`, after: meta ? `${t.title}（${meta}）` : t.title });
      });
      if (payload.tasks.length > 6) {
        rows.push({ label: '其余', after: `另有 ${payload.tasks.length - 6} 项子任务` });
      }
      return rows;
    }

    if (type === 'top3' && Array.isArray(payload.taskIds)) {
      const state = getState();
      const tasks = Array.isArray(state && state.tasks) ? state.tasks : [];
      payload.taskIds.slice(0, 3).forEach((tid, idx) => {
        const found = tasks.find(t => t && t.id === tid);
        rows.push({ label: `0${idx + 1}`, after: (found && found.title) || tid });
      });
      return rows;
    }

    if (type === 'weekly_report') {
      if (payload.periodKey) rows.push({ label: '周期', after: String(payload.periodKey).replace(/^weekly:/, '') });
      if (payload.content) rows.push({ label: '篇幅', after: `${String(payload.content).trim().length} 字` });
      return rows;
    }

    if (item.summary) {
      rows.push({ label: '说明', after: item.summary });
    }
    return rows;
  }

  function formatShortClock(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }

  function currentStateRevision() {
    const st = getState();
    return Number.isSafeInteger(st && st.revision) ? st.revision : 0;
  }

  function isBatchUndoable(batch) {
    if (!batch || batch.undone) return false;
    return currentStateRevision() === Number(batch.afterRevision);
  }

  function navigateToChangeEntry(entry) {
    if (!entry || !window.wb || typeof window.wb.navigate !== 'function') return;
    if (entry.entity === 'project') {
      window.wb.navigate({ kind: 'project', id: entry.id || entry.projectId });
    } else if (entry.entity === 'task') {
      window.wb.navigate({ kind: 'task', id: entry.id, projectId: entry.projectId || '' });
    } else if (entry.entity === 'note') {
      window.wb.navigate({ kind: 'note', id: entry.id });
    } else if (entry.entity === 'review') {
      window.wb.navigate({ kind: 'review' });
    } else if (entry.entity === 'focus' || entry.entity === 'event') {
      window.wb.navigate({ kind: entry.entity });
    } else if (entry.projectId) {
      window.wb.navigate({ kind: 'project', id: entry.projectId });
    }
  }

  function buildChangeReceiptCard(batch) {
    const undone = Boolean(batch && batch.undone);
    const entries = Array.isArray(batch && batch.entries) ? batch.entries : [];
    const card = makeElement('div', `assistant-receipt-card${undone ? ' is-undone' : ''}`);
    card.dataset.batchId = batch.batchId || '';

    const head = makeElement('div', 'assistant-receipt-head');
    const titleWrap = makeElement('div', 'assistant-receipt-title');
    titleWrap.append(
      makeElement('span', `assistant-receipt-dot${undone ? ' is-undone' : ''}`),
      makeElement('strong', '', undone ? `已撤销 · 共 ${entries.length} 项` : `已生效 · 共 ${entries.length} 项`)
    );
    const clock = formatShortClock(batch.createdAt);
    if (clock) titleWrap.append(makeElement('span', 'assistant-receipt-time muted small', clock));
    head.append(titleWrap);

    const actionsWrap = makeElement('div', 'assistant-receipt-head-actions');
    if (undone) {
      actionsWrap.append(makeElement('span', 'assistant-receipt-undone-tag', '已还原'));
    } else if (isBatchUndoable(batch)) {
      const undoBtn = makeElement(
        'button',
        'assistant-receipt-undo-btn',
        undoingBatchId === batch.batchId ? '撤销中…' : '撤销本次写入'
      );
      undoBtn.type = 'button';
      undoBtn.disabled = Boolean(undoingBatchId);
      undoBtn.title = '一键撤销刚刚确认的这一批修改（仅在后续无新改动时可用）';
      undoBtn.addEventListener('click', () => undoChangeBatch(batch.batchId));
      actionsWrap.append(undoBtn);
    }
    head.append(actionsWrap);
    card.append(head);

    const list = makeElement('div', 'assistant-receipt-list');
    for (const entry of entries) {
      if (!entry) continue;
      const itemEl = makeElement('div', 'assistant-receipt-item');
      const top = makeElement('div', 'assistant-receipt-item-top');
      const opInfo = opBadgeInfo(entry.op);
      const opTag = makeElement('span', `assistant-op-tag ${opInfo.cls}`, opInfo.label);
      const nameEl = makeElement('span', 'assistant-receipt-name', entry.title || entry.message || '工作台变更');
      nameEl.title = entry.title || '';
      top.append(opTag, nameEl);

      const canLocate = !undone && Boolean(
        entry.id || entry.projectId || entry.entity === 'review' || entry.entity === 'focus' || entry.entity === 'event'
      );
      if (canLocate) {
        const locBtn = makeElement('button', 'assistant-receipt-locate', '↗ 定位');
        locBtn.type = 'button';
        locBtn.title = '在左侧主界面中定位查看';
        locBtn.addEventListener('click', () => navigateToChangeEntry(entry));
        top.append(locBtn);
      }
      itemEl.append(top);

      if (entry.projectName && entry.entity !== 'project') {
        itemEl.append(makeElement('div', 'assistant-receipt-proj muted small', `项目：${entry.projectName}`));
      }
      const diffEl = buildStructuredDiffRows(entry.changes);
      if (diffEl) itemEl.append(diffEl);
      list.append(itemEl);
    }
    card.append(list);
    return card;
  }

  function appendChangeReceipt(batch, { scroll = true } = {}) {
    if (!messagesEl || !batch || !Array.isArray(batch.entries) || !batch.entries.length) return null;
    messagesEl.querySelector('.assistant-chat-empty')?.remove();
    const existing = batch.batchId
      ? messagesEl.querySelector(`.assistant-receipt-card[data-batch-id="${CSS.escape(batch.batchId)}"]`)
      : null;
    const card = buildChangeReceiptCard(batch);
    if (existing) existing.replaceWith(card);
    else messagesEl.append(card);
    if (scroll) scrollToBottom();
    return card;
  }

  function renderChangesDrawer() {
    if (changesBtn) {
      const activeCount = changeBatches.filter(b => b && !b.undone).length;
      changesBtn.textContent = activeCount ? `变更 ${activeCount}` : '变更';
      changesBtn.classList.toggle('is-active', changesDrawerOpen);
      changesBtn.setAttribute('aria-expanded', String(changesDrawerOpen));
    }
    if (!changesDrawerEl || !changesListEl) return;
    changesDrawerEl.classList.toggle('hidden', !changesDrawerOpen);
    if (!changesDrawerOpen) return;
    changesListEl.replaceChildren();
    if (!changeBatches.length) {
      changesListEl.append(makeElement('div', 'assistant-changes-empty muted small', '当前会话还没有确认写入的 AI 变更记录。'));
      return;
    }
    const sorted = changeBatches.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    for (const batch of sorted) {
      changesListEl.append(buildChangeReceiptCard(batch));
    }
  }

  function syncReceiptUndoAvailability() {
    const rev = currentStateRevision();
    for (const batch of changeBatches) {
      if (!batch) continue;
      batch.canUndo = !batch.undone && rev === Number(batch.afterRevision);
      if (messagesEl && batch.batchId) {
        const el = messagesEl.querySelector(`.assistant-receipt-card[data-batch-id="${CSS.escape(batch.batchId)}"]`);
        if (el) el.replaceWith(buildChangeReceiptCard(batch));
      }
    }
    if (changesDrawerOpen) renderChangesDrawer();
  }

  async function undoChangeBatch(batchId) {
    if (!batchId || undoingBatchId || inboxBusy || historyLoading) return;
    const version = viewVersion;
    undoingBatchId = batchId;
    syncReceiptUndoAvailability();
    setStatus('正在撤销本次写入…');
    try {
      const response = await fetch('/api/extra/inbox/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ batchId }),
      });
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (version !== viewVersion) return;
      if (!response.ok) {
        const msg = data && data.error && data.error.message ? data.error.message : '撤销失败，请刷新后重试。';
        setStatus(msg);
        return;
      }
      if (data && data.batch) {
        const idx = changeBatches.findIndex(b => b && b.batchId === batchId);
        if (idx >= 0) changeBatches[idx] = data.batch;
        else changeBatches.push(data.batch);
      }
      if (data && data.state) {
        await syncWorkbenchState(data.state, version);
      }
      if (version !== viewVersion) return;
      setStatus((data && data.message) || '已撤销本次写入。');
    } catch {
      if (version !== viewVersion) return;
      setStatus('网络请求失败，撤销未完成。');
    } finally {
      if (version === viewVersion) {
        undoingBatchId = '';
        syncReceiptUndoAvailability();
        renderChangesDrawer();
      }
    }
  }

  function clearMessages() {
    if (messagesEl) messagesEl.replaceChildren();
  }

  function renderHistory(messages, batches = []) {
    clearMessages();
    const timeline = [];
    if (Array.isArray(messages)) {
      for (const item of messages) {
        if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
        if (typeof item.content !== 'string') continue;
        timeline.push({ kind: 'msg', ts: String(item.createdAt || ''), order: Number(item.id) || 0, item });
      }
    }
    if (Array.isArray(batches)) {
      for (const batch of batches) {
        if (!batch || !Array.isArray(batch.entries) || !batch.entries.length) continue;
        timeline.push({ kind: 'batch', ts: String(batch.createdAt || ''), order: Number(batch.afterRevision) || 0, batch });
      }
    }
    if (!timeline.length) {
      const empty = makeElement('div', 'assistant-chat-empty muted small', '可以在这里聊天、粘贴截图或上传文件来整理进展与提取任务。');
      messagesEl.append(empty);
      return;
    }
    timeline.sort((a, b) => {
      if (a.ts && b.ts && a.ts !== b.ts) return a.ts.localeCompare(b.ts);
      if (a.kind !== b.kind) return a.kind === 'msg' ? -1 : 1;
      return a.order - b.order;
    });
    for (const node of timeline) {
      if (node.kind === 'msg') {
        appendMessage(node.item.role, node.item.content);
      } else {
        appendChangeReceipt(node.batch, { scroll: false });
      }
    }
    scrollToBottom();
  }

  function abortRequests() {
    const list = [historyController, sendController, generateController, actionController];
    for (const controller of list) {
      if (!controller) continue;
      try { controller.abort(); } catch { /* ignore */ }
    }
    historyController = null;
    sendController = null;
    generateController = null;
    actionController = null;
  }

  function filterInboxForScope(state, projectId) {
    const items = Array.isArray(state && state.inbox) ? state.inbox : [];
    return items.filter(item => {
      if (!isPlainObject(item)) return false;
      if (item.status && item.status !== 'pending') return false;
      const scope = typeof item.scopeProjectId === 'string'
        ? item.scopeProjectId
        : isPlainObject(item.source) && typeof item.source.projectId === 'string'
          ? item.source.projectId
          : '';
      return scope === projectId;
    });
  }

  async function syncWorkbenchState(nextState, version) {
    if (!isPlainObject(nextState)) return null;
    const wb = window.wb;
    if (!wb || typeof wb.acceptSaved !== 'function') return nextState;
    let saved = null;
    try {
      saved = await wb.acceptSaved(nextState);
    } catch {
      saved = null;
    }
    if (version !== viewVersion) return null;
    return isPlainObject(saved) ? saved : nextState;
  }

  function pruneCurrentRoundIds() {
    const existing = new Set(pendingInbox.map(item => item && item.id));
    currentRoundIds = new Set(Array.from(currentRoundIds).filter(id => existing.has(id)));
  }

  function latestRoundIds(items) {
    const list = Array.isArray(items) ? items.filter(item => isPlainObject(item) && item.id) : [];
    if (!list.length) return new Set();
    const keyOf = item => {
      const source = isPlainObject(item.source) ? item.source : {};
      const raw = source.assistantMessageId || source.messageId || item.roundId || '';
      if (raw !== '' && raw !== undefined && raw !== null) return String(raw);
      return String(item.createdAt || '');
    };
    let bestKey = '';
    let bestItems = [];
    for (const item of list) {
      const key = keyOf(item);
      if (!bestItems.length) {
        bestKey = key;
        bestItems = [item];
        continue;
      }
      const numeric = /^\d+$/.test(key) && /^\d+$/.test(bestKey);
      const comparison = numeric ? Number(key) - Number(bestKey) : key.localeCompare(bestKey);
      if (comparison > 0) {
        bestKey = key;
        bestItems = [item];
      } else if (comparison === 0) {
        bestItems.push(item);
      }
    }
    return new Set(bestItems.map(item => item.id));
  }

  async function applyBackendResult(data, version, fallbackItems, options = {}) {
    let state = null;
    if (data && isPlainObject(data.state)) {
      state = await syncWorkbenchState(data.state, version);
    }
    if (version !== viewVersion) return null;
    if (state && Array.isArray(state.inbox)) {
      pendingInbox = filterInboxForScope(state, currentProjectId);
    } else if (Array.isArray(fallbackItems) && fallbackItems.length) {
      const existingIds = new Set(pendingInbox.map(item => item && item.id));
      pendingInbox = pendingInbox.slice();
      for (const item of fallbackItems) {
        if (isPlainObject(item) && item.id && !existingIds.has(item.id)) {
          pendingInbox.push(item);
          existingIds.add(item.id);
        }
      }
    }
    if (options.newRound && Array.isArray(fallbackItems)) {
      const pendingIds = new Set(pendingInbox.map(item => item && item.id));
      const ids = new Set();
      for (const item of fallbackItems) {
        if (isPlainObject(item) && item.id && pendingIds.has(item.id)) ids.add(item.id);
      }
      currentRoundIds = ids;
      const opener=inboxEl?.parentElement?.querySelector('button[aria-expanded=false]');if(ids.size)opener?.click();
    } else {
      pruneCurrentRoundIds();
    }
    const existing = new Set(pendingInbox.map(item => item && item.id));
    selectedInboxIds = new Set(Array.from(selectedInboxIds).filter(id => existing.has(id)));
    renderInbox();
    updateScopeLabel();
    return state;
  }

  function renderInbox() {
    if (!inboxEl) return;
    inboxEl.replaceChildren();
    if(inboxEl.parentElement)inboxEl.parentElement.hidden=!pendingInbox.length;
    const items = Array.isArray(pendingInbox) ? pendingInbox.slice().reverse() : [];
    if (inboxCountEl) inboxCountEl.textContent = String(items.length);
    if (!items.length) {
      inboxEl.append(makeElement('div', 'assistant-inbox-empty muted small', '暂无建议。确认后才会更新工作台。'));
      updateBulkControls();
      updateControls();
      return;
    }
    for (const item of items) {
      inboxEl.append(buildInboxCard(item));
    }
    updateBulkControls();
    updateControls();
  }

  function clearInbox() {
    pendingInbox = [];
    selectedInboxIds = new Set();
    currentRoundIds = new Set();
    renderInbox();
  }

  function updateBulkControls() {
    const count = selectedInboxIds.size;
    if (selectAllEl) {
      selectAllEl.checked = pendingInbox.length > 0 && count === pendingInbox.length;
      selectAllEl.indeterminate = count > 0 && count < pendingInbox.length;
      selectAllEl.disabled = pendingInbox.length === 0;
    }
    if (bulkConfirmBtn) {
      bulkConfirmBtn.disabled = inboxBusy || count === 0;
      bulkConfirmBtn.textContent = count ? `批量确认（${count}）` : '批量确认';
    }
    if (bulkConfirmRoundBtn) {
      const pendingIds = new Set(pendingInbox.map(item => item && item.id));
      const roundCount = Array.from(currentRoundIds).filter(id => pendingIds.has(id)).length;
      bulkConfirmRoundBtn.disabled = inboxBusy || roundCount === 0;
      bulkConfirmRoundBtn.textContent = roundCount ? `确认本轮（${roundCount}）` : '确认本轮';
    }
    if (bulkIgnoreBtn) {
      bulkIgnoreBtn.disabled = inboxBusy || count === 0;
      bulkIgnoreBtn.textContent = count ? `批量忽略（${count}）` : '批量忽略';
    }
  }

  function makeField(labelText, control, className, beforeText) {
    const label = makeElement('label', `assistant-field${className ? ` ${className}` : ''}`);
    const span = makeElement('span', 'assistant-field-label', labelText);
    label.append(span);
    if (beforeText !== undefined) {
      label.append(makeElement('span', 'assistant-field-before muted small', `当前：${beforeText === '' || beforeText === undefined || beforeText === null ? '（空）' : beforeText}`));
    }
    label.append(control);
    return label;
  }

  function makeInput(field, value, options = {}) {
    const tag = options.tag || 'input';
    const el = document.createElement(tag);
    el.className = 'assistant-field-input';
    el.dataset.inboxField = field;
    if (tag === 'textarea') {
      el.rows = String(options.rows || 2);
      el.value = value === undefined || value === null ? '' : String(value);
    } else {
      el.type = options.type || 'text';
      if (options.type === 'checkbox') el.checked = Boolean(value);
      else el.value = value === undefined || value === null ? '' : String(value);
    }
    if (options.maxLength) el.maxLength = options.maxLength;
    if (options.placeholder) el.placeholder = options.placeholder;
    return el;
  }

  function projectFields(payload,creating) {
    const {types,stagesOf}=window.workflowCatalog;
    const id=payload.projectId||currentProjectId;
    const select=creating ? makeSelect('type',types.includes(payload.type)?payload.type:'',[{value:'',label:'请选择类型'},...simpleOptions(types)]) : makeSelect('projectId',id,projectOptions(id,false));
    const stage=makeSelect('stage','',[]);
    function sync(initial) {
      const p=creating?{type:select.value}:(getState().projects||[]).find(x=>x.id===select.value);
      const options=p?stagesOf(p):[];
      stage.replaceChildren(new Option(creating?'待确认':'保留原阶段',''),...options.map(s=>new Option(s,s)));
      if(initial && options.includes(payload.stage))stage.value=payload.stage;
    }
    sync(true);select.addEventListener('change',()=>sync(false));
    return [makeField(creating?'项目类型':'所属项目',select),makeField('建议阶段',stage)];
  }
  function makeSelect(field, value, options) {
    const select = document.createElement('select');
    select.className = 'assistant-field-input';
    select.dataset.inboxField = field;
    const current = value === undefined || value === null ? '' : String(value);
    let found = false;
    for (const option of options) {
      const opt = document.createElement('option');
      opt.value = String(option.value);
      opt.textContent = option.label;
      if (String(option.value) === current) {
        opt.selected = true;
        found = true;
      }
      select.append(opt);
    }
    if (!found && current) {
      const opt = document.createElement('option');
      opt.value = current;
      opt.textContent = `（不存在）${current}`;
      opt.selected = true;
      select.append(opt);
    }
    return select;
  }

  function makeCheckbox(labelText, field, checked) {
    const label = makeElement('label', 'assistant-check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.inboxField = field;
    input.checked = Boolean(checked);
    label.append(input, makeElement('span', '', labelText));
    return label;
  }

  function simpleOptions(values) {
    return values.map(value => ({ value, label: value }));
  }

  function projectOptions(currentValue, allowEmpty, emptyLabel) {
    const options = [];
    if (allowEmpty) options.push({ value: '', label: emptyLabel || '不关联项目' });
    const state = getState();
    const seen = new Set();
    for (const project of Array.isArray(state.projects) ? state.projects : []) {
      if (!project || typeof project.id !== 'string') continue;
      options.push({ value: project.id, label: project.name || project.id });
      seen.add(project.id);
    }
    if (currentValue && !seen.has(currentValue)) {
      options.push({ value: currentValue, label: `（不存在）${currentValue}` });
    }
    return options;
  }

  function taskOptions(currentValue) {
    const state = getState();
    const options = [{ value: '', label: '（空）' }];
    const seen = new Set();
    const tasks = Array.isArray(state.tasks) ? state.tasks.slice() : [];
    tasks.sort((a, b) => {
      const ad = taskStatus(a) === 'done' ? 1 : 0;
      const bd = taskStatus(b) === 'done' ? 1 : 0;
      if (ad !== bd) return ad - bd;
      return String(a && a.title || '').localeCompare(String(b && b.title || ''), 'zh-Hans-CN');
    });
    for (const task of tasks) {
      if (!task || typeof task.id !== 'string') continue;
      options.push({
        value: task.id,
        label: `${task.title || '未命名任务'} · ${projectName(task.projectId || '')} · ${taskStatus(task) === 'done' ? '已完成' : taskStatus(task)}`,
      });
      seen.add(task.id);
    }
    if (currentValue && !seen.has(currentValue)) {
      options.push({ value: currentValue, label: `（不存在）${currentValue}` });
    }
    return options;
  }

  function appendTaskFields(parent, task, prefix) {
    const t = isPlainObject(task) ? task : {};
    parent.append(
      makeField('标题', makeInput('title', t.title || '', { maxLength: 240, placeholder: '子任务标题' })),
      makeField('模块', makeInput('module', t.module || '', { maxLength: 100 })),
      makeField('优先级', makeSelect('priority', t.priority || '中', simpleOptions(PRIORITIES))),
      makeField('状态', makeSelect('status', t.status || 'todo', TASK_STATUSES)),
      makeField('截止', makeInput('due', t.due || t.dueDate || '', { type: 'date' })),
      makeField('跟进', makeInput('followUp', t.followUp || t.followUpDate || '', { type: 'date' })),
      makeField('安排日期', makeInput('scheduledDate', t.scheduledDate || '', { type: 'date' })),
      makeField('开始', makeInput('scheduledStart', t.scheduledStart || '', { type: 'time' })),
      makeField('结束', makeInput('scheduledEnd', t.scheduledEnd || '', { type: 'time' })),
      makeCheckbox('等待中', 'waiting', t.waiting),
      makeField('等待对象', makeInput('waitingFor', t.waitingFor || '', { maxLength: 200 })),
      makeField('延期原因', makeInput('delayReason', t.delayReason || '', { maxLength: 300 }))
    );
    if (prefix) parent.dataset.prefix = prefix;
  }

  function beforeValueFor(item, project, field) {
    if (isPlainObject(item) && isPlainObject(item.before) && Object.prototype.hasOwnProperty.call(item.before, field)) {
      return item.before[field];
    }
    return projectFieldValue(project, field);
  }

  function makeProgressCheckbox(labelText, field, checked, beforeText) {
    const wrap = makeElement('div', 'assistant-field');
    wrap.append(
      makeElement('span', 'assistant-field-label', labelText),
      makeElement('span', 'assistant-field-before muted small', `当前：${beforeText}`)
    );
    const label = makeElement('label', 'assistant-check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.inboxField = field;
    input.checked = Boolean(checked);
    label.append(input, makeElement('span', '', '确认后设为是'));
    wrap.append(label);
    return wrap;
  }

  function buildProjectProgressFields(payload, card, item) {
    const { stagesOf } = window.workflowCatalog;
    const p = isPlainObject(payload) ? payload : {};
    const has = key => Object.prototype.hasOwnProperty.call(p, key);
    const fields = makeElement('div', 'assistant-inbox-fields');
    const initialProjectId = p.projectId || currentProjectId || '';
    let project = findProjectById(initialProjectId);
    const projectSelect = makeSelect('projectId', initialProjectId, projectOptions(initialProjectId, false));
    fields.append(makeField('所属项目', projectSelect, '', projectDisplay(initialProjectId)));
    const stageSelect = makeSelect('stage', '', []);
    fields.append(makeField('阶段', stageSelect, '', progressDisplayValue('stage', beforeValueFor(item, project, 'stage'))));
    const progressValue = has('progress') ? p.progress || '' : beforeValueFor(item, project, 'progress');
    const nextValue = has('nextStep') ? p.nextStep || '' : beforeValueFor(item, project, 'nextStep');
    const statusInitial = has('status') ? p.status : (projectFieldValue(project, 'status') || 'active');
    const waitingInitial = has('waiting') ? Boolean(p.waiting) : Boolean(beforeValueFor(item, project, 'waiting'));
    const waitingForValue = has('waitingFor') ? p.waitingFor || '' : beforeValueFor(item, project, 'waitingFor');
    const followValue = has('followUp') ? p.followUp || '' : beforeValueFor(item, project, 'followUp');
    const dueValue = has('due') ? p.due || '' : beforeValueFor(item, project, 'due');
    const bidDueValue = has('bidDue') ? p.bidDue || '' : beforeValueFor(item, project, 'bidDue');
    const priorityInitial = has('priority') ? p.priority : (projectFieldValue(project, 'priority') || '中');
    const riskInitial = has('risk') ? p.risk : (projectFieldValue(project, 'risk') || '低');
    const ownerValue = has('owner') ? p.owner || '' : beforeValueFor(item, project, 'owner');
    const clientValue = has('client') ? p.client || '' : beforeValueFor(item, project, 'client');

    fields.append(
      makeField('状态', makeSelect('status', statusInitial, PROJECT_STATUSES), '', progressDisplayValue('status', beforeValueFor(item, project, 'status'))),
      makeField('进展描述', makeInput('progress', progressValue, { tag: 'textarea', rows: 3, maxLength: 4000 }), '', beforeValueFor(item, project, 'progress')),
      makeField('下一步计划', makeInput('nextStep', nextValue, { tag: 'textarea', rows: 2, maxLength: 2000 }), '', beforeValueFor(item, project, 'nextStep')),
      makeField('跟进日期', makeInput('followUp', followValue, { type: 'date' }), '', beforeValueFor(item, project, 'followUp')),
      makeField('截止日期', makeInput('due', dueValue, { type: 'date' }), '', beforeValueFor(item, project, 'due')),
      makeField('投标/关键截止', makeInput('bidDue', bidDueValue, { type: 'date' }), '', beforeValueFor(item, project, 'bidDue')),
      makeField('优先级', makeSelect('priority', priorityInitial || '中', simpleOptions(PRIORITIES)), '', beforeValueFor(item, project, 'priority')),
      makeField('风险', makeSelect('risk', riskInitial || '低', simpleOptions(RISKS)), '', beforeValueFor(item, project, 'risk')),
      makeField('负责人', makeInput('owner', ownerValue, { maxLength: 100 }), '', beforeValueFor(item, project, 'owner')),
      makeField('客户', makeInput('client', clientValue, { maxLength: 200 }), '', beforeValueFor(item, project, 'client')),
      makeField('等待对象', makeInput('waitingFor', waitingForValue, { maxLength: 200 }), '', beforeValueFor(item, project, 'waitingFor')),
      makeProgressCheckbox('等待中', 'waiting', waitingInitial, progressDisplayValue('waiting', beforeValueFor(item, project, 'waiting')))
    );

    const completionIds = Array.isArray(p.completeTaskIds)
      ? p.completeTaskIds.filter(id => typeof id === 'string' && id)
      : [];
    if (completionIds.length) card.dataset.completeTaskIds = JSON.stringify(completionIds);
    const completionWrap = makeElement('div', 'assistant-completion');
    const completionLabel = makeElement('label', 'assistant-check');
    const completionInput = document.createElement('input');
    completionInput.type = 'checkbox';
    completionInput.dataset.inboxField = 'completeTasks';
    completionInput.checked = Boolean(p.completeTasks || p.completeRelatedTasks || p.complete_tasks);
    completionLabel.append(completionInput, makeElement('span', '', '同时完成关联任务（显式勾选后生效）'));
    const impactEl = makeElement('div', 'assistant-impact');
    completionWrap.append(completionLabel, impactEl);
    fields.append(completionWrap);

    function renderCompletionImpact() {
      impactEl.replaceChildren();
      impactEl.classList.toggle('assistant-impact-active', completionInput.checked);
      if (!completionInput.checked) {
        impactEl.textContent = '影响：未勾选，确认更新进展不会更改任何关联任务状态。';
        return;
      }
      const targetId = projectSelect.value || initialProjectId;
      const state = getState();
      const tasks = Array.isArray(state.tasks) ? state.tasks.filter(isPlainObject) : [];
      let ids = [];
      if (completionIds.length) {
        ids = completionIds.slice();
      } else {
        ids = tasks
          .filter(task => taskProjectId(task) === targetId && taskStatus(task) !== 'done')
          .map(task => task.id);
      }
      const byId = new Map(tasks.map(task => [task.id, task]));
      const valid = [];
      const invalid = [];
      for (const id of ids) {
        const task = byId.get(id);
        if (task && taskProjectId(task) === targetId) valid.push(task);
        else invalid.push(id);
      }
      if (valid.length) {
        impactEl.append(makeElement('div', '', `影响：确认后将同时把 ${valid.length} 个关联任务标为已完成：${valid.map(task => task.title || task.id).join('、')}`));
      } else if (!invalid.length) {
        impactEl.append(makeElement('div', '', '影响：目标项目当前没有未完成的关联任务（确认时仍会重新校验）。'));
      }
      if (invalid.length) {
        impactEl.append(makeElement('div', 'assistant-impact-invalid', `包含 ${invalid.length} 个无效或跨项目任务目标，确认会被拒绝。`));
      }
    }

    function syncStage(usePayload) {
      project = findProjectById(projectSelect.value || initialProjectId);
      const options = project ? stagesOf(project) : [];
      const fromPayload = usePayload && typeof p.stage === 'string' && p.stage;
      const current = fromPayload ? p.stage : projectFieldValue(project, 'stage');
      stageSelect.replaceChildren(new Option('保留原阶段', ''), ...options.map(stage => new Option(stage, stage)));
      if (current && options.includes(current)) stageSelect.value = current;
      else stageSelect.value = '';
    }
    syncStage(true);
    card.originalFields = Object.fromEntries(Array.from(fields.querySelectorAll('[data-inbox-field]'), el=>[el.dataset.inboxField,fieldValue(fields,el.dataset.inboxField)]));
    card.proposedKeys = new Set(Object.keys(p));
    projectSelect.addEventListener('change', () => {
      syncStage(false);
      renderCompletionImpact();
    });
    completionInput.addEventListener('change', renderCompletionImpact);
    renderCompletionImpact();
    return fields;
  }

  function buildPayloadFields(type, payload, card, item) {
    const p = isPlainObject(payload) ? payload : {};
    const fields = makeElement('div', 'assistant-inbox-fields');
    if (type === 'create_task') {
      fields.append(
        makeField('所属项目', makeSelect('projectId', p.projectId || currentProjectId, projectOptions(p.projectId || currentProjectId, false))),
        makeField('标题', makeInput('title', p.title || '', { maxLength: 240 })),
        makeField('模块', makeInput('module', p.module || '', { maxLength: 100 })),
        makeField('优先级', makeSelect('priority', p.priority || '中', simpleOptions(PRIORITIES))),
        makeField('状态', makeSelect('status', p.status || 'todo', TASK_STATUSES)),
        makeField('截止', makeInput('due', p.due || '', { type: 'date' })),
        makeField('跟进', makeInput('followUp', p.followUp || '', { type: 'date' })),
        makeField('安排日期', makeInput('scheduledDate', p.scheduledDate || '', { type: 'date' })),
        makeField('开始', makeInput('scheduledStart', p.scheduledStart || '', { type: 'time' })),
        makeField('结束', makeInput('scheduledEnd', p.scheduledEnd || '', { type: 'time' })),
        makeField('等待对象', makeInput('waitingFor', p.waitingFor || '', { maxLength: 200 })),
        makeField('延期原因', makeInput('delayReason', p.delayReason || '', { maxLength: 300 })),
        makeCheckbox('等待中', 'waiting', p.waiting)
      );
    } else if (type === 'update_task') {
      const taskId = typeof p.taskId === 'string' ? p.taskId : '';
      if (card) card.dataset.taskId = taskId;
      const tasks = Array.isArray(getState().tasks) ? getState().tasks : [];
      const currentTask = tasks.find(t => t && t.id === taskId) || null;
      const before = isPlainObject(item && item.before) ? item.before : {};
      const titleVal = p.title !== undefined ? p.title : (currentTask && currentTask.title) || '';
      const moduleVal = p.module !== undefined ? p.module : (currentTask && currentTask.module) || '';
      const priorityVal = p.priority !== undefined ? p.priority : (currentTask && currentTask.priority) || '中';
      const statusVal = p.status !== undefined ? p.status : (currentTask && (currentTask.status || (currentTask.done ? 'done' : 'todo'))) || 'todo';
      const dueVal = p.due !== undefined ? p.due : (currentTask && (currentTask.due || currentTask.dueDate)) || '';
      const followVal = p.followUp !== undefined ? p.followUp : (currentTask && (currentTask.followUp || currentTask.followUpDate)) || '';
      const waitingVal = p.waiting !== undefined ? Boolean(p.waiting) : Boolean(currentTask && currentTask.waiting);
      const waitingForVal = p.waitingFor !== undefined ? p.waitingFor : (currentTask && currentTask.waitingFor) || '';
      const delayVal = p.delayReason !== undefined ? p.delayReason : (currentTask && currentTask.delayReason) || '';
      fields.append(
        makeField('标题', makeInput('title', titleVal, { maxLength: 240 }), '', before.title),
        makeField('模块', makeInput('module', moduleVal, { maxLength: 100 }), '', before.module),
        makeField('优先级', makeSelect('priority', priorityVal, simpleOptions(PRIORITIES)), '', before.priority),
        makeField('状态', makeSelect('status', statusVal, TASK_STATUSES), '', before.status),
        makeField('截止日期', makeInput('due', dueVal, { type: 'date' }), '', before.due),
        makeField('跟进日期', makeInput('followUp', followVal, { type: 'date' }), '', before.followUp),
        makeField('等待对象', makeInput('waitingFor', waitingForVal, { maxLength: 200 }), '', before.waitingFor),
        makeField('调整说明', makeInput('delayReason', delayVal, { maxLength: 300 }), '', before.delayReason),
        makeCheckbox('等待中', 'waiting', waitingVal)
      );
    } else if (type === 'create_project') {
      fields.append(
        makeField('项目名称', makeInput('name', p.name || '', { maxLength: 200 })),
        makeField('客户', makeInput('client', p.client || '', { maxLength: 200 })),
        makeField('负责人', makeInput('owner', p.owner || '', { maxLength: 100 })),
        ...projectFields(p,true),
        makeField('优先级', makeSelect('priority', p.priority || '中', simpleOptions(PRIORITIES))),
        makeField('风险', makeSelect('risk', p.risk || '低', simpleOptions(RISKS))),
        makeField('状态', makeSelect('status', p.status || 'active', PROJECT_STATUSES)),
        makeField('截止日期', makeInput('due', p.due || '', { type: 'date' })),
        makeField('投标/关键截止', makeInput('bidDue', p.bidDue || '', { type: 'date' })),
        makeField('跟进日期', makeInput('followUp', p.followUp || '', { type: 'date' })),
        makeField('等待对象', makeInput('waitingFor', p.waitingFor || '', { maxLength: 200 })),
        makeField('进展描述', makeInput('progress', p.progress || '', { tag: 'textarea', rows: 2, maxLength: 4000 })),
        makeField('下一步计划', makeInput('nextStep', p.nextStep || '', { tag: 'textarea', rows: 2, maxLength: 2000 })),
        makeCheckbox('等待反馈', 'waiting', p.waiting)
      );
    } else if (type === 'project_progress') {
      return buildProjectProgressFields(p, card, item);
    } else if (type === 'create_event') {
      fields.append(
        makeField('标题', makeInput('title', p.title || '', { maxLength: 240 })),
        makeField('日期', makeInput('date', p.date || todayKey(), { type: 'date' })),
        makeField('开始', makeInput('start', p.start || '', { type: 'time' })),
        makeField('结束', makeInput('end', p.end || '', { type: 'time' })),
        makeField('关联项目', makeSelect('projectId', p.projectId || '', projectOptions(p.projectId || '', true))),
        makeField('备注', makeInput('note', p.note || '', { tag: 'textarea', rows: 2, maxLength: 1000 }))
      );
    } else if (type === 'create_note') {
      fields.append(
        makeField('内容', makeInput('text', p.text || '', { tag: 'textarea', rows: 3, maxLength: 5000 })),
        makeField('关联项目', makeSelect('projectId', p.projectId || '', projectOptions(p.projectId || '', true))),
        makeField('类型', makeSelect('category', p.category || '其他', simpleOptions(NOTE_CATEGORIES)))
      );
    } else if (type === 'decompose_tasks') {
      fields.append(
        makeField('所属项目', makeSelect('projectId', p.projectId || currentProjectId, projectOptions(p.projectId || currentProjectId, false)))
      );
      const list = Array.isArray(p.tasks) ? p.tasks : [];
      list.forEach((task, index) => {
        const row = makeElement('div', 'assistant-subtask-row');
        row.dataset.subtaskIndex = String(index);
        row.append(makeElement('div', 'assistant-subtask-title', `子任务 ${index + 1}`));
        appendTaskFields(row, task);
        fields.append(row);
      });
    } else if (type === 'top3') {
      const ids = Array.isArray(p.taskIds) ? p.taskIds : [];
      const list = makeElement('div', 'assistant-top3-list');
      for (let i = 0; i < 3; i += 1) {
        list.append(makeField(`TOP${i + 1}`, makeSelect('top3Task', ids[i] || '', taskOptions(ids[i] || ''))));
      }
      fields.append(
        makeElement('div', 'assistant-hint', '确认时会保留现有已锁定的 TOP3 任务，锁定任务不会被替换或移动。'),
        list
      );
    } else if (type === 'weekly_report') {
      fields.append(
        makeField('周报内容', makeInput('content', p.content || '', { tag: 'textarea', rows: 6, maxLength: 20000 }))
      );
    }
    return fields;
  }

  function fieldValue(root, name) {
    const el = root.querySelector(`[data-inbox-field="${name}"]`);
    if (!el) return '';
    if (el.type === 'checkbox') return Boolean(el.checked);
    return String(el.value || '').trim();
  }

  function readPayload(type, card) {
    if (type === 'create_task') {
      return {
        projectId: fieldValue(card, 'projectId'),
        title: fieldValue(card, 'title'),
        module: fieldValue(card, 'module'),
        priority: fieldValue(card, 'priority'),
        status: fieldValue(card, 'status'),
        due: fieldValue(card, 'due'),
        followUp: fieldValue(card, 'followUp'),
        scheduledDate: fieldValue(card, 'scheduledDate'),
        scheduledStart: fieldValue(card, 'scheduledStart'),
        scheduledEnd: fieldValue(card, 'scheduledEnd'),
        waiting: fieldValue(card, 'waiting'),
        waitingFor: fieldValue(card, 'waitingFor'),
        delayReason: fieldValue(card, 'delayReason'),
      };
    }
    if (type === 'update_task') {
      return {
        taskId: (card && card.dataset && card.dataset.taskId) || '',
        title: fieldValue(card, 'title'),
        module: fieldValue(card, 'module'),
        priority: fieldValue(card, 'priority'),
        status: fieldValue(card, 'status'),
        due: fieldValue(card, 'due'),
        followUp: fieldValue(card, 'followUp'),
        waiting: fieldValue(card, 'waiting'),
        waitingFor: fieldValue(card, 'waitingFor'),
        delayReason: fieldValue(card, 'delayReason'),
      };
    }
    if (type === 'create_project') {
      return {
        name: fieldValue(card, 'name'),
        client: fieldValue(card, 'client'),
        owner: fieldValue(card, 'owner'),
        type: fieldValue(card, 'type'),
        stage: fieldValue(card, 'stage'),
        priority: fieldValue(card, 'priority'),
        risk: fieldValue(card, 'risk'),
        status: fieldValue(card, 'status'),
        due: fieldValue(card, 'due'),
        bidDue: fieldValue(card, 'bidDue'),
        followUp: fieldValue(card, 'followUp'),
        waiting: fieldValue(card, 'waiting'),
        waitingFor: fieldValue(card, 'waitingFor'),
        progress: fieldValue(card, 'progress'),
        nextStep: fieldValue(card, 'nextStep'),
      };
    }
    if (type === 'project_progress') {
      const completeTasks = fieldValue(card, 'completeTasks');
      const payload = {
        stage: fieldValue(card, 'stage'),
        projectId: fieldValue(card, 'projectId'),
        progress: fieldValue(card, 'progress'),
        nextStep: fieldValue(card, 'nextStep'),
        status: fieldValue(card, 'status'),
        waiting: fieldValue(card, 'waiting'),
        waitingFor: fieldValue(card, 'waitingFor'),
        followUp: fieldValue(card, 'followUp'),
        due: fieldValue(card, 'due'),
        bidDue: fieldValue(card, 'bidDue'),
        priority: fieldValue(card, 'priority'),
        risk: fieldValue(card, 'risk'),
        owner: fieldValue(card, 'owner'),
        client: fieldValue(card, 'client'),
        completeTasks,
      };
      let completeTaskIds = [];
      if (card.dataset.completeTaskIds) {
        try {
          const parsed = JSON.parse(card.dataset.completeTaskIds);
          if (Array.isArray(parsed)) completeTaskIds = parsed.filter(id => typeof id === 'string' && id);
        } catch { completeTaskIds = []; }
      }
      if (completeTasks) {
        if (completeTaskIds.length) payload.completeTaskIds = completeTaskIds;
        else payload.completeAllTasks = true;
      }
      for (const key of Object.keys(payload)) {
        if (['projectId','completeTaskIds','completeAllTasks'].includes(key)) continue;
        if (!card.proposedKeys.has(key) && payload[key]===card.originalFields[key]) delete payload[key];
      }
      return payload;
    }
    if (type === 'create_event') {
      return {
        title: fieldValue(card, 'title'),
        date: fieldValue(card, 'date'),
        start: fieldValue(card, 'start'),
        end: fieldValue(card, 'end'),
        projectId: fieldValue(card, 'projectId'),
        note: fieldValue(card, 'note'),
      };
    }
    if (type === 'create_note') {
      return {
        text: fieldValue(card, 'text'),
        projectId: fieldValue(card, 'projectId'),
        category: fieldValue(card, 'category'),
      };
    }
    if (type === 'decompose_tasks') {
      const projectId = fieldValue(card, 'projectId');
      const tasks = [];
      card.querySelectorAll('.assistant-subtask-row').forEach(row => {
        const title = fieldValue(row, 'title');
        if (!title) return;
        tasks.push({
          title,
          module: fieldValue(row, 'module'),
          priority: fieldValue(row, 'priority'),
          status: fieldValue(row, 'status'),
          due: fieldValue(row, 'due'),
          followUp: fieldValue(row, 'followUp'),
          scheduledDate: fieldValue(row, 'scheduledDate'),
          scheduledStart: fieldValue(row, 'scheduledStart'),
          scheduledEnd: fieldValue(row, 'scheduledEnd'),
          waiting: fieldValue(row, 'waiting'),
          waitingFor: fieldValue(row, 'waitingFor'),
          delayReason: fieldValue(row, 'delayReason'),
        });
      });
      return { projectId, tasks };
    }
    if (type === 'top3') {
      const selects = Array.from(card.querySelectorAll('[data-inbox-field="top3Task"]'));
      const taskIds = selects.map(select => String(select.value || '').trim()).filter(Boolean);
      return { taskIds };
    }
    if (type === 'weekly_report') {
      return { content: fieldValue(card, 'content') };
    }
    return {};
  }

  function sourceText(item) {
    const source = isPlainObject(item.source) ? item.source : {};
    const label = source.label || SOURCE_LABELS[source.kind] || 'AI';
    const bits = [`来源：${label}`];
    const projectId = source.projectId || item.scopeProjectId || '';
    if (projectId) bits.push(projectName(projectId));
    if (source.messageId) bits.push(`消息 #${source.messageId}`);
    if (source.materialLabel) bits.push(source.materialLabel);
    return bits.join(' · ');
  }

  function buildInboxCard(item) {
    const card = makeElement('article', 'assistant-inbox-card');
    card.dataset.inboxId = item.id;
    const type = item.type || item.suggestionType || item.kind || '';
    const known = Boolean(TYPE_LABELS[type]);
    if (item.crossProject) card.classList.add('cross-project');

    const head = makeElement('div', 'assistant-inbox-head');
    const selectWrap = makeElement('label', 'assistant-inbox-select');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'assistant-inbox-check';
    checkbox.checked = selectedInboxIds.has(item.id);
    checkbox.setAttribute('aria-label', '选择该建议');
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedInboxIds.add(item.id);
      else selectedInboxIds.delete(item.id);
      updateBulkControls();
    });
    selectWrap.append(checkbox);
    const badges = makeElement('div', 'assistant-inbox-badges');
    const opInfo = suggestionOpInfo(item);
    badges.append(makeElement('span', `assistant-op-tag ${opInfo.cls}`, opInfo.label));
    badges.append(makeElement('span', 'assistant-badge assistant-badge-type', TYPE_LABELS[type] || '收件箱'));
    if (item.crossProject) badges.append(makeElement('span', 'assistant-badge assistant-badge-cross', '跨项目'));
    if (currentRoundIds.has(item.id)) badges.append(makeElement('span', 'assistant-badge assistant-badge-round', '本轮'));
    head.append(selectWrap, badges);
    card.append(head);

    card.title = sourceText(item);
    card.append(makeElement('div', 'assistant-inbox-title', cleanSuggestionTitle(item)));
    const payloadObj = isPlainObject(item.payload) ? item.payload : {};
    const cardProjectId = payloadObj.projectId || item.targetProjectId || item.scopeProjectId || '';
    const projectTypes = ['create_task', 'update_task', 'project_progress', 'create_event', 'create_note', 'decompose_tasks'];
    if (projectTypes.includes(type) && (cardProjectId || type === 'project_progress')) {
      const storedProject = isPlainObject(item.project) && item.project.id === cardProjectId ? item.project : null;
      const projectText = storedProject ? storedProject.name || cardProjectId : projectDisplay(cardProjectId);
      const projectLine = makeElement('div', 'assistant-inbox-project muted small', `项目：${projectText}`);
      projectLine.dataset.inboxProject = cardProjectId;
      card.append(projectLine);
    }
    const diffEl = buildStructuredDiffRows(extractInboxDiffRows(item));
    if (diffEl) card.append(diffEl);
    else if (item.summary) card.append(makeElement('div', 'assistant-inbox-summary', item.summary));

    let editorWrap = null;
    let saveBtn = null;
    if (known) {
      editorWrap = makeElement('div', 'assistant-inbox-editor hidden');
      editorWrap.append(buildPayloadFields(type, item.payload, card, item));
      card.append(editorWrap);
      if (item.crossProject) {
        const warn = makeElement('div', 'assistant-cross-warning');
        warn.append(makeElement('div', '', '该建议涉及当前作用域之外的项目，确认前需明确同意跨项目引用/写入。'));
        const label = makeElement('label', 'assistant-check assistant-cross-check');
        const crossInput = document.createElement('input');
        crossInput.type = 'checkbox';
        crossInput.dataset.inboxCross = 'true';
        label.append(crossInput, makeElement('span', '', '我确认跨项目写入/引用'));
        warn.append(label);
        card.append(warn);
      }
    } else {
      card.append(makeElement('div', 'assistant-hint', '该收件箱条目不是标准 AI 建议卡，仅可忽略。'));
    }

    const actions = makeElement('div', 'assistant-inbox-actions');
    const locateTaskId = payloadObj.taskId || '';
    const locateProjectId = cardProjectId || '';
    if (locateTaskId || locateProjectId) {
      const locateBtn = makeElement('button', 'assistant-btn assistant-btn-ghost assistant-locate-btn', '↗ 定位');
      locateBtn.type = 'button';
      locateBtn.title = locateTaskId ? '在主视图中定位该任务' : '打开关联项目';
      locateBtn.addEventListener('click', () => {
        if (window.wb && typeof window.wb.navigate === 'function') {
          if (locateTaskId) window.wb.navigate({ kind: 'task', id: locateTaskId, projectId: locateProjectId });
          else window.wb.navigate({ kind: 'project', id: locateProjectId });
        }
      });
      actions.append(locateBtn);
    }
    if (known) {
      const editToggleBtn = makeElement('button', 'assistant-btn assistant-btn-ghost', '编辑');
      editToggleBtn.type = 'button';
      editToggleBtn.setAttribute('aria-expanded', 'false');
      saveBtn = makeElement('button', 'assistant-btn hidden', '保存修改');
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', () => saveInboxEdit(item.id, card));
      editToggleBtn.addEventListener('click', () => {
        const expanded = editorWrap.classList.toggle('hidden') === false;
        editToggleBtn.textContent = expanded ? '收起' : '编辑';
        editToggleBtn.setAttribute('aria-expanded', String(expanded));
        if (saveBtn) saveBtn.classList.toggle('hidden', !expanded);
      });
      const confirmBtn = makeElement('button', 'assistant-btn assistant-btn-primary', '确认写入');
      confirmBtn.type = 'button';
      confirmBtn.addEventListener('click', () => confirmSingle(item.id, card));
      actions.append(editToggleBtn, saveBtn, confirmBtn);
    }
    const ignoreBtn = makeElement('button', 'assistant-btn assistant-btn-ghost', '忽略');
    ignoreBtn.type = 'button';
    ignoreBtn.addEventListener('click', () => ignoreSingle(item.id));
    actions.append(ignoreBtn);
    card.append(actions);
    return card;
  }

  function isCrossConfirmed(card) {
    const input = card.querySelector('[data-inbox-cross="true"]');
    return Boolean(input && input.checked);
  }

  function cardForId(id) {
    if (!inboxEl) return null;
    const cards = inboxEl.querySelectorAll('.assistant-inbox-card');
    for (const card of cards) {
      if (card.dataset.inboxId === id) return card;
    }
    return null;
  }

  async function performInboxAction(action, ids, overrides, crossFlags) {
    if (inboxBusy || historyLoading || !projectReady) return;
    if (!Array.isArray(ids) || !ids.length) return;
    if (action === 'confirm') {
      const state = getState();
      for (const id of ids) {
        const item = pendingInbox.find(entry => entry && entry.id === id);
        if (item && item.crossProject && !(crossFlags && crossFlags[id])) {
          setStatus('跨项目建议需要先勾选“我确认跨项目写入/引用”后再确认。');
          return;
        }
      }
    }
    const projectId = currentProjectId;
    const version = viewVersion;
    const controller = new AbortController();
    actionController = controller;
    inboxBusy = true;
    setStatus(action === 'confirm' ? '正在确认写入…' : '正在忽略…');
    updateControls();

    const state = getState();
    const currentRevision = Number.isSafeInteger(state.revision) ? state.revision : 0;
    const idempotencyKey = `ui-${Date.now()}-${Math.random().toString(16).slice(2)}-${action}`;
    const body = { revision: currentRevision, ids, idempotencyKey, projectId };
    if (action === 'confirm' && overrides) {
      body.items = ids.map(id => {
        const item = pendingInbox.find(entry => entry && entry.id === id);
        return {
          id,
          payload: isPlainObject(overrides[id]) ? overrides[id] : {},
          confirmCrossProject: Boolean(crossFlags && crossFlags[id]),
          itemVersion: item && Number.isSafeInteger(item.version) ? item.version : 1,
        };
      });
    }
    if (action === 'ignore') {
      body.itemVersions = {};
      for (const id of ids) {
        const item = pendingInbox.find(entry => entry && entry.id === id);
        if (item) body.itemVersions[id] = Number.isSafeInteger(item.version) ? item.version : 1;
      }
    }

    try {
      const response = await fetch(`/api/extra/inbox/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (version !== viewVersion) return;
      if (!response.ok) {
        const code = data && data.error && data.error.code;
        const message = data && data.error && typeof data.error.message === 'string'
          ? data.error.message
          : '处理失败，请稍后重试。';
        if (code === 'cross_project_confirmation_required') setStatus('跨项目建议需要先勾选“我确认跨项目写入/引用”后再确认。');
        else if (code === 'conflict' || code === 'item_version_conflict') setStatus('工作台数据或建议版本已更新，请刷新后再处理。');
        else setStatus(`处理失败：${message}`);
        return;
      }
      await applyBackendResult(data, version, data && Array.isArray(data.inbox) ? data.inbox : []);
      if (version !== viewVersion) return;
      pruneCurrentRoundIds();
      if (action === 'confirm' && data && data.changeBatch && Array.isArray(data.changeBatch.entries) && data.changeBatch.entries.length) {
        const idx = changeBatches.findIndex(b => b && b.batchId === data.changeBatch.batchId);
        if (idx >= 0) changeBatches[idx] = data.changeBatch;
        else changeBatches.push(data.changeBatch);
        syncReceiptUndoAvailability();
        appendChangeReceipt(data.changeBatch, { scroll: true });
        renderChangesDrawer();
      } else {
        syncReceiptUndoAvailability();
      }
      const results = data && Array.isArray(data.results) ? data.results : [];
      const messages = results
        .map(result => result && result.message)
        .filter(message => typeof message === 'string' && message);
      if (data && data.idempotent) setStatus('该建议已处理，未重复写入。');
      else if (action === 'confirm' && data && data.changeBatch && Array.isArray(data.changeBatch.entries) && data.changeBatch.entries.length) {
        setStatus(`已生效（共 ${data.changeBatch.entries.length} 项）`);
      } else {
        setStatus(messages.length ? `已完成：${messages.join('；')}` : (action === 'confirm' ? '已确认写入。' : '已忽略建议。'));
      }
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (version !== viewVersion) return;
      setStatus('网络请求失败，请稍后重试。');
    } finally {
      if (version === viewVersion && actionController === controller) {
        actionController = null;
        inboxBusy = false;
        updateControls();
      }
    }
  }

  function confirmSingle(id, card) {
    const item = pendingInbox.find(entry => entry && entry.id === id);
    if (!item) return;
    const type = item.type || item.suggestionType || item.kind || '';
    if (!TYPE_LABELS[type]) return;
    const payload = readPayload(type, card);
    performInboxAction('confirm', [id], { [id]: payload }, { [id]: isCrossConfirmed(card) });
  }

  function ignoreSingle(id) {
    performInboxAction('ignore', [id], null, null);
  }

  function confirmIds(ids) {
    if (!Array.isArray(ids) || !ids.length) return;
    const overrides = {};
    const crossFlags = {};
    for (const id of ids) {
      const item = pendingInbox.find(entry => entry && entry.id === id);
      const card = cardForId(id);
      if (!item || !card) continue;
      const type = item.type || item.suggestionType || item.kind || '';
      if (!TYPE_LABELS[type]) continue;
      overrides[id] = readPayload(type, card);
      crossFlags[id] = isCrossConfirmed(card);
    }
    const validIds = Object.keys(overrides);
    if (!validIds.length) {
      setStatus('所选条目不是可确认的 AI 建议卡。');
      return;
    }
    performInboxAction('confirm', validIds, overrides, crossFlags);
  }

  function confirmSelected() {
    const ids = Array.from(selectedInboxIds);
    if (!ids.length) return;
    confirmIds(ids);
  }

  function confirmCurrentRound() {
    const pendingIds = new Set(pendingInbox.map(item => item && item.id));
    const ids = Array.from(currentRoundIds).filter(id => pendingIds.has(id));
    if (!ids.length) {
      setStatus('本轮没有待确认的建议。');
      return;
    }
    confirmIds(ids);
  }

  function ignoreSelected() {
    const ids = Array.from(selectedInboxIds);
    if (!ids.length) return;
    performInboxAction('ignore', ids, null, null);
  }

  async function saveInboxEdit(id, card) {
    if (inboxBusy || historyLoading || !projectReady) return;
    const item = pendingInbox.find(entry => entry && entry.id === id);
    if (!item) return;
    const type = item.type || item.suggestionType || item.kind || '';
    if (!TYPE_LABELS[type]) return;
    const projectId = currentProjectId;
    const version = viewVersion;
    const controller = new AbortController();
    actionController = controller;
    inboxBusy = true;
    setStatus('正在保存修改…');
    updateControls();
    const state = getState();
    const currentRevision = Number.isSafeInteger(state.revision) ? state.revision : 0;
    const body = {
      revision: currentRevision,
      id,
      itemVersion: Number.isSafeInteger(item.version) ? item.version : 1,
      payload: readPayload(type, card),
    };
    try {
      const response = await fetch('/api/extra/inbox/update', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (version !== viewVersion) return;
      if (!response.ok) {
        const code = data && data.error && data.error.code;
        const message = data && data.error && typeof data.error.message === 'string'
          ? data.error.message
          : '保存失败，请稍后重试。';
        if (code === 'conflict' || code === 'item_version_conflict') setStatus('工作台数据或建议版本已更新，请刷新后再修改。');
        else setStatus(`保存失败：${message}`);
        return;
      }
      await applyBackendResult(data, version, []);
      if (version !== viewVersion) return;
      setStatus('建议修改已保存。');
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (version !== viewVersion) return;
      setStatus('网络请求失败，请稍后重试。');
    } finally {
      if (version === viewVersion && actionController === controller) {
        actionController = null;
        inboxBusy = false;
        updateControls();
      }
    }
  }

  function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function isImageFile(file) {
    if (!file) return false;
    if (typeof file.type === 'string' && IMAGE_MIME_RE.test(file.type)) return true;
    return typeof file.name === 'string' && IMAGE_EXT_RE.test(file.name);
  }

  function isTextFile(file) {
    if (!file) return false;
    const type = typeof file.type === 'string' ? file.type.toLowerCase() : '';
    if (type.startsWith('text/') || type === 'application/json' || type === 'application/xml' || type === 'application/javascript' || type === 'application/x-yaml') {
      return true;
    }
    return typeof file.name === 'string' && TEXT_FILE_EXT_RE.test(file.name);
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolvePromise, rejectPromise) => {
      const reader = new FileReader();
      reader.onload = () => resolvePromise(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => rejectPromise(new Error('read_failed'));
      reader.readAsDataURL(file);
    });
  }

  function loadImageFromDataUrl(dataUrl) {
    return new Promise((resolvePromise, rejectPromise) => {
      const img = new Image();
      img.onload = () => resolvePromise(img);
      img.onerror = () => rejectPromise(new Error('decode_failed'));
      img.src = dataUrl;
    });
  }

  function normalizeImageDataUrl(dataUrl) {
    return String(dataUrl || '')
      .trim()
      .replace(/^data:image\/jpg;base64,/i, 'data:image/jpeg;base64,')
      .replace(/[\r\n]+/g, '');
  }

  async function compressImageDataUrl(rawDataUrl, rawSize, mimeType) {
    const normalized = normalizeImageDataUrl(rawDataUrl);
    const isGif = /^data:image\/gif;base64,/i.test(normalized) || /^image\/gif$/i.test(String(mimeType || ''));
    if (isGif) {
      return normalized;
    }
    let img;
    try {
      img = await loadImageFromDataUrl(normalized);
    } catch {
      return normalized;
    }
    const width = img.naturalWidth || img.width || 0;
    const height = img.naturalHeight || img.height || 0;
    if (!width || !height) return normalized;

    const needsResize = Math.max(width, height) > IMAGE_COMPRESS_MAX_SIDE;
    const needsCompress = rawSize > IMAGE_COMPRESS_DIRECT_BYTES || normalized.length > MAX_IMAGE_DATA_URL_CHARS;
    if (!needsResize && !needsCompress) return normalized;

    const attempts = [
      { maxSide: IMAGE_COMPRESS_MAX_SIDE, quality: 0.84 },
      { maxSide: 1280, quality: 0.76 },
      { maxSide: 1024, quality: 0.68 },
    ];
    let best = normalized;
    for (const attempt of attempts) {
      const scale = Math.min(1, attempt.maxSide / Math.max(width, height));
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.drawImage(img, 0, 0, targetW, targetH);
      let candidate = '';
      try {
        candidate = canvas.toDataURL('image/webp', attempt.quality);
      } catch {
        candidate = '';
      }
      if (!candidate || !candidate.startsWith('data:image/webp;base64,')) {
        candidate = canvas.toDataURL('image/jpeg', attempt.quality);
      }
      candidate = normalizeImageDataUrl(candidate);
      if (candidate.length < best.length) best = candidate;
      if (best.length <= MAX_IMAGE_DATA_URL_CHARS) break;
    }
    return best;
  }

  function renderAttachmentsBar() {
    if (!attachmentsBarEl) return;
    attachmentsBarEl.replaceChildren();
    const hasRef = Boolean(activeReference && activeReference.id);
    const hasItems = hasRef || pendingImages.length > 0 || pendingFiles.length > 0;
    attachmentsBarEl.classList.toggle('hidden', !hasItems);

    if (hasRef) {
      const chip = makeElement('div', 'assistant-chip assistant-chip-ref');
      const label = makeElement('span', 'assistant-chip-name', `引用：${activeReference.name || activeReference.id}`);
      label.title = `仅本次发送时附上项目摘要：${activeReference.name || activeReference.id}`;
      const removeBtn = makeElement('button', 'assistant-chip-remove', '×');
      removeBtn.type = 'button';
      removeBtn.setAttribute('aria-label', '移除引用项目');
      removeBtn.addEventListener('click', () => {
        clearActiveReference();
      });
      chip.append(label, removeBtn);
      attachmentsBarEl.append(chip);
    }

    pendingImages.forEach((image, index) => {
      const card = makeElement('div', 'assistant-attach-thumb');
      card.title = `${image.name}${image.sizeLabel ? ` (${image.sizeLabel})` : ''}`;
      const img = document.createElement('img');
      img.src = image.dataUrl;
      img.alt = image.name || `图片 ${index + 1}`;
      const removeBtn = makeElement('button', 'assistant-attach-remove', '×');
      removeBtn.type = 'button';
      removeBtn.setAttribute('aria-label', `移除图片 ${image.name || index + 1}`);
      removeBtn.addEventListener('click', () => {
        pendingImages.splice(index, 1);
        renderAttachmentsBar();
        updateControls();
      });
      card.append(img, removeBtn);
      attachmentsBarEl.append(card);
    });

    pendingFiles.forEach((file, index) => {
      const chip = makeElement('div', 'assistant-chip assistant-chip-file');
      const nameEl = makeElement('span', 'assistant-chip-name', file.name);
      nameEl.title = `${file.name}（${file.chars} 字符）`;
      const metaEl = makeElement('span', 'assistant-chip-meta', `${file.chars}字`);
      const removeBtn = makeElement('button', 'assistant-chip-remove', '×');
      removeBtn.type = 'button';
      removeBtn.setAttribute('aria-label', `移除文件 ${file.name}`);
      removeBtn.addEventListener('click', () => {
        pendingFiles.splice(index, 1);
        renderAttachmentsBar();
        updateControls();
      });
      chip.append(nameEl, metaEl, removeBtn);
      attachmentsBarEl.append(chip);
    });

    if (attachmentMetaEl) {
      const bits = [];
      if (pendingImages.length) bits.push(`${pendingImages.length}/${MAX_IMAGES} 图`);
      if (pendingFiles.length) bits.push(`${pendingFiles.length}/${MAX_TEXT_FILES} 文件`);
      attachmentMetaEl.textContent = bits.join(' · ');
      attachmentMetaEl.classList.toggle('hidden', bits.length === 0);
    }
    updatePlusRefSummary();
  }

  function clearComposerAttachments() {
    pendingImages = [];
    pendingFiles = [];
    if (textFileInput) textFileInput.value = '';
    if (imageFileInput) imageFileInput.value = '';
    renderAttachmentsBar();
    updateControls();
  }

  function buildPastedImageName(file) {
    const raw = file && typeof file.name === 'string' ? file.name.trim() : '';
    if (raw && !/^image\.(png|jpe?g|webp|gif)$/i.test(raw)) return raw;
    pasteImageCounter += 1;
    const extMatch = (file && typeof file.type === 'string' && file.type.match(/^image\/(png|jpeg|webp|gif)$/i));
    const ext = extMatch ? (extMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : extMatch[1].toLowerCase()) : 'png';
    return `剪贴板图片-${pasteImageCounter}.${ext}`;
  }

  async function addImageFile(file, { fromPaste = false } = {}) {
    if (pendingImages.length >= MAX_IMAGES) {
      setStatus(`最多附加 ${MAX_IMAGES} 张图片。`);
      return false;
    }
    if (file.size > MAX_IMAGE_RAW_BYTES) {
      setStatus(`图片过大（超过 10 MB），请先裁剪后再传：${file.name || '图片'}`);
      return false;
    }
    let rawDataUrl = '';
    try {
      rawDataUrl = await readFileAsDataUrl(file);
    } catch {
      setStatus('读取图片失败。');
      return false;
    }
    const finalDataUrl = await compressImageDataUrl(rawDataUrl, file.size, file.type);
    if (!/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/i.test(finalDataUrl)) {
      setStatus('仅支持 PNG、JPEG、WebP、GIF 图片。');
      return false;
    }
    if (finalDataUrl.length > MAX_IMAGE_DATA_URL_CHARS) {
      setStatus('图片压缩后仍过大，请适当缩小分辨率后再传。');
      return false;
    }
    const currentTotal = pendingImages.reduce((sum, item) => sum + item.dataUrl.length, 0);
    if (currentTotal + finalDataUrl.length > MAX_TOTAL_IMAGE_DATA_URL_CHARS) {
      setStatus('图片总大小超出限制，请减少图片数量后再传。');
      return false;
    }
    const approxBytes = Math.round((finalDataUrl.length * 3) / 4);
    pendingImages.push({
      name: fromPaste ? buildPastedImageName(file) : (file.name || buildPastedImageName(file)),
      dataUrl: finalDataUrl,
      sizeLabel: formatFileSize(approxBytes),
    });
    renderAttachmentsBar();
    updateControls();
    return true;
  }

  async function addTextFile(file) {
    if (pendingFiles.length >= MAX_TEXT_FILES) {
      setStatus(`最多附加 ${MAX_TEXT_FILES} 个文本文件。`);
      return false;
    }
    if (file.size > MAX_TEXT_FILE_BYTES) {
      setStatus(`文件过大（上限 200 KB）：${file.name}`);
      return false;
    }
    let content = '';
    try {
      content = String(await file.text() || '').replace(/\u0000/g, '');
    } catch {
      setStatus(`读取文件失败：${file.name}`);
      return false;
    }
    if (!content.trim()) {
      setStatus(`文件内容为空：${file.name}`);
      return false;
    }
    if (content.length > MAX_TEXT_FILE_CHARS) {
      setStatus(`文件字数超出单文件上限（${MAX_TEXT_FILE_CHARS} 字符）：${file.name}`);
      return false;
    }
    const currentTotal = pendingFiles.reduce((sum, item) => sum + item.chars, 0);
    if (currentTotal + content.length > MAX_TOTAL_TEXT_FILE_CHARS) {
      setStatus(`文本文件总字数超出上限（${MAX_TOTAL_TEXT_FILE_CHARS} 字符）。`);
      return false;
    }
    pendingFiles.push({
      name: file.name || 'attachment.txt',
      content,
      chars: content.length,
      sizeLabel: formatFileSize(file.size),
    });
    renderAttachmentsBar();
    updateControls();
    return true;
  }

  function extractFilesFromDataTransfer(dt) {
    if (!dt) return [];
    const out = [];
    if (dt.items && dt.items.length) {
      for (const item of Array.from(dt.items)) {
        if (item && item.kind === 'file') {
          const file = item.getAsFile();
          if (file) out.push(file);
        }
      }
    }
    if (!out.length && dt.files && dt.files.length) {
      return Array.from(dt.files);
    }
    return out;
  }

  async function handleIncomingFiles(fileList, { fromPaste = false } = {}) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    let addedImages = 0;
    let addedFiles = 0;
    const skipped = [];
    for (const file of files) {
      if (isImageFile(file)) {
        if (await addImageFile(file, { fromPaste })) addedImages += 1;
      } else if (isTextFile(file)) {
        if (await addTextFile(file)) addedFiles += 1;
      } else {
        skipped.push(file.name || file.type || '未知文件');
      }
    }
    if (skipped.length) {
      setStatus(`暂仅支持图片与文本/代码文件，已跳过：${skipped.slice(0, 2).join('、')}`);
    } else if (addedImages || addedFiles) {
      const bits = [];
      if (addedImages) bits.push(`${addedImages} 张图片`);
      if (addedFiles) bits.push(`${addedFiles} 个文件`);
      setStatus(`已添加 ${bits.join('、')}`);
    }
  }

  function handleTextFileInput(event) {
    const input = event.target;
    const files = Array.from(input && input.files ? input.files : []);
    input.value = '';
    if (!files.length) return;
    handleIncomingFiles(files);
  }

  function handleImageFileInput(event) {
    const input = event.target;
    const files = Array.from(input && input.files ? input.files : []);
    input.value = '';
    if (!files.length) return;
    handleIncomingFiles(files);
  }

  function handleErrorResponse(response, data, fallbackMessage) {
    if (response.status === 503 || (data && data.error && data.error.code === 'not_configured')) {
      configured = false;
      setStatus('聊天未连接 · WorkBuddy 请在设置中配置外部助手');
      updateControls();
      return '暂未连接';
    }
    if (data && data.error && typeof data.error.message === 'string') return data.error.message;
    return fallbackMessage || '请求失败，请稍后重试。';
  }

  async function generateSuggestion(kind) {
    if (!configured || generatingKind || sending || historyLoading || !projectReady) return;
    if (kind === 'project_followup' && !currentProjectId) {
      setStatus('请先打开一个项目再生成项目跟进。');
      return;
    }
    const labels = {
      today: '生成今日建议',
      project_followup: '生成项目跟进',
      weekly: '生成周报草稿',
    };
    const projectId = currentProjectId;
    const version = viewVersion;
    const controller = new AbortController();
    generateController = controller;
    generatingKind = kind;
    updateControls();
    setStatus(`${labels[kind]}中…`);

    appendMessage('user', labels[kind]);
    const pending = appendMessage('assistant', '正在生成…');
    pending.messageEl.dataset.pending = 'true';

    try {
      const response = await fetch('/api/extra/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ projectId, kind }),
        signal: controller.signal,
      });
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (version !== viewVersion) return;
      if (!response.ok) {
        pending.messageEl.remove();
        const message = handleErrorResponse(response, data, '生成失败，请稍后重试。');
        appendMessage('error', message);
        return;
      }
      const reply = data && typeof data.reply === 'string' ? data.reply : '';
      pending.messageEl.removeAttribute('data-pending');
      setMessageContent(pending.contentEl, 'assistant', reply || '（无回复）');
      if (data && Array.isArray(data.relatedLinks) && data.relatedLinks.length) {
        appendRelatedLinks(pending.messageEl, data.relatedLinks);
      }
      if (data && typeof data.configured === 'boolean') configured = data.configured;
      await applyBackendResult(data, version, data && Array.isArray(data.suggestions) ? data.suggestions : [], { newRound: true });
      if (version !== viewVersion) return;
      setStatus(defaultStatus());
      scrollToBottom();
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (version !== viewVersion) return;
      pending.messageEl.remove();
      appendMessage('error', '生成失败，请稍后重试。');
      setStatus(defaultStatus());
    } finally {
      if (version === viewVersion && generateController === controller) {
        generateController = null;
        generatingKind = '';
        updateControls();
      }
    }
  }

  async function loadScope(projectId, version, taskId = '') {
    historyLoading = true;
    projectReady = false;
    sending = false;
    generatingKind = '';
    inboxBusy = false;
    clearMessages();
    clearInbox();
    setStatus('正在加载会话…');
    updateControls();

    const controller = new AbortController();
    historyController = controller;
    try {
      const response = await fetch(`/api/extra/chat?projectId=${encodeURIComponent(projectId)}${taskId ? '&taskId=' + encodeURIComponent(taskId) : ''}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      });
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (version !== viewVersion) return;
      if (!response.ok) {
        historyLoading = false;
        projectReady = false;
        configured = false;
        if (container) container.dataset.error = 'true';
        setStatus('会话加载失败，请稍后重试。');
        clearMessages();
        appendMessage('error', '会话加载失败，请稍后重试。');
        updateControls();
        return;
      }
      if (data && typeof data.configured === 'boolean') configured = data.configured;
      else configured = false;
      historyLoading = false;
      projectReady = true;
      if (container) delete container.dataset.error;
      changeBatches = data && Array.isArray(data.changeBatches) ? data.changeBatches : [];
      renderHistory(data && data.messages, changeBatches);
      renderChangesDrawer();
      if (data && Array.isArray(data.inbox)) {
        pendingInbox = filterInboxForScope({ inbox: data.inbox }, projectId);
      } else {
        pendingInbox = filterInboxForScope(getState(), projectId);
      }
      currentRoundIds = latestRoundIds(pendingInbox);
      selectedInboxIds = new Set();
      renderInbox();
      updateScopeLabel();
      if (configured) setStatus(defaultStatus());
      else setStatus(data?.channelOnline === false ? 'AI 通道暂时离线，恢复连接后可继续。' : '聊天未连接。可在「设置 → 外部助手接入」连接你的 Agent，或接入 Relay 通道。');
      updateControls();
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (version !== viewVersion) return;
      historyLoading = false;
      projectReady = false;
      configured = false;
      if (container) container.dataset.error = 'true';
      clearMessages();
      appendMessage('error', '会话加载失败，请稍后重试。');
      setStatus('会话加载失败，请稍后重试。');
      updateControls();
    } finally {
      if (version === viewVersion && historyController === controller) {
        historyController = null;
      }
    }
  }

  const drafts = new Map();

  function makeSvgIcon(paths, size = 16) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  function updatePlusRefSummary() {
    if (!plusRefSummaryEl) return;
    plusRefSummaryEl.textContent = activeReference && activeReference.name
      ? `已选：${activeReference.name}`
      : '仅本次发送附上项目摘要';
  }

  function populateReferenceSelect() {
    if (!refSelectEl) return;
    refSelectEl.replaceChildren(new Option('选择另一个项目', ''));
    for (const p of (getState().projects || [])) {
      if (p.id && p.id !== currentProjectId) {
        const forbidden = Boolean(p.aiScopePolicy && p.aiScopePolicy.forbidCrossProject === true);
        const opt = new Option(
          forbidden ? `${p.name || p.id}（已禁跨项目）` : (p.name || p.id),
          p.id
        );
        if (forbidden) opt.disabled = true;
        refSelectEl.add(opt);
      }
    }
    if (activeReference && activeReference.id && Array.from(refSelectEl.options).some(opt => opt.value === activeReference.id)) {
      refSelectEl.value = activeReference.id;
      if (refConsentEl) {
        refConsentEl.disabled = false;
        refConsentEl.checked = true;
      }
    } else if (refConsentEl) {
      refConsentEl.checked = false;
      refConsentEl.disabled = true;
    }
    if (refApplyBtn) refApplyBtn.disabled = !(refSelectEl.value && refConsentEl && refConsentEl.checked);
    if (refClearBtn) refClearBtn.classList.toggle('hidden', !activeReference);
  }

  function clearActiveReference() {
    activeReference = null;
    if (refSelectEl) refSelectEl.value = '';
    if (refConsentEl) {
      refConsentEl.checked = false;
      refConsentEl.disabled = true;
    }
    if (refApplyBtn) refApplyBtn.disabled = true;
    if (refClearBtn) refClearBtn.classList.add('hidden');
    renderAttachmentsBar();
  }

  function setPlusMenuMode(refMode) {
    plusRefMode = Boolean(refMode);
    if (plusMenuMainEl) plusMenuMainEl.classList.toggle('hidden', plusRefMode);
    if (plusRefPanelEl) plusRefPanelEl.classList.toggle('hidden', !plusRefMode);
    if (plusRefMode) populateReferenceSelect();
  }

  function openPlusMenu() {
    if (!plusMenuEl || !plusBtn || plusBtn.disabled) return;
    plusMenuOpen = true;
    setPlusMenuMode(false);
    plusMenuEl.classList.remove('hidden');
    plusBtn.setAttribute('aria-expanded', 'true');
    plusBtn.classList.add('active');
  }

  function closePlusMenu() {
    plusMenuOpen = false;
    plusRefMode = false;
    if (plusMenuEl) plusMenuEl.classList.add('hidden');
    if (plusBtn) {
      plusBtn.setAttribute('aria-expanded', 'false');
      plusBtn.classList.remove('active');
    }
  }

  function createPlusMenu() {
    plusMenuEl = makeElement('div', 'assistant-plus-menu hidden');
    plusMenuEl.setAttribute('role', 'menu');
    plusMenuEl.setAttribute('aria-label', '添加附件与上下文');

    plusMenuMainEl = makeElement('div', 'assistant-plus-menu-list');

    const uploadFileItem = makeElement('button', 'assistant-plus-item');
    uploadFileItem.type = 'button';
    uploadFileItem.setAttribute('role', 'menuitem');
    const fileTextWrap = makeElement('span', 'assistant-plus-item-text');
    fileTextWrap.append(
      makeElement('span', 'assistant-plus-item-title', '上传文件'),
      makeElement('span', 'assistant-plus-item-sub', '文本 / 代码文件 (.md .txt .csv .json 等)')
    );
    uploadFileItem.append(
      makeElement('span', 'assistant-plus-item-icon'),
      fileTextWrap
    );
    uploadFileItem.firstChild.append(makeSvgIcon(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M12 18v-6', 'M9 15l3-3 3 3']));
    uploadFileItem.addEventListener('click', () => {
      closePlusMenu();
      if (textFileInput) textFileInput.click();
    });

    const uploadImageItem = makeElement('button', 'assistant-plus-item');
    uploadImageItem.type = 'button';
    uploadImageItem.setAttribute('role', 'menuitem');
    const imgTextWrap = makeElement('span', 'assistant-plus-item-text');
    imgTextWrap.append(
      makeElement('span', 'assistant-plus-item-title', '上传图片'),
      makeElement('span', 'assistant-plus-item-sub', 'PNG / JPG / WebP，支持粘贴')
    );
    uploadImageItem.append(
      makeElement('span', 'assistant-plus-item-icon'),
      imgTextWrap
    );
    uploadImageItem.firstChild.append(makeSvgIcon(['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M21 15l-5-5L5 21']));
    uploadImageItem.addEventListener('click', () => {
      closePlusMenu();
      if (imageFileInput) imageFileInput.click();
    });

    const refItem = makeElement('button', 'assistant-plus-item');
    refItem.type = 'button';
    refItem.setAttribute('role', 'menuitem');
    const refTextWrap = makeElement('span', 'assistant-plus-item-text');
    plusRefSummaryEl = makeElement('span', 'assistant-plus-item-sub', '仅本次发送附上项目摘要');
    refTextWrap.append(
      makeElement('span', 'assistant-plus-item-title', '引用其他项目'),
      plusRefSummaryEl
    );
    refItem.append(
      makeElement('span', 'assistant-plus-item-icon'),
      refTextWrap
    );
    refItem.firstChild.append(makeSvgIcon(['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71']));
    refItem.addEventListener('click', () => {
      setPlusMenuMode(true);
    });

    plusMenuMainEl.append(uploadFileItem, uploadImageItem, refItem);

    plusRefPanelEl = makeElement('div', 'assistant-plus-ref hidden');
    const refHead = makeElement('div', 'assistant-plus-ref-head');
    const refBackBtn = makeElement('button', 'assistant-plus-back', '← 返回');
    refBackBtn.type = 'button';
    refBackBtn.addEventListener('click', () => setPlusMenuMode(false));
    refHead.append(refBackBtn, makeElement('strong', 'assistant-plus-ref-title', '引用其他项目'));

    refSelectEl = makeElement('select', 'assistant-plus-ref-select');
    refSelectEl.setAttribute('aria-label', '引用的项目');
    refConsentEl = document.createElement('input');
    refConsentEl.type = 'checkbox';
    refConsentEl.disabled = true;
    const refConsentLabel = makeElement('label', 'assistant-plus-ref-consent');
    refConsentLabel.append(refConsentEl, makeElement('span', '', '仅本次发送时附上项目摘要'));
    const refHint = makeElement('p', 'small muted assistant-plus-ref-hint', '包含名称、阶段、优先级、风险、状态和日期。回复保留在当前会话。');

    const refActions = makeElement('div', 'assistant-plus-ref-actions');
    refClearBtn = makeElement('button', 'assistant-btn assistant-btn-ghost hidden', '取消引用');
    refClearBtn.type = 'button';
    refClearBtn.addEventListener('click', () => {
      clearActiveReference();
      closePlusMenu();
    });
    refApplyBtn = makeElement('button', 'assistant-btn assistant-btn-primary', '确认引用');
    refApplyBtn.type = 'button';
    refApplyBtn.disabled = true;
    refApplyBtn.addEventListener('click', () => {
      const selectedId = refSelectEl.value;
      if (!selectedId || !refConsentEl.checked) return;
      const selectedOption = refSelectEl.options[refSelectEl.selectedIndex];
      activeReference = {
        id: selectedId,
        name: selectedOption ? selectedOption.textContent : selectedId,
      };
      renderAttachmentsBar();
      closePlusMenu();
    });
    refActions.append(refClearBtn, refApplyBtn);

    refSelectEl.addEventListener('change', () => {
      refConsentEl.checked = false;
      refConsentEl.disabled = !refSelectEl.value;
      refApplyBtn.disabled = true;
    });
    refConsentEl.addEventListener('change', () => {
      refApplyBtn.disabled = !(refSelectEl.value && refConsentEl.checked);
    });

    plusRefPanelEl.append(refHead, refSelectEl, refHint, refConsentLabel, refActions);
    plusMenuEl.append(plusMenuMainEl, plusRefPanelEl);
    return plusMenuEl;
  }

  function readUiContext() {
    const wb = window.wb;
    if (wb && typeof wb.getUiContext === 'function') {
      try {
        const snap = wb.getUiContext();
        if (snap && typeof snap === 'object') {
          latestUiContext = snap;
          return snap;
        }
      } catch { /* ignore */ }
    }
    return latestUiContext || { view: currentProjectId ? 'project' : 'today', projectId: currentProjectId || null, filters: {}, viewLabel: '当前视图' };
  }

  function renderContextBar() {
    if (!contextBarEl) return;
    const snap = readUiContext();
    contextBarEl.replaceChildren();
    const hasFocus = Boolean(activeScreenFocus && activeScreenFocus.id);
    const hasSel = Boolean(pendingSelectionText);
    contextBarEl.classList.toggle('has-active', hasFocus || hasSel);

    if (hasFocus) {
      const kLabel = activeScreenFocus.kind === 'task'
        ? '聚焦任务'
        : activeScreenFocus.kind === 'note'
          ? '聚焦随手记'
          : activeScreenFocus.kind === 'review'
            ? '聚焦复盘'
            : '聚焦项目';
      const chip = makeElement('span', 'assistant-ctx-chip is-focus');
      const text = makeElement('span', 'assistant-ctx-text', `${kLabel}：${activeScreenFocus.label || activeScreenFocus.id}`);
      text.title = `${kLabel}：${activeScreenFocus.label || activeScreenFocus.id}`;
      const clearBtn = makeElement('button', 'assistant-ctx-clear', '×');
      clearBtn.type = 'button';
      clearBtn.setAttribute('aria-label', '清除聚焦对象');
      clearBtn.addEventListener('click', () => {
        activeScreenFocus = null;
        renderContextBar();
        updateControls();
      });
      chip.append(text, clearBtn);
      contextBarEl.append(chip);
    }

    if (hasSel) {
      const chip = makeElement('span', 'assistant-ctx-chip is-selection');
      const preview = pendingSelectionText.replace(/\s+/g, ' ').slice(0, 26);
      const text = makeElement('span', 'assistant-ctx-text', `选区（${pendingSelectionText.length}字）：${preview}${pendingSelectionText.length > 26 ? '…' : ''}`);
      text.title = pendingSelectionText.slice(0, 200);
      const clearBtn = makeElement('button', 'assistant-ctx-clear', '×');
      clearBtn.type = 'button';
      clearBtn.setAttribute('aria-label', '清除选中片段');
      clearBtn.addEventListener('click', () => {
        pendingSelectionText = '';
        renderContextBar();
        updateControls();
      });
      chip.append(text, clearBtn);
      contextBarEl.append(chip);
    }

    if (!hasFocus && !hasSel) {
      const viewLabel = snap.viewLabel || '今日聚焦';
      const passive = makeElement('span', 'assistant-ctx-passive', `屏幕感知 · ${viewLabel}`);
      passive.title = '右侧助手自动感知当前页面；划词按 Ctrl/⌘+I 或点任务行「问 AI」可聚焦单条';
      contextBarEl.append(passive);
    }
  }

  function hideSelectionPopover() {
    if (selectionPopEl) selectionPopEl.classList.add('hidden');
  }

  function isSafeSelectionNode(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || !el.closest) return false;
    if (!el.closest('#view-root')) return false;
    if (el.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], .assistant, .settings-token-secret, [data-secret="true"]')) {
      return false;
    }
    return true;
  }

  function capturePageSelectionText() {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return '';
    if (!isSafeSelectionNode(sel.anchorNode) || !isSafeSelectionNode(sel.focusNode)) return '';
    const text = String(sel.toString() || '').trim();
    if (text.length < 4) return '';
    return text.slice(0, 2000);
  }

  function askWithContext(options) {
    const opts = isPlainObject(options) ? options : {};
    if (window.wb && typeof window.wb.openAssistant === 'function') {
      window.wb.openAssistant();
    }
    if (opts.focused && isPlainObject(opts.focused) && opts.focused.id) {
      activeScreenFocus = {
        kind: opts.focused.kind || 'task',
        id: String(opts.focused.id),
        label: String(opts.focused.label || opts.focused.id).slice(0, 120),
        ...(typeof opts.focused.excerpt === 'string' && opts.focused.excerpt.trim()
          ? { excerpt: opts.focused.excerpt.trim().slice(0, 2500) }
          : {}),
      };
    }
    if (typeof opts.selectionText === 'string' && opts.selectionText.trim()) {
      pendingSelectionText = opts.selectionText.trim().slice(0, 2000);
    }
    if (typeof opts.prompt === 'string' && opts.prompt.trim() && inputEl && !inputEl.value.trim()) {
      inputEl.value = opts.prompt.trim();
    }
    hideSelectionPopover();
    renderContextBar();
    updateControls();
    if (inputEl && !inputEl.disabled) {
      inputEl.focus();
      try { inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length); } catch { /* ignore */ }
    }
    if (opts.autoSend === true && formEl && sendBtn && !sendBtn.disabled) {
      formEl.requestSubmit();
    }
  }

  function activateProject(projectId) {
    const nextProjectId = typeof projectId === 'string' ? projectId : '';
    if (nextProjectId === currentProjectId && projectReady) return;
    if (currentProjectId !== '__init__') drafts.set(currentProjectId, inputEl.value);
    currentProjectId = nextProjectId;
    inputEl.value = drafts.get(currentProjectId) || '';
    clearActiveReference();
    clearComposerAttachments();
    closePlusMenu();
    const version = ++viewVersion;
    historyLoading = false;
    sending = false;
    generatingKind = '';
    inboxBusy = false;
    projectReady = false;
    abortRequests();
    clearMessages();
    clearInbox();
    changeBatches = [];
    changesDrawerOpen = false;
    renderChangesDrawer();
    updateScopeLabel();
    updateControls();
    loadScope(nextProjectId, version);
  }

  async function sendMessage(event) {
    if (event) event.preventDefault();
    if (!configured || sending || historyLoading || !projectReady || generatingKind) return;
    const message = inputEl.value.trim();
    const images = pendingImages.slice();
    const files = pendingFiles.slice();
    const selectionSnapshot = pendingSelectionText;
    const focusSnapshot = activeScreenFocus ? { ...activeScreenFocus } : null;
    if (!message && !images.length && !files.length && !selectionSnapshot) return;
    if (message.length > MAX_MESSAGE_LENGTH) {
      appendMessage('error', `消息过长，最多 ${MAX_MESSAGE_LENGTH} 个字符。`);
      return;
    }

    const projectId = currentProjectId;
    const version = viewVersion;
    const controller = new AbortController();
    const refSnapshot = activeReference ? { ...activeReference } : null;
    const refs = refSnapshot && refSnapshot.id
      ? { crossProjectIds: [refSnapshot.id], crossProjectConfirmed: true }
      : {};
    const uiSnap = readUiContext();
    const uiContextPayload = {
      view: uiSnap.view || (projectId ? 'project' : 'today'),
      filters: uiSnap.filters || {},
      ...(focusSnapshot ? { focused: focusSnapshot } : {}),
    };

    closePlusMenu();
    hideSelectionPopover();
    activeReference = null;
    activeScreenFocus = null;
    pendingImages = [];
    pendingFiles = [];
    pendingSelectionText = '';
    renderAttachmentsBar();
    renderContextBar();
    sendController = controller;
    sending = true;
    inputEl.value = '';
    updateControls();

    appendMessage('user', message, {
      images,
      files,
      reference: refSnapshot,
      focused: focusSnapshot,
      selectionText: selectionSnapshot,
    });
    const pending = appendMessage('assistant', '正在思考…');
    pending.messageEl.dataset.pending = 'true';

    const restoreDraft = () => {
      if (!inputEl.value) inputEl.value = message;
      if (!pendingImages.length && images.length) pendingImages = images.slice();
      if (!pendingFiles.length && files.length) pendingFiles = files.slice();
      if (!activeReference && refSnapshot) activeReference = { ...refSnapshot };
      if (!pendingSelectionText && selectionSnapshot) pendingSelectionText = selectionSnapshot;
      if (!activeScreenFocus && focusSnapshot) activeScreenFocus = { ...focusSnapshot };
      renderAttachmentsBar();
      renderContextBar();
      updateControls();
    };

    try {
      const selectedQuickModel = quickModelSelect ? quickModelSelect.value.trim() : '';
      const payload = {
        projectId,
        message,
        uiContext: uiContextPayload,
        ...(selectionSnapshot ? { selectionText: selectionSnapshot } : {}),
        ...refs,
        ...(selectedQuickModel ? { model: selectedQuickModel } : {}),
        ...(images.length ? { images: images.map(image => ({ name: image.name, dataUrl: image.dataUrl })) } : {}),
        ...(files.length ? { files: files.map(file => ({ name: file.name, content: file.content })) } : {}),
      };
      const response = await fetch('/api/extra/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (version !== viewVersion) return;

      if (!response.ok) {
        pending.messageEl.remove();
        restoreDraft();
        if (response.status === 503 || (data && data.error && data.error.code === 'not_configured')) {
          applyConfigured(false);
          appendMessage('error', 'Hermes 暂时不可用，已保留草稿与附件。');
          return;
        }
        const errorMessage = data && data.error && typeof data.error.message === 'string'
          ? data.error.message
          : '发送失败，请稍后重试。';
        appendMessage('error', errorMessage);
        return;
      }

      const reply = data && typeof data.reply === 'string' ? data.reply : '';
      pending.messageEl.removeAttribute('data-pending');
      setMessageContent(pending.contentEl, 'assistant', reply || '（无回复）');
      if (data && Array.isArray(data.relatedLinks) && data.relatedLinks.length) {
        appendRelatedLinks(pending.messageEl, data.relatedLinks);
      }
      if (data && typeof data.configured === 'boolean') configured = data.configured;
      await applyBackendResult(data, version, data && Array.isArray(data.suggestions) ? data.suggestions : [], { newRound: true });
      if (version !== viewVersion) return;
      if (configured) setStatus(defaultStatus());
      if (data?.suggestionRetryable === true && !data.suggestions?.length && message &&
          !files.length && !images.length && !selectionSnapshot && !refSnapshot) {
        const retry = makeElement('button', 'assistant-btn assistant-retry', '重新生成建议');
        retry.type = 'button';
        retry.addEventListener('click', () => {
          if (version !== viewVersion || currentProjectId !== projectId || sending || !configured || generatingKind || historyLoading || !projectReady) return;
          if (inputEl.value.trim() || pendingImages.length || pendingFiles.length || activeReference || pendingSelectionText || activeScreenFocus) {
            setStatus('请先处理输入框里的草稿或附件，再重新生成建议。');
            return;
          }
          retry.remove();
          activeScreenFocus = focusSnapshot;
          inputEl.value = message;
          void sendMessage();
        });
        pending.messageEl.append(retry);
      }
      scrollToBottom();
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (version !== viewVersion) return;
      pending.messageEl.remove();
      restoreDraft();
      appendMessage('error', '未收到回复，已保留草稿与附件。请核对会话记录后再试。');
    } finally {
      if (version === viewVersion && sendController === controller) {
        sendController = null;
        sending = false;
        updateControls();
      }
    }
  }

  function quickModelEntries(data) {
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
      entries.push({ id, label: label || id, group });
    }
    return entries;
  }

  function populateQuickModels(data) {
    if (!quickModelSelect) return;
    const previous = quickModelSelect.value;
    const defaults = data && data.defaults && typeof data.defaults === 'object' ? data.defaults : {};
    const effective = data && data.effective && typeof data.effective === 'object' ? data.effective : {};
    const defaultModel = (typeof effective.chatModel === 'string' && effective.chatModel)
      || (typeof defaults.chatModel === 'string' && defaults.chatModel)
      || '';
    const followLabel = defaultModel ? `使用默认（${defaultModel}）` : '使用默认';
    const children = [new Option(followLabel, '')];
    const entries = quickModelEntries(data);
    const groups = new Map();
    for (const entry of entries) {
      const groupName = entry.group || '可选模型';
      if (!groups.has(groupName)) {
        const group = document.createElement('optgroup');
        group.label = groupName;
        groups.set(groupName, group);
        children.push(group);
      }
      const label = entry.label && entry.label !== entry.id ? `${entry.label}（${entry.id}）` : entry.id;
      groups.get(groupName).append(new Option(label, entry.id));
    }
    quickModelSelect.replaceChildren(...children);
    const ids = new Set(entries.map(entry => entry.id));
    if (previous && ids.has(previous)) quickModelSelect.value = previous;
    else quickModelSelect.value = '';
  }

  async function loadQuickModelSettings() {
    try {
      const response = await fetch('/api/settings/ai', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (response.status === 401) { window.location.replace('/login'); return; }
      if (!response.ok) return;
      const data = await response.json();
      populateQuickModels(data);
    } catch { /* keep the default option until settings are reachable */ }
  }

  function handleAiSettingsChanged(event) {
    const detail = event && event.detail;
    if (detail && typeof detail === 'object' && (detail.effective || detail.catalog || detail.defaults)) {
      populateQuickModels(detail);
    } else {
      loadQuickModelSettings();
    }
  }

  function buildInterface() {
    container.textContent = '';
    container.classList.add('assistant-extra');
    container.setAttribute('aria-label', 'Hermes 会话');

    const header = makeElement('div', 'assistant-chat-header');
    scopeEl = makeElement('span', 'assistant-chat-scope muted small', '全局会话');
    header.append(
      makeElement('strong', 'assistant-chat-title', 'Hermes 会话'),
      scopeEl
    );
    statusEl = makeElement('div', 'assistant-chat-status muted small', '等待工作台就绪…');
    statusEl.setAttribute('role', 'status');
    statusEl.setAttribute('aria-live', 'polite');

    const quick = makeElement('div', 'assistant-quick-actions');
    const quickDefs = [
      { kind: 'today', label: '今日建议' },
      { kind: 'project_followup', label: '项目跟进' },
      { kind: 'weekly', label: '生成周报' },
    ];
    for (const def of quickDefs) {
      const button = makeElement('button', 'assistant-quick-btn', def.label);
      button.type = 'button';
      button.title = def.kind === 'project_followup' ? '针对当前打开的项目生成跟进建议' : def.label;
      button.addEventListener('click', () => generateSuggestion(def.kind));
      generateButtons.set(def.kind, button);
      quick.append(button);
    }

    messagesEl = makeElement('div', 'assistant-messages');
    messagesEl.setAttribute('role', 'log');
    messagesEl.setAttribute('aria-live', 'polite');

    const inboxSection = makeElement('section', 'assistant-inbox-section');
    inboxSection.setAttribute('aria-label', '待确认建议');
    const inboxHead = makeElement('div', 'assistant-inbox-header');
    const inboxTitle = makeElement('div', 'assistant-inbox-heading');
    selectAllEl = document.createElement('input');
    selectAllEl.type = 'checkbox';
    selectAllEl.className = 'assistant-inbox-check';
    selectAllEl.setAttribute('aria-label', '全选待确认建议');
    selectAllEl.addEventListener('change', () => {
      if (selectAllEl.checked) selectedInboxIds = new Set(pendingInbox.map(item => item.id));
      else selectedInboxIds = new Set();
      renderInbox();
    });
    inboxTitle.append(
      selectAllEl,
      makeElement('strong', 'assistant-inbox-title-text', '待确认建议'),
      inboxCountEl = makeElement('span', 'assistant-badge assistant-badge-count', '0')
    );
    const inboxBulk = makeElement('div', 'assistant-inbox-bulk');
    bulkConfirmBtn = makeElement('button', 'assistant-btn assistant-btn-primary', '批量确认');
    bulkConfirmBtn.type = 'button';
    bulkConfirmBtn.addEventListener('click', confirmSelected);
    bulkConfirmRoundBtn = makeElement('button', 'assistant-btn assistant-btn-primary', '确认本轮');
    bulkConfirmRoundBtn.type = 'button';
    bulkConfirmRoundBtn.title = '只确认当前这一轮 AI 回复生成的建议，不包含历史轮次';
    bulkConfirmRoundBtn.addEventListener('click', confirmCurrentRound);
    bulkIgnoreBtn = makeElement('button', 'assistant-btn assistant-btn-ghost', '批量忽略');
    bulkIgnoreBtn.type = 'button';
    bulkIgnoreBtn.addEventListener('click', ignoreSelected);
    inboxBulk.append(bulkConfirmBtn, bulkConfirmRoundBtn, bulkIgnoreBtn);
    const fold=makeElement('button','assistant-btn','展开');fold.type='button';fold.setAttribute('aria-expanded','false');
    fold.addEventListener('click',()=>{const open=inboxSection.classList.toggle('expanded');fold.textContent=open?'收起':'展开';fold.setAttribute('aria-expanded',String(open));});
    inboxHead.append(inboxTitle,fold,inboxBulk);
    inboxEl = makeElement('div', 'assistant-inbox-list');
    inboxSection.append(inboxHead, inboxEl);

    formEl = makeElement('form', 'assistant-form assistant-composer');
    contextBarEl = makeElement('div', 'assistant-context-bar');
    attachmentsBarEl = makeElement('div', 'assistant-attachments hidden');

    inputEl = makeElement('textarea', 'assistant-input');
    inputEl.setAttribute('rows', '2');
    inputEl.setAttribute('aria-label', '输入消息');
    inputEl.setAttribute('placeholder', '输入消息，支持粘贴截图或拖入文件…');
    inputEl.setAttribute('maxlength', String(MAX_MESSAGE_LENGTH));
    inputEl.disabled = true;

    textFileInput = document.createElement('input');
    textFileInput.type = 'file';
    textFileInput.className = 'hidden';
    textFileInput.accept = TEXT_FILE_ACCEPT;
    textFileInput.multiple = true;
    textFileInput.setAttribute('aria-label', '上传文本文件');
    textFileInput.addEventListener('change', handleTextFileInput);

    imageFileInput = document.createElement('input');
    imageFileInput.type = 'file';
    imageFileInput.className = 'hidden';
    imageFileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
    imageFileInput.multiple = true;
    imageFileInput.setAttribute('aria-label', '上传图片文件');
    imageFileInput.addEventListener('change', handleImageFileInput);

    const composerBar = makeElement('div', 'assistant-composer-bar');
    const composerLeft = makeElement('div', 'assistant-composer-left');
    plusBtn = makeElement('button', 'assistant-plus-btn');
    plusBtn.type = 'button';
    plusBtn.setAttribute('aria-label', '添加附件或引用项目');
    plusBtn.setAttribute('aria-haspopup', 'menu');
    plusBtn.setAttribute('aria-expanded', 'false');
    plusBtn.title = '上传文件、图片或引用项目';
    plusBtn.disabled = true;
    plusBtn.append(makeSvgIcon(['M12 5v14', 'M5 12h14'], 17));
    plusBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (plusMenuOpen) closePlusMenu();
      else openPlusMenu();
    });
    attachmentMetaEl = makeElement('span', 'assistant-attach-meta muted small hidden', '');
    composerLeft.append(plusBtn, attachmentMetaEl);

    sendBtn = makeElement('button', 'assistant-send', '发送');
    sendBtn.type = 'submit';
    sendBtn.disabled = true;

    composerBar.append(composerLeft, sendBtn);
    formEl.append(createPlusMenu(), contextBarEl, attachmentsBarEl, inputEl, composerBar, textFileInput, imageFileInput);
    renderContextBar();

    const modelBar = makeElement('div', 'assistant-model-bar');
    quickModelSelect = makeElement('select', 'assistant-model-select');
    quickModelSelect.setAttribute('aria-label', '对话模型');
    quickModelSelect.append(new Option('使用默认', ''));
    changesBtn = makeElement('button', 'assistant-btn assistant-changes-btn', '变更');
    changesBtn.type = 'button';
    changesBtn.title = '查看最近 AI 变更记录与撤销';
    changesBtn.setAttribute('aria-expanded', 'false');
    changesBtn.addEventListener('click', () => {
      changesDrawerOpen = !changesDrawerOpen;
      renderChangesDrawer();
    });
    const modelSettingsBtn = makeElement('button', 'assistant-btn assistant-model-settings-btn', '设置');
    modelSettingsBtn.type = 'button';
    modelSettingsBtn.title = '打开设置';
    modelSettingsBtn.addEventListener('click', () => {
      document.querySelector('[data-action="nav"][data-view="settings"]')?.click();
    });
    modelBar.append(quickModelSelect, changesBtn, modelSettingsBtn);
    header.append(statusEl, modelBar);

    changesDrawerEl = makeElement('section', 'assistant-changes-drawer hidden');
    changesDrawerEl.setAttribute('aria-label', '最近变更记录');
    const drawerHead = makeElement('div', 'assistant-changes-head');
    drawerHead.append(makeElement('strong', '', '最近变更记录'));
    const drawerCloseBtn = makeElement('button', 'assistant-btn assistant-btn-ghost', '收起');
    drawerCloseBtn.type = 'button';
    drawerCloseBtn.addEventListener('click', () => {
      changesDrawerOpen = false;
      renderChangesDrawer();
    });
    drawerHead.append(drawerCloseBtn);
    changesListEl = makeElement('div', 'assistant-changes-list');
    changesDrawerEl.append(drawerHead, changesListEl);

    container.append(header, quick, changesDrawerEl, messagesEl, inboxSection, formEl);

    formEl.addEventListener('submit', sendMessage);
    inputEl.addEventListener('input', updateControls);
    inputEl.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!sendBtn.disabled) formEl.requestSubmit();
      }
    });
    inputEl.addEventListener('paste', event => {
      if (!configured || sending || historyLoading || !projectReady || generatingKind) return;
      const files = extractFilesFromDataTransfer(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      handleIncomingFiles(files, { fromPaste: true });
    });
    formEl.addEventListener('dragenter', event => {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return;
      event.preventDefault();
      dragDepth += 1;
      formEl.classList.add('is-dragover');
    });
    formEl.addEventListener('dragover', event => {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
    formEl.addEventListener('dragleave', event => {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) formEl.classList.remove('is-dragover');
    });
    formEl.addEventListener('drop', event => {
      dragDepth = 0;
      formEl.classList.remove('is-dragover');
      if (!event.dataTransfer) return;
      const files = extractFilesFromDataTransfer(event.dataTransfer);
      if (!files.length) return;
      event.preventDefault();
      if (!configured || sending || historyLoading || !projectReady || generatingKind) return;
      handleIncomingFiles(files);
    });
    document.addEventListener('click', event => {
      if (!plusMenuOpen) return;
      if (plusMenuEl && plusMenuEl.contains(event.target)) return;
      if (plusBtn && plusBtn.contains(event.target)) return;
      closePlusMenu();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && plusMenuOpen) {
        closePlusMenu();
        if (plusBtn) plusBtn.focus();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && String(event.key || '').toLowerCase() === 'i') {
        const active = document.activeElement;
        if (active && active.matches && active.matches('input, textarea, select, [contenteditable="true"]')) return;
        const selected = capturePageSelectionText();
        if (selected) {
          event.preventDefault();
          askWithContext({ selectionText: selected });
        }
      }
    });

    if (!selectionPopEl) {
      selectionPopEl = makeElement('button', 'wb-selection-pop hidden', '问 AI · ⌘I');
      selectionPopEl.type = 'button';
      selectionPopEl.setAttribute('aria-label', '把选中文字交给右侧 Hermes');
      selectionPopEl.addEventListener('mousedown', event => {
        event.preventDefault();
      });
      selectionPopEl.addEventListener('click', () => {
        const selected = capturePageSelectionText();
        if (selected) askWithContext({ selectionText: selected });
        else hideSelectionPopover();
      });
      document.body.append(selectionPopEl);
    }

    const updateSelectionPopover = () => {
      const selected = capturePageSelectionText();
      if (!selected || !selectionPopEl) {
        hideSelectionPopover();
        return;
      }
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) { hideSelectionPopover(); return; }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) { hideSelectionPopover(); return; }
      const top = Math.max(12, rect.top - 36);
      const left = Math.min(window.innerWidth - 116, Math.max(12, rect.left + rect.width / 2 - 48));
      selectionPopEl.style.top = `${Math.round(top)}px`;
      selectionPopEl.style.left = `${Math.round(left)}px`;
      selectionPopEl.classList.remove('hidden');
    };
    document.addEventListener('mouseup', () => setTimeout(updateSelectionPopover, 20));
    document.addEventListener('selectionchange', () => {
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.isCollapsed) hideSelectionPopover();
    });
    window.addEventListener('scroll', hideSelectionPopover, true);
  }

  function readProjectId() {
    const wb = window.wb;
    if (!wb) return '';
    try {
      if (typeof wb.getProjectId === 'function') {
        const value = wb.getProjectId();
        return value === undefined || value === null ? '' : String(value);
      }
      if (typeof wb.getProjectId === 'string') return wb.getProjectId;
    } catch {
      return '';
    }
    return '';
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function waitForWorkbench() {
    while (!window.wb) await delay(50);
    const wb = window.wb;
    if (wb.ready && typeof wb.ready.then === 'function') {
      try { await wb.ready; } catch { /* keep going with available wb */ }
    } else if (typeof wb.ready === 'function') {
      try { await wb.ready(); } catch { /* keep going with available wb */ }
    }
  }

  async function start() {
    container = document.getElementById('assistant-placeholder');
    if (!container) return;
    buildInterface();
    window.addEventListener('wb:ai-settings-changed', handleAiSettingsChanged);
    window.addEventListener('wb:ui-context-changed', event => {
      if (event && event.detail && typeof event.detail === 'object') {
        latestUiContext = event.detail;
      }
      renderContextBar();
    });
    window.addEventListener('wb:state-synced', () => {
      syncReceiptUndoAvailability();
      if (!projectReady || historyLoading || sending || generatingKind) return;
      const st = getState();
      if (st && Array.isArray(st.inbox)) {
        pendingInbox = filterInboxForScope({ inbox: st.inbox }, currentProjectId);
        renderInbox();
      }
    });
    window.wbAssistant = {
      askWithContext,
      clearFocus: () => { activeScreenFocus = null; renderContextBar(); updateControls(); },
      clearSelection: () => { pendingSelectionText = ''; renderContextBar(); updateControls(); },
      getFocus: () => (activeScreenFocus ? { ...activeScreenFocus } : null),
    };
    loadQuickModelSettings();
    await waitForWorkbench();
    projectReady = false;
    currentProjectId = '__init__';
    setStatus('正在确定当前项目…');
    const syncProject = () => {
      const next = readProjectId();
      if (next !== currentProjectId) {
        activateProject(next);
      } else if (configured && projectReady && !historyLoading) {
        updateScopeLabel();
      }
    };
    syncProject();
    setInterval(syncProject, POLL_INTERVAL_MS);
    async function refreshChannel() {
      if (document.hidden || !projectReady || historyLoading || sending || generatingKind) return;
      const version = viewVersion;
      try {
        const r = await fetch('/api/channel', {cache:'no-store', signal:AbortSignal.timeout(5000)});
        if (r.status === 401) { location.replace('/login'); return; }
        if (!r.ok) return;
        const {online} = await r.json();
        if (typeof online !== 'boolean' || version !== viewVersion || sending || generatingKind) return;
        if (online !== configured || !online) {
          configured = online;
          setStatus(online ? defaultStatus() : 'AI 通道暂时离线，恢复连接后可继续。');
          updateControls();
        }
      } catch { /* Keep unsent drafts until the next status check. */ }
    }
    setInterval(refreshChannel,15000);
    document.addEventListener('visibilitychange',refreshChannel);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
