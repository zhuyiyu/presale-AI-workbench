import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  normalizeProjectTypeName,
  stagesOfProjectType,
} from '@workbench/shared';
import { generateId } from '../auth/crypto.js';
import {
  DomainError,
  getProjectAudienceUserIds,
  getProjectMemberRole,
  safeJsonParse,
  type DbProjectRow,
} from '../db/repositories.js';
import {
  assertVersion,
  toPlainRow,
  type ActionHandler,
} from './types.js';

function readStageTemplatesSetting(db: DatabaseSync, userId: string): unknown {
  const row = db
    .prepare(
      `SELECT value_json FROM user_settings
       WHERE user_id = ? AND setting_key = 'stage_templates'`
    )
    .get(userId) as { value_json: string } | undefined;
  if (!row) return null;
  return safeJsonParse<unknown>(row.value_json, null);
}

export const ProjectCreateSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1).max(200),
  client: z.string().max(200).default(''),
  type: z.string().max(100).default('通用项目'),
  stage: z.string().max(100).default(''),
  status: z.string().max(40).default('active'),
  priority: z.string().max(20).default('中'),
  risk: z.string().max(20).default('低'),
  visibility: z.enum(['private', 'shared']).default('private'),
  aiScopePolicy: z.enum(['normal', 'isolated']).default('normal'),
  modules: z.array(z.string()).default([]),
  progressSummary: z.string().default(''),
  nextStep: z.string().default(''),
  dueDate: z.string().default(''),
  extra: z.record(z.unknown()).default({}),
});

export const ProjectUpdateSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  name: z.string().min(1).max(200).optional(),
  client: z.string().max(200).optional(),
  type: z.string().max(100).optional(),
  stage: z.string().max(100).optional(),
  status: z.string().max(40).optional(),
  priority: z.string().max(20).optional(),
  risk: z.string().max(20).optional(),
  visibility: z.enum(['private', 'shared']).optional(),
  aiScopePolicy: z.enum(['normal', 'isolated']).optional(),
  modules: z.array(z.string()).optional(),
  progressSummary: z.string().optional(),
  nextStep: z.string().optional(),
  dueDate: z.string().optional(),
  extra: z.record(z.unknown()).optional(),
});

export const ProjectUpdateProgressSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  stage: z.string().max(100).optional(),
  progressSummary: z.string().optional(),
  progress: z.string().optional(),
  nextStep: z.string().optional(),
  risk: z.string().max(20).optional(),
  dueDate: z.string().optional(),
});

export const ProjectArchiveSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
  archived: z.boolean().default(true),
});

export const ProjectDeleteSchema = z.object({
  id: z.string().min(1),
  baseVersion: z.number().int().min(1).optional(),
});

const ProjectShareMemberSchema = z.object({
  projectId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(['owner', 'editor', 'viewer']).nullable(),
});

export const projectActionHandlers: Record<string, ActionHandler> = {
  'project.create': (ctx, payload) => {
    ctx.assertCan('project.create');
    const parsed = ProjectCreateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const id = d.id ?? generateId('prj');
    const normalizedType = normalizeProjectTypeName(d.type);
    const stageTemplatesSetting = readStageTemplatesSetting(ctx.db, ctx.actor.userId);
    const explicitStage = d.stage.trim();
    const resolvedStage =
      explicitStage ||
      stagesOfProjectType(normalizedType, stageTemplatesSetting)[0] ||
      '进行中';
    ctx.db
      .prepare(
        `INSERT INTO projects (
           id, owner_id, name, client, type, stage, status, priority, risk,
           visibility, ai_scope_policy, modules_json, progress_summary, next_step,
           due_date, extra_json, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        id, ctx.actor.userId, d.name, d.client, normalizedType, resolvedStage, d.status, d.priority, d.risk,
        d.visibility, d.aiScopePolicy, JSON.stringify(d.modules), d.progressSummary, d.nextStep,
        d.dueDate, JSON.stringify(d.extra), ctx.ts, ctx.ts
      );
    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown>
    );
    return {
      data: { project: afterRow },
      entityType: 'project',
      entityId: id,
      projectId: id,
      summaryZh: `新建项目「${d.name}」`,
      entries: [
        {
          entityType: 'project',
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

  'project.update': (ctx, payload) => {
    const parsed = ProjectUpdateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(d.id) as DbProjectRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Project not found');

    const memberRole = getProjectMemberRole(ctx.db, current.id, ctx.actor.userId);
    ctx.assertCan('project.update', {
      ownerId: current.owner_id,
      projectOwnerId: current.owner_id,
      projectVisibility: current.visibility,
      projectMemberRole: memberRole,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `project:${current.id}`);

    const nextVersion = current.version + 1;
    ctx.db
      .prepare(
        `UPDATE projects SET
           name = ?, client = ?, type = ?, stage = ?, status = ?, priority = ?, risk = ?,
           visibility = ?, ai_scope_policy = ?, modules_json = ?, progress_summary = ?,
           next_step = ?, due_date = ?, extra_json = ?, version = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        d.name ?? current.name,
        d.client ?? current.client,
        d.type ?? current.type,
        d.stage ?? current.stage,
        d.status ?? current.status,
        d.priority ?? current.priority,
        d.risk ?? current.risk,
        d.visibility ?? current.visibility,
        d.aiScopePolicy ?? current.ai_scope_policy,
        d.modules ? JSON.stringify(d.modules) : current.modules_json,
        d.progressSummary ?? current.progress_summary,
        d.nextStep ?? current.next_step,
        d.dueDate ?? current.due_date,
        d.extra ? JSON.stringify(d.extra) : current.extra_json,
        nextVersion,
        ctx.ts,
        current.id
      );

    const afterRow = toPlainRow(
      ctx.db.prepare('SELECT * FROM projects WHERE id = ?').get(current.id) as Record<string, unknown>
    );
    return {
      data: { project: afterRow },
      entityType: 'project',
      entityId: current.id,
      projectId: current.id,
      summaryZh: `更新项目「${d.name ?? current.name}」`,
      entries: [
        {
          entityType: 'project',
          entityId: current.id,
          op: 'update',
          beforeVersion: current.version,
          afterVersion: nextVersion,
          beforeRow: toPlainRow(current as unknown as Record<string, unknown>),
          afterRow,
        },
      ],
      recipients: getProjectAudienceUserIds(ctx.db, current.id),
    };
  },

  'project.update_progress': (ctx, payload) => {
    const parsed = ProjectUpdateProgressSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    return projectActionHandlers['project.update']!(ctx, {
      id: d.id,
      baseVersion: d.baseVersion,
      stage: d.stage,
      progressSummary: d.progressSummary ?? d.progress,
      nextStep: d.nextStep,
      risk: d.risk,
      dueDate: d.dueDate,
    });
  },

  'project.archive': (ctx, payload) => {
    const parsed = ProjectArchiveSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const out = projectActionHandlers['project.update']!(ctx, {
      id: d.id,
      baseVersion: d.baseVersion,
      status: d.archived ? 'archived' : 'active',
    });
    const projName = (out.data.project as { name?: string })?.name ?? d.id;
    out.summaryZh = d.archived ? `归档项目「${projName}」` : `恢复项目「${projName}」`;
    return out;
  },

  'project.delete': (ctx, payload) => {
    const parsed = ProjectDeleteSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(d.id) as DbProjectRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Project not found');

    const memberRole = getProjectMemberRole(ctx.db, current.id, ctx.actor.userId);
    ctx.assertCan('project.delete', {
      ownerId: current.owner_id,
      projectOwnerId: current.owner_id,
      projectVisibility: current.visibility,
      projectMemberRole: memberRole,
    });
    assertVersion(d.baseVersion ?? ctx.baseVersion, current.version, `project:${current.id}`);

    const recipients = getProjectAudienceUserIds(ctx.db, current.id);
    // Detach child tasks & notes rather than silently wiping user's work
    ctx.db.prepare('UPDATE tasks SET project_id = NULL, updated_at = ? WHERE project_id = ?').run(ctx.ts, current.id);
    ctx.db.prepare('UPDATE events SET project_id = NULL, updated_at = ? WHERE project_id = ?').run(ctx.ts, current.id);
    ctx.db.prepare('UPDATE notes SET project_id = NULL, updated_at = ? WHERE project_id = ?').run(ctx.ts, current.id);
    ctx.db.prepare('DELETE FROM projects WHERE id = ?').run(current.id);

    return {
      data: { deletedId: current.id },
      entityType: 'project',
      entityId: current.id,
      projectId: null,
      summaryZh: `删除项目「${current.name}」`,
      entries: [
        {
          entityType: 'project',
          entityId: current.id,
          op: 'delete',
          beforeVersion: current.version,
          afterVersion: 0,
          beforeRow: toPlainRow(current as unknown as Record<string, unknown>),
          afterRow: null,
        },
      ],
      recipients,
    };
  },

  'project.share_member': (ctx, payload) => {
    const parsed = ProjectShareMemberSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const current = ctx.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(d.projectId) as DbProjectRow | undefined;
    if (!current) throw new DomainError(404, 'not_found', 'Project not found');

    const memberRole = getProjectMemberRole(ctx.db, current.id, ctx.actor.userId);
    ctx.assertCan('project.share', {
      ownerId: current.owner_id,
      projectOwnerId: current.owner_id,
      projectVisibility: current.visibility,
      projectMemberRole: memberRole,
    });

    if (d.role === null) {
      ctx.db
        .prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?')
        .run(d.projectId, d.userId);
    } else {
      ctx.db
        .prepare("UPDATE projects SET visibility = 'shared', updated_at = ? WHERE id = ?")
        .run(ctx.ts, d.projectId);
      ctx.db
        .prepare(
          `INSERT INTO project_members (project_id, user_id, role, added_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`
        )
        .run(d.projectId, d.userId, d.role, ctx.ts);
    }

    const recipients = [...new Set([...getProjectAudienceUserIds(ctx.db, d.projectId), d.userId])];
    return {
      data: { projectId: d.projectId, userId: d.userId, role: d.role },
      entityType: 'project',
      entityId: d.projectId,
      projectId: d.projectId,
      summaryZh: d.role
        ? `共享项目「${current.name}」给成员(${d.role})`
        : `移除项目「${current.name}」共享成员`,
      entries: [],
      recipients,
      recordChangeBatch: false,
    };
  },
};
