import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import catalog from './public/catalog.js';
import { validateStages } from './stages.mjs';

const { flows: FLOWS, types: BUSINESS_TYPES, stagesOf } = catalog;
const RISK_VALUES = new Set(['低', '中', '高', '紧急']);
const PRIORITY_VALUES = new Set(['低', '中', '高']);
const STATUS_VALUES = new Set(['active', 'paused', 'archived']);
const TASK_STATUS_VALUES = new Set(['todo', 'doing', 'done']);
const NOTE_CATEGORIES = new Set(['客户沟通', '会议结论', '需求变更', '厂商反馈', '其他']);

export const DEFAULT_SENTINEL = Object.freeze({
  staleDays: 7,
  nearDueDays: 3,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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
  return dateKey(new Date(parsed));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function dateKey(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

function toDateKeyAny(value) {
  if (!value || typeof value !== 'string') return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const t = Date.parse(value);
  return Number.isFinite(t) ? dateKey(new Date(t)) : '';
}

function daysBetween(fromKey, toKey) {
  const a = Date.parse(`${fromKey}T00:00:00Z`);
  const b = Date.parse(`${toKey}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

function makeHttpError(status, message, code = 'invalid_request') {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function taskProjectId(task) {
  if (!task || typeof task !== 'object') return '';
  if (typeof task.projectId === 'string') return task.projectId;
  if (typeof task.pid === 'string') return task.pid;
  return '';
}

function isTaskDone(task) {
  return Boolean(task && (task.status === 'done' || task.done === true));
}

function isProjectArchived(project) {
  return Boolean(project && (project.status === 'archived' || project.archived === true));
}

function isProjectPaused(project) {
  return Boolean(project && project.status === 'paused');
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolveSentinelConfig(settings, overrides = {}) {
  const stored = isPlainObject(settings) && isPlainObject(settings.sentinel) ? settings.sentinel : {};
  const staleDays = clampInt(
    overrides.staleDays !== undefined ? overrides.staleDays : stored.staleDays,
    DEFAULT_SENTINEL.staleDays,
    1,
    90
  );
  const nearDueDays = clampInt(
    overrides.nearDueDays !== undefined ? overrides.nearDueDays : stored.nearDueDays,
    DEFAULT_SENTINEL.nearDueDays,
    1,
    30
  );
  return { staleDays, nearDueDays };
}

export function computeRiskSentinel(state, options = {}) {
  const today = options.today || dateKey();
  const { staleDays, nearDueDays } = resolveSentinelConfig(state?.settings, options);
  const projects = Array.isArray(state?.projects) ? state.projects.filter(isPlainObject) : [];
  const tasks = Array.isArray(state?.tasks) ? state.tasks.filter(isPlainObject) : [];
  const projectById = new Map(projects.map(p => [p.id, p]));

  const openTasksByProject = new Map();
  for (const t of tasks) {
    if (isTaskDone(t)) continue;
    const pid = taskProjectId(t);
    if (!pid) continue;
    openTasksByProject.set(pid, (openTasksByProject.get(pid) || 0) + 1);
  }

  const overdueFollowUps = [];
  const staleProjects = [];
  const nearDueNoTasks = [];
  const overdueTasks = [];

  for (const p of projects) {
    if (isProjectArchived(p) || isProjectPaused(p)) continue;
    const followUp = cleanDate(p.followUp);
    if (followUp && followUp < today) {
      overdueFollowUps.push({
        kind: 'project',
        id: p.id,
        projectId: p.id,
        title: p.name || '未命名项目',
        projectName: p.name || '未命名项目',
        followUp,
        waitingFor: cleanString(p.waitingFor || p.waitingOn || '', 160),
        overdueDays: daysBetween(followUp, today),
      });
    }
    const updatedKey = toDateKeyAny(p.updatedAt || p.createdAt);
    if (updatedKey) {
      const idleDays = daysBetween(updatedKey, today);
      if (idleDays > staleDays) {
        staleProjects.push({
          id: p.id,
          projectId: p.id,
          name: p.name || '未命名项目',
          type: p.type || '',
          stage: p.stage || '',
          updatedAt: updatedKey,
          idleDays,
        });
      }
    }
    const candidates = [
      p.due ? { field: 'due', label: '截止', date: cleanDate(p.due) } : null,
      p.bidDue ? { field: 'bidDue', label: '投标截止', date: cleanDate(p.bidDue) } : null,
    ].filter(item => item && item.date);
    for (const c of candidates) {
      const daysLeft = daysBetween(today, c.date);
      if (daysLeft >= 0 && daysLeft <= nearDueDays && (openTasksByProject.get(p.id) || 0) === 0) {
        nearDueNoTasks.push({
          id: p.id,
          projectId: p.id,
          name: p.name || '未命名项目',
          dateField: c.field,
          dateLabel: c.label,
          date: c.date,
          daysLeft,
        });
        break;
      }
    }
  }

  for (const t of tasks) {
    if (isTaskDone(t)) continue;
    const pid = taskProjectId(t);
    const proj = pid ? projectById.get(pid) : null;
    const projectName = proj ? proj.name || pid : '';
    const followUp = cleanDate(t.followUp || t.followUpDate);
    if (followUp && followUp < today) {
      overdueFollowUps.push({
        kind: 'task',
        id: t.id,
        projectId: pid,
        title: t.title || '未命名任务',
        projectName,
        followUp,
        waitingFor: cleanString(t.waitingFor || '', 160),
        overdueDays: daysBetween(followUp, today),
      });
    }
    const due = cleanDate(t.due || t.dueDate);
    if (due && due < today && !t.waiting) {
      overdueTasks.push({
        id: t.id,
        projectId: pid,
        title: t.title || '未命名任务',
        projectName,
        due,
        priority: t.priority || '中',
        overdueDays: daysBetween(due, today),
      });
    }
  }

  overdueFollowUps.sort((a, b) => b.overdueDays - a.overdueDays);
  staleProjects.sort((a, b) => b.idleDays - a.idleDays);
  nearDueNoTasks.sort((a, b) => a.daysLeft - b.daysLeft);
  overdueTasks.sort((a, b) => b.overdueDays - a.overdueDays);

  const counts = {
    overdueFollowUps: overdueFollowUps.length,
    staleProjects: staleProjects.length,
    nearDueNoTasks: nearDueNoTasks.length,
    overdueTasks: overdueTasks.length,
  };
  const total = counts.overdueFollowUps + counts.staleProjects + counts.nearDueNoTasks + counts.overdueTasks;

  return {
    today,
    staleDays,
    nearDueDays,
    total,
    counts,
    overdueFollowUps,
    staleProjects,
    nearDueNoTasks,
    overdueTasks,
  };
}

function slugifyFileName(text, fallback = 'item') {
  const cleaned = String(text || '')
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}

function latestDocuments(db) {
  try {
    return db.prepare(`
      SELECT project_id AS projectId, task_id AS taskId, version, markdown
      FROM document_versions
      WHERE (project_id, task_id, version) IN (
        SELECT project_id, task_id, MAX(version)
        FROM document_versions
        GROUP BY project_id, task_id
      )
      ORDER BY project_id ASC, task_id ASC
    `).all();
  } catch {
    return [];
  }
}

function sanitizeSettingsForExport(settings) {
  if (!isPlainObject(settings)) return {};
  const copy = JSON.parse(JSON.stringify(settings));
  // Strip any accidental credential-like keys if ever added
  for (const key of Object.keys(copy)) {
    if (/token|secret|password|key/i.test(key)) delete copy[key];
  }
  return copy;
}

export function buildExportBundle(stateStore, db, format = 'json') {
  const state = stateStore.get();
  const docs = latestDocuments(db);
  const exportedAt = new Date().toISOString();
  const safeState = {
    revision: state.revision,
    projects: state.projects,
    tasks: state.tasks,
    notes: state.notes,
    events: state.events,
    inbox: state.inbox,
    settings: sanitizeSettingsForExport(state.settings),
  };

  if (format === 'json') {
    return {
      schemaVersion: 1,
      format: 'json',
      exportedAt,
      revision: state.revision,
      counts: {
        projects: safeState.projects.length,
        tasks: safeState.tasks.length,
        notes: safeState.notes.length,
        events: safeState.events.length,
        inbox: safeState.inbox.length,
        documents: docs.length,
      },
      state: safeState,
      documents: docs,
    };
  }

  if (format !== 'markdown') {
    throw makeHttpError(400, 'format must be json or markdown');
  }

  const projectById = new Map(safeState.projects.map(p => [p.id, p]));
  const docMap = new Map(docs.map(d => [`${d.projectId}::${d.taskId || ''}`, d]));
  const files = [];

  const summaryLines = [
    `# 个人工作台导出归档`,
    ``,
    `- 导出时间：${exportedAt}`,
    `- 数据版本：v${state.revision}`,
    `- 项目数：${safeState.projects.length}｜任务数：${safeState.tasks.length}｜随手记：${safeState.notes.length}｜日程：${safeState.events.length}｜文档：${docs.length}`,
    ``,
    `## 项目一览`,
    ``,
    `| 编号 | 项目名称 | 类型 | 阶段 | 状态 | 风险 | 截止日期 |`,
    `| --- | --- | --- | --- | --- | --- | --- |`,
  ];

  for (const p of safeState.projects) {
    const num = p.num || p.number || '';
    summaryLines.push(
      `| ${num} | ${String(p.name || '').replace(/\|/g, '\\|')} | ${p.type || ''} | ${p.stage || ''} | ${p.status || 'active'} | ${p.risk || ''} | ${p.due || ''} |`
    );

    const pTasks = safeState.tasks.filter(t => taskProjectId(t) === p.id);
    const pNotes = safeState.notes.filter(n => n.projectId === p.id);
    const pDoc = docMap.get(`${p.id}::`);
    const pLines = [
      `# ${p.name || '未命名项目'}`,
      ``,
      `- ID：\`${p.id}\``,
      `- 客户：${p.client || '—'}`,
      `- 负责人：${p.owner || '—'}`,
      `- 类型 / 阶段：${p.type || '未分类'} / ${p.stage || '待确认'}`,
      `- 状态 / 优先级 / 风险：${p.status || 'active'} / ${p.priority || '中'} / ${p.risk || '低'}`,
      `- 截止 / 投标截止：${p.due || '—'} / ${p.bidDue || '—'}`,
      `- 等待事项：${p.waiting ? `是（${p.waitingFor || '等待中'}，跟进 ${p.followUp || '未设'}）` : '否'}`,
      ``,
      `## 当前进展`,
      ``,
      p.progress || '（暂无进展）',
      ``,
      `## 下一步计划`,
      ``,
      p.nextStep || '（暂无下一步）',
      ``,
      `## 子任务（${pTasks.length}）`,
      ``,
    ];
    if (!pTasks.length) {
      pLines.push('- （暂无子任务）');
    } else {
      for (const t of pTasks) {
        const mark = isTaskDone(t) ? 'x' : ' ';
        const meta = [
          t.priority ? `优先级:${t.priority}` : '',
          t.due ? `截止:${t.due}` : '',
          t.waiting ? `等待:${t.waitingFor || '是'}` : '',
        ].filter(Boolean).join(' · ');
        pLines.push(`- [${mark}] ${t.title || '未命名任务'}${meta ? `（${meta}）` : ''}`);
      }
    }
    if (pNotes.length) {
      pLines.push('', `## 关联随手记（${pNotes.length}）`, '');
      for (const n of pNotes) {
        pLines.push(`- [${n.category || '其他'}] ${n.text || ''}`);
      }
    }
    if (pDoc && pDoc.markdown) {
      pLines.push('', `## 项目文档（v${pDoc.version}）`, '', pDoc.markdown);
    }
    const prefix = num ? `${String(num).padStart(3, '0')}-` : '';
    files.push({
      path: `projects/${prefix}${slugifyFileName(p.name, p.id)}.md`,
      content: pLines.join('\n') + '\n',
    });
  }

  files.unshift({ path: 'README.md', content: summaryLines.join('\n') + '\n' });

  const taskLines = ['# 全部任务', ''];
  for (const t of safeState.tasks) {
    const pid = taskProjectId(t);
    const pName = pid && projectById.get(pid) ? projectById.get(pid).name : '未关联项目';
    taskLines.push(`- [${isTaskDone(t) ? 'x' : ' '}] ${t.title || '未命名任务'} · ${pName}${t.due ? ` · 截止 ${t.due}` : ''}${t.waiting ? ` · 等待 ${t.waitingFor || ''}` : ''}`);
  }
  files.push({ path: 'tasks.md', content: taskLines.join('\n') + '\n' });

  const noteLines = ['# 随手记', ''];
  for (const n of safeState.notes) {
    const pName = n.projectId && projectById.get(n.projectId) ? projectById.get(n.projectId).name : '全局';
    noteLines.push(`- [${n.category || '其他'} · ${pName} · ${toDateKeyAny(n.createdAt) || ''}] ${n.text || ''}`);
  }
  files.push({ path: 'notes.md', content: noteLines.join('\n') + '\n' });

  const eventLines = ['# 日程安排', ''];
  for (const ev of safeState.events) {
    eventLines.push(`- ${ev.date || ''} ${ev.start || '全天'}${ev.end ? `–${ev.end}` : ''} · ${ev.title || '未命名日程'}${ev.note ? `（${ev.note}）` : ''}`);
  }
  files.push({ path: 'events.md', content: eventLines.join('\n') + '\n' });

  for (const d of docs) {
    if (!d.markdown) continue;
    const rel = d.taskId
      ? `docs/${slugifyFileName(d.projectId, 'project')}/${slugifyFileName(d.taskId, 'task')}.md`
      : `docs/${slugifyFileName(d.projectId, 'project')}.md`;
    files.push({ path: rel, content: d.markdown });
  }

  const bundleMarkdown = files
    .map(f => `<!-- FILE: ${f.path} -->\n\n${f.content.trimEnd()}\n`)
    .join('\n---\n\n');

  return {
    schemaVersion: 1,
    format: 'markdown',
    exportedAt,
    revision: state.revision,
    fileCount: files.length,
    files,
    bundleMarkdown,
  };
}

export function parseCsv(text) {
  const input = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some(c => c.trim() !== '')) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    if (row.some(c => c.trim() !== '')) rows.push(row);
  }
  if (!rows.length) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map(cols => {
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = (cols[idx] ?? '').trim();
    });
    return obj;
  });
}

function makeImportId(prefix) {
  return `${prefix}_imp_${randomBytes(4).toString('hex')}`;
}

function normalizeImportedProject(raw, index, errors) {
  if (!isPlainObject(raw)) {
    errors.push({ entity: 'project', index, reason: '项目条目必须是对象' });
    return null;
  }
  const name = cleanString(raw.name || raw['项目名称'] || raw.title || '', 200);
  if (!name) {
    errors.push({ entity: 'project', index, reason: '缺少项目名称' });
    return null;
  }
  const rawType = cleanString(raw.type || raw['项目类型'] || raw['类型'] || '', 60);
  const type = rawType && BUSINESS_TYPES.includes(rawType) ? rawType : BUSINESS_TYPES[0];
  const validStages = stagesOf({ type });
  const rawStage = cleanString(raw.stage || raw['当前阶段'] || raw['阶段'] || '', 60);
  const stage = rawStage && validStages.includes(rawStage) ? rawStage : '';
  const priority = cleanString(raw.priority || raw['优先级'] || '中', 10);
  const risk = cleanString(raw.risk || raw['风险'] || '低', 10);
  const status = cleanString(raw.status || raw['状态'] || 'active', 20);
  const waitingVal = raw.waiting ?? raw['等待'] ?? raw['等待中'];
  const waiting = waitingVal === true || waitingVal === 'true' || waitingVal === '1' || waitingVal === '是';
  const now = new Date().toISOString();
  const project = {
    id: cleanString(raw.id || '', 120) || makeImportId('p'),
    name,
    client: cleanString(raw.client || raw['客户'] || '', 200),
    owner: cleanString(raw.owner || raw['负责人'] || '', 100),
    type,
    stage,
    priority: PRIORITY_VALUES.has(priority) ? priority : '中',
    risk: RISK_VALUES.has(risk) ? risk : '低',
    status: STATUS_VALUES.has(status) ? status : 'active',
    due: cleanDate(raw.due || raw['截止日期'] || ''),
    bidDue: cleanDate(raw.bidDue || raw['投标截止'] || ''),
    waiting,
    waitingFor: cleanString(raw.waitingFor || raw['等待对象'] || '', 200),
    followUp: cleanDate(raw.followUp || raw['跟进日期'] || ''),
    progress: cleanString(raw.progress || raw['进展描述'] || raw['进展'] || '', 2000),
    nextStep: cleanString(raw.nextStep || raw['下一步计划'] || raw['下一步'] || '', 1000),
    createdAt: cleanString(raw.createdAt || '', 40) || now,
    updatedAt: cleanString(raw.updatedAt || '', 40) || now,
  };
  if (isPlainObject(raw.aiScopePolicy)) {
    project.aiScopePolicy = {
      forbidCrossProject: Boolean(raw.aiScopePolicy.forbidCrossProject),
      excludeFromGlobalAi: Boolean(raw.aiScopePolicy.excludeFromGlobalAi),
    };
  }
  return project;
}

function normalizeImportedTask(raw, index, projectMapByName, errors) {
  if (!isPlainObject(raw)) {
    errors.push({ entity: 'task', index, reason: '任务条目必须是对象' });
    return null;
  }
  const title = cleanString(raw.title || raw['任务标题'] || raw['标题'] || '', 240);
  if (!title) {
    errors.push({ entity: 'task', index, reason: '缺少任务标题' });
    return null;
  }
  let projectId = cleanString(raw.projectId || raw.pid || '', 120);
  if (!projectId) {
    const pName = cleanString(raw.projectName || raw['所属项目'] || raw['项目名称'] || '', 200).toLowerCase();
    if (pName && projectMapByName.has(pName)) projectId = projectMapByName.get(pName);
  }
  const rawStatus = cleanString(raw.status || raw['状态'] || (raw.done ? 'done' : 'todo'), 20);
  const status = TASK_STATUS_VALUES.has(rawStatus) ? rawStatus : 'todo';
  const priority = cleanString(raw.priority || raw['优先级'] || '中', 10);
  const waitingVal = raw.waiting ?? raw['等待'] ?? raw['等待中'];
  const waiting = waitingVal === true || waitingVal === 'true' || waitingVal === '1' || waitingVal === '是';
  const now = new Date().toISOString();
  return {
    id: cleanString(raw.id || '', 120) || makeImportId('t'),
    projectId,
    title,
    module: cleanString(raw.module || raw['模块'] || '', 100),
    priority: PRIORITY_VALUES.has(priority) ? priority : '中',
    status,
    done: status === 'done',
    due: cleanDate(raw.due || raw.dueDate || raw['截止日期'] || ''),
    waiting,
    waitingFor: cleanString(raw.waitingFor || raw['等待对象'] || '', 200),
    followUp: cleanDate(raw.followUp || raw.followUpDate || raw['跟进日期'] || ''),
    scheduledDate: cleanDate(raw.scheduledDate || raw['安排日期'] || ''),
    scheduledStart: cleanString(raw.scheduledStart || '', 10),
    scheduledEnd: cleanString(raw.scheduledEnd || '', 10),
    createdAt: cleanString(raw.createdAt || '', 40) || now,
    updatedAt: cleanString(raw.updatedAt || '', 40) || now,
  };
}

function normalizeImportedNote(raw, index, errors) {
  if (!isPlainObject(raw)) {
    errors.push({ entity: 'note', index, reason: '随手记条目必须是对象' });
    return null;
  }
  const text = cleanString(raw.text || raw.content || raw['内容'] || '', 4000);
  if (!text) {
    errors.push({ entity: 'note', index, reason: '缺少随手记内容' });
    return null;
  }
  const cat = cleanString(raw.category || raw['类型'] || '其他', 30);
  return {
    id: cleanString(raw.id || '', 120) || makeImportId('n'),
    projectId: cleanString(raw.projectId || '', 120),
    category: NOTE_CATEGORIES.has(cat) ? cat : '其他',
    text,
    createdAt: cleanString(raw.createdAt || '', 40) || new Date().toISOString(),
  };
}

function normalizeImportedEvent(raw, index, errors) {
  if (!isPlainObject(raw)) {
    errors.push({ entity: 'event', index, reason: '日程条目必须是对象' });
    return null;
  }
  const title = cleanString(raw.title || raw['标题'] || '', 200);
  const date = cleanDate(raw.date || raw['日期'] || '');
  if (!title || !date) {
    errors.push({ entity: 'event', index, reason: '日程需要标题与有效日期' });
    return null;
  }
  return {
    id: cleanString(raw.id || '', 120) || makeImportId('e'),
    title,
    date,
    start: cleanString(raw.start || '', 10),
    end: cleanString(raw.end || '', 10),
    projectId: cleanString(raw.projectId || '', 120),
    note: cleanString(raw.note || '', 600),
  };
}

export function previewImport(stateStore, body) {
  if (!isPlainObject(body)) throw makeHttpError(400, 'request body must be an object');
  const format = cleanString(body.format || 'json', 20).toLowerCase();
  const current = stateStore.get();
  const errors = [];

  let rawProjects = [];
  let rawTasks = [];
  let rawNotes = [];
  let rawEvents = [];
  let rawDocs = [];

  if (format === 'json') {
    let parsed = body.payload;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch { throw makeHttpError(400, 'JSON 内容无法解析'); }
    }
    if (!isPlainObject(parsed)) throw makeHttpError(400, 'JSON 导入数据必须是对象');
    const source = isPlainObject(parsed.state) ? parsed.state : parsed;
    rawProjects = Array.isArray(source.projects) ? source.projects : [];
    rawTasks = Array.isArray(source.tasks) ? source.tasks : [];
    rawNotes = Array.isArray(source.notes) ? source.notes : [];
    rawEvents = Array.isArray(source.events) ? source.events : [];
    rawDocs = Array.isArray(parsed.documents) ? parsed.documents : [];
  } else if (format === 'csv') {
    const kind = cleanString(body.kind || 'projects', 20).toLowerCase();
    if (kind !== 'projects' && kind !== 'tasks') {
      throw makeHttpError(400, 'CSV 导入仅支持 projects 或 tasks');
    }
    const rows = parseCsv(body.text || body.payload || '');
    if (!rows.length) throw makeHttpError(400, 'CSV 内容为空或缺少数据行');
    if (kind === 'projects') rawProjects = rows;
    else rawTasks = rows;
  } else {
    throw makeHttpError(400, 'format 仅支持 json 或 csv');
  }

  const existingProjectById = new Map(current.projects.map(p => [p.id, p]));
  const existingProjectByName = new Map(
    current.projects.filter(p => p?.name).map(p => [String(p.name).trim().toLowerCase(), p])
  );
  const existingTaskById = new Map(current.tasks.map(t => [t.id, t]));
  const existingNoteById = new Map(current.notes.map(n => [n.id, n]));
  const existingEventById = new Map(current.events.map(e => [e.id, e]));

  const projectMapByName = new Map();
  for (const [k, p] of existingProjectByName.entries()) projectMapByName.set(k, p.id);

  const projects = [];
  const conflicts = [];
  for (let i = 0; i < rawProjects.length; i += 1) {
    const p = normalizeImportedProject(rawProjects[i], i, errors);
    if (!p) continue;
    const byId = existingProjectById.get(p.id);
    const byName = existingProjectByName.get(p.name.toLowerCase());
    const match = byId || byName || null;
    if (match) {
      p.id = match.id;
      conflicts.push({ entity: 'project', id: match.id, label: p.name, reason: byId ? '同 ID 已存在' : '同名项目已存在' });
    }
    projectMapByName.set(p.name.toLowerCase(), p.id);
    projects.push({ item: p, conflict: Boolean(match) });
  }

  const tasks = [];
  for (let i = 0; i < rawTasks.length; i += 1) {
    const t = normalizeImportedTask(rawTasks[i], i, projectMapByName, errors);
    if (!t) continue;
    const conflict = existingTaskById.has(t.id);
    if (conflict) conflicts.push({ entity: 'task', id: t.id, label: t.title, reason: '同 ID 任务已存在' });
    tasks.push({ item: t, conflict });
  }

  const notes = [];
  for (let i = 0; i < rawNotes.length; i += 1) {
    const n = normalizeImportedNote(rawNotes[i], i, errors);
    if (!n) continue;
    const conflict = existingNoteById.has(n.id);
    if (conflict) conflicts.push({ entity: 'note', id: n.id, label: n.text.slice(0, 40), reason: '同 ID 随手记已存在' });
    notes.push({ item: n, conflict });
  }

  const events = [];
  for (let i = 0; i < rawEvents.length; i += 1) {
    const ev = normalizeImportedEvent(rawEvents[i], i, errors);
    if (!ev) continue;
    const conflict = existingEventById.has(ev.id);
    if (conflict) conflicts.push({ entity: 'event', id: ev.id, label: ev.title, reason: '同 ID 日程已存在' });
    events.push({ item: ev, conflict });
  }

  const documents = [];
  for (let i = 0; i < rawDocs.length; i += 1) {
    const d = rawDocs[i];
    if (!isPlainObject(d) || typeof d.projectId !== 'string' || !d.projectId || typeof d.markdown !== 'string') {
      errors.push({ entity: 'document', index: i, reason: '文档需要 projectId 与 markdown 字符串' });
      continue;
    }
    documents.push({
      projectId: cleanString(d.projectId, 120),
      taskId: cleanString(d.taskId || '', 120),
      markdown: d.markdown,
    });
  }

  const countNew = list => list.filter(x => !x.conflict).length;
  const countConflict = list => list.filter(x => x.conflict).length;

  return {
    ok: true,
    revision: current.revision,
    summary: {
      projects: { add: countNew(projects), conflict: countConflict(projects) },
      tasks: { add: countNew(tasks), conflict: countConflict(tasks) },
      notes: { add: countNew(notes), conflict: countConflict(notes) },
      events: { add: countNew(events), conflict: countConflict(events) },
      documents: documents.length,
      errorCount: errors.length,
    },
    conflicts: conflicts.slice(0, 50),
    errors: errors.slice(0, 50),
    sample: {
      projects: projects.slice(0, 5).map(x => ({ id: x.item.id, name: x.item.name, type: x.item.type, stage: x.item.stage, conflict: x.conflict })),
      tasks: tasks.slice(0, 5).map(x => ({ id: x.item.id, title: x.item.title, due: x.item.due, conflict: x.conflict })),
    },
    _parsed: { projects, tasks, notes, events, documents },
  };
}

export function applyImport(stateStore, documentsStore, body) {
  const strategy = body?.strategy === 'overwrite' ? 'overwrite' : 'skip';
  const preview = previewImport(stateStore, body);
  const current = stateStore.get();
  const baseRevision = Number.isSafeInteger(body.baseRevision) ? body.baseRevision : current.revision;
  if (baseRevision !== current.revision) {
    throw makeHttpError(409, `State revision conflict: expected ${baseRevision}, current is ${current.revision}`, 'conflict');
  }

  const next = JSON.parse(JSON.stringify(current));
  const counts = { projects: 0, tasks: 0, notes: 0, events: 0, documents: 0, skipped: 0 };

  let nextNum = Math.max(
    Number(next.settings?.nextProjectNumber) || 1,
    ...next.projects.map(p => (Number(p?.num) || Number(p?.number) || 0) + 1)
  );

  for (const entry of preview._parsed.projects) {
    const idx = next.projects.findIndex(p => p && p.id === entry.item.id);
    if (idx !== -1) {
      if (strategy === 'overwrite') {
        next.projects[idx] = { ...next.projects[idx], ...entry.item, num: next.projects[idx].num || next.projects[idx].number };
        counts.projects += 1;
      } else {
        counts.skipped += 1;
      }
    } else {
      entry.item.num = nextNum++;
      next.projects.push(entry.item);
      counts.projects += 1;
    }
  }
  next.settings = isPlainObject(next.settings) ? next.settings : {};
  next.settings.nextProjectNumber = nextNum;

  const validProjectIds = new Set(next.projects.map(p => p.id));

  for (const entry of preview._parsed.tasks) {
    if (entry.item.projectId && !validProjectIds.has(entry.item.projectId)) {
      entry.item.projectId = '';
    }
    const idx = next.tasks.findIndex(t => t && t.id === entry.item.id);
    if (idx !== -1) {
      if (strategy === 'overwrite') {
        next.tasks[idx] = { ...next.tasks[idx], ...entry.item };
        counts.tasks += 1;
      } else {
        counts.skipped += 1;
      }
    } else {
      next.tasks.push(entry.item);
      counts.tasks += 1;
    }
  }

  for (const entry of preview._parsed.notes) {
    if (entry.item.projectId && !validProjectIds.has(entry.item.projectId)) {
      entry.item.projectId = '';
    }
    const idx = next.notes.findIndex(n => n && n.id === entry.item.id);
    if (idx !== -1) {
      if (strategy === 'overwrite') {
        next.notes[idx] = { ...next.notes[idx], ...entry.item };
        counts.notes += 1;
      } else {
        counts.skipped += 1;
      }
    } else {
      next.notes.push(entry.item);
      counts.notes += 1;
    }
  }

  for (const entry of preview._parsed.events) {
    if (entry.item.projectId && !validProjectIds.has(entry.item.projectId)) {
      entry.item.projectId = '';
    }
    const idx = next.events.findIndex(e => e && e.id === entry.item.id);
    if (idx !== -1) {
      if (strategy === 'overwrite') {
        next.events[idx] = { ...next.events[idx], ...entry.item };
        counts.events += 1;
      } else {
        counts.skipped += 1;
      }
    } else {
      next.events.push(entry.item);
      counts.events += 1;
    }
  }

  const saved = stateStore.save(baseRevision, next);
  const taskOwnerMap = new Map(saved.tasks.map(t => [t.id, taskProjectId(t)]));

  for (const doc of preview._parsed.documents) {
    if (!validProjectIds.has(doc.projectId)) continue;
    if (doc.taskId && taskOwnerMap.get(doc.taskId) !== doc.projectId) continue;
    const existingDoc = documentsStore.get(doc.projectId, doc.taskId);
    if (existingDoc.version > 0 && strategy !== 'overwrite') {
      counts.skipped += 1;
      continue;
    }
    if (existingDoc.markdown === doc.markdown && existingDoc.version > 0) {
      counts.skipped += 1;
      continue;
    }
    documentsStore.save(doc.projectId, doc.taskId, doc.markdown, existingDoc.version);
    counts.documents += 1;
  }

  return {
    ok: true,
    revision: saved.revision,
    imported: counts,
    errors: preview.errors,
  };
}

export function createAgentService({ db, stateStore, documents, env = process.env }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token_hash TEXT NOT NULL DEFAULT '',
      token_prefix TEXT NOT NULL DEFAULT '',
      direct_write_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      mode TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      ok INTEGER NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  function readConfigRow() {
    const row = db.prepare('SELECT token_hash, token_prefix, direct_write_enabled, updated_at FROM agent_config WHERE id = 1').get();
    if (!row) {
      return { tokenHash: '', tokenPrefix: '', directWriteEnabled: false, updatedAt: '' };
    }
    return {
      tokenHash: String(row.token_hash || ''),
      tokenPrefix: String(row.token_prefix || ''),
      directWriteEnabled: Number(row.direct_write_enabled) === 1,
      updatedAt: String(row.updated_at || ''),
    };
  }

  function writeConfigRow({ tokenHash, tokenPrefix, directWriteEnabled }) {
    const updatedAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO agent_config (id, token_hash, token_prefix, direct_write_enabled, updated_at)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        token_hash = excluded.token_hash,
        token_prefix = excluded.token_prefix,
        direct_write_enabled = excluded.direct_write_enabled,
        updated_at = excluded.updated_at
    `).run(tokenHash, tokenPrefix, directWriteEnabled ? 1 : 0, updatedAt);
    return readConfigRow();
  }

  function logAudit({ actor = 'agent-cli', action, mode = 'propose', target = '', ok = true, detail = '' }) {
    try {
      db.prepare(`
        INSERT INTO agent_audit_log (actor, action, mode, target, ok, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        cleanString(actor, 80) || 'agent-cli',
        cleanString(action, 80),
        cleanString(mode, 32),
        cleanString(target, 160),
        ok ? 1 : 0,
        cleanString(detail, 400),
        new Date().toISOString()
      );
      db.prepare('DELETE FROM agent_audit_log WHERE id NOT IN (SELECT id FROM agent_audit_log ORDER BY id DESC LIMIT 200)').run();
    } catch { /* non-fatal */ }
  }

  function recentAudit(limit = 10) {
    return db.prepare(`
      SELECT id, actor, action, mode, target, ok, detail, created_at AS createdAt
      FROM agent_audit_log
      ORDER BY id DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(50, limit))).map(row => ({
      id: Number(row.id),
      actor: row.actor,
      action: row.action,
      mode: row.mode,
      target: row.target,
      ok: Number(row.ok) === 1,
      detail: row.detail,
      createdAt: row.createdAt,
    }));
  }

  function getSettingsView() {
    const cfg = readConfigRow();
    const envConfigured = Boolean(typeof env.WB_AGENT_API_TOKEN === 'string' && env.WB_AGENT_API_TOKEN.trim().length >= 16);
    return {
      hasToken: Boolean(cfg.tokenHash) || envConfigured,
      tokenSource: cfg.tokenHash ? 'web' : envConfigured ? 'env' : 'none',
      tokenPrefix: cfg.tokenHash ? cfg.tokenPrefix : envConfigured ? 'env' : '',
      directWriteEnabled: cfg.directWriteEnabled,
      updatedAt: cfg.updatedAt,
      recentAudit: recentAudit(8),
    };
  }

  function rotateToken() {
    const cfg = readConfigRow();
    const plaintext = `wba_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(plaintext);
    const tokenPrefix = `${plaintext.slice(0, 10)}…${plaintext.slice(-4)}`;
    writeConfigRow({ tokenHash, tokenPrefix, directWriteEnabled: cfg.directWriteEnabled });
    logAudit({ actor: 'web-user', action: 'rotate_token', mode: 'settings', ok: true, detail: tokenPrefix });
    return {
      token: plaintext,
      ...getSettingsView(),
    };
  }

  function revokeToken() {
    const cfg = readConfigRow();
    writeConfigRow({ tokenHash: '', tokenPrefix: '', directWriteEnabled: cfg.directWriteEnabled });
    logAudit({ actor: 'web-user', action: 'revoke_token', mode: 'settings', ok: true });
    return getSettingsView();
  }

  function setDirectWrite(enabled) {
    const cfg = readConfigRow();
    writeConfigRow({
      tokenHash: cfg.tokenHash,
      tokenPrefix: cfg.tokenPrefix,
      directWriteEnabled: Boolean(enabled),
    });
    logAudit({
      actor: 'web-user',
      action: 'toggle_direct_write',
      mode: 'settings',
      ok: true,
      detail: enabled ? 'enabled' : 'disabled',
    });
    return getSettingsView();
  }

  function verifyBearer(request) {
    const header = request?.headers?.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    const raw = header.slice(7).trim();
    if (!raw || raw.length > 512) return false;
    const candidate = Buffer.from(sha256Hex(raw), 'hex');

    const cfg = readConfigRow();
    if (cfg.tokenHash) {
      const stored = Buffer.from(cfg.tokenHash, 'hex');
      if (stored.length === candidate.length && timingSafeEqual(candidate, stored)) return true;
    }
    const envToken = typeof env.WB_AGENT_API_TOKEN === 'string' ? env.WB_AGENT_API_TOKEN.trim() : '';
    if (envToken && envToken.length >= 16) {
      const envHash = Buffer.from(sha256Hex(envToken), 'hex');
      if (envHash.length === candidate.length && timingSafeEqual(candidate, envHash)) return true;
    }
    return false;
  }

  function applyDirectMutation(body) {
    const cfg = readConfigRow();
    const actor = cleanString(body?.actor || 'agent-cli', 80) || 'agent-cli';
    const dryRun = body?.dryRun === true;
    if (!cfg.directWriteEnabled) {
      logAudit({ actor, action: cleanString(body?.op || 'apply', 60), mode: 'direct', ok: false, detail: 'direct_write_disabled' });
      throw makeHttpError(403, '受信任 Agent 直写未开启，请先改用 wb propose 进入建议收件箱，或在设置页开启直写开关', 'direct_write_disabled');
    }
    if (!isPlainObject(body)) throw makeHttpError(400, 'request body must be an object');
    const op = cleanString(body.op || '', 60);
    const data = isPlainObject(body.data) ? body.data : {};
    const current = stateStore.get();
    const baseRevision = Number.isSafeInteger(body.baseRevision) ? body.baseRevision : current.revision;
    if (baseRevision !== current.revision) {
      throw makeHttpError(409, `State revision conflict: expected ${baseRevision}, current is ${current.revision}`, 'conflict');
    }

    const draft = JSON.parse(JSON.stringify(current));
    const now = new Date().toISOString();
    let resultItem = null;
    let targetLabel = '';

    if (op === 'create_project') {
      const errors = [];
      const proj = normalizeImportedProject(data, 0, errors);
      if (!proj) throw makeHttpError(400, errors[0]?.reason || 'invalid project');
      const nextNum = Math.max(
        Number(draft.settings?.nextProjectNumber) || 1,
        ...draft.projects.map(p => (Number(p?.num) || Number(p?.number) || 0) + 1)
      );
      proj.num = nextNum;
      draft.settings = isPlainObject(draft.settings) ? draft.settings : {};
      draft.settings.nextProjectNumber = nextNum + 1;
      draft.projects.push(proj);
      resultItem = proj;
      targetLabel = proj.id;
    } else if (op === 'update_project') {
      const id = cleanString(data.id || body.projectId || '', 120);
      const idx = draft.projects.findIndex(p => p && p.id === id);
      if (idx === -1) throw makeHttpError(404, 'project not found', 'not_found');
      const existing = draft.projects[idx];
      const next = { ...existing, updatedAt: now };
      for (const field of ['name', 'client', 'owner', 'type', 'stage', 'priority', 'risk', 'status', 'due', 'bidDue', 'waitingFor', 'followUp', 'progress', 'nextStep']) {
        if (typeof data[field] === 'string') next[field] = cleanString(data[field], 2000);
      }
      if (typeof data.waiting === 'boolean') next.waiting = data.waiting;
      if (isPlainObject(data.aiScopePolicy)) {
        next.aiScopePolicy = {
          forbidCrossProject: Boolean(data.aiScopePolicy.forbidCrossProject),
          excludeFromGlobalAi: Boolean(data.aiScopePolicy.excludeFromGlobalAi),
        };
      }
      validateStages([next]);
      draft.projects[idx] = next;
      resultItem = next;
      targetLabel = id;
    } else if (op === 'create_task') {
      const errors = [];
      const map = new Map(draft.projects.filter(p => p?.name).map(p => [p.name.trim().toLowerCase(), p.id]));
      const task = normalizeImportedTask(data, 0, map, errors);
      if (!task) throw makeHttpError(400, errors[0]?.reason || 'invalid task');
      if (task.projectId && !draft.projects.some(p => p.id === task.projectId)) {
        throw makeHttpError(400, 'project does not exist');
      }
      draft.tasks.push(task);
      resultItem = task;
      targetLabel = task.id;
    } else if (op === 'update_task') {
      const id = cleanString(data.id || body.taskId || '', 120);
      const idx = draft.tasks.findIndex(t => t && t.id === id);
      if (idx === -1) throw makeHttpError(404, 'task not found', 'not_found');
      const next = { ...draft.tasks[idx], updatedAt: now };
      for (const field of ['title', 'module', 'priority', 'status', 'due', 'waitingFor', 'followUp', 'scheduledDate', 'scheduledStart', 'scheduledEnd']) {
        if (typeof data[field] === 'string') next[field] = cleanString(data[field], 400);
      }
      if (typeof data.waiting === 'boolean') next.waiting = data.waiting;
      if (typeof data.done === 'boolean') {
        next.done = data.done;
        next.status = data.done ? 'done' : (next.status === 'done' ? 'todo' : next.status);
      } else if (typeof data.status === 'string' && TASK_STATUS_VALUES.has(data.status)) {
        next.done = data.status === 'done';
      }
      if (next.done && !next.completedAt) next.completedAt = now;
      draft.tasks[idx] = next;
      resultItem = next;
      targetLabel = id;
    } else if (op === 'create_note') {
      const errors = [];
      const note = normalizeImportedNote(data, 0, errors);
      if (!note) throw makeHttpError(400, errors[0]?.reason || 'invalid note');
      draft.notes.push(note);
      resultItem = note;
      targetLabel = note.id;
    } else if (op === 'create_event') {
      const errors = [];
      const ev = normalizeImportedEvent(data, 0, errors);
      if (!ev) throw makeHttpError(400, errors[0]?.reason || 'invalid event');
      draft.events.push(ev);
      resultItem = ev;
      targetLabel = ev.id;
    } else {
      throw makeHttpError(400, 'unsupported op; expected create_project|update_project|create_task|update_task|create_note|create_event');
    }

    if (dryRun) {
      return { ok: true, dryRun: true, op, revision: current.revision, result: resultItem };
    }

    const saved = stateStore.save(baseRevision, draft);
    logAudit({ actor, action: op, mode: 'direct', target: targetLabel, ok: true });
    return { ok: true, dryRun: false, op, revision: saved.revision, result: resultItem };
  }

  function getSchema() {
    return {
      version: '2.2.0',
      projectTypes: BUSINESS_TYPES,
      stageFlows: FLOWS,
      suggestionTypes: ['create_task', 'create_project', 'project_progress', 'create_event', 'create_note', 'decompose_tasks', 'top3', 'weekly_report'],
      directWriteOps: ['create_project', 'update_project', 'create_task', 'update_task', 'create_note', 'create_event'],
      endpoints: [
        'GET /api/agent/status',
        'GET /api/agent/schema',
        'GET /api/agent/today',
        'GET /api/agent/stale',
        'GET /api/agent/projects',
        'GET /api/agent/tasks',
        'GET /api/agent/inbox',
        'POST /api/agent/propose',
        'POST /api/agent/apply',
        'GET /api/agent/doc',
        'POST /api/agent/doc',
        'GET /api/agent/export',
        'POST /api/agent/import',
      ],
    };
  }

  return {
    getSettingsView,
    rotateToken,
    revokeToken,
    setDirectWrite,
    verifyBearer,
    logAudit,
    applyDirectMutation,
    getSchema,
    isDirectWriteEnabled: () => readConfigRow().directWriteEnabled,
  };
}
