import { randomBytes } from 'node:crypto';
import catalog from './public/catalog.js';
import { validateStages } from './stages.mjs';

const { types: BUSINESS_TYPES, stagesOf } = catalog;

const PRIORITY_VALUES = new Set(['低', '中', '高']);
const RISK_VALUES = new Set(['低', '中', '高', '紧急']);
const PROJECT_STATUS_VALUES = new Set(['active', 'paused', 'archived']);
const TASK_STATUS_VALUES = new Set(['todo', 'doing', 'done']);
const NOTE_CATEGORIES = new Set(['客户沟通', '会议结论', '需求变更', '厂商反馈', '其他']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function makeActionError(status, message, code = 'invalid_request') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function cleanString(value, maxLen = 400) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function cleanDate(value) {
  const text = cleanString(value, 32);
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return '';
  const dt = new Date(parsed);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDaysToKey(baseKey, days) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(String(baseKey || '')) ? baseKey : todayKey();
  const dt = new Date(`${base}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + (Number(days) || 0));
  return dt.toISOString().slice(0, 10);
}

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function findProject(state, projectId) {
  if (!projectId || !Array.isArray(state?.projects)) return null;
  return state.projects.find(p => p && p.id === projectId) || null;
}

function findTask(state, taskId) {
  if (!taskId || !Array.isArray(state?.tasks)) return null;
  return state.tasks.find(t => t && t.id === taskId) || null;
}

function taskProjectId(task) {
  if (!task || typeof task !== 'object') return '';
  if (typeof task.projectId === 'string') return task.projectId;
  if (typeof task.pid === 'string') return task.pid;
  return '';
}

function isCrossProjectForbidden(project) {
  return Boolean(project && isPlainObject(project.aiScopePolicy) && project.aiScopePolicy.forbidCrossProject === true);
}

function enforceProjectPrivacy(project, ctx) {
  if (!project || !ctx || !ctx.scopeProjectId) return;
  if (project.id !== ctx.scopeProjectId && isCrossProjectForbidden(project)) {
    throw makeActionError(403, `项目「${project.name || project.id}」已开启隐私隔离，禁止跨项目操作`, 'cross_project_forbidden');
  }
}

const ACTION_DEFINITIONS = {
  'task.create': {
    name: 'task.create',
    title: '创建任务',
    entity: 'task',
    description: '在指定项目（或全局）下创建一条工作任务，支持截止日、优先级与等待跟进设置。',
    inputSchema: {
      title: 'string (required)',
      projectId: 'string (optional)',
      priority: '低|中|高',
      status: 'todo|doing|done',
      due: 'YYYY-MM-DD',
      followUp: 'YYYY-MM-DD',
      waiting: 'boolean',
      waitingFor: 'string',
      module: 'string',
    },
    run(state, rawInput, ctx) {
      if (!isPlainObject(rawInput)) throw makeActionError(400, 'input must be an object');
      const title = cleanString(rawInput.title || '', 240);
      if (!title) throw makeActionError(400, '任务标题不能为空');
      const projectId = cleanString(rawInput.projectId || rawInput.pid || '', 120);
      let project = null;
      if (projectId) {
        project = findProject(state, projectId);
        if (!project) throw makeActionError(400, 'target project does not exist', 'invalid_target');
        enforceProjectPrivacy(project, ctx);
      } else if (ctx?.requireProject === true) {
        throw makeActionError(400, 'target project does not exist', 'invalid_target');
      }
      const priority = PRIORITY_VALUES.has(rawInput.priority) ? rawInput.priority : '中';
      const status = TASK_STATUS_VALUES.has(rawInput.status) ? rawInput.status : (rawInput.done === true ? 'done' : 'todo');
      const waitingFor = cleanString(rawInput.waitingFor || '', 160);
      const waiting = Boolean(rawInput.waiting || waitingFor);
      const now = ctx.now;
      const id = cleanString(rawInput.id || '', 120) || newId('t');
      const record = {
        id,
        projectId,
        title,
        module: cleanString(rawInput.module || '', 120),
        priority,
        status,
        done: status === 'done',
        due: cleanDate(rawInput.due || rawInput.dueDate || ''),
        followUp: cleanDate(rawInput.followUp || rawInput.followUpDate || ''),
        waiting,
        waitingFor: waiting ? waitingFor : '',
        scheduledDate: cleanDate(rawInput.scheduledDate || ''),
        scheduledStart: cleanString(rawInput.scheduledStart || '', 10),
        scheduledEnd: cleanString(rawInput.scheduledEnd || '', 10),
        delayReason: cleanString(rawInput.delayReason || '', 240),
        createdAt: now,
        updatedAt: now,
        completedAt: status === 'done' ? now : '',
      };
      if (!Array.isArray(state.tasks)) state.tasks = [];
      state.tasks.push(record);
      return {
        id: record.id,
        recordId: record.id,
        entity: 'task',
        projectId: record.projectId,
        message: `已创建任务「${record.title}」`,
        result: record,
      };
    },
  },

  'task.update': {
    name: 'task.update',
    title: '调整任务',
    entity: 'task',
    description: '更新已有任务的标题、所属模块、优先级、状态、截止日、跟进日、等待信息或排期。',
    inputSchema: {
      taskId: 'string (required)',
      title: 'string',
      module: 'string',
      priority: '低|中|高',
      status: 'todo|doing|done',
      done: 'boolean',
      due: 'YYYY-MM-DD',
      followUp: 'YYYY-MM-DD',
      waiting: 'boolean',
      waitingFor: 'string',
      delayReason: 'string',
    },
    run(state, rawInput, ctx) {
      if (!isPlainObject(rawInput)) throw makeActionError(400, 'input must be an object');
      const taskId = cleanString(rawInput.taskId || rawInput.id || '', 120);
      const task = findTask(state, taskId);
      if (!task) throw makeActionError(404, 'target task does not exist', 'not_found');
      const pid = taskProjectId(task);
      if (pid) enforceProjectPrivacy(findProject(state, pid), ctx);

      const now = ctx.now;
      if (hasOwn(rawInput, 'title') && typeof rawInput.title === 'string') {
        const nextTitle = cleanString(rawInput.title, 240);
        if (nextTitle) task.title = nextTitle;
      }
      if (hasOwn(rawInput, 'module') && typeof rawInput.module === 'string') {
        task.module = cleanString(rawInput.module, 120);
      }
      if (hasOwn(rawInput, 'priority') && PRIORITY_VALUES.has(rawInput.priority)) {
        task.priority = rawInput.priority;
      }
      if (hasOwn(rawInput, 'done') && typeof rawInput.done === 'boolean') {
        task.done = rawInput.done;
        task.status = rawInput.done ? 'done' : (task.status === 'done' ? 'todo' : (task.status || 'todo'));
        if (rawInput.done) {
          task.completedAt = task.completedAt || now;
          if (hasOwn(task, 'doneAt')) task.doneAt = task.doneAt || now;
          task.waiting = false;
          task.waitingFor = '';
        } else {
          task.completedAt = '';
        }
      } else if (hasOwn(rawInput, 'status') && TASK_STATUS_VALUES.has(rawInput.status)) {
        task.status = rawInput.status;
        if (hasOwn(task, 'done')) task.done = rawInput.status === 'done';
        if (rawInput.status === 'done') {
          task.completedAt = task.completedAt || now;
          if (hasOwn(task, 'doneAt')) task.doneAt = task.doneAt || now;
          task.waiting = false;
          task.waitingFor = '';
        } else if (task.completedAt) {
          task.completedAt = '';
        }
      }
      if (hasOwn(rawInput, 'due') && typeof rawInput.due === 'string') {
        const due = rawInput.due === '' ? '' : cleanDate(rawInput.due);
        task.due = due;
        if (hasOwn(task, 'dueDate')) task.dueDate = due;
      }
      if (hasOwn(rawInput, 'followUp') && typeof rawInput.followUp === 'string') {
        const followUp = rawInput.followUp === '' ? '' : cleanDate(rawInput.followUp);
        task.followUp = followUp;
        if (hasOwn(task, 'followUpDate')) task.followUpDate = followUp;
      }
      if (hasOwn(rawInput, 'waiting') && typeof rawInput.waiting === 'boolean') {
        task.waiting = rawInput.waiting;
        if (!task.waiting) task.waitingFor = '';
      }
      if (hasOwn(rawInput, 'waitingFor') && typeof rawInput.waitingFor === 'string') {
        task.waitingFor = cleanString(rawInput.waitingFor, 160);
        if (task.waitingFor && !hasOwn(rawInput, 'waiting')) task.waiting = true;
      }
      if (hasOwn(rawInput, 'scheduledDate') && typeof rawInput.scheduledDate === 'string') {
        task.scheduledDate = rawInput.scheduledDate === '' ? '' : cleanDate(rawInput.scheduledDate);
      }
      if (hasOwn(rawInput, 'scheduledStart') && typeof rawInput.scheduledStart === 'string') {
        task.scheduledStart = cleanString(rawInput.scheduledStart, 10);
      }
      if (hasOwn(rawInput, 'scheduledEnd') && typeof rawInput.scheduledEnd === 'string') {
        task.scheduledEnd = cleanString(rawInput.scheduledEnd, 10);
      }
      if (hasOwn(rawInput, 'delayReason') && typeof rawInput.delayReason === 'string') {
        task.delayReason = cleanString(rawInput.delayReason, 240);
      }
      task.updatedAt = now;
      return {
        id: task.id,
        recordId: task.id,
        entity: 'task',
        projectId: pid,
        message: `已调整任务「${task.title || task.id}」`,
        result: task,
      };
    },
  },

  'task.postpone': {
    name: 'task.postpone',
    title: '顺延任务',
    entity: 'task',
    description: '将单条或多条未完成任务顺延到指定日期（默认顺延至明天），并同步顺延已过期的排期日。',
    inputSchema: {
      taskId: 'string (optional if taskIds provided)',
      taskIds: 'string[] (optional)',
      targetDate: 'YYYY-MM-DD (default tomorrow)',
      days: 'number (default 1 when targetDate omitted)',
    },
    run(state, rawInput, ctx) {
      if (!isPlainObject(rawInput)) throw makeActionError(400, 'input must be an object');
      const ids = [];
      if (Array.isArray(rawInput.taskIds)) {
        for (const item of rawInput.taskIds) {
          const id = cleanString(item, 120);
          if (id && !ids.includes(id)) ids.push(id);
        }
      }
      const singleId = cleanString(rawInput.taskId || rawInput.id || '', 120);
      if (singleId && !ids.includes(singleId)) ids.push(singleId);
      if (!ids.length) throw makeActionError(400, '请指定要顺延的任务 ID');

      const today = ctx.today || todayKey();
      const daysOffset = Number.isFinite(Number(rawInput.days)) ? Math.max(1, Math.min(90, Math.round(Number(rawInput.days)))) : 1;
      const targetDate = cleanDate(rawInput.targetDate || '') || addDaysToKey(today, daysOffset);
      const now = ctx.now;
      const updated = [];
      for (const id of ids) {
        const task = findTask(state, id);
        if (!task) {
          if (ids.length === 1) throw makeActionError(404, 'target task does not exist', 'not_found');
          continue;
        }
        const pid = taskProjectId(task);
        if (pid) enforceProjectPrivacy(findProject(state, pid), ctx);
        task.due = targetDate;
        if (hasOwn(task, 'dueDate')) task.dueDate = targetDate;
        if (task.scheduledDate && task.scheduledDate <= today) task.scheduledDate = targetDate;
        task.updatedAt = now;
        updated.push(task);
      }
      if (!updated.length) throw makeActionError(404, '未找到可顺延的任务', 'not_found');
      return {
        id: updated[0].id,
        ids: updated.map(t => t.id),
        recordId: updated[0].id,
        entity: 'task',
        projectId: taskProjectId(updated[0]),
        targetDate,
        message: updated.length === 1
          ? `已顺延至 ${targetDate}`
          : `已将 ${updated.length} 项任务顺延至 ${targetDate}`,
        result: updated.length === 1 ? updated[0] : updated,
      };
    },
  },

  'task.to_waiting': {
    name: 'task.to_waiting',
    title: '转为等待跟进',
    entity: 'task',
    description: '将指定任务标记为等待状态，记录等待对象与下次跟进日期。',
    inputSchema: {
      taskId: 'string (required)',
      waitingFor: 'string (required)',
      followUp: 'YYYY-MM-DD',
    },
    run(state, rawInput, ctx) {
      if (!isPlainObject(rawInput)) throw makeActionError(400, 'input must be an object');
      const taskId = cleanString(rawInput.taskId || rawInput.id || '', 120);
      const task = findTask(state, taskId);
      if (!task) throw makeActionError(404, 'target task does not exist', 'not_found');
      const pid = taskProjectId(task);
      if (pid) enforceProjectPrivacy(findProject(state, pid), ctx);

      const waitingFor = cleanString(rawInput.waitingFor || '', 160);
      if (!waitingFor) throw makeActionError(400, '请填写等待对象或外部依赖');
      const today = ctx.today || todayKey();
      const followUp = cleanDate(rawInput.followUp || '') || addDaysToKey(today, 1);
      task.waiting = true;
      task.waitingFor = waitingFor;
      task.followUp = followUp;
      if (hasOwn(task, 'followUpDate')) task.followUpDate = followUp;
      task.updatedAt = ctx.now;
      return {
        id: task.id,
        recordId: task.id,
        entity: 'task',
        projectId: pid,
        message: `已转入等待（${waitingFor} · 跟进 ${followUp}）`,
        result: task,
      };
    },
  },

  'note.create': {
    name: 'note.create',
    title: '记录随手记',
    entity: 'note',
    description: '新增一条随手记，可选关联项目与分类。',
    inputSchema: {
      text: 'string (required)',
      projectId: 'string (optional)',
      category: '客户沟通|会议结论|需求变更|厂商反馈|其他',
    },
    run(state, rawInput, ctx) {
      if (!isPlainObject(rawInput)) throw makeActionError(400, 'input must be an object');
      const text = cleanString(rawInput.text || rawInput.content || '', 4000);
      if (!text) throw makeActionError(400, '随手记内容不能为空');
      const projectId = cleanString(rawInput.projectId || '', 120);
      if (projectId) {
        const project = findProject(state, projectId);
        if (!project) throw makeActionError(400, 'target project does not exist', 'invalid_target');
        enforceProjectPrivacy(project, ctx);
      }
      const category = NOTE_CATEGORIES.has(rawInput.category) ? rawInput.category : '其他';
      const now = ctx.now;
      const id = cleanString(rawInput.id || '', 120) || newId('n');
      const record = {
        id,
        projectId,
        category,
        text,
        createdAt: now,
        updatedAt: now,
      };
      if (!Array.isArray(state.notes)) state.notes = [];
      state.notes.push(record);
      return {
        id: record.id,
        recordId: record.id,
        entity: 'note',
        projectId: record.projectId,
        message: '已记录随手记',
        result: record,
      };
    },
  },

  'project.update_progress': {
    name: 'project.update_progress',
    title: '更新项目进展',
    entity: 'project',
    description: '更新项目的当前进展、下一步、阶段、风险、优先级、截止日或等待信息。',
    inputSchema: {
      projectId: 'string (required)',
      progress: 'string',
      nextStep: 'string',
      stage: 'string',
      status: 'active|paused|archived',
      priority: '低|中|高',
      risk: '低|中|高|紧急',
      due: 'YYYY-MM-DD',
      bidDue: 'YYYY-MM-DD',
      waiting: 'boolean',
      waitingFor: 'string',
      followUp: 'YYYY-MM-DD',
    },
    run(state, rawInput, ctx) {
      if (!isPlainObject(rawInput)) throw makeActionError(400, 'input must be an object');
      const projectId = cleanString(rawInput.projectId || rawInput.id || '', 120);
      const project = findProject(state, projectId);
      if (!project) throw makeActionError(404, 'target project does not exist', 'not_found');
      enforceProjectPrivacy(project, ctx);

      const candidate = { ...project };
      if (hasOwn(rawInput, 'type') && BUSINESS_TYPES.includes(rawInput.type)) {
        candidate.type = rawInput.type;
      }
      if (hasOwn(rawInput, 'stage') && typeof rawInput.stage === 'string') {
        const nextStage = cleanString(rawInput.stage, 60);
        if (nextStage) {
          const allowedStages = stagesOf(candidate.type);
          if (allowedStages.length && !allowedStages.includes(nextStage)) {
            throw makeActionError(400, `阶段「${nextStage}」不属于当前项目类型`, 'invalid_stage');
          }
          candidate.stage = nextStage;
        }
      }
      if (hasOwn(rawInput, 'name') && typeof rawInput.name === 'string') {
        const nextName = cleanString(rawInput.name, 200);
        if (nextName) candidate.name = nextName;
      }
      for (const field of ['client', 'owner', 'progress', 'nextStep']) {
        if (hasOwn(rawInput, field) && typeof rawInput[field] === 'string') {
          candidate[field] = cleanString(rawInput[field], 1000);
        }
      }
      if (hasOwn(rawInput, 'priority') && PRIORITY_VALUES.has(rawInput.priority)) {
        candidate.priority = rawInput.priority;
      }
      if (hasOwn(rawInput, 'risk') && RISK_VALUES.has(rawInput.risk)) {
        candidate.risk = rawInput.risk;
      }
      if (hasOwn(rawInput, 'status') && PROJECT_STATUS_VALUES.has(rawInput.status)) {
        candidate.status = rawInput.status;
      }
      if (hasOwn(rawInput, 'due') && typeof rawInput.due === 'string') {
        candidate.due = rawInput.due === '' ? '' : cleanDate(rawInput.due);
      }
      if (hasOwn(rawInput, 'bidDue') && typeof rawInput.bidDue === 'string') {
        candidate.bidDue = rawInput.bidDue === '' ? '' : cleanDate(rawInput.bidDue);
      }
      if (hasOwn(rawInput, 'followUp') && typeof rawInput.followUp === 'string') {
        candidate.followUp = rawInput.followUp === '' ? '' : cleanDate(rawInput.followUp);
      }
      if (hasOwn(rawInput, 'waiting') && typeof rawInput.waiting === 'boolean') {
        candidate.waiting = rawInput.waiting;
        if (!candidate.waiting) candidate.waitingFor = '';
      }
      if (hasOwn(rawInput, 'waitingFor') && typeof rawInput.waitingFor === 'string') {
        candidate.waitingFor = cleanString(rawInput.waitingFor, 160);
        if (candidate.waitingFor && !hasOwn(rawInput, 'waiting')) candidate.waiting = true;
      }
      if (isPlainObject(rawInput.aiScopePolicy)) {
        candidate.aiScopePolicy = {
          forbidCrossProject: Boolean(rawInput.aiScopePolicy.forbidCrossProject),
          excludeFromGlobalAi: Boolean(rawInput.aiScopePolicy.excludeFromGlobalAi),
        };
      }
      validateStages([candidate]);
      candidate.updatedAt = ctx.now;
      Object.assign(project, candidate);
      return {
        id: project.id,
        recordId: project.id,
        entity: 'project',
        projectId: project.id,
        message: `已更新项目「${project.name || project.id}」`,
        result: project,
      };
    },
  },
};

export function listActions() {
  return Object.values(ACTION_DEFINITIONS).map(def => ({
    name: def.name,
    title: def.title,
    entity: def.entity,
    description: def.description,
    inputSchema: def.inputSchema,
  }));
}

export function hasAction(name) {
  return typeof name === 'string' && hasOwn(ACTION_DEFINITIONS, name);
}

export function executeAction(state, name, input, ctx = {}) {
  if (!hasAction(name)) {
    throw makeActionError(404, `未知动作：${name}`, 'unknown_action');
  }
  const def = ACTION_DEFINITIONS[name];
  const runCtx = {
    now: ctx.now || new Date().toISOString(),
    today: ctx.today || todayKey(),
    actor: ctx.actor || 'ui',
    scopeProjectId: ctx.scopeProjectId || '',
    requireProject: Boolean(ctx.requireProject),
  };
  const outcome = def.run(state, input, runCtx);
  return {
    ok: true,
    action: def.name,
    ...outcome,
  };
}

export function runPersistedAction(stateStore, name, input, options = {}) {
  if (!hasAction(name)) {
    throw makeActionError(404, `未知动作：${name}`, 'unknown_action');
  }
  const current = stateStore.get();
  const baseRevision = Number.isSafeInteger(options.baseRevision) ? options.baseRevision : current.revision;
  if (baseRevision !== current.revision) {
    throw makeActionError(409, `State revision conflict: expected ${baseRevision}, current is ${current.revision}`, 'conflict');
  }
  const draft = JSON.parse(JSON.stringify(current));
  const outcome = executeAction(draft, name, input, {
    now: options.now || new Date().toISOString(),
    today: options.today || todayKey(),
    actor: options.actor || 'ui',
    scopeProjectId: options.scopeProjectId || '',
  });
  if (options.dryRun === true) {
    return {
      ...outcome,
      dryRun: true,
      revision: current.revision,
    };
  }
  const saved = stateStore.save(baseRevision, draft);
  return {
    ...outcome,
    dryRun: false,
    revision: saved.revision,
    state: saved,
  };
}
