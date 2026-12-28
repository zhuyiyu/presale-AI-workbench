import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { ChangeBatchEntry } from '@workbench/shared';
import { generateId } from '../auth/crypto.js';
import {
  DomainError,
  getProjectAudienceUserIds,
  type DbCaptureRow,
  type DbEventRow,
  type DbProjectRow,
  type DbTaskRow,
} from '../db/repositories.js';
import { projectRecipients, toPlainRow, type ActionHandler } from './types.js';
import { buildCompactSummary, humanizeActionError, sanitizePublicSource } from './suggestion-normalizer.js';
import { prepareSuggestion, checkProject, checkResource, hasDependents } from './suggestion-guard.js';
import { safeJsonParse } from '../db/repositories.js';

function sanitizeSuggestionRow(row: Record<string, unknown>): Record<string, unknown> {
  if (typeof row.source_json === 'string') {
    const raw = safeJsonParse<Data>(row.source_json, {});
    return { ...row, source_json: JSON.stringify(sanitizePublicSource(raw)) };
  }
  return row;
}
type Data = Record<string,unknown>;
function readPayload(raw:string):Data {
  const value=safeJsonParse<Data>(raw,{});
  if(!value || typeof value!=='object'||Array.isArray(value)) throw new DomainError(400,'validation_error','建议内容损坏，请重新生成');
  return value;
}
function combine(original:Data,patch:Data){
  const merged={...original,...patch};
  if('taskIds' in patch || 'ids' in patch){
    delete merged.id;
    if('ids' in patch)delete merged.taskIds;
    else delete merged.ids;
  }else if('id' in patch){delete merged.taskIds;delete merged.ids;}
  return merged;
}

interface DbNoteRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  category: string;
  content: string;
  pinned: number;
  version: number;
  created_at: string;
  updated_at: string;
}

interface DbInboxRow {
  id: string;
  user_id: string;
  project_id: string | null;
  action_name: string;
  status: 'pending' | 'confirmed' | 'ignored' | 'undone';
  source_json: string;
  payload_json: string;
  summary_zh: string;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

const InboxProposeSchema = z.object({
  id: z.string().min(1).optional(),
  projectId: z.string().nullable().default(null),
  targetAction: z.string().min(1),
  payload: z.record(z.unknown()).default({}),
  source: z.record(z.unknown()).default({}),
  summaryZh: z.string().default(''),
});

const InboxUpdateSchema = z.object({
  id: z.string().min(1),
  targetAction: z.string().min(1).optional(),
  payload: z.record(z.unknown()).optional(),
  summaryZh: z.string().optional(),
  projectId: z.string().nullable().optional(),
});

const InboxConfirmSchema = z.object({
  id: z.string().min(1),
  payloadOverride: z.record(z.unknown()).optional(),
});

const InboxIgnoreSchema = z.object({
  id: z.string().min(1),
});

const InboxUndoSchema = z.object({
  batchId: z.string().min(1).optional(),
});

export function restoreRowByEntityType(
  db: DatabaseSync,
  entry: ChangeBatchEntry,
  ts: string
): { recipients: string[] } {
  if (entry.entityType === 'project') {
    const current = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(entry.entityId) as DbProjectRow | undefined;
    if (entry.op === 'create') {
      if (!current || current.version !== entry.afterVersion) {
        throw new DomainError(409, 'version_conflict', `Cannot undo project ${entry.entityId}: modified since batch`);
      }
      const recipients = getProjectAudienceUserIds(db, entry.entityId);
      db.prepare('DELETE FROM projects WHERE id = ?').run(entry.entityId);
      return { recipients };
    }
    if (entry.op === 'update') {
      if (!current || current.version !== entry.afterVersion || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot undo project ${entry.entityId}: modified since batch`);
      }
      const b = entry.beforeRow as unknown as DbProjectRow;
      db.prepare(
        `UPDATE projects SET
           name = ?, client = ?, type = ?, stage = ?, status = ?, priority = ?, risk = ?,
           visibility = ?, ai_scope_policy = ?, modules_json = ?, progress_summary = ?,
           next_step = ?, due_date = ?, extra_json = ?, version = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        b.name, b.client, b.type, b.stage, b.status, b.priority, b.risk,
        b.visibility, b.ai_scope_policy, b.modules_json, b.progress_summary,
        b.next_step, b.due_date, b.extra_json, current.version + 1, ts, entry.entityId
      );
      return { recipients: getProjectAudienceUserIds(db, entry.entityId) };
    }
    if (entry.op === 'delete') {
      if (current || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot restore deleted project ${entry.entityId}: conflict`);
      }
      const b = entry.beforeRow as unknown as DbProjectRow;
      db.prepare(
        `INSERT INTO projects (
           id, owner_id, name, client, type, stage, status, priority, risk,
           visibility, ai_scope_policy, modules_json, progress_summary, next_step,
           due_date, extra_json, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        b.id, b.owner_id, b.name, b.client, b.type, b.stage, b.status, b.priority, b.risk,
        b.visibility, b.ai_scope_policy, b.modules_json, b.progress_summary, b.next_step,
        b.due_date, b.extra_json, entry.beforeVersion + 1, b.created_at, ts
      );
      return { recipients: [b.owner_id] };
    }
  }

  if (entry.entityType === 'task') {
    const current = db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(entry.entityId) as DbTaskRow | undefined;
    if (entry.op === 'create') {
      if (!current || current.version !== entry.afterVersion) {
        throw new DomainError(409, 'version_conflict', `Cannot undo task ${entry.entityId}: modified since batch`);
      }
      const recipients = projectRecipients(db, current.owner_id, current.project_id);
      db.prepare('DELETE FROM tasks WHERE id = ?').run(entry.entityId);
      return { recipients };
    }
    if (entry.op === 'update') {
      if (!current || current.version !== entry.afterVersion || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot undo task ${entry.entityId}: modified since batch`);
      }
      const b = entry.beforeRow as unknown as DbTaskRow;
      db.prepare(
        `UPDATE tasks SET
           project_id = ?, title = ?, module = ?, status = ?, priority = ?,
           due_date = ?, follow_up_date = ?, waiting_for = ?,
           wait_contact = ?, wait_contact_role = ?, follow_up_count = ?,
           last_followed_up_at = ?, estimated_minutes = ?,
           scheduled_date = ?, scheduled_start = ?, scheduled_end = ?,
           pinned_top3_date = ?, note = ?, external_ref_json = ?,
           completed_at = ?, version = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        b.project_id, b.title, b.module, b.status, b.priority,
        b.due_date, b.follow_up_date, b.waiting_for,
        b.wait_contact ?? '', b.wait_contact_role ?? 'other', Number(b.follow_up_count ?? 0),
        b.last_followed_up_at ?? '', Number(b.estimated_minutes ?? 0),
        b.scheduled_date, b.scheduled_start, b.scheduled_end,
        b.pinned_top3_date, b.note, b.external_ref_json,
        b.completed_at, current.version + 1, ts, entry.entityId
      );
      return { recipients: projectRecipients(db, b.owner_id, b.project_id) };
    }
    if (entry.op === 'delete') {
      if (current || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot restore deleted task ${entry.entityId}: conflict`);
      }
      const b = entry.beforeRow as unknown as DbTaskRow;
      db.prepare(
        `INSERT INTO tasks (
           id, owner_id, project_id, title, module, status, priority,
           due_date, follow_up_date, waiting_for,
           wait_contact, wait_contact_role, follow_up_count, last_followed_up_at, estimated_minutes,
           scheduled_date, scheduled_start, scheduled_end, pinned_top3_date, note, external_ref_json,
           version, completed_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        b.id, b.owner_id, b.project_id, b.title, b.module, b.status, b.priority,
        b.due_date, b.follow_up_date, b.waiting_for,
        b.wait_contact ?? '', b.wait_contact_role ?? 'other', Number(b.follow_up_count ?? 0),
        b.last_followed_up_at ?? '', Number(b.estimated_minutes ?? 0),
        b.scheduled_date, b.scheduled_start, b.scheduled_end,
        b.pinned_top3_date, b.note, b.external_ref_json,
        entry.beforeVersion + 1, b.completed_at, b.created_at, ts
      );
      return { recipients: projectRecipients(db, b.owner_id, b.project_id) };
    }
  }

  if (entry.entityType === 'event') {
    const current = db
      .prepare('SELECT * FROM events WHERE id = ?')
      .get(entry.entityId) as DbEventRow | undefined;
    if (entry.op === 'create') {
      if (!current || current.version !== entry.afterVersion) {
        throw new DomainError(409, 'version_conflict', `Cannot undo event ${entry.entityId}: modified since batch`);
      }
      const recipients = projectRecipients(db, current.owner_id, current.project_id);
      db.prepare('DELETE FROM events WHERE id = ?').run(entry.entityId);
      return { recipients };
    }
    if (entry.op === 'update') {
      if (!current || current.version !== entry.afterVersion || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot undo event ${entry.entityId}: modified since batch`);
      }
      const b = entry.beforeRow as unknown as DbEventRow;
      db.prepare(
        `UPDATE events SET
           project_id = ?, title = ?, start_date = ?, end_date = ?,
           start_time = ?, end_time = ?, all_day = ?, category = ?,
           location = ?, meeting_url = ?, rrule = ?, note = ?,
           version = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        b.project_id, b.title, b.start_date, b.end_date,
        b.start_time, b.end_time, b.all_day, b.category,
        b.location, b.meeting_url, b.rrule, b.note,
        current.version + 1, ts, entry.entityId
      );
      return { recipients: projectRecipients(db, b.owner_id, b.project_id) };
    }
    if (entry.op === 'delete') {
      if (current || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot restore deleted event ${entry.entityId}: conflict`);
      }
      const b = entry.beforeRow as unknown as DbEventRow;
      db.prepare(
        `INSERT INTO events (
           id, owner_id, project_id, title, start_date, end_date,
           start_time, end_time, all_day, category, location, meeting_url,
           rrule, note, source, external_uid, read_only, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        b.id, b.owner_id, b.project_id, b.title, b.start_date, b.end_date,
        b.start_time, b.end_time, b.all_day, b.category, b.location, b.meeting_url,
        b.rrule, b.note, b.source, b.external_uid, b.read_only,
        entry.beforeVersion + 1, b.created_at, ts
      );
      return { recipients: projectRecipients(db, b.owner_id, b.project_id) };
    }
  }

  if (entry.entityType === 'note') {
    const current = db
      .prepare('SELECT * FROM notes WHERE id = ?')
      .get(entry.entityId) as DbNoteRow | undefined;
    if (entry.op === 'create') {
      if (!current || current.version !== entry.afterVersion) {
        throw new DomainError(409, 'version_conflict', `Cannot undo note ${entry.entityId}: modified since batch`);
      }
      const recipients = projectRecipients(db, current.owner_id, current.project_id);
      db.prepare('DELETE FROM notes WHERE id = ?').run(entry.entityId);
      return { recipients };
    }
    if (entry.op === 'update') {
      if (!current || current.version !== entry.afterVersion || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot undo note ${entry.entityId}: modified since batch`);
      }
      const b = entry.beforeRow as unknown as DbNoteRow;
      db.prepare(
        `UPDATE notes SET project_id = ?, category = ?, content = ?, pinned = ?, version = ?, updated_at = ? WHERE id = ?`
      ).run(b.project_id, b.category, b.content, b.pinned, current.version + 1, ts, entry.entityId);
      return { recipients: projectRecipients(db, b.owner_id, b.project_id) };
    }
    if (entry.op === 'delete') {
      if (current || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot restore deleted note ${entry.entityId}: conflict`);
      }
      const b = entry.beforeRow as unknown as DbNoteRow;
      db.prepare(
        `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(b.id, b.owner_id, b.project_id, b.category, b.content, b.pinned, entry.beforeVersion + 1, b.created_at, ts);
      return { recipients: projectRecipients(db, b.owner_id, b.project_id) };
    }
  }

  if (entry.entityType === 'capture') {
    const current = db
      .prepare('SELECT * FROM captures WHERE id = ?')
      .get(entry.entityId) as DbCaptureRow | undefined;
    if (entry.op === 'create') {
      if (!current || current.version !== entry.afterVersion) {
        throw new DomainError(409, 'version_conflict', `Cannot undo capture ${entry.entityId}: modified since batch`);
      }
      db.prepare('DELETE FROM captures WHERE id = ?').run(entry.entityId);
      return { recipients: [current.owner_id] };
    }
    if (entry.op === 'update') {
      if (!current || current.version !== entry.afterVersion || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot undo capture ${entry.entityId}: modified since batch`);
      }
      const b = entry.beforeRow as unknown as DbCaptureRow;
      db.prepare(
        `UPDATE captures SET content = ?, source = ?, status = ?, attachments_json = ?, ai_suggestion_id = ?, version = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        b.content, b.source, b.status, b.attachments_json, b.ai_suggestion_id,
        current.version + 1, ts, entry.entityId
      );
      return { recipients: [b.owner_id] };
    }
    if (entry.op === 'delete') {
      if (current || !entry.beforeRow) {
        throw new DomainError(409, 'version_conflict', `Cannot restore deleted capture ${entry.entityId}: conflict`);
      }
      const b = entry.beforeRow as unknown as DbCaptureRow;
      db.prepare(
        `INSERT INTO captures (id, owner_id, content, source, status, attachments_json, ai_suggestion_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        b.id, b.owner_id, b.content, b.source, b.status, b.attachments_json, b.ai_suggestion_id,
        entry.beforeVersion + 1, b.created_at, ts
      );
      return { recipients: [b.owner_id] };
    }
  }

  if (entry.entityType === 'document') {
    const [ownerId, projectId, taskId = ''] = entry.entityId.split('|');
    if (!ownerId || !projectId) {
      throw new DomainError(400, 'validation_error', 'Invalid document entity key');
    }
    const latest = db
      .prepare(
        `SELECT version FROM document_versions
         WHERE owner_id = ? AND project_id = ? AND task_id = ?
         ORDER BY version DESC LIMIT 1`
      )
      .get(ownerId, projectId, taskId) as { version: number } | undefined;

    if (!latest || latest.version !== entry.afterVersion) {
      throw new DomainError(409, 'version_conflict', `Cannot undo document ${entry.entityId}: newer version exists`);
    }
    db.prepare(
      `DELETE FROM document_versions WHERE owner_id = ? AND project_id = ? AND task_id = ? AND version = ?`
    ).run(ownerId, projectId, taskId, entry.afterVersion);
    const isReviewDoc = projectId.startsWith('review:') || projectId.startsWith('personal:');
    return { recipients: projectRecipients(db, ownerId, isReviewDoc ? null : projectId) };
  }

  if (entry.entityType === 'settings') {
    const before = entry.beforeRow as Record<string, unknown> | null;
    const after = entry.afterRow as Record<string, unknown> | null;
    const source = before ?? after;
    let userId = source && typeof source.user_id === 'string' ? source.user_id : '';
    let settingKey = source && typeof source.setting_key === 'string' ? source.setting_key : '';
    if (!userId || !settingKey) {
      const idx = entry.entityId.indexOf(':');
      if (idx > 0) {
        userId = entry.entityId.slice(0, idx);
        settingKey = entry.entityId.slice(idx + 1);
      }
    }
    if (!userId || !settingKey) {
      throw new DomainError(400, 'validation_error', 'Invalid settings entity key');
    }
    if(settingKey==='focus') {
      const actual=db.prepare("SELECT value_json FROM user_settings WHERE user_id=? AND setting_key='focus'").get(userId);
      if(!actual || actual.value_json!==after?.value_json)throw new DomainError(409,'version_conflict','重点已经调整，无法自动撤销');
    }
    if (entry.op === 'create') {
      db.prepare('DELETE FROM user_settings WHERE user_id = ? AND setting_key = ?').run(
        userId,
        settingKey
      );
      return { recipients: [userId] };
    }
    if ((entry.op === 'update' || entry.op === 'delete') && entry.beforeRow) {
      const b = entry.beforeRow as Record<string, unknown>;
      const valueJson =
        typeof b.value_json === 'string' ? b.value_json : JSON.stringify(b.value_json ?? null);
      const updatedAt = typeof b.updated_at === 'string' && b.updated_at ? b.updated_at : ts;
      db.prepare(
        `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, setting_key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      ).run(userId, settingKey, valueJson, updatedAt);
      return { recipients: [userId] };
    }
    throw new DomainError(409, 'version_conflict', `Cannot undo settings ${entry.entityId}`);
  }

  throw new DomainError(400, 'validation_error', `Undo not supported for entityType '${entry.entityType}'`);
}

export const inboxActionHandlers: Record<string, ActionHandler> = {
  'inbox.propose': (ctx, payload) => {
    ctx.assertCan('inbox.propose');
    const parsed = InboxProposeSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', '建议参数格式不正确');
    const d = parsed.data;
    const effective=prepareSuggestion(ctx,d.targetAction,d.payload,d.projectId,d.summaryZh);
    const source={...ctx.trustedSource,baseline:effective.baseline,before:effective.before};
    const id = d.id ?? generateId('ibx');
    ctx.db
      .prepare(
        `INSERT INTO inbox_suggestions (
           id, user_id, project_id, action_name, status, source_json, payload_json,
           summary_zh, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        ctx.actor.userId,
        effective.projectId,
        effective.actionName,
        JSON.stringify(source),
        JSON.stringify(effective.payload),
        effective.summaryZh,
        ctx.ts,
        ctx.ts
      );
    const row = sanitizeSuggestionRow(toPlainRow(
      ctx.db.prepare('SELECT * FROM inbox_suggestions WHERE id = ?').get(id) as Record<string, unknown>
    ));
    return {
      data: { suggestion: row },
      entityType: 'inbox',
      entityId: id,
      projectId: effective.projectId,
      summaryZh: effective.summaryZh,
      entries: [],
      recipients: [ctx.actor.userId],
      recordChangeBatch: false,
    };
  },

  'inbox.update': (ctx, payload) => {
    ctx.assertCan('inbox.apply');
    const parsed = InboxUpdateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', '建议修改参数格式不正确');
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM inbox_suggestions WHERE id = ? AND user_id = ?')
      .get(d.id, ctx.actor.userId) as DbInboxRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', '该建议不存在或已被处理');
    if (current.status !== 'pending') {
      throw new DomainError(409, 'version_conflict', '仅待确认状态的建议可以编辑');
    }

    const stored=readPayload(current.payload_json);
    const source=safeJsonParse<Data>(current.source_json,{})??{};
    if (current.project_id) checkProject(ctx.db, ctx.actor.userId, current.project_id, false, false);
    if (typeof source.scopeProjectId === 'string' && source.scopeProjectId) {
      checkProject(ctx.db, ctx.actor.userId, source.scopeProjectId, false, false);
    }
    const isTop3 = current.action_name === 'top3' || current.action_name === 'task.set_top3';
    const revised={...(d.payload??stored)};
    if(!revised.date && isTop3)revised.date=stored.date??current.created_at.slice(0,10);
    const { invalidReasonZh: _cleared, ...cleanSource } = source;
    const norm=prepareSuggestion(ctx,d.targetAction??current.action_name,revised,
      d.projectId===undefined?current.project_id:d.projectId,'',{created:current.created_at,source:cleanSource,manual:true,skipBaselineCheck:true});
    const rawSummary = d.summaryZh?.trim() ?? '';
    const finalSummary =
      rawSummary && rawSummary !== current.summary_zh
        ? buildCompactSummary(norm.actionName, norm.payload, rawSummary)
        : norm.summaryZh;
    ctx.db
      .prepare(
        `UPDATE inbox_suggestions
         SET source_json = ?, action_name = ?, payload_json = ?, summary_zh = ?, project_id = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`
      )
      .run(
        JSON.stringify({...cleanSource,manualEdit:true,baseline:norm.baseline,before:norm.before}),
        norm.actionName,
        JSON.stringify(norm.payload),
        finalSummary,
        norm.projectId,
        ctx.ts,
        current.id,
        ctx.actor.userId
      );

    const row = sanitizeSuggestionRow(toPlainRow(
      ctx.db.prepare('SELECT * FROM inbox_suggestions WHERE id = ?').get(current.id) as Record<string, unknown>
    ));
    return {
      data: { suggestion: row },
      entityType: 'inbox',
      entityId: current.id,
      projectId: (row.project_id as string | null) ?? null,
      summaryZh: `编辑待确认建议「${finalSummary}」`,
      entries: [],
      recipients: [ctx.actor.userId],
      recordChangeBatch: false,
    };
  },

  'inbox.confirm': (ctx, payload) => {
    ctx.assertCan('inbox.apply');
    const parsed = InboxConfirmSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', '确认参数格式不正确');
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM inbox_suggestions WHERE id = ? AND user_id = ?')
      .get(d.id, ctx.actor.userId) as DbInboxRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', '该建议不存在或已被处理');
    if (current.status !== 'pending') {
      if (current.status === 'undone') {
        throw new DomainError(409, 'version_conflict', '该建议已确认生效后又被撤销，请刷新列表查看');
      }
      throw humanizeActionError(
        new DomainError(409, 'version_conflict', `Inbox suggestion is already '${current.status}'`)
      );
    }
    if (!ctx.dispatchSubAction) {
      throw new DomainError(500, 'internal_error', '内部执行器未就绪，请稍后重试');
    }

    const stored=readPayload(current.payload_json);
    const source=safeJsonParse<Data>(current.source_json,{})??{};
    const original=prepareSuggestion(ctx,current.action_name,stored,current.project_id,current.summary_zh,
      {created:current.created_at,source,manual:Boolean(source.manualEdit || source.baseline)});
    const norm=d.payloadOverride ? prepareSuggestion(ctx,original.actionName,original.payload,original.projectId,'',{created:current.created_at,source,manual:true,payloadOverride:d.payloadOverride,skipBaselineCheck:true}) : original;
    const results=norm.steps.map(step=>ctx.dispatchSubAction!(norm.actionName,step));
    const {entityType,entityId,projectId}=results[0]!;
    const allEntries=results.flatMap(x=>x.entries);
    const allRecipients=new Set([ctx.actor.userId,...results.flatMap(x=>x.recipients)]);
    const subSummaryZh=results.length===1?results[0]!.summaryZh:norm.summaryZh;
    const subData=results.length===1?results[0]!.data:{tasks:results.map(x=>x.data.task),count:results.length};
    ctx.db
      .prepare(
        `UPDATE inbox_suggestions
         SET payload_json=?, summary_zh=?, action_name = ?, status = 'confirmed', result_json = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`
      )
      .run(JSON.stringify(norm.payload), norm.summaryZh, norm.actionName, JSON.stringify(subData), ctx.ts, current.id, ctx.actor.userId);

    const updatedSuggestion = sanitizeSuggestionRow(toPlainRow(
      ctx.db.prepare('SELECT * FROM inbox_suggestions WHERE id = ?').get(current.id) as Record<string, unknown>
    ));
    return {
      data: { suggestion: updatedSuggestion, applied: subData },
      entityType,
      entityId,
      projectId,
      summaryZh: `确认并生效：${subSummaryZh}`,
      entries: allEntries,
      recipients: [...allRecipients],
      recordChangeBatch: allEntries.length > 0,
    };
  },

  'inbox.ignore': (ctx, payload) => {
    ctx.assertCan('inbox.apply');
    const parsed = InboxIgnoreSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', '忽略参数格式不正确');
    const current = ctx.db
      .prepare('SELECT * FROM inbox_suggestions WHERE id = ? AND user_id = ?')
      .get(parsed.data.id, ctx.actor.userId) as DbInboxRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', '该建议不存在或已被处理');
    if (current.status !== 'pending') {
      throw humanizeActionError(
        new DomainError(409, 'version_conflict', `Inbox suggestion is already '${current.status}'`)
      );
    }
    ctx.db
      .prepare("UPDATE inbox_suggestions SET status = 'ignored', updated_at = ? WHERE id = ? AND user_id = ?")
      .run(ctx.ts, current.id, ctx.actor.userId);

    const updated = sanitizeSuggestionRow(toPlainRow(
      ctx.db.prepare('SELECT * FROM inbox_suggestions WHERE id = ?').get(current.id) as Record<string, unknown>
    ));
    return {
      data: { suggestion: updated },
      entityType: 'inbox',
      entityId: current.id,
      projectId: current.project_id,
      summaryZh: `忽略待确认建议「${current.summary_zh}」`,
      entries: [],
      recipients: [ctx.actor.userId],
      recordChangeBatch: false,
    };
  },

  'inbox.undo': (ctx, payload) => {
    ctx.assertCan('inbox.undo');
    const parsed = InboxUndoSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', '撤销参数格式不正确');
    const batch = parsed.data.batchId
      ? (ctx.db
          .prepare('SELECT * FROM change_batches WHERE id = ? AND user_id = ?')
          .get(parsed.data.batchId, ctx.actor.userId) as
          | {
              id: string;
              user_id: string;
              project_id: string | null;
              action_name: string;
              entries_json: string;
              undone: number;
              created_at: string;
            }
          | undefined)
      : (ctx.db
          .prepare(
            `SELECT * FROM change_batches
             WHERE user_id = ? AND undone = 0
             ORDER BY created_at DESC, rowid DESC LIMIT 1`
          )
          .get(ctx.actor.userId) as
          | {
              id: string;
              user_id: string;
              project_id: string | null;
              action_name: string;
              entries_json: string;
              undone: number;
              created_at: string;
            }
          | undefined);

    if (!batch) throw new DomainError(404, 'not_found', '未找到可撤销的变更记录');
    if (batch.undone) throw new DomainError(409, 'version_conflict', '该次写入已经撤销过了');

    const entries = JSON.parse(batch.entries_json) as ChangeBatchEntry[];
    const recipientSet = new Set<string>([ctx.actor.userId]);
    try {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]!;
        if(['task','event','project','note','capture'].includes(entry.entityType)){
          const old=entry.beforeRow as Data|null;
          if(entry.op!=='delete') checkResource(ctx.db,ctx.actor.userId,entry.entityType,entry.entityId,true);
          else if(old?.owner_id!==ctx.actor.userId && !old?.project_id) throw new DomainError(403,'forbidden','无权恢复记录');
          if(old?.project_id) checkProject(ctx.db,ctx.actor.userId,old.project_id,true,true);
          if(entry.entityType==='project' && entry.op==='create' && hasDependents(ctx.db,entry.entityId)) throw new DomainError(409,'version_conflict','项目已有依赖，无法撤销');
        }
        const { recipients } = restoreRowByEntityType(ctx.db, entry, ctx.ts);
        // Advance only the immediately preceding batch whose exact output this undo restored.
        if(entry.op!=='create' && ['task','event','note','project','capture'].includes(entry.entityType)){
          const prior=ctx.db.prepare(`SELECT id,entries_json FROM change_batches WHERE user_id=? AND undone=0
            AND rowid<(SELECT rowid FROM change_batches WHERE id=?) AND json_valid(entries_json)
            AND EXISTS(SELECT 1 FROM json_each(entries_json) WHERE json_extract(value,'$.entityId')=? AND json_extract(value,'$.entityType')=?)
            ORDER BY rowid DESC LIMIT 1`).get(ctx.actor.userId,batch.id,entry.entityId,entry.entityType);
          if(prior){
            const chain=JSON.parse(String(prior.entries_json)) as ChangeBatchEntry[];
            const prev=chain.find(x=>x.entityId===entry.entityId && x.entityType===entry.entityType);
            if(prev && prev.afterVersion===entry.beforeVersion && prev.afterRow && entry.beforeRow && Object.keys(prev.afterRow).every(k=>k==='updated_at'||k==='version'||prev.afterRow![k]===entry.beforeRow![k])){
              prev.afterVersion=Math.max(entry.afterVersion,entry.beforeVersion)+1;
              ctx.db.prepare('UPDATE change_batches SET entries_json=? WHERE id=?').run(JSON.stringify(chain),prior.id!);
            }
          }
        }
        for (const r of recipients) recipientSet.add(r);
      }
    } catch (err) {
      throw humanizeActionError(err);
    }

    ctx.db
      .prepare('UPDATE change_batches SET undone = 1, undone_at = ? WHERE id = ?')
      .run(ctx.ts, batch.id);

    if (batch.action_name === 'inbox.confirm') {
      const exact = ctx.db
        .prepare(
          `UPDATE inbox_suggestions
           SET status = 'undone', updated_at = ?
           WHERE user_id = ?
             AND status = 'confirmed'
             AND json_valid(source_json)
             AND json_extract(source_json, '$.changeBatchId') = ?`
        )
        .run(ctx.ts, ctx.actor.userId, batch.id);
      if (Number(exact.changes) === 0) {
        // Legacy compatibility: confirmed suggestions created before changeBatchId was recorded.
        const legacy = ctx.db
          .prepare(
            `SELECT id FROM inbox_suggestions
             WHERE user_id = ? AND status = 'confirmed' AND updated_at = ?`
          )
          .all(ctx.actor.userId, batch.created_at) as Array<{ id: string }>;
        if (legacy.length === 1) {
          ctx.db
            .prepare(
              `UPDATE inbox_suggestions SET status = 'undone', updated_at = ?
               WHERE id = ? AND user_id = ?`
            )
            .run(ctx.ts, legacy[0]!.id, ctx.actor.userId);
        }
      }
    }

    return {
      data: { undoneBatchId: batch.id, restoredCount: entries.length },
      entityType: 'inbox',
      entityId: batch.id,
      projectId: batch.project_id,
      summaryZh: `已撤销变更（还原 ${entries.length} 项）`,
      entries: [],
      recipients: [...recipientSet],
      recordChangeBatch: false,
    };
  },
};
