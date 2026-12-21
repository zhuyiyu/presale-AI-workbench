// SiYuan field codec and three-way merge for Workdashboard V2 rows.
// Pure functions only: no I/O, no network, no dependencies beyond Node's language runtime.

const FLOWS = Object.freeze({
  '商务标书撰写': Object.freeze(['资格材料', '报价准备', '标书编制', '投标', '评标跟进', '结果']),
  '学习考试': Object.freeze(['学习计划', '课程学习', '模考', '考试', '学习完成']),
  '技术标书撰写': Object.freeze(['投标确认', '材料准备', '标书编制', '投标', '评标跟进', '结果']),
  '💬 AI功能请求': Object.freeze(['需求确认', '功能实现', '部署验证', '交付']),
  '客户方案交流': Object.freeze(['需求调研', '方案编制', '方案交流', '材料跟进', '报价跟进']),
  'POC测试': Object.freeze(['需求确认', '环境准备', '测试验证', '结果沟通']),
  '展厅讲解': Object.freeze(['预约排期', '需求确认', '讲解准备', '现场讲解', '讲解结束']),
  '💅 润色': Object.freeze(['接收原稿', '润色', '交稿']),
  '技术规格': Object.freeze(['调研', '规格编制', '评审', '清单交付']),
  '总结': Object.freeze(['材料收集', '数据核对', '撰写', '提交']),
});

const BUSINESS_TYPES = Object.freeze(Object.keys(FLOWS));
const PRIORITY_VALUES = Object.freeze(['高', '中', '低']);
const RISK_VALUES = Object.freeze(['低', '中', '高', '紧急']);
const NOTE_CATEGORIES = Object.freeze(['客户沟通', '会议结论', '需求变更', '厂商反馈', '其他']);

const PROJECT_STATUS_DISPLAY = Object.freeze({ active: '推进中', paused: '暂停', archived: '已归档' });
const PROJECT_STATUS_ALIASES = Object.freeze({
  '推进中': 'active', '进行中': 'active', 'active': 'active',
  '暂停': 'paused', '已暂停': 'paused', 'paused': 'paused',
  '已归档': 'archived', '归档': 'archived', 'archived': 'archived',
  '已完成': 'archived', 'done': 'archived',
});
const TASK_STATUS_DISPLAY = Object.freeze({ todo: '待办', doing: '进行中', done: '已完成', waiting: '等待中' });
const TASK_STATUS_ALIASES = Object.freeze({
  '待办': 'todo', '未开始': 'todo', 'todo': 'todo',
  '进行中': 'doing', '处理中': 'doing', 'doing': 'doing',
  '已完成': 'done', '完成': 'done', 'done': 'done', 'completed': 'done',
  '等待中': 'waiting', '等待': 'waiting', 'waiting': 'waiting',
});
const PRIORITY_ALIASES = Object.freeze({
  '高': '高', high: '高', '中': '中', medium: '中', normal: '中', '低': '低', low: '低',
});
const RISK_ALIASES = Object.freeze({
  '低': '低', low: '低', '中': '中', medium: '中', '高': '高', high: '高', '紧急': '紧急', urgent: '紧急',
});
const CATEGORY_ALIASES = Object.freeze(Object.fromEntries(NOTE_CATEGORIES.map(value => [value, value])));

const INBOX_STATUS_DISPLAY = Object.freeze({
  pending: '待确认', suggested: '建议中', confirmed: '已确认', ignored: '已忽略',
});
const SUGGESTION_TYPE_DISPLAY = Object.freeze({
  create_task: '创建任务',
  create_project: '新建项目',
  project_progress: '更新项目进展',
  create_event: '新建日程',
  create_note: '新建随手记',
  decompose_tasks: '拆分子任务',
  top3: '今日重点',
  weekly_report: '周报',
  todoist_inbox_suggestion: '待办清单收件建议',
});

const KINDS = new Set(['projects', 'tasks', 'notes', 'events', 'inbox', 'settings']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const MISSING = '∅未填写';
const NULL_VALUE = '∅空值';
const UNDEFINED_VALUE = '∅未定义';
const UNKNOWN_FIELDS_LABEL = '其他未识别字段（只读）';

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafe(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) throw new Error('数据包含循环引用');
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertSafe(item, seen);
  } else if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error(`拒绝原型污染字段 ${key}`);
      assertSafe(value[key], seen);
    }
  } else {
    throw new Error('仅支持纯对象、数组与基础值');
  }
}

function assertObject(value, name) {
  if (!isPlainObject(value)) throw new Error(`${name} 必须是纯对象`);
  assertSafe(value);
}

function assertKind(kind) {
  if (typeof kind !== 'string' || !KINDS.has(kind)) throw new Error(`不支持的同步类型 ${String(kind)}`);
}

function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneValue);
  if (!isPlainObject(value)) throw new Error('仅支持纯对象、数组与基础值');
  const out = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`拒绝原型污染字段 ${key}`);
    out[key] = cloneValue(value[key]);
  }
  return out;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const key of ak) {
    if (!hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function entryOf(object, key) {
  return hasOwn(object, key) ? { present: true, value: object[key] } : { present: false, value: undefined };
}

function sameEntry(a, b) {
  if (a.present !== b.present) return false;
  if (!a.present) return true;
  return deepEqual(a.value, b.value);
}

function escapeString(value) {
  let out = String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  if (out.startsWith('∅')) out = `\\${out}`;
  return out;
}

function unescapeString(raw) {
  if (raw.startsWith('∅')) throw new Error('非法保留标记');
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) throw new Error('字符串转义不完整');
    if (next === '\\') out += '\\';
    else if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === '∅') out += '∅';
    else throw new Error(`不支持的字符串转义 \\${next}`);
    i += 1;
  }
  return out;
}

function isValidDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function isValidTime(value) {
  return typeof value === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(value);
}

function timeToMinutes(value) {
  if (!isValidTime(value)) return null;
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

function encodePlain(value) {
  if (value === null) return NULL_VALUE;
  if (value === undefined) return UNDEFINED_VALUE;
  if (typeof value === 'string') return escapeString(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('不支持非有限数字');
    return String(value);
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') throw new Error('无法序列化字段值');
    return text;
  }
  throw new Error('不支持的值类型');
}

function encodeReadonly(def, value) {
  if (def.display && typeof value === 'string' && hasOwn(def.display, value)) {
    return escapeString(def.display[value]);
  }
  return encodePlain(value);
}

function decodeEnum(def, raw) {
  const text = raw.trim();
  const key = Object.prototype.hasOwnProperty.call(def.aliases, text)
    ? text
    : text.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(def.aliases, key)) return def.aliases[key];
  throw new Error(`${def.label} 的值不合法：${text}`);
}

function encodeEnum(def, value) {
  if (def.display && Object.prototype.hasOwnProperty.call(def.display, value)) return def.display[value];
  return value;
}

function boolFromText(text) {
  const value = text.trim();
  if (['是', 'true', '1', '真', 'yes'].includes(value.toLowerCase())) return true;
  if (['否', 'false', '0', '假', 'no'].includes(value.toLowerCase())) return false;
  throw new Error(`布尔值不合法：${value}`);
}

function makeEnum(key, label, values, aliases, display) {
  return { key, label, editable: true, type: 'enum', values, aliases, display };
}

function readonly(key, label, extra = {}) {
  return { key, label, editable: false, type: 'readonly', ...extra };
}

const PROJECT_FIELDS = [
  { key: 'name', label: '项目名称', editable: true, type: 'string', required: true },
  { key: 'client', label: '客户', editable: true, type: 'string' },
  { key: 'owner', label: '负责人', editable: true, type: 'string' },
  makeEnum('type', '项目类型', BUSINESS_TYPES, Object.fromEntries(BUSINESS_TYPES.map(v => [v, v])), Object.fromEntries(BUSINESS_TYPES.map(v => [v, v]))),
  { key: 'stage', label: '当前阶段', editable: true, type: 'string' },
  makeEnum('priority', '优先级', PRIORITY_VALUES, PRIORITY_ALIASES, Object.fromEntries(PRIORITY_VALUES.map(v => [v, v]))),
  makeEnum('risk', '风险', RISK_VALUES, RISK_ALIASES, Object.fromEntries(RISK_VALUES.map(v => [v, v]))),
  makeEnum('status', '状态', ['active', 'paused', 'archived'], PROJECT_STATUS_ALIASES, PROJECT_STATUS_DISPLAY),
  { key: 'due', label: '截止日期', editable: true, type: 'date' },
  { key: 'bidDue', label: '投标/关键截止', editable: true, type: 'date' },
  { key: 'waitingFor', label: '等待跟进对象', editable: true, type: 'string' },
  { key: 'followUp', label: '跟进日期', editable: true, type: 'date' },
  { key: 'progress', label: '进展描述', editable: true, type: 'string' },
  { key: 'nextStep', label: '下一步计划', editable: true, type: 'string' },
  { key: 'waiting', label: '等待反馈', editable: true, type: 'boolean' },
  readonly('id', '项目ID（只读）'),
  readonly('num', '项目编号（只读）'),
  readonly('createdAt', '创建时间（只读）'),
  readonly('updatedAt', '更新时间（只读）'),
  readonly('archived', '旧归档标记（只读）', { linked: true }),
  readonly('legacyStatus', '旧状态（只读）'),
  readonly('legacyStage', '旧阶段（只读）'),
  readonly('workflow', '流程类型（只读）'),
  readonly('next', '旧下一步计划（只读）'),
  readonly('blocker', '旧阻塞事项（只读）'),
  readonly('waitingOn', '旧等待对象（只读）'),
  readonly('siyuanBlockID', '思源块ID（只读）'),
  readonly('siyuanAvRowID', '思源表格行ID（只读）'),
  readonly('siyuanDocID', '思源文档ID（只读）'),
  readonly('source', '来源（只读）'),
  readonly('origin', '来源系统（只读）'),
  readonly('integration', '集成标识（只读）'),
  readonly('externalSource', '外部来源（只读）'),
  readonly('provider', '外部提供方（只读）'),
  readonly('via', '同步通道（只读）'),
];

const TASK_FIELDS = [
  { key: 'title', label: '任务标题', editable: true, type: 'string', required: true },
  { key: 'module', label: '模块', editable: true, type: 'string' },
  makeEnum('priority', '优先级', PRIORITY_VALUES, PRIORITY_ALIASES, Object.fromEntries(PRIORITY_VALUES.map(v => [v, v]))),
  makeEnum('status', '状态', ['todo', 'doing', 'done', 'waiting'], TASK_STATUS_ALIASES, TASK_STATUS_DISPLAY),
  { key: 'due', label: '截止日期', editable: true, type: 'date' },
  { key: 'followUp', label: '跟进日期', editable: true, type: 'date' },
  { key: 'waiting', label: '等待中', editable: true, type: 'boolean' },
  { key: 'waitingFor', label: '等待对象', editable: true, type: 'string' },
  { key: 'scheduledDate', label: '安排日期', editable: true, type: 'date' },
  { key: 'scheduledStart', label: '安排开始时间', editable: true, type: 'time' },
  { key: 'scheduledEnd', label: '安排结束时间', editable: true, type: 'time' },
  { key: 'delayReason', label: '延期原因', editable: true, type: 'string' },
  readonly('id', '任务ID（只读）'),
  readonly('projectId', '所属项目ID（只读）'),
  readonly('pid', '旧所属项目ID（只读）'),
  readonly('createdAt', '创建时间（只读）'),
  readonly('updatedAt', '更新时间（只读）'),
  readonly('completedAt', '完成时间（只读）'),
  readonly('done', '旧完成标记（只读）', { linked: true }),
  readonly('doneAt', '旧完成时间（只读）'),
  readonly('prio', '旧优先级编号（只读）'),
  readonly('dueDate', '旧截止日期（只读）'),
  readonly('followUpDate', '旧跟进日期（只读）'),
  readonly('waitingOn', '旧等待对象（只读）'),
  readonly('rolls', '旧顺延次数（只读）'),
  readonly('carried', '旧顺延标记（只读）'),
  readonly('siyuanTaskBlockID', '思源任务块ID（只读）'),
  readonly('personal', '个人任务标记（只读）'),
  readonly('work', '工作任务标记（只读）'),
  readonly('syncTodoist', '同步到待办标记（只读）'),
  readonly('source', '来源（只读）'),
  readonly('origin', '来源系统（只读）'),
  readonly('integration', '集成标识（只读）'),
  readonly('externalSource', '外部来源（只读）'),
  readonly('provider', '外部提供方（只读）'),
  readonly('via', '同步通道（只读）'),
  readonly('labels', '标签列表（只读）'),
  readonly('tags', '标签（只读）'),
];

const NOTE_FIELDS = [
  { key: 'text', label: '内容', editable: true, type: 'string', required: true },
  makeEnum('category', '类型', NOTE_CATEGORIES, CATEGORY_ALIASES, Object.fromEntries(NOTE_CATEGORIES.map(v => [v, v]))),
  { key: 'tags', label: '标签', editable: true, type: 'stringArray' },
  readonly('id', '随手记ID（只读）'),
  readonly('projectId', '关联项目ID（只读）'),
  readonly('pid', '旧关联项目ID（只读）'),
  readonly('createdAt', '创建时间（只读）'),
  readonly('updatedAt', '更新时间（只读）'),
  readonly('source', '来源（只读）'),
  readonly('origin', '来源系统（只读）'),
  readonly('integration', '集成标识（只读）'),
  readonly('externalSource', '外部来源（只读）'),
  readonly('provider', '外部提供方（只读）'),
  readonly('via', '同步通道（只读）'),
  readonly('siyuanBlockID', '思源块ID（只读）'),
];

const EVENT_FIELDS = [
  { key: 'title', label: '标题', editable: true, type: 'string', required: true },
  { key: 'date', label: '日期', editable: true, type: 'date', required: true },
  { key: 'start', label: '开始时间', editable: true, type: 'time' },
  { key: 'end', label: '结束时间', editable: true, type: 'time' },
  { key: 'note', label: '备注', editable: true, type: 'string' },
  readonly('id', '日程ID（只读）'),
  readonly('projectId', '关联项目ID（只读）'),
  readonly('createdAt', '创建时间（只读）'),
  readonly('updatedAt', '更新时间（只读）'),
  readonly('source', '来源（只读）'),
  readonly('origin', '来源系统（只读）'),
  readonly('integration', '集成标识（只读）'),
  readonly('externalSource', '外部来源（只读）'),
  readonly('provider', '外部提供方（只读）'),
  readonly('via', '同步通道（只读）'),
  readonly('externalId', '外部事件ID（只读）'),
  readonly('uid', '日历条目ID（只读）'),
];

const INBOX_FIELDS = [
  readonly('id', '收件ID（只读）'),
  readonly('type', '建议类型（只读）', { display: SUGGESTION_TYPE_DISPLAY }),
  readonly('kind', '建议类型别名（只读）', { display: SUGGESTION_TYPE_DISPLAY }),
  readonly('suggestionType', '建议类型编码（只读）', { display: SUGGESTION_TYPE_DISPLAY }),
  readonly('action', '处理动作（只读）'),
  readonly('title', '标题（只读）'),
  readonly('summary', '摘要（只读）'),
  readonly('text', '内容（只读）'),
  readonly('status', '状态（只读）', { display: INBOX_STATUS_DISPLAY }),
  readonly('editable', '可编辑标记（只读）'),
  readonly('payload', '建议内容（只读）'),
  readonly('result', '处理结果（只读）'),
  readonly('scopeProjectId', '作用域项目ID（只读）'),
  readonly('targetProjectId', '目标项目ID（只读）'),
  readonly('suggestedProjectId', '建议归属项目ID（只读）'),
  readonly('sourceTaskId', '来源任务ID（只读）'),
  readonly('crossProject', '跨项目标记（只读）'),
  readonly('requiresCrossProject', '需跨项目确认标记（只读）'),
  readonly('source', '来源信息（只读）'),
  readonly('due', '截止日期（只读）'),
  readonly('version', '版本（只读）'),
  readonly('createdAt', '创建时间（只读）'),
  readonly('updatedAt', '更新时间（只读）'),
  readonly('edited', '已编辑标记（只读）'),
  readonly('editedAt', '编辑时间（只读）'),
  readonly('confirmedAt', '确认时间（只读）'),
  readonly('ignoredAt', '忽略时间（只读）'),
  readonly('processedAt', '处理时间（只读）'),
];

const SETTINGS_FIELDS = [
  { key: 'eodTime', label: '下班提醒时间', editable: true, type: 'time' },
  { key: 'reviews', label: '复盘记录（文字内容可编辑）', editable: true, type: 'reviews' },
  readonly('nextProjectNumber', '下一项目编号（只读）'),
  readonly('legacyRevision', '旧版版本号（只读）'),
  readonly('lastEod', '最近下班总结（只读）'),
  readonly('focus', '今日重点（只读）'),
  readonly('templates', '阶段模板设置（只读）'),
  readonly('permissions', '权限范围（只读）'),
  readonly('permission', '权限配置（只读）'),
  readonly('scope', '权限作用域（只读）'),
  readonly('scopes', '权限作用域列表（只读）'),
  readonly('access', '访问范围（只读）'),
  readonly('roles', '角色权限（只读）'),
  readonly('allowWrite', '允许写入配置（只读）'),
  readonly('allowRead', '允许读取配置（只读）'),
  readonly('syncEnabled', '同步开关（只读）'),
  readonly('integrations', '集成配置（只读）'),
  readonly('connectors', '连接器配置（只读）'),
  readonly('credentials', '凭据配置（只读）'),
];

const SCHEMAS = Object.freeze({
  projects: PROJECT_FIELDS,
  tasks: TASK_FIELDS,
  notes: NOTE_FIELDS,
  events: EVENT_FIELDS,
  inbox: INBOX_FIELDS,
  settings: SETTINGS_FIELDS,
});

for (const [kind, fields] of Object.entries(SCHEMAS)) {
  const labels = new Set();
  const keys = new Set();
  for (const field of fields) {
    if (labels.has(field.label)) throw new Error(`字段标签重复: ${kind}.${field.label}`);
    if (keys.has(field.key)) throw new Error(`字段键重复: ${kind}.${field.key}`);
    labels.add(field.label);
    keys.add(field.key);
  }
}

function schemaOf(kind) {
  return SCHEMAS[kind];
}

function knownKeys(kind) {
  return new Set(schemaOf(kind).map(field => field.key));
}

function fieldByKey(kind, key) {
  return schemaOf(kind).find(field => field.key === key) || null;
}

function pickUnknown(kind, row) {
  const known = knownKeys(kind);
  const out = {};
  for (const key of Object.keys(row)) {
    if (!known.has(key)) out[key] = row[key];
  }
  return out;
}

function validateReview(record, index) {
  if (!isPlainObject(record)) throw new Error(`复盘记录[${index}] 必须是对象`);
  assertSafe(record);
  if (typeof record.id !== 'string' || !record.id) throw new Error(`复盘记录[${index}] 缺少有效ID`);
  if (record.type !== 'weekly' && record.type !== 'monthly') throw new Error(`复盘记录[${index}] 类型不合法`);
  if (typeof record.period !== 'string') throw new Error(`复盘记录[${index}] 周期不合法`);
  if (record.type === 'weekly') {
    const match = record.period.match(/^weekly:(\d{4}-\d{2}-\d{2})$/);
    if (!match || !isValidDateKey(match[1])) throw new Error(`复盘记录[${index}] 周周期不合法`);
  } else {
    const match = record.period.match(/^monthly:(\d{4})-(\d{2})$/);
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) throw new Error(`复盘记录[${index}] 月周期不合法`);
  }
  if (typeof record.content !== 'string') throw new Error(`复盘记录[${index}] 内容必须是字符串`);
  if (typeof record.updatedAt !== 'string' || !record.updatedAt || Number.isNaN(Date.parse(record.updatedAt))) {
    throw new Error(`复盘记录[${index}] 更新时间不合法`);
  }
}

function validateFocus(focus) {
  if (!isPlainObject(focus)) throw new Error('今日重点必须是对象');
  assertSafe(focus);
  for (const [date, day] of Object.entries(focus)) {
    if (!isValidDateKey(date)) throw new Error(`今日重点日期不合法：${date}`);
    let items;
    if (Array.isArray(day)) items = day;
    else if (isPlainObject(day) && Array.isArray(day.items)) items = day.items;
    else throw new Error(`今日重点 ${date} 结构不合法`);
    for (const item of items) {
      if (typeof item === 'string') continue;
      if (!isPlainObject(item) || typeof item.taskId !== 'string') throw new Error(`今日重点 ${date} 项不合法`);
      if (hasOwn(item, 'locked') && typeof item.locked !== 'boolean') throw new Error(`今日重点 ${date} 锁定标记不合法`);
    }
  }
}

function validateTemplates(templates) {
  if (!isPlainObject(templates)) throw new Error('阶段模板设置必须是对象');
  assertSafe(templates);
  for (const [type, stages] of Object.entries(templates)) {
    if (typeof type !== 'string' || !type) throw new Error('阶段模板设置类型不合法');
    if (!Array.isArray(stages) || stages.some(stage => typeof stage !== 'string' || !stage)) {
      throw new Error(`阶段模板设置 ${type} 阶段列表不合法`);
    }
  }
}

function validateRow(kind, row, { required = true } = {}) {
  assertObject(row, 'row');
  for (const def of schemaOf(kind)) {
    if (!def.editable) continue;
    const entry = entryOf(row, def.key);
    if (!entry.present) {
      if (required && def.required) throw new Error(`${def.label}不能为空`);
      continue;
    }
    const value = entry.value;
    if (value === undefined) {
      if (required && def.required) throw new Error(`${def.label}不能为空`);
      continue;
    }
    if (value === null) {
      if (def.required) throw new Error(`${def.label}不能为空`);
      continue;
    }
    if (def.type === 'string') {
      if (typeof value !== 'string') throw new Error(`${def.label}必须是字符串`);
      if (def.required && !value.trim()) throw new Error(`${def.label}不能为空`);
    } else if (def.type === 'date') {
      if (typeof value !== 'string') throw new Error(`${def.label}必须是日期字符串`);
      if (!value) {
        if (def.required) throw new Error(`${def.label}不能为空`);
      } else if (!isValidDateKey(value)) {
        throw new Error(`${def.label}日期不合法：${value}`);
      }
    } else if (def.type === 'time') {
      if (typeof value !== 'string') throw new Error(`${def.label}必须是时间字符串`);
      if (value && !isValidTime(value)) throw new Error(`${def.label}时间不合法：${value}`);
    } else if (def.type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`${def.label}必须是布尔值`);
    } else if (def.type === 'enum') {
      if (typeof value !== 'string' || !def.values.includes(value)) throw new Error(`${def.label}取值不合法：${String(value)}`);
      if (def.required && !value) throw new Error(`${def.label}不能为空`);
    } else if (def.type === 'stringArray') {
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(`${def.label}必须是字符串数组`);
    } else if (def.type === 'reviews') {
      if (!Array.isArray(value)) throw new Error(`${def.label}必须是数组`);
      value.forEach(validateReview);
    } else {
      throw new Error(`未知字段类型 ${def.type}`);
    }
  }

  if (kind === 'projects') {
    const typeEntry = entryOf(row, 'type');
    if (!typeEntry.present) {
      if (required) throw new Error('项目类型不能为空');
      return;
    }
    if (typeEntry.value === null || typeEntry.value === undefined) {
      if (required) throw new Error('项目类型不能为空');
      return;
    }
    if (typeof typeEntry.value !== 'string' || !hasOwn(FLOWS, typeEntry.value)) throw new Error(`项目类型不合法：${String(typeEntry.value)}`);
    const stageEntry = entryOf(row, 'stage');
    if (stageEntry.present && stageEntry.value !== null && stageEntry.value !== undefined) {
      if (typeof stageEntry.value !== 'string') throw new Error('当前阶段必须是字符串');
      if (stageEntry.value && !FLOWS[typeEntry.value].includes(stageEntry.value)) {
        throw new Error(`当前阶段「${stageEntry.value}」不属于项目类型「${typeEntry.value}」`);
      }
    }
    const workflow = entryOf(row, 'workflow');
    if (workflow.present && workflow.value !== null && workflow.value !== undefined) {
      if (typeof workflow.value !== 'string') throw new Error('流程类型必须是字符串');
      if (workflow.value && workflow.value !== typeEntry.value) throw new Error('流程类型与项目类型不一致');
    }
  }

  if (kind === 'tasks') {
    const start = entryOf(row, 'scheduledStart');
    const end = entryOf(row, 'scheduledEnd');
    const date = entryOf(row, 'scheduledDate');
    const startText = start.present && typeof start.value === 'string' ? start.value : '';
    const endText = end.present && typeof end.value === 'string' ? end.value : '';
    const dateText = date.present && typeof date.value === 'string' ? date.value : '';
    if ((startText || endText) && !dateText) throw new Error('安排时间必须同时设置安排日期');
    if (startText && endText && timeToMinutes(endText) <= timeToMinutes(startText)) throw new Error('安排结束时间必须晚于开始时间');
  }

  if (kind === 'events') {
    const start = entryOf(row, 'start');
    const end = entryOf(row, 'end');
    const startText = start.present && typeof start.value === 'string' ? start.value : '';
    const endText = end.present && typeof end.value === 'string' ? end.value : '';
    if (endText && !startText) throw new Error('日程设置结束时间时必须设置开始时间');
    if (startText && endText && timeToMinutes(endText) <= timeToMinutes(startText)) throw new Error('日程结束时间必须晚于开始时间');
  }

  if (kind === 'settings') {
    const reviews = entryOf(row, 'reviews');
    if (reviews.present && Array.isArray(reviews.value)) reviews.value.forEach(validateReview);
    const focus = entryOf(row, 'focus');
    if (focus.present && focus.value !== null && focus.value !== undefined) validateFocus(focus.value);
    const templates = entryOf(row, 'templates');
    if (templates.present && templates.value !== null && templates.value !== undefined) validateTemplates(templates.value);
    const lastEod = entryOf(row, 'lastEod');
    if (lastEod.present && lastEod.value !== null && lastEod.value !== undefined && !isPlainObject(lastEod.value)) {
      throw new Error('最近下班总结必须是对象');
    }
    for (const key of ['nextProjectNumber', 'legacyRevision']) {
      const entry = entryOf(row, key);
      if (entry.present && entry.value !== null && entry.value !== undefined) {
        if (!Number.isSafeInteger(entry.value) || entry.value < 0) throw new Error(`${key} 必须是非负整数`);
      }
    }
  }
}

function encodeEditable(def, row) {
  if (!hasOwn(row, def.key)) return MISSING;
  const value = row[def.key];
  if (value === undefined) return UNDEFINED_VALUE;
  if (value === null) return NULL_VALUE;
  if (def.type === 'enum') {
    if (typeof value !== 'string' || !def.values.includes(value)) throw new Error(`${def.label}取值不合法：${String(value)}`);
    return escapeString(encodeEnum(def, value));
  }
  if (def.type === 'string') {
    if (typeof value !== 'string') throw new Error(`${def.label}必须是字符串`);
    return escapeString(value);
  }
  if (def.type === 'date' || def.type === 'time') {
    if (typeof value !== 'string') throw new Error(`${def.label}必须是字符串`);
    return escapeString(value);
  }
  if (def.type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`${def.label}必须是布尔值`);
    return value ? '是' : '否';
  }
  if (def.type === 'stringArray' || def.type === 'reviews') {
    if (!Array.isArray(value)) throw new Error(`${def.label}必须是数组`);
    const text = JSON.stringify(value);
    if (typeof text !== 'string') throw new Error(`无法序列化${def.label}`);
    return text;
  }
  throw new Error(`未知字段类型 ${def.type}`);
}

function decodeEditable(def, raw) {
  if (raw === MISSING) return { present: false, value: undefined };
  if (raw === NULL_VALUE) return { present: true, value: null };
  if (raw === UNDEFINED_VALUE) return { present: true, value: undefined };
  if (raw.startsWith('∅')) throw new Error(`${def.label} 使用了非法保留标记`);
  if (def.type === 'string') {
    const value = unescapeString(raw);
    if (def.required && !value.trim()) throw new Error(`${def.label}不能为空`);
    return { present: true, value };
  }
  if (def.type === 'date') {
    const value = unescapeString(raw);
    if (typeof value !== 'string') throw new Error(`${def.label}必须是日期字符串`);
    if (!value) {
      if (def.required) throw new Error(`${def.label}不能为空`);
    } else if (!isValidDateKey(value)) {
      throw new Error(`${def.label}日期不合法：${value}`);
    }
    return { present: true, value };
  }
  if (def.type === 'time') {
    const value = unescapeString(raw);
    if (typeof value !== 'string') throw new Error(`${def.label}必须是时间字符串`);
    if (value && !isValidTime(value)) throw new Error(`${def.label}时间不合法：${value}`);
    return { present: true, value };
  }
  if (def.type === 'boolean') return { present: true, value: boolFromText(raw) };
  if (def.type === 'enum') {
    const value = decodeEnum(def, raw);
    return { present: true, value };
  }
  if (def.type === 'stringArray') {
    let value;
    try { value = JSON.parse(raw); } catch { throw new Error(`${def.label}必须是合法JSON数组`); }
    assertSafe(value);
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(`${def.label}必须是字符串数组`);
    return { present: true, value };
  }
  throw new Error(`未知字段类型 ${def.type}`);
}

function decodeReviews(raw, baseEntry) {
  if (raw === MISSING) {
    if (baseEntry.present && Array.isArray(baseEntry.value)) throw new Error('复盘记录不可整体删除');
    return { present: false, value: undefined };
  }
  if (raw === NULL_VALUE) {
    if (baseEntry.present && baseEntry.value === null) return { present: true, value: null };
    throw new Error('复盘记录不可置为空值');
  }
  if (raw === UNDEFINED_VALUE) {
    if (baseEntry.present && baseEntry.value === undefined) return { present: true, value: undefined };
    throw new Error('复盘记录不可置为无定义');
  }
  if (raw.startsWith('∅')) throw new Error('复盘记录使用了非法保留标记');
  if (!baseEntry.present || !Array.isArray(baseEntry.value)) throw new Error('不能向不存在的复盘记录写入内容');
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('复盘记录必须是合法JSON数组'); }
  assertSafe(parsed);
  if (!Array.isArray(parsed)) throw new Error('复盘记录必须是数组');
  if (parsed.length !== baseEntry.value.length) throw new Error('复盘记录不可增删条目');
  const out = [];
  for (let i = 0; i < baseEntry.value.length; i += 1) {
    const baseRecord = baseEntry.value[i];
    const nextRecord = parsed[i];
    if (!isPlainObject(baseRecord) || !isPlainObject(nextRecord)) throw new Error(`复盘记录[${i}]结构不合法`);
    const baseKeys = Object.keys(baseRecord);
    const nextKeys = Object.keys(nextRecord);
    if (baseKeys.length !== nextKeys.length || nextKeys.some(key => !hasOwn(baseRecord, key))) {
      throw new Error(`复盘记录[${i}]不可增删字段`);
    }
    const outRecord = {};
    for (const key of baseKeys) {
      if (key === 'content' && typeof baseRecord[key] === 'string') {
        if (typeof nextRecord[key] !== 'string') throw new Error(`复盘记录[${i}]文字必须是字符串`);
        outRecord[key] = nextRecord[key];
      } else {
        if (!deepEqual(baseRecord[key], nextRecord[key])) throw new Error(`复盘记录[${i}]只读字段 ${key} 不可修改`);
        outRecord[key] = cloneValue(baseRecord[key]);
      }
    }
    validateReview(outRecord, i);
    out.push(outRecord);
  }
  return { present: true, value: out };
}

function parseTextLines(text, expectedLabels) {
  if (typeof text !== 'string') throw new Error('同步文本必须是字符串');
  let normalized = text.replace(/\r\n/g, '\n');
  if (normalized.endsWith('\n')) normalized = normalized.slice(0, -1);
  const lines = normalized === '' ? [] : normalized.split('\n');
  const values = new Map();
  for (const [index, line] of lines.entries()) {
    if (line === '') throw new Error(`第 ${index + 1} 行为空`);
    const eq = line.indexOf('=');
    if (eq < 0) throw new Error(`第 ${index + 1} 行缺少 =`);
    const label = line.slice(0, eq).trim();
    if (!label) throw new Error(`第 ${index + 1} 行缺少字段名`);
    let raw = line.slice(eq + 1);
    if (raw.startsWith(' ')) raw = raw.slice(1);
    if (!expectedLabels.has(label)) throw new Error(`未知或不应出现的字段：${label}`);
    if (values.has(label)) throw new Error(`重复字段：${label}`);
    values.set(label, raw);
  }
  for (const label of expectedLabels.keys()) {
    if (!values.has(label)) throw new Error(`缺少字段：${label}`);
  }
  return values;
}

function expectedLabelsFor(kind, base) {
  const labels = new Set();
  const defs = schemaOf(kind);
  const unknown = pickUnknown(kind, base);
  for (const def of defs) {
    if (def.editable || hasOwn(base, def.key)) labels.add(def.label);
  }
  if (Object.keys(unknown).length) labels.add(UNKNOWN_FIELDS_LABEL);
  return { labels, unknown };
}

export function encode(kind, row) {
  assertKind(kind);
  assertObject(row, 'row');
  const defs = schemaOf(kind);
  const lines = [];
  for (const def of defs) {
    if (def.editable) {
      lines.push(`${def.label} = ${encodeEditable(def, row)}`);
    } else if (hasOwn(row, def.key)) {
      lines.push(`${def.label} = ${encodeReadonly(def, row[def.key])}`);
    }
  }
  const unknown = pickUnknown(kind, row);
  if (Object.keys(unknown).length) {
    const text = JSON.stringify(unknown);
    if (typeof text !== 'string') throw new Error('无法序列化未识别字段');
    lines.push(`${UNKNOWN_FIELDS_LABEL} = ${text}`);
  }
  return lines.join('\n');
}

function publicEntryFor(kind, def, raw, baseEntry) {
  if (def.editable) {
    if (def.type === 'reviews') return decodeReviews(raw, baseEntry);
    return decodeEditable(def, raw);
  }
  const expected = encodeReadonly(def, baseEntry.value);
  if (raw !== expected) throw new Error(`只读字段不可修改：${def.label}`);
  return baseEntry.present ? { present: true, value: cloneValue(baseEntry.value) } : { present: false, value: undefined };
}

function applyDecodeLinkage(kind, base, decodedMap) {
  const baseStatus = entryOf(base, 'status');
  const statusOut = decodedMap.get('status');
  const statusChanged = statusOut ? !sameEntry(statusOut, baseStatus) : false;
  const statusValue = statusOut && statusOut.present && typeof statusOut.value === 'string' ? statusOut.value : undefined;

  if (kind === 'tasks' && statusChanged && statusValue) {
    if (hasOwn(base, 'done')) {
      decodedMap.set('done', { present: true, value: statusValue === 'done', readonlyOverride: true });
    }
    if (hasOwn(base, 'waiting')) {
      const wait = decodedMap.get('waiting') || entryOf(base, 'waiting');
      let desired;
      if (statusValue === 'done') desired = false;
      else if (statusValue === 'waiting') desired = true;
      else if (baseStatus.present && baseStatus.value === 'waiting') desired = false;
      if (desired !== undefined) decodedMap.set('waiting', { present: true, value: desired });
    }
  }

  if (kind === 'projects' && statusChanged && statusValue) {
    if (hasOwn(base, 'archived')) {
      decodedMap.set('archived', { present: true, value: statusValue === 'archived', readonlyOverride: true });
    }
    if (statusValue === 'archived' && hasOwn(base, 'waiting')) {
      const wait = decodedMap.get('waiting') || entryOf(base, 'waiting');
      if (wait.present && wait.value === true) decodedMap.set('waiting', { present: true, value: false });
    }
  }
}

export function decode(kind, text, base) {
  assertKind(kind);
  assertObject(base, 'base');
  const { labels, unknown } = expectedLabelsFor(kind, base);
  const rawValues = parseTextLines(text, labels);
  const defs = schemaOf(kind);
  const decodedMap = new Map();

  for (const def of defs) {
    const baseEntry = entryOf(base, def.key);
    if (def.editable) {
      const raw = rawValues.get(def.label);
      decodedMap.set(def.key, publicEntryFor(kind, def, raw, baseEntry));
    } else if (hasOwn(base, def.key)) {
      const raw = rawValues.get(def.label);
      const result = publicEntryFor(kind, def, raw, baseEntry);
      if (!result.present) throw new Error(`只读字段缺失：${def.label}`);
      decodedMap.set(def.key, result);
    }
  }

  if (Object.keys(unknown).length) {
    const expected = JSON.stringify(unknown);
    const raw = rawValues.get(UNKNOWN_FIELDS_LABEL);
    if (raw !== expected) throw new Error('未识别只读字段不可修改');
  }

  applyDecodeLinkage(kind, base, decodedMap);

  const result = {};
  for (const key of Object.keys(base)) {
    const def = fieldByKey(kind, key);
    if (!def) {
      result[key] = cloneValue(base[key]);
      continue;
    }
    if (def.editable) {
      const decoded = decodedMap.get(key);
      if (decoded && decoded.present) result[key] = cloneValue(decoded.value);
      continue;
    }
    const decoded = decodedMap.get(key);
    if (decoded && decoded.present) result[key] = cloneValue(decoded.value);
  }
  for (const def of defs) {
    if (!def.editable || hasOwn(base, def.key)) continue;
    const decoded = decodedMap.get(def.key);
    if (decoded && decoded.present) result[def.key] = cloneValue(decoded.value);
  }

  validateRow(kind, result);
  return result;
}

function conflictField(def, key) {
  return `字段双改冲突：${def ? def.label : key}（${key}），保留本地值`;
}

function conflictReadonly(def, key) {
  return `只读字段被修改：${def ? def.label : key}（${key}），保留基准值`;
}

function pushUnique(list, message) {
  if (!list.includes(message)) list.push(message);
}

function validateReviewsMerge(baseReviews, mergedReviews) {
  if (!Array.isArray(baseReviews) || !Array.isArray(mergedReviews)) throw new Error('复盘记录结构不可修改');
  if (baseReviews.length !== mergedReviews.length) throw new Error('复盘记录不可增删条目');
  for (let i = 0; i < baseReviews.length; i += 1) {
    const b = baseReviews[i];
    const n = mergedReviews[i];
    if (!isPlainObject(b) || !isPlainObject(n)) throw new Error('复盘记录结构不合法');
    const bKeys = Object.keys(b);
    if (bKeys.length !== Object.keys(n).length || Object.keys(n).some(key => !hasOwn(b, key))) throw new Error('复盘记录不可增删字段');
    for (const key of bKeys) {
      if (key === 'content' && typeof b[key] === 'string') {
        if (typeof n[key] !== 'string') throw new Error('复盘文字必须是字符串');
      } else if (!deepEqual(b[key], n[key])) {
        throw new Error(`复盘记录只读字段 ${key} 不可修改`);
      }
    }
  }
}

function applyMergeLinkage(kind, base, local, remote, row, conflicts) {
  const baseStatus = entryOf(base, 'status');
  const rowStatus = entryOf(row, 'status');
  const statusChanged = !sameEntry(rowStatus, baseStatus);
  const statusValue = rowStatus.present && typeof rowStatus.value === 'string' ? rowStatus.value : undefined;
  const localStatusChanged = !sameEntry(entryOf(local, 'status'), baseStatus);
  const remoteStatusChanged = !sameEntry(entryOf(remote, 'status'), baseStatus);

  if (kind === 'tasks') {
    if (statusChanged && statusValue) {
      if (hasOwn(base, 'done') || hasOwn(row, 'done')) {
        const desiredDone = statusValue === 'done';
        const currentDone = entryOf(row, 'done');
        if (!currentDone.present || currentDone.value !== desiredDone) {
          row.done = desiredDone;
        }
      }
      if (hasOwn(row, 'waiting')) {
        let desired;
        if (statusValue === 'done') desired = false;
        else if (statusValue === 'waiting') desired = true;
        else if (baseStatus.present && baseStatus.value === 'waiting') desired = false;
        if (desired !== undefined && row.waiting !== desired) {
          const localWaitingChanged = !sameEntry(entryOf(local, 'waiting'), entryOf(base, 'waiting'));
          const remoteWaitingChanged = !sameEntry(entryOf(remote, 'waiting'), entryOf(base, 'waiting'));
          if ((localStatusChanged && remoteWaitingChanged) || (remoteStatusChanged && localWaitingChanged)) {
            pushUnique(conflicts, '联动冲突：任务状态与等待标记被两端分别修改，已按状态同步等待标记');
          }
          row.waiting = desired;
        }
      }
    }
    if (statusValue === 'done' && hasOwn(row, 'waiting') && row.waiting === true) {
      const localWaitingChanged = !sameEntry(entryOf(local, 'waiting'), entryOf(base, 'waiting'));
      const remoteWaitingChanged = !sameEntry(entryOf(remote, 'waiting'), entryOf(base, 'waiting'));
      if (localWaitingChanged || remoteWaitingChanged || statusChanged) {
        pushUnique(conflicts, '联动风险：任务状态为已完成但等待标记为是');
      }
    }
    if (statusValue === 'done' && hasOwn(row, 'done') && row.done === false) {
      if (localStatusChanged || remoteStatusChanged) pushUnique(conflicts, '联动风险：任务状态为已完成但旧完成标记为否');
    }
    if (statusValue === 'waiting' && hasOwn(row, 'waiting') && row.waiting !== true) {
      const localWaitingChanged = !sameEntry(entryOf(local, 'waiting'), entryOf(base, 'waiting'));
      const remoteWaitingChanged = !sameEntry(entryOf(remote, 'waiting'), entryOf(base, 'waiting'));
      if (localWaitingChanged || remoteWaitingChanged || statusChanged) {
        pushUnique(conflicts, '联动风险：任务状态为等待中但等待标记不是是');
      }
    }
    if (statusValue === 'waiting' && hasOwn(row, 'done') && row.done === true) {
      if (localStatusChanged || remoteStatusChanged || !sameEntry(entryOf(local, 'done'), entryOf(base, 'done')) || !sameEntry(entryOf(remote, 'done'), entryOf(base, 'done'))) {
        pushUnique(conflicts, '联动风险：任务状态为等待中但旧完成标记为是');
      }
    }
  }

  if (kind === 'projects') {
    if (statusChanged && statusValue) {
      if (hasOwn(base, 'archived') || hasOwn(row, 'archived')) {
        const desiredArchived = statusValue === 'archived';
        const currentArchived = entryOf(row, 'archived');
        if (!currentArchived.present || currentArchived.value !== desiredArchived) row.archived = desiredArchived;
      }
      if (statusValue === 'archived' && hasOwn(row, 'waiting') && row.waiting === true) {
        const localWaitingChanged = !sameEntry(entryOf(local, 'waiting'), entryOf(base, 'waiting'));
        const remoteWaitingChanged = !sameEntry(entryOf(remote, 'waiting'), entryOf(base, 'waiting'));
        if ((localStatusChanged && remoteWaitingChanged) || (remoteStatusChanged && localWaitingChanged)) {
          pushUnique(conflicts, '联动冲突：项目状态与等待标记被两端分别修改，已按归档状态同步等待标记');
        }
        row.waiting = false;
      }
    }
    if (statusValue === 'archived' && hasOwn(row, 'waiting') && row.waiting === true) {
      const localWaitingChanged = !sameEntry(entryOf(local, 'waiting'), entryOf(base, 'waiting'));
      const remoteWaitingChanged = !sameEntry(entryOf(remote, 'waiting'), entryOf(base, 'waiting'));
      if (localWaitingChanged || remoteWaitingChanged || statusChanged) {
        pushUnique(conflicts, '联动风险：项目已归档但等待反馈为是');
      }
    }

    const typeEntry = entryOf(row, 'type');
    if (typeEntry.present && typeof typeEntry.value === 'string' && hasOwn(FLOWS, typeEntry.value)) {
      const stageEntry = entryOf(row, 'stage');
      if (stageEntry.present && typeof stageEntry.value === 'string' && stageEntry.value && !FLOWS[typeEntry.value].includes(stageEntry.value)) {
        pushUnique(conflicts, `联动冲突：项目类型「${typeEntry.value}」与阶段「${stageEntry.value}」不匹配`);
        const validStage = value => typeof value === 'string' && (value === '' || FLOWS[typeEntry.value].includes(value));
        const localTypeChanged = !sameEntry(entryOf(local, 'type'), entryOf(base, 'type'));
        const remoteTypeChanged = !sameEntry(entryOf(remote, 'type'), entryOf(base, 'type'));
        let replacement = null;
        if (localTypeChanged) {
          const entry = entryOf(local, 'stage');
          if (!entry.present || validStage(entry.value)) replacement = entry;
        } else if (remoteTypeChanged) {
          const entry = entryOf(remote, 'stage');
          if (!entry.present || validStage(entry.value)) replacement = entry;
        }
        if (!replacement) {
          const baseStage = entryOf(base, 'stage');
          if (baseStage.present && validStage(baseStage.value)) replacement = baseStage;
          else replacement = hasOwn(row, 'stage') ? { present: true, value: '' } : { present: false, value: undefined };
        }
        if (replacement.present) row.stage = replacement.value;
        else delete row.stage;
      }
    }
  }
}

export function merge(kind, base, local, remote) {
  assertKind(kind);
  assertObject(base, 'base');
  assertObject(local, 'local');
  assertObject(remote, 'remote');

  const conflicts = [];
  const keys = [];
  const seen = new Set();
  for (const object of [base, local, remote]) {
    for (const key of Object.keys(object)) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }

  const row = {};
  for (const key of keys) {
    const def = fieldByKey(kind, key);
    const baseEntry = entryOf(base, key);
    const localEntry = entryOf(local, key);
    const remoteEntry = entryOf(remote, key);

    if (!def) {
      if (!baseEntry.present) {
        if (localEntry.present || remoteEntry.present) pushUnique(conflicts, conflictReadonly(null, key));
        continue;
      }
      if (!sameEntry(localEntry, baseEntry) || !sameEntry(remoteEntry, baseEntry)) {
        pushUnique(conflicts, conflictReadonly(null, key));
      }
      row[key] = cloneValue(baseEntry.value);
      continue;
    }

    if (!def.editable) {
      if (!baseEntry.present) {
        if (localEntry.present || remoteEntry.present) pushUnique(conflicts, conflictReadonly(def, key));
        continue;
      }
      if (def.linked) {
        // Linked readonly fields are reconciled from the merged status below.
        row[key] = cloneValue(baseEntry.value);
        continue;
      }
      if (!sameEntry(localEntry, baseEntry) || !sameEntry(remoteEntry, baseEntry)) {
        pushUnique(conflicts, conflictReadonly(def, key));
      }
      row[key] = cloneValue(baseEntry.value);
      continue;
    }

    const localChanged = !sameEntry(localEntry, baseEntry);
    const remoteChanged = !sameEntry(remoteEntry, baseEntry);
    let chosen;
    if (!localChanged && !remoteChanged) chosen = baseEntry;
    else if (localChanged && !remoteChanged) chosen = localEntry;
    else if (!localChanged && remoteChanged) chosen = remoteEntry;
    else if (sameEntry(localEntry, remoteEntry)) chosen = localEntry;
    else {
      chosen = localEntry;
      pushUnique(conflicts, conflictField(def, key));
    }
    if (chosen.present) row[key] = cloneValue(chosen.value);
  }

  // Readonly linked legacy flags changed on their own are still rejected.
  for (const key of keys) {
    const def = fieldByKey(kind, key);
    if (!def || def.editable || !def.linked) continue;
    const baseEntry = entryOf(base, key);
    if (!baseEntry.present) continue;
    const localEntry = entryOf(local, key);
    const remoteEntry = entryOf(remote, key);
    const statusEntry = entryOf(base, 'status');
    const localStatusChanged = !sameEntry(entryOf(local, 'status'), statusEntry);
    const remoteStatusChanged = !sameEntry(entryOf(remote, 'status'), statusEntry);
    if (!localStatusChanged && !remoteStatusChanged) {
      if (!sameEntry(localEntry, baseEntry) || !sameEntry(remoteEntry, baseEntry)) {
        pushUnique(conflicts, conflictReadonly(def, key));
      }
    }
  }

  applyMergeLinkage(kind, base, local, remote, row, conflicts);

  if (kind === 'settings') {
    if (hasOwn(base, 'reviews')) {
      if (!hasOwn(row, 'reviews')) throw new Error('复盘记录不可整体删除');
      if (Object.is(base.reviews, row.reviews)) {
        // identical reference or primitive null-like value: fine if unchanged
      } else if (Array.isArray(base.reviews) || Array.isArray(row.reviews)) {
        validateReviewsMerge(base.reviews, row.reviews);
      } else if (!deepEqual(base.reviews, row.reviews)) {
        throw new Error('复盘记录结构不可修改');
      }
    } else if (hasOwn(row, 'reviews')) {
      throw new Error('不能向不存在的复盘记录写入内容');
    }
  }

  validateRow(kind, row, { required: false });
  return { row, conflicts };
}
