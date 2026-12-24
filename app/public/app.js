(function () {
  'use strict';

  /* =========================================================
   * 常量与基础工具
   * ======================================================= */
  const COLLECTIONS = ['projects', 'tasks', 'notes', 'events', 'inbox'];
  const RISK_VALUES = ['低', '中', '高', '紧急'];
  const PRIORITY_VALUES = ['高', '中', '低'];
  const NOTE_CATEGORIES = ['客户沟通', '会议结论', '需求变更', '厂商反馈', '其他'];
  const {types:businessTypes,flows,stagesOf}=window.workflowCatalog;
  const SMART_GROUPS = [
    { key: 'urgent', label: '紧急' },
    { key: 'risk', label: '风险' },
    { key: 'waiting', label: '等待反馈' },
    { key: 'normal', label: '正常推进' },
    { key: 'stale', label: '长期未更新' },
    { key: 'archived', label: '已归档' },
  ];
  const RISK_RANK = { '紧急': 0, '高': 1, '中': 2, '低': 3 };
  const PRIORITY_RANK = { '高': 0, '中': 1, '低': 2 };
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  let idSeq = 0;
  function makeId(prefix) {
    idSeq += 1;
    return prefix + '_' + Date.now().toString(36) + idSeq.toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function dateKey(d) {
    const dt = d instanceof Date ? d : new Date();
    return dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate());
  }

  function todayKey() {
    return dateKey(new Date());
  }

  function parseDateKey(key) {
    if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
    const parts = key.split('-').map(Number);
    const dt = new Date(parts[0], parts[1] - 1, parts[2]);
    if (dt.getFullYear() !== parts[0] || dt.getMonth() !== parts[1] - 1 || dt.getDate() !== parts[2]) return null;
    return dt;
  }

  function addDays(key, days) {
    const d = parseDateKey(key) || new Date();
    d.setDate(d.getDate() + days);
    return dateKey(d);
  }

  function daysBetween(fromKey, toKey) {
    const a = parseDateKey(fromKey);
    const b = parseDateKey(toKey);
    if (!a || !b) return 0;
    return Math.round((b.getTime() - a.getTime()) / 86400000);
  }

  function toDateKeyAny(value) {
    if (!value) return '';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    const d = new Date(value);
    return isNaN(d.getTime()) ? '' : dateKey(d);
  }

  function shortDate(value) {
    const k = toDateKeyAny(value);
    if (!k) return '—';
    const today = todayKey();
    return k.slice(0, 4) === today.slice(0, 4) ? k.slice(5) : k;
  }

  function formatTime(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function formatTodayHeading() {
    const d = new Date();
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + WEEKDAYS[d.getDay()];
  }

  function toMinutes(time) {
    if (typeof time !== 'string' || !/^\d{2}:\d{2}$/.test(time)) return null;
    const parts = time.split(':').map(Number);
    if (parts[0] > 23 || parts[1] > 59) return null;
    return parts[0] * 60 + parts[1];
  }

  function minutesLabel(mins) {
    return pad2(Math.floor(mins / 60)) + ':' + pad2(mins % 60);
  }

  function computeFreeSlots(entries) {
    const dayStart = 9 * 60;
    const dayEnd = 18 * 60;
    const intervals = [];
    for (const item of entries) {
      const a = toMinutes(item.start);
      const b = toMinutes(item.end);
      if (a === null) continue;
      const end = b === null ? a + 30 : b;
      if (end <= a) continue;
      intervals.push([Math.max(a, dayStart), Math.min(end, dayEnd)]);
    }
    intervals.sort(function (x, y) { return x[0] - y[0]; });
    const merged = [];
    for (const seg of intervals) {
      if (seg[1] <= seg[0]) continue;
      if (!merged.length || seg[0] > merged[merged.length - 1][1]) merged.push(seg.slice());
      else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], seg[1]);
    }
    const gaps = [];
    let cursor = dayStart;
    for (const seg of merged) {
      if (seg[0] > cursor) gaps.push(minutesLabel(cursor) + '–' + minutesLabel(seg[0]));
      cursor = Math.max(cursor, seg[1]);
    }
    if (cursor < dayEnd) gaps.push(minutesLabel(cursor) + '–' + minutesLabel(dayEnd));
    return gaps;
  }

  function optionHtml(value, label, selected) {
    return '<option value="' + escapeHtml(value) + '"' + (String(value) === String(selected) ? ' selected' : '') + '>' + escapeHtml(label) + '</option>';
  }

  function safeHref(url) {
    const s = String(url || '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  /* =========================================================
   * 应用状态与接口
   * ======================================================= */
  function normalizeState(raw) {
    const input = isPlainObject(raw) ? raw : {};
    const out = {
      revision: Number.isSafeInteger(input.revision) && input.revision >= 0 ? input.revision : 0,
      projects: [],
      tasks: [],
      notes: [],
      events: [],
      inbox: [],
      settings: {},
    };
    for (const key of COLLECTIONS) {
      if (Array.isArray(input[key])) out[key] = input[key].filter(isPlainObject);
    }
    if (isPlainObject(input.settings)) out.settings = input.settings;
    return out;
  }

  let state = normalizeState({});
  const ui = {
    view: 'today',
    projectId: null,
    sidebarOpen: false,
    assistantOpen: true,
    projectFilters: {
      search: '',
      type: 'all',
      stage: 'all',
      risk: 'all',
      group: 'none',
      sort: 'updatedAt',
      dir: 'desc',
      showArchived: false,
      moreOpen: false,
    },
    boardGroup: 'stage',
    boardType: 'all',
    boardModule: 'all',
    taskFilter: 'open',
    taskGroup: 'time',
    taskSearch: '',
    noteFilters: { projectId: 'all', category: 'all', search: '' },
    reviewTab: 'weekly',
    reviewOffset: { weekly: 0, monthly: 0 },
    reviewDrafts: {},
    reviewEditMode: false,
  };

  let syncStatus = 'loading';
  let saveChain = Promise.resolve();
  let draggedProjectId = null;
  let modalContext = {};
  let docState = null;
  let toastTimer = null;
  let resolveReady = null;
  const readyPromise = new Promise(function (resolve) { resolveReady = resolve; });

  function setSyncStatus(status, detail) {
    syncStatus = status;
    const el = document.getElementById('sync-status');
    if (!el) return;
    el.dataset.status = status;
    let text = '';
    if (status === 'loading') text = '正在加载数据…';
    else if (status === 'saving') text = '保存中…';
    else if (status === 'saved') text = '已保存';
    else if (status === 'conflict') text = '版本冲突 · 未覆盖服务器';
    else if (status === 'error') text = '保存失败 · 请检查后重试';
    el.textContent = text;
  }

  function setBanner(message, kind, showReload) {
    const el = document.getElementById('global-banner');
    if (!el) return;
    if (!message) {
      el.className = 'banner hidden';
      el.innerHTML = '';
      return;
    }
    el.className = 'banner ' + (kind || 'error');
    el.innerHTML = '<span>' + escapeHtml(message) + '</span>' +
      (showReload ? '<button type="button" class="btn small" data-action="conflict-reload">载入最新内容</button>' : '');
  }

  function toast(message, kind) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'toast ' + (kind || 'info');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 3200);
  }

  function enqueueSave(task) {
    const run = saveChain.then(task, task);
    saveChain = run.catch(function () {});
    return run;
  }

  async function sendState(draft) {
    const baseRevision = Number.isSafeInteger(draft.revision) ? draft.revision : state.revision;
    const payload = {
      revision: baseRevision,
      projects: Array.isArray(draft.projects) ? draft.projects : [],
      tasks: Array.isArray(draft.tasks) ? draft.tasks : [],
      notes: Array.isArray(draft.notes) ? draft.notes : [],
      events: Array.isArray(draft.events) ? draft.events : [],
      inbox: Array.isArray(draft.inbox) ? draft.inbox : [],
      settings: isPlainObject(draft.settings) ? draft.settings : {},
    };
    setSyncStatus('saving');
    let response;
    try {
      response = await fetch('/api/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (networkError) {
      setSyncStatus('error');
      throw new Error('网络请求失败：' + networkError.message);
    }
    if (response.status === 401) {
      window.location.replace('/login');
      throw new Error('登录已过期');
    }
    if (response.status === 409) {
      let detail = '';
      try {
        const body = await response.json();
        if (body && body.error && body.error.message) detail = ' ' + body.error.message;
      } catch (e) { /* ignore */ }
      setSyncStatus('conflict');
      setBanner('有新修改，本次未保存。请先复制草稿，再载入最新内容。', 'error', true);
      openConflictModal(detail, baseRevision);
      const err = new Error('版本冲突，未覆盖服务器数据');
      err.code = 'conflict';
      err.status = 409;
      throw err;
    }
    if (!response.ok) {
      let message = 'HTTP ' + response.status;
      try {
        const body = await response.json();
        if (body && body.error && body.error.message) message = body.error.message;
      } catch (e) { /* ignore */ }
      setSyncStatus('error');
      throw new Error(message);
    }
    let saved;
    try {
      saved = normalizeState(await response.json());
    } catch (e) {
      setSyncStatus('error');
      throw new Error('服务器返回的数据无法解析');
    }
    state = saved;
    setBanner('');
    setSyncStatus('saved', state.revision);
    renderAll();
    try {
      window.dispatchEvent(new CustomEvent('wb:state-synced', { detail: { revision: state.revision } }));
    } catch { /* ignore */ }
    return state;
  }

  async function commit(mutator, successMessage) {
    return enqueueSave(async function () {
      const draft = clone(state);
      draft.revision = state.revision;
      if (!isPlainObject(draft.settings)) draft.settings = {};
      const outcome = mutator(draft);
      if (outcome === false) return null;
      const saved = await sendState(draft);
      if (successMessage) toast(successMessage, 'success');
      return saved;
    }).catch(function (err) {
      if (err && err.code === 'conflict') return null;
      setSyncStatus('error');
      toast('保存失败：' + (err && err.message ? err.message : String(err)), 'error');
      return null;
    });
  }

  async function saveExternal(nextState) {
    return enqueueSave(async function () {
      const draft = clone(nextState && typeof nextState === 'object' ? nextState : state);
      if (!Number.isSafeInteger(draft.revision)) draft.revision = state.revision;
      draft.revision = Number.isSafeInteger(draft.revision) ? draft.revision : state.revision;
      return await sendState(draft);
    }).catch(function (err) {
      if (err && err.code === 'conflict') return null;
      setSyncStatus('error');
      toast('保存失败：' + (err && err.message ? err.message : String(err)), 'error');
      return null;
    });
  }

  async function loadInitialState() {
    setSyncStatus('loading');
    try {
      const response = await fetch('/api/state', { headers: { 'Accept': 'application/json' } });
      if (response.status === 401) { window.location.replace('/login'); return; }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      state = normalizeState(data);
      setBanner('');
      setSyncStatus('saved', state.revision);
    } catch (err) {
      setSyncStatus('error');
      setBanner('无法加载工作台数据：' + (err && err.message ? err.message : String(err)) + '。请确认服务可用后刷新页面。', 'error', false);
    }
    renderAll();
    resolveReady(state);
  }

  async function reloadLatestState() {
    try {
      const response = await fetch('/api/state', { headers: { 'Accept': 'application/json' } });
      if (response.status === 401) { window.location.replace('/login'); return; }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      state = normalizeState(await response.json());
      closeModal();
      setBanner('');
      setSyncStatus('saved', state.revision);
      renderAll();
      toast('已载入最新内容', 'info');
    } catch (err) {
      toast('载入失败：' + (err && err.message ? err.message : String(err)), 'error');
    }
  }

  /* =========================================================
   * 领域读取辅助
   * ======================================================= */
  function findProject(id) {
    return state.projects.find(function (p) { return p && p.id === id; });
  }

  function findTask(id) {
    return state.tasks.find(function (t) { return t && t.id === id; });
  }

  function projectName(id) {
    const p = findProject(id);
    return p && p.name ? p.name : (id ? '项目已删除' : '未关联项目');
  }

  function taskStatus(task) {
    if (task && task.status) return task.status;
    if (task && task.done) return 'done';
    return 'todo';
  }

  function isTaskDone(task) {
    return taskStatus(task) === 'done';
  }

  function taskDue(task) {
    return task && (task.due || task.dueDate) || '';
  }

  function taskFollowUp(task) {
    return task && (task.followUp || task.followUpDate) || '';
  }

  function earliestDate() {
    let best = '';
    for (let i = 0; i < arguments.length; i += 1) {
      const d = arguments[i];
      if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
        if (!best || d < best) best = d;
      }
    }
    return best;
  }

  function waitingUrgencyDate(task) {
    return earliestDate(taskFollowUp(task), taskDue(task));
  }

  function taskUrgencyDate(task) {
    if (!task) return '';
    if (task.waiting) {
      return earliestDate(taskFollowUp(task), taskDue(task), task.scheduledDate || '');
    }
    return taskDue(task) || (task.scheduledDate || '') || taskFollowUp(task);
  }

  function compareTasksByUrgency(a, b, mode) {
    const ad = mode === 'waiting' ? waitingUrgencyDate(a) : taskUrgencyDate(a);
    const bd = mode === 'waiting' ? waitingUrgencyDate(b) : taskUrgencyDate(b);
    if (ad && !bd) return -1;
    if (!ad && bd) return 1;
    if (ad && bd && ad !== bd) return ad < bd ? -1 : 1;
    const ap = PRIORITY_RANK[a && a.priority] !== undefined ? PRIORITY_RANK[a.priority] : 9;
    const bp = PRIORITY_RANK[b && b.priority] !== undefined ? PRIORITY_RANK[b.priority] : 9;
    if (ap !== bp) return ap - bp;
    return String((a && a.title) || '').localeCompare(String((b && b.title) || ''), 'zh-Hans-CN');
  }

  function projectDotClass(pid) {
    if (!pid) return 'pdot-none';
    const str = String(pid);
    let hash = 0;
    for (let i = 0; i < str.length; i += 1) {
      hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
    }
    return 'pdot-' + (Math.abs(hash) % 6);
  }

  function formatUrgencyDateMeta(task, today) {
    const key = taskUrgencyDate(task);
    if (!key) return { text: '—', cls: 'is-empty' };
    const isFollow = Boolean(task && task.waiting && taskFollowUp(task) === key && (!taskDue(task) || taskFollowUp(task) <= taskDue(task)));
    const prefix = isFollow ? '跟进 ' : '';
    const diff = daysBetween(today, key);
    if (diff < 0) return { text: prefix + '逾 ' + Math.abs(diff) + ' 天', cls: 'is-overdue' };
    if (diff === 0) return { text: prefix + shortDate(key) + ' · 今天', cls: 'is-today' };
    if (diff <= 7) return { text: prefix + shortDate(key) + ' · ' + diff + '天后', cls: 'is-soon' };
    return { text: prefix + shortDate(key), cls: '' };
  }

  function isProjectArchived(project) {
    return Boolean(project) && (project.status === 'archived' || project.archived === true);
  }

  function isProjectWaiting(project) {
    if (!project) return false;
    if (typeof project.waiting === 'boolean') return project.waiting;
    return Boolean(project.waitingFor || project.waitingOn);
  }

  function stageToolbar() {
    return '<div class="stage-tools span-2"><button type="button" class="btn small" data-action="ai-stage">AI 识别阶段</button><span role="status" class="stage-status muted small"></span></div>';
  }
  function stageContext(form) {
    const p = findProject(form.elements.id.value) || {};
    return {type:form.elements.type?.value || p.type, text:form.elements.progress.value.trim()};
  }
  function clearHint(form) {
    delete form.dataset.checked;
    form.querySelector('.stage-status').textContent='';
    form.querySelector('[data-action=ai-stage]').disabled=false;
    form.querySelector('[type=submit]').disabled=false;
    delete form.dataset.request;
    const select=form.elements.stage;
    if (select.dataset.before !== undefined) {
      select.value=select.dataset.before;
      delete select.dataset.before;
    }
  }
  async function classify(form) {
    if(form.dataset.request) return;
    const context = stageContext(form);
    const hint=form.querySelector('.stage-status');
    if(!context.text){hint.textContent='先填写进展描述';form.elements.progress.focus();return;}
    const marker=makeId('request');form.dataset.request=marker;
    form.querySelector('[data-action=ai-stage]').disabled=true;
    form.querySelector('[type=submit]').disabled=true;
    hint.textContent='正在识别…';
    try {
      const response=await fetch('/api/extra/classify-stage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(context)});
      if(response.status===401){window.location.assign('/login');return;}
      const data=await response.json();
      if(!form.isConnected || form.dataset.request!==marker || JSON.stringify(context)!==JSON.stringify(stageContext(form))) return;
      if(!response.ok || data.type!==context.type || data.progress!==context.text || !stagesOf(context).includes(data.stage)) throw Error();
      const select=form.elements.stage;
      if(select.dataset.before===undefined) select.dataset.before=select.value;
      select.value=data.stage;
      hint.textContent='建议「'+data.stage+'」，保存后生效，可手动调整。';
      form.dataset.checked='yes';
    } catch {
      if(form.dataset.request===marker){hint.textContent='识别失败，可重试或手动选阶段后保存。';form.dataset.checked='failed';}
    } finally {
      if(form.dataset.request===marker){
        delete form.dataset.request;
        form.querySelector('[data-action=ai-stage]').disabled=false;
        form.querySelector('[type=submit]').disabled=false;
      }
    }
  }
  document.addEventListener('input',event=>{
    const form=event.target.form;
    if(event.target.name==='progress' && form?.querySelector('.stage-status')) clearHint(form);
  });
  function stageOptions(stages,current) {
    return (!current ? '<option value="">待确认</option>':'')+stages.map(s=>optionHtml(s,s,current)).join('');
  }

  function sentinelConfig() {
    const raw = isPlainObject(state.settings && state.settings.sentinel) ? state.settings.sentinel : {};
    const s = Number(raw.staleDays);
    const n = Number(raw.nearDueDays);
    return {
      staleDays: Number.isFinite(s) && s >= 1 && s <= 90 ? Math.round(s) : 7,
      nearDueDays: Number.isFinite(n) && n >= 1 && n <= 30 ? Math.round(n) : 3,
    };
  }

  function computeSentinel(today) {
    const cfg = sentinelConfig();
    const openByProject = new Map();
    for (const t of state.tasks) {
      if (!t || isTaskDone(t) || !t.projectId) continue;
      openByProject.set(t.projectId, (openByProject.get(t.projectId) || 0) + 1);
    }
    const overdueFollowUps = [];
    const staleProjects = [];
    const nearDueNoTasks = [];
    const overdueTasks = [];

    for (const p of state.projects) {
      if (!p || isProjectArchived(p) || p.status === 'paused') continue;
      if (p.followUp && p.followUp < today) {
        overdueFollowUps.push({ kind: 'project', id: p.id, title: p.name || '未命名项目', meta: '跟进逾期 ' + daysBetween(p.followUp, today) + ' 天' });
      }
      const updated = toDateKeyAny(p.updatedAt || p.createdAt);
      if (updated && daysBetween(updated, today) > cfg.staleDays) {
        staleProjects.push({ id: p.id, title: p.name || '未命名项目', meta: daysBetween(updated, today) + ' 天未更新' });
      }
      const nearDates = [
        p.due ? { label: '截止', date: p.due } : null,
        p.bidDue ? { label: '投标', date: p.bidDue } : null,
      ].filter(Boolean);
      for (const nd of nearDates) {
        const left = daysBetween(today, nd.date);
        if (left >= 0 && left <= cfg.nearDueDays && (openByProject.get(p.id) || 0) === 0) {
          nearDueNoTasks.push({ id: p.id, title: p.name || '未命名项目', meta: (left === 0 ? '今天' : left + ' 天后') + nd.label + ' · 无关联待办' });
          break;
        }
      }
    }
    for (const t of state.tasks) {
      if (!t || isTaskDone(t)) continue;
      const follow = taskFollowUp(t);
      if (follow && follow < today) {
        overdueFollowUps.push({ kind: 'task', id: t.id, title: t.title || '未命名任务', meta: '跟进逾期 ' + daysBetween(follow, today) + ' 天' });
      }
      const due = taskDue(t);
      if (due && due < today && !t.waiting) {
        overdueTasks.push({ id: t.id, title: t.title || '未命名任务', meta: '逾期 ' + daysBetween(due, today) + ' 天' });
      }
    }
    const total = overdueFollowUps.length + staleProjects.length + nearDueNoTasks.length + overdueTasks.length;
    return {
      staleDays: cfg.staleDays,
      nearDueDays: cfg.nearDueDays,
      total: total,
      overdueFollowUps: overdueFollowUps,
      staleProjects: staleProjects,
      nearDueNoTasks: nearDueNoTasks,
      overdueTasks: overdueTasks,
    };
  }

  function smartGroupOf(project) {
    if (isProjectArchived(project)) return 'archived';
    const today = todayKey();
    const due = project.due || '';
    if (project.risk === '紧急' || (due && due < today)) return 'urgent';
    if (project.risk === '高') return 'risk';
    if (isProjectWaiting(project)) return 'waiting';
    const updated = toDateKeyAny(project.updatedAt || project.createdAt);
    if (updated && daysBetween(updated, today) > sentinelConfig().staleDays) return 'stale';
    return 'normal';
  }

  function smartGroupLabel(key) {
    const found = SMART_GROUPS.find(function (g) { return g.key === key; });
    return found ? found.label : '其他';
  }

  function riskBadgeClass(risk) {
    if (risk === '紧急') return 'badge-danger';
    if (risk === '高') return 'badge-warn';
    if (risk === '中') return 'badge-info';
    return 'badge-muted';
  }

  function focusItemsOf(settings, date) {
    if (!isPlainObject(settings)) return [];
    const focus = settings.focus;
    if (!isPlainObject(focus)) return [];
    const day = focus[date];
    if (!day) return [];
    const items = Array.isArray(day) ? day : (Array.isArray(day.items) ? day.items : []);
    const out = [];
    for (const item of items) {
      if (typeof item === 'string') out.push({ taskId: item, locked: false });
      else if (isPlainObject(item) && typeof item.taskId === 'string') out.push({ taskId: item.taskId, locked: Boolean(item.locked) });
    }
    return out;
  }

  function writeFocus(draft, date, items) {
    if (!isPlainObject(draft.settings)) draft.settings = {};
    if (!isPlainObject(draft.settings.focus)) draft.settings.focus = {};
    draft.settings.focus[date] = { items: items.map(function (it) { return { taskId: it.taskId, locked: Boolean(it.locked) }; }) };
  }

  function removeFocusRefs(draft, removedIds) {
    if (!isPlainObject(draft.settings) || !isPlainObject(draft.settings.focus)) return;
    const focus = draft.settings.focus;
    for (const key of Object.keys(focus)) {
      const day = focus[key];
      const items = Array.isArray(day) ? day : (isPlainObject(day) && Array.isArray(day.items) ? day.items : null);
      if (!items) continue;
      const next = items.filter(function (item) {
        const taskId = typeof item === 'string' ? item : item && item.taskId;
        return !removedIds.includes(taskId);
      });
      if (Array.isArray(day)) focus[key] = next;
      else focus[key].items = next;
    }
  }

  /* =========================================================
   * Markdown 安全渲染（仅转义后的文本，不加载外部资源）
   * ======================================================= */
  function inlineMarkdown(raw) {
    let out = escapeHtml(raw);
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (match, label, href) {
      const decoded = href.replace(/&amp;/g, '&');
      if (!/^https?:\/\//i.test(decoded)) return label;
      return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    });
    return out;
  }

  function renderMarkdown(markdown) {
    const text = String(markdown || '').replace(/\r\n?/g, '\n');
    if (!text.trim()) return '<p class="muted">暂无内容</p>';
    const lines = text.split('\n');
    const html = [];
    let inCode = false;
    let codeLines = [];
    let listType = null;
    let paraLines = [];

    function flushPara() {
      if (!paraLines.length) return;
      html.push('<p>' + paraLines.map(inlineMarkdown).join('<br>') + '</p>');
      paraLines = [];
    }
    function closeList() {
      if (listType) {
        html.push('</' + listType + '>');
        listType = null;
      }
    }
    for (const line of lines) {
      if (inCode) {
        if (/^```/.test(line)) {
          html.push('<pre><code>' + escapeHtml(codeLines.join('\n')) + '</code></pre>');
          codeLines = [];
          inCode = false;
        } else {
          codeLines.push(line);
        }
        continue;
      }
      if (/^```/.test(line)) {
        flushPara();
        closeList();
        inCode = true;
        continue;
      }
      if (!line.trim()) {
        flushPara();
        closeList();
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        flushPara();
        closeList();
        const level = heading[1].length;
        html.push('<h' + level + '>' + inlineMarkdown(heading[2]) + '</h' + level + '>');
        continue;
      }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
        flushPara();
        closeList();
        html.push('<hr>');
        continue;
      }
      const quote = line.match(/^>\s?(.*)$/);
      if (quote) {
        flushPara();
        closeList();
        html.push('<blockquote>' + inlineMarkdown(quote[1]) + '</blockquote>');
        continue;
      }
      const ul = line.match(/^\s*[-*+]\s+(.*)$/);
      const ol = line.match(/^\s*\d+\.\s+(.*)$/);
      if (ul || ol) {
        flushPara();
        const wanted = ul ? 'ul' : 'ol';
        if (listType !== wanted) {
          closeList();
          listType = wanted;
          html.push('<' + wanted + '>');
        }
        html.push('<li>' + inlineMarkdown((ul || ol)[1]) + '</li>');
        continue;
      }
      closeList();
      paraLines.push(line);
    }
    if (inCode) html.push('<pre><code>' + escapeHtml(codeLines.join('\n')) + '</code></pre>');
    flushPara();
    closeList();
    return html.join('');
  }

  /* =========================================================
   * Shell / 顶栏 / 视图框架
   * ======================================================= */
  const VIEW_META = {
    today: ['今日聚焦', '今天的任务和日程'],
    tasks: ['全部任务', '查看、归类或重新打开任务'],
    projects: ['项目', '筛选、排序与维护项目'],
    board: ['阶段看板', '按阶段拖动项目卡片切换阶段'],
    notes: ['随手记', '记录沟通、会议、需求变更与厂商反馈'],
    review: ['周月复盘', '每周复盘与每月分析草稿'],
    project: ['项目详情', '项目资料、子任务与 Markdown 文档'],
    news: ['新闻', '个性化信息中心'],
    learning: ['每日一知', '阅读与练习'],
    settings: ['设置', '调整助手与新闻整理模型'],
    apps: ['应用导航', '原有应用卡片与访问入口'],
  };

  function isMobileViewport() {
    return typeof window !== 'undefined' && window.innerWidth <= 980;
  }

  function isOverlayAssistantViewport() {
    return isMobileViewport();
  }

  function applyShellClasses() {
    const app = document.getElementById('app');
    if (!app) return;
    app.classList.toggle('assistant-open', Boolean(ui.assistantOpen));
    app.classList.toggle('sidebar-open', Boolean(ui.sidebarOpen));
    const scrim = document.getElementById('mobile-scrim');
    if (scrim) scrim.classList.toggle('show', Boolean(ui.sidebarOpen) || (isOverlayAssistantViewport() && Boolean(ui.assistantOpen)));
  }

  function currentProject() {
    return ui.view === 'project' && ui.projectId ? findProject(ui.projectId) : null;
  }

  let pendingRemoteRevision = 0;

  function renderTopbarActions() {
    let html = '';
    if (pendingRemoteRevision > state.revision) {
      html += '<button type="button" class="btn small sync-update-pill" data-action="sync-remote-now" title="检测到外部写入新版本，点击同步">有新变更 v' + pendingRemoteRevision + ' · 同步</button>';
    }
    if (ui.view === 'today') {
      const today = todayKey();
      const lastEod = isPlainObject(state.settings.lastEod) ? state.settings.lastEod : null;
      const pendingEod = !(lastEod && lastEod.date === today);
      html += '<button type="button" class="btn ' + (pendingEod ? 'pending-eod' : '') + '" data-action="open-eod">' + (pendingEod ? '<span class="eod-dot" aria-hidden="true"></span>' : '') + '下班总结</button>';
      html += '<button type="button" class="btn" data-action="new-task">新增任务</button>';
      html += '<button type="button" class="btn primary" data-action="new-project">新建项目</button>';
    } else if (ui.view === 'projects' || ui.view === 'board') {
      html += '<button type="button" class="btn" data-action="templates-open">阶段模板</button>';
      html += '<button type="button" class="btn primary" data-action="new-project">新建项目</button>';
    } else if (ui.view === 'project') {
      if (currentProject()) {
        html += '<button type="button" class="btn" data-action="new-task" data-project-id="' + escapeHtml(ui.projectId) + '">新增子任务</button>';
        html += '<button type="button" class="btn primary" data-action="edit-project" data-id="' + escapeHtml(ui.projectId) + '">编辑项目</button>';
      }
    } else if (ui.view === 'review') {
      html += '<button type="button" class="btn" data-action="open-eod">下班总结</button>';
    }
    html += '<button type="button" class="btn ghost" data-action="toggle-assistant">AI 助手</button>';
    return html;
  }

  function renderHeader() {
    const showApps = !(isPlainObject(state.settings) && state.settings.showAppsNav === false);
    const appsNavBtn = document.querySelector('.nav-item[data-view="apps"]');
    if (appsNavBtn) appsNavBtn.classList.toggle('hidden', !showApps);
    if (!showApps && ui.view === 'apps') ui.view = 'today';
    const navKey = ui.view === 'project' ? 'projects' : ui.view;
    document.querySelectorAll('.nav-item').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.view === navKey);
    });
    const titleEl = document.getElementById('view-title');
    const subEl = document.getElementById('view-sub');
    const actionsEl = document.getElementById('topbar-actions');
    if (ui.view === 'project') {
      const p = currentProject();
      if (titleEl) titleEl.textContent = p ? (p.name || '未命名项目') : '项目详情';
      if(subEl) subEl.textContent=p?p.type:'';
    } else {
      const meta = VIEW_META[ui.view] || VIEW_META.today;
      if (titleEl) titleEl.textContent = meta[0];
      if(subEl) subEl.textContent=ui.view==='today'?formatTodayHeading():'';
    }
    if (actionsEl) actionsEl.innerHTML = renderTopbarActions();
    applyShellClasses();
  }

  function renderView() {
    const root = document.getElementById('view-root');
    if (!root) return;
    document.querySelector('#assistant > .news-chat-section')?.remove();
    let html = '';
    if (ui.view === 'today') html = renderTodayView();
    else if (ui.view === 'tasks') html = renderAllTasks();
    else if (ui.view === 'projects') html = renderProjectsView();
    else if (ui.view === 'project') html = renderProjectDetailView();
    else if (ui.view === 'board') html = renderBoardView();
    else if (ui.view === 'notes') html = renderNotesView();
    else if (ui.view === 'review') html = renderReviewView();
    else if (ui.view === 'apps') html = renderAppsView();
    else if (ui.view === 'learning') html = '<div id="lesson"></div>';
    else if (ui.view === 'news') html = window.wbNews && typeof window.wbNews.render === 'function' ? window.wbNews.render() : '<div class="card card-pad"><p class="muted">新闻模块加载中…</p></div>';
    else if (ui.view === 'settings') html = window.wbSettings && typeof window.wbSettings.render === 'function' ? window.wbSettings.render() : '<div class="card card-pad"><p class="muted">设置加载中…</p></div>';
    else html = renderTodayView();
    root.innerHTML = html;
    if (ui.view !== 'news') root.onscroll = null;
    if (ui.view === 'learning') window.wbLearning?.open();
    if (ui.view === 'news' && window.wbNews && typeof window.wbNews.afterRender === 'function') {
      window.wbNews.afterRender(root);
    }
    if (ui.view === 'settings' && window.wbSettings && typeof window.wbSettings.afterRender === 'function') {
      window.wbSettings.afterRender(root);
    }
  }

  function renderAll() {
    renderHeader();
    renderView();
    try {
      window.dispatchEvent(new CustomEvent('wb:ui-context-changed', { detail: getUiContextSnapshot() }));
    } catch { /* ignore */ }
  }

  function navigate(view) {
    if (!VIEW_META[view]) return;
    ui.view = view;
    if (view !== 'project') ui.projectId = null;
    ui.sidebarOpen = false;
    try {
      if (view === 'news') {
        if (location.hash !== '#news') history.replaceState(null, '', '#news');
      } else if (location.hash.startsWith('#news')) {
        history.replaceState(null, '', location.pathname + location.search);
      }
    } catch (e) { /* ignore history restrictions */ }
    renderAll();
    const root = document.getElementById('view-root');
    if (root) root.scrollTop = 0;
    if (view === 'news' && window.wbNews && typeof window.wbNews.onHashChange === 'function') {
      window.wbNews.onHashChange(location.hash || '#news');
    }
  }

  function openProject(id) {
    if (!findProject(id)) {
      toast('项目不存在或已删除', 'error');
      return;
    }
    ui.projectId = id;
    ui.view = 'project';
    ui.sidebarOpen = false;
    renderAll();
    const root = document.getElementById('view-root');
    if (root) root.scrollTop = 0;
  }

  /* =========================================================
   * 今日聚焦
   * ======================================================= */
  function taskRowHtml(task, opts) {
    const options = opts || {};
    const done = isTaskDone(task);
    const due = taskDue(task);
    const follow = taskFollowUp(task);
    const today = todayKey();
    const pid = task.projectId || '';
    const dateMeta = done
      ? { text: task.completedAt ? shortDate(toDateKeyAny(task.completedAt)) : '已完成', cls: 'is-done' }
      : formatUrgencyDateMeta(task, today);
    const showSecondaryFollow = Boolean(follow && due && follow !== due && !done);
    const rowUrgencyClass = !done && dateMeta.cls === 'is-overdue'
      ? 'is-overdue'
      : !done && dateMeta.cls === 'is-today'
        ? 'is-today'
        : !done && task.waiting
          ? 'is-waiting'
          : '';
    return '<div class="task-row ' + (done ? 'done ' : '') + rowUrgencyClass + '" data-task-id="' + escapeHtml(task.id) + '">' +
      (options.waitingDot
        ? '<span class="task-wait-dot ' + (dateMeta.cls === 'is-overdue' ? 'is-danger' : '') + '" aria-hidden="true"></span>'
        : '<input type="checkbox" class="task-check" data-change="task-toggle" data-id="' + escapeHtml(task.id) + '"' + (done ? ' checked' : '') + ' aria-label="切换任务完成状态">') +
      '<div class="task-main">' +
        '<div class="task-title-line">' +
          '<span class="task-title" data-action="edit-task" data-id="' + escapeHtml(task.id) + '">' + escapeHtml(task.title || '未命名任务') + '</span>' +
          (task.priority === '高' && !done ? '<span class="task-flag task-flag-high">高</span>' : '') +
          (task.waiting && !options.waitingDot && !done ? '<span class="task-flag task-flag-wait">等待' + (task.waitingFor ? ' · ' + escapeHtml(task.waitingFor) : '') + '</span>' : '') +
          (task.scheduledDate && !done ? '<span class="task-flag task-flag-sched">' + escapeHtml(shortDate(task.scheduledDate)) + (task.scheduledStart ? ' ' + escapeHtml(task.scheduledStart) : '') + '</span>' : '') +
        '</div>' +
        '<div class="task-sub-meta">' +
          (options.waitingDot && task.waitingFor ? '<span class="task-wait-who">等 · ' + escapeHtml(task.waitingFor) + '</span>' : '') +
          (options.showProject && pid
            ? '<button type="button" class="task-proj-ref" data-action="open-project" data-id="' + escapeHtml(pid) + '"><i class="proj-dot ' + projectDotClass(pid) + '" aria-hidden="true"></i><span>' + escapeHtml(projectName(pid)) + '</span></button>'
            : (options.showProject && !pid ? '<span class="task-proj-ref is-none"><i class="proj-dot pdot-none" aria-hidden="true"></i><span>未关联项目</span></span>' : '')) +
          (task.module ? '<span class="task-sub-sep">·</span><span>' + escapeHtml(task.module) + '</span>' : '') +
          (showSecondaryFollow ? '<span class="task-sub-sep">·</span><span>跟进 ' + escapeHtml(shortDate(follow)) + '</span>' : '') +
        '</div>' +
      '</div>' +
      '<div class="task-right">' +
        '<span class="task-date-col ' + dateMeta.cls + '">' + escapeHtml(dateMeta.text) + '</span>' +
        '<div class="task-actions">' +
          (options.waitingDot ? '<button type="button" class="btn small ghost" data-action="edit-task" data-id="' + escapeHtml(task.id) + '">跟进</button>' : '') +
          (options.showFocusPin && !done ? '<button type="button" class="btn small ghost task-pin-btn" data-action="focus-pin" data-id="' + escapeHtml(task.id) + '" title="加入今日重点 TOP3">置顶</button>' : '') +
          (pid ? '<button type="button" class="btn small ghost" data-action="task-doc" data-id="' + escapeHtml(task.id) + '" data-project-id="' + escapeHtml(pid) + '">文档</button>' : '') +
          (!options.waitingDot ? '<button type="button" class="btn small ghost" data-action="edit-task" data-id="' + escapeHtml(task.id) + '">编辑</button>' : '') +
          '<button type="button" class="btn small ghost task-ai-btn" data-action="ask-ai-task" data-id="' + escapeHtml(task.id) + '" title="把这条任务交给右侧 Hermes">问 AI</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function focusEligibleTasks(items) {
    const existing = new Set(items.map(function (it) { return it.taskId; }));
    const today = todayKey();
    return state.tasks.filter(function (t) {
      return !isTaskDone(t) && !existing.has(t.id) && (!t.projectId || findProject(t.projectId));
    }).sort(function (a, b) {
      const ad = taskDue(a);
      const bd = taskDue(b);
      const ao = ad && ad < today ? 0 : ad ? 1 : 2;
      const bo = bd && bd < today ? 0 : bd ? 1 : 2;
      if (ao !== bo) return ao - bo;
      if (ad && bd && ad !== bd) return ad < bd ? -1 : 1;
      const ap = PRIORITY_RANK[a.priority] !== undefined ? PRIORITY_RANK[a.priority] : 9;
      const bp = PRIORITY_RANK[b.priority] !== undefined ? PRIORITY_RANK[b.priority] : 9;
      return ap - bp;
    });
  }

  function renderFocusCard(today) {
    const rawItems = focusItemsOf(state.settings, today);
    const items = rawItems.filter(function (it) { return Boolean(findTask(it.taskId)); });
    let rows = '';
    for (let i = 0; i < 3; i += 1) {
      const item = items[i];
      if (!item) {
        rows += '<div class="focus-empty"><span class="focus-rank is-empty">0' + (i + 1) + '</span><span>待选今日重点</span></div>';
        continue;
      }
      const task = findTask(item.taskId);
      const done = isTaskDone(task);
      const dateMeta = done ? { text: '已完成', cls: 'is-done' } : formatUrgencyDateMeta(task, today);
      const pid = task.projectId || '';
      rows += '<div class="focus-item ' + (item.locked ? 'locked' : '') + (done ? ' done' : '') + '" data-task-id="' + escapeHtml(task.id) + '">' +
        '<span class="focus-rank">0' + (i + 1) + '</span>' +
        '<input type="checkbox" class="task-check" data-change="task-toggle" data-id="' + escapeHtml(task.id) + '"' + (done ? ' checked' : '') + ' aria-label="切换完成状态">' +
        '<div class="focus-main">' +
          '<button type="button" class="focus-title focus-edit" data-action="edit-task" data-id="' + escapeHtml(task.id) + '">' + escapeHtml(task.title || '未命名任务') + '</button>' +
          '<div class="focus-meta">' +
            (pid ? '<span class="task-proj-ref"><i class="proj-dot ' + projectDotClass(pid) + '" aria-hidden="true"></i><span>' + escapeHtml(projectName(pid)) + '</span></span>' : '<span class="muted small">未关联项目</span>') +
            (task.module ? '<span>· ' + escapeHtml(task.module) + '</span>' : '') +
            (item.locked ? '<span class="task-flag task-flag-lock">已锁定</span>' : '') +
            (dateMeta.cls === 'is-overdue' ? '<span class="task-flag task-flag-danger">已逾期</span>' : '') +
          '</div>' +
        '</div>' +
        '<div class="focus-right">' +
          '<div class="focus-actions">' +
            '<button type="button" class="btn small ghost" data-action="focus-lock" data-id="' + escapeHtml(task.id) + '" title="' + (item.locked ? '解锁' : '锁定') + '">' + (item.locked ? '解锁' : '锁定') + '</button>' +
            '<button type="button" class="btn small ghost" data-action="focus-move" data-id="' + escapeHtml(task.id) + '" data-dir="-1"' + (item.locked || i === 0 ? ' disabled' : '') + ' title="上移">↑</button>' +
            '<button type="button" class="btn small ghost" data-action="focus-move" data-id="' + escapeHtml(task.id) + '" data-dir="1"' + (item.locked || i >= items.length - 1 ? ' disabled' : '') + ' title="下移">↓</button>' +
            '<button type="button" class="btn small ghost" data-action="focus-remove" data-id="' + escapeHtml(task.id) + '"' + (item.locked ? ' disabled' : '') + ' title="移除">移除</button>' +
            '<button type="button" class="btn small ghost task-ai-btn" data-action="ask-ai-task" data-id="' + escapeHtml(task.id) + '" title="把这条重点交给右侧 Hermes">问 AI</button>' +
          '</div>' +
          '<span class="task-date-col ' + dateMeta.cls + '">' + escapeHtml(dateMeta.text) + '</span>' +
        '</div>' +
      '</div>';
    }
    const eligible = focusEligibleTasks(items);
    let addForm = '';
    if (items.length < 3 && eligible.length) {
      addForm = '<form class="inline-form" data-form="focus-add">' +
        '<select name="taskId" aria-label="选择重点任务">' +
          eligible.map(function (t) {
            const due = taskDue(t);
            return optionHtml(t.id, t.title + ' · ' + projectName(t.projectId) + (due ? ' · ' + shortDate(due) : ''), '');
          }).join('') +
        '</select>' +
        '<button type="submit" class="btn small primary">加入 TOP3</button>' +
      '</form>';
    } else if (items.length >= 3) {
      addForm = '';
    } else {
      addForm = '<div class="section-empty">暂无可用待办任务，可在项目中添加子任务。</div>';
    }
    return '<div class="card card-pad today-card">' +
      '<div class="card-head">' +
        '<div class="card-head-left"><h2>今日重点 TOP 3</h2><span class="mono-count">' + items.length + '/3</span></div>' +
        (items.length < 3 ? '<button type="button" class="btn small ghost" data-action="focus-fill">+ 补全空位</button>' : '<span class="muted small mono">FOCUS</span>') +
      '</div>' +
      '<div class="focus-list">' + rows + '</div>' +
      addForm +
    '</div>';
  }

  function renderTimelineCard(today) {
    const entries = [];
    for (const ev of state.events) {
      if (ev && ev.date === today) {
        entries.push({
          kind: 'event',
          id: ev.id,
          title: ev.title || '未命名日程',
          start: ev.start || '',
          end: ev.end || '',
          projectId: ev.projectId || '',
          note: ev.note || '',
        });
      }
    }
    for (const task of state.tasks) {
      if (task && task.scheduledDate === today) {
        entries.push({
          kind: 'task',
          id: task.id,
          title: task.title || '未命名任务',
          start: task.scheduledStart || '',
          end: task.scheduledEnd || '',
          projectId: task.projectId || '',
          note: (task.module ? '模块：' + task.module + ' · ' : '') + (isTaskDone(task) ? '已完成' : '任务'),
          done: isTaskDone(task),
        });
      }
    }
    entries.sort(function (a, b) {
      const am = toMinutes(a.start);
      const bm = toMinutes(b.start);
      if (am === null && bm === null) return 0;
      if (am === null) return 1;
      if (bm === null) return -1;
      return am - bm;
    });
    const nowDate = new Date();
    const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes();
    let list = '';
    if (!entries.length) {
      list = '<div class="section-empty">今天暂无已安排的日程，只展示明确约定的会议或节点。</div>';
    } else {
      for (const entry of entries) {
        const startMin = toMinutes(entry.start);
        const endMin = toMinutes(entry.end);
        const isCurrent = startMin !== null && nowMin >= startMin && (endMin !== null ? nowMin <= endMin : nowMin <= startMin + 60);
        const isPast = endMin !== null ? nowMin > endMin : (startMin !== null && nowMin > startMin + 60);
        const timeRange = entry.start ? (entry.start + (entry.end ? '–' + entry.end : '')) : '全天';
        const pid = entry.projectId;
        const metaParts = [timeRange];
        if (pid) metaParts.push(projectName(pid));
        if (entry.note) metaParts.push(entry.note);
        list += '<div class="timeline-item ' + (isCurrent ? 'is-current' : isPast ? 'is-past' : '') + '">' +
          '<div class="timeline-time">' + escapeHtml(entry.start || '全天') + '</div>' +
          '<div class="timeline-axis" aria-hidden="true"><span class="timeline-dot"></span></div>' +
          '<div class="timeline-body">' +
            '<div class="timeline-title">' + escapeHtml(entry.title) + (entry.done ? ' <span class="task-flag task-flag-done">已完成</span>' : '') + '</div>' +
            '<div class="timeline-meta">' + escapeHtml(metaParts.join(' · ')) + '</div>' +
          '</div>' +
          '<div class="timeline-actions">' +
            (entry.kind === 'event'
              ? '<button type="button" class="btn small ghost" data-action="edit-event" data-id="' + escapeHtml(entry.id) + '">编辑</button>' +
                '<button type="button" class="btn small ghost" data-action="delete-event" data-id="' + escapeHtml(entry.id) + '">删除</button>'
              : '<button type="button" class="btn small ghost" data-action="edit-task" data-id="' + escapeHtml(entry.id) + '">任务</button>') +
          '</div>' +
        '</div>';
      }
    }
    const slots = computeFreeSlots(entries);
    return '<div id="today-sec-timeline" class="card card-pad today-card">' +
      '<div class="card-head">' +
        '<div class="card-head-left"><h2>今日日程</h2><span class="mono-count">' + entries.length + '</span></div>' +
        '<button type="button" class="btn small ghost" data-action="new-event">+ 记日程</button>' +
      '</div>' +
      '<div class="timeline">' + list + '</div>' +
      '<div class="free-slots"><span class="muted">空闲时段</span><span>' + (slots.length ? escapeHtml(slots.join('、')) : '无完整空档') + '</span></div>' +
    '</div>';
  }

  function renderAllTasks() {
    const filters = { open: '未完成', waiting: '等待中', unassigned: '未关联项目', done: '已完成', all: '全部' };
    const mode = ui.taskFilter || 'open';
    const groupMode = ui.taskGroup === 'project' ? 'project' : 'time';
    const query = String(ui.taskSearch || '').trim().toLowerCase();
    const today = todayKey();
    const focusItems = focusItemsOf(state.settings, today);
    const picked = new Set(focusItems.map(function (i) { return i.taskId; }));
    const canPinFocus = focusItems.length < 3;

    const tasks = state.tasks.filter(function (t) {
      if (!t) return false;
      const inMode = mode === 'all'
        || (mode === 'done' && isTaskDone(t))
        || (mode === 'open' && !isTaskDone(t))
        || (mode === 'waiting' && !isTaskDone(t) && Boolean(t.waiting))
        || (mode === 'unassigned' && !t.projectId);
      if (!inMode) return false;
      if (query) {
        const hay = [t.title, t.module, t.waitingFor, projectName(t.projectId)].map(function (v) { return String(v || ''); }).join(' ').toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    }).sort(function (a, b) {
      return compareTasksByUrgency(a, b, mode === 'waiting' ? 'waiting' : 'all');
    });

    const toolbar = '<div class="tasks-toolbar">' +
      '<input id="task-search" class="search-input" type="search" placeholder="搜索任务或项目…" value="' + escapeHtml(ui.taskSearch || '') + '" data-input="task-search" aria-label="搜索任务">' +
      '<select aria-label="任务范围" data-change="all-tasks">' + Object.entries(filters).map(function (entry) { return optionHtml(entry[0], entry[1], mode); }).join('') + '</select>' +
      '<div class="segmented" role="group" aria-label="任务分组方式">' +
        '<button type="button" class="seg-btn ' + (groupMode === 'time' ? 'active' : '') + '" data-action="task-group" data-group="time">按时间</button>' +
        '<button type="button" class="seg-btn ' + (groupMode === 'project' ? 'active' : '') + '" data-action="task-group" data-group="project">按项目</button>' +
      '</div>' +
      '<button type="button" class="btn primary" data-action="new-task">+ 新增任务</button>' +
    '</div>';

    let bodyHtml = '';
    if (!tasks.length) {
      bodyHtml = '<div class="empty-state"><strong>此范围暂无任务</strong><p>可以切换范围筛选，或点击右上角新增任务。</p></div>';
    } else if (groupMode === 'project') {
      const byProj = new Map();
      for (const t of tasks) {
        const key = t.projectId || '__unassigned__';
        if (!byProj.has(key)) byProj.set(key, []);
        byProj.get(key).push(t);
      }
      const entries = Array.from(byProj.entries()).sort(function (a, b) {
        if (a[0] === '__unassigned__') return 1;
        if (b[0] === '__unassigned__') return -1;
        return compareTasksByUrgency(a[1][0], b[1][0], 'all');
      });
      bodyHtml = '<div class="task-groups">' + entries.map(function (entry) {
        const pid = entry[0] === '__unassigned__' ? '' : entry[0];
        const list = entry[1];
        const label = pid ? projectName(pid) : '未关联项目';
        return '<section class="task-group card">' +
          '<div class="task-group-head">' +
            '<span class="proj-dot ' + projectDotClass(pid) + '" aria-hidden="true"></span>' +
            (pid
              ? '<button type="button" class="task-group-link" data-action="open-project" data-id="' + escapeHtml(pid) + '">' + escapeHtml(label) + '</button>'
              : '<span class="task-group-title">' + escapeHtml(label) + '</span>') +
            '<span class="mono-count">' + pad2(list.length) + '</span>' +
          '</div>' +
          '<div class="task-list">' + list.map(function (t) {
            return taskRowHtml(t, { showProject: false, showFocusPin: canPinFocus && !picked.has(t.id) });
          }).join('') + '</div>' +
        '</section>';
      }).join('') + '</div>';
    } else {
      const buckets = [
        { key: 'overdue', title: '已逾期', dotCls: 'dot-danger', items: [] },
        { key: 'today', title: '今天', dotCls: 'dot-braun', items: [] },
        { key: 'week', title: '本周内', dotCls: 'dot-ink', items: [] },
        { key: 'later', title: '后续', dotCls: 'dot-muted', items: [] },
        { key: 'nodate', title: '无日期', dotCls: 'dot-faint', items: [] },
        { key: 'done', title: '已完成', dotCls: 'dot-ok', items: [] },
      ];
      const byKey = new Map(buckets.map(function (b) { return [b.key, b]; }));
      for (const t of tasks) {
        if (isTaskDone(t)) {
          byKey.get('done').items.push(t);
          continue;
        }
        const u = mode === 'waiting' ? waitingUrgencyDate(t) : taskUrgencyDate(t);
        if (!u) {
          byKey.get('nodate').items.push(t);
        } else {
          const diff = daysBetween(today, u);
          if (diff < 0) byKey.get('overdue').items.push(t);
          else if (diff === 0) byKey.get('today').items.push(t);
          else if (diff <= 7) byKey.get('week').items.push(t);
          else byKey.get('later').items.push(t);
        }
      }
      bodyHtml = '<div class="task-groups">' + buckets.filter(function (b) { return b.items.length > 0; }).map(function (b) {
        return '<section class="task-group card">' +
          '<div class="task-group-head">' +
            '<span class="grp-dot ' + b.dotCls + '" aria-hidden="true"></span>' +
            '<span class="task-group-title">' + b.title + '</span>' +
            '<span class="mono-count">' + pad2(b.items.length) + '</span>' +
          '</div>' +
          '<div class="task-list">' + b.items.map(function (t) {
            return taskRowHtml(t, { showProject: true, showFocusPin: canPinFocus && !picked.has(t.id) });
          }).join('') + '</div>' +
        '</section>';
      }).join('') + '</div>';
    }

    return '<div class="tasks-page">' + toolbar + bodyHtml + '</div>';
  }

  function renderTodayView() {
    const today = todayKey();
    const openTasks = state.tasks.filter(function (t) { return !isTaskDone(t); });
    const dueTasks = openTasks.filter(function (t) {
      const due = taskDue(t);
      return Boolean(due && due <= today && !t.waiting);
    }).sort(function (a, b) {
      return compareTasksByUrgency(a, b, 'all');
    });
    const waitingTasks = openTasks.filter(function (t) {
      const follow = taskFollowUp(t);
      return Boolean(t.waiting) || Boolean(follow && follow <= today);
    }).sort(function (a, b) {
      return compareTasksByUrgency(a, b, 'waiting');
    });
    const unscheduled = openTasks.filter(function (t) {
      return !focusItemsOf(state.settings, today).some(function (i) { return i.taskId === t.id; }) && !taskDue(t) && !t.scheduledDate && !t.waiting && !taskFollowUp(t);
    }).sort(function (a, b) {
      return compareTasksByUrgency(a, b, 'all');
    });
    const activeProjects = state.projects.filter(function (p) { return !isProjectArchived(p); });
    const riskyProjects = activeProjects.filter(function (p) {
      const group = smartGroupOf(p);
      const bd = p.bidDue || '';
      const nearBid = bd && bd >= today && daysBetween(today, bd) <= 7;
      return group === 'urgent' || group === 'risk' || group === 'waiting' || group === 'stale' || nearBid;
    });
    const displayProjects = riskyProjects.length ? riskyProjects : activeProjects;
    const timelineEntries = state.events.filter(function (ev) { return ev && ev.date === today; }).length +
      state.tasks.filter(function (t) { return t && t.scheduledDate === today; }).length;
    const waitingDueCount = waitingTasks.length;

    const statsHtml = '<div class="stats-row">' +
      '<button type="button" class="stat-card stat-card-btn ' + (dueTasks.length ? 'danger' : '') + '" data-action="stat-jump" data-target="due"><div class="stat-value">' + dueTasks.length + '</div><div class="stat-label">到期及逾期</div></button>' +
      '<button type="button" class="stat-card stat-card-btn ' + (waitingDueCount ? 'amber' : '') + '" data-action="stat-jump" data-target="waiting"><div class="stat-value">' + waitingDueCount + '</div><div class="stat-label">等待跟进</div></button>' +
      '<button type="button" class="stat-card stat-card-btn" data-action="stat-jump" data-target="projects"><div class="stat-value">' + activeProjects.length + '</div><div class="stat-label">在手项目</div></button>' +
      '<button type="button" class="stat-card stat-card-btn ' + (timelineEntries ? 'info' : '') + '" data-action="stat-jump" data-target="timeline"><div class="stat-value">' + timelineEntries + '</div><div class="stat-label">今日日程</div></button>' +
    '</div>';

    const focusItems = focusItemsOf(state.settings, today);
    const picked = new Set(focusItems.map(function (i) { return i.taskId; }));
    const canPinFocus = focusItems.length < 3;
    const remaining = dueTasks.filter(function (t) { return !picked.has(t.id); });

    const dueHtml = remaining.length
      ? '<div class="task-list">' + remaining.map(function (t) { return taskRowHtml(t, { showProject: true, showFocusPin: canPinFocus && !picked.has(t.id) }); }).join('') + '</div>'
      : '<div class="section-empty">今天没有其他到期或逾期的任务。</div>';
    const waitHtml = waitingTasks.length
      ? '<div class="task-list">' + waitingTasks.map(function (t) { return taskRowHtml(t, { showProject: true, waitingDot: true, showFocusPin: false }); }).join('') + '</div>'
      : '<div class="section-empty">没有等待中或到期跟进的事项。</div>';
    const unscheduledHtml = unscheduled.length
      ? '<div class="task-list">' + unscheduled.map(function (t) { return taskRowHtml(t, { showProject: true, showFocusPin: canPinFocus && !picked.has(t.id) }); }).join('') + '</div>'
      : '';

    const staleDaysLimit = sentinelConfig().staleDays;
    let projectsHtml = '';
    if (displayProjects.length) {
      projectsHtml = '<div class="project-brief-list">' + displayProjects.slice(0, 8).map(function (p) {
        const group = smartGroupOf(p);
        const updated = toDateKeyAny(p.updatedAt || p.createdAt);
        const staleDays = updated ? daysBetween(updated, today) : 0;
        const isStale = staleDays > staleDaysLimit;
        const deadline = p.bidDue || p.due || '';
        const isPrivate = Boolean(p.aiScopePolicy && p.aiScopePolicy.excludeFromGlobalAi);
        const subLine = p.nextStep || p.progress || (p.type || '未分类');
        return '<div class="project-brief" data-action="open-project" data-id="' + escapeHtml(p.id) + '">' +
          '<div class="project-brief-main">' +
            '<div class="project-brief-top">' +
              '<span class="project-brief-name">' + escapeHtml(p.name || '未命名项目') + '</span>' +
              '<span class="project-brief-stage">' + escapeHtml(p.stage || '待确认') + '</span>' +
            '</div>' +
            '<div class="project-brief-sub">' + escapeHtml(subLine) + '</div>' +
            '<div class="project-brief-foot">' +
              '<span class="mono-tag">' + (p.num ? 'PRJ-' + pad2(p.num) : escapeHtml(p.type || '项目')) + '</span>' +
              (isPrivate ? '<span class="task-flag task-flag-lock">隐私隔离</span>' : '') +
              '<span class="spacer"></span>' +
              (isStale
                ? '<span class="task-flag task-flag-warn">停滞 ' + staleDays + ' 天</span>'
                : (group === 'waiting' ? '<span class="task-flag task-flag-wait">等待中</span>' : '')) +
              (deadline ? '<span class="mono-due">止 ' + escapeHtml(shortDate(deadline)) + '</span>' : '') +
            '</div>' +
          '</div>' +
        '</div>';
      }).join('') + '</div>';
    } else {
      projectsHtml = '<div class="section-empty">还没有项目，先新建一个项目开始推进。</div>';
    }

    const sentinel = computeSentinel(today);
    let sentinelHtml = '';
    if (sentinel.total > 0) {
      const chips = [];
      for (const item of sentinel.overdueTasks.slice(0, 3)) {
        chips.push('<button type="button" class="sentinel-chip sentinel-danger" data-action="edit-task" data-id="' + escapeHtml(item.id) + '"><span class="sentinel-tag">逾期任务</span><span class="sentinel-name">' + escapeHtml(item.title) + '</span><span class="sentinel-meta">' + escapeHtml(item.meta) + '</span></button>');
      }
      for (const item of sentinel.overdueFollowUps.slice(0, 3)) {
        const act = item.kind === 'project' ? 'open-project' : 'edit-task';
        chips.push('<button type="button" class="sentinel-chip sentinel-warn" data-action="' + act + '" data-id="' + escapeHtml(item.id) + '"><span class="sentinel-tag">跟进逾期</span><span class="sentinel-name">' + escapeHtml(item.title) + '</span><span class="sentinel-meta">' + escapeHtml(item.meta) + '</span></button>');
      }
      for (const item of sentinel.nearDueNoTasks.slice(0, 3)) {
        chips.push('<button type="button" class="sentinel-chip sentinel-warn" data-action="open-project" data-id="' + escapeHtml(item.id) + '"><span class="sentinel-tag">临期无待办</span><span class="sentinel-name">' + escapeHtml(item.title) + '</span><span class="sentinel-meta">' + escapeHtml(item.meta) + '</span></button>');
      }
      for (const item of sentinel.staleProjects.slice(0, 3)) {
        chips.push('<button type="button" class="sentinel-chip sentinel-muted" data-action="open-project" data-id="' + escapeHtml(item.id) + '"><span class="sentinel-tag">停滞 &gt;' + sentinel.staleDays + '天</span><span class="sentinel-name">' + escapeHtml(item.title) + '</span><span class="sentinel-meta">' + escapeHtml(item.meta) + '</span></button>');
      }
      const countsText = [
        sentinel.overdueTasks.length ? '逾期任务 ' + sentinel.overdueTasks.length : '',
        sentinel.overdueFollowUps.length ? '跟进逾期 ' + sentinel.overdueFollowUps.length : '',
        sentinel.nearDueNoTasks.length ? '临期无待办 ' + sentinel.nearDueNoTasks.length : '',
        sentinel.staleProjects.length ? '停滞项目 ' + sentinel.staleProjects.length : '',
      ].filter(Boolean).join(' · ');
      sentinelHtml = '<section class="sentinel-bar" aria-label="需要留意">' +
        '<div class="sentinel-head">' +
          '<div class="sentinel-title-wrap"><span class="sentinel-dot" aria-hidden="true"></span><strong>需要留意</strong><span class="muted small">' + escapeHtml(countsText) + '</span></div>' +
          '<button type="button" class="btn small ghost" data-action="nav" data-view="settings" title="当前提醒规则：停滞超 ' + sentinel.staleDays + ' 天、临期 ' + sentinel.nearDueDays + ' 天内无待办">调整提醒</button>' +
        '</div>' +
        '<div class="sentinel-chips">' + chips.join('') + '</div>' +
      '</section>';
    }

    const hasDemo = state.settings.demoActive === true;
    const isEmptyDb = !state.projects.length && !state.tasks.length && !state.notes.length && !state.events.length && !state.inbox.length;
    let onboardingHtml = '';
    if (isEmptyDb && !ui.onboardingDismissed) {
      onboardingHtml = '<section class="card card-pad oss-onboarding-card">' +
        '<div class="card-head"><h2>欢迎使用 Presale AI Workbench</h2><button type="button" class="btn small ghost" data-action="dismiss-onboarding">收起</button></div>' +
        '<p class="muted small oss-onboarding-desc">当前工作台为空，请选择你的开始方式（后续随时可在「设置」导入/导出或连接 WorkBuddy / 个人 Agent）：</p>' +
        '<div class="oss-onboarding-actions">' +
          '<button type="button" class="btn primary" data-action="new-project">从 0 开始 · 新建项目</button>' +
          '<button type="button" class="btn" data-action="nav" data-view="settings">导入历史记录 (JSON / CSV)</button>' +
          '<button type="button" class="btn" data-action="demo-load">载入演示数据体验</button>' +
        '</div>' +
      '</section>';
    } else if (hasDemo) {
      onboardingHtml = '<section class="card card-pad oss-demo-banner">' +
        '<span class="muted small">当前包含示例数据（ICT 售前 + 通用项目模板），体验完可一键清空。</span>' +
        '<button type="button" class="btn small ghost" data-action="demo-clear">清空演示数据</button>' +
      '</section>';
    }

    return onboardingHtml +
      '<div class="stats-row-wrap">' + statsHtml + '</div>' +
      sentinelHtml +
      '<div class="today-layout">' +
        '<div class="section-stack">' +
          renderFocusCard(today) +
          '<div id="today-sec-due" class="card card-pad today-card">' +
            '<div class="card-head">' +
              '<div class="card-head-left"><h2>' + (remaining.length === dueTasks.length ? '到期与逾期任务' : '其他到期与逾期任务') + '</h2><span class="mono-count">' + remaining.length + '</span></div>' +
              '<button type="button" class="btn small ghost" data-action="nav" data-view="tasks">全部任务</button>' +
            '</div>' +
            dueHtml +
          '</div>' +
          '<div id="today-sec-waiting" class="card card-pad today-card">' +
            '<div class="card-head">' +
              '<div class="card-head-left"><h2>等待与跟进</h2><span class="mono-count">' + waitingTasks.length + '</span></div>' +
              '<span class="muted small">按时间紧迫度排序</span>' +
            '</div>' +
            waitHtml +
          '</div>' +
          (unscheduled.length
            ? '<div class="card card-pad today-card"><div class="card-head"><div class="card-head-left"><h2>未安排任务</h2><span class="mono-count">' + unscheduled.length + '</span></div></div>' + unscheduledHtml + '</div>'
            : '') +
        '</div>' +
        '<div class="section-stack">' +
          renderTimelineCard(today) +
          '<div class="card card-pad today-card">' +
            '<div class="card-head">' +
              '<div class="card-head-left"><h2>在手项目概况</h2><span class="mono-count">' + activeProjects.length + '</span></div>' +
              '<button type="button" class="btn small ghost" data-action="nav" data-view="projects">全部</button>' +
            '</div>' +
            projectsHtml +
          '</div>' +
        '</div>' +
      '</div>';
  }

  /* =========================================================
   * 项目表格
   * ======================================================= */
  function getFilteredProjects() {
    const f = ui.projectFilters;
    const q = String(f.search || '').trim().toLowerCase();
    let list = state.projects.filter(function (p) {
      if (!f.showArchived && isProjectArchived(p)) return false;
      if (f.type !== 'all' && (p.type || '') !== f.type) return false;
      if (f.stage !== 'all' && (p.stage || '') !== f.stage) return false;
      if (f.risk !== 'all' && (p.risk || '') !== f.risk) return false;
      if (q) {
        const hay = [p.name, p.client, p.owner, p.type, p.stage, p.progress, p.nextStep, p.waitingFor].map(function (v) { return String(v || ''); }).join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const dir = f.dir === 'asc' ? 1 : -1;
    const sorters = {
      updatedAt: function (p) { return p.updatedAt || p.createdAt || ''; },
      due: function (p) { return p.due || '9999-99-99'; },
      bidDue: function (p) { return p.bidDue || '9999-99-99'; },
      name: function (p) { return String(p.name || '').toLowerCase(); },
      risk: function (p) { return RISK_RANK[p.risk] !== undefined ? RISK_RANK[p.risk] : 9; },
      priority: function (p) { return PRIORITY_RANK[p.priority] !== undefined ? PRIORITY_RANK[p.priority] : 9; },
      stage: function (p) { return p.stage || ''; },
    };
    const sorter = sorters[f.sort] || sorters.updatedAt;
    list = list.slice().sort(function (a, b) {
      const av = sorter(a);
      const bv = sorter(b);
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN');
    });
    return list;
  }

  function projectGroupKey(project, groupBy) {
    if (groupBy === 'risk') return project.risk || '未评估风险';
    if (groupBy === 'waiting') return isProjectWaiting(project) ? '等待反馈' : '正常推进';
    if (groupBy === 'type') return project.type || '未分类';
    return '';
  }

  function projectRowHtml(project) {
    const today = todayKey();
    const archived = isProjectArchived(project);
    const stageOpts = stagesOf(project);
    const waiting = isProjectWaiting(project);
    const due = project.due || '';
    const overdue = due && due < today && !archived;
    const nextFollow = project.followUp || '';
    const followOverdue = nextFollow && nextFollow < today && waiting;
    const progressText = project.progress || project.nextStep || '暂无进展描述';
    return '<tr>' +
      '<td>' +
        '<button type="button" class="project-link" data-action="open-project" data-id="' + escapeHtml(project.id) + '">' + escapeHtml(project.name || '未命名项目') + '</button>' +
        '<div class="cell-sub">' + escapeHtml(project.client || '未填写客户') + (project.owner ? ' · ' + escapeHtml(project.owner) : '') + (archived ? ' · <span class="badge badge-muted">已归档</span>' : '') + '</div>' +
      '</td>' +
      '<td>' +
        '<div>' + escapeHtml(project.type || '未分类') + '</div>' +
        '<select class="stage-select" data-change="project-stage" data-id="' + escapeHtml(project.id) + '" aria-label="切换项目阶段">' +
          (!project.stage ? '<option value="" selected>待确认</option>' : '') +
          stageOpts.map(function (s) { return optionHtml(s, s, project.stage || ''); }).join('') +
        '</select>' +
      '</td>' +
      '<td>' +
        '<div class="badge-list">' +
          (project.risk ? '<span class="badge ' + riskBadgeClass(project.risk) + '">' + escapeHtml(project.risk) + '</span>' : '<span class="badge badge-muted">未评估</span>') +
          (waiting ? '<span class="badge badge-waiting">等待' + (project.waitingFor ? ' · ' + escapeHtml(project.waitingFor) : '') + '</span>' : '') +
          (project.priority === '高' ? '<span class="badge badge-warn">高优先</span>' : '') +
        '</div>' +
        (nextFollow ? '<div class="cell-sub ' + (followOverdue ? 'text-danger' : '') + '">跟进 ' + escapeHtml(shortDate(nextFollow)) + (followOverdue ? ' · 逾期' : '') + '</div>' : '') +
      '</td>' +
      '<td class="cell-progress">' +
        '<div>' + escapeHtml(progressText) + '</div>' +
        (project.nextStep && project.progress ? '<div class="cell-sub">下一步：' + escapeHtml(project.nextStep) + '</div>' : '') +
      '</td>' +
      '<td>' +
        (due ? '<span class="badge ' + (overdue ? 'badge-danger' : 'badge-muted') + '">' + escapeHtml(shortDate(due)) + (overdue ? ' 逾期' : '') + '</span>' : '<span class="muted small">—</span>') +
        (project.bidDue ? '<div class="cell-sub">投标 ' + escapeHtml(shortDate(project.bidDue)) + '</div>' : '') +
      '</td>' +
      '<td><span class="muted small">' + escapeHtml(shortDate(project.updatedAt || project.createdAt)) + '</span></td>' +
      '<td>' +
        '<div class="row-actions">' +
          '<button type="button" class="btn small" data-action="edit-project" data-id="' + escapeHtml(project.id) + '">编辑</button>' +
          '<button type="button" class="btn small" data-action="project-doc" data-project-id="' + escapeHtml(project.id) + '">文档</button>' +
          '<button type="button" class="btn small ghost" data-action="delete-project" data-id="' + escapeHtml(project.id) + '">删除</button>' +
        '</div>' +
      '</td>' +
    '</tr>';
  }

  function renderProjectsView() {
    const filter=ui.projectFilters;
    const types=businessTypes;
    const stages=[...new Set((filter.type==='all'?Object.keys(flows):[filter.type]).flatMap(t=>flows[t]||[]))];
    const filtered = getFilteredProjects();
    let tbody = '';
    if (!filtered.length) {
      tbody = '<tr><td colspan="7"><div class="empty-state"><strong>' + (state.projects.length ? '没有符合筛选条件的项目' : '还没有项目') + '</strong><p>' + (state.projects.length ? '调整筛选条件，或清空搜索关键词。' : '点击右上角「新建项目」，按类型模板录入阶段、进展与下一步计划。') + '</p></div></td></tr>';
    } else if (filter.group === 'none') {
      tbody = filtered.map(projectRowHtml).join('');
    } else {
      const groups = new Map();
      for (const p of filtered) {
        const key = projectGroupKey(p, filter.group);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(p);
      }
      for (const entry of groups.entries()) {
        tbody += '<tr class="group-row"><td colspan="7">' + escapeHtml(entry[0]) + ' · ' + entry[1].length + ' 个项目</td></tr>';
        tbody += entry[1].map(projectRowHtml).join('');
      }
    }
    const sortOptions = [
      ['updatedAt', '按更新时间'],
      ['due', '按截止日'],
      ['bidDue', '按投标截止'],
      ['name', '按名称'],
      ['risk', '按风险'],
      ['priority', '按优先级'],
      ['stage', '按阶段'],
    ];
    const groupOptions = [
      ['none', '不分组'],
      ['risk', '按风险分组'],
      ['waiting', '按等待状态分组'],
      ['type', '按类型分组'],
    ];
    const activeAdvCount = (filter.risk !== 'all' ? 1 : 0) + (filter.group !== 'none' ? 1 : 0) + (filter.showArchived ? 1 : 0);
    const hasAnyFilter = Boolean(filter.search || filter.type !== 'all' || filter.stage !== 'all' || activeAdvCount);
    const moreOpen = Boolean(filter.moreOpen);
    return '<div class="toolbar toolbar-primary">' +
      '<input id="project-search" class="search-input" type="search" placeholder="搜索项目、客户、进展…" value="' + escapeHtml(filter.search) + '" data-input="project-search" aria-label="搜索项目">' +
      '<select data-change="project-filter" data-key="type" aria-label="按类型筛选"><option value="all">全部类型</option>' + types.map(function (t) { return optionHtml(t, t, filter.type); }).join('') + '</select>' +
      '<select data-change="project-filter" data-key="stage" aria-label="按阶段筛选"><option value="all">全部阶段</option>' + stages.map(function (s) { return optionHtml(s, s, filter.stage); }).join('') + '</select>' +
      '<select data-change="project-filter" data-key="sort" aria-label="排序字段">' + sortOptions.map(function (s) { return optionHtml(s[0], s[1], filter.sort); }).join('') + '</select>' +
      '<button type="button" class="btn small" data-action="toggle-sort-dir" title="切换排序方向">' + (filter.dir === 'asc' ? '↑ 升序' : '↓ 降序') + '</button>' +
      '<button type="button" class="btn small toolbar-filter-btn ' + (moreOpen || activeAdvCount ? 'active' : '') + '" data-action="toggle-project-filters" aria-expanded="' + String(moreOpen) + '">更多筛选' + (activeAdvCount ? ' · ' + activeAdvCount : '') + '</button>' +
      '<span class="spacer"></span>' +
      '<span class="muted small toolbar-count">共 ' + filtered.length + ' / ' + state.projects.length + '</span>' +
    '</div>' +
    (moreOpen
      ? '<div class="toolbar-drawer">' +
          '<label class="toolbar-drawer-field"><span class="muted small">风险</span><select data-change="project-filter" data-key="risk" aria-label="按风险筛选"><option value="all">全部风险</option>' + RISK_VALUES.map(function (r) { return optionHtml(r, r, filter.risk); }).join('') + '</select></label>' +
          '<label class="toolbar-drawer-field"><span class="muted small">分组</span><select data-change="project-filter" data-key="group" aria-label="分组方式">' + groupOptions.map(function (g) { return optionHtml(g[0], g[1], filter.group); }).join('') + '</select></label>' +
          '<label class="checkbox-row"><input type="checkbox" data-change="project-filter" data-key="showArchived"' + (filter.showArchived ? ' checked' : '') + '>显示已归档</label>' +
          (hasAnyFilter ? '<button type="button" class="btn small ghost" data-action="reset-project-filters">重置筛选</button>' : '') +
        '</div>'
      : '') +
    '<div class="table-wrap"><table class="data-table">' +
      '<thead><tr><th>项目</th><th>类型 / 阶段</th><th>风险 / 等待</th><th>进展与下一步</th><th>截止 / 跟进</th><th>更新于</th><th>操作</th></tr></thead>' +
      '<tbody>' + tbody + '</tbody>' +
    '</table></div>';
  }

  /* =========================================================
   * 项目详情
   * ======================================================= */
  function renderProjectDetailView() {
    const project = currentProject();
    if (!project) {
      return '<div class="empty-state"><strong>项目不存在或已删除</strong><p>返回项目列表重新选择。</p><div class="modal-actions inside"><button type="button" class="btn primary" data-action="nav" data-view="projects">返回项目列表</button></div></div>';
    }
    const today = todayKey();
    const archived = isProjectArchived(project);
    const stages = stagesOf(project);
    const currentIdx = stages.indexOf(project.stage || '');
    const waiting = isProjectWaiting(project);
    const dueOverdue = project.due && project.due < today && !archived;
    const followOverdue = project.followUp && project.followUp < today && waiting;

    const stepperHtml = stages.map(function (s, idx) {
      const isCurrent = s === project.stage;
      const cls = isCurrent ? 'stage-step current' : idx <= currentIdx && currentIdx >= 0 ? 'stage-step done' : 'stage-step';
      const inner = '<span>' + escapeHtml(s) + '</span>' + (idx < stages.length - 1 ? '<span class="step-arrow">›</span>' : '');
      if (isCurrent) return '<span class="' + cls + '">' + inner + '</span>';
      return '<button type="button" class="' + cls + '" data-action="set-project-stage" data-id="' + escapeHtml(project.id) + '" data-stage="' + escapeHtml(s) + '">' + inner + '</button>';
    }).join('');

    const projectTasks = state.tasks.filter(function (t) { return t && t.projectId === project.id; });
    const moduleMap = new Map();
    for (const task of projectTasks) {
      const mod = String(task.module || '').trim() || '未分模块';
      if (!moduleMap.has(mod)) moduleMap.set(mod, []);
      moduleMap.get(mod).push(task);
    }
    const moduleNames = Array.from(moduleMap.keys()).sort(function (a, b) {
      if (a === '未分模块') return 1;
      if (b === '未分模块') return -1;
      return a.localeCompare(b, 'zh-Hans-CN');
    });
    let tasksHtml = '';
    if (!projectTasks.length) {
      tasksHtml = '<div class="empty-state"><strong>还没有子任务</strong><p>每项子任务可独立设置截止日、跟进日、等待状态、模块与安排时间。</p></div>';
    } else {
      for (const mod of moduleNames) {
        const list = moduleMap.get(mod).slice().sort(function (a, b) {
          const ad = isTaskDone(a) ? 1 : 0;
          const bd = isTaskDone(b) ? 1 : 0;
          if (ad !== bd) return ad - bd;
          const au = taskDue(a) || '9999-99-99';
          const bu = taskDue(b) || '9999-99-99';
          if (au !== bu) return au < bu ? -1 : 1;
          return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
        });
        const doneCount = list.filter(isTaskDone).length;
        const percent = list.length ? Math.round(doneCount * 100 / list.length) : 0;
        tasksHtml += '<div class="module-block">' +
          '<div class="module-head">' +
            '<span>' + escapeHtml(mod) + ' <span class="muted small">' + doneCount + ' / ' + list.length + ' 完成</span></span>' +
            '<progress max="100" value="' + percent + '"></progress>' +
          '</div>' +
          '<div class="module-body">' + list.map(function (t) { return taskRowHtml(t, { showProject: false }); }).join('') + '</div>' +
        '</div>';
      }
    }

    const aiPolicy = isPlainObject(project.aiScopePolicy) ? project.aiScopePolicy : {};
    const metaBadges = '<div class="badge-list">' +
      '<span class="badge badge-accent">' + escapeHtml(project.type || '未分类') + '</span>' +
      '<span class="badge badge-info">' + escapeHtml(project.stage || '待确认') + '</span>' +
      (project.risk ? '<span class="badge ' + riskBadgeClass(project.risk) + '">风险 ' + escapeHtml(project.risk) + '</span>' : '') +
      (project.priority ? '<span class="badge badge-muted">优先级 ' + escapeHtml(project.priority) + '</span>' : '') +
      (waiting ? '<span class="badge badge-waiting">等待中' + (project.waitingFor ? ' · ' + escapeHtml(project.waitingFor) : '') + '</span>' : '') +
      (aiPolicy.forbidCrossProject ? '<span class="badge badge-privacy" title="禁止被其他项目跨项目引用">禁跨项目</span>' : '') +
      (aiPolicy.excludeFromGlobalAi ? '<span class="badge badge-privacy" title="禁止带入全局 AI 上下文">禁全局 AI</span>' : '') +
      (archived ? '<span class="badge badge-muted">已归档</span>' : '') +
    '</div>';

    return '<div class="detail-hero">' +
      '<div class="detail-hero-main">' +
        '<button type="button" class="btn small ghost" data-action="nav" data-view="projects">← 返回项目列表</button>' +
        metaBadges +
        '<div class="detail-meta">' +
          '<span>' + escapeHtml(project.client || '未填写客户') + '</span>' +
          (project.owner ? '<span>负责人：' + escapeHtml(project.owner) + '</span>' : '') +
          '<span>更新于 ' + escapeHtml(shortDate(project.updatedAt || project.createdAt)) + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="detail-actions">' +
        '<button type="button" class="btn" data-action="project-doc" data-project-id="' + escapeHtml(project.id) + '">项目文档</button>' +
        '<button type="button" class="btn ghost" data-action="delete-project" data-id="' + escapeHtml(project.id) + '">删除</button>' +
      '</div>' +
    '</div>' +
    '<div class="info-grid">' +
      '<div class="info-cell"><div class="label">截止日期</div><div class="value">' + (project.due ? escapeHtml(project.due) + (dueOverdue ? ' <span class="badge badge-danger">逾期</span>' : '') : '未设置') + '</div></div>' +
      '<div class="info-cell"><div class="label">投标 / 关键截止</div><div class="value">' + (project.bidDue ? escapeHtml(project.bidDue) : '未设置') + '</div></div>' +
      '<div class="info-cell"><div class="label">等待跟进</div><div class="value">' + (waiting ? escapeHtml(project.waitingFor || '等待中') + (project.followUp ? ' · ' + escapeHtml(project.followUp) + (followOverdue ? ' <span class="badge badge-danger">已逾期</span>' : '') : '') : '无') + '</div></div>' +
      '<div class="info-cell"><div class="label">子任务进度</div><div class="value">' + projectTasks.filter(isTaskDone).length + ' / ' + projectTasks.length + ' 已完成</div></div>' +
    '</div>' +
    '<div class="section-stack">' +
      '<div class="card card-pad">' +
        '<div class="card-head"><h2>阶段流程</h2><span class="muted small">点击阶段可跳过或回退</span></div>' +
        '<div class="stage-stepper">' + stepperHtml + '</div>' +
      '</div>' +
      '<div class="card card-pad">' +
        '<div class="card-head"><h2>进展与下一步</h2></div>' +
        '<form data-form="project-progress" class="section-stack">' +
          '<input type="hidden" name="id" value="' + escapeHtml(project.id) + '">' +
          '<label class="field"><span>进展描述</span><textarea name="progress" rows="3" placeholder="记录当前进展、客户反馈或方案状态…">' + escapeHtml(project.progress || '') + '</textarea></label>' +
          '<label class="field"><span>阶段 · ' + escapeHtml(project.type) + '</span><select name="stage">'+stageOptions(stages,project.stage)+'</select></label>' + stageToolbar() +
          '<label class="field"><span>下一步计划</span><textarea name="nextStep" rows="2" placeholder="明确下一步动作与预期…">' + escapeHtml(project.nextStep || '') + '</textarea></label>' +
          '<div class="modal-actions inside"><button type="submit" class="btn primary">保存进展</button></div>' +
        '</form>' +
      '</div>' +
      '<div class="card card-pad">' +
        '<div class="card-head"><h2>子任务与模块</h2><button type="button" class="btn small primary" data-action="new-task" data-project-id="' + escapeHtml(project.id) + '">新增子任务</button></div>' +
        tasksHtml +
      '</div>' +
      '<div class="card card-pad">' +
        '<div class="card-head"><h2>Markdown 文档</h2><span class="badge badge-muted">版本记录</span></div>' +
        '<div class="hint-box">项目和子任务各有一份文档。每次保存都会保留上一版。</div>' +
        '<div class="modal-actions inside">' +
          '<button type="button" class="btn primary" data-action="project-doc" data-project-id="' + escapeHtml(project.id) + '">打开项目文档</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  /* =========================================================
   * 阶段看板
   * ======================================================= */
  function renderBoardView() {
    const types=Object.keys(flows);
    const byStage=ui.boardGroup==='stage';
    const available=state.projects.filter(p=>ui.showBoardArchived || !isProjectArchived(p));
    if(byStage && !types.includes(ui.boardType)) ui.boardType=available[0]?.type || businessTypes[0];
    const filtered=available.filter(p=>ui.boardType==='all' || p.type===ui.boardType);
    const pending=byStage? filtered.filter(p=>!p.stage):[];
    let columns=[];
    if (byStage) {
      const stages=flows[ui.boardType];
      columns = stages.map(function (stage) {
        return { key: stage, label: stage, projects: filtered.filter(function (p) { return (p.stage || '') === stage; }) };
      });
    } else {
      columns = SMART_GROUPS.map(function (g) {
        return { key: g.key, label: g.label, projects: filtered.filter(function (p) { return smartGroupOf(p) === g.key; }) };
      });
    }

    const toolbar = '<div class="toolbar">' +
      '<div class="badge-list">' +
        '<button type="button" class="tab-btn ' + (ui.boardGroup === 'stage' ? 'active' : '') + '" data-action="board-group" data-group="stage">阶段看板</button>' +
        '<button type="button" class="tab-btn ' + (ui.boardGroup === 'smart' ? 'active' : '') + '" data-action="board-group" data-group="smart">风险与等待</button>' +
      '</div>' +
      '<select data-change="board-type" aria-label="按项目类型筛选看板">'+(byStage?'':'<option value="all">全部类型</option>') + types.map(t=>optionHtml(t,t,ui.boardType)).join('') + '</select>' +
      '<label class="checkbox-row"><input type="checkbox" data-change="board-archived"'+(ui.showBoardArchived?' checked':'')+'>显示已归档</label>' +
      '<span class="spacer"></span>' +
      '<span class="muted small">' + (ui.boardGroup === 'stage' ? '左右滑动查看更多阶段' : '智能分组仅查看，拖动切换阶段请使用阶段看板') + '</span>' +
    '</div>';

    const columnsHtml = columns.map(function (col) {
      const cards = col.projects.map(function (p) {
        const archived = isProjectArchived(p);
        const due = p.due || '';
        const overdue = due && due < todayKey() && !archived;
        const waiting = isProjectWaiting(p);
        const draggable = ui.boardGroup === 'stage';
        const tone = (p.risk === '紧急' || p.risk === '高' || overdue)
          ? 'danger'
          : waiting
            ? 'waiting'
            : p.priority === '高'
              ? 'accent'
              : 'neutral';
        return '<article class="kanban-card" data-tone="' + tone + '" data-action="open-project" data-id="' + escapeHtml(p.id) + '"' +
          (draggable ? ' draggable="true" data-drag-project="' + escapeHtml(p.id) + '"' : '') + '>' +
          '<div class="kanban-card-title">' + escapeHtml(p.name || '未命名项目') + '</div>' +
          (p.client ? '<div class="kanban-card-client">' + escapeHtml(p.client) + '</div>' : '') +
          '<div class="kanban-card-meta">' +
            (p.risk ? '<span class="badge ' + riskBadgeClass(p.risk) + '">' + escapeHtml(p.risk) + '</span>' : '') +
            (waiting ? '<span class="badge badge-waiting">等待反馈</span>' : '') +
            (due ? '<span class="badge ' + (overdue ? 'badge-danger' : 'badge-muted') + '">' + escapeHtml(shortDate(due)) + (overdue ? ' 逾期' : '') + '</span>' : '') +
            (p.owner ? '<span class="badge badge-muted">' + escapeHtml(p.owner) + '</span>' : '') +
          '</div>' +
          '<div class="kanban-card-progress">' + escapeHtml(p.progress || p.nextStep || '暂无进展描述') + '</div>' +
        '</article>';
      }).join('');
      return '<section class="kanban-col" data-stage="' + escapeHtml(col.key) + '">' +
        '<div class="kanban-col-head"><span>' + escapeHtml(col.label) + '</span><span class="kanban-count">' + col.projects.length + '</span></div>' +
        (cards || '<div class="kanban-empty">暂无项目</div>') +
      '</section>';
    }).join('');

    const unplaced=pending.length?'<details class="pending-projects" open><summary>待确认阶段 · '+pending.length+'</summary>'+pending.map(p=>'<button class="btn small" data-action="edit-project" data-id="'+escapeHtml(p.id)+'">'+escapeHtml(p.name)+'</button>').join('')+'</details>':'';
    return toolbar + '<div class="kanban-board" tabindex="0" aria-label="阶段看板">' + columnsHtml + '</div>'+unplaced;
  }

  /* =========================================================
   * 随手记
   * ======================================================= */
  function noteFormFields(note) {
    const n = note || {};
    const projectOptions = '<option value="">不关联项目</option>' + state.projects.map(function (p) {
      return optionHtml(p.id, p.name || '未命名项目', n.projectId || '');
    }).join('');
    return '<label class="field span-2"><span>内容</span><textarea name="text" rows="3" required placeholder="记录客户沟通、会议结论、需求变更、厂商反馈…">' + escapeHtml(n.text || '') + '</textarea></label>' +
      '<label class="field"><span>关联项目</span><select name="projectId">' + projectOptions + '</select></label>' +
      '<label class="field"><span>类型</span><select name="category">' + NOTE_CATEGORIES.map(function (c) { return optionHtml(c, c, n.category || '客户沟通'); }).join('') + '</select></label>';
  }

  function renderNotesView() {
    const filters = ui.noteFilters;
    const q = String(filters.search || '').trim().toLowerCase();
    const projectOptions = '<option value="">不关联特定项目</option>' + state.projects.map(function (p) {
      return optionHtml(p.id, p.name || '未命名项目', '');
    }).join('');
    const quickForm = '<section class="card card-pad note-form-card">' +
      '<div class="note-composer-head">' +
        '<h2>快速记录</h2>' +
        '<span class="muted small"><span class="desktop-only-hint">按 Ctrl/⌘ + Enter 立即保存 · </span>仅保存在工作台</span>' +
      '</div>' +
      '<form data-form="note-form" class="note-composer-form">' +
        '<textarea name="text" rows="4" required class="note-composer-textarea" placeholder="记下刚确认的客户口径、会议结论、需求变更或厂商反馈…"></textarea>' +
        '<div class="note-composer-bar">' +
          '<div class="note-composer-selects">' +
            '<select name="projectId" aria-label="关联项目">' + projectOptions + '</select>' +
            '<select name="category" aria-label="类型">' + NOTE_CATEGORIES.map(function (c) { return optionHtml(c, c, '客户沟通'); }).join('') + '</select>' +
          '</div>' +
          '<button type="submit" class="btn primary">保存随手记</button>' +
        '</div>' +
      '</form>' +
    '</section>';
    const filtered = state.notes.filter(function (n) {
      if (filters.projectId !== 'all' && (n.projectId || '') !== filters.projectId) return false;
      if (filters.category !== 'all' && (n.category || '') !== filters.category) return false;
      if (q && !String(n.text || '').toLowerCase().includes(q)) return false;
      return true;
    }).sort(function (a, b) {
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
    let listHtml = '';
    if (!filtered.length) {
      listHtml = '<div class="empty-state"><strong>' + (state.notes.length ? '没有符合条件的随手记' : '还没有随手记') + '</strong><p>上课、会议、客户电话后的要点都可以先记在这里，并关联到项目。</p></div>';
    } else {
      const groups = new Map();
      for (const note of filtered) {
        const day = toDateKeyAny(note.createdAt) || '未知日期';
        if (!groups.has(day)) groups.set(day, []);
        groups.get(day).push(note);
      }
      let blocks = '';
      for (const entry of groups.entries()) {
        const cards = entry[1].map(function (n) {
          const time = formatTime(n.createdAt);
          const proj = n.projectId ? projectName(n.projectId) : '常规笔记';
          return '<article class="note-card" data-note-id="' + escapeHtml(n.id) + '">' +
            '<div class="note-head">' +
              (time ? '<span class="note-time">' + escapeHtml(time) + '</span>' : '') +
              '<span class="note-cat-tag">' + escapeHtml(n.category || '其他') + '</span>' +
              (n.projectId
                ? '<button type="button" class="task-proj-ref" data-action="open-project" data-id="' + escapeHtml(n.projectId) + '"><i class="proj-dot ' + projectDotClass(n.projectId) + '" aria-hidden="true"></i><span>' + escapeHtml(proj) + '</span></button>'
                : '<span class="muted small">' + escapeHtml(proj) + '</span>') +
              '<div class="note-actions">' +
                '<button type="button" class="btn small ghost task-ai-btn" data-action="ask-ai-note" data-id="' + escapeHtml(n.id) + '" title="让右侧 Hermes 提炼或改写这条随手记">问 AI</button>' +
                '<button type="button" class="btn small ghost" data-action="note-edit" data-id="' + escapeHtml(n.id) + '">编辑</button>' +
                '<button type="button" class="btn small ghost" data-action="note-delete" data-id="' + escapeHtml(n.id) + '">删除</button>' +
              '</div>' +
            '</div>' +
            '<div class="note-text">' + escapeHtml(n.text || '') + '</div>' +
          '</article>';
        }).join('');
        blocks += '<div class="note-day"><div class="note-date-head"><span>' + escapeHtml(entry[0]) + '</span><span class="mono-count">' + pad2(entry[1].length) + '</span></div><div class="note-day-items">' + cards + '</div></div>';
      }
      listHtml = '<div class="note-list">' + blocks + '</div>';
    }
    const filterBar = '<div class="toolbar notes-toolbar">' +
      '<input id="note-search" class="search-input" type="search" placeholder="搜索随手记内容…" value="' + escapeHtml(filters.search) + '" data-input="note-search" aria-label="搜索随手记">' +
      '<select data-change="note-filter" data-key="projectId" aria-label="按项目筛选随手记"><option value="all">全部项目</option>' + state.projects.map(function (p) {
        return optionHtml(p.id, p.name || '未命名项目', filters.projectId);
      }).join('') + '</select>' +
      '<select data-change="note-filter" data-key="category" aria-label="按类型筛选随手记"><option value="all">全部类型</option>' + NOTE_CATEGORIES.map(function (c) {
        return optionHtml(c, c, filters.category);
      }).join('') + '</select>' +
      '<span class="mono-count">' + filtered.length + ' 条</span>' +
    '</div>';
    return '<div class="notes-shell">' + quickForm + filterBar + listHtml + '</div>';
  }

  /* =========================================================
   * 周月复盘
   * ======================================================= */
  function getReviewPeriod(tab, offset) {
    const now = new Date();
    if (tab === 'weekly') {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (offset || 0) * 7);
      const day = d.getDay();
      const diff = (day + 6) % 7;
      d.setDate(d.getDate() - diff);
      const start = dateKey(d);
      const endDate = new Date(d);
      endDate.setDate(endDate.getDate() + 6);
      const end = dateKey(endDate);
      return { tab: 'weekly', start: start, end: end, key: 'weekly:' + start, label: start + ' ~ ' + end };
    }
    const m = new Date(now.getFullYear(), now.getMonth() + (offset || 0), 1);
    const start = dateKey(m);
    const endDate = new Date(m.getFullYear(), m.getMonth() + 1, 0);
    const end = dateKey(endDate);
    const monthKey = m.getFullYear() + '-' + pad2(m.getMonth() + 1);
    return { tab: 'monthly', start: start, end: end, key: 'monthly:' + monthKey, label: m.getFullYear() + '年' + (m.getMonth() + 1) + '月' };
  }

  function inDateRange(value, start, end) {
    const k = toDateKeyAny(value);
    return Boolean(k && k >= start && k <= end);
  }

  function projectHealth() {
    const today = todayKey();
    const stale = [];
    const overdue = [];
    const waiting = [];
    const nearBid = [];
    const missingNext = [];
    for (const p of state.projects) {
      if (!p || isProjectArchived(p)) continue;
      const updated = toDateKeyAny(p.updatedAt || p.createdAt);
      if (updated && daysBetween(updated, today) > 14) stale.push(p);
      if (p.due && p.due < today) overdue.push(p);
      if (isProjectWaiting(p)) waiting.push(p);
      if (p.bidDue && p.bidDue >= today && daysBetween(today, p.bidDue) <= 14) nearBid.push(p);
      if (!String(p.nextStep || '').trim()) missingNext.push(p);
    }
    return { stale: stale, overdue: overdue, waiting: waiting, nearBid: nearBid, missingNext: missingNext };
  }

  function reviewSavedRecord(period) {
    const reviews = Array.isArray(state.settings.reviews) ? state.settings.reviews : [];
    let found = null;
    for (const r of reviews) {
      if (r && r.type === period.tab && r.period === period.key) {
        if (!found || String(r.updatedAt || '') > String(found.updatedAt || '')) found = r;
      }
    }
    return found;
  }

  function generateReview(period) {
    const done = state.tasks.filter(function (t) {
      return isTaskDone(t) && inDateRange(t.completedAt || t.updatedAt, period.start, period.end);
    });
    const updatedProjects = state.projects.filter(function (p) {
      return inDateRange(p.updatedAt || p.createdAt, period.start, period.end);
    });
    const openTasks = state.tasks.filter(function (t) { return !isTaskDone(t); });
    const health = projectHealth();
    const lines = [];
    if (period.tab === 'weekly') {
      lines.push('# 周报复盘（' + period.start + ' ~ ' + period.end + '）', '');
      lines.push('## 一、本周完成事项');
      if (done.length) {
        for (const t of done) lines.push('- [x] ' + (t.title || '未命名任务') + '（' + projectName(t.projectId) + '）· ' + toDateKeyAny(t.completedAt || t.updatedAt));
      } else {
        lines.push('- 本周暂无已完成任务记录');
      }
      lines.push('', '## 二、项目进展');
      if (updatedProjects.length) {
        for (const p of updatedProjects) {
          lines.push('- ' + (p.name || '未命名项目') + '【' + (p.type || '未分类') + ' / ' + (p.stage || '待确认') + '】：' + (p.progress || '暂无进展描述') + '；下一步：' + (p.nextStep || '未填写'));
        }
      } else {
        lines.push('- 本周暂无项目更新记录');
      }
      lines.push('', '## 三、遗留任务');
      const leftover = openTasks.filter(function (t) {
        const due = taskDue(t);
        const follow = taskFollowUp(t);
        return (due && due <= period.end) || t.waiting || (follow && follow <= period.end);
      });
      if (leftover.length) {
        for (const t of leftover) {
          const bits = [];
          if (taskDue(t)) bits.push('截止 ' + taskDue(t));
          if (taskFollowUp(t)) bits.push('跟进 ' + taskFollowUp(t));
          if (t.waiting) bits.push('等待中');
          lines.push('- ' + (t.title || '未命名任务') + '（' + projectName(t.projectId) + '）' + (bits.length ? ' · ' + bits.join(' / ') : ''));
        }
      } else {
        lines.push('- 暂无遗留任务');
      }
      lines.push('', '## 四、下周计划');
      const nextEnd = addDays(period.end, 7);
      const nextTasks = openTasks.filter(function (t) {
        const due = taskDue(t);
        return (due && due > period.end && due <= nextEnd) || (t.scheduledDate && t.scheduledDate > period.end && t.scheduledDate <= nextEnd);
      });
      if (nextTasks.length) {
        for (const t of nextTasks) lines.push('- ' + (t.title || '未命名任务') + '（' + projectName(t.projectId) + '）' + (taskDue(t) ? ' · 截止 ' + taskDue(t) : ''));
      } else {
        lines.push('- 暂无已排期的下周任务，可结合项目「下一步」补充');
      }
      lines.push('', '## 五、风险与排查');
      lines.push('- 长期未更新项目：' + (health.stale.length ? health.stale.map(function (p) { return p.name; }).join('、') : '无'));
      lines.push('- 逾期项目：' + (health.overdue.length ? health.overdue.map(function (p) { return p.name + '（截止 ' + p.due + '）'; }).join('、') : '无'));
      lines.push('- 等待反馈项目：' + (health.waiting.length ? health.waiting.map(function (p) { return p.name + (p.waitingFor ? '（' + p.waitingFor + '）' : ''); }).join('、') : '无'));
      lines.push('- 临近投标/关键截止项目：' + (health.nearBid.length ? health.nearBid.map(function (p) { return p.name + '（' + p.bidDue + '）'; }).join('、') : '无'));
      lines.push('- 缺少下一步计划项目：' + (health.missingNext.length ? health.missingNext.map(function (p) { return p.name; }).join('、') : '无'));
    } else {
      lines.push('# 月度分析（' + period.label + '）', '');
      lines.push('## 一、本月完成与推进');
      if (done.length) {
        for (const t of done) lines.push('- [x] ' + (t.title || '未命名任务') + '（' + projectName(t.projectId) + '）');
      } else {
        lines.push('- 本月暂无已完成任务记录');
      }
      lines.push('', '## 二、精力分配');
      lines.push('- 工时 / 精力占比：未知（系统没有工时记录，无法计算精力占比）');
      const activeProjects = state.projects.filter(function (p) { return !isProjectArchived(p); });
      const rows = activeProjects.map(function (p) {
        const tasks = state.tasks.filter(function (t) { return t.projectId === p.id; });
        const doneInMonth = tasks.filter(function (t) { return isTaskDone(t) && inDateRange(t.completedAt || t.updatedAt, period.start, period.end); }).length;
        const open = tasks.filter(function (t) { return !isTaskDone(t); }).length;
        return '- ' + (p.name || '未命名项目') + '：本月完成 ' + doneInMonth + ' 项，未完成 ' + open + ' 项（任务数，非工时）';
      });
      if (rows.length) lines.push.apply(lines, rows);
      lines.push('', '## 三、项目类型占比（按项目数量）');
      const byType = {};
      for (const p of activeProjects) {
        const type = p.type || '未分类';
        byType[type] = (byType[type] || 0) + 1;
      }
      const totalProjects = activeProjects.length;
      if (totalProjects) {
        for (const type of Object.keys(byType)) {
          const pct = Math.round(byType[type] * 100 / totalProjects);
          lines.push('- ' + type + '：' + byType[type] + ' 个（' + pct + '%）');
        }
      } else {
        lines.push('- 暂无在手项目');
      }
      lines.push('', '## 四、延期原因');
      const delayed = openTasks.filter(function (t) { const due = taskDue(t); return due && due < todayKey(); });
      if (delayed.length) {
        for (const t of delayed) {
          lines.push('- ' + (t.title || '未命名任务') + '（' + projectName(t.projectId) + '，截止 ' + taskDue(t) + '）：延期原因 ' + (t.delayReason ? t.delayReason : '未知（未填写延期原因）'));
        }
      } else {
        lines.push('- 暂无逾期任务');
      }
      lines.push('', '## 五、重复工作与自动化机会');
      lines.push('- 暂无工时记录');
      lines.push('', '## 六、项目健康排查');
      lines.push('- 长期未更新：' + (health.stale.length ? health.stale.map(function (p) { return p.name; }).join('、') : '无'));
      lines.push('- 等待反馈：' + (health.waiting.length ? health.waiting.map(function (p) { return p.name; }).join('、') : '无'));
      lines.push('- 临近投标/关键截止：' + (health.nearBid.length ? health.nearBid.map(function (p) { return p.name + '（' + p.bidDue + '）'; }).join('、') : '无'));
    }
    return lines.join('\n');
  }

  function renderReviewInsights(period) {
    if (period.tab === 'weekly') {
      const health = projectHealth();
      function listSection(title, items, renderer) {
        return '<div class="insight-block"><h4>' + title + ' <span class="badge badge-muted">' + items.length + '</span></h4>' +
          (items.length ? '<ul class="insight-list">' + items.map(function (item) { return '<li>' + escapeHtml(renderer(item)) + '</li>'; }).join('') + '</ul>' : '<div class="section-empty">无</div>') +
        '</div>';
      }
      return '<div class="card card-pad">' +
        '<div class="card-head"><h2>项目健康排查</h2><span class="muted small">当前快照</span></div>' +
        listSection('长期未更新（>14 天）', health.stale, function (p) { return p.name; }) +
        listSection('逾期项目', health.overdue, function (p) { return p.name + ' · 截止 ' + p.due; }) +
        listSection('等待反馈', health.waiting, function (p) { return p.name + (p.waitingFor ? ' · ' + p.waitingFor : ''); }) +
        listSection('临近投标 / 关键截止（14 天内）', health.nearBid, function (p) { return p.name + ' · ' + p.bidDue; }) +
        listSection('缺少下一步计划', health.missingNext, function (p) { return p.name; }) +
      '</div>';
    }
    const activeProjects = state.projects.filter(function (p) { return !isProjectArchived(p); });
    const typeCounts = {};
    for (const p of activeProjects) {
      const type = p.type || '未分类';
      typeCounts[type] = (typeCounts[type] || 0) + 1;
    }
    const typeRows = Object.keys(typeCounts).length
      ? '<table class="data-mini-table"><thead><tr><th>类型</th><th>项目数</th><th>占比</th></tr></thead><tbody>' +
        Object.keys(typeCounts).map(function (type) {
          const pct = Math.round(typeCounts[type] * 100 / activeProjects.length);
          return '<tr><td>' + escapeHtml(type) + '</td><td>' + typeCounts[type] + '</td><td>' + pct + '%</td></tr>';
        }).join('') + '</tbody></table>'
      : '<div class="section-empty">暂无在手项目</div>';
    const delayed = state.tasks.filter(function (t) {
      const due = taskDue(t);
      return !isTaskDone(t) && due && due < todayKey();
    });
    const projectRows = activeProjects.length
      ? '<table class="data-mini-table"><thead><tr><th>项目</th><th>本月完成</th><th>未完成</th></tr></thead><tbody>' +
        activeProjects.map(function (p) {
          const tasks = state.tasks.filter(function (t) { return t.projectId === p.id; });
          const doneInMonth = tasks.filter(function (t) { return isTaskDone(t) && inDateRange(t.completedAt || t.updatedAt, period.start, period.end); }).length;
          const open = tasks.filter(function (t) { return !isTaskDone(t); }).length;
          return '<tr><td>' + escapeHtml(p.name || '未命名项目') + '</td><td>' + doneInMonth + '</td><td>' + open + '</td></tr>';
        }).join('') + '</tbody></table>'
      : '<div class="section-empty">暂无在手项目</div>';
    return '<div class="card card-pad">' +
      '<div class="card-head"><h2>月度数据依据</h2></div>' +
      '<div class="alert alert-warning">工时与精力占比：未知（系统未记录工时，无工时依据）。以下占比仅为任务数或项目数。</div>' +
      '<div class="insight-block"><h4>按项目任务数（非工时）</h4>' + projectRows + '</div>' +
      '<div class="insight-block"><h4>项目类型占比（按项目数量）</h4>' + typeRows + '</div>' +
      '<div class="insight-block"><h4>逾期任务与延期原因</h4>' +
        (delayed.length ? '<ul class="insight-list">' + delayed.map(function (t) {
          return '<li>' + escapeHtml(t.title || '未命名任务') + ' · ' + escapeHtml(projectName(t.projectId)) + ' · 截止 ' + escapeHtml(taskDue(t)) + ' · 原因：' + escapeHtml(t.delayReason || '未知（未填写）') + '</li>';
        }).join('') + '</ul>' : '<div class="section-empty">暂无逾期任务</div>') +
      '</div>' +
      '<div class="insight-block"><h4>重复工作与自动化机会</h4><div class="section-empty">未知（无自动推断，需人工复盘）</div></div>' +
    '</div>';
  }

  function buildReviewSeries(period) {
    const today = todayKey();
    if (period.tab === 'weekly') {
      const dayLabels = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
      const base = new Date(period.start + 'T00:00:00');
      const series = [];
      for (let i = 0; i < 7; i += 1) {
        const d = new Date(base);
        d.setDate(base.getDate() + i);
        const key = dateKey(d);
        let done = 0;
        let added = 0;
        for (const t of state.tasks) {
          if (!t) continue;
          if (isTaskDone(t) && toDateKeyAny(t.completedAt || t.updatedAt) === key) done += 1;
          if (toDateKeyAny(t.createdAt) === key) added += 1;
        }
        series.push({ label: key === today ? '今天' : dayLabels[i], done: done, added: added });
      }
      return series;
    }
    const base = new Date(period.start + 'T00:00:00');
    const endD = new Date(period.end + 'T00:00:00');
    const totalDays = Math.max(28, Math.round((endD - base) / 86400000) + 1);
    const bucketCount = Math.ceil(totalDays / 7);
    const series = [];
    for (let w = 0; w < bucketCount; w += 1) {
      const bStart = new Date(base);
      bStart.setDate(base.getDate() + w * 7);
      const bEnd = new Date(base);
      bEnd.setDate(Math.min(base.getDate() + totalDays - 1, base.getDate() + w * 7 + 6));
      const sk = dateKey(bStart);
      const ek = dateKey(bEnd);
      let done = 0;
      let added = 0;
      for (const t of state.tasks) {
        if (!t) continue;
        if (isTaskDone(t) && inDateRange(t.completedAt || t.updatedAt, sk, ek)) done += 1;
        if (inDateRange(t.createdAt, sk, ek)) added += 1;
      }
      series.push({ label: '第' + (w + 1) + '周', done: done, added: added });
    }
    return series;
  }

  function renderReviewBarChart(series) {
    const w = 520;
    const h = 158;
    const padL = 30;
    const padR = 14;
    const padT = 16;
    const padB = 28;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;
    const rawMax = series.reduce(function (m, s) { return Math.max(m, s.done, s.added); }, 0);
    const maxVal = rawMax <= 4 ? 4 : rawMax <= 10 ? 10 : Math.ceil(rawMax / 5) * 5;
    const step = innerW / Math.max(1, series.length);
    const barW = Math.min(20, Math.max(10, step * 0.30));

    const gridLines = [0, 0.5, 1].map(function (ratio) {
      const y = Math.round(padT + innerH * (1 - ratio));
      const val = Math.round(maxVal * ratio);
      return '<line x1="' + padL + '" y1="' + y + '" x2="' + (w - padR) + '" y2="' + y + '" class="review-chart-grid" />' +
        '<text x="' + (padL - 7) + '" y="' + (y + 3.5) + '" text-anchor="end" class="review-chart-axis">' + val + '</text>';
    }).join('');

    const bars = series.map(function (s, idx) {
      const cx = padL + step * idx + step / 2;
      const hDone = s.done > 0 ? Math.max(4, Math.round((s.done / maxVal) * innerH)) : 2;
      const hAdded = s.added > 0 ? Math.max(4, Math.round((s.added / maxVal) * innerH)) : 2;
      const yDone = padT + innerH - hDone;
      const yAdded = padT + innerH - hAdded;
      return '<g>' +
        '<rect x="' + (cx - barW - 2.5).toFixed(1) + '" y="' + yDone + '" width="' + barW.toFixed(1) + '" height="' + hDone + '" rx="2" class="review-bar-done ' + (s.done === 0 ? 'is-zero' : '') + '"><title>' + escapeHtml(s.label) + ' 完成 ' + s.done + ' 项</title></rect>' +
        '<rect x="' + (cx + 2.5).toFixed(1) + '" y="' + yAdded + '" width="' + barW.toFixed(1) + '" height="' + hAdded + '" rx="2" class="review-bar-added ' + (s.added === 0 ? 'is-zero' : '') + '"><title>' + escapeHtml(s.label) + ' 新增 ' + s.added + ' 项</title></rect>' +
        '<text x="' + cx.toFixed(1) + '" y="' + (h - 7) + '" text-anchor="middle" class="review-chart-label">' + escapeHtml(s.label) + '</text>' +
      '</g>';
    }).join('');

    return '<svg class="review-chart-svg" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="任务完成与新增节奏柱状图">' + gridLines + bars + '</svg>';
  }

  function buildReviewHealthRows() {
    const today = todayKey();
    const cfg = sentinelConfig();
    const rows = [];
    const excludedIds = new Set();
    for (const p of state.projects) {
      if (p && p.aiScopePolicy && p.aiScopePolicy.excludeFromGlobalAi) excludedIds.add(p.id);
    }
    for (const p of state.projects) {
      if (!p || isProjectArchived(p) || excludedIds.has(p.id)) continue;
      const updated = toDateKeyAny(p.updatedAt || p.createdAt);
      const staleDays = updated ? daysBetween(updated, today) : 0;
      if (updated && staleDays > cfg.staleDays) {
        rows.push({ kind: 'warn', action: 'open-project', id: p.id, title: p.name || '未命名项目', meta: '停滞 ' + staleDays + ' 天' });
      } else if (p.due && p.due < today) {
        rows.push({ kind: 'danger', action: 'open-project', id: p.id, title: p.name || '未命名项目', meta: '项目逾期 ' + shortDate(p.due) });
      } else if (p.bidDue && p.bidDue >= today && daysBetween(today, p.bidDue) <= 7) {
        rows.push({ kind: 'warn', action: 'open-project', id: p.id, title: p.name || '未命名项目', meta: '投标 ' + shortDate(p.bidDue) });
      }
    }
    const overdueTasks = state.tasks.filter(function (t) {
      if (!t || isTaskDone(t)) return false;
      if (t.projectId && excludedIds.has(t.projectId)) return false;
      const due = taskDue(t);
      return Boolean(due && due < today);
    }).sort(function (a, b) {
      return compareTasksByUrgency(a, b, 'all');
    });
    for (const t of overdueTasks.slice(0, 6)) {
      const due = taskDue(t);
      const diff = daysBetween(due, today);
      rows.push({
        kind: 'danger',
        action: 'edit-task',
        id: t.id,
        title: t.title || '未命名任务',
        meta: diff === 1 ? '逾期 昨天' : '逾期 ' + shortDate(due),
      });
    }
    return { rows: rows.slice(0, 8), totalAlerts: rows.length, skippedPrivate: excludedIds.size };
  }

  function renderReviewView() {
    const tab = ui.reviewTab;
    const offset = ui.reviewOffset[tab] || 0;
    const period = getReviewPeriod(tab, offset);
    const saved = reviewSavedRecord(period);
    const hasCustomDraft = Object.prototype.hasOwnProperty.call(ui.reviewDrafts, period.key);
    const rawDraft = hasCustomDraft
      ? ui.reviewDrafts[period.key]
      : (saved ? saved.content : generateReview(period));
    const isEditMode = Boolean(ui.reviewEditMode);
    const renderedMd = rawDraft && rawDraft.trim()
      ? (window.wbMarkdown && typeof window.wbMarkdown.renderToHtml === 'function'
          ? window.wbMarkdown.renderToHtml(rawDraft)
          : renderMarkdown(rawDraft))
      : '<p class="muted">暂无复盘内容，可点击「刷新复盘」根据实时数据生成。</p>';

    const series = buildReviewSeries(period);
    const doneInPeriod = state.tasks.filter(function (t) {
      return t && isTaskDone(t) && inDateRange(t.completedAt || t.updatedAt, period.start, period.end);
    }).length;
    const addedInPeriod = state.tasks.filter(function (t) {
      return t && inDateRange(t.createdAt, period.start, period.end);
    }).length;
    const waitingCount = state.tasks.filter(function (t) {
      return t && !isTaskDone(t) && Boolean(t.waiting);
    }).length;
    const healthData = buildReviewHealthRows();

    const tabs = '<div class="review-topbar">' +
      '<div class="segmented" role="tablist" aria-label="复盘周期">' +
        '<button type="button" class="seg-btn ' + (tab === 'weekly' ? 'active' : '') + '" data-action="review-tab" data-tab="weekly">每周复盘</button>' +
        '<button type="button" class="seg-btn ' + (tab === 'monthly' ? 'active' : '') + '" data-action="review-tab" data-tab="monthly">每月分析</button>' +
      '</div>' +
      '<div class="review-period-nav">' +
        '<button type="button" class="btn small ghost" data-action="review-prev">← 上一' + (tab === 'weekly' ? '周' : '月') + '</button>' +
        '<span class="period-label mono">' + escapeHtml(period.label) + '</span>' +
        '<button type="button" class="btn small ghost" data-action="review-next">下一' + (tab === 'weekly' ? '周' : '月') + ' →</button>' +
        (offset !== 0 ? '<button type="button" class="btn small ghost" data-action="review-today">回到当前</button>' : '') +
      '</div>' +
    '</div>';

    const statsStrip = '<div class="review-stats-grid">' +
      '<div class="stat-card review-stat-card warn"><div class="stat-value">' + doneInPeriod + '</div><div class="stat-label">' + (tab === 'weekly' ? '本周完成任务' : '本月完成任务') + '</div></div>' +
      '<div class="stat-card review-stat-card info"><div class="stat-value">' + addedInPeriod + '</div><div class="stat-label">' + (tab === 'weekly' ? '本周新增任务' : '本月新增任务') + '</div></div>' +
      '<div class="stat-card review-stat-card ' + (waitingCount ? 'amber' : '') + '"><div class="stat-value">' + waitingCount + '</div><div class="stat-label">当前等待阻塞项</div></div>' +
      '<div class="stat-card review-stat-card ' + (healthData.totalAlerts ? 'danger' : '') + '"><div class="stat-value">' + healthData.totalAlerts + '</div><div class="stat-label">待处理健康告警</div></div>' +
    '</div>';

    const chartCard = '<section class="card card-pad review-panel">' +
      '<div class="card-head">' +
        '<h2>完成与新增节奏</h2>' +
        '<div class="review-legend">' +
          '<span class="review-legend-item"><i class="review-swatch is-done" aria-hidden="true"></i>完成</span>' +
          '<span class="review-legend-item"><i class="review-swatch is-added" aria-hidden="true"></i>新增</span>' +
        '</div>' +
      '</div>' +
      '<div class="review-chart-box">' + renderReviewBarChart(series) + '</div>' +
    '</section>';

    const healthCard = '<section class="card card-pad review-panel">' +
      '<div class="card-head">' +
        '<h2>项目健康排查</h2>' +
        '<span class="muted small">' + (healthData.skippedPrivate ? '已自动跳过隐私隔离项目' : '实时状态快照') + '</span>' +
      '</div>' +
      '<div class="review-health-list">' +
        (healthData.rows.length
          ? healthData.rows.map(function (r) {
              return '<button type="button" class="review-health-row" data-action="' + r.action + '" data-id="' + escapeHtml(r.id) + '">' +
                '<span class="health-dot ' + (r.kind === 'danger' ? 'is-danger' : 'is-warn') + '" aria-hidden="true"></span>' +
                '<span class="review-health-title">' + escapeHtml(r.title) + '</span>' +
                '<span class="review-health-meta mono">' + escapeHtml(r.meta) + '</span>' +
              '</button>';
            }).join('')
          : '<div class="section-empty">当前所有非隐私项目健康度良好，无停滞或逾期项。</div>') +
      '</div>' +
    '</section>';

    const editor = '<section class="card card-pad review-draft-card">' +
      '<div class="card-head">' +
        '<div class="card-head-left">' +
          '<h2>' + (tab === 'weekly' ? '本周复盘正文' : '本月分析正文') + '</h2>' +
          (saved
            ? '<span class="muted small">已保存 · ' + escapeHtml(shortDate(saved.updatedAt)) + ' ' + escapeHtml(formatTime(saved.updatedAt)) + '</span>'
            : '<span class="muted small">按实时数据预览</span>') +
        '</div>' +
        '<div class="review-draft-actions">' +
          '<button type="button" class="btn small ghost task-ai-btn" data-action="ask-ai-review" data-period-key="' + escapeHtml(period.key) + '" data-period-label="' + escapeHtml(period.label) + '" title="把当前复盘交给右侧 Hermes 精简或提炼">交给 AI</button>' +
          '<button type="button" class="btn small ghost" data-action="review-generate">刷新复盘</button>' +
          '<button type="button" class="btn small ghost" data-action="review-toggle-edit">' + (isEditMode ? '返回预览' : '编辑') + '</button>' +
          '<button type="button" class="btn small" data-action="review-copy">复制</button>' +
          '<button type="button" class="btn small primary" data-action="review-save">保存复盘</button>' +
        '</div>' +
      '</div>' +
      (isEditMode
        ? '<textarea id="review-editor" class="review-editor" rows="11" placeholder="在这里修改复盘内容，完成后点「返回预览」或「保存复盘」…" spellcheck="false">' + escapeHtml(rawDraft) + '</textarea>'
        : '<div class="review-md-preview md-body" data-review-preview>' + renderedMd + '</div>') +
      '<div class="review-draft-foot muted small">内容全部来自工作台本地真实数据；未记录工时时不推测工时占比。</div>' +
    '</section>';

    const extraInsights = '<details class="review-more-fold">' +
      '<summary class="muted small">' + (tab === 'weekly' ? '展开完整项目健康分组明细' : '展开月度项目/类型占比与逾期原因明细') + '</summary>' +
      '<div class="review-more-body">' + renderReviewInsights(period) + '</div>' +
    '</details>';

    return '<div class="review-page">' +
      tabs +
      statsStrip +
      '<div class="review-charts-grid">' + chartCard + healthCard + '</div>' +
      editor +
      extraInsights +
    '</div>';
  }

  /* =========================================================
   * 应用导航（兼容 apps.js，支持网页增删改与隐藏）
   * ======================================================= */
  function getAppsConfig() {
    const raw = isPlainObject(state.settings && state.settings.apps) ? state.settings.apps : {};
    return {
      custom: Array.isArray(raw.custom) ? raw.custom.filter(isPlainObject) : [],
      overrides: isPlainObject(raw.overrides) ? raw.overrides : {},
      hidden: Array.isArray(raw.hidden) ? raw.hidden.filter(function (x) { return typeof x === 'string'; }) : [],
    };
  }

  function getResolvedApps() {
    const defaults = Array.isArray(window.DEFAULT_APPS) ? window.DEFAULT_APPS.filter(isPlainObject) : [];
    const cfg = getAppsConfig();
    const hiddenSet = new Set(cfg.hidden);
    const list = [];
    for (const item of defaults) {
      const id = String(item.id || item.name || '');
      if (!id || hiddenSet.has(id)) continue;
      const ov = isPlainObject(cfg.overrides[id]) ? cfg.overrides[id] : null;
      list.push(Object.assign({}, item, ov || {}, { id: id, _source: 'default', _overridden: Boolean(ov) }));
    }
    for (const item of cfg.custom) {
      if (!item.id) continue;
      list.push(Object.assign({}, item, { _source: 'custom' }));
    }
    return { list: list, hiddenCount: cfg.hidden.length, hasChanges: cfg.custom.length > 0 || cfg.hidden.length > 0 || Object.keys(cfg.overrides).length > 0 };
  }

  function openAppLinkModal(appId) {
    const resolved = getResolvedApps();
    const existing = appId ? resolved.list.find(function (a) { return a.id === appId; }) : null;
    const a = existing || {};
    openModal(
      modalHead(existing ? '编辑应用链接' : '添加自定义链接', '保存在工作台设置中，不做后台网络探测') +
      '<form data-form="app-link-form">' +
        '<div class="modal-body">' +
          '<input type="hidden" name="id" value="' + escapeHtml(existing ? existing.id : '') + '">' +
          '<input type="hidden" name="source" value="' + escapeHtml(existing ? existing._source : 'custom') + '">' +
          '<div class="form-grid">' +
            '<label class="field"><span>名称 *</span><input type="text" name="name" required maxlength="80" value="' + escapeHtml(a.name || '') + '" placeholder="如：思源笔记"></label>' +
            '<label class="field"><span>图标 Emoji</span><input type="text" name="icon" maxlength="8" value="' + escapeHtml(a.icon || '🔗') + '" placeholder="🔗"></label>' +
            '<label class="field"><span>分组</span><input type="text" name="cat" maxlength="40" value="' + escapeHtml(a.cat || '常用工具') + '" placeholder="核心应用 / 常用工具"></label>' +
            '<label class="field"><span>主链接 (https:// 或 http://)</span><input type="url" name="wan" maxlength="500" value="' + escapeHtml(a.wan || a.url || '') + '" placeholder="https://example.com"></label>' +
            '<label class="field"><span>局域网链接（可选）</span><input type="url" name="lan" maxlength="500" value="' + escapeHtml(a.lan || '') + '" placeholder="http://192.168.x.x:port"></label>' +
            '<label class="field"><span>Tailnet 链接（可选）</span><input type="url" name="tailnet" maxlength="500" value="' + escapeHtml(a.tailnet || '') + '" placeholder="http://100.64.x.x:port"></label>' +
            '<label class="field span-2"><span>简介 / 备注</span><input type="text" name="desc" maxlength="200" value="' + escapeHtml(a.desc || '') + '" placeholder="简要说明用途"></label>' +
          '</div>' +
        '</div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn" data-action="close-modal">取消</button>' +
          '<button type="submit" class="btn primary">' + (existing ? '保存链接' : '添加链接') + '</button>' +
        '</div>' +
      '</form>',
      { wide: true }
    );
  }

  async function submitAppLinkForm(form) {
    const fd = new FormData(form);
    const v = function (name) { return String(fd.get(name) || '').trim(); };
    const name = v('name');
    if (!name) { toast('请填写应用名称', 'error'); return; }
    const wan = v('wan');
    const lan = v('lan');
    const tailnet = v('tailnet');
    if (!wan && !lan && !tailnet) { toast('请至少填写一个有效链接', 'error'); return; }
    for (const u of [wan, lan, tailnet]) {
      if (u && !safeHref(u)) { toast('链接仅支持 http:// 或 https:// 协议', 'error'); return; }
    }
    const id = v('id');
    const source = v('source') || 'custom';
    const record = {
      id: id || makeId('app'),
      name: name,
      icon: v('icon') || '🔗',
      cat: v('cat') || '常用工具',
      desc: v('desc'),
      wan: wan,
      lan: lan,
      tailnet: tailnet,
    };
    const saved = await commit(function (draft) {
      if (!isPlainObject(draft.settings)) draft.settings = {};
      if (!isPlainObject(draft.settings.apps)) draft.settings.apps = { custom: [], overrides: {}, hidden: [] };
      const apps = draft.settings.apps;
      if (!Array.isArray(apps.custom)) apps.custom = [];
      if (!isPlainObject(apps.overrides)) apps.overrides = {};
      if (!Array.isArray(apps.hidden)) apps.hidden = [];
      if (source === 'default' && id) {
        apps.overrides[id] = record;
      } else {
        const idx = apps.custom.findIndex(function (x) { return x && x.id === record.id; });
        if (idx >= 0) apps.custom[idx] = record;
        else apps.custom.push(record);
      }
    }, id ? '链接已更新' : '已添加自定义链接');
    if (saved) closeModal();
  }

  function renderAppsView() {
    const resolved = getResolvedApps();
    const apps = resolved.list;
    const toolbar = '<div class="apps-bar">' +
      '<span class="muted small">常用入口 · 共 ' + apps.length + ' 项</span>' +
      '<div class="apps-bar-actions">' +
        (resolved.hiddenCount > 0 ? '<button type="button" class="btn small ghost" data-action="app-link-reset">恢复已隐藏（' + resolved.hiddenCount + '）</button>' : '') +
        '<button type="button" class="btn small primary" data-action="app-link-new">+ 添加链接</button>' +
      '</div>' +
    '</div>';
    if (!apps.length) {
      return toolbar + '<div class="empty-state"><strong>暂无展示中的应用</strong><p>点击「+ 添加链接」添加常用网址，或恢复已隐藏的默认卡片。</p></div>';
    }
    const cards = apps.map(function (app) {
      const links = [];
      const wan = safeHref(app.wan);
      const lan = safeHref(app.lan);
      const tailnet = safeHref(app.tailnet);
      if (wan) links.push({ label: '主入口', url: wan, primary: true });
      if (lan) links.push({ label: '局域网', url: lan, primary: false });
      if (tailnet) links.push({ label: 'Tailnet', url: tailnet, primary: false });
      if (!links.length && safeHref(app.url)) links.push({ label: '打开', url: safeHref(app.url), primary: true });
      const catLabel = app.cat === 'core' ? '核心应用' : (app.cat || '应用');
      return '<article class="app-card">' +
        '<div class="app-card-ops">' +
          '<button type="button" class="app-op-btn" data-action="app-link-edit" data-id="' + escapeHtml(app.id) + '" title="编辑">编辑</button>' +
          '<button type="button" class="app-op-btn" data-action="app-link-delete" data-id="' + escapeHtml(app.id) + '" data-source="' + escapeHtml(app._source) + '" title="' + (app._source === 'custom' ? '删除' : '隐藏') + '">' + (app._source === 'custom' ? '删除' : '隐藏') + '</button>' +
        '</div>' +
        '<div class="app-card-top">' +
          '<span class="app-icon" aria-hidden="true">' + escapeHtml(app.icon || '▦') + '</span>' +
          '<div class="app-card-heading"><div class="app-name">' + escapeHtml(app.name || app.id || '未命名应用') + '</div><div class="app-cat">' + escapeHtml(catLabel) + (app._source === 'custom' ? ' · 自定义' : '') + '</div></div>' +
        '</div>' +
        '<div class="app-desc">' + escapeHtml(app.desc || '') + '</div>' +
        '<div class="app-links">' +
          (links.length
            ? links.map(function (link) {
                return '<a class="app-link ' + (link.primary ? 'primary-link' : '') + '" href="' + escapeHtml(link.url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(link.label) + ' ↗</a>';
              }).join('')
            : '<span class="muted small">暂无可用入口</span>') +
        '</div>' +
      '</article>';
    }).join('');
    return toolbar + '<div class="apps-grid">' + cards + '</div>';
  }

  /* =========================================================
   * 弹窗基础
   * ======================================================= */
  function openModal(html, opts) {
    const root = document.getElementById('modal-root');
    if (!root) return;
    const options = opts || {};
    const cls = options.wide ? ' modal-wide' : options.small ? ' modal-small' : '';
    root.innerHTML = '<div class="modal-backdrop" data-close-modal="1"><div class="modal-card' + cls + '" role="dialog" aria-modal="true">' + html + '</div></div>';
    document.body.classList.add('modal-open');
    const focusTarget = root.querySelector('.modal-body textarea, .modal-body input:not([type="hidden"]), .modal-body select, .modal-body button, .modal-card button');
    if (focusTarget) {
      setTimeout(function () {
        try { focusTarget.focus(); } catch (e) { /* ignore */ }
      }, 0);
    }
  }

  function closeModal() {
    const root = document.getElementById('modal-root');
    if (root) root.innerHTML = '';
    document.body.classList.remove('modal-open');
    modalContext = {};
    docState = null;
  }

  function modalHead(title, subtitle) {
    return '<div class="modal-head"><div><h2>' + escapeHtml(title) + '</h2>' +
      (subtitle ? '<p class="muted small">' + escapeHtml(subtitle) + '</p>' : '') +
      '</div><button type="button" class="icon-btn" data-action="close-modal" aria-label="关闭">✕</button></div>';
  }

  function openConflictModal(detail, baseRevision) {
    let serverRev = '';
    const matched = String(detail || '').match(/current is (\d+)/i);
    if (matched) serverRev = matched[1];
    openModal(
      modalHead('保存冲突（409）', '服务器数据已被其他操作更新') +
      '<div class="modal-body">' +
        '<div class="alert alert-danger"><strong>本次保存未写入，未覆盖服务器数据</strong>' +
        '<p>系统不会自动重试或覆盖服务器内容。请先载入最新内容，确认差异后再重新提交。</p>' +
        (detail ? '<p>' + escapeHtml(detail.trim()) + '</p>' : '') +
        '<p class="muted small">你的基准版本：' + escapeHtml(baseRevision) + (serverRev ? '；服务器当前版本：' + escapeHtml(serverRev) : '') + '</p></div>' +
        '<div class="modal-actions inside">' +
          '<button type="button" class="btn primary" data-action="conflict-reload">载入最新内容</button>' +
          '<button type="button" class="btn" data-action="close-modal">关闭，暂不保存</button>' +
        '</div>' +
      '</div>',
      { small: true }
    );
  }

  /* =========================================================
   * 项目 / 任务 / 日程 / 模板 / 随手记 弹窗
   * ======================================================= */
  function openProjectModal(id) {
    const existing = id ? findProject(id) : null;
    const types=businessTypes.slice();

    const type=existing?.type || types[0];

    const stages=flows[type]||[];
    const p=existing||{};
    openModal(
      modalHead(existing ? '编辑项目' : '新建项目', '填写进展后可识别阶段，确认保存后生效') +
      '<form data-form="project-form">' +
        '<div class="modal-body">' +
          '<input type="hidden" name="id" value="' + escapeHtml(existing ? existing.id : '') + '">' +
          '<div class="form-grid">' +
            '<label class="field span-2"><span>项目名称 *</span><input type="text" name="name" required maxlength="200" value="' + escapeHtml(p.name || '') + '" placeholder="例如：某客户售前方案"></label>' +
            '<label class="field"><span>客户</span><input type="text" name="client" maxlength="200" value="' + escapeHtml(p.client || '') + '"></label>' +
            '<label class="field"><span>负责人</span><input type="text" name="owner" maxlength="100" value="' + escapeHtml(p.owner || '') + '"></label>' +
            '<label class="field"><span>项目类型</span><select name="type" data-change="project-type">' + types.map(function (t) { return optionHtml(t, t, type); }).join('') + '</select></label>' +
            '<label class="field"><span>当前阶段</span><select id="project-stage-select" name="stage">'+stageOptions(stages,existing?.stage||'')+'</select></label>' +
            '<label class="field"><span>优先级</span><select name="priority">' + PRIORITY_VALUES.map(function (v) { return optionHtml(v, v, p.priority || '中'); }).join('') + '</select></label>' +
            '<label class="field"><span>风险</span><select name="risk">' + RISK_VALUES.map(function (v) { return optionHtml(v, v, p.risk || '低'); }).join('') + '</select></label>' +
            '<label class="field"><span>状态</span><select name="status">' +
              optionHtml('active', '推进中', p.status || 'active') +
              optionHtml('paused', '暂停', p.status || '') +
              optionHtml('archived', '已归档', p.status || '') +
            '</select></label>' +
            '<label class="field"><span>截止日期</span><input type="date" name="due" value="' + escapeHtml(p.due || '') + '"></label>' +
            '<label class="field"><span>投标 / 关键截止</span><input type="date" name="bidDue" value="' + escapeHtml(p.bidDue || '') + '"></label>' +
            '<label class="field"><span>等待跟进对象</span><input type="text" name="waitingFor" maxlength="200" placeholder="如：客户确认、厂商报价" value="' + escapeHtml(p.waitingFor || p.waitingOn || '') + '"></label>' +
            '<label class="field"><span>跟进日期</span><input type="date" name="followUp" value="' + escapeHtml(p.followUp || '') + '"></label>' +
            '<label class="field span-2"><span>进展描述</span><textarea name="progress" rows="3" placeholder="例如，标书已经交了，正在等评标通知…">' + escapeHtml(p.progress || '') + '</textarea></label>' + stageToolbar() +
            '<label class="field span-2"><span>下一步计划</span><textarea name="nextStep" rows="2" placeholder="下一步动作与预期结果…">' + escapeHtml(p.nextStep || '') + '</textarea></label>' +
            '<label class="field span-2"><span class="checkbox-row"><input type="checkbox" name="waiting"' + (isProjectWaiting(p) ? ' checked' : '') + '>标记为等待反馈（等待事项不占今日待办）</span></label>' +
            '<div class="field span-2 privacy-policy-box">' +
              '<span class="privacy-policy-title">AI 隐私边界</span>' +
              '<label class="checkbox-row"><input type="checkbox" name="forbidCrossProject"' + (p.aiScopePolicy && p.aiScopePolicy.forbidCrossProject ? ' checked' : '') + '>禁止被其他项目跨项目引用</label>' +
              '<label class="checkbox-row"><input type="checkbox" name="excludeFromGlobalAi"' + (p.aiScopePolicy && p.aiScopePolicy.excludeFromGlobalAi ? ' checked' : '') + '>禁止带入全局 AI 上下文（今日建议 / 周报 / 全局问答不自动注入）</label>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn" data-action="close-modal">取消</button>' +
          '<button type="submit" class="btn primary">' + (existing ? '保存修改' : '创建项目') + '</button>' +
        '</div>' +
      '</form>',
      { wide: true }
    );
  }

  function openTaskModal(taskId, presetProjectId) {
    const existing = taskId ? findTask(taskId) : null;
    const projects = state.projects;
    if (existing && existing.projectId && !findProject(existing.projectId)) {
      toast('任务所属项目不存在', 'error');
      return;
    }
    const pid = existing ? existing.projectId || '' : (presetProjectId || ui.projectId || '');
    const t = existing || {};
    const projectOptions = optionHtml('', '未关联项目', pid) + projects.map(function (p) {
      return optionHtml(p.id, p.name || '未命名项目', pid);
    }).join('');
    const moduleNames = Array.from(new Set(state.tasks.filter(function (item) { return item.projectId === pid && item.module; }).map(function (item) { return item.module; })));
    const currentStatus = existing ? taskStatus(existing) : 'todo';
    openModal(
      modalHead(existing ? '编辑子任务' : '新建子任务', '截止日、跟进日、等待状态与模块相互独立') +
      '<form data-form="task-form">' +
        '<div class="modal-body">' +
          '<input type="hidden" name="id" value="' + escapeHtml(existing ? existing.id : '') + '">' +
          '<div class="form-grid">' +
            '<label class="field span-2"><span>任务标题 *</span><input type="text" name="title" required maxlength="240" value="' + escapeHtml(t.title || '') + '" placeholder="例如：准备技术方案初稿"></label>' +
            '<label class="field"><span>所属项目</span>' + (existing && existing.projectId
              ? '<input type="text" value="' + escapeHtml(projectName(pid)) + '" disabled><input type="hidden" name="projectId" value="' + escapeHtml(pid) + '">'
              : '<select name="projectId" data-change="task-project">' + projectOptions + '</select>') + '</label>' +
            '<label class="field"><span>模块</span><input type="text" name="module" list="task-module-list" maxlength="100" value="' + escapeHtml(t.module || '') + '" placeholder="如：商务、技术、交付"><datalist id="task-module-list">' + moduleNames.map(function (m) { return '<option value="' + escapeHtml(m) + '"></option>'; }).join('') + '</datalist></label>' +
            '<label class="field"><span>优先级</span><select name="priority">' + PRIORITY_VALUES.map(function (v) { return optionHtml(v, v, t.priority || '中'); }).join('') + '</select></label>' +
            '<label class="field"><span>状态</span><select name="status">' +
              optionHtml('todo', '待办', currentStatus) +
              optionHtml('doing', '进行中', currentStatus) +
              optionHtml('done', '已完成', currentStatus) +
            '</select></label>' +
            '<label class="field"><span>截止日期</span><input type="date" name="due" value="' + escapeHtml(taskDue(t)) + '"></label>' +
            '<label class="field"><span>跟进日期</span><input type="date" name="followUp" value="' + escapeHtml(taskFollowUp(t)) + '"></label>' +
            '<label class="field"><span>安排日期（进入时间轴）</span><input type="date" name="scheduledDate" value="' + escapeHtml(t.scheduledDate || '') + '"></label>' +
            '<label class="field"><span>等待对象</span><input type="text" name="waitingFor" maxlength="200" value="' + escapeHtml(t.waitingFor || '') + '" placeholder="如：客户反馈"></label>' +
            '<label class="field"><span>安排开始时间</span><input type="time" name="scheduledStart" value="' + escapeHtml(t.scheduledStart || '') + '"></label>' +
            '<label class="field"><span>安排结束时间</span><input type="time" name="scheduledEnd" value="' + escapeHtml(t.scheduledEnd || '') + '"></label>' +
            '<label class="field span-2"><span class="checkbox-row"><input type="checkbox" name="waiting"' + (t.waiting ? ' checked' : '') + '>等待中（单列在等待跟进，不进入今日待办）</span></label>' +
            '<label class="field span-2"><span>延期原因（复盘可选填入）</span><input type="text" name="delayReason" maxlength="240" value="' + escapeHtml(t.delayReason || '') + '" placeholder="如：等待客户确认、需求变更"></label>' +
          '</div>' +
        '</div>' +
        '<div class="modal-actions">' +
          (existing ? '<button type="button" class="btn ghost task-ai-btn modal-left-action" data-action="ask-ai-task" data-id="' + escapeHtml(existing.id) + '">交给 AI</button>' : '') +
          '<button type="button" class="btn" data-action="close-modal">取消</button>' +
          (existing ? '<button type="button" class="btn ghost" data-action="delete-task" data-id="' + escapeHtml(existing.id) + '">删除任务</button>' : '') +
          '<button type="submit" class="btn primary">' + (existing ? '保存任务' : '创建任务') + '</button>' +
        '</div>' +
      '</form>',
      { wide: true }
    );
  }

  function openEventModal(id) {
    const existing = id ? state.events.find(function (e) { return e && e.id === id; }) : null;
    const ev = existing || {};
    const today = todayKey();
    const projectOptions = '<option value="">不关联项目</option>' + state.projects.map(function (p) {
      return optionHtml(p.id, p.name || '未命名项目', ev.projectId || '');
    }).join('');
    openModal(
      modalHead(existing ? '编辑日程' : '添加今日日程', '只有设置了日期的日程与已安排任务会进入时间轴') +
      '<form data-form="event-form">' +
        '<div class="modal-body">' +
          '<input type="hidden" name="id" value="' + escapeHtml(existing ? existing.id : '') + '">' +
          '<div class="form-grid">' +
            '<label class="field span-2"><span>标题 *</span><input type="text" name="title" required maxlength="240" value="' + escapeHtml(ev.title || '') + '" placeholder="例如：客户方案评审会"></label>' +
            '<label class="field"><span>日期 *</span><input type="date" name="date" required value="' + escapeHtml(ev.date || today) + '"></label>' +
            '<label class="field"><span>关联项目</span><select name="projectId">' + projectOptions + '</select></label>' +
            '<label class="field"><span>开始时间</span><input type="time" name="start" value="' + escapeHtml(ev.start || '') + '"></label>' +
            '<label class="field"><span>结束时间</span><input type="time" name="end" value="' + escapeHtml(ev.end || '') + '"></label>' +
            '<label class="field span-2"><span>备注</span><textarea name="note" rows="2" placeholder="地点、参会人或准备事项…">' + escapeHtml(ev.note || '') + '</textarea></label>' +
          '</div>' +
        '</div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn" data-action="close-modal">取消</button>' +
          '<button type="submit" class="btn primary">' + (existing ? '保存日程' : '添加日程') + '</button>' +
        '</div>' +
      '</form>'
    );
  }

  function openTemplatesModal() {
    const list=businessTypes.map(type=>'<section class="flow-list"><h3>'+escapeHtml(type)+'</h3><p>'+flows[type].map(escapeHtml).join(' → ')+'</p></section>').join('');
    openModal(modalHead('阶段模板','按思源任务类型划分，支持跳过和回退')+'<div class="modal-body">'+list+'</div>',{wide:true});
  }

  function openNoteModal(id) {
    const existing = id ? state.notes.find(function (n) { return n && n.id === id; }) : null;
    if (id && !existing) {
      toast('随手记不存在', 'error');
      return;
    }
    const n = existing || {};
    const projectOptions = '<option value="">不关联项目</option>' + state.projects.map(function (p) {
      return optionHtml(p.id, p.name || '未命名项目', n.projectId || '');
    }).join('');
    openModal(
      modalHead('编辑随手记', '修改内容、关联项目或类型') +
      '<form data-form="note-edit-form">' +
        '<div class="modal-body">' +
          '<input type="hidden" name="id" value="' + escapeHtml(existing ? existing.id : '') + '">' +
          '<label class="field"><span>内容 *</span><textarea name="text" rows="5" required>' + escapeHtml(n.text || '') + '</textarea></label>' +
          '<div class="form-grid">' +
            '<label class="field"><span>关联项目</span><select name="projectId">' + projectOptions + '</select></label>' +
            '<label class="field"><span>类型</span><select name="category">' + NOTE_CATEGORIES.map(function (c) { return optionHtml(c, c, n.category || '其他'); }).join('') + '</select></label>' +
          '</div>' +
        '</div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn" data-action="close-modal">取消</button>' +
          '<button type="submit" class="btn primary">保存修改</button>' +
        '</div>' +
      '</form>'
    );
  }

  function openConfirmModal(title, message, confirmLabel, onConfirm) {
    openModal(
      modalHead(title, '') +
      '<form data-form="confirm">' +
        '<div class="modal-body"><p>' + escapeHtml(message) + '</p></div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn" data-action="close-modal">取消</button>' +
          '<button type="submit" class="btn danger">' + escapeHtml(confirmLabel) + '</button>' +
        '</div>' +
      '</form>',
      { small: true }
    );
    modalContext = { onConfirm: onConfirm };
  }

  /* =========================================================
   * Markdown 文档编辑 / 版本历史 / 冲突处理
   * ======================================================= */
  async function fetchDocument(projectId, taskId) {
    const qs = new URLSearchParams();
    qs.set('projectId', projectId);
    if (taskId) qs.set('taskId', taskId);
    const res = await fetch('/api/doc?' + qs.toString(), { headers: { 'Accept': 'application/json' } });
    if (!res.ok) {
      let message = 'HTTP ' + res.status;
      try {
        const body = await res.json();
        if (body && body.error && body.error.message) message = body.error.message;
      } catch (e) { /* ignore */ }
      throw new Error(message);
    }
    return await res.json();
  }

  async function openDoc(projectId, taskId) {
    const project = findProject(projectId);
    if (!project) {
      toast('项目不存在或已删除', 'error');
      return;
    }
    const tid = taskId || '';
    const task = tid ? findTask(tid) : null;
    if (tid && (!task || task.projectId !== projectId)) {
      toast('任务不存在或不属于该项目', 'error');
      return;
    }
    docState = {
      projectId: projectId,
      taskId: tid,
      title: task ? '任务文档 · ' + (task.title || '未命名任务') : '项目文档 · ' + (project.name || '未命名项目'),
      loading: true,
      version: 0,
      serverMarkdown: '',
      draft: '',
      history: [],
      conflict: null,
      preview: false,
      saving: false,
      error: '',
    };
    renderDocModal();
    const current = docState;
    try {
      const data = await fetchDocument(projectId, tid);
      if (docState !== current) return;
      current.loading = false;
      current.version = Number.isSafeInteger(data.version) ? data.version : 0;
      current.serverMarkdown = typeof data.markdown === 'string' ? data.markdown : '';
      current.draft = current.serverMarkdown;
      current.history = Array.isArray(data.history) ? data.history : [];
      renderDocModal();
    } catch (err) {
      if (docState !== current) return;
      current.loading = false;
      current.error = '加载文档失败：' + (err && err.message ? err.message : String(err));
      renderDocModal();
    }
  }

  function renderDocModal() {
    if (!docState) return;
    const d = docState;
    let body = '';
    if (d.loading) {
      body = '<div class="modal-body"><div class="empty-state"><strong>正在加载文档…</strong><p>从工作台读取项目/任务 Markdown 与版本历史。</p></div></div>';
    } else {
      let conflictHtml = '';
      if (d.conflict) {
        conflictHtml = '<div class="alert alert-warning doc-conflict">' +
          '<strong>版本冲突：本地基于 v' + escapeHtml(d.conflict.baseVersion) + '，服务器已有 v' + escapeHtml(d.conflict.serverVersion) + '</strong>' +
          '<p>你的本地修改尚未保存，系统没有覆盖服务器内容。请选择处理方式：</p>' +
          '<div class="conflict-grid">' +
            '<div><h4>服务器版本 v' + escapeHtml(d.conflict.serverVersion) + '</h4><pre>' + escapeHtml(d.conflict.serverMarkdown || '（空）') + '</pre></div>' +
            '<div><h4>本地修改（基于 v' + escapeHtml(d.conflict.baseVersion) + '）</h4><pre>' + escapeHtml(d.draft || '（空）') + '</pre></div>' +
          '</div>' +
          '<div class="conflict-actions">' +
            '<button type="button" class="btn" data-action="doc-use-server">采用服务器版本</button>' +
            '<button type="button" class="btn primary" data-action="doc-merge-both">保留双方并保存</button>' +
            '<button type="button" class="btn" data-action="doc-overwrite-local">用本地覆盖服务器</button>' +
          '</div>' +
        '</div>';
      }
      const editorPane = d.preview
        ? '<div class="doc-preview markdown-body">' + renderMarkdown(d.draft) + '</div>'
        : '<textarea id="doc-textarea" class="doc-textarea" spellcheck="false" placeholder="# Markdown 文档&#10;&#10;记录项目或子任务的事项、会议纪要与链接…">' + escapeHtml(d.draft) + '</textarea>';
      const historyHtml = d.history.length
        ? d.history.map(function (h) {
            return '<div class="history-item">' +
              '<div class="history-head"><strong>v' + escapeHtml(h.version) + '</strong>' +
              '<button type="button" class="btn small ghost" data-action="doc-use-version" data-version="' + escapeHtml(h.version) + '">载入编辑区</button></div>' +
              '<details><summary>查看内容</summary><pre>' + escapeHtml(h.markdown || '（空）') + '</pre></details>' +
            '</div>';
          }).join('')
        : '<p class="muted small">尚无历史版本，保存后会生成 v1。</p>';
      body = '<div class="modal-body doc-layout">' +
        '<div class="doc-main">' +
          (d.error ? '<div class="alert alert-danger">' + escapeHtml(d.error) + '</div>' : '') +
          conflictHtml +
          '<div class="doc-toolbar">' +
            '<button type="button" class="btn small" data-action="doc-preview-toggle">' + (d.preview ? '返回编辑' : '预览 Markdown') + '</button>' +
            '<button type="button" class="btn small primary" data-action="doc-save"' + (d.saving ? ' disabled' : '') + '>' + (d.saving ? '保存中…' : '保存新版本') + '</button>' +
            '<span class="muted small">当前服务器版本 v' + escapeHtml(d.version) + '</span>' +
          '</div>' +
          editorPane +
        '</div>' +
        '<aside class="doc-history">' +
          '<h3>版本历史</h3>' +
          historyHtml +
        '</aside>' +
      '</div>';
    }
    openModal(
      modalHead(d.title, d.taskId ? '子任务 Markdown 文档 · 版本记录' : '项目文档 · 版本记录') +
      body,
      { wide: true }
    );
  }

  function syncDocDraftFromDom() {
    if (!docState) return;
    const ta = document.getElementById('doc-textarea');
    if (ta) docState.draft = ta.value;
  }

  async function saveDoc(syncFromDom) {
    if (!docState || docState.loading || docState.saving) return;
    if (syncFromDom !== false) syncDocDraftFromDom();
    const current = docState;
    current.saving = true;
    current.error = '';
    const payload = {
      projectId: current.projectId,
      markdown: current.draft,
      baseVersion: current.version,
    };
    if (current.taskId) payload.taskId = current.taskId;
    try {
      const res = await fetch('/api/doc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.status === 409) {
        const latest = await fetchDocument(current.projectId, current.taskId);
        if (docState !== current) return;
        current.saving = false;
        current.conflict = {
          baseVersion: current.version,
          serverVersion: Number.isSafeInteger(latest.version) ? latest.version : 0,
          serverMarkdown: typeof latest.markdown === 'string' ? latest.markdown : '',
        };
        renderDocModal();
        toast('文档版本冲突，未覆盖服务器内容', 'info');
        return;
      }
      if (!res.ok) {
        let message = 'HTTP ' + res.status;
        try {
          const body = await res.json();
          if (body && body.error && body.error.message) message = body.error.message;
        } catch (e) { /* ignore */ }
        throw new Error(message);
      }
      const data = await res.json();
      if (docState !== current) return;
      current.saving = false;
      current.version = Number.isSafeInteger(data.version) ? data.version : current.version + 1;
      current.serverMarkdown = typeof data.markdown === 'string' ? data.markdown : current.draft;
      current.draft = current.serverMarkdown;
      current.history = Array.isArray(data.history) ? data.history : current.history;
      current.conflict = null;
      current.error = '';
      renderDocModal();
      toast('文档已保存为 v' + current.version, 'success');
    } catch (err) {
      if (docState !== current) return;
      current.saving = false;
      current.error = '保存文档失败：' + (err && err.message ? err.message : String(err));
      renderDocModal();
      toast(current.error, 'error');
    }
  }

  /* =========================================================
   * 下班总结弹窗
   * ======================================================= */
  function getEodData() {
    const today = todayKey();
    const tomorrow = addDays(today, 1);
    const doneToday = state.tasks.filter(function (t) {
      return isTaskDone(t) && toDateKeyAny(t.completedAt || t.updatedAt) === today;
    });
    const openTasks = state.tasks.filter(function (t) { return !isTaskDone(t); });
    const dueOpen = openTasks.filter(function (t) { const d = taskDue(t); return d && d <= today && !t.waiting; });
    const waiting = openTasks.filter(function (t) {
      const f = taskFollowUp(t);
      return Boolean(t.waiting) || Boolean(f && f <= today);
    });
    const notesToday = state.notes.filter(function (n) { return toDateKeyAny(n.createdAt) === today; });
    const tomorrowTasks = openTasks.filter(function (t) {
      return t.scheduledDate === tomorrow || taskDue(t) === tomorrow;
    });
    const eventsToday = state.events.filter(function (ev) { return ev && ev.date === today; });
    return {
      today: today,
      doneToday: doneToday,
      dueOpen: dueOpen,
      waiting: waiting,
      notesToday: notesToday,
      tomorrowTasks: tomorrowTasks,
      eventsToday: eventsToday,
      inboxPending: Array.isArray(state.inbox) ? state.inbox.filter(i=>!i.status || i.status==='pending') : [],
    };
  }

  function eodList(items, renderer, emptyText) {
    if (!items.length) return '<div class="eod-empty">' + escapeHtml(emptyText) + '</div>';
    return '<ul class="eod-list">' + items.map(function (item) {
      return '<li>' + escapeHtml(renderer(item)) + '</li>';
    }).join('') + '</ul>';
  }

  function openEodModal(waitingTaskId) {
    const d = getEodData();
    const tomorrow = addDays(d.today, 1);
    const dueRowsHtml = d.dueOpen.length
      ? '<ul class="eod-list eod-rollover-list">' + d.dueOpen.map(function (t) {
          const waitFormHtml = waitingTaskId === t.id
            ? '<form data-form="eod-wait-form" class="eod-wait-inline">' +
                '<input type="hidden" name="taskId" value="' + escapeHtml(t.id) + '">' +
                '<input type="text" name="waitingFor" maxlength="200" placeholder="等待对象（如：客户/厂商）" value="' + escapeHtml(t.waitingFor || '') + '" required>' +
                '<input type="date" name="followUp" value="' + escapeHtml(taskFollowUp(t) || tomorrow) + '" aria-label="跟进日期">' +
                '<button type="submit" class="btn small primary">确认转等待</button>' +
                '<button type="button" class="btn small ghost" data-action="eod-wait-cancel">取消</button>' +
              '</form>'
            : '';
          return '<li class="eod-rollover-item">' +
            '<div class="eod-rollover-row">' +
              '<span class="eod-rollover-text">' + escapeHtml((t.title || '未命名任务') + '（' + projectName(t.projectId) + '）· 截止 ' + taskDue(t)) + '</span>' +
              '<span class="eod-rollover-actions">' +
                '<button type="button" class="btn small" data-action="eod-rollover-tomorrow" data-id="' + escapeHtml(t.id) + '">顺延明天</button>' +
                '<button type="button" class="btn small ghost" data-action="eod-wait-open" data-id="' + escapeHtml(t.id) + '">转等待</button>' +
              '</span>' +
            '</div>' +
            waitFormHtml +
          '</li>';
        }).join('') + '</ul>'
      : '<div class="muted small">没有到期或逾期的未完成任务</div>';

    const html = modalHead('下班总结', formatTodayHeading() + ' · 仅工作台站内弹窗，不向任何外部渠道推送') +
      '<div class="modal-body">' +
        '<div class="alert alert-info"><strong>未处理的变化会继续保留</strong>确认查看只记录今日已查看状态，不会自动完成、删除、清空任何任务、等待事项或随手记；如需顺延或转等待，可下方手动一键结转。</div>' +
        '<div class="eod-section"><h3>今日完成 <span class="badge badge-success">' + d.doneToday.length + '</span></h3>' +
          eodList(d.doneToday, function (t) { return (t.title || '未命名任务') + '（' + projectName(t.projectId) + '）'; }, '今天暂无已完成任务') + '</div>' +
        '<div class="eod-section">' +
          '<div class="eod-section-head"><h3>到期及逾期未完成 <span class="badge badge-warn">' + d.dueOpen.length + '</span></h3>' +
            (d.dueOpen.length ? '<button type="button" class="btn small" data-action="eod-rollover-all">全部顺延至明天（' + escapeHtml(tomorrow) + '）</button>' : '') +
          '</div>' +
          dueRowsHtml +
        '</div>' +
        '<div class="eod-section"><h3>等待与到期跟进 <span class="badge badge-waiting">' + d.waiting.length + '</span></h3>' +
          eodList(d.waiting, function (t) {
            const bits = [];
            if (t.waiting) bits.push('等待中' + (t.waitingFor ? '（' + t.waitingFor + '）' : ''));
            if (taskFollowUp(t)) bits.push('跟进 ' + taskFollowUp(t));
            return (t.title || '未命名任务') + '（' + projectName(t.projectId) + '）· ' + bits.join(' / ');
          }, '没有等待或到期跟进事项') + '</div>' +
        '<div class="eod-section"><h3>今日随手记 <span class="badge badge-muted">' + d.notesToday.length + '</span></h3>' +
          eodList(d.notesToday, function (n) { return '[' + (n.category || '其他') + '] ' + String(n.text || '').slice(0, 120); }, '今天没有随手记') + '</div>' +
        '<div class="eod-section"><h3>明日安排 <span class="badge badge-info">' + d.tomorrowTasks.length + '</span></h3>' +
          eodList(d.tomorrowTasks, function (t) { return (t.title || '未命名任务') + '（' + projectName(t.projectId) + '）'; }, '明天暂无已安排任务') + '</div>' +
        (d.inboxPending.length ? '<div class="eod-section"><h3>未处理收件箱变化 <span class="badge badge-warn">' + d.inboxPending.length + '</span></h3>' +
          eodList(d.inboxPending, function (item) { return item.text || item.title || JSON.stringify(item); }, '') + '</div>' : '') +
      '</div>' +
      '<form data-form="eod-confirm" class="eod-footer-form">' +
        '<div class="eod-reminder-row">' +
          '<label class="eod-reminder-label" for="eod-reminder-time">周一至周五站内提醒时间（本机时区）</label>' +
          '<input id="eod-reminder-time" class="eod-reminder-input" type="time" required name="reminder" value="' + escapeHtml(state.settings.eodTime || '17:30') + '">' +
        '</div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn" data-action="close-modal">关闭</button>' +
          '<button type="button" class="btn" data-action="eod-to-note">保存为随手记</button>' +
          '<button type="submit" class="btn primary">确认已查看（保留未处理事项）</button>' +
        '</div>' +
      '</form>';
    openModal(html, { wide: true });
  }

  /* =========================================================
   * 动作处理
   * ======================================================= */
  function afterProjectSaved(id) {
    ui.view = 'project';
    ui.projectId = id;
    renderAll();
  }

  async function submitProjectForm(form) {
    const fd = new FormData(form);
    const value = function (name) { return String(fd.get(name) || '').trim(); };
    const id = value('id');
    const name = value('name');
    if (!name) {
      toast('请填写项目名称', 'error');
      return;
    }
    const existing = id ? findProject(id) : null;
    if (id && !existing) {
      toast('项目不存在或已删除', 'error');
      closeModal();
      return;
    }
    const type=value('type'),stage=value('stage');
    if(stage && !stagesOf({type}).includes(stage)){toast('请选择标准阶段','error');return;}
    const now = nowIso();
    const record = Object.assign({}, existing || {}, {
      id: existing ? existing.id : makeId('p'),
      name: name,
      client: value('client'),
      owner: value('owner'),
      type,
      stage: stage,
      priority: value('priority') || '中',
      risk: value('risk') || '低',
      status: value('status') || 'active',
      due: value('due'),
      bidDue: value('bidDue'),
      waitingFor: fd.get('waiting') === 'on' ? value('waitingFor') : '',
      followUp: value('followUp'),
      waiting: fd.get('waiting') === 'on',
      aiScopePolicy: {
        forbidCrossProject: fd.get('forbidCrossProject') === 'on',
        excludeFromGlobalAi: fd.get('excludeFromGlobalAi') === 'on',
      },
      progress: value('progress'),
      nextStep: value('nextStep'),
      createdAt: existing && existing.createdAt ? existing.createdAt : now,
      updatedAt: now,
    });
    const saved = await commit(function (draft) {
      if (existing) {
        const idx = draft.projects.findIndex(function (p) { return p.id === id; });
        if (idx === -1) return false;
        draft.projects[idx] = record;
      } else {
        record.num = Math.max(Number(draft.settings.nextProjectNumber) || 1, ...draft.projects.map(p => (Number(p.num)||0)+1));
        draft.settings.nextProjectNumber = record.num + 1;
        draft.projects.push(record);
      }
    }, existing ? '项目已保存' : '项目已创建');
    if (saved) {
      closeModal();
      if (!ui.view || ui.view === 'today' || ui.view === 'projects' || ui.view === 'board') {
        if (!existing) afterProjectSaved(record.id);
      }
    }
  }

  async function submitProjectProgress(form) {
    const fd = new FormData(form);
    const id = String(fd.get('id') || '');
    const progress = String(fd.get('progress') || '').trim();
    const nextStep = String(fd.get('nextStep') || '').trim();
    const saved = await commit(function (draft) {
      const p = draft.projects.find(function (item) { return item.id === id; });
      if (!p) return false;
      if(form.elements.stage.value) p.stage=form.elements.stage.value;
      p.progress = progress;
      p.nextStep = nextStep;
      p.updatedAt = nowIso();
    }, '进展已保存');
    if (saved) renderAll();
  }

  async function submitTaskForm(form) {
    const fd = new FormData(form);
    const value = function (name) { return String(fd.get(name) || '').trim(); };
    const id = value('id');
    const existing = id ? findTask(id) : null;
    if (id && !existing) {
      toast('任务不存在或已删除', 'error');
      closeModal();
      return;
    }
    const projectId = existing?.projectId || value('projectId');
    if (projectId && !findProject(projectId)) {
      toast('请选择有效的所属项目', 'error');
      return;
    }
    const title = value('title');
    if (!title) {
      toast('请填写任务标题', 'error');
      return;
    }
    const scheduledDate = value('scheduledDate');
    const scheduledStart = value('scheduledStart');
    const scheduledEnd = value('scheduledEnd');
    if (!scheduledDate && (scheduledStart || scheduledEnd)) {
      toast('填写安排时间前，请先选择安排日期', 'error');
      return;
    }
    if (scheduledStart && scheduledEnd && scheduledEnd <= scheduledStart) {
      toast('安排结束时间需晚于开始时间', 'error');
      return;
    }
    const status = value('status') || 'todo';
    const wasDone = existing ? isTaskDone(existing) : false;
    const now = nowIso();
    let completedAt = '';
    if (status === 'done') completedAt = wasDone && existing && existing.completedAt ? existing.completedAt : now;
    const record = Object.assign({}, existing || {}, {
      id: existing ? existing.id : makeId('t'),
      projectId: projectId,
      title: title,
      module: value('module'),
      priority: value('priority') || '中',
      status: status,
      due: value('due'),
      followUp: value('followUp'),
      waiting: fd.get('waiting') === 'on',
      waitingFor: value('waitingFor'),
      scheduledDate: scheduledDate,
      scheduledStart: scheduledStart,
      scheduledEnd: scheduledEnd,
      delayReason: value('delayReason'),
      createdAt: existing && existing.createdAt ? existing.createdAt : now,
      updatedAt: now,
      completedAt: completedAt,
    });
    const saved = await commit(function (draft) {
      if (existing) {
        const idx = draft.tasks.findIndex(function (t) { return t.id === id; });
        if (idx === -1) return false;
        draft.tasks[idx] = record;
      } else {
        draft.tasks.push(record);
      }
    }, existing ? '任务已保存' : '任务已创建');
    if (saved) {
      closeModal();
      if (ui.view === 'project' && ui.projectId === projectId) renderAll();
    }
  }

  async function submitEventForm(form) {
    const fd = new FormData(form);
    const value = function (name) { return String(fd.get(name) || '').trim(); };
    const id = value('id');
    const existing = id ? state.events.find(function (e) { return e && e.id === id; }) : null;
    if (id && !existing) {
      toast('日程不存在', 'error');
      closeModal();
      return;
    }
    const title = value('title');
    const date = value('date');
    if (!title || !date) {
      toast('请填写日程标题和日期', 'error');
      return;
    }
    const start = value('start');
    const end = value('end');
    if (start && end && end <= start) {
      toast('结束时间需晚于开始时间', 'error');
      return;
    }
    const record = Object.assign({}, existing || {}, {
      id: existing ? existing.id : makeId('ev'),
      title: title,
      date: date,
      start: start,
      end: end,
      projectId: value('projectId'),
      note: value('note'),
      createdAt: existing && existing.createdAt ? existing.createdAt : nowIso(),
      updatedAt: nowIso(),
    });
    const saved = await commit(function (draft) {
      if (existing) {
        const idx = draft.events.findIndex(function (e) { return e && e.id === id; });
        if (idx === -1) return false;
        draft.events[idx] = record;
      } else {
        draft.events.push(record);
      }
    }, existing ? '日程已保存' : '日程已添加');
    if (saved) closeModal();
  }

  async function submitNoteForm(form, editing) {
    const fd = new FormData(form);
    const text = String(fd.get('text') || '').trim();
    if (!text) {
      toast('请填写随手记内容', 'error');
      return;
    }
    const projectId = String(fd.get('projectId') || '');
    const category = String(fd.get('category') || '其他');
    if (editing) {
      const id = String(fd.get('id') || '');
      const existing = state.notes.find(function (n) { return n && n.id === id; });
      if (!existing) {
        toast('随手记不存在', 'error');
        closeModal();
        return;
      }
      const saved = await commit(function (draft) {
        const n = draft.notes.find(function (item) { return item && item.id === id; });
        if (!n) return false;
        n.text = text;
        n.projectId = projectId;
        n.category = category;
        n.updatedAt = nowIso();
      }, '随手记已保存');
      if (saved) closeModal();
      return;
    }
    const record = {
      id: makeId('n'),
      text: text,
      projectId: projectId,
      category: category,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    const saved = await commit(function (draft) { draft.notes.push(record); }, '随手记已保存');
    if (saved) {
      const formEl = document.querySelector('form[data-form="note-form"]');
      if (formEl) formEl.reset();
    }
  }

  async function removeProject(id) {
    const project = findProject(id);
    if (!project) return;
    const taskIds = state.tasks.filter(function (t) { return t.projectId === id; }).map(function (t) { return t.id; });
    const saved = await commit(function (draft) {
      draft.projects = draft.projects.filter(function (p) { return p.id !== id; });
      draft.tasks = draft.tasks.filter(function (t) { return t.projectId !== id; });
      removeFocusRefs(draft, taskIds);
    }, '项目已删除');
    if (saved) {
      if (ui.projectId === id) ui.projectId = null;
      if (ui.view === 'project') ui.view = 'projects';
      closeModal();
      renderAll();
    }
  }

  async function removeTask(id) {
    const task = findTask(id);
    if (!task) {
      closeModal();
      return;
    }
    const saved = await commit(function (draft) {
      draft.tasks = draft.tasks.filter(function (t) { return t.id !== id; });
      removeFocusRefs(draft, [id]);
    }, '任务已删除');
    if (saved) closeModal();
  }

  async function removeEvent(id) {
    const saved = await commit(function (draft) {
      draft.events = draft.events.filter(function (e) { return !e || e.id !== id; });
    }, '日程已删除');
    if (saved && modalContext) closeModal();
  }

  async function removeNote(id) {
    const saved = await commit(function (draft) {
      draft.notes = draft.notes.filter(function (n) { return !n || n.id !== id; });
    }, '随手记已删除');
    if (saved) closeModal();
  }

  function focusMutate(action, id, extra) {
    const today = todayKey();
    return commit(function (draft) {
      const items = focusItemsOf(draft.settings, today).filter(function (it) {
        return draft.tasks.some(function (t) { return t.id === it.taskId; });
      });
      if (action === 'add') {
        const taskId = extra;
        if (!draft.tasks.some(function (t) { return t.id === taskId; })) {
          toast('任务不存在', 'error');
          return false;
        }
        if (items.length >= 3) {
          toast('TOP3 已满，请先移除或解锁任务', 'info');
          return false;
        }
        if (items.some(function (it) { return it.taskId === taskId; })) {
          toast('该任务已在 TOP3 中', 'info');
          return false;
        }
        items.push({ taskId: taskId, locked: false });
      } else if (action === 'remove') {
        const target = items.find(function (it) { return it.taskId === id; });
        if (!target) return false;
        if (target.locked) {
          toast('任务已锁定，请先解锁再移除', 'info');
          return false;
        }
        const next = items.filter(function (it) { return it.taskId !== id; });
        writeFocus(draft, today, next);
        return;
      } else if (action === 'lock') {
        const target = items.find(function (it) { return it.taskId === id; });
        if (!target) return false;
        target.locked = !target.locked;
      } else if (action === 'move') {
        const idx = items.findIndex(function (it) { return it.taskId === id; });
        const dir = extra;
        const targetIdx = idx + dir;
        if (idx === -1 || targetIdx < 0 || targetIdx >= items.length) return false;
        if (items[idx].locked || items[targetIdx].locked) {
          toast('已锁定的任务不能移动，请先解锁', 'info');
          return false;
        }
        const tmp = items[idx];
        items[idx] = items[targetIdx];
        items[targetIdx] = tmp;
      } else if (action === 'fill') {
        const eligible = focusEligibleTasks(items);
        const added = [];
        for (const task of eligible) {
          if (items.length + added.length >= 3) break;
          added.push({ taskId: task.id, locked: false });
        }
        if (!added.length) {
          toast('没有可补全的待办任务', 'info');
          return false;
        }
        items.push.apply(items, added);
      }
      writeFocus(draft, today, items);
    }, action === 'fill' ? '已补全 TOP3 空位' : action === 'lock' ? '已更新锁定状态' : action === 'remove' ? '已从 TOP3 移除' : '');
  }

  /* =========================================================
   * 全局事件委托
   * ======================================================= */
  async function handleAction(el) {
    const action = el.dataset.action;
    if (!action) return;
    if (action === 'nav') { navigate(el.dataset.view); return; }
    if (action === 'close-modal') { closeModal(); return; }
    if (action === 'conflict-reload') { await reloadLatestState(); return; }
    if (action === 'toggle-sidebar') { ui.sidebarOpen = !ui.sidebarOpen; applyShellClasses(); return; }
    if (action === 'close-sidebar') { ui.sidebarOpen = false; ui.assistantOpen = isMobileViewport() ? false : ui.assistantOpen; applyShellClasses(); return; }
    if (action === 'toggle-assistant') { ui.assistantOpen = !ui.assistantOpen; ui.sidebarOpen = false; applyShellClasses(); return; }
    if (action === 'logout') {
      try {
        await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
      } finally {
        window.location.replace('/login');
      }
      return;
    }
    if (action === 'open-eod') { openEodModal(); return; }
    if (action === 'new-project') { openProjectModal(); return; }
    if (action === 'edit-project') { openProjectModal(el.dataset.id); return; }
    if (action === 'open-project') { openProject(el.dataset.id); return; }
    if (action === 'delete-project') {
      const project = findProject(el.dataset.id);
      if (!project) return;
      openConfirmModal('删除项目', '确定删除「' + (project.name || '未命名项目') + '」吗？该项目下的子任务也会一并删除，Markdown 文档历史仍保留在服务端。', '确认删除', function () { return removeProject(project.id); });
      return;
    }
    if (action === 'set-project-stage') {
      const id = el.dataset.id;
      const stage = el.dataset.stage || '';
      const saved = await commit(function (draft) {
        const p = draft.projects.find(function (item) { return item.id === id; });
        if (!p) return false;
        p.stage = stage;
        p.updatedAt = nowIso();
      }, '阶段已切换为「' + stage + '」');
      if (saved) renderAll();
      return;
    }
    if (action === 'project-doc') { await openDoc(el.dataset.projectId, ''); return; }
    if (action === 'task-doc') { await openDoc(el.dataset.projectId, el.dataset.id); return; }
    if (action === 'new-task') { openTaskModal(null, el.dataset.projectId); return; }
    if (action === 'edit-task') { openTaskModal(el.dataset.id); return; }
    if (action === 'delete-task') {
      const task = findTask(el.dataset.id);
      if (!task) return;
      openConfirmModal('删除任务', '确定删除任务「' + (task.title || '未命名任务') + '」吗？', '确认删除', function () { return removeTask(task.id); });
      return;
    }
    if (action === 'new-event') { openEventModal(); return; }
    if (action === 'edit-event') { openEventModal(el.dataset.id); return; }
    if (action === 'delete-event') {
      const ev = state.events.find(function (e) { return e && e.id === el.dataset.id; });
      if (!ev) return;
      openConfirmModal('删除日程', '确定删除日程「' + (ev.title || '未命名日程') + '」吗？', '确认删除', function () { return removeEvent(ev.id); });
      return;
    }
    if (action === 'templates-open') { openTemplatesModal(); return; }
    if (action === 'ai-stage') { await classify(el.form); return; }
    if (action === 'note-edit') { openNoteModal(el.dataset.id); return; }
    if (action === 'note-delete') {
      const note = state.notes.find(function (n) { return n && n.id === el.dataset.id; });
      if (!note) return;
      openConfirmModal('删除随手记', '确定删除这条随手记吗？删除后无法恢复。', '确认删除', function () { return removeNote(note.id); });
      return;
    }
    if (action === 'toggle-sort-dir') {
      ui.projectFilters.dir = ui.projectFilters.dir === 'asc' ? 'desc' : 'asc';
      renderView();
      return;
    }
    if (action === 'toggle-project-filters') {
      ui.projectFilters.moreOpen = !ui.projectFilters.moreOpen;
      renderView();
      return;
    }
    if (action === 'reset-project-filters') {
      ui.projectFilters.search = '';
      ui.projectFilters.type = 'all';
      ui.projectFilters.stage = 'all';
      ui.projectFilters.risk = 'all';
      ui.projectFilters.group = 'none';
      ui.projectFilters.showArchived = false;
      renderView();
      return;
    }
    if (action === 'stat-jump') {
      const target = el.dataset.target || '';
      if (target === 'projects') {
        ui.view = 'projects';
        ui.projectId = null;
        renderAll();
        return;
      }
      const sectionMap = { due: 'today-sec-due', waiting: 'today-sec-waiting', timeline: 'today-sec-timeline' };
      const targetEl = document.getElementById(sectionMap[target] || '');
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        targetEl.classList.remove('section-pulse');
        void targetEl.offsetWidth;
        targetEl.classList.add('section-pulse');
      } else if (target === 'due') {
        ui.view = 'tasks';
        ui.taskFilter = 'open';
        renderAll();
      }
      return;
    }
    if (action === 'task-group') {
      ui.taskGroup = el.dataset.group === 'project' ? 'project' : 'time';
      renderView();
      return;
    }
    if (action === 'board-group') {
      ui.boardGroup = el.dataset.group === 'smart' ? 'smart' : 'stage';
      if(ui.boardGroup==='smart') ui.boardType='all';
      renderView();
      return;
    }
    if (action === 'focus-pin') { await focusMutate('add', null, el.dataset.id); return; }
    if (action === 'focus-remove') { await focusMutate('remove', el.dataset.id); return; }
    if (action === 'focus-lock') { await focusMutate('lock', el.dataset.id); return; }
    if (action === 'focus-move') { await focusMutate('move', el.dataset.id, Number(el.dataset.dir) || 0); return; }
    if (action === 'focus-fill') { await focusMutate('fill'); return; }
    if (action === 'review-tab') {
      ui.reviewTab = el.dataset.tab === 'monthly' ? 'monthly' : 'weekly';
      ui.reviewEditMode = false;
      renderView();
      return;
    }
    if (action === 'review-prev') {
      ui.reviewOffset[ui.reviewTab] = (ui.reviewOffset[ui.reviewTab] || 0) - 1;
      ui.reviewEditMode = false;
      renderView();
      return;
    }
    if (action === 'review-next') {
      ui.reviewOffset[ui.reviewTab] = (ui.reviewOffset[ui.reviewTab] || 0) + 1;
      ui.reviewEditMode = false;
      renderView();
      return;
    }
    if (action === 'review-today') {
      ui.reviewOffset[ui.reviewTab] = 0;
      ui.reviewEditMode = false;
      renderView();
      return;
    }
    if (action === 'review-toggle-edit') {
      const ta = document.getElementById('review-editor');
      const period = getReviewPeriod(ui.reviewTab, ui.reviewOffset[ui.reviewTab] || 0);
      if (ta) ui.reviewDrafts[period.key] = ta.value;
      ui.reviewEditMode = !ui.reviewEditMode;
      renderView();
      return;
    }
    if (action === 'review-generate') {
      const period = getReviewPeriod(ui.reviewTab, ui.reviewOffset[ui.reviewTab] || 0);
      ui.reviewDrafts[period.key] = generateReview(period);
      ui.reviewEditMode = false;
      renderView();
      toast('已根据实时状态刷新复盘内容', 'info');
      return;
    }
    if (action === 'review-copy') {
      const period = getReviewPeriod(ui.reviewTab, ui.reviewOffset[ui.reviewTab] || 0);
      const ta = document.getElementById('review-editor');
      const savedRec = reviewSavedRecord(period);
      const text = ta
        ? ta.value
        : (Object.prototype.hasOwnProperty.call(ui.reviewDrafts, period.key)
            ? ui.reviewDrafts[period.key]
            : (savedRec ? savedRec.content : generateReview(period)));
      if (!String(text || '').trim()) {
        toast('暂无可复制内容', 'info');
        return;
      }
      if (window.wbMarkdown && typeof window.wbMarkdown.copyText === 'function') {
        const ok = await window.wbMarkdown.copyText(text);
        toast(ok ? '复盘内容已复制到剪贴板' : '复制失败，请手动选中复制', ok ? 'success' : 'error');
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          toast('复盘内容已复制到剪贴板', 'success');
          return;
        } catch (e) { /* fallback */ }
      }
      return;
    }
    if (action === 'review-save') {
      const ta = document.getElementById('review-editor');
      const period = getReviewPeriod(ui.reviewTab, ui.reviewOffset[ui.reviewTab] || 0);
      const savedRec = reviewSavedRecord(period);
      if (ta) ui.reviewDrafts[period.key] = ta.value;
      const content = Object.prototype.hasOwnProperty.call(ui.reviewDrafts, period.key)
        ? ui.reviewDrafts[period.key]
        : (savedRec ? savedRec.content : generateReview(period));
      const saved = await commit(function (draft) {
        if (!isPlainObject(draft.settings)) draft.settings = {};
        if (!Array.isArray(draft.settings.reviews)) draft.settings.reviews = [];
        const now = nowIso();
        const idx = draft.settings.reviews.findIndex(function (r) { return r && r.type === period.tab && r.period === period.key; });
        const record = { id: idx >= 0 && draft.settings.reviews[idx].id ? draft.settings.reviews[idx].id : makeId('rv'), type: period.tab, period: period.key, content: content, updatedAt: now };
        if (idx >= 0) draft.settings.reviews[idx] = record;
        else draft.settings.reviews.push(record);
      }, '复盘已保存');
      if (saved) {
        ui.reviewEditMode = false;
        renderView();
      }
      return;
    }
    if (action === 'dismiss-onboarding') {
      ui.onboardingDismissed = true;
      renderView();
      return;
    }
    if (action === 'demo-load' || action === 'demo-clear') {
      if (action === 'demo-clear' && !confirm('将清除示例项目和示例任务，包括对示例的编辑。继续吗？')) return;
      try {
        const res = await fetch('/api/demo-data', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: action === 'demo-load' ? 'load' : 'clear' }),
        });
        if (!res.ok) throw Error('HTTP ' + res.status);
        await loadInitialState();
        toast(action === 'demo-load' ? '已载入演示数据' : '已清空演示数据', 'ok');
      } catch (err) {
        toast('操作失败：' + (err && err.message ? err.message : '请重试'), 'error');
      }
      return;
    }
    if (action === 'doc-preview-toggle') {
      syncDocDraftFromDom();
      if (docState) {
        docState.preview = !docState.preview;
        renderDocModal();
      }
      return;
    }
    if (action === 'doc-save') { await saveDoc(); return; }
    if (action === 'doc-use-server') {
      if (docState && docState.conflict) {
        const c = docState.conflict;
        docState.version = c.serverVersion;
        docState.serverMarkdown = c.serverMarkdown;
        docState.draft = c.serverMarkdown;
        docState.conflict = null;
        renderDocModal();
        toast('已采用服务器版本，可继续编辑并保存', 'info');
      }
      return;
    }
    if (action === 'doc-merge-both') {
      if (docState && docState.conflict) {
        syncDocDraftFromDom();
        const c = docState.conflict;
        const server = c.serverMarkdown || '';
        const local = docState.draft || '';
        docState.version = c.serverVersion;
        docState.draft = '<<<<<<< 服务器版本 (v' + c.serverVersion + ')\n' + server + '\n=======\n' + local + '\n>>>>>>> 本地修改\n';
        docState.conflict = null;
        docState.saving = false;
        renderDocModal();
        await saveDoc(false);
      }
      return;
    }
    if (action === 'doc-overwrite-local') {
      if (docState && docState.conflict) {
        syncDocDraftFromDom();
        const c = docState.conflict;
        docState.version = c.serverVersion;
        docState.conflict = null;
        docState.saving = false;
        await saveDoc();
      }
      return;
    }
    if (action === 'doc-use-version') {
      if (!docState) return;
      syncDocDraftFromDom();
      const version = Number(el.dataset.version);
      const found = docState.history.find(function (h) { return Number(h.version) === version; });
      if (!found) return;
      docState.draft = typeof found.markdown === 'string' ? found.markdown : '';
      docState.preview = false;
      renderDocModal();
      toast('已载入 v' + found.version + ' 到编辑区（保存后生成新版本）', 'info');
      return;
    }
    if (action === 'eod-to-note') {
      const d = getEodData();
      const summary = '下班总结（' + d.today + '）\n今日完成 ' + d.doneToday.length + ' 项；到期/逾期未完成 ' + d.dueOpen.length + ' 项；等待跟进 ' + d.waiting.length + ' 项；明日安排 ' + d.tomorrowTasks.length + ' 项。';
      const saved = await commit(function (draft) {
        draft.notes.push({
          id: makeId('n'),
          text: summary,
          projectId: '',
          category: '其他',
          createdAt: nowIso(),
          updatedAt: nowIso(),
        });
      }, '已保存为随手记');
      if (saved) closeModal();
      return;
    }
    if (action === 'eod-rollover-tomorrow') {
      const taskId = el.dataset.id;
      const today = todayKey();
      const tomorrow = addDays(today, 1);
      const saved = await callSharedAction('task.postpone', { taskId: taskId, targetDate: tomorrow }, '已顺延至明天（' + tomorrow + '）');
      if (saved) openEodModal();
      return;
    }
    if (action === 'eod-rollover-all') {
      const d = getEodData();
      const ids = d.dueOpen.map(function (t) { return t.id; });
      if (!ids.length) return;
      const today = d.today;
      const tomorrow = addDays(today, 1);
      const saved = await callSharedAction('task.postpone', { taskIds: ids, targetDate: tomorrow }, '已将 ' + ids.length + ' 项未完任务顺延至明天');
      if (saved) openEodModal();
      return;
    }
    if (action === 'ask-ai-task') {
      const taskId = el.dataset.id;
      const task = findTask(taskId);
      if (!task) return;
      const proj = task.projectId ? findProject(task.projectId) : null;
      if (!ui.projectId && proj && isPlainObject(proj.aiScopePolicy) && proj.aiScopePolicy.excludeFromGlobalAi === true) {
        toast('「' + (proj.name || '该项目') + '」已开启隐私隔离，全局助手不会读取；请先打开该项目详情页再问 AI', 'info');
        return;
      }
      const root = document.getElementById('modal-root');
      if (root && root.innerHTML) closeModal();
      if (window.wbAssistant && typeof window.wbAssistant.askWithContext === 'function') {
        window.wbAssistant.askWithContext({
          focused: { kind: 'task', id: task.id, label: task.title || '未命名任务' },
        });
      }
      return;
    }
    if (action === 'ask-ai-note') {
      const noteId = el.dataset.id;
      const note = state.notes.find(function (n) { return n && n.id === noteId; });
      if (!note) return;
      const proj = note.projectId ? findProject(note.projectId) : null;
      if (!ui.projectId && proj && isPlainObject(proj.aiScopePolicy) && proj.aiScopePolicy.excludeFromGlobalAi === true) {
        toast('「' + (proj.name || '该项目') + '」已开启隐私隔离，全局助手不会读取；请先打开该项目详情页再问 AI', 'info');
        return;
      }
      const snippet = String(note.text || '').trim().slice(0, 36);
      if (window.wbAssistant && typeof window.wbAssistant.askWithContext === 'function') {
        window.wbAssistant.askWithContext({
          focused: { kind: 'note', id: note.id, label: snippet || '随手记' },
        });
      }
      return;
    }
    if (action === 'ask-ai-review') {
      const period = getReviewPeriod(ui.reviewTab, ui.reviewOffset[ui.reviewTab] || 0);
      const periodKey = el.dataset.periodKey || period.key;
      const periodLabel = el.dataset.periodLabel || period.label || '当前复盘';
      const ta = document.getElementById('review-editor');
      const savedRec = reviewSavedRecord(period);
      const liveDraft = ta
        ? ta.value
        : (Object.prototype.hasOwnProperty.call(ui.reviewDrafts, period.key)
            ? ui.reviewDrafts[period.key]
            : (savedRec ? savedRec.content : generateReview(period)));
      if (window.wbAssistant && typeof window.wbAssistant.askWithContext === 'function') {
        window.wbAssistant.askWithContext({
          focused: {
            kind: 'review',
            id: periodKey,
            label: periodLabel,
            excerpt: String(liveDraft || '').slice(0, 2500),
          },
        });
      }
      return;
    }
    if (action === 'sync-remote-now') {
      await refreshFromServer({ announce: true });
      return;
    }
    if (action === 'eod-wait-open') {
      openEodModal(el.dataset.id);
      return;
    }
    if (action === 'eod-wait-cancel') {
      openEodModal();
      return;
    }
    if (action === 'app-link-new') { openAppLinkModal(); return; }
    if (action === 'app-link-edit') { openAppLinkModal(el.dataset.id); return; }
    if (action === 'app-link-delete') {
      const appId = el.dataset.id;
      const source = el.dataset.source || 'custom';
      const saved = await commit(function (draft) {
        if (!isPlainObject(draft.settings)) draft.settings = {};
        if (!isPlainObject(draft.settings.apps)) draft.settings.apps = { custom: [], overrides: {}, hidden: [] };
        const apps = draft.settings.apps;
        if (!Array.isArray(apps.custom)) apps.custom = [];
        if (!Array.isArray(apps.hidden)) apps.hidden = [];
        if (source === 'default') {
          if (!apps.hidden.includes(appId)) apps.hidden.push(appId);
        } else {
          apps.custom = apps.custom.filter(function (x) { return x && x.id !== appId; });
        }
      }, source === 'default' ? '已隐藏该默认应用' : '已删除自定义链接');
      if (saved) renderView();
      return;
    }
    if (action === 'app-link-reset') {
      const saved = await commit(function (draft) {
        if (!isPlainObject(draft.settings)) draft.settings = {};
        if (!isPlainObject(draft.settings.apps)) draft.settings.apps = { custom: [], overrides: {}, hidden: [] };
        draft.settings.apps.hidden = [];
      }, '已恢复所有隐藏的默认应用');
      if (saved) renderView();
      return;
    }
  }

  document.addEventListener('click', function (event) {
    if (event.target && event.target.matches && event.target.matches('[data-close-modal]')) {
      closeModal();
      return;
    }
    const el = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
    if (!el) return;
    Promise.resolve(handleAction(el)).catch(function (err) {
      if (err && err.code !== 'conflict') toast('操作失败：' + (err && err.message ? err.message : String(err)), 'error');
    });
  });

  document.addEventListener('submit', function (event) {
    const form = event.target && event.target.closest ? event.target.closest('form[data-form]') : null;
    if (!form) return;
    event.preventDefault();
    const kind = form.dataset.form;
    if (kind==='project-form'||kind==='project-progress') {
      const progress=form.elements.progress.value.trim();
      const old=findProject(form.elements.id.value);
      if(form.dataset.request) return;
      if(progress && progress!==(old?.progress||'').trim() && !form.dataset.checked){classify(form);return;}
      if(form.dataset.checked==='failed'){toast('请手动选择阶段，或重试 AI 识别','info');return;}
    }
    const runner = async function () {
      if (kind === 'project-form') await submitProjectForm(form);
      else if (kind === 'project-progress') await submitProjectProgress(form);
      else if (kind === 'task-form') await submitTaskForm(form);
      else if (kind === 'event-form') await submitEventForm(form);
      else if (kind === 'note-form') await submitNoteForm(form, false);
      else if (kind === 'note-edit-form') await submitNoteForm(form, true);
      else if (kind === 'confirm') {
        if (typeof modalContext.onConfirm === 'function') await modalContext.onConfirm();
      } else if (kind === 'eod-confirm') {
        const today = todayKey();
        const saved = await commit(function (draft) {
          if (!isPlainObject(draft.settings)) draft.settings = {};
          draft.settings.lastEod = { date: today, at: nowIso() };
          draft.settings.eodTime = form.elements.reminder.value;
        }, '已确认查看今日下班总结，未处理事项继续保留');
        if (saved) closeModal();
      } else if (kind === 'eod-wait-form') {
        const fd = new FormData(form);
        const taskId = String(fd.get('taskId') || '').trim();
        const waitingFor = String(fd.get('waitingFor') || '').trim();
        const followUp = String(fd.get('followUp') || '').trim();
        if (!taskId || !waitingFor) { toast('请填写等待对象', 'error'); return; }
        const saved = await callSharedAction('task.to_waiting', { taskId: taskId, waitingFor: waitingFor, followUp: followUp }, '已转入等待事项');
        if (saved) openEodModal();
      } else if (kind === 'app-link-form') {
        await submitAppLinkForm(form);
      } else if (kind === 'focus-add') {
        const fd = new FormData(form);
        const taskId = String(fd.get('taskId') || '');
        if (!taskId) return;
        await focusMutate('add', null, taskId);
      }
    };
    runner().catch(function (err) {
      if (err && err.code !== 'conflict') toast('操作失败：' + (err && err.message ? err.message : String(err)), 'error');
    });
  });

  document.addEventListener('change', function (event) {
    const el = event.target;
    if (!el || !el.matches) return;
    if (el.matches('[data-change="all-tasks"]')) { ui.taskFilter = el.value; renderAll(); return; }
    if (el.matches('[data-change="task-toggle"]')) {
      const id = el.dataset.id;
      const done = el.checked;
      commit(function (draft) {
        const task = draft.tasks.find(function (t) { return t && t.id === id; });
        if (!task) return false;
        task.status = done ? 'done' : 'todo';
        task.completedAt = done ? nowIso() : '';
        task.updatedAt = nowIso();
      }, done ? '任务已完成' : '任务已恢复为待办');
      return;
    }
    if (el.matches('[data-change="project-filter"]')) {
      const key = el.dataset.key;
      if(key==='type') ui.projectFilters.stage='all';
      if (key === 'showArchived') ui.projectFilters[key] = el.checked;
      else ui.projectFilters[key] = el.value;
      renderView();
      return;
    }
    if(el.matches('[data-change=board-archived]')){ui.showBoardArchived=el.checked;renderView();return;}
    if (el.matches('[data-change="board-type"]')) {
      ui.boardType = el.value || 'all';
      renderView();
      return;
    }
    if (el.matches('[data-change="note-filter"]')) {
      ui.noteFilters[el.dataset.key] = el.value;
      renderView();
      return;
    }
    if(el.name==='stage' && el.form?.querySelector('.stage-status')){
      delete el.dataset.before; clearHint(el.form); el.form.dataset.checked='manual';return;
    }
    if (el.matches('[data-change="project-type"]')) {
      const form=el.form, f=form.elements;
      clearHint(form);
      f.stage.replaceChildren(new Option('待确认',''),...flows[f.type.value].map(t=>new Option(t,t)));
      return;
    }
    if (el.matches('[data-change="task-project"]')) {
      const form = el.closest('form');
      const list = document.getElementById('task-module-list');
      if (!form || !list) return;
      const pid = el.value;
      const names = Array.from(new Set(state.tasks.filter(function (t) { return t.projectId === pid && t.module; }).map(function (t) { return t.module; })));
      list.innerHTML = names.map(function (m) { return '<option value="' + escapeHtml(m) + '"></option>'; }).join('');
      return;
    }
  });

  // 表格内阶段快捷修改需要捕获 select 变化后写入 state
  document.addEventListener('change', function (event) {
    const el = event.target;
    if (!el || !el.matches || !el.matches('[data-change="project-stage"]')) return;
    const id = el.dataset.id;
    const stage = el.value;
    commit(function (draft) {
      const p = draft.projects.find(function (item) { return item && item.id === id; });
      if (!p) return false;
      if (p.stage === stage) return false;
      p.stage = stage;
      p.updatedAt = nowIso();
    }, '阶段已更新为「' + stage + '」');
  });

  document.addEventListener('input', function (event) {
    const el = event.target;
    if (!el || !el.matches) return;
    if (el.matches('[data-input="task-search"]')) {
      ui.taskSearch = el.value;
      renderView();
      const next = document.getElementById('task-search');
      if (next) {
        next.focus();
        try { next.setSelectionRange(next.value.length, next.value.length); } catch (e) { /* ignore */ }
      }
      return;
    }
    if (el.matches('[data-input="project-search"]')) {
      ui.projectFilters.search = el.value;
      renderView();
      const next = document.getElementById('project-search');
      if (next) {
        next.focus();
        try { next.setSelectionRange(next.value.length, next.value.length); } catch (e) { /* ignore */ }
      }
      return;
    }
    if (el.matches('[data-input="note-search"]')) {
      ui.noteFilters.search = el.value;
      renderView();
      const next = document.getElementById('note-search');
      if (next) {
        next.focus();
        try { next.setSelectionRange(next.value.length, next.value.length); } catch (e) { /* ignore */ }
      }
      return;
    }
    if (el.matches('#doc-textarea')) {
      if (docState) docState.draft = el.value;
      return;
    }
    if (el.matches('#review-editor')) {
      const period = getReviewPeriod(ui.reviewTab, ui.reviewOffset[ui.reviewTab] || 0);
      ui.reviewDrafts[period.key] = el.value;
      return;
    }
  });

  document.addEventListener('keydown', function (event) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      const target = event.target;
      if (target && target.matches && target.matches('form[data-form="note-form"] textarea')) {
        event.preventDefault();
        const form = target.closest('form');
        if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
        return;
      }
    }
    if (event.key === 'Escape') {
      const root = document.getElementById('modal-root');
      if (root && root.innerHTML) {
        closeModal();
        return;
      }
      if (ui.sidebarOpen) {
        ui.sidebarOpen = false;
        applyShellClasses();
      }
    }
  });

  // 阶段看板拖动
  document.addEventListener('dragstart', function (event) {
    if (ui.view !== 'board' || ui.boardGroup !== 'stage') return;
    const card = event.target && event.target.closest ? event.target.closest('[data-drag-project]') : null;
    if (!card) return;
    draggedProjectId = card.dataset.dragProject;
    card.classList.add('dragging');
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      try { event.dataTransfer.setData('text/plain', draggedProjectId); } catch (e) { /* ignore */ }
    }
  });

  document.addEventListener('dragover', function (event) {
    if (ui.view !== 'board' || ui.boardGroup !== 'stage') return;
    const col = event.target && event.target.closest ? event.target.closest('.kanban-col[data-stage]') : null;
    if (!col) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    col.classList.add('drag-over');
  });

  document.addEventListener('dragleave', function (event) {
    if (ui.view !== 'board' || ui.boardGroup !== 'stage') return;
    const col = event.target && event.target.closest ? event.target.closest('.kanban-col[data-stage]') : null;
    if (!col) return;
    const related = event.relatedTarget;
    if (!related || !col.contains(related)) col.classList.remove('drag-over');
  });

  document.addEventListener('drop', function (event) {
    if (ui.view !== 'board' || ui.boardGroup !== 'stage') return;
    const col = event.target && event.target.closest ? event.target.closest('.kanban-col[data-stage]') : null;
    if (!col) return;
    event.preventDefault();
    col.classList.remove('drag-over');
    let id = draggedProjectId;
    if (!id && event.dataTransfer) {
      try { id = event.dataTransfer.getData('text/plain'); } catch (e) { id = ''; }
    }
    draggedProjectId = null;
    const stage = col.dataset.stage || '';
    if (!id || !stage) return;
    const project = findProject(id);
    if (!project || project.stage === stage) return;
    commit(function (draft) {
      const p = draft.projects.find(function (item) { return item && item.id === id; });
      if (!p) return false;
      p.stage = stage;
      p.updatedAt = nowIso();
    }, '阶段已切换为「' + stage + '」');
  });

  document.addEventListener('dragend', function () {
    draggedProjectId = null;
    document.querySelectorAll('.kanban-card.dragging').forEach(function (card) { card.classList.remove('dragging'); });
    document.querySelectorAll('.kanban-col.drag-over').forEach(function (col) { col.classList.remove('drag-over'); });
  });

  /* =========================================================
   * V2.4 Agent-Native 桥接：共享动作、上下文感知、热同步、反向定位
   * ======================================================= */
  async function callSharedAction(actionName, input, successMsg) {
    try {
      const res = await fetch('/api/actions/' + encodeURIComponent(actionName), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          baseRevision: state.revision,
          input: input || {},
        }),
      });
      if (res.status === 401) { location.replace('/login'); return false; }
      const data = await res.json().catch(function () { return null; });
      if (res.status === 409) {
        toast('页面数据已落后，正在同步最新状态，请稍后再试', 'error');
        await refreshFromServer({ announce: false });
        return false;
      }
      if (!res.ok || !data || !data.ok) {
        toast((data && data.error && data.error.message) || '操作失败', 'error');
        return false;
      }
      if (data.state) {
        await window.wb.acceptSaved(data.state);
      }
      if (successMsg || data.message) toast(successMsg || data.message, 'success');
      return true;
    } catch (err) {
      toast('操作失败：' + (err && err.message ? err.message : String(err)), 'error');
      return false;
    }
  }

  function isEditingBusy() {
    if (syncStatus !== 'saved') return true;
    if (ui.reviewEditMode) return true;
    if (document.querySelector('[role="dialog"]')) return true;
    const active = document.activeElement;
    if (active && active.matches && active.matches('input,textarea,select,[contenteditable="true"]')) return true;
    return false;
  }

  function getUiContextSnapshot() {
    const view = ui.view || 'today';
    const filters = {};
    let viewLabel = (VIEW_META[view] && VIEW_META[view][0]) || '今日聚焦';
    if (view === 'tasks') {
      filters.groupBy = ui.taskGroup || 'time';
      if (ui.taskFilter && ui.taskFilter !== 'open') filters.scope = ui.taskFilter;
      if (ui.taskSearch) filters.search = String(ui.taskSearch).slice(0, 80);
      viewLabel = '全部任务 · ' + (filters.groupBy === 'project' ? '按项目' : '按时间');
    } else if (view === 'projects' || view === 'board') {
      if (ui.projectFilters && ui.projectFilters.type && ui.projectFilters.type !== 'all') filters.type = ui.projectFilters.type;
      if (ui.projectFilters && ui.projectFilters.stage && ui.projectFilters.stage !== 'all') filters.stage = ui.projectFilters.stage;
      if (ui.projectFilters && ui.projectFilters.search) filters.search = String(ui.projectFilters.search).slice(0, 80);
    } else if (view === 'review') {
      const period = getReviewPeriod(ui.reviewTab, ui.reviewOffset[ui.reviewTab] || 0);
      filters.reviewTab = ui.reviewTab || 'weekly';
      filters.periodKey = period.key;
      viewLabel = (ui.reviewTab === 'monthly' ? '每月分析 · ' : '每周复盘 · ') + period.label;
    } else if (view === 'notes') {
      if (ui.noteFilters && ui.noteFilters.category && ui.noteFilters.category !== 'all') filters.category = ui.noteFilters.category;
      if (ui.noteFilters && ui.noteFilters.projectId && ui.noteFilters.projectId !== 'all') filters.projectId = ui.noteFilters.projectId;
    } else if (view === 'project') {
      const p = currentProject();
      viewLabel = '项目详情 · ' + (p ? (p.name || '未命名项目') : '');
    }
    return {
      view: view,
      projectId: view === 'project' && ui.projectId ? ui.projectId : null,
      filters: filters,
      viewLabel: viewLabel,
    };
  }

  function pulseLocatedElement(el) {
    if (!el) return;
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
    el.classList.remove('is-ai-located');
    void el.offsetWidth;
    el.classList.add('is-ai-located');
    setTimeout(function () { el.classList.remove('is-ai-located'); }, 2400);
  }

  function navigateToTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const root = document.getElementById('modal-root');
    if (root && root.innerHTML) closeModal();
    if (isOverlayAssistantViewport() && ui.assistantOpen) {
      ui.assistantOpen = false;
      applyShellClasses();
    }
    if (target.kind === 'project' || (target.view === 'project' && target.projectId)) {
      const pid = target.projectId || target.id;
      if (!pid || !findProject(pid)) return false;
      openProject(pid);
      setTimeout(function () {
        const hero = document.querySelector('#view-root .project-hero, #view-root .card');
        if (hero) pulseLocatedElement(hero);
      }, 80);
      return true;
    }
    if (target.kind === 'task' || target.taskId) {
      const tid = target.taskId || target.id;
      const task = findTask(tid);
      if (!task) return false;
      const pid = task.projectId || '';
      if (pid && findProject(pid) && target.preferProject !== false && ui.view !== 'tasks' && ui.view !== 'today') {
        openProject(pid);
      } else if (ui.view !== 'today' && ui.view !== 'tasks' && ui.view !== 'project') {
        navigate('tasks');
      } else if (ui.view === 'today') {
        if (!document.querySelector('[data-task-id="' + CSS.escape(tid) + '"]')) {
          navigate('tasks');
        }
      }
      setTimeout(function () {
        let row = document.querySelector('[data-task-id="' + CSS.escape(tid) + '"]');
        if (!row) {
          if (isTaskDone(task) && ui.taskFilter === 'open') ui.taskFilter = 'all';
          navigate('tasks');
          setTimeout(function () {
            const fallbackRow = document.querySelector('[data-task-id="' + CSS.escape(tid) + '"]');
            if (fallbackRow) pulseLocatedElement(fallbackRow);
          }, 80);
          return;
        }
        pulseLocatedElement(row);
      }, 80);
      return true;
    }
    if (target.kind === 'note' || target.noteId) {
      const nid = target.noteId || target.id;
      navigate('notes');
      setTimeout(function () {
        const card = nid ? document.querySelector('[data-note-id="' + CSS.escape(nid) + '"]') : null;
        if (card) pulseLocatedElement(card);
      }, 80);
      return true;
    }
    if (target.kind === 'review') {
      navigate('review');
      setTimeout(function () {
        const el = document.querySelector('.review-draft-card');
        if (el) pulseLocatedElement(el);
      }, 80);
      return true;
    }
    if (target.kind === 'focus' || target.kind === 'event') {
      navigate('today');
      setTimeout(function () {
        const sel = target.kind === 'focus' ? '.today-card' : '#today-sec-timeline, .timeline';
        const el = document.querySelector(sel);
        if (el) pulseLocatedElement(el);
      }, 80);
      return true;
    }
    if (target.view && VIEW_META[target.view]) {
      navigate(target.view);
      return true;
    }
    return false;
  }

  let versionCheckInFlight = false;
  async function refreshFromServer(opts) {
    const announce = Boolean(opts && opts.announce);
    try {
      const res = await fetch('/api/state', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (res.status === 401) { location.replace('/login'); return false; }
      if (!res.ok) return false;
      const incoming = await res.json();
      if (Number.isSafeInteger(incoming?.revision) && incoming.revision >= state.revision) {
        const changed = incoming.revision > state.revision;
        pendingRemoteRevision = 0;
        await window.wb.acceptSaved(incoming);
        try {
          window.dispatchEvent(new CustomEvent('wb:state-synced', { detail: { revision: incoming.revision } }));
        } catch { /* ignore */ }
        if (announce && changed) {
          toast('已同步最新变更（v' + incoming.revision + '）', 'info');
        }
      } else {
        pendingRemoteRevision = 0;
        renderHeader();
      }
      return true;
    } catch {
      return false;
    }
  }

  async function checkRemoteVersion() {
    if (document.hidden || versionCheckInFlight) return;
    versionCheckInFlight = true;
    try {
      const res = await fetch('/api/state/version', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (res.status === 401) { location.replace('/login'); return; }
      if (!res.ok) return;
      const info = await res.json();
      if (!info || !Number.isSafeInteger(info.revision)) return;
      if (info.revision > state.revision) {
        if (!isEditingBusy()) {
          await refreshFromServer({ announce: true });
        } else if (pendingRemoteRevision !== info.revision) {
          pendingRemoteRevision = info.revision;
          renderHeader();
        }
      } else if (pendingRemoteRevision > 0) {
        pendingRemoteRevision = 0;
        renderHeader();
      }
    } catch { /* non-fatal polling miss */ }
    finally { versionCheckInFlight = false; }
  }

  /* =========================================================
   * 初始化与公开扩展接口
   * ======================================================= */
  window.wb = {
    acceptSaved: function (incoming) {
      return enqueueSave(async function () {
        if (Number.isSafeInteger(incoming?.revision) && incoming.revision > state.revision) {
          state = normalizeState(incoming);
          if (pendingRemoteRevision <= state.revision) pendingRemoteRevision = 0;
          setSyncStatus('saved', state.revision);
          renderAll();
          try {
            window.dispatchEvent(new CustomEvent('wb:state-synced', { detail: { revision: state.revision } }));
          } catch { /* ignore */ }
        }
        return state;
      });
    },
    getState: function () { return state; },
    save: function (nextState) { return saveExternal(nextState); },
    render: function () { renderAll(); return state; },
    getProjectId: function () { return ui.view === 'project' && ui.projectId ? ui.projectId : null; },
    getUiContext: function () { return getUiContextSnapshot(); },
    navigate: function (target) { return navigateToTarget(target); },
    openAssistant: function () {
      if (!ui.assistantOpen) {
        ui.assistantOpen = true;
        applyShellClasses();
      }
    },
    isEditingBusy: function () { return isEditingBusy(); },
    refresh: function (opts) { return refreshFromServer(opts); },
    callAction: function (name, input, msg) { return callSharedAction(name, input, msg); },
    ready: readyPromise,
  };

  let promptedOn = '';
  function promptEndOfDay() {
    if (state.settings.demoActive || !(state.projects.length || state.tasks.length || state.notes.length || state.events.length)) return;
    const now = new Date();
    const date = todayKey();
    const time = pad2(now.getHours()) + ':' + pad2(now.getMinutes());
    if (document.hidden || syncStatus !== 'saved' || now.getDay() === 0 || now.getDay() === 6 ||
        time < (state.settings.eodTime || '17:30') || state.settings.lastEod?.date === date ||
        document.querySelector('[role="dialog"],input:focus,textarea:focus,[contenteditable]:focus') || promptedOn === date) return;
    try {
      if (localStorage.getItem('wb.eodShown') === date) return;
      localStorage.setItem('wb.eodShown', date);
    } catch { /* session guard remains available */ }
    promptedOn = date;
    openEodModal();
  }

  function init() {
    ui.assistantOpen = !isOverlayAssistantViewport();
    const syncResponsiveShell = () => {
      ui.sidebarOpen = false;
      ui.assistantOpen = !isOverlayAssistantViewport();
      applyShellClasses();
    };
    window.matchMedia('(max-width: 980px)').addEventListener('change', syncResponsiveShell);
    ui.view = location.hash === '#news' || location.hash.startsWith('#news/') ? 'news' : 'today';
    ui.projectId = null;
    window.addEventListener('hashchange', function () {
      const hash = location.hash || '';
      if (hash === '#news' || hash.startsWith('#news/')) {
        if (ui.view !== 'news') {
          ui.view = 'news';
          ui.projectId = null;
          ui.sidebarOpen = false;
          renderAll();
          const root = document.getElementById('view-root');
          if (root) root.scrollTop = 0;
        }
        if (window.wbNews && typeof window.wbNews.onHashChange === 'function') window.wbNews.onHashChange(hash);
      } else if (ui.view === 'news' && hash === '') {
        ui.view = 'today';
        renderAll();
        const root = document.getElementById('view-root');
        if (root) root.scrollTop = 0;
      }
    });
    applyShellClasses();
    renderAll();
    loadInitialState();
    async function refreshOps() {
      const indicator = document.getElementById('operations');
      if (!indicator || document.hidden) return;
      try {
        const res = await fetch('/api/operations');
        if (!res.ok) throw Error();
        const expanded=!!indicator.querySelector('details[open]');
        const {backup,sync,siyuan,features} = await res.json();
        if (features) {
          document.body.classList.toggle('news-enabled', features.news === true);
          const newsBtn = document.querySelector('[data-action="nav"][data-view="news"]');
          if (newsBtn) newsBtn.classList.toggle('hidden', features.news === false);
          const logoutBtn = document.querySelector('[data-action="logout"]');
          if (logoutBtn) logoutBtn.classList.toggle('hidden', features.authEnabled === false);
        }
        const backupLabel=backup.enabled ? (backup.ok ? '快照 v'+backup.revision : backup.running ? '快照中' : '快照失败') : '未启用快照';
        indicator.textContent=backupLabel + ' · ' + (sync.enabled ? (sync.ok ? '同步正常' : sync.running ? '同步中' : '同步待核查') : '思源未连接');
        indicator.title=[backup.at,sync.at].filter(Boolean).join(' / ');
        if (siyuan) {
          const time=new Date(siyuan.at);
          const stale=Date.now()-time.getTime()>720000;
          const phase=stale ? '连接超时' : ({running:'同步中',ok:'已同步',offline:'断线待重试',conflict:siyuan.issues+' 项待核对'})[siyuan.phase];
          const details=document.createElement('details');
          const summary=document.createElement('summary');
          summary.textContent='思源 · '+phase+' '+time.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
          const note=document.createElement('div');
          note.textContent='每 5 分钟同步，共 '+siyuan.count+' 页，本轮推送 '+siyuan.push+'，拉取 '+siyuan.pull+'。'+backupLabel;
          details.append(summary,note);
          details.open=expanded;
          for (const text of siyuan.details) {const line=document.createElement('div');line.textContent=text;details.append(line);}
          indicator.replaceChildren(details);
          if (state && siyuan.revision>state.revision) indicator.append('有新版，请保存草稿后刷新');
          indicator.title='我的笔记本 / 个人工作台';
        }
      } catch { indicator.textContent = '无法获取备份和同步状态'; }
    }
    refreshOps(); setInterval(refreshOps,60000);
    setInterval(checkRemoteVersion, 10000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) checkRemoteVersion();
    });
    readyPromise.then(promptEndOfDay);
    setInterval(promptEndOfDay, 30000);
    document.addEventListener('visibilitychange', promptEndOfDay);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
