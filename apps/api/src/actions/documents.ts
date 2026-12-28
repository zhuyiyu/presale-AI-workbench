import { z } from 'zod';
import { DomainError } from '../db/repositories.js';
import {
  projectRecipients,
  resolveProjectContext,
  type ActionHandler,
} from './types.js';

export const DocSaveSchema = z.object({
  projectId: z.string().min(1),
  taskId: z.string().default(''),
  markdown: z.string(),
  baseVersion: z.number().int().min(0).optional(),
});

export const documentActionHandlers: Record<string, ActionHandler> = {
  'doc.save': (ctx, payload) => {
    const parsed = DocSaveSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;

    // Review documents (e.g., review:week:2026-W52) are owned directly by actor; project docs check project ACL.
    const isReviewDoc = d.projectId.startsWith('review:') || d.projectId.startsWith('personal:');
    let ownerId = ctx.actor.userId;
    let projectIdForAcl: string | null = null;
    let displayDocName = d.projectId.startsWith('review:week:')
      ? '周复盘纪要'
      : d.projectId.startsWith('review:month:')
        ? '月度复盘纪要'
        : '个人文档';

    if (!isReviewDoc) {
      const { project, memberRole } = resolveProjectContext(ctx.db, ctx.actor, d.projectId);
      if (!project) {
        throw new DomainError(404, 'not_found', 'Referenced project not found');
      }
      ctx.assertCan('doc.save', {
        ownerId: project.owner_id,
        projectOwnerId: project.owner_id,
        projectVisibility: project.visibility,
        projectMemberRole: memberRole,
      });
      ownerId = project.owner_id;
      projectIdForAcl = project.id;
      displayDocName = d.taskId
        ? `「${project.name}」子任务文档`
        : `「${project.name}」项目文档`;

      if (d.taskId) {
        const task = ctx.db
          .prepare('SELECT id, project_id FROM tasks WHERE id = ?')
          .get(d.taskId) as { id: string; project_id: string | null } | undefined;
        if (!task) throw new DomainError(404, 'not_found', 'Referenced task not found');
        if (task.project_id !== d.projectId) {
          throw new DomainError(400, 'validation_error', '任务不属于该项目');
        }
      }
    } else {
      ctx.assertCan('doc.save', { ownerId: ctx.actor.userId });
    }

    const latest = ctx.db
      .prepare(
        `SELECT version, markdown, updated_by, created_at FROM document_versions
         WHERE owner_id = ? AND project_id = ? AND task_id = ?
         ORDER BY version DESC LIMIT 1`
      )
      .get(ownerId, d.projectId, d.taskId) as
      | { version: number; markdown: string; updated_by: string; created_at: string }
      | undefined;

    const currentVersion = latest ? latest.version : 0;
    const expectedBase = d.baseVersion ?? ctx.baseVersion;
    if (expectedBase !== undefined && expectedBase !== currentVersion) {
      throw new DomainError(409, 'version_conflict', '数据已被更新，请刷新后重试', {
        label: `doc:${d.projectId}:${d.taskId}`,
        expected: expectedBase,
        actual: currentVersion,
        serverDocument: {
          projectId: d.projectId,
          taskId: d.taskId,
          version: currentVersion,
          markdown: latest ? latest.markdown : '',
          ...(latest ? { updatedBy: latest.updated_by, createdAt: latest.created_at } : {}),
        },
      });
    }

    const nextVersion = currentVersion + 1;
    ctx.db
      .prepare(
        `INSERT INTO document_versions (owner_id, project_id, task_id, version, markdown, updated_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(ownerId, d.projectId, d.taskId, nextVersion, d.markdown, ctx.actor.userId, ctx.ts);

    const history = ctx.db
      .prepare(
        `SELECT version, markdown, updated_by, created_at FROM document_versions
         WHERE owner_id = ? AND project_id = ? AND task_id = ?
         ORDER BY version DESC`
      )
      .all(ownerId, d.projectId, d.taskId);

    const docKey = `${ownerId}|${d.projectId}|${d.taskId}`;
    return {
      data: {
        document: {
          ownerId,
          projectId: d.projectId,
          taskId: d.taskId,
          version: nextVersion,
          markdown: d.markdown,
          updatedBy: ctx.actor.userId,
          createdAt: ctx.ts,
        },
        history,
      },
      entityType: 'document',
      entityId: docKey,
      projectId: projectIdForAcl,
      summaryZh: `保存${displayDocName} v${nextVersion}`,
      entries: [
        {
          entityType: 'document',
          entityId: docKey,
          op: currentVersion === 0 ? 'create' : 'update',
          beforeVersion: currentVersion,
          afterVersion: nextVersion,
          beforeRow: latest
            ? {
                owner_id: ownerId,
                project_id: d.projectId,
                task_id: d.taskId,
                version: latest.version,
                markdown: latest.markdown,
              }
            : null,
          afterRow: {
            owner_id: ownerId,
            project_id: d.projectId,
            task_id: d.taskId,
            version: nextVersion,
            markdown: d.markdown,
          },
        },
      ],
      recipients: projectRecipients(ctx.db, ownerId, projectIdForAcl),
    };
  },
};
