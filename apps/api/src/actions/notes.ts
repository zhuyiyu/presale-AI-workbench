import { z } from 'zod';
import { generateId } from '../auth/crypto.js';
import { DomainError } from '../db/repositories.js';
import {
  assertVersion,
  assertMove,
  projectRecipients,
  resolveProjectContext,
  toPlainRow,
  type ActionHandler,
} from './types.js';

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

export const NoteCreateSchema = z.object({
  id: z.string().min(1).optional(),
  projectId: z.string().nullable().default(null),
  category: z.string().default('其他'),
  content: z.string().min(1),
  pinned: z.boolean().default(false),
});

export const NoteUpdateSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  projectId: z.string().nullable().optional(),
  category: z.string().optional(),
  content: z.string().min(1).optional(),
  pinned: z.boolean().optional(),
});

export const NoteDeleteSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
});

export const noteActionHandlers: Record<string, ActionHandler> = {
  'note.create': (ctx, payload) => {
    const parsed = NoteCreateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, d.projectId);
    if (d.projectId && !project) throw new DomainError(404, 'not_found', 'Referenced project not found');

    ctx.assertCan('note.create', {
      ownerId: project ? project.owner_id : ctx.actor.userId,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });

    const id = d.id ?? generateId('not');
    const ownerId = project ? project.owner_id : ctx.actor.userId;
    ctx.db
      .prepare(
        `INSERT INTO notes (
           id, owner_id, project_id, category, content, pinned, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(id, ownerId, d.projectId, d.category, d.content, d.pinned ? 1 : 0, ctx.ts, ctx.ts);
    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as Record<string, unknown>
    );
    return {
      data: { note: afterRow },
      entityType: 'note',
      entityId: id,
      projectId: d.projectId,
      summaryZh: `新增随手记（${d.category}）`,
      entries: [
        {
          entityType: 'note',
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

  'note.update': (ctx, payload) => {
    const parsed = NoteUpdateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM notes WHERE id = ?')
      .get(d.id) as DbNoteRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Note not found');

    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, current.project_id);
    ctx.assertCan('note.update', {
      ownerId: current.owner_id,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `note:${current.id}`);

    assertMove(ctx,current.owner_id,current.project_id,d.projectId);
    const nextVersion = current.version + 1;
    ctx.db
      .prepare(
        `UPDATE notes SET
           project_id = ?, category = ?, content = ?, pinned = ?, version = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        d.projectId !== undefined ? d.projectId : current.project_id,
        d.category ?? current.category,
        d.content ?? current.content,
        d.pinned !== undefined ? (d.pinned ? 1 : 0) : current.pinned,
        nextVersion,
        ctx.ts,
        current.id
      );

    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM notes WHERE id = ?').get(current.id) as Record<string, unknown>
    );
    return {
      data: { note: afterRow },
      entityType: 'note',
      entityId: current.id,
      projectId: current.project_id,
      summaryZh: '更新随手记',
      entries: [
        {
          entityType: 'note',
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

  'note.delete': (ctx, payload) => {
    const parsed = NoteDeleteSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM notes WHERE id = ?')
      .get(d.id) as DbNoteRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Note not found');

    const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, current.project_id);
    ctx.assertCan('note.delete', {
      ownerId: current.owner_id,
      projectOwnerId: project?.owner_id,
      projectVisibility: project?.visibility,
      projectMemberRole: memberRole,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `note:${current.id}`);

    ctx.db.prepare('DELETE FROM notes WHERE id = ?').run(current.id);
    return {
      data: { deletedId: current.id },
      entityType: 'note',
      entityId: current.id,
      projectId: current.project_id,
      summaryZh: '删除随手记',
      entries: [
        {
          entityType: 'note',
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
