#!/usr/bin/env node
/**
 * 将上一公开版（v0.3.1）导出的 JSON 备份转换为 0.4.0 现有网页预检导入字段。
 *
 * 推荐用法（显式指定 -o 原子落盘）：
 *   node scripts/convert-legacy-json.mjs <旧版备份.json> -o <转换后.json>
 *
 * 不访问数据库、不修改输入文件、不更改 0.4.0 导入入口与冲突策略。
 * 全部记录通过校验后才原子写出目标文件；任何错误或字段冲突均退出非 0 且不留下半成品。
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const USAGE = `用法: node scripts/convert-legacy-json.mjs <input.json> [选项]

推荐显式使用 -o 落盘（原子替换、防覆盖）；不要用 shell 的 > 重定向（失败时会生成 0 字节或截断已有文件）。
省略 -o 时脚本在成功后才写标准输出（供程序管道调用），仍建议调用方自行原子落盘。

选项:
  -o, --out <path>                 输出文件路径（原子写入；缺省写标准输出）
      --force                      允许覆盖已存在的输出文件（绝不覆盖输入文件）
      --allow-unmapped-extras      显式允许跳过非空 inbox / documents（默认报错以防静默丢值）
      --allow-unmapped-project-fields
                                   显式允许放弃无现行导入字段的项目 owner/waiting/waitingFor/followUp
                                   （默认报错并列出字段与数量；放行后仍逐项给出具体警告）
      --strict-refs                若记录引用不在 projects 内的 projectId 则报错（默认警告）
  -h, --help                       显示帮助

转换后请用 0.4.0「设置 → 备份与迁移 → 从文件导入」（JSON 备份），先预览确认错误为 0，再按冲突策略确认导入。`;

export class ConversionError extends Error {
  constructor(errors, warnings = []) {
    const list = Array.isArray(errors) ? errors : [String(errors)];
    super(list.join('\n'));
    this.name = 'ConversionError';
    this.errors = list;
    this.warnings = warnings;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (typeof value === 'number') return Number.isFinite(value);
  return true;
}

function entryLabel(kind, index, item) {
  const id = isPlainObject(item) && typeof item.id === 'string' && item.id.trim() ? ` id=${item.id}` : '';
  const name =
    isPlainObject(item) && typeof item.name === 'string' && item.name.trim()
      ? ` name=${item.name.slice(0, 30)}`
      : isPlainObject(item) && typeof item.title === 'string' && item.title.trim()
        ? ` title=${item.title.slice(0, 30)}`
        : '';
  return `${kind}[${index}]${id}${name}`;
}

function shortVal(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

function parseBool(value, label, field, errors) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value !== 0;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', '是', '已完成', '完成'].includes(s)) return true;
    if (['false', '0', 'no', 'n', '否'].includes(s)) return false;
  }
  errors.push(`${label}: 布尔字段 ${field} 取值无法识别: ${JSON.stringify(value)}`);
  return undefined;
}

function isValidYmd(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 纯日期字段必须整体是合法的 YYYY-MM-DD（禁止截断或容忍尾随字符）。 */
function normalizeDate(value, label, field, errors) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    errors.push(`${label}: 日期字段 ${field} 类型错误（应为 YYYY-MM-DD 字符串）: ${JSON.stringify(value)}`);
    return '';
  }
  const s = value.trim();
  if (!isValidYmd(s)) {
    errors.push(`${label}: 日期字段 ${field} 不是有效的 YYYY-MM-DD: ${JSON.stringify(value)}`);
    return '';
  }
  return s;
}

/**
 * 严格时间校验：
 * - 纯时间：HH:mm（或无损的 HH:mm:00）；非零秒数与非法小时/分/秒一律拒绝。
 * - 当 allowIso=true 时（仅旧版 start/end）额外接受完整 ISO 日期时间
 *   YYYY-MM-DDTHH:mm(:ss)(.SSS)?(Z|±HH:mm)? 或空格分隔形式，整串锚定不允许尾随垃圾，
 *   返回 { time, date } 供调用方交叉核对日期部分。
 */
function parseTimeStrict(value, label, field, errors, allowIso) {
  if (value === undefined || value === null || value === '') return { time: '', date: '' };
  if (typeof value !== 'string') {
    errors.push(`${label}: 时间字段 ${field} 类型错误（应为字符串）: ${JSON.stringify(value)}`);
    return { time: '', date: '' };
  }
  const s = value.trim();
  const plain = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (plain) {
    const hh = Number(plain[1]);
    const mm = Number(plain[2]);
    if (hh > 23 || mm > 59) {
      errors.push(`${label}: 时间字段 ${field} 时分超出有效范围: ${JSON.stringify(value)}`);
      return { time: '', date: '' };
    }
    if (plain[3] !== undefined && plain[3] !== '00') {
      errors.push(`${label}: 时间字段 ${field} 含非零秒数（现行导入字段为 HH:mm 精度，拒绝静默截断）: ${JSON.stringify(value)}`);
      return { time: '', date: '' };
    }
    return { time: `${plain[1]}:${plain[2]}`, date: '' };
  }
  if (allowIso) {
    const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/i.exec(s);
    if (iso) {
      const ymd = iso[1];
      const hh = Number(iso[2]);
      const mm = Number(iso[3]);
      const sec = iso[4] !== undefined ? Number(iso[4]) : 0;
      if (!isValidYmd(ymd)) {
        errors.push(`${label}: ${field} 的日期部分不是有效日期: ${JSON.stringify(value)}`);
        return { time: '', date: '' };
      }
      if (hh > 23 || mm > 59 || sec > 59) {
        errors.push(`${label}: ${field} 的时分秒超出有效范围: ${JSON.stringify(value)}`);
        return { time: '', date: '' };
      }
      if (sec !== 0 || iso[5] !== undefined) {
        errors.push(`${label}: ${field} 含非零秒或小数秒（现行导入字段为 HH:mm 精度，拒绝截断）: ${JSON.stringify(value)}`);
        return { time: '', date: '' };
      }
      if (iso[6] && iso[6].toUpperCase() !== 'Z') {
        const tz = /^[+-](\d{2}):(\d{2})$/.exec(iso[6]);
        if (!tz || Number(tz[1]) > 23 || Number(tz[2]) > 59) {
          errors.push(`${label}: ${field} 的时区偏移无效: ${JSON.stringify(value)}`);
          return { time: '', date: '' };
        }
      }
      return { time: `${iso[2]}:${iso[3]}`, date: ymd };
    }
  }
  errors.push(
    `${label}: 时间字段 ${field} 格式非法${allowIso ? '（应为 HH:mm 或完整 ISO 日期时间）' : '（应为 HH:mm）'}: ${JSON.stringify(value)}`
  );
  return { time: '', date: '' };
}

function normalizeNewTime(value, label, field, errors) {
  return parseTimeStrict(value, label, field, errors, false).time;
}

function normalizeLegacyTime(value, label, field, errors) {
  return parseTimeStrict(value, label, field, errors, true);
}

/** 同义多字段一致性检查：任一非空值非法即记错；多个非空归一化值不同则记冲突错误。 */
function consistentString(obj, keys, label, errors, normalize = null) {
  const found = [];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key) || !hasValue(obj[key])) continue;
    const raw = obj[key];
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      errors.push(`${label}: 字段 ${key} 类型错误: ${JSON.stringify(raw)}`);
      continue;
    }
    if (typeof raw === 'number' && normalize) {
      errors.push(`${label}: 字段 ${key} 应为字符串，不接收数值时间/日期: ${raw}`);
      continue;
    }
    const text = String(raw).trim();
    if (!text) continue;
    const norm = normalize ? normalize(text, label, key, errors) : text;
    if (norm) found.push({ key, norm });
  }
  if (found.length === 0) return '';
  const distinct = [...new Set(found.map((f) => f.norm))];
  if (distinct.length > 1) {
    errors.push(
      `${label}: 字段冲突 ${found.map((f) => `${f.key}=${JSON.stringify(obj[f.key])}`).join(', ')}（归一化结果不一致）`
    );
    return '';
  }
  return found[0].norm;
}

function normalizeOptionalId(raw, label, errors) {
  if (!hasValue(raw)) return undefined;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    errors.push(`${label}: id 类型错误`);
    return undefined;
  }
  const id = String(raw).trim();
  if (!id || id.length > 120) {
    errors.push(`${label}: id 为空或超过 120 字符（导入器会截断）: ${id.length}`);
    return undefined;
  }
  return id;
}

const STATUS_ALIASES = {
  todo: 'todo', pending: 'todo', open: 'todo', 待办: 'todo',
  doing: 'doing', active: 'doing', in_progress: 'doing', 进行中: 'doing',
  waiting: 'waiting', wait: 'waiting', blocked: 'waiting', 等待: 'waiting', 等待中: 'waiting',
  done: 'done', completed: 'done', complete: 'done', 已完成: 'done', 完成: 'done',
  cancelled: 'cancelled', canceled: 'cancelled', 已取消: 'cancelled', 取消: 'cancelled',
};

function summarizeProjectUnmapped(field, entries) {
  const detail = entries
    .slice(0, 8)
    .map((e) => `${e.project}(${shortVal(e.value)})`)
    .join('、');
  const more = entries.length > 8 ? ` 等共 ${entries.length} 个项目` : `共 ${entries.length} 个项目`;
  return `项目字段 ${field}：${entries.length} 处非空值，涉及 ${more} -> ${detail}`;
}

export function convertLegacyBackup(input, options = {}) {
  if (!isPlainObject(input)) throw new ConversionError('输入 JSON 顶层必须是对象');
  const source = 'state' in input ? input.state : input;
  if (!isPlainObject(source)) throw new ConversionError('state 字段存在但不是对象');

  const arrays = { projects: [], tasks: [], events: [], notes: [] };
  const errors = [];
  const warnings = [];
  let foundAny = false;
  for (const key of Object.keys(arrays)) {
    const val = source[key];
    if (val === undefined || val === null) continue;
    foundAny = true;
    if (!Array.isArray(val)) errors.push(`字段 ${key} 必须是数组`);
    else arrays[key] = val;
  }
  if (!foundAny) errors.push('输入中未找到 projects / tasks / events / notes 任何数组');

  const stats = { tasksMappedToWaiting: 0, eventsMappedTimes: 0 };
  const extraIgnored = {};
  for (const key of ['inbox', 'documents']) {
    const val = key === 'documents' ? (input.documents ?? source.documents) : (input.inbox ?? source.inbox);
    if (val === undefined || val === null) continue;
    const count = Array.isArray(val) ? val.length : 1;
    if (count > 0 || (isPlainObject(val) && Object.keys(val).length > 0)) {
      extraIgnored[key] = count;
      const msg = `${key} 含 ${count} 项数据，0.4.0 JSON 预检导入入口不支持该集合`;
      if (!options.allowUnmappedExtras) errors.push(`${msg}（如确认放弃请加 --allow-unmapped-extras）`);
      else warnings.push(`已按 --allow-unmapped-extras 明确跳过：${msg}`);
    }
  }
  const settingsVal = source.settings ?? input.settings;
  if (isPlainObject(settingsVal) && Object.keys(settingsVal).length > 0) {
    warnings.push(`旧备份 settings（${Object.keys(settingsVal).length} 个设置键）不属于 JSON 导入字段，未写入导入文件（请在新版设置页核对）`);
  }

  const projectUnmapped = { owner: [], waiting: [], waitingFor: [], followUp: [] };
  const projectIds = new Set();
  const projects = [];
  for (let i = 0; i < arrays.projects.length; i += 1) {
    const raw = arrays.projects[i];
    const label = entryLabel('projects', i, raw);
    if (!isPlainObject(raw)) {
      errors.push(`${label}: 必须是对象`);
      continue;
    }
    const pName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : label;
    if (hasValue(raw.owner)) projectUnmapped.owner.push({ project: pName, value: raw.owner });
    const pWaiting = parseBool(raw.waiting, label, 'waiting', errors);
    if (pWaiting === true) projectUnmapped.waiting.push({ project: pName, value: true });
    if (hasValue(raw.waitingFor)) projectUnmapped.waitingFor.push({ project: pName, value: raw.waitingFor });
    if (hasValue(raw.followUp)) projectUnmapped.followUp.push({ project: pName, value: raw.followUp });

    const id = normalizeOptionalId(raw.id, label, errors);
    if (id) {
      if (projectIds.has(id)) errors.push(`${label}: 项目 id 在文件内重复: ${id}（去重策略会丢弃其中一条）`);
      projectIds.add(id);
    }
    const name = consistentString(raw, ['name', '项目名称', 'projectName'], label, errors);
    if (!name) errors.push(`${label}: 缺少项目名称 name`);
    else if (name.length > 200) errors.push(`${label}: 项目名称超过 200 字符`);

    const due = consistentString(raw, ['dueDate', 'due_date', 'due'], label, errors, normalizeDate);
    const bidDue = raw.bidDue ? normalizeDate(raw.bidDue, label, 'bidDue', errors) : '';
    const finalDue = due || bidDue;
    if (due && bidDue && due !== bidDue) {
      warnings.push(`${label}: due=${due} 与 bidDue=${bidDue} 不同，已保留 due 作为截止日期（投标截止日请在新版自行核对）`);
    }

    const aiRaw = raw.aiScopePolicy ?? raw.ai_scope_policy;
    const hasAiPolicy = raw.aiScopePolicy !== undefined || raw.ai_scope_policy !== undefined;
    let aiScopePolicy;
    if (hasAiPolicy) {
      if (aiRaw === 'normal' || aiRaw === 'isolated') {
        aiScopePolicy = aiRaw;
      } else if (isPlainObject(aiRaw) && ('excludeFromGlobalAi' in aiRaw || 'forbidCrossProject' in aiRaw)) {
        aiScopePolicy = aiRaw.excludeFromGlobalAi === true || aiRaw.forbidCrossProject === true ? 'isolated' : 'normal';
      } else {
        errors.push(`${label}: aiScopePolicy 取值无效: ${JSON.stringify(aiRaw)}`);
      }
    }
    if (raw.excludeFromGlobalAi !== undefined || raw.forbidCrossProject !== undefined) {
      const legacyExclude = parseBool(raw.excludeFromGlobalAi ?? raw.forbidCrossProject, label, 'excludeFromGlobalAi', errors);
      const legacyPolicy = legacyExclude ? 'isolated' : 'normal';
      if (aiScopePolicy && aiScopePolicy !== legacyPolicy) {
        errors.push(`${label}: 字段冲突 aiScopePolicy=${aiScopePolicy} 与 excludeFromGlobalAi=${legacyExclude}`);
      }
      aiScopePolicy = aiScopePolicy ?? legacyPolicy;
    }

    const item = {
      name,
      client: consistentString(raw, ['client'], label, errors),
      type: consistentString(raw, ['type'], label, errors) || '通用项目',
      stage: consistentString(raw, ['stage'], label, errors) || '进行中',
      status: consistentString(raw, ['status'], label, errors) || 'active',
      priority: consistentString(raw, ['priority'], label, errors) || '中',
      risk: consistentString(raw, ['risk'], label, errors) || '低',
      progressSummary: consistentString(raw, ['progressSummary', 'progress_summary', 'progress'], label, errors),
      nextStep: consistentString(raw, ['nextStep', 'next_step'], label, errors),
      dueDate: finalDue,
    };
    if (id) item.id = id;
    if (aiScopePolicy) item.aiScopePolicy = aiScopePolicy;
    if (Array.isArray(raw.modules)) item.modules = raw.modules;
    if (raw.visibility === 'private' || raw.visibility === 'shared') item.visibility = raw.visibility;
    projects.push(item);
  }

  // 项目 owner/waiting/waitingFor/followUp 在 0.4.0 现有导入入口中无等价可导入字段（导入器不透传 extra），
  // 默认拦截并列出字段与数量；显式放行时仍逐项给出含数量、项目与取值的具体警告。
  const unmappedSummaries = Object.keys(projectUnmapped)
    .filter((field) => projectUnmapped[field].length > 0)
    .map((field) => summarizeProjectUnmapped(field, projectUnmapped[field]));
  if (unmappedSummaries.length > 0) {
    if (options.allowUnmappedProjectFields) {
      for (const s of unmappedSummaries) {
        warnings.push(`已按 --allow-unmapped-project-fields 明确放弃导入（现有导入字段无等价项）：${s}`);
      }
    } else {
      for (const s of unmappedSummaries) {
        errors.push(`无法映射且无现行导入字段的项目级信息（默认拦截以防静默丢失）：${s}。可改用 SQLite 离线迁移，或确认放弃后加 --allow-unmapped-project-fields（仍会输出具体警告）`);
      }
    }
  }

  const tasks = [];
  const taskIds = new Set();
  for (let i = 0; i < arrays.tasks.length; i += 1) {
    const raw = arrays.tasks[i];
    const label = entryLabel('tasks', i, raw);
    if (!isPlainObject(raw)) {
      errors.push(`${label}: 必须是对象`);
      continue;
    }
    const id = normalizeOptionalId(raw.id, label, errors);
    if (id) {
      if (taskIds.has(id)) errors.push(`${label}: 任务 id 在文件内重复: ${id}`);
      taskIds.add(id);
    }
    const title = consistentString(raw, ['title'], label, errors);
    if (!title) errors.push(`${label}: 缺少任务标题 title`);
    else if (title.length > 400) errors.push(`${label}: 任务标题超过 400 字符`);

    const done = parseBool(raw.done ?? raw.completed, label, 'done', errors) ?? false;
    const waiting = parseBool(raw.waiting ?? raw['等待中'], label, 'waiting', errors) ?? false;
    const statusRaw = consistentString(raw, ['status'], label, errors);
    let baseStatus = 'todo';
    if (statusRaw) {
      const mapped = STATUS_ALIASES[statusRaw] ?? STATUS_ALIASES[statusRaw.toLowerCase()];
      if (!mapped) errors.push(`${label}: 不支持的任务状态 status=${JSON.stringify(statusRaw)}`);
      else baseStatus = mapped;
    }

    let status;
    if (baseStatus === 'cancelled') {
      if (done) errors.push(`${label}: 状态冲突 status=cancelled 与 done=true`);
      status = 'cancelled';
    } else if (baseStatus === 'done' || done) {
      status = 'done';
    } else if (baseStatus === 'waiting' || waiting) {
      status = 'waiting';
      if (baseStatus !== 'waiting') stats.tasksMappedToWaiting += 1;
    } else {
      status = baseStatus;
    }

    const projectId = consistentString(raw, ['projectId', 'project_id'], label, errors);
    const projectName = consistentString(raw, ['projectName', 'project_name'], label, errors);
    if (projectId && !projectIds.has(projectId)) {
      const msg = `${label}: projectId=${projectId} 不在本文件 projects 中（若目标库无此 ID，导入会报项目不存在）`;
      if (options.strictRefs) errors.push(msg);
      else warnings.push(msg);
    }

    const item = {
      title,
      status,
      done: status === 'done',
      waiting: status === 'waiting',
      module: consistentString(raw, ['module'], label, errors),
      priority: consistentString(raw, ['priority'], label, errors) || '中',
      dueDate: consistentString(raw, ['dueDate', 'due_date', 'due'], label, errors, normalizeDate),
      followUpDate: consistentString(raw, ['followUpDate', 'follow_up_date', 'followUp', 'followup'], label, errors, normalizeDate),
      waitingFor: consistentString(raw, ['waitingFor', 'waiting_for'], label, errors),
      scheduledDate: consistentString(raw, ['scheduledDate', 'scheduled_date'], label, errors, normalizeDate),
      scheduledStart: consistentString(raw, ['scheduledStart', 'scheduled_start'], label, errors, normalizeNewTime),
      scheduledEnd: consistentString(raw, ['scheduledEnd', 'scheduled_end'], label, errors, normalizeNewTime),
      pinnedTop3Date: consistentString(raw, ['pinnedTop3Date', 'pinned_top3_date'], label, errors, normalizeDate),
      note: consistentString(raw, ['note', 'notes'], label, errors),
    };
    if (id) item.id = id;
    if (projectId) item.projectId = projectId;
    else if (projectName) item.projectName = projectName;
    if (typeof raw.delayReason === 'string' && raw.delayReason.trim()) {
      const reason = raw.delayReason.trim();
      if (!item.note) item.note = `延期原因：${reason}`;
      else if (!item.note.includes(reason)) item.note = `${item.note}\n延期原因：${reason}`;
      warnings.push(`${label}: 旧字段 delayReason 已并入 note 保留`);
    }
    tasks.push(item);
  }

  const events = [];
  const eventIds = new Set();
  for (let i = 0; i < arrays.events.length; i += 1) {
    const raw = arrays.events[i];
    const label = entryLabel('events', i, raw);
    if (!isPlainObject(raw)) {
      errors.push(`${label}: 必须是对象`);
      continue;
    }
    const id = normalizeOptionalId(raw.id, label, errors);
    if (id) {
      if (eventIds.has(id)) errors.push(`${label}: 日程 id 在文件内重复: ${id}`);
      eventIds.add(id);
    }
    const title = consistentString(raw, ['title'], label, errors);
    if (!title) errors.push(`${label}: 缺少日程标题 title`);

    const startDateNew = consistentString(raw, ['startDate', 'start_date'], label, errors, normalizeDate);
    const legacyDate = consistentString(raw, ['date'], label, errors, normalizeDate);
    const legacyStart = raw.start ? normalizeLegacyTime(raw.start, label, 'start', errors) : { time: '', date: '' };
    const legacyEnd = raw.end ? normalizeLegacyTime(raw.end, label, 'end', errors) : { time: '', date: '' };
    const isoStartDate = legacyStart.date ? normalizeDate(legacyStart.date, label, 'start(date)', errors) : '';
    const startDates = [...new Set([startDateNew, legacyDate, isoStartDate].filter(Boolean))];
    if (startDates.length > 1) {
      errors.push(`${label}: 日程开始日期冲突 startDate=${startDateNew || '-'}, date=${legacyDate || '-'}, start=${raw.start}`);
    }
    const startDate = startDates[0] || '';
    if (!startDate) errors.push(`${label}: 缺少有效的日程开始日期（startDate/date，须为 YYYY-MM-DD）`);

    const startTimeNew = consistentString(raw, ['startTime', 'start_time'], label, errors, normalizeNewTime);
    if (startTimeNew && legacyStart.time && startTimeNew !== legacyStart.time) {
      errors.push(`${label}: 日程开始时间字段冲突 startTime=${raw.startTime ?? raw.start_time} 与 start=${raw.start} 不一致`);
    }
    const startTime = startTimeNew || legacyStart.time;

    const endTimeNew = consistentString(raw, ['endTime', 'end_time'], label, errors, normalizeNewTime);
    if (endTimeNew && legacyEnd.time && endTimeNew !== legacyEnd.time) {
      errors.push(`${label}: 日程结束时间字段冲突 endTime=${raw.endTime ?? raw.end_time} 与 end=${raw.end} 不一致`);
    }
    const endTime = endTimeNew || legacyEnd.time;

    const endDateNew = consistentString(raw, ['endDate', 'end_date'], label, errors, normalizeDate);
    const isoEndDate = legacyEnd.date ? normalizeDate(legacyEnd.date, label, 'end(date)', errors) : '';
    if (endDateNew && isoEndDate && endDateNew !== isoEndDate) {
      errors.push(`${label}: 日程结束日期冲突 endDate=${endDateNew} 与 end=${raw.end} 不一致`);
    }
    const endDate = endDateNew || isoEndDate || startDate;

    if (startDate && endDate && endDate < startDate) {
      errors.push(`${label}: 日程结束日期早于开始日期（startDate=${startDate}, endDate=${endDate}）`);
    }
    if (startDate && endDate && startDate === endDate && startTime && endTime && endTime <= startTime) {
      errors.push(`${label}: 同日日程结束时间需晚于开始时间（${startTime} - ${endTime}，与旧版表单规则一致）`);
    }

    if (legacyStart.time || legacyEnd.time) stats.eventsMappedTimes += 1;
    const allDayBool = parseBool(raw.allDay ?? raw.all_day, label, 'allDay', errors);
    const projectId = consistentString(raw, ['projectId', 'project_id'], label, errors);
    const projectName = consistentString(raw, ['projectName', 'project_name'], label, errors);
    if (projectId && !projectIds.has(projectId)) {
      const msg = `${label}: projectId=${projectId} 不在本文件 projects 中`;
      if (options.strictRefs) errors.push(msg);
      else warnings.push(msg);
    }

    const item = {
      title,
      startDate,
      endDate,
      startTime,
      endTime,
      allDay: allDayBool ?? false,
      category: consistentString(raw, ['category'], label, errors) || 'work',
      location: consistentString(raw, ['location'], label, errors),
      meetingUrl: consistentString(raw, ['meetingUrl', 'meeting_url'], label, errors),
      rrule: consistentString(raw, ['rrule'], label, errors),
      note: consistentString(raw, ['note'], label, errors),
    };
    if (id) item.id = id;
    if (projectId) item.projectId = projectId;
    else if (projectName) item.projectName = projectName;
    events.push(item);
  }

  const notes = [];
  const noteIds = new Set();
  for (let i = 0; i < arrays.notes.length; i += 1) {
    const raw = arrays.notes[i];
    const label = entryLabel('notes', i, raw);
    if (!isPlainObject(raw)) {
      errors.push(`${label}: 必须是对象`);
      continue;
    }
    const id = normalizeOptionalId(raw.id, label, errors);
    if (id) {
      if (noteIds.has(id)) errors.push(`${label}: 笔记 id 在文件内重复: ${id}`);
      noteIds.add(id);
    }
    const content = consistentString(raw, ['content', 'text'], label, errors);
    if (!content) errors.push(`${label}: 缺少笔记正文 content/text`);
    const projectId = consistentString(raw, ['projectId', 'project_id'], label, errors);
    const projectName = consistentString(raw, ['projectName', 'project_name'], label, errors);
    if (projectId && !projectIds.has(projectId)) {
      const msg = `${label}: projectId=${projectId} 不在本文件 projects 中`;
      if (options.strictRefs) errors.push(msg);
      else warnings.push(msg);
    }
    const item = {
      content,
      category: consistentString(raw, ['category'], label, errors) || '其他',
      pinned: parseBool(raw.pinned, label, 'pinned', errors) ?? false,
    };
    if (id) item.id = id;
    if (projectId) item.projectId = projectId;
    else if (projectName) item.projectName = projectName;
    notes.push(item);
  }

  if (errors.length > 0) throw new ConversionError(errors, warnings);

  const bundle = { projects, tasks, events, notes };
  const report = {
    ok: true,
    counts: {
      projects: projects.length,
      tasks: tasks.length,
      events: events.length,
      notes: notes.length,
    },
    stats,
    ignoredCollections: extraIgnored,
    warnings,
  };
  return { bundle, report };
}

function atomicWriteFile(targetPath, content) {
  const dir = dirname(targetPath);
  const tmpPath = resolve(
    dir,
    `.${basename(targetPath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  );
  let fd = null;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch (closeErr) { void closeErr; }
    }
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch (unlinkErr) { void unlinkErr; }
    }
    throw err;
  }
}

function parseArgs(argv) {
  const opts = {
    input: null, out: null, force: false,
    allowUnmappedExtras: false, allowUnmappedProjectFields: false,
    strictRefs: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-o' || a === '--out') {
      opts.out = argv[i + 1];
      if (!opts.out) throw new ConversionError('缺少 -o/--out 参数值');
      i += 1;
    } else if (a === '--force') opts.force = true;
    else if (a === '--allow-unmapped-extras') opts.allowUnmappedExtras = true;
    else if (a === '--allow-unmapped-project-fields') opts.allowUnmappedProjectFields = true;
    else if (a === '--strict-refs') opts.strictRefs = true;
    else if (a.startsWith('-') && a !== '-') throw new ConversionError(`未知参数: ${a}`);
    else if (!opts.input) opts.input = a;
    else throw new ConversionError(`多余的位置参数: ${a}`);
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (!opts.input) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  try {
    const inputPath = resolve(opts.input);
    const inputReal = realpathSync(inputPath);
    let outPath = null;
    if (opts.out) {
      outPath = resolve(opts.out);
      if (inputPath === outPath || (existsSync(outPath) && realpathSync(outPath) === inputReal)) {
        throw new ConversionError('输出路径不能与输入文件相同（禁止覆盖原备份文件）');
      }
      if (existsSync(outPath)) {
        const inStat = statSync(inputPath);
        const outStat = statSync(outPath);
        if (inStat.dev === outStat.dev && inStat.ino === outStat.ino) {
          throw new ConversionError('输出路径与输入文件指向同一文件（禁止覆盖原备份文件）');
        }
        if (!opts.force) {
          throw new ConversionError(`输出文件已存在：${outPath}（如需覆盖请显式加 --force）`);
        }
      }
    }

    const rawText = readFileSync(inputPath, 'utf8').replace(/^\uFEFF/, '');
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new ConversionError('输入文件不是合法的 JSON');
    }
    const { bundle, report } = convertLegacyBackup(parsed, {
      allowUnmappedExtras: opts.allowUnmappedExtras,
      allowUnmappedProjectFields: opts.allowUnmappedProjectFields,
      strictRefs: opts.strictRefs,
    });
    const outputText = `${JSON.stringify(bundle, null, 2)}\n`;

    if (outPath) atomicWriteFile(outPath, outputText);
    else process.stdout.write(outputText);

    const lines = [
      `[convert-legacy-json] 转换成功：项目 ${report.counts.projects}、任务 ${report.counts.tasks}、日程 ${report.counts.events}、笔记 ${report.counts.notes}`,
      `  等待状态映射 (waiting -> status=waiting)：${report.stats.tasksMappedToWaiting} 条；旧版日程 start/end 时间映射：${report.stats.eventsMappedTimes} 条`,
      ...(outPath ? [`  输出文件：${outPath}`] : []),
      ...report.warnings.map((w) => `  警告：${w}`),
    ];
    process.stderr.write(`${lines.join('\n')}\n`);
  } catch (err) {
    if (err instanceof ConversionError) {
      for (const w of err.warnings ?? []) process.stderr.write(`警告：${w}\n`);
      process.stderr.write('[convert-legacy-json] 转换失败（未写出文件）：\n');
      for (const e of err.errors) process.stderr.write(`  - ${e}\n`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`[convert-legacy-json] 转换失败（未写出文件）：${err?.message ?? String(err)}\n`);
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (invokedPath && import.meta.url === invokedPath) {
  main();
}
