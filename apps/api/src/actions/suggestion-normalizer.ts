import type { DatabaseSync } from 'node:sqlite';
import { ACTION_CONTRACTS, type Actor } from '@workbench/shared';
import {
  DomainError,
  getProjectMemberRole,
  listVisibleProjects,
  type DbEventRow,
  type DbProjectRow,
  type DbTaskRow,
} from '../db/repositories.js';

export const ACTION_LABEL_ZH: Record<string, string> = {
  'project.create': '新建项目',
  'project.update': '更新项目',
  'project.update_progress': '更新项目进展',
  'project.archive': '归档项目',
  'project.delete': '删除项目',
  'task.create': '新建任务',
  'task.update': '调整任务',
  'task.toggle_done': '更新完成状态',
  'task.postpone': '顺延任务',
  'task.to_waiting': '转为等待跟进',
  'task.schedule_block': '安排时间块',
  'task.set_top3': '设今日重点',
  'task.record_followup': '记录催办跟进',
  'task.delete': '删除任务',
  'event.create': '新建日程',
  'event.update': '调整日程',
  'event.move': '移动日程',
  'event.delete': '删除日程',
  'note.create': '新建随手记',
  'note.update': '更新随手记',
  'note.delete': '删除随手记',
  'capture.create': '新建捕获',
  'capture.update_status': '更新捕获状态',
  'capture.delete': '删除捕获',
  'doc.save': '保存文档',
  'shutdown.commit': '下班收口',
  decompose_tasks: '拆分任务',
  weekly_report: '生成周报',
  // V2.5 legacy aliases
  project_progress: '更新项目进展',
  project_stage: '更新项目阶段',
  update_project: '更新项目',
  create_project: '新建项目',
  archive_project: '归档项目',
  delete_project: '删除项目',
  create_task: '新建任务',
  update_task: '调整任务',
  complete_task: '完成任务',
  postpone_task: '顺延任务',
  waiting_task: '转为等待跟进',
  schedule_task: '安排时间块',
  top3: '设今日重点',
  delete_task: '删除任务',
  create_note: '新建随手记',
  update_note: '更新随手记',
  delete_note: '删除随手记',
  create_event: '新建日程',
  update_event: '调整日程',
  move_event: '移动日程',
  delete_event: '删除日程',
};

const LEGACY_ACTION_ALIASES: Record<string, string> = {
  // Project
  project_progress: 'project.update_progress',
  update_project_progress: 'project.update_progress',
  'project.progress': 'project.update_progress',
  project_stage: 'project.update_progress',
  update_project_stage: 'project.update_progress',
  'project.stage': 'project.update_progress',
  update_project: 'project.update',
  project_update: 'project.update',
  create_project: 'project.create',
  project_create: 'project.create',
  archive_project: 'project.archive',
  project_archive: 'project.archive',
  delete_project: 'project.delete',
  project_delete: 'project.delete',
  // Task
  create_task: 'task.create',
  task_create: 'task.create',
  add_task: 'task.create',
  update_task: 'task.update',
  task_update: 'task.update',
  edit_task: 'task.update',
  complete_task: 'task.toggle_done',
  task_complete: 'task.toggle_done',
  done_task: 'task.toggle_done',
  finish_task: 'task.toggle_done',
  toggle_done: 'task.toggle_done',
  postpone_task: 'task.postpone',
  task_postpone: 'task.postpone',
  defer_task: 'task.postpone',
  waiting_task: 'task.to_waiting',
  task_waiting: 'task.to_waiting',
  to_waiting: 'task.to_waiting',
  schedule_task: 'task.schedule_block',
  task_schedule: 'task.schedule_block',
  schedule_block: 'task.schedule_block',
  top3: 'task.set_top3',
  set_top3: 'task.set_top3',
  pin_top3: 'task.set_top3',
  task_top3: 'task.set_top3',
  focus_top3: 'task.set_top3',
  followup_task: 'task.record_followup',
  record_followup: 'task.record_followup',
  delete_task: 'task.delete',
  task_delete: 'task.delete',
  remove_task: 'task.delete',
  // Note
  create_note: 'note.create',
  note_create: 'note.create',
  add_note: 'note.create',
  update_note: 'note.update',
  note_update: 'note.update',
  delete_note: 'note.delete',
  note_delete: 'note.delete',
  // Event
  create_event: 'event.create',
  event_create: 'event.create',
  add_event: 'event.create',
  update_event: 'event.update',
  event_update: 'event.update',
  move_event: 'event.move',
  event_move: 'event.move',
  delete_event: 'event.delete',
  event_delete: 'event.delete',
  // Capture & Doc
  create_capture: 'capture.create',
  capture_create: 'capture.create',
  save_doc: 'doc.save',
  doc_save: 'doc.save',
  update_doc: 'doc.save',
};

const DISALLOWED_SUGGESTION_PREFIXES = ['inbox.', 'admin.', 'user.'];
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^\d{2}:\d{2}$/;

const PRIORITY_MAP: Record<string, string> = {
  高: '高',
  high: '高',
  urgent: '高',
  p0: '高',
  p1: '高',
  紧急: '高',
  中: '中',
  medium: '中',
  med: '中',
  normal: '中',
  p2: '中',
  低: '低',
  low: '低',
  minor: '低',
  p3: '低',
};

const TASK_STATUS_MAP: Record<string, string> = {
  todo: 'todo',
  pending: 'todo',
  open: 'todo',
  backlog: 'todo',
  待办: 'todo',
  doing: 'doing',
  in_progress: 'doing',
  'in-progress': 'doing',
  wip: 'doing',
  active: 'doing',
  进行中: 'doing',
  waiting: 'waiting',
  wait: 'waiting',
  blocked: 'waiting',
  等待: 'waiting',
  等待中: 'waiting',
  done: 'done',
  completed: 'done',
  complete: 'done',
  finished: 'done',
  closed: 'done',
  已完成: 'done',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  已取消: 'cancelled',
};

export function resolveCanonicalActionName(rawAction: string): string {
  const trimmed = String(rawAction || '').trim();
  if (!trimmed) return '';
  if (Object.hasOwn(ACTION_CONTRACTS, trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(LEGACY_ACTION_ALIASES, lower)) return LEGACY_ACTION_ALIASES[lower]!;
  return trimmed;
}

export function isSupportedSuggestionAction(actionName: string): boolean {
  const canonical = resolveCanonicalActionName(actionName);
  if (!canonical || !Object.hasOwn(ACTION_CONTRACTS, canonical)) return false;
  if (DISALLOWED_SUGGESTION_PREFIXES.some((p) => canonical.startsWith(p))) return false;
  if (canonical === 'project.share_member') return false;
  return true;
}

export function actionLabelZh(actionName: string): string {
  const trimmed = String(actionName || '').trim();
  const canonical = resolveCanonicalActionName(trimmed);
  return ACTION_LABEL_ZH[canonical] ?? ACTION_LABEL_ZH[trimmed] ?? '调整工作项';
}

function cleanText(value: unknown, maxLen = 4000): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function normalizeYmd(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return '';
  const match = text.match(/^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/);
  if (!match || match[1] === '0000') return undefined;
  const ymd = `${match[1]}-${match[3]!.padStart(2, '0')}-${match[4]!.padStart(2, '0')}`;
  const date = new Date(`${ymd}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(ymd) ? ymd : undefined;
}

function normalizeHHMM(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return '';
  const m = text.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return undefined;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function addMinutesHHMM(hhmm: string, minutes: number): string {
  const [h, m] = hhmm.split(':').map(Number);
  const total = Math.min(23 * 60 + 59, (h ?? 0) * 60 + (m ?? 0) + minutes);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function stripNullish<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && !['title', 'note', 'content', 'text', 'markdown', 'progress', 'progressSummary', 'nextStep', 'next_step', 'progress_summary', 'delayReason'].includes(k)) {
      out[k] = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Strips overly verbose trailing parenthetical explanations from AI-generated task titles
 * and moves them into `note` so titles stay crisp and scannable.
 */
export function refineTaskTitleAndNote(
  rawTitle: string,
  rawNote: unknown
): { title: string; note?: string; refined: boolean } {
  const title = rawTitle;
  const existingNote = typeof rawNote === 'string' ? rawNote : '';
  if (title.length <= 16) {
    return existingNote ? { title, note: existingNote, refined: false } : { title, refined: false };
  }
  const match = title.match(/^(.+?)\s*[（(]([^（）()]{4,})[）)]\s*$/);
  if (!match) {
    return existingNote ? { title, note: existingNote, refined: false } : { title, refined: false };
  }
  const core = match[1]!.trim();
  const extra = match[2]!.trim();
  // Only move recognizable explanatory asides. Unknown qualifiers remain visible.
  if (core.length < 4 || !/^(?:安排|提前|含授权与版本说明|补充说明|备注|背景)|已完成$/.test(extra) ||
      /仅|限于|禁止|不得|必须|除外|只允许|[A-Za-z]|截止|截标/.test(extra)) {
    return existingNote ? { title, note: existingNote, refined: false } : { title, refined: false };
  }
  const nextNote = !existingNote
    ? extra
    : existingNote.includes(extra)
      ? existingNote
      : `${existingNote}；${extra}`;
  return { title: core, note: nextNote, refined: true };
}

function shortDate(ymd: string): string {
  const m = ymd.match(/^\d{4}-(\d{2}-\d{2})$/);
  return m ? m[1]! : ymd;
}

function clipText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const KNOWN_ACTION_TOKEN_RE_SRC = [
  ...new Set([
    ...Object.keys(ACTION_CONTRACTS),
    ...Object.keys(LEGACY_ACTION_ALIASES),
    'decompose_tasks',
    'weekly_report',
  ]),
]
  .sort((a, b) => b.length - a.length)
  .map(escapeRegExp)
  .join('|');

const RAW_ACTION_SUMMARY_RE = new RegExp(
  `^(?:[+~✓]\\s*(?:新增|修改|完成|归档)\\s*)?(?:${KNOWN_ACTION_TOKEN_RE_SRC})$`,
  'i'
);

const LEADING_ACTION_PREFIX_RE = new RegExp(
  `^(?:${KNOWN_ACTION_TOKEN_RE_SRC})\\s*[：:·-]\\s*`,
  'i'
);

export function sanitizePublicSource(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [
    'via',
    'scopeId',
    'roundId',
    'order',
    'before',
    'legacyV2',
    'legacyIndex',
    'invalidReasonZh',
    'manualEdit',
  ]) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  return out;
}

export function buildCompactSummary(
  actionName: string,
  payload: Record<string, unknown>,
  rawSummary?: string,
  entityName?: string
): string {
  const summary = cleanText(rawSummary ?? '', 500).replace(/\s+/g, ' ');
  const isRawActionSummary = RAW_ACTION_SUMMARY_RE.test(summary);
  const looksBloated =
    !summary ||
    isRawActionSummary ||
    summary.length > 72 ||
    summary.includes('[已截断]') ||
    summary.includes('…[') ||
    (summary.includes('→') && summary.length > 48);

  if (!looksBloated) {
    // Strip accidental English action names like "建议：project_progress" or "project_progress："
    const cleaned = summary
      .replace(/^(?:待确认建议|助手建议|晨间巡检建议|智能排期建议|TOP 3 补位建议)[：:]\s*(?:[a-z_]+\.?[a-z_]*)\s*/i, '')
      .replace(LEADING_ACTION_PREFIX_RE, '')
      .trim();
    if (cleaned && !RAW_ACTION_SUMMARY_RE.test(cleaned)) return cleaned;
  }

  const label = actionLabelZh(actionName);
  const targetName =
    entityName ||
    cleanText(payload.title ?? payload.name ?? '', 40) ||
    '';

  if (actionName === 'task.create') {
    const due = typeof payload.dueDate === 'string' && payload.dueDate ? `（${shortDate(payload.dueDate)} 截止）` : '';
    return targetName ? `新增任务 · ${clipText(targetName, 24)}${due}` : '新增任务';
  }
  if (actionName === 'task.schedule_block') {
    const date = typeof payload.scheduledDate === 'string' && payload.scheduledDate ? shortDate(payload.scheduledDate) : '';
    const start = typeof payload.scheduledStart === 'string' ? payload.scheduledStart : '';
    const timePart = [date, start].filter(Boolean).join(' ');
    if (targetName && timePart) return `排期 · ${clipText(targetName, 20)} → ${timePart}`;
    if (timePart) return `安排任务时间块 → ${timePart}`;
  }
  if (actionName === 'task.set_top3') {
    const ids = Array.isArray(payload.taskIds) ? payload.taskIds : [];
    if (ids.length > 1) return `设今日重点 · ${ids.length} 项任务`;
    if (targetName) return `设今日重点 · ${clipText(targetName, 24)}`;
    return '设今日重点';
  }
  if (actionName === 'task.postpone') {
    const nextDate =
      (typeof payload.dueDate === 'string' && payload.dueDate) ||
      (typeof payload.followUpDate === 'string' && payload.followUpDate) ||
      (typeof payload.scheduledDate === 'string' && payload.scheduledDate) ||
      '';
    const dStr = nextDate ? ` → ${shortDate(nextDate)}` : '';
    return targetName ? `顺延 · ${clipText(targetName, 22)}${dStr}` : `顺延任务${dStr}`;
  }
  if (actionName === 'task.to_waiting') {
    const who = cleanText(payload.waitingFor ?? '', 18);
    const tail = who ? `（等 ${who}）` : '';
    return targetName ? `转等待 · ${clipText(targetName, 20)}${tail}` : `转为等待跟进${tail}`;
  }
  if (actionName === 'project.update_progress' || actionName === 'project.update') {
    const parts: string[] = [];
    if (typeof payload.stage === 'string' && payload.stage) parts.push(`阶段→${clipText(payload.stage, 10)}`);
    if (typeof payload.progressSummary === 'string' && payload.progressSummary) parts.push('进展');
    if (typeof payload.nextStep === 'string' && payload.nextStep) parts.push('下一步');
    if (typeof payload.risk === 'string' && payload.risk) parts.push(`风险→${payload.risk}`);
    const detail = parts.length > 0 ? `（${parts.join('、')}）` : '';
    return targetName ? `更新项目 · ${clipText(targetName, 22)}${detail}` : `更新项目进展${detail}`;
  }
  if (actionName === 'event.create') {
    const date = typeof payload.startDate === 'string' && payload.startDate ? `（${shortDate(payload.startDate)}）` : '';
    return targetName ? `新建日程 · ${clipText(targetName, 22)}${date}` : '新建日程';
  }
  if (actionName === 'note.create') {
    const snippet = clipText(cleanText(payload.content ?? '', 120), 22);
    return snippet ? `记随手记 · ${snippet}` : '新建随手记';
  }

  return targetName ? `${label} · ${clipText(targetName, 24)}` : !looksBloated && summary ? clipText(summary, 42) : label;
}

export interface NormalizedSuggestionSuccess {
  ok: true;
  actionName: string;
  originalActionName: string;
  projectId: string | null;
  payload: Record<string, unknown>;
  summaryZh: string;
  wasLegacy: boolean;
  multiTaskIds?: string[];
}

export interface NormalizedSuggestionFailure {
  ok: false;
  reasonZh: string;
}

export type NormalizedSuggestionResult = NormalizedSuggestionSuccess | NormalizedSuggestionFailure;

export function normalizeSuggestion(input: {
  actionName: string;
  projectId?: string | null;
  payload?: Record<string, unknown>;
  summaryZh?: string;
  todayYmd?: string;
  entityName?: string;
  refineTitle?: boolean;
  manualEdit?: boolean;
  /** Pass the original patch separately so a changed scalar can replace a stored list. */
  payloadOverride?: Record<string, unknown>;
  /** Original business date. Never substitute confirmation time for historical rows. */
  suggestionYmd?: string;
}): NormalizedSuggestionResult {
  const originalActionName = String(input.actionName || '').trim();
  let actionName = resolveCanonicalActionName(originalActionName);
  const invalid = (reasonZh: string): NormalizedSuggestionFailure => ({ ok: false, reasonZh });
  if (['decompose_tasks', 'weekly_report'].includes(actionName)) {
    return invalid(`旧版「${actionLabelZh(actionName)}」建议已失效，请查看原文并重新生成建议或手动处理`);
  }
  if (!actionName || !isSupportedSuggestionAction(actionName)) {
    return {
      ok: false,
      reasonZh: originalActionName ? '不支持的操作类型，请查看原文并重新生成或手动处理' : '缺少操作类型',
    };
  }

  const rawPayload = { ...input.payload };
  const manualEdit = input.manualEdit || input.payloadOverride !== undefined;
  if (input.payloadOverride) {
    const selectors = ['taskIds', 'task_ids', 'ids', 'id', 'taskId', 'task_id'];
    if (actionName === 'task.set_top3' && selectors.some(k => Object.hasOwn(input.payloadOverride!, k))) {
      for (const key of selectors) delete rawPayload[key];
    }
    Object.assign(rawPayload, input.payloadOverride);
  }
  const wasLegacy = actionName !== originalActionName;
  const p = stripNullish(rawPayload);
  for (const [alias, key] of [['due', 'dueDate'], ['due_date', 'dueDate'], ['followUp', 'followUpDate'],
    ['progress', 'progressSummary'], ['next_step', 'nextStep'], ['scheduled_start', 'scheduledStart'],
    ['scheduled_end', 'scheduledEnd'], ['scheduled_date', 'scheduledDate']] as const) {
    if (alias in p && key in p && p[alias] !== p[key]) return invalid('同一字段有不同的值，请核对后重新提交');
  }

  // Common project ID normalization (preserve explicit null)
  let projectId: string | null =
    typeof input.projectId === 'string' && input.projectId.trim()
      ? input.projectId.trim()
      : null;
  if (!projectId && typeof p.projectId === 'string' && p.projectId.trim()) {
    projectId = p.projectId.trim();
  }
  if (!projectId && typeof p.project_id === 'string' && p.project_id.trim()) {
    projectId = p.project_id.trim();
  }
  if (!projectId && typeof p.pid === 'string' && p.pid.trim()) {
    projectId = p.pid.trim();
  }

  // Strip envelope metadata keys accidentally mixed into payload (e.g. V2 raw inbox rows)
  for (const metaKey of ['action', 'targetAction', 'summary', 'summaryZh', 'source', 'result', 'createdAt', 'updatedAt']) {
    if (metaKey in p && !(actionName === 'note.create' && metaKey === 'source')) {
      if (actionName === 'capture.create' && metaKey === 'source') continue;
      delete p[metaKey];
    }
  }

  // Map common snake_case / V2 aliases
  const out: Record<string, unknown> = { ...p };
  if ('project_id' in out) {
    if (!('projectId' in out)) out.projectId = out.project_id;
    delete out.project_id;
  }
  if ('pid' in out) {
    if (!('projectId' in out)) out.projectId = out.pid;
    delete out.pid;
  }

  if (['task.create', 'event.create', 'note.create'].includes(actionName) && out.projectId === '') delete out.projectId;
  let multiTaskIds: string[] | undefined;

  if (actionName.startsWith('task.')) {
    if (actionName !== 'task.create') {
      if (!out.id && typeof out.taskId === 'string' && out.taskId) out.id = out.taskId;
      if (!out.id && typeof out.task_id === 'string' && out.task_id) out.id = out.task_id;
    }
    delete out.taskId;
    delete out.task_id;

    // Date field aliases
    if ('due' in out) {
      if (!('dueDate' in out)) out.dueDate = out.due;
      delete out.due;
    }
    if ('due_date' in out) {
      if (!('dueDate' in out)) out.dueDate = out.due_date;
      delete out.due_date;
    }
    if ('followUp' in out) {
      if (!('followUpDate' in out)) out.followUpDate = out.followUp;
      delete out.followUp;
    }
    if ('follow_up' in out) {
      if (!('followUpDate' in out)) out.followUpDate = out.follow_up;
      delete out.follow_up;
    }
    if ('follow_up_date' in out) {
      if (!('followUpDate' in out)) out.followUpDate = out.follow_up_date;
      delete out.follow_up_date;
    }
    if ('scheduled_date' in out) {
      if (!('scheduledDate' in out)) out.scheduledDate = out.scheduled_date;
      delete out.scheduled_date;
    }
    if ('scheduled_start' in out) {
      if (!('scheduledStart' in out)) out.scheduledStart = out.scheduled_start;
      delete out.scheduled_start;
    }
    if ('scheduled_end' in out) {
      if (!('scheduledEnd' in out)) out.scheduledEnd = out.scheduled_end;
      delete out.scheduled_end;
    }
    if ('waiting_for' in out) {
      if (!('waitingFor' in out)) out.waitingFor = out.waiting_for;
      delete out.waiting_for;
    }
    if ('wait_contact' in out) {
      if (!('waitContact' in out)) out.waitContact = out.wait_contact;
      delete out.wait_contact;
    }
    if ('wait_contact_role' in out) {
      if (!('waitContactRole' in out)) out.waitContactRole = out.wait_contact_role;
      delete out.wait_contact_role;
    }
    if ('estimated_minutes' in out) {
      if (!('estimatedMinutes' in out)) out.estimatedMinutes = out.estimated_minutes;
      delete out.estimated_minutes;
    }
    if ('pinned_top3_date' in out) {
      if (!('pinnedTop3Date' in out)) out.pinnedTop3Date = out.pinned_top3_date;
      delete out.pinned_top3_date;
    }
    if ('targetDate' in out) {
      if (actionName === 'task.postpone' && !('dueDate' in out)) {
        out.dueDate = out.targetDate;
      }
      delete out.targetDate;
    }
    if ('delayReason' in out) {
      if (actionName !== 'task.create' || typeof out.delayReason !== 'string') {
        return invalid('无法安全覆盖原延期原因，请在任务详情中手动修改');
      }
      if (out.delayReason) out.note = out.note ? `${out.note}；${out.delayReason}` : out.delayReason;
      delete out.delayReason;
    }

    if ('waiting' in out) {
      if (typeof out.waiting !== 'boolean') return invalid('等待标记格式不正确');
      if (actionName !== 'task.to_waiting') {
        const status = TASK_STATUS_MAP[String(out.status).toLowerCase()] ?? out.status;
        if (out.waiting) {
          if (status && status !== 'todo' && status !== 'waiting') return invalid('任务状态与等待标记冲突，请核对');
          out.status = 'waiting';
        } else {
          if (!status || status === 'waiting') out.status = 'todo';
          out.waitingFor = '';
        }
      } else if (!out.waiting) return invalid('等待标记与操作冲突，请核对');
      delete out.waiting;
    }
    if ('done' in out && actionName !== 'task.toggle_done') {
      if (out.done === true && !out.status) out.status = 'done';
      if (out.done === false && !out.status) out.status = 'todo';
      delete out.done;
    }

    // Normalize priority & status enums
    if (typeof out.priority === 'string') {
      const mapped = PRIORITY_MAP[out.priority.toLowerCase()];
      if (mapped) out.priority = mapped;
    }
    if (typeof out.status === 'string') {
      const mapped = TASK_STATUS_MAP[out.status.toLowerCase()];
      if (mapped) out.status = mapped;
    }

    // Normalize date strings
    for (const dk of ['dueDate', 'followUpDate', 'scheduledDate', 'pinnedTop3Date', 'date']) {
      if (dk in out) {
        const norm = normalizeYmd(out[dk]);
        if (norm === undefined) return invalid('日期无效，请填写真实年月日');
        else out[dk] = norm;
      }
    }

    // Normalize times and auto-fill scheduledEnd if missing
    if ('scheduledStart' in out) {
      const st = normalizeHHMM(out.scheduledStart);
      if (st === undefined) return invalid('时间无效，请填写有效时分');
      else out.scheduledStart = st;
    }
    if ('scheduledEnd' in out) {
      const en = normalizeHHMM(out.scheduledEnd);
      if (en === undefined) return invalid('时间无效，请填写有效时分');
      else out.scheduledEnd = en;
    }
    if (
      actionName === 'task.schedule_block' &&
      typeof out.scheduledStart === 'string' &&
      HHMM_RE.test(out.scheduledStart) &&
      (!out.scheduledEnd || typeof out.scheduledEnd !== 'string' || !HHMM_RE.test(out.scheduledEnd))
    ) {
      out.scheduledEnd = addMinutesHHMM(out.scheduledStart, 60);
    }

    if ((actionName === 'task.create' || actionName === 'task.schedule_block') &&
        (out.scheduledStart || out.scheduledEnd) && !out.scheduledDate) {
      return invalid('请为排期时间指定日期');
    }
    if (out.scheduledEnd && (!out.scheduledStart || String(out.scheduledEnd) <= String(out.scheduledStart))) {
      return invalid('排期结束时间必须晚于开始时间');
    }
    if ('estimatedMinutes' in out) {
      const minutes = typeof out.estimatedMinutes === 'string' && /^\d+$/.test(out.estimatedMinutes)
        ? Number(out.estimatedMinutes) : out.estimatedMinutes;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
        return invalid('预计分钟数须为 0 到 1440 的整数');
      }
      out.estimatedMinutes = minutes;
    }

    if (actionName === 'task.set_top3') {
      // An explicit list replaces the derived scalar id, even when cleared.
      const key = ['taskIds', 'task_ids', 'ids'].find(k => Object.hasOwn(rawPayload, k));
      const ids = key ? rawPayload[key] : [out.id];
      if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim())) {
        return invalid('请选择一至三项有效任务，清空选择后无法确认');
      }
      const unique = [...new Set<string>(ids.map(id => id.trim()))];
      if (unique.length > 3) return invalid('重点任务最多选择三项');
      delete out.ids;
      delete out.task_ids;
      delete out.taskIds;
      out.id = unique[0];
      if (unique.length > 1) out.taskIds = multiTaskIds = unique;
      if ('pinned' in out && typeof out.pinned !== 'boolean') return invalid('置顶标记无效');
      out.pinned ??= true;
      out.date = out.date || normalizeYmd(input.suggestionYmd ?? input.todayYmd);
      if (!out.date) return invalid('缺少原建议日期，请编辑并指定重点日期');
    }

    if (typeof out.title === 'string' && out.title.length > 400) return invalid('任务标题超过 400 字，请缩短后重试');
    // Refine verbose task title with trailing parenthetical note
    if (
      input.refineTitle !== false &&
      !manualEdit && actionName === 'task.create' &&
      typeof out.title === 'string'
    ) {
      const refined = refineTaskTitleAndNote(out.title, out.note);
      out.title = refined.title;
      if (refined.note !== undefined) out.note = refined.note;
    }

    // Normalize projectId into payload for task.create
    if (actionName === 'task.create' && projectId && !out.projectId) {
      out.projectId = projectId;
    }
    if (actionName === 'task.toggle_done' && typeof out.done !== 'boolean') {
      if (out.status === 'done') out.done = true;
      else if (out.status === 'todo') out.done = false;
      else out.done = true;
      delete out.status;
    }
    if (actionName === 'task.to_waiting' && !out.waitingFor && typeof out.waitContact === 'string' && out.waitContact) {
      out.waitingFor = out.waitContact;
    }
  } else if (actionName.startsWith('project.')) {
    if (actionName !== 'project.create') {
      if (!out.id && typeof out.projectId === 'string' && out.projectId) out.id = out.projectId;
      if (!out.id && projectId) out.id = projectId;
      if (!projectId && typeof out.id === 'string' && out.id) projectId = out.id;
    }
    if ('progress' in out) {
      if (!('progressSummary' in out)) out.progressSummary = out.progress;
      delete out.progress;
    }
    if ('progress_summary' in out) {
      if (!('progressSummary' in out)) out.progressSummary = out.progress_summary;
      delete out.progress_summary;
    }
    if ('next_step' in out) {
      if (!('nextStep' in out)) out.nextStep = out.next_step;
      delete out.next_step;
    }
    if ('due' in out) {
      if (!('dueDate' in out)) out.dueDate = out.due;
      delete out.due;
    }
    if (actionName === 'project.create') {
      for (const key of ['owner', 'waiting', 'waitingFor', 'followUp', 'followUpDate', 'bidDue', 'bid_due']) {
        if (!(key in out)) continue;
        if (out[key] !== '' && !(key === 'waiting' && out[key] === false)) {
          return invalid('无法完整创建含负责人、等待、跟进或截标信息的项目，请查看原文并手动创建');
        }
        delete out[key];
      }
    }
    if (actionName === 'project.update_progress' || actionName === 'project.update') {
      if ('status' in out && !['active', 'paused', 'archived'].includes(String(out.status))) {
        return invalid('项目状态无效，请选择进行中、暂停或归档');
      }
      if (out.id && out.projectId && out.id !== out.projectId) return invalid('项目标识冲突，请重新选择项目');
      delete out.projectId;
      const progressFields = ['stage', 'progressSummary', 'nextStep', 'risk', 'dueDate'];
      const updateFields = ['status', 'priority', 'client'];
      if (actionName === 'project.update_progress' && updateFields.some(k => k in out)) actionName = 'project.update';
      const fields = actionName === 'project.update_progress' ? progressFields :
        [...progressFields, ...updateFields, 'name', 'type', 'visibility', 'aiScopePolicy', 'modules', 'extra'];
      if (Object.keys(out).some(k => !['id', 'baseVersion', ...fields].includes(k)) || !fields.some(k => k in out)) {
        return invalid('项目建议已失效，无法完整转换，请查看原文并手动处理等待、截标或关联任务等变更');
      }
    }
    if ('dueDate' in out) {
      const norm = normalizeYmd(out.dueDate);
      if (norm === undefined) return invalid('截止日期无效，请填写真实年月日');
      else out.dueDate = norm;
    }
    if (typeof out.priority === 'string') {
      const mapped = PRIORITY_MAP[out.priority.toLowerCase()];
      if (mapped) out.priority = mapped;
    }
    // Project name fallback
    if (actionName === 'project.create' && !out.name && typeof out.title === 'string') {
      out.name = out.title;
      delete out.title;
    }
  } else if (actionName.startsWith('event.')) {
    if (actionName !== 'event.create') {
      if (!out.id && typeof out.eventId === 'string' && out.eventId) out.id = out.eventId;
      if (!out.id && typeof out.event_id === 'string' && out.event_id) out.id = out.event_id;
    }
    delete out.eventId;
    delete out.event_id;
    if ('date' in out) {
      if (!('startDate' in out)) out.startDate = out.date;
      delete out.date;
    }
    if ('start' in out) {
      if (!('startTime' in out)) out.startTime = out.start;
      delete out.start;
    }
    if ('end' in out) {
      if (!('endTime' in out)) out.endTime = out.end;
      delete out.end;
    }
    for (const dk of ['startDate', 'endDate']) {
      if (dk in out) {
        const norm = normalizeYmd(out[dk]);
        if (norm === undefined) return invalid('日期无效，请填写真实年月日');
        else out[dk] = norm;
      }
    }
    for (const tk of ['startTime', 'endTime']) {
      if (tk in out) {
        const norm = normalizeHHMM(out[tk]);
        if (norm === undefined) return invalid('时间无效，请填写有效时分');
        else out[tk] = norm;
      }
    }
    if (out.endDate && out.startDate && String(out.endDate) < String(out.startDate)) return invalid('结束日期不能早于开始日期');
    if (out.endTime && (!out.startTime || ((!out.endDate || out.endDate === out.startDate) && String(out.endTime) <= String(out.startTime)))) {
      return invalid('请核对日程起止时间');
    }
    if (actionName === 'event.create' && projectId && !out.projectId) {
      out.projectId = projectId;
    }
  } else if (actionName.startsWith('note.')) {
    if (actionName !== 'note.create') {
      if (!out.id && typeof out.noteId === 'string' && out.noteId) out.id = out.noteId;
      if (!out.id && typeof out.note_id === 'string' && out.note_id) out.id = out.note_id;
    }
    delete out.noteId;
    delete out.note_id;
    if ('text' in out) {
      if (!('content' in out)) out.content = out.text;
      delete out.text;
    }
    if (actionName === 'note.create' && projectId && !out.projectId) {
      out.projectId = projectId;
    }
  }

  const summaryZh = buildCompactSummary(actionName, out, manualEdit ? undefined : input.summaryZh,
    manualEdit && out.title ? undefined : input.entityName);

  return {
    ok: true,
    actionName,
    originalActionName,
    projectId,
    payload: out,
    summaryZh,
    wasLegacy,
    ...(multiTaskIds && multiTaskIds.length > 1 ? { multiTaskIds } : {}),
  };
}

/**
 * Validates that a normalized suggestion has required fields and that any referenced entity ID
 * actually exists, is accessible to `actor`, and respects privacy isolation.
 */
export function validateSuggestionTarget(
  db: DatabaseSync,
  actor: Actor,
  suggestion: NormalizedSuggestionSuccess,
  options: { isGlobalScope?: boolean } = {}
): { ok: true; entityName?: string } | { ok: false; reasonZh: string } {
  const { actionName, payload } = suggestion;
  const isolatedProjectIds = new Set(
    listVisibleProjects(db, actor, { forGlobalAi: false })
      .filter((p) => p.ai_scope_policy === 'isolated')
      .map((p) => p.id)
  );

  const checkProjectId = (pid: string | null | undefined): string | null => {
    if (!pid) return null;
    const proj = db.prepare('SELECT id, owner_id, visibility, ai_scope_policy, name FROM projects WHERE id = ?').get(pid) as
      | Pick<DbProjectRow, 'id' | 'owner_id' | 'visibility' | 'ai_scope_policy' | 'name'>
      | undefined;
    if (!proj) return '关联的项目不存在或已被删除';
    if (proj.owner_id !== actor.userId && actor.role !== 'super_admin') {
      const role = getProjectMemberRole(db, proj.id, actor.userId);
      if (!role && proj.visibility !== 'shared') return '无权访问关联的项目';
    }
    if (options.isGlobalScope && isolatedProjectIds.has(proj.id)) {
      return '目标项目已开启隐私隔离，不能写入全局建议';
    }
    return null;
  };

  if (actionName === 'task.create') {
    if (!cleanText(payload.title, 400)) return { ok: false, reasonZh: '任务标题不能为空' };
    const pidErr = checkProjectId(typeof payload.projectId === 'string' ? payload.projectId : suggestion.projectId);
    if (pidErr) return { ok: false, reasonZh: pidErr };
    return { ok: true, entityName: cleanText(payload.title, 40) };
  }

  if (actionName === 'project.create') {
    if (!cleanText(payload.name, 200)) return { ok: false, reasonZh: '项目名称不能为空' };
    return { ok: true, entityName: cleanText(payload.name, 40) };
  }

  if (actionName === 'event.create') {
    if (!cleanText(payload.title, 400)) return { ok: false, reasonZh: '日程标题不能为空' };
    if (typeof payload.startDate !== 'string' || !YMD_RE.test(payload.startDate)) {
      return { ok: false, reasonZh: '日程缺少有效开始日期' };
    }
    const pidErr = checkProjectId(typeof payload.projectId === 'string' ? payload.projectId : suggestion.projectId);
    if (pidErr) return { ok: false, reasonZh: pidErr };
    return { ok: true, entityName: cleanText(payload.title, 40) };
  }

  if (actionName === 'note.create') {
    if (!cleanText(payload.content, 8000)) return { ok: false, reasonZh: '随手记内容不能为空' };
    const pidErr = checkProjectId(typeof payload.projectId === 'string' ? payload.projectId : suggestion.projectId);
    if (pidErr) return { ok: false, reasonZh: pidErr };
    return { ok: true };
  }

  if (actionName === 'capture.create') {
    if (!cleanText(payload.content, 8000)) return { ok: false, reasonZh: '捕获内容不能为空' };
    return { ok: true };
  }

  if (actionName === 'doc.save') {
    const pid = typeof payload.projectId === 'string' ? payload.projectId : '';
    if (!pid) return { ok: false, reasonZh: '缺少目标文档所属项目' };
    if (typeof payload.markdown !== 'string') return { ok: false, reasonZh: '文档内容格式不正确' };
    if (!pid.startsWith('review:') && !pid.startsWith('personal:')) {
      const pidErr = checkProjectId(pid);
      if (pidErr) return { ok: false, reasonZh: pidErr };
    }
    return { ok: true };
  }

  if (actionName === 'task.set_top3' && suggestion.multiTaskIds && suggestion.multiTaskIds.length > 1) {
    let validCount = 0;
    for (const tid of suggestion.multiTaskIds) {
      const task = db
        .prepare('SELECT id, owner_id, project_id, status FROM tasks WHERE id = ?')
        .get(tid) as Pick<DbTaskRow, 'id' | 'owner_id' | 'project_id' | 'status'> | undefined;
      if (!task) continue;
      if (options.isGlobalScope && task.project_id && isolatedProjectIds.has(task.project_id)) continue;
      if (task.status === 'done' || task.status === 'cancelled') continue;
      validCount += 1;
    }
    if (validCount === 0) {
      return { ok: false, reasonZh: '涉及的任务均已完成或不存在，无需设重点' };
    }
    return { ok: true };
  }

  if (actionName.startsWith('task.')) {
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) return { ok: false, reasonZh: '缺少目标任务' };
    const task = db
      .prepare('SELECT id, owner_id, project_id, title FROM tasks WHERE id = ?')
      .get(id) as Pick<DbTaskRow, 'id' | 'owner_id' | 'project_id' | 'title'> | undefined;
    if (!task) return { ok: false, reasonZh: '目标任务不存在或已被删除' };
    if (options.isGlobalScope && task.project_id && isolatedProjectIds.has(task.project_id)) {
      return { ok: false, reasonZh: '目标任务属于隐私隔离项目' };
    }
    if (actionName === 'task.schedule_block' && (typeof payload.scheduledDate !== 'string' || !YMD_RE.test(payload.scheduledDate))) {
      return { ok: false, reasonZh: '排期建议缺少有效日期' };
    }
    if (actionName === 'task.to_waiting' && !cleanText(payload.waitingFor, 200)) {
      return { ok: false, reasonZh: '等待跟进缺少等待对象' };
    }
    return { ok: true, entityName: task.title };
  }

  if (actionName.startsWith('project.')) {
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) return { ok: false, reasonZh: '缺少目标项目' };
    const proj = db
      .prepare('SELECT id, owner_id, visibility, ai_scope_policy, name FROM projects WHERE id = ?')
      .get(id) as Pick<DbProjectRow, 'id' | 'owner_id' | 'visibility' | 'ai_scope_policy' | 'name'> | undefined;
    if (!proj) return { ok: false, reasonZh: '目标项目不存在或已被删除' };
    const pidErr = checkProjectId(proj.id);
    if (pidErr) return { ok: false, reasonZh: pidErr };
    return { ok: true, entityName: proj.name };
  }

  if (actionName.startsWith('event.')) {
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) return { ok: false, reasonZh: '缺少目标日程' };
    const evt = db
      .prepare('SELECT id, owner_id, project_id, title, read_only FROM events WHERE id = ?')
      .get(id) as Pick<DbEventRow, 'id' | 'owner_id' | 'project_id' | 'title' | 'read_only'> | undefined;
    if (!evt) return { ok: false, reasonZh: '目标日程不存在或已被删除' };
    if (evt.read_only) return { ok: false, reasonZh: '外部同步日程为只读，无法修改' };
    if (options.isGlobalScope && evt.project_id && isolatedProjectIds.has(evt.project_id)) {
      return { ok: false, reasonZh: '目标日程属于隐私隔离项目' };
    }
    if (actionName === 'event.move' && (typeof payload.startDate !== 'string' || !YMD_RE.test(payload.startDate))) {
      return { ok: false, reasonZh: '移动日程缺少有效目标日期' };
    }
    return { ok: true, entityName: evt.title };
  }

  if (actionName.startsWith('note.')) {
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) return { ok: false, reasonZh: '缺少目标随手记' };
    const note = db
      .prepare('SELECT id, owner_id, project_id FROM notes WHERE id = ?')
      .get(id) as { id: string; owner_id: string; project_id: string | null } | undefined;
    if (!note) return { ok: false, reasonZh: '目标随手记不存在或已被删除' };
    if (options.isGlobalScope && note.project_id && isolatedProjectIds.has(note.project_id)) {
      return { ok: false, reasonZh: '目标随手记属于隐私隔离项目' };
    }
    return { ok: true };
  }

  return { ok: true };
}

/**
 * Converts technical backend / Zod / English action errors into crisp, plain Chinese messages
 * without exposing raw English action names or internal entity IDs.
 */
export function humanizeActionError(err: unknown): DomainError {
  if (err instanceof DomainError) {
    const msg = err.message || '';
    if (msg === 'Task not found') return new DomainError(404, 'not_found', '目标任务不存在或已被删除');
    if (msg === 'Project not found' || msg === 'Referenced project not found') {
      return new DomainError(404, 'not_found', '目标项目不存在或已被删除');
    }
    if (msg === 'Event not found') return new DomainError(404, 'not_found', '目标日程不存在或已被删除');
    if (msg === 'Note not found') return new DomainError(404, 'not_found', '目标随手记不存在或已被删除');
    if (msg === 'Capture not found') return new DomainError(404, 'not_found', '目标捕获记录不存在或已被删除');
    if (msg === 'Inbox suggestion not found') return new DomainError(404, 'not_found', '该建议不存在或已被处理');
    if (msg === 'Change batch not found') return new DomainError(404, 'not_found', '未找到可撤销的变更记录');
    if (msg === 'Change batch has already been undone') return new DomainError(409, 'version_conflict', '该次写入已经撤销过了');
    if (/External synced calendar event is read-only/i.test(msg)) {
      return new DomainError(403, 'read_only_resource', '外部同步日程为只读，无法修改');
    }
    if (/Inbox suggestion is already 'confirmed'/i.test(msg)) {
      return new DomainError(409, 'version_conflict', '该建议已确认生效，无需重复操作');
    }
    if (/Inbox suggestion is already 'ignored'/i.test(msg)) {
      return new DomainError(409, 'version_conflict', '该建议已被忽略，无法再确认');
    }
    if (/Inbox suggestion is already/i.test(msg)) {
      return new DomainError(409, 'version_conflict', '该建议已被处理，请刷新列表');
    }
    if (/^未知操作/.test(msg)) {
      return new DomainError(400, 'validation_error', '暂不支持执行该建议类型，请编辑或忽略');
    }
    if (/cannot be executed via inbox\.confirm/i.test(msg)) {
      return new DomainError(403, 'forbidden', '该类型建议不允许自动执行');
    }
    if (err.code === 'validation_error' && (/^\[/.test(msg.trim()) || /"code":/.test(msg))) {
      return new DomainError(400, 'validation_error', '建议参数格式不完整，请点「编辑」补充后再确认');
    }
    if (/Cannot undo /i.test(msg) || /Cannot restore /i.test(msg)) {
      return new DomainError(409, 'version_conflict', '相关内容在之后又被修改过，暂无法自动撤销');
    }
    return err;
  }
  const fallback = err instanceof Error ? err.message : '操作执行失败，请稍后重试';
  return new DomainError(500, 'internal_error', fallback);
}
