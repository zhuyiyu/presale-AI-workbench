import { z } from 'zod';
import { CaptureSourceSchema, CaptureStatusSchema } from '@workbench/shared';
import { generateId } from '../auth/crypto.js';
import { DomainError, type DbCaptureRow } from '../db/repositories.js';
import { assertVersion, toPlainRow, type ActionHandler } from './types.js';

export const CaptureCreateSchema = z.object({
  id: z.string().min(1).optional(),
  content: z.string().min(1).max(8000),
  source: CaptureSourceSchema.default('web'),
  attachments: z.array(z.record(z.unknown())).default([]),
});

export const CaptureUpdateStatusSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  status: CaptureStatusSchema,
  aiSuggestionId: z.string().max(128).optional(),
});

export const CaptureDeleteSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
});

export const captureActionHandlers: Record<string, ActionHandler> = {
  'capture.create': (ctx, payload) => {
    ctx.assertCan('capture.create', { ownerId: ctx.actor.userId });
    const parsed = CaptureCreateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const id = d.id ?? generateId('cap');
    const attachmentsJson = JSON.stringify(d.attachments ?? []);
    ctx.db
      .prepare(
        `INSERT INTO captures (
           id, owner_id, content, source, status, attachments_json, ai_suggestion_id, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'pending', ?, '', 1, ?, ?)`
      )
      .run(id, ctx.actor.userId, d.content.trim(), d.source, attachmentsJson, ctx.ts, ctx.ts);

    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM captures WHERE id = ?').get(id) as Record<string, unknown>
    );
    return {
      data: { capture: afterRow },
      entityType: 'capture',
      entityId: id,
      projectId: null,
      summaryZh: `快速捕获「${d.content.trim().slice(0, 24)}」`,
      entries: [
        {
          entityType: 'capture',
          entityId: id,
          op: 'create',
          beforeVersion: 0,
          afterVersion: 1,
          beforeRow: null,
          afterRow,
        },
      ],
      recipients: [ctx.actor.userId],
    };
  },

  'capture.update_status': (ctx, payload) => {
    const parsed = CaptureUpdateStatusSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM captures WHERE id = ? AND owner_id = ?')
      .get(d.id, ctx.actor.userId) as DbCaptureRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Capture not found');
    ctx.assertCan('note.update', { ownerId: current.owner_id });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `capture:${current.id}`);

    const nextVersion = current.version + 1;
    ctx.db
      .prepare(
        `UPDATE captures
         SET status = ?, ai_suggestion_id = ?, version = ?, updated_at = ?
         WHERE id = ? AND owner_id = ?`
      )
      .run(
        d.status,
        d.aiSuggestionId ?? current.ai_suggestion_id,
        nextVersion,
        ctx.ts,
        current.id,
        ctx.actor.userId
      );

    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM captures WHERE id = ?').get(current.id) as Record<string, unknown>
    );
    return {
      data: { capture: afterRow },
      entityType: 'capture',
      entityId: current.id,
      projectId: null,
      summaryZh: `更新捕获状态为 ${d.status}`,
      entries: [
        {
          entityType: 'capture',
          entityId: current.id,
          op: 'update',
          beforeVersion: current.version,
          afterVersion: nextVersion,
          beforeRow: toPlainRow(current as unknown as Record<string, unknown>),
          afterRow,
        },
      ],
      recipients: [ctx.actor.userId],
    };
  },

  'capture.delete': (ctx, payload) => {
    const parsed = CaptureDeleteSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM captures WHERE id = ? AND owner_id = ?')
      .get(d.id, ctx.actor.userId) as DbCaptureRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Capture not found');
    ctx.assertCan('note.delete', { ownerId: current.owner_id });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `capture:${current.id}`);

    ctx.db.prepare('DELETE FROM captures WHERE id = ? AND owner_id = ?').run(current.id, ctx.actor.userId);
    return {
      data: { deletedId: current.id },
      entityType: 'capture',
      entityId: current.id,
      projectId: null,
      summaryZh: '删除快速捕获记录',
      entries: [
        {
          entityType: 'capture',
          entityId: current.id,
          op: 'delete',
          beforeVersion: current.version,
          afterVersion: current.version,
          beforeRow: toPlainRow(current as unknown as Record<string, unknown>),
          afterRow: null,
        },
      ],
      recipients: [ctx.actor.userId],
    };
  },
};
