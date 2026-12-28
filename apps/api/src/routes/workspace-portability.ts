import type { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { can, type Actor } from '@workbench/shared';
import type { AuthEnv } from '../auth/middleware.js';
import { nowIso } from '../db/client.js';
import {
  DomainError,
  listVisibleEventsInRange,
  listVisibleProjects,
  listVisibleTasks,
  type DbEventRow,
  type DbProjectRow,
  type DbTaskRow,
} from '../db/repositories.js';
import {
  getVisibleNotes,
  isPlainObject,
  todayYmd,
  truncateText,
  type DbNoteFullRow,
  type WorkspaceRoutesOptions,
} from './workspace-shared.js';

// ---------------------------------------------------------------------------
// Portability: Markdown export + JSON/CSV import preview & apply helpers
// ---------------------------------------------------------------------------

class ImportParseError extends Error {}

interface ImportProjectItem {
  id?: string;
  name: string;
  client: string;
  type: string;
  stage: string;
  status: string;
  priority: string;
  risk: string;
  progressSummary: string;
  nextStep: string;
  dueDate: string;
  aiScopePolicy?: 'normal' | 'isolated';
  modules: string[];
  visibility?: 'private' | 'shared';
}

interface ImportTaskItem {
  id?: string;
  projectRef: string;
  title: string;
  module: string;
  status: string;
  priority: string;
  dueDate: string;
  followUpDate: string;
  waitingFor: string;
  scheduledDate: string;
  scheduledStart: string;
  scheduledEnd: string;
  pinnedTop3Date: string;
  note: string;
}

interface ImportEventItem {
  id?: string;
  projectRef: string;
  title: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
  category: string;
  location: string;
  meetingUrl: string;
  rrule: string;
  note: string;
}

interface ImportNoteItem {
  id?: string;
  projectRef: string;
  category: string;
  content: string;
  pinned: boolean;
}

interface ParsedImportData {
  projects: ImportProjectItem[];
  tasks: ImportTaskItem[];
  events: ImportEventItem[];
  notes: ImportNoteItem[];
  errors: number;
}

interface ImportLookupEntry {
  id: string;
  labelKey: string;
}

interface ImportLookup {
  projectById: Map<string, ImportLookupEntry>;
  projectByName: Map<string, ImportLookupEntry>;
  taskById: Map<string, ImportLookupEntry>;
  taskByTitle: Map<string, ImportLookupEntry>;
  eventById: Map<string, ImportLookupEntry>;
  eventByTitle: Map<string, ImportLookupEntry>;
  noteById: Map<string, ImportLookupEntry>;
  noteByContent: Map<string, ImportLookupEntry>;
}

function importField(obj: Record<string, unknown>, keys: string[], fallback = ''): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return fallback;
}

function importOptionalId(obj: Record<string, unknown>): string | undefined {
  const raw = importField(obj, ['id', 'ID']);
  return raw ? raw.slice(0, 120) : undefined;
}

function importBool(obj: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    if (!(key in obj)) continue;
    const val = obj[key];
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') {
      const s = val.trim().toLowerCase();
      if (['true', '1', 'yes', 'y', '是', '已完成', '完成'].includes(s)) return true;
      if (['false', '0', 'no', 'n', '否', ''].includes(s)) return false;
    }
  }
  return undefined;
}

function normalizeImportProject(
  raw: unknown,
  counter: { errors: number }
): ImportProjectItem | null {
  if (!isPlainObject(raw)) {
    counter.errors += 1;
    return null;
  }
  const name = importField(raw, ['name', '名称', '项目名称', 'projectName']);
  if (!name) {
    counter.errors += 1;
    return null;
  }
  const hasAiScopeInput =
    Object.prototype.hasOwnProperty.call(raw, 'aiScopePolicy') ||
    Object.prototype.hasOwnProperty.call(raw, 'ai_scope_policy') ||
    Object.prototype.hasOwnProperty.call(raw, 'excludeFromGlobalAi');
  const aiRaw = raw.aiScopePolicy ?? raw.ai_scope_policy;
  const aiScopePolicy: 'normal' | 'isolated' | undefined = hasAiScopeInput
    ? aiRaw === 'isolated' ||
      raw.excludeFromGlobalAi === true ||
      (isPlainObject(aiRaw) &&
        (aiRaw.excludeFromGlobalAi === true || aiRaw.forbidCrossProject === true))
      ? 'isolated'
      : 'normal'
    : undefined;
  const modulesRaw = raw.modules;
  const modules = Array.isArray(modulesRaw)
    ? modulesRaw
        .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
        .map((m) => m.trim())
    : [];
  const item: ImportProjectItem = {
    name,
    client: importField(raw, ['client', '客户', '客户名称']),
    type: importField(raw, ['type', '项目类型', 'category', '分类'], '通用项目'),
    stage: importField(raw, ['stage', '阶段'], '进行中'),
    status: importField(raw, ['status', '状态'], 'active'),
    priority: importField(raw, ['priority', '优先级'], '中'),
    risk: importField(raw, ['risk', '风险'], '低'),
    progressSummary: importField(
      raw,
      ['progressSummary', 'progress_summary', 'progress', 'progressText', '进展', '进度'],
      ''
    ),
    nextStep: importField(raw, ['nextStep', 'next_step', '下一步'], ''),
    dueDate: importField(raw, ['dueDate', 'due_date', 'due', 'bidDue', '截止日期'], ''),
    ...(aiScopePolicy ? { aiScopePolicy } : {}),
    modules,
  };
  const id = importOptionalId(raw);
  if (id) item.id = id;
  const visibility = raw.visibility;
  if (visibility === 'private' || visibility === 'shared') item.visibility = visibility;
  return item;
}

function normalizeImportTask(raw: unknown, counter: { errors: number }): ImportTaskItem | null {
  if (!isPlainObject(raw)) {
    counter.errors += 1;
    return null;
  }
  const title = importField(raw, ['title', '标题', '任务', '任务标题', '名称']);
  if (!title) {
    counter.errors += 1;
    return null;
  }
  const done = importBool(raw, ['done', 'completed', '已完成', '完成']);
  const waiting = importBool(raw, ['waiting', '等待中']);
  const statusRaw = importField(raw, ['status', '状态'], '');
  const status =
    done === true ? 'done' : statusRaw || (waiting === true ? 'waiting' : 'todo');
  const item: ImportTaskItem = {
    projectRef: importField(raw, [
      'projectId',
      'project_id',
      'projectRef',
      'projectName',
      'project_name',
      'project',
      '所属项目',
      '项目',
    ]),
    title,
    module: importField(raw, ['module', '模块', 'category', '分类'], ''),
    status,
    priority: importField(raw, ['priority', '优先级'], '中'),
    dueDate: importField(raw, ['dueDate', 'due_date', 'due', '截止日期'], ''),
    followUpDate: importField(
      raw,
      ['followUpDate', 'follow_up_date', 'followUp', 'followup', '跟进日期'],
      ''
    ),
    waitingFor: importField(raw, ['waitingFor', 'waiting_for', '等待对象', '等待人'], ''),
    scheduledDate: importField(raw, ['scheduledDate', 'scheduled_date', '排期日期'], ''),
    scheduledStart: importField(raw, ['scheduledStart', 'scheduled_start', '开始时间'], ''),
    scheduledEnd: importField(raw, ['scheduledEnd', 'scheduled_end', '结束时间'], ''),
    pinnedTop3Date: importField(raw, ['pinnedTop3Date', 'pinned_top3_date'], ''),
    note: importField(raw, ['note', '备注', '说明', 'notes'], ''),
  };
  const id = importOptionalId(raw);
  if (id) item.id = id;
  return item;
}

function normalizeImportEvent(raw: unknown, counter: { errors: number }): ImportEventItem | null {
  if (!isPlainObject(raw)) {
    counter.errors += 1;
    return null;
  }
  const title = importField(raw, ['title', '标题', '名称']);
  const startDate = importField(raw, ['startDate', 'start_date', 'date', '开始日期']).slice(0, 10);
  if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    counter.errors += 1;
    return null;
  }
  const endRaw = importField(raw, ['endDate', 'end_date', '结束日期'], startDate).slice(0, 10);
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(endRaw) ? endRaw : startDate;
  const allDay = importBool(raw, ['allDay', 'all_day', '全天']) ?? false;
  const item: ImportEventItem = {
    projectRef: importField(raw, [
      'projectId',
      'project_id',
      'projectRef',
      'projectName',
      'project_name',
      'project',
      '所属项目',
      '项目',
    ]),
    title,
    startDate,
    endDate,
    startTime: importField(raw, ['startTime', 'start_time', '开始时间'], ''),
    endTime: importField(raw, ['endTime', 'end_time', '结束时间'], ''),
    allDay,
    category: importField(raw, ['category', '分类'], 'work'),
    location: importField(raw, ['location', '地点'], ''),
    meetingUrl: importField(raw, ['meetingUrl', 'meeting_url'], ''),
    rrule: importField(raw, ['rrule'], ''),
    note: importField(raw, ['note', '备注', '说明'], ''),
  };
  const id = importOptionalId(raw);
  if (id) item.id = id;
  return item;
}

function normalizeImportNote(raw: unknown, counter: { errors: number }): ImportNoteItem | null {
  if (!isPlainObject(raw)) {
    counter.errors += 1;
    return null;
  }
  const content = importField(raw, ['content', 'text', 'note', '正文', '内容', '笔记内容']);
  if (!content) {
    counter.errors += 1;
    return null;
  }
  const item: ImportNoteItem = {
    projectRef: importField(raw, [
      'projectId',
      'project_id',
      'projectRef',
      'projectName',
      'project_name',
      'project',
      '所属项目',
      '项目',
    ]),
    category: importField(raw, ['category', '分类'], '其他'),
    content,
    pinned: importBool(raw, ['pinned', '置顶']) ?? false,
  };
  const id = importOptionalId(raw);
  if (id) item.id = id;
  return item;
}

function parseJsonImportRaw(rawText: string): ParsedImportData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw new ImportParseError('JSON 文本解析失败，请检查格式');
  }
  if (!isPlainObject(parsed)) {
    throw new ImportParseError('JSON 顶层必须是包含 projects/tasks/events/notes 的对象');
  }

  const source = isPlainObject(parsed.state) ? parsed.state : parsed;
  const arrays: Record<'projects' | 'tasks' | 'events' | 'notes', unknown[]> = {
    projects: [],
    tasks: [],
    events: [],
    notes: [],
  };
  for (const key of ['projects', 'tasks', 'events', 'notes'] as const) {
    const val = source[key];
    if (val === undefined || val === null) continue;
    if (!Array.isArray(val)) {
      throw new ImportParseError(`字段 ${key} 必须是数组`);
    }
    arrays[key] = val;
  }

  const result: ParsedImportData = {
    projects: [],
    tasks: [],
    events: [],
    notes: [],
    errors: 0,
  };
  const counter = { errors: 0 };
  for (const raw of arrays.projects) {
    const item = normalizeImportProject(raw, counter);
    if (item) result.projects.push(item);
  }
  for (const raw of arrays.tasks) {
    const item = normalizeImportTask(raw, counter);
    if (item) result.tasks.push(item);
  }
  for (const raw of arrays.events) {
    const item = normalizeImportEvent(raw, counter);
    if (item) result.events.push(item);
  }
  for (const raw of arrays.notes) {
    const item = normalizeImportNote(raw, counter);
    if (item) result.notes.push(item);
  }
  result.errors = counter.errors;
  return result;
}

function parseCsvRows(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

function normalizeCsvHeader(raw: string): string {
  return raw.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

const CSV_HEADER_CANONICAL: Record<string, string> = {
  id: 'id',
  name: 'name',
  名称: 'name',
  项目名称: 'name',
  项目名: 'name',
  projectname: 'name',
  title: 'title',
  标题: 'title',
  任务标题: 'title',
  任务名称: 'title',
  任务: 'title',
  待办: 'title',
  事项: 'title',
  content: 'content',
  内容: 'content',
  正文: 'content',
  文本: 'content',
  text: 'content',
  笔记内容: 'content',
  client: 'client',
  客户: 'client',
  客户名称: 'client',
  stage: 'stage',
  阶段: 'stage',
  当前阶段: 'stage',
  priority: 'priority',
  优先级: 'priority',
  duedate: 'dueDate',
  due: 'dueDate',
  biddue: 'dueDate',
  截止日期: 'dueDate',
  截止日: 'dueDate',
  到期日: 'dueDate',
  截止时间: 'dueDate',
  投标截止: 'dueDate',
  category: 'category',
  分类: 'category',
  类别: 'category',
  type: 'type',
  类型: 'type',
  项目类型: 'type',
  status: 'status',
  状态: 'status',
  risk: 'risk',
  风险: 'risk',
  project: 'project',
  projectid: 'project',
  所属项目: 'project',
  关联项目: 'project',
  项目id: 'project',
  progress: 'progress',
  progresssummary: 'progress',
  进展: 'progress',
  进度: 'progress',
  当前进展: 'progress',
  进展摘要: 'progress',
  进展描述: 'progress',
  nextstep: 'nextStep',
  下一步: 'nextStep',
  下阶段: 'nextStep',
  下一步计划: 'nextStep',
  note: 'note',
  notes: 'note',
  备注: 'note',
  说明: 'note',
  pinned: 'pinned',
  置顶: 'pinned',
  module: 'module',
  模块: 'module',
  waiting: 'waiting',
  等待中: 'waiting',
  waitingfor: 'waitingFor',
  等待对象: 'waitingFor',
  等待人: 'waitingFor',
  等待: 'waitingFor',
  followup: 'followUpDate',
  followupdate: 'followUpDate',
  跟进日期: 'followUpDate',
  done: 'done',
  completed: 'done',
  已完成: 'done',
  完成: 'done',
  location: 'location',
  地点: 'location',
};

function mapCsvHeader(header: string, kind: 'projects' | 'tasks' | 'notes'): string | null {
  if (header === '项目' || header === 'project') {
    if (kind === 'projects' && header === '项目') return 'name';
    if (kind !== 'projects') return 'project';
  }
  if (header === 'projectname') return kind === 'projects' ? 'name' : 'project';
  const mapped = CSV_HEADER_CANONICAL[header];
  if (!mapped) return null;
  if (kind === 'projects' && mapped === 'project') return null;
  if (kind === 'notes' && mapped === 'type') return 'category';
  return mapped;
}

function parseCsvImportRaw(rawText: string, requestedKind: unknown): ParsedImportData {
  if (
    requestedKind !== undefined &&
    requestedKind !== null &&
    requestedKind !== '' &&
    requestedKind !== 'projects' &&
    requestedKind !== 'tasks' &&
    requestedKind !== 'notes'
  ) {
    throw new ImportParseError('csvKind 必须是 projects、tasks 或 notes');
  }

  const rows = parseCsvRows(rawText);
  const emptyResult = (): ParsedImportData => ({
    projects: [],
    tasks: [],
    events: [],
    notes: [],
    errors: 0,
  });
  if (rows.length === 0) return emptyResult();

  const headerRow = rows[0] ?? [];
  const normalizedHeaders = headerRow.map(normalizeCsvHeader);
  let kind = requestedKind as 'projects' | 'tasks' | 'notes' | undefined;
  if (!kind) {
    const hs = new Set(normalizedHeaders);
    if (hs.has('content') || hs.has('内容') || hs.has('正文') || hs.has('text')) {
      kind = 'notes';
    } else if (hs.has('title') || hs.has('标题') || hs.has('任务标题')) {
      kind = 'tasks';
    } else if (
      hs.has('name') ||
      hs.has('名称') ||
      hs.has('项目名称') ||
      hs.has('client') ||
      hs.has('客户')
    ) {
      kind = 'projects';
    } else {
      throw new ImportParseError('无法识别 CSV 表头，请指定 csvKind');
    }
  }

  const canonicalByIndex = normalizedHeaders.map((h) => mapCsvHeader(h, kind!));
  const result = emptyResult();
  const counter = { errors: 0 };

  for (let r = 1; r < rows.length; r += 1) {
    const cells = rows[r] ?? [];
    if (!cells.some((cell) => cell.trim() !== '')) continue;
    const rec: Record<string, unknown> = {};
    for (let ci = 0; ci < canonicalByIndex.length; ci += 1) {
      const canonical = canonicalByIndex[ci];
      if (!canonical) continue;
      const val = (cells[ci] ?? '').trim();
      if (val !== '') rec[canonical] = val;
    }

    if (kind === 'projects') {
      const raw: Record<string, unknown> = {
        ...rec,
        name: rec.name ?? rec.project,
        type: rec.type ?? rec.category,
        progress: rec.progress,
        nextStep: rec.nextStep,
      };
      const item = normalizeImportProject(raw, counter);
      if (item) result.projects.push(item);
    } else if (kind === 'tasks') {
      const raw: Record<string, unknown> = {
        ...rec,
        title: rec.title ?? rec.name,
        projectRef: rec.project,
        note: rec.note,
      };
      const item = normalizeImportTask(raw, counter);
      if (item) result.tasks.push(item);
    } else {
      const raw: Record<string, unknown> = {
        ...rec,
        content: rec.content ?? rec.note,
        category: rec.category,
      };
      const item = normalizeImportNote(raw, counter);
      if (item) result.notes.push(item);
    }
  }

  result.errors = counter.errors;
  return result;
}

function parseImportInput(
  format: unknown,
  csvKind: unknown,
  rawText: unknown
): { format: 'json' | 'csv'; data: ParsedImportData } {
  if (format !== 'json' && format !== 'csv') {
    throw new ImportParseError('format 必须是 json 或 csv');
  }
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new ImportParseError('rawText 不能为空');
  }
  if (format === 'json') return { format, data: parseJsonImportRaw(rawText) };
  return { format, data: parseCsvImportRaw(rawText, csvKind) };
}

function normalizedLabelKey(label: string): string {
  return label.trim().toLowerCase();
}

function createImportLookup(db: DatabaseSync, actor: Actor): ImportLookup {
  const lookup: ImportLookup = {
    projectById: new Map(),
    projectByName: new Map(),
    taskById: new Map(),
    taskByTitle: new Map(),
    eventById: new Map(),
    eventByTitle: new Map(),
    noteById: new Map(),
    noteByContent: new Map(),
  };

  const projects = db
    .prepare('SELECT id, name FROM projects WHERE owner_id = ?')
    .all(actor.userId) as Array<{ id: string; name: string }>;
  for (const p of projects) {
    const entry: ImportLookupEntry = { id: p.id, labelKey: normalizedLabelKey(p.name) };
    lookup.projectById.set(p.id, entry);
    if (entry.labelKey) lookup.projectByName.set(entry.labelKey, entry);
  }
  const tasks = db
    .prepare('SELECT id, title FROM tasks WHERE owner_id = ?')
    .all(actor.userId) as Array<{ id: string; title: string }>;
  for (const t of tasks) {
    const entry: ImportLookupEntry = { id: t.id, labelKey: normalizedLabelKey(t.title) };
    lookup.taskById.set(t.id, entry);
    if (entry.labelKey) lookup.taskByTitle.set(entry.labelKey, entry);
  }
  const events = db
    .prepare('SELECT id, title FROM events WHERE owner_id = ?')
    .all(actor.userId) as Array<{ id: string; title: string }>;
  for (const e of events) {
    const entry: ImportLookupEntry = { id: e.id, labelKey: normalizedLabelKey(e.title) };
    lookup.eventById.set(e.id, entry);
    if (entry.labelKey) lookup.eventByTitle.set(entry.labelKey, entry);
  }
  const notes = db
    .prepare('SELECT id, content FROM notes WHERE owner_id = ?')
    .all(actor.userId) as Array<{ id: string; content: string }>;
  for (const n of notes) {
    const entry: ImportLookupEntry = { id: n.id, labelKey: normalizedLabelKey(n.content) };
    lookup.noteById.set(n.id, entry);
    if (entry.labelKey) lookup.noteByContent.set(entry.labelKey, entry);
  }
  return lookup;
}

function findImportDuplicateProject(
  lookup: ImportLookup,
  item: ImportProjectItem
): ImportLookupEntry | null {
  if (item.id) {
    const byId = lookup.projectById.get(item.id);
    if (byId) return byId;
  }
  return lookup.projectByName.get(normalizedLabelKey(item.name)) ?? null;
}

function findImportDuplicateTask(
  lookup: ImportLookup,
  item: ImportTaskItem
): ImportLookupEntry | null {
  if (item.id) {
    const byId = lookup.taskById.get(item.id);
    if (byId) return byId;
  }
  return lookup.taskByTitle.get(normalizedLabelKey(item.title)) ?? null;
}

function findImportDuplicateEvent(
  lookup: ImportLookup,
  item: ImportEventItem
): ImportLookupEntry | null {
  if (item.id) {
    const byId = lookup.eventById.get(item.id);
    if (byId) return byId;
  }
  return lookup.eventByTitle.get(normalizedLabelKey(item.title)) ?? null;
}

function findImportDuplicateNote(
  lookup: ImportLookup,
  item: ImportNoteItem
): ImportLookupEntry | null {
  if (item.id) {
    const byId = lookup.noteById.get(item.id);
    if (byId) return byId;
  }
  return lookup.noteByContent.get(normalizedLabelKey(item.content)) ?? null;
}

function registerImportLookupEntry(
  lookup: ImportLookup,
  kind: 'project' | 'task' | 'event' | 'note',
  id: string,
  label: string
): void {
  const entry: ImportLookupEntry = { id, labelKey: normalizedLabelKey(label) };
  if (kind === 'project') {
    lookup.projectById.set(id, entry);
    if (entry.labelKey) lookup.projectByName.set(entry.labelKey, entry);
  } else if (kind === 'task') {
    lookup.taskById.set(id, entry);
    if (entry.labelKey) lookup.taskByTitle.set(entry.labelKey, entry);
  } else if (kind === 'event') {
    lookup.eventById.set(id, entry);
    if (entry.labelKey) lookup.eventByTitle.set(entry.labelKey, entry);
  } else {
    lookup.noteById.set(id, entry);
    if (entry.labelKey) lookup.noteByContent.set(entry.labelKey, entry);
  }
}

function buildImportPreview(parsed: ParsedImportData, lookup: ImportLookup) {
  const summary = {
    projects: parsed.projects.length,
    tasks: parsed.tasks.length,
    events: parsed.events.length,
    notes: parsed.notes.length,
    duplicates: 0,
    errors: parsed.errors,
  };
  const previewItems: Array<{
    kind: 'project' | 'task' | 'event' | 'note';
    label: string;
    status: 'new' | 'duplicate';
  }> = [];
  const seen = {
    project: new Set<string>(),
    task: new Set<string>(),
    event: new Set<string>(),
    note: new Set<string>(),
  };
  const markSeen = (kind: keyof typeof seen, item: { id?: string; label: string }) => {
    if (item.id) seen[kind].add(`id:${item.id}`);
    seen[kind].add(`label:${normalizedLabelKey(item.label)}`);
  };
  const isSeen = (kind: keyof typeof seen, item: { id?: string; label: string }) =>
    Boolean(
      (item.id && seen[kind].has(`id:${item.id}`)) ||
        seen[kind].has(`label:${normalizedLabelKey(item.label)}`)
    );

  for (const p of parsed.projects) {
    const label = p.name;
    const duplicate = Boolean(findImportDuplicateProject(lookup, p)) || isSeen('project', { id: p.id, label });
    markSeen('project', { id: p.id, label });
    if (duplicate) summary.duplicates += 1;
    previewItems.push({ kind: 'project', label, status: duplicate ? 'duplicate' : 'new' });
  }
  for (const t of parsed.tasks) {
    const label = t.title;
    const duplicate = Boolean(findImportDuplicateTask(lookup, t)) || isSeen('task', { id: t.id, label });
    markSeen('task', { id: t.id, label });
    if (duplicate) summary.duplicates += 1;
    previewItems.push({ kind: 'task', label, status: duplicate ? 'duplicate' : 'new' });
  }
  for (const e of parsed.events) {
    const label = e.title;
    const duplicate = Boolean(findImportDuplicateEvent(lookup, e)) || isSeen('event', { id: e.id, label });
    markSeen('event', { id: e.id, label });
    if (duplicate) summary.duplicates += 1;
    previewItems.push({ kind: 'event', label, status: duplicate ? 'duplicate' : 'new' });
  }
  for (const n of parsed.notes) {
    const label = truncateText(n.content.replace(/\s+/g, ' ').trim(), 80);
    const duplicate = Boolean(findImportDuplicateNote(lookup, n)) || isSeen('note', { id: n.id, label: n.content });
    markSeen('note', { id: n.id, label: n.content });
    if (duplicate) summary.duplicates += 1;
    previewItems.push({ kind: 'note', label, status: duplicate ? 'duplicate' : 'new' });
  }

  return { summary, previewItems };
}

function idExistsInTable(db: DatabaseSync, table: string, id: string): boolean {
  const allowed = new Set(['projects', 'tasks', 'events', 'notes']);
  if (!allowed.has(table)) return true;
  const row = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(id);
  return Boolean(row);
}

function buildWorkspaceExportMarkdown(
  actor: Actor,
  projects: DbProjectRow[],
  tasks: DbTaskRow[],
  events: DbEventRow[],
  notes: DbNoteFullRow[]
): string {
  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
  const lines: string[] = [];
  lines.push('# Personal Workbench 工作台导出', '');
  lines.push(`- 导出日期：${todayYmd()}`);
  lines.push(`- 导出时间：${nowIso()}`);
  lines.push(`- 导出账号：${actor.displayName || actor.username}`);
  lines.push(
    `- 数据统计：项目 ${projects.length} 个，任务 ${tasks.length} 项，日程 ${events.length} 项，笔记 ${notes.length} 条`
  );

  lines.push('', '## 项目', '');
  if (projects.length === 0) {
    lines.push('（暂无项目）');
  } else {
    for (const p of projects) {
      lines.push(`### ${p.name}`, '');
      lines.push(`- 客户：${p.client || '未填写'}`);
      lines.push(`- 类型：${p.type}；阶段：${p.stage}；状态：${p.status}`);
      lines.push(`- 优先级：${p.priority}；风险：${p.risk}`);
      lines.push(`- 截止日期：${p.due_date || '未设置'}`);
      lines.push(`- 当前进展：${p.progress_summary || '暂无'}`);
      lines.push(`- 下一步：${p.next_step || '暂无'}`);
      if (p.ai_scope_policy === 'isolated') lines.push('- AI 隐私隔离：已开启');
      lines.push('');
    }
  }

  lines.push('## 任务', '');
  if (tasks.length === 0) {
    lines.push('（暂无任务）');
  } else {
    for (const t of tasks) {
      const done = t.status === 'done';
      const projName = t.project_id ? projectNameById.get(t.project_id) : null;
      const meta = [
        `状态：${t.status}`,
        `优先级：${t.priority}`,
        t.due_date ? `截止：${t.due_date}` : '',
        projName ? `项目：${projName}` : '独立任务',
      ]
        .filter(Boolean)
        .join('；');
      lines.push(`- [${done ? 'x' : ' '}] ${t.title}（${meta}）`);
      if (t.waiting_for) lines.push(`  - 等待对象：${t.waiting_for}`);
      if (t.note) lines.push(`  - 备注：${t.note.replace(/\s+/g, ' ').trim()}`);
    }
  }

  lines.push('', '## 日程', '');
  if (events.length === 0) {
    lines.push('（暂无日程）');
  } else {
    for (const e of events) {
      const projName = e.project_id ? projectNameById.get(e.project_id) : null;
      const timeLabel = `${e.start_date}${e.start_time ? ` ${e.start_time}` : ''}`;
      const details = [
        e.category || 'work',
        e.location ? `地点：${e.location}` : '',
        projName ? `项目：${projName}` : '',
      ]
        .filter(Boolean)
        .join('；');
      lines.push(`- ${timeLabel} ${e.title}（${details}）`);
    }
  }

  lines.push('', '## 笔记', '');
  if (notes.length === 0) {
    lines.push('（暂无笔记）');
  } else {
    for (const n of notes) {
      const projName = n.project_id ? projectNameById.get(n.project_id) : null;
      const dateLabel = (n.created_at || '').slice(0, 10);
      lines.push(
        `### [${n.category}] ${dateLabel}${projName ? ` · ${projName}` : ''}${n.pinned ? ' · 置顶' : ''}`,
        '',
        n.content,
        ''
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function registerWorkspacePortabilityRoutes(
  app: Hono<AuthEnv>,
  options: WorkspaceRoutesOptions
): void {
  const { db, actionEngine } = options;

  // Personal JSON Backup Import (idempotent skip-existing into current user's workspace)
  app.post('/workspace/import-json', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'project.create')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Import permission denied' }, 403);
    }
    const raw = (await c.req.json().catch(() => null)) as {
      projects?: Array<Record<string, unknown>>;
      tasks?: Array<Record<string, unknown>>;
      events?: Array<Record<string, unknown>>;
      notes?: Array<Record<string, unknown>>;
    } | null;
    if (!raw || typeof raw !== 'object') {
      return c.json({ ok: false, code: 'validation_error', error: '请提供合法的 JSON 备份对象' }, 400);
    }

    const imported = { projects: 0, tasks: 0, events: 0, notes: 0, skipped: 0 };
    const idMap = new Map<string, string>();

    if (Array.isArray(raw.projects)) {
      for (const p of raw.projects) {
        const oldId = typeof p.id === 'string' ? p.id : '';
        const name = String(p.name ?? '').trim();
        if (!name) continue;
        const exists = oldId
          ? db.prepare('SELECT id FROM projects WHERE id = ? AND owner_id = ?').get(oldId, actor.userId)
          : null;
        if (exists) {
          idMap.set(oldId, oldId);
          imported.skipped += 1;
          continue;
        }
        const res = actionEngine.execute({
          actionName: 'project.create',
          actor,
          via: 'web',
          payload: {
            ...(oldId ? { id: oldId } : {}),
            name,
            client: String(p.client ?? ''),
            type: String(p.type ?? '通用项目'),
            stage: String(p.stage ?? '进行中'),
            status: String(p.status ?? 'active'),
            priority: String(p.priority ?? '中'),
            risk: String(p.risk ?? '低'),
            aiScopePolicy:
              p.ai_scope_policy === 'isolated' ||
              (typeof p.aiScopePolicy === 'object' &&
                Boolean((p.aiScopePolicy as { excludeFromGlobalAi?: boolean })?.excludeFromGlobalAi))
                ? 'isolated'
                : 'normal',
            progressSummary: String(p.progress_summary ?? p.progress ?? ''),
            nextStep: String(p.next_step ?? p.nextStep ?? ''),
            dueDate: String(p.due_date ?? p.due ?? ''),
          },
        });
        const newId = (res.data.project as { id: string }).id;
        if (oldId) idMap.set(oldId, newId);
        imported.projects += 1;
      }
    }

    if (Array.isArray(raw.tasks)) {
      for (const t of raw.tasks) {
        const oldId = typeof t.id === 'string' ? t.id : '';
        const title = String(t.title ?? '').trim();
        if (!title) continue;
        if (oldId && db.prepare('SELECT id FROM tasks WHERE id = ? AND owner_id = ?').get(oldId, actor.userId)) {
          imported.skipped += 1;
          continue;
        }
        const rawPid = String(t.project_id ?? t.projectId ?? '');
        const mappedPid = rawPid ? idMap.get(rawPid) ?? (db.prepare('SELECT id FROM projects WHERE id = ? AND owner_id = ?').get(rawPid, actor.userId) ? rawPid : null) : null;
        actionEngine.execute({
          actionName: 'task.create',
          actor,
          via: 'web',
          payload: {
            ...(oldId ? { id: oldId } : {}),
            projectId: mappedPid,
            title,
            module: String(t.module ?? ''),
            status: t.done === true ? 'done' : String(t.status ?? 'todo'),
            priority: String(t.priority ?? '中'),
            dueDate: String(t.due_date ?? t.due ?? ''),
            followUpDate: String(t.follow_up_date ?? t.followUp ?? ''),
            waitingFor: String(t.waiting_for ?? t.waitingFor ?? ''),
            scheduledDate: String(t.scheduled_date ?? t.scheduledDate ?? ''),
            scheduledStart: String(t.scheduled_start ?? t.scheduledStart ?? ''),
            scheduledEnd: String(t.scheduled_end ?? t.scheduledEnd ?? ''),
            note: String(t.note ?? ''),
          },
        });
        imported.tasks += 1;
      }
    }

    if (Array.isArray(raw.events)) {
      for (const e of raw.events) {
        const oldId = typeof e.id === 'string' ? e.id : '';
        const title = String(e.title ?? '').trim();
        const startDate = String(e.start_date ?? e.startDate ?? e.date ?? '').slice(0, 10);
        if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) continue;
        if (oldId && db.prepare('SELECT id FROM events WHERE id = ? AND owner_id = ?').get(oldId, actor.userId)) {
          imported.skipped += 1;
          continue;
        }
        const rawPid = String(e.project_id ?? e.projectId ?? '');
        const mappedPid = rawPid ? idMap.get(rawPid) ?? null : null;
        const endDateRaw = String(e.end_date ?? e.endDate ?? startDate).slice(0, 10);
        actionEngine.execute({
          actionName: 'event.create',
          actor,
          via: 'web',
          payload: {
            ...(oldId ? { id: oldId } : {}),
            projectId: mappedPid,
            title,
            startDate,
            endDate: /^\d{4}-\d{2}-\d{2}$/.test(endDateRaw) ? endDateRaw : startDate,
            startTime: String(e.start_time ?? e.startTime ?? ''),
            endTime: String(e.end_time ?? e.endTime ?? ''),
            allDay: Boolean(e.all_day ?? e.allDay),
            category: String(e.category ?? 'work'),
            location: String(e.location ?? ''),
            meetingUrl: String(e.meeting_url ?? e.meetingUrl ?? ''),
            rrule: String(e.rrule ?? ''),
            note: String(e.note ?? ''),
          },
        });
        imported.events += 1;
      }
    }

    if (Array.isArray(raw.notes)) {
      for (const n of raw.notes) {
        const oldId = typeof n.id === 'string' ? n.id : '';
        const content = String(n.content ?? n.text ?? '').trim();
        if (!content) continue;
        if (oldId && db.prepare('SELECT id FROM notes WHERE id = ? AND owner_id = ?').get(oldId, actor.userId)) {
          imported.skipped += 1;
          continue;
        }
        const rawPid = String(n.project_id ?? n.projectId ?? '');
        const mappedPid = rawPid ? idMap.get(rawPid) ?? null : null;
        actionEngine.execute({
          actionName: 'note.create',
          actor,
          via: 'web',
          payload: {
            ...(oldId ? { id: oldId } : {}),
            projectId: mappedPid,
            category: String(n.category ?? '其他'),
            content,
            pinned: Boolean(n.pinned),
          },
        });
        imported.notes += 1;
      }
    }

    return c.json({ ok: true, imported });
  });

  // Portability: Markdown export
  app.get('/workspace/export-markdown', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'project.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Export permission denied' }, 403);
    }
    const projects = listVisibleProjects(db, actor, { forGlobalAi: false });
    const tasks = listVisibleTasks(db, actor, { forGlobalAi: false });
    const events = listVisibleEventsInRange(db, actor, '0000-01-01', '9999-12-31', {
      forGlobalAi: false,
    });
    const notes = getVisibleNotes(db, actor);
    const markdown = buildWorkspaceExportMarkdown(actor, projects, tasks, events, notes);
    const filename = `workbench-export-${todayYmd()}.md`;
    return c.json({ ok: true, filename, markdown });
  });

  // Portability: JSON / CSV import preview
  app.post('/workspace/import-preview', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'project.create')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Import permission denied' }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    try {
      if (!isPlainObject(body)) throw new ImportParseError('请求体必须是 JSON 对象');
      const { format, data } = parseImportInput(
        body.format,
        body.csvKind ?? body.kind ?? body.type,
        body.rawText ?? body.text ?? body.content
      );
      const lookup = createImportLookup(db, actor);
      const preview = buildImportPreview(data, lookup);
      return c.json({ ok: true, format, summary: preview.summary, previewItems: preview.previewItems });
    } catch (err) {
      if (err instanceof ImportParseError) {
        return c.json({ ok: false, code: 'validation_error', error: err.message }, 400);
      }
      throw err;
    }
  });

  // Portability: JSON / CSV import apply
  app.post('/workspace/import-apply', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'project.create')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Import permission denied' }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    try {
      if (!isPlainObject(body)) throw new ImportParseError('请求体必须是 JSON 对象');
      const { data } = parseImportInput(
        body.format,
        body.csvKind ?? body.kind ?? body.type,
        body.rawText ?? body.text ?? body.content
      );
      const strategyRaw = body.strategy;
      if (
        strategyRaw !== undefined &&
        strategyRaw !== null &&
        strategyRaw !== '' &&
        strategyRaw !== 'skip' &&
        strategyRaw !== 'overwrite'
      ) {
        throw new ImportParseError('strategy 必须是 skip 或 overwrite');
      }
      const strategy: 'skip' | 'overwrite' = strategyRaw === 'overwrite' ? 'overwrite' : 'skip';
      const lookup = createImportLookup(db, actor);
      const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: false });
      const visibleById = new Map(visibleProjects.map((p) => [p.id, p.id]));
      const visibleByName = new Map(visibleProjects.map((p) => [normalizedLabelKey(p.name), p.id]));
      const idMap = new Map<string, string>();
      const imported = { projects: 0, tasks: 0, events: 0, notes: 0, updated: 0, skipped: 0 };

      const resolveProjectRef = (ref: string): string | null => {
        const key = ref.trim();
        if (!key) return null;
        if (idMap.has(key)) return idMap.get(key) ?? null;
        if (lookup.projectById.has(key)) return key;
        const byLookupName = lookup.projectByName.get(normalizedLabelKey(key));
        if (byLookupName) return byLookupName.id;
        if (visibleById.has(key)) return key;
        const byVisibleName = visibleByName.get(normalizedLabelKey(key));
        if (byVisibleName) return byVisibleName;
        return null;
      };

      for (const item of data.projects) {
        const existing = findImportDuplicateProject(lookup, item);
        if (existing) {
          if (strategy === 'skip') {
            imported.skipped += 1;
            if (item.id) idMap.set(item.id, existing.id);
            idMap.set(item.name, existing.id);
            continue;
          }
          actionEngine.execute({
            actionName: 'project.update',
            actor,
            via: 'web',
            payload: {
              id: existing.id,
              name: item.name,
              client: item.client,
              type: item.type,
              stage: item.stage,
              status: item.status,
              priority: item.priority,
              risk: item.risk,
              ...(item.aiScopePolicy ? { aiScopePolicy: item.aiScopePolicy } : {}),
              modules: item.modules,
              progressSummary: item.progressSummary,
              nextStep: item.nextStep,
              dueDate: item.dueDate,
            },
          });
          imported.updated += 1;
          if (item.id) idMap.set(item.id, existing.id);
          idMap.set(item.name, existing.id);
          registerImportLookupEntry(lookup, 'project', existing.id, item.name);
          visibleByName.set(normalizedLabelKey(item.name), existing.id);
          continue;
        }
        const payload: Record<string, unknown> = {
          name: item.name,
          client: item.client,
          type: item.type,
          stage: item.stage,
          status: item.status,
          priority: item.priority,
          risk: item.risk,
          aiScopePolicy: item.aiScopePolicy ?? 'normal',
          modules: item.modules,
          progressSummary: item.progressSummary,
          nextStep: item.nextStep,
          dueDate: item.dueDate,
        };
        if (item.visibility) payload.visibility = item.visibility;
        if (item.id && !idExistsInTable(db, 'projects', item.id)) payload.id = item.id;
        const res = actionEngine.execute({
          actionName: 'project.create',
          actor,
          via: 'web',
          payload,
        });
        const newId = String((res.data.project as { id?: string } | undefined)?.id ?? '');
        imported.projects += 1;
        if (newId) {
          if (item.id) idMap.set(item.id, newId);
          idMap.set(item.name, newId);
          registerImportLookupEntry(lookup, 'project', newId, item.name);
          visibleById.set(newId, newId);
          visibleByName.set(normalizedLabelKey(item.name), newId);
        }
      }

      for (const item of data.tasks) {
        const projectId = resolveProjectRef(item.projectRef);
        const existing = findImportDuplicateTask(lookup, item);
        if (existing) {
          if (strategy === 'skip') {
            imported.skipped += 1;
            continue;
          }
          actionEngine.execute({
            actionName: 'task.update',
            actor,
            via: 'web',
            payload: {
              id: existing.id,
              projectId,
              title: item.title,
              module: item.module,
              status: item.status,
              priority: item.priority,
              dueDate: item.dueDate,
              followUpDate: item.followUpDate,
              waitingFor: item.waitingFor,
              scheduledDate: item.scheduledDate,
              scheduledStart: item.scheduledStart,
              scheduledEnd: item.scheduledEnd,
              pinnedTop3Date: item.pinnedTop3Date,
              note: item.note,
            },
          });
          imported.updated += 1;
          registerImportLookupEntry(lookup, 'task', existing.id, item.title);
          continue;
        }
        const payload: Record<string, unknown> = {
          projectId,
          title: item.title,
          module: item.module,
          status: item.status,
          priority: item.priority,
          dueDate: item.dueDate,
          followUpDate: item.followUpDate,
          waitingFor: item.waitingFor,
          scheduledDate: item.scheduledDate,
          scheduledStart: item.scheduledStart,
          scheduledEnd: item.scheduledEnd,
          pinnedTop3Date: item.pinnedTop3Date,
          note: item.note,
        };
        if (item.id && !idExistsInTable(db, 'tasks', item.id)) payload.id = item.id;
        const res = actionEngine.execute({
          actionName: 'task.create',
          actor,
          via: 'web',
          payload,
        });
        const newId = String((res.data.task as { id?: string } | undefined)?.id ?? '');
        imported.tasks += 1;
        if (newId) registerImportLookupEntry(lookup, 'task', newId, item.title);
      }

      for (const item of data.events) {
        const projectId = resolveProjectRef(item.projectRef);
        const existing = findImportDuplicateEvent(lookup, item);
        if (existing) {
          if (strategy === 'skip') {
            imported.skipped += 1;
            continue;
          }
          actionEngine.execute({
            actionName: 'event.update',
            actor,
            via: 'web',
            payload: {
              id: existing.id,
              projectId,
              title: item.title,
              startDate: item.startDate,
              endDate: item.endDate,
              startTime: item.startTime,
              endTime: item.endTime,
              allDay: item.allDay,
              category: item.category,
              location: item.location,
              meetingUrl: item.meetingUrl,
              rrule: item.rrule,
              note: item.note,
            },
          });
          imported.updated += 1;
          registerImportLookupEntry(lookup, 'event', existing.id, item.title);
          continue;
        }
        const payload: Record<string, unknown> = {
          projectId,
          title: item.title,
          startDate: item.startDate,
          endDate: item.endDate,
          startTime: item.startTime,
          endTime: item.endTime,
          allDay: item.allDay,
          category: item.category,
          location: item.location,
          meetingUrl: item.meetingUrl,
          rrule: item.rrule,
          note: item.note,
        };
        if (item.id && !idExistsInTable(db, 'events', item.id)) payload.id = item.id;
        const res = actionEngine.execute({
          actionName: 'event.create',
          actor,
          via: 'web',
          payload,
        });
        const newId = String((res.data.event as { id?: string } | undefined)?.id ?? '');
        imported.events += 1;
        if (newId) registerImportLookupEntry(lookup, 'event', newId, item.title);
      }

      for (const item of data.notes) {
        const projectId = resolveProjectRef(item.projectRef);
        const existing = findImportDuplicateNote(lookup, item);
        if (existing) {
          if (strategy === 'skip') {
            imported.skipped += 1;
            continue;
          }
          actionEngine.execute({
            actionName: 'note.update',
            actor,
            via: 'web',
            payload: {
              id: existing.id,
              projectId,
              category: item.category,
              content: item.content,
              pinned: item.pinned,
            },
          });
          imported.updated += 1;
          registerImportLookupEntry(lookup, 'note', existing.id, item.content);
          continue;
        }
        const payload: Record<string, unknown> = {
          projectId,
          category: item.category,
          content: item.content,
          pinned: item.pinned,
        };
        if (item.id && !idExistsInTable(db, 'notes', item.id)) payload.id = item.id;
        const res = actionEngine.execute({
          actionName: 'note.create',
          actor,
          via: 'web',
          payload,
        });
        const newId = String((res.data.note as { id?: string } | undefined)?.id ?? '');
        imported.notes += 1;
        if (newId) registerImportLookupEntry(lookup, 'note', newId, item.content);
      }

      return c.json({ ok: true, imported });
    } catch (err) {
      if (err instanceof ImportParseError) {
        return c.json({ ok: false, code: 'validation_error', error: err.message }, 400);
      }
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });
}
