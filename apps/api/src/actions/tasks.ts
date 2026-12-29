import { z } from 'zod';
import { isChinaWorkday, WaitContactRoleSchema } from '@workbench/shared';
import { readUserScheduleConfig } from '../ai/scheduler-assist.js';
import { generateId } from '../auth/crypto.js';
import { DomainError, type DbTaskRow } from '../db/repositories.js';
import { noteActionHandlers } from './notes.js';
import {
  assertVersion,
  assertMove,
  projectRecipients,
  resolveProjectContext,
  toPlainRow,
  type ActionHandler,
} from './types.js';

export const TaskCreateSchema = z.object({
  id: z.string().min(1).optional(),
  projectId: z.string().nullable().default(null),
  title: z.string().min(1).max(400),
  module: z.string().default(''),
  status: z.string().default('todo'),
  priority: z.string().default('中'),
  dueDate: z.string().default(''),
  followUpDate: z.string().default(''),
  waitingFor: z.string().default(''),
  waitContact: z.string().max(120).default(''),
  waitContactRole: WaitContactRoleSchema.default('other'),
  estimatedMinutes: z.number().int().min(0).max(1440).default(0),
  scheduledDate: z.string().default(''),
  scheduledStart: z.string().default(''),
  scheduledEnd: z.string().default(''),
  pinnedTop3Date: z.string().default(''),
  note: z.string().default(''),
});

export const TaskUpdateSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  projectId: z.string().nullable().optional(),
  title: z.string().min(1).max(400).optional(),
  module: z.string().optional(),
  status: z.string().optional(),
  priority: z.string().optional(),
  dueDate: z.string().optional(),
  followUpDate: z.string().optional(),
  waitingFor: z.string().optional(),
  waitContact: z.string().max(120).optional(),
  waitContactRole: WaitContactRoleSchema.optional(),
  estimatedMinutes: z.number().int().min(0).max(1440).optional(),
  scheduledDate: z.string().optional(),
  scheduledStart: z.string().optional(),
  scheduledEnd: z.string().optional(),
  pinnedTop3Date: z.string().optional(),
  note: z.string().optional(),
  completedAt: z.string().optional(),
});

export const TaskToggleDoneSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  done: z.boolean().optional(),
});

export const TaskPostponeSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  followUpDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  days: z.number().int().min(1).max(365).optional(),
});

export const TaskToWaitingSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  waitingFor: z.string().min(1).max(200),
  waitContact: z.string().max(120).optional(),
  waitContactRole: WaitContactRoleSchema.optional(),
  followUpDate: z.string().optional(),
  note: z.string().optional(),
});

export const TaskRecordFollowupSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  snoozeWorkdays: z.number().int().min(0).max(30).default(2),
  nextFollowUpDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  note: z.string().max(1000).optional(),
  appendProjectNote: z.boolean().default(false),
});

export const TaskScheduleBlockSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  scheduledDate: z.string(),
  scheduledStart: z.string().default(''),
  scheduledEnd: z.string().default(''),
  projectId: z.string().nullable().optional(),
  title: z.string().min(1).max(400).optional(),
  module: z.string().optional(),
  priority: z.string().optional(),
  dueDate: z.string().optional(),
  followUpDate: z.string().optional(),
  waitingFor: z.string().optional(),
  note: z.string().optional(),
});

export const TaskSetTop3Schema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  pinned: z.boolean().default(true),
});

export const TaskDeleteSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
});

function addDaysYmd(baseYmd: string, days: number): string {
  const [y, m, d] = baseYmd.split('-').map(Number);
  const dt = y && m && d ? new Date(Date.UTC(y, m - 1, d + days)) : new Date(Date.now() + days * 86400_000);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

// Keep the ordered focus projection in the same undoable batch as the task changes.
export function syncFocus(db:import('node:sqlite').DatabaseSync,user:string,ts:string,entries:import('@workbench/shared').ChangeBatchEntry[]) {
  if(entries.some(e=>e.entityType==='settings' && e.entityId===`${user}:focus`))return;
  const changes=entries.filter(e=>e.entityType==='task' && (e.beforeRow?.pinned_top3_date||'')!==(e.afterRow?.pinned_top3_date||''));
  if(!changes.length)return;
  const before=db.prepare("SELECT * FROM user_settings WHERE user_id=? AND setting_key='focus'").get(user);
  let focus=JSON.parse(String(before?.value_json??'{}'));
  if(typeof focus==='string')focus=JSON.parse(focus);
  if(!focus || typeof focus!=='object'||Array.isArray(focus)) throw new DomainError(409,'version_conflict','请先核对重点设置');
  for(const e of changes){
    for(const day of [e.beforeRow?.pinned_top3_date,e.afterRow?.pinned_top3_date]){
      if(!day || typeof day!=='string')continue;
      const group=focus[day]??{};
      const items=(Array.isArray(group)?group:group.items??[]).map((x:string|{taskId:string})=>typeof x==='string'?{taskId:x}:x);
      const kept=items.filter((x:{taskId:string})=>x.taskId!==e.entityId);
      if(day===e.afterRow?.pinned_top3_date)kept.push({taskId:e.entityId,locked:false});
      focus[day]={...(Array.isArray(group)?{}:group),items:kept};
    }
  }
  const value=JSON.stringify(focus);
  db.prepare(`INSERT INTO user_settings(user_id,setting_key,value_json,updated_at) VALUES(?,'focus',?,?) ON CONFLICT(user_id,setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).run(user,value,ts);
  entries.push({entityType:'settings',entityId:`${user}:focus`,op:before?'update':'create',beforeVersion:0,afterVersion:1,beforeRow:before??null,afterRow:{user_id:user,setting_key:'focus',value_json:value,updated_at:ts}});
}

export function assertFocus(ctx:import('./types.js').ActionExecutionContext,id:string,status:string,previous:string,date:string){
  const raw=ctx.db.prepare("SELECT value_json FROM user_settings WHERE user_id=? AND setting_key='focus'").get(ctx.actor.userId);
  let focus=JSON.parse(String(raw?.value_json??'{}'));
  if(typeof focus==='string') focus=JSON.parse(focus);
  const items=(day:string):Array<{taskId:string;locked?:boolean}> => {
    const entry=focus?.[day];
    return (Array.isArray(entry)?entry:entry?.items??[]).map((x:string|{taskId:string})=>typeof x==='string'?{taskId:x}:x);
  };
  if([previous,date,ctx.ts.slice(0,10)].some(day=>day && items(day).some(x=>x?.taskId===id && x.locked))) throw new DomainError(409,'version_conflict','重点已锁定，请先解锁');
  if(!date)return;
  if(['done','cancelled'].includes(status)) throw new DomainError(400,'validation_error','已完成或取消的任务不能设为重点');
  const fixed = new Set<string>();
  const candidateIds = items(date)
    .map((x) => (typeof x?.taskId === 'string' ? x.taskId.trim() : ''))
    .filter(Boolean);
  if (candidateIds.length > 0) {
    const placeholders = candidateIds.map(() => '?').join(',');
    const liveRows = ctx.db
      .prepare(
        `SELECT DISTINCT t.id
         FROM tasks t
         LEFT JOIN projects p ON t.project_id = p.id
         LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?
         WHERE t.id IN (${placeholders})
           AND (t.owner_id = ? OR (p.visibility = 'shared' AND m.user_id IS NOT NULL))
           AND t.status NOT IN ('done', 'cancelled')`
      )
      .all(ctx.actor.userId, ...candidateIds, ctx.actor.userId) as Array<{ id: string }>;
    for (const row of liveRows) fixed.add(String(row.id));
  }
  const pinned=ctx.db.prepare(`SELECT DISTINCT t.id FROM tasks t LEFT JOIN projects p ON t.project_id=p.id LEFT JOIN project_members m ON m.project_id=p.id AND m.user_id=? WHERE (t.owner_id=? OR (p.visibility='shared' AND m.user_id IS NOT NULL)) AND t.pinned_top3_date=? AND t.status NOT IN ('done','cancelled')`).all(ctx.actor.userId,ctx.actor.userId,date);
  for(const t of pinned)fixed.add(String(t.id));
  if(fixed.add(id).size>3)throw new DomainError(409,'version_conflict','当日重点最多三项，请先移除一项');
}

export const taskActionHandlers: Record<string, ActionHandler> = {
  'task.create': (ctx, payload) => {
    const parsed = TaskCreateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, d.projectId);
    if (d.projectId && !project) throw new DomainError(404, 'not_found', 'Referenced project not found');

    ctx.assertCan('task.create', {
      ownerId: project ? project.owner_id : ctx.actor.userId,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });

    const id = d.id ?? generateId('tsk');
    if(d.pinnedTop3Date)assertFocus(ctx,id,d.status,'',d.pinnedTop3Date);
    const ownerId = project ? project.owner_id : ctx.actor.userId;
    ctx.db
      .prepare(
        `INSERT INTO tasks (
           id, owner_id, project_id, title, module, status, priority,
           due_date, follow_up_date, waiting_for,
           wait_contact, wait_contact_role, follow_up_count, last_followed_up_at, estimated_minutes,
           scheduled_date, scheduled_start,
           scheduled_end, pinned_top3_date, note, external_ref_json, version,
           completed_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?, ?, ?, '{}', 1, '', ?, ?)`
      )
      .run(
        id, ownerId, d.projectId, d.title, d.module, d.status, d.priority,
        d.dueDate, d.followUpDate, d.waitingFor,
        d.waitContact, d.waitContactRole, d.estimatedMinutes,
        d.scheduledDate, d.scheduledStart,
        d.scheduledEnd, d.pinnedTop3Date, d.note, ctx.ts, ctx.ts
      );
    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown>
    );
    return {
      data: { task: afterRow },
      entityType: 'task',
      entityId: id,
      projectId: d.projectId,
      summaryZh: `新建任务「${d.title}」`,
      entries: [
        {
          entityType: 'task',
          entityId: id,
          op: 'create',
          beforeVersion: 0,
          afterVersion: 1,
          beforeRow: null,
          afterRow,
        },
      ],
      recipients: projectRecipients(ctx.db, ownerId, d.projectId),
    };
  },

  'task.update': (ctx, payload) => {
    const parsed = TaskUpdateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(d.id) as DbTaskRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Task not found');

    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, current.project_id);
    const updateFields = Object.keys(d).filter(
      (k) => k !== 'id' && k !== 'baseVersion' && (d as Record<string, unknown>)[k] !== undefined
    );
    ctx.assertCan('task.update', {
      ownerId: current.owner_id,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
      updateFields,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `task:${current.id}`);

    assertMove(ctx,current.owner_id,current.project_id,d.projectId);
    const nextStatus = d.status ?? current.status;
    if(d.pinnedTop3Date!==undefined || (current.pinned_top3_date && ['done','cancelled'].includes(current.status) && !['done','cancelled'].includes(nextStatus))) assertFocus(ctx,d.id,nextStatus,current.pinned_top3_date,d.pinnedTop3Date??current.pinned_top3_date);
    const nextCompletedAt =
      d.completedAt !== undefined
        ? d.completedAt
        : nextStatus === 'done' && !current.completed_at
          ? ctx.ts
          : nextStatus !== 'done' && d.status !== undefined
            ? ''
            : current.completed_at;
    const nextVersion = current.version + 1;

    ctx.db
      .prepare(
        `UPDATE tasks SET
           project_id = ?, title = ?, module = ?, status = ?, priority = ?,
           due_date = ?, follow_up_date = ?, waiting_for = ?,
           wait_contact = ?, wait_contact_role = ?, estimated_minutes = ?,
           scheduled_date = ?, scheduled_start = ?, scheduled_end = ?,
           pinned_top3_date = ?, note = ?, completed_at = ?, version = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        d.projectId !== undefined ? d.projectId : current.project_id,
        d.title ?? current.title,
        d.module ?? current.module,
        nextStatus,
        d.priority ?? current.priority,
        d.dueDate ?? current.due_date,
        d.followUpDate ?? current.follow_up_date,
        d.waitingFor ?? current.waiting_for,
        d.waitContact ?? current.wait_contact ?? '',
        d.waitContactRole ?? current.wait_contact_role ?? 'other',
        d.estimatedMinutes ?? current.estimated_minutes ?? 0,
        d.scheduledDate ?? current.scheduled_date,
        d.scheduledStart ?? current.scheduled_start,
        d.scheduledEnd ?? current.scheduled_end,
        d.pinnedTop3Date ?? current.pinned_top3_date,
        d.note ?? current.note,
        nextCompletedAt,
        nextVersion,
        ctx.ts,
        current.id
      );

    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(current.id) as Record<string, unknown>
    );
    return {
      data: { task: afterRow },
      entityType: 'task',
      entityId: current.id,
      projectId: current.project_id,
      summaryZh: `更新任务「${d.title ?? current.title}」`,
      entries: [
        {
          entityType: 'task',
          entityId: current.id,
          op: 'update',
          beforeVersion: current.version,
          afterVersion: nextVersion,
          beforeRow: toPlainRow(current as unknown as Record<string, unknown>),
          afterRow,
        },
      ],
      recipients: projectRecipients(ctx.db, current.owner_id, current.project_id),
    };
  },

  'task.toggle_done': (ctx, payload) => {
    const parsed = TaskToggleDoneSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT status, title FROM tasks WHERE id = ?')
      .get(d.id) as { status: string; title: string } | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Task not found');

    const targetDone = d.done !== undefined ? d.done : current.status !== 'done';
    const out = taskActionHandlers['task.update']!(ctx, {
      id: d.id,
      baseVersion: d.baseVersion,
      status: targetDone ? 'done' : 'todo',
      completedAt: targetDone ? ctx.ts : '',
    });
    out.summaryZh = targetDone ? `完成任务「${current.title}」` : `恢复待办「${current.title}」`;
    return out;
  },

  'task.postpone': (ctx, payload) => {
    const parsed = TaskPostponeSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT due_date, follow_up_date, scheduled_date, title FROM tasks WHERE id = ?')
      .get(d.id) as { due_date: string; follow_up_date: string; scheduled_date: string; title: string } | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Task not found');

    const today = ctx.ts.slice(0, 10);
    const days = d.days ?? 1;
    const nextDue =
      d.dueDate ??
      (!d.followUpDate && !d.scheduledDate
        ? addDaysYmd(current.due_date && current.due_date >= today ? current.due_date : today, days)
        : undefined);

    const patch: Record<string, unknown> = { id: d.id, baseVersion: d.baseVersion };
    if (nextDue !== undefined) patch.dueDate = nextDue;
    if (d.followUpDate !== undefined) patch.followUpDate = d.followUpDate;
    if (d.scheduledDate !== undefined) patch.scheduledDate = d.scheduledDate;

    const out = taskActionHandlers['task.update']!(ctx, patch);
    out.summaryZh = `顺延任务「${current.title}」至 ${nextDue ?? d.followUpDate ?? d.scheduledDate}`;
    return out;
  },

  'task.to_waiting': (ctx, payload) => {
    const parsed = TaskToWaitingSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const patch: Record<string, unknown> = {
      id: d.id,
      baseVersion: d.baseVersion,
      status: 'waiting',
      waitingFor: d.waitingFor,
    };
    if (d.waitContact !== undefined) patch.waitContact = d.waitContact;
    if (d.waitContactRole !== undefined) patch.waitContactRole = d.waitContactRole;
    if (d.followUpDate !== undefined) patch.followUpDate = d.followUpDate;
    if (d.note !== undefined) patch.note = d.note;
    const out = taskActionHandlers['task.update']!(ctx, patch);
    const title = (out.data.task as { title?: string })?.title ?? d.id;
    out.summaryZh = `任务「${title}」转为等待（${d.waitingFor}）`;
    return out;
  },

  'task.record_followup': (ctx, payload) => {
    const parsed = TaskRecordFollowupSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(d.id) as DbTaskRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Task not found');

    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, current.project_id);
    ctx.assertCan('task.update', {
      ownerId: current.owner_id,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `task:${current.id}`);

    const today = ctx.ts.slice(0, 10);
    const { holidayOverrides } = readUserScheduleConfig(ctx.db, ctx.actor.userId);
    let nextFollowUp = d.nextFollowUpDate ?? '';
    if (!nextFollowUp) {
      let cursor = today;
      let added = 0;
      const targetWorkdays = d.snoozeWorkdays;
      while (added < targetWorkdays) {
        cursor = addDaysYmd(cursor, 1);
        if (isChinaWorkday(cursor, holidayOverrides)) {
          added += 1;
        }
      }
      nextFollowUp = cursor;
    }

    const nextCount = Number(current.follow_up_count ?? 0) + 1;
    const nextVersion = current.version + 1;
    const nextNote = d.note
      ? [current.note, `[${today} 第 ${nextCount} 次催办] ${d.note}`].filter(Boolean).join('\n')
      : current.note;

    ctx.db
      .prepare(
        `UPDATE tasks SET
           status = CASE WHEN status = 'done' OR status = 'cancelled' THEN status ELSE 'waiting' END,
           follow_up_date = ?,
           follow_up_count = ?,
           last_followed_up_at = ?,
           note = ?,
           version = ?,
           updated_at = ?
         WHERE id = ?`
      )
      .run(nextFollowUp, nextCount, ctx.ts, nextNote, nextVersion, ctx.ts, current.id);

    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(current.id) as Record<string, unknown>
    );
    const entries = [
      {
        entityType: 'task' as const,
        entityId: current.id,
        op: 'update' as const,
        beforeVersion: current.version,
        afterVersion: nextVersion,
        beforeRow: toPlainRow(current as unknown as Record<string, unknown>),
        afterRow,
      },
    ];
    const recipients = new Set(projectRecipients(ctx.db, current.owner_id, current.project_id));
    let createdNote: Record<string, unknown> | null = null;
    if (d.appendProjectNote) {
      const contact = (current.wait_contact || current.waiting_for || '对接人').trim();
      const noteText = d.note
        ? `已跟进「${current.title}」（第 ${nextCount} 次，对接：${contact}）：${d.note}；下次跟进日顺延至 ${nextFollowUp}`
        : `已跟进「${current.title}」（第 ${nextCount} 次，对接：${contact}），下次跟进日顺延至 ${nextFollowUp}`;
      const noteOut = noteActionHandlers['note.create']!(ctx, {
        projectId: current.project_id,
        category: '跟进记录',
        content: noteText,
        pinned: false,
      });
      createdNote = (noteOut.data.note as Record<string, unknown>) ?? null;
      entries.push(...(noteOut.entries as typeof entries));
      for (const r of noteOut.recipients) recipients.add(r);
    }

    return {
      data: {
        task: afterRow,
        followUpCount: nextCount,
        nextFollowUpDate: nextFollowUp,
        ...(createdNote ? { note: createdNote } : {}),
      },
      entityType: 'task',
      entityId: current.id,
      projectId: current.project_id,
      summaryZh: `已记录「${current.title}」第 ${nextCount} 次催办，顺延至 ${nextFollowUp}`,
      entries,
      recipients: [...recipients],
    };
  },

  'task.schedule_block': (ctx, payload) => {
    const parsed = TaskScheduleBlockSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const patch: Record<string, unknown> = {
      id: d.id,
      baseVersion: d.baseVersion,
      scheduledDate: d.scheduledDate,
      scheduledStart: d.scheduledStart,
      scheduledEnd: d.scheduledEnd,
    };
    for (const key of [
      'projectId',
      'title',
      'module',
      'priority',
      'dueDate',
      'followUpDate',
      'waitingFor',
      'note',
    ] as const) {
      if (d[key] !== undefined) patch[key] = d[key];
    }
    const out = taskActionHandlers['task.update']!(ctx, patch);
    const title = (out.data.task as { title?: string })?.title ?? d.id;
    out.summaryZh = d.scheduledDate
      ? `排期任务「${title}」至 ${d.scheduledDate}${d.scheduledStart ? ` ${d.scheduledStart}` : ''}`
      : `取消任务「${title}」时间块排期`;
    return out;
  },

  'task.set_top3': (ctx, payload) => {
    const parsed = TaskSetTop3Schema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const targetDate = d.pinned ? (d.date ?? ctx.ts.slice(0, 10)) : '';
    const out = taskActionHandlers['task.update']!(ctx, {
      id: d.id,
      baseVersion: d.baseVersion,
      pinnedTop3Date: targetDate,
    });
    const title = (out.data.task as { title?: string })?.title ?? d.id;
    out.summaryZh = d.pinned ? `置顶今日聚焦「${title}」` : `取消今日聚焦「${title}」`;
    return out;
  },

  'task.delete': (ctx, payload) => {
    const parsed = TaskDeleteSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(d.id) as DbTaskRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Task not found');

    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, current.project_id);
    ctx.assertCan('task.delete', {
      ownerId: current.owner_id,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `task:${current.id}`);

    ctx.db.prepare('DELETE FROM tasks WHERE id = ?').run(current.id);
    return {
      data: { deletedId: current.id },
      entityType: 'task',
      entityId: current.id,
      projectId: current.project_id,
      summaryZh: `删除任务「${current.title}」`,
      entries: [
        {
          entityType: 'task',
          entityId: current.id,
          op: 'delete',
          beforeVersion: current.version,
          afterVersion: 0,
          beforeRow: toPlainRow(current as unknown as Record<string, unknown>),
          afterRow: null,
        },
      ],
      recipients: projectRecipients(ctx.db, current.owner_id, current.project_id),
    };
  },
};
