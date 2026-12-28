import { z } from 'zod';
import { generateId } from '../auth/crypto.js';
import { DomainError, type DbEventRow } from '../db/repositories.js';
import {
  assertVersion,
  assertMove,
  projectRecipients,
  resolveProjectContext,
  toPlainRow,
  type ActionHandler,
} from './types.js';

export const EventCreateSchema = z.object({
  id: z.string().min(1).optional(),
  projectId: z.string().nullable().default(null),
  title: z.string().min(1).max(400),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  startTime: z.string().default(''),
  endTime: z.string().default(''),
  allDay: z.boolean().default(false),
  category: z.string().default('work'),
  location: z.string().default(''),
  meetingUrl: z.string().default(''),
  rrule: z.string().default(''),
  note: z.string().default(''),
});

export const EventUpdateSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  projectId: z.string().nullable().optional(),
  title: z.string().min(1).max(400).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  allDay: z.boolean().optional(),
  category: z.string().optional(),
  location: z.string().optional(),
  meetingUrl: z.string().optional(),
  rrule: z.string().optional(),
  note: z.string().optional(),
});

export const EventMoveSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  allDay: z.boolean().optional(),
});

export const EventDeleteSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
});

export const eventActionHandlers: Record<string, ActionHandler> = {
  'event.create': (ctx, payload) => {
    const parsed = EventCreateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, d.projectId);
    if (d.projectId && !project) throw new DomainError(404, 'not_found', 'Referenced project not found');

    ctx.assertCan('event.create', {
      ownerId: project ? project.owner_id : ctx.actor.userId,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });

    const id = d.id ?? generateId('evt');
    const ownerId = project ? project.owner_id : ctx.actor.userId;
    const endDate = d.endDate ?? d.startDate;
    ctx.db
      .prepare(
        `INSERT INTO events (
           id, owner_id, project_id, title, start_date, end_date,
           start_time, end_time, all_day, category, location, meeting_url,
           rrule, note, source, external_uid, read_only, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', '', 0, 1, ?, ?)`
      )
      .run(
        id, ownerId, d.projectId, d.title, d.startDate, endDate,
        d.startTime, d.endTime, d.allDay ? 1 : 0, d.category, d.location, d.meetingUrl,
        d.rrule, d.note, ctx.ts, ctx.ts
      );
    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Record<string, unknown>
    );
    return {
      data: { event: afterRow },
      entityType: 'event',
      entityId: id,
      projectId: d.projectId,
      summaryZh: `新建日程「${d.title}」`,
      entries: [
        {
          entityType: 'event',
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

  'event.update': (ctx, payload) => {
    const parsed = EventUpdateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM events WHERE id = ?')
      .get(d.id) as DbEventRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Event not found');
    if (current.read_only) {
      throw new DomainError(403, 'read_only_resource', 'External synced calendar event is read-only');
    }
    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, current.project_id);
    ctx.assertCan('event.update', {
      ownerId: current.owner_id,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `event:${current.id}`);

    assertMove(ctx,current.owner_id,current.project_id,d.projectId);
    const nextVersion = current.version + 1;
    ctx.db
      .prepare(
        `UPDATE events SET
           project_id = ?, title = ?, start_date = ?, end_date = ?,
           start_time = ?, end_time = ?, all_day = ?, category = ?,
           location = ?, meeting_url = ?, rrule = ?, note = ?,
           version = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        d.projectId !== undefined ? d.projectId : current.project_id,
        d.title ?? current.title,
        d.startDate ?? current.start_date,
        d.endDate ?? current.end_date,
        d.startTime ?? current.start_time,
        d.endTime ?? current.end_time,
        d.allDay !== undefined ? (d.allDay ? 1 : 0) : current.all_day,
        d.category ?? current.category,
        d.location ?? current.location,
        d.meetingUrl ?? current.meeting_url,
        d.rrule ?? current.rrule,
        d.note ?? current.note,
        nextVersion,
        ctx.ts,
        current.id
      );

    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM events WHERE id = ?').get(current.id) as Record<string, unknown>
    );
    return {
      data: { event: afterRow },
      entityType: 'event',
      entityId: current.id,
      projectId: current.project_id,
      summaryZh: `更新日程「${d.title ?? current.title}」`,
      entries: [
        {
          entityType: 'event',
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

  'event.move': (ctx, payload) => {
    const parsed = EventMoveSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const out = eventActionHandlers['event.update']!(ctx, {
      id: d.id,
      baseVersion: d.baseVersion,
      startDate: d.startDate,
      endDate: d.endDate ?? d.startDate,
      startTime: d.startTime,
      endTime: d.endTime,
      allDay: d.allDay,
    });
    const title = (out.data.event as { title?: string })?.title ?? d.id;
    out.summaryZh = `调整日程「${title}」至 ${d.startDate}${d.startTime ? ` ${d.startTime}` : ''}`;
    return out;
  },

  'event.delete': (ctx, payload) => {
    const parsed = EventDeleteSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM events WHERE id = ?')
      .get(d.id) as DbEventRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Event not found');
    if (current.read_only) {
      throw new DomainError(403, 'read_only_resource', 'External synced calendar event is read-only');
    }
    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, current.project_id);
    ctx.assertCan('event.delete', {
      ownerId: current.owner_id,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `event:${current.id}`);

    ctx.db.prepare('DELETE FROM events WHERE id = ?').run(current.id);
    return {
      data: { deletedId: current.id },
      entityType: 'event',
      entityId: current.id,
      projectId: current.project_id,
      summaryZh: `删除日程「${current.title}」`,
      entries: [
        {
          entityType: 'event',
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
