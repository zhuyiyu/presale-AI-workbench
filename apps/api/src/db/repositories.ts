import type { DatabaseSync } from 'node:sqlite';
import {
  defaultAiLimitsForRole,
  defaultAiPolicyForRole,
  defaultModuleFlagsForRole,
  type Actor,
  type AiLimits,
  type AiPolicy,
  type ModuleFlags,
  type ProjectRole,
  type SystemRole,
  type User,
} from '@workbench/shared';
import { nowIso } from './client.js';
import type { WorkbenchEdition } from '../auth/middleware.js';

export interface DbUserRow {
  id: string;
  tenant_id?: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: SystemRole;
  status: 'active' | 'disabled';
  module_flags_json: string;
  ai_policy_json: string;
  created_at: string;
  updated_at: string;
}

export interface DbProjectRow {
  id: string;
  tenant_id?: string;
  owner_id: string;
  name: string;
  client: string;
  type: string;
  stage: string;
  status: string;
  priority: string;
  risk: string;
  visibility: 'private' | 'shared';
  ai_scope_policy: 'normal' | 'isolated';
  modules_json: string;
  progress_summary: string;
  next_step: string;
  due_date: string;
  extra_json: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface DbTaskRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  title: string;
  module: string;
  status: string;
  priority: string;
  due_date: string;
  follow_up_date: string;
  waiting_for: string;
  wait_contact: string;
  wait_contact_role: string;
  follow_up_count: number;
  last_followed_up_at: string;
  estimated_minutes: number;
  scheduled_date: string;
  scheduled_start: string;
  scheduled_end: string;
  pinned_top3_date: string;
  note: string;
  external_ref_json: string;
  version: number;
  completed_at: string;
  created_at: string;
  updated_at: string;
}

export interface DbEventRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  title: string;
  start_date: string;
  end_date: string;
  start_time: string;
  end_time: string;
  all_day: number;
  category: string;
  location: string;
  meeting_url: string;
  rrule: string;
  note: string;
  source: string;
  external_uid: string;
  read_only: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface DbCaptureRow {
  id: string;
  owner_id: string;
  content: string;
  source: 'web' | 'widget' | 'voice' | 'cli' | 'hotkey';
  status: 'pending' | 'triaged' | 'archived';
  attachments_json: string;
  ai_suggestion_id: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export function getCaptureById(db: DatabaseSync, captureId: string): DbCaptureRow | null {
  const row = db
    .prepare('SELECT * FROM captures WHERE id = ?')
    .get(captureId) as DbCaptureRow | undefined;
  return row ?? null;
}

export function listUserCaptures(
  db: DatabaseSync,
  ownerId: string,
  options: { status?: string; limit?: number } = {}
): DbCaptureRow[] {
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
  if (options.status && ['pending', 'triaged', 'archived'].includes(options.status)) {
    return db
      .prepare(
        `SELECT * FROM captures
         WHERE owner_id = ? AND status = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(ownerId, options.status, limit) as unknown as DbCaptureRow[];
  }
  return db
    .prepare(
      `SELECT * FROM captures
       WHERE owner_id = ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(ownerId, limit) as unknown as DbCaptureRow[];
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface StoredUserAiPolicy {
  /** User self-service preferences (booleans) plus admin-only quota/model fields. */
  preferences: AiPolicy;
  /** Admin-managed ceilings; never writable through self-service actions. */
  limits: AiLimits;
  /** Effective AI policy = preference ∩ limits. */
  effective: AiPolicy;
}

function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function readStoredUserAiPolicy(
  row: Pick<DbUserRow, 'role' | 'ai_policy_json'>,
  edition: WorkbenchEdition = 'enterprise'
): StoredUserAiPolicy {
  const base = defaultAiPolicyForRole(row.role);
  const baseLimits = defaultAiLimitsForRole(row.role);
  const raw = safeJsonParse<Record<string, unknown>>(row.ai_policy_json, {});
  const rawLimits =
    raw.limits && typeof raw.limits === 'object' && !Array.isArray(raw.limits)
      ? (raw.limits as Record<string, unknown>)
      : {};
  // Legacy rows predate the explicit admin limits object.
  // - enterprise: preserve an explicit legacy false as an admin ceiling so an admin-disabled
  //   account cannot be self-reopened.
  // - personal: there is no admin action to clear limits, so do not freeze legacy preferences
  //   as admin ceilings; keep the original preference and role/owner defaults instead.
  // In both editions an explicit limits object always wins and is preserved verbatim.
  const readLimitBoolean = (key: keyof AiLimits): boolean => {
    if (Object.prototype.hasOwnProperty.call(rawLimits, key)) {
      return pickBoolean(rawLimits[key], baseLimits[key]);
    }
    if (edition === 'enterprise' && raw[key] === false) return false;
    return baseLimits[key];
  };

  const preferences: AiPolicy = {
    chat: pickBoolean(raw.chat, base.chat),
    directWrite: pickBoolean(raw.directWrite, base.directWrite),
    hostMemory: pickBoolean(raw.hostMemory, base.hostMemory),
    hostDocs: pickBoolean(raw.hostDocs, base.hostDocs),
    dailyLimit:
      typeof raw.dailyLimit === 'number' && Number.isFinite(raw.dailyLimit)
        ? raw.dailyLimit
        : base.dailyLimit,
    allowedModels: Array.isArray(raw.allowedModels)
      ? raw.allowedModels.filter((item): item is string => typeof item === 'string')
      : [...base.allowedModels],
  };

  const limits: AiLimits = {
    chat: readLimitBoolean('chat'),
    directWrite: readLimitBoolean('directWrite'),
    hostMemory: readLimitBoolean('hostMemory'),
    hostDocs: readLimitBoolean('hostDocs'),
  };

  // Hardcoded iron rule: non-super_admin can never hold hostMemory/hostDocs, even if a
  // legacy row or admin patch tried to set them.
  if (row.role !== 'super_admin') {
    preferences.hostMemory = false;
    preferences.hostDocs = false;
    limits.hostMemory = false;
    limits.hostDocs = false;
  }

  const effective: AiPolicy = {
    chat: preferences.chat && limits.chat,
    directWrite: preferences.directWrite && limits.directWrite,
    hostMemory: preferences.hostMemory && limits.hostMemory,
    hostDocs: preferences.hostDocs && limits.hostDocs,
    dailyLimit: preferences.dailyLimit,
    allowedModels: [...preferences.allowedModels],
  };

  return { preferences, limits, effective };
}

export function serializeStoredUserAiPolicy(preferences: AiPolicy, limits: AiLimits): string {
  return JSON.stringify({
    chat: preferences.chat,
    directWrite: preferences.directWrite,
    hostMemory: preferences.hostMemory,
    hostDocs: preferences.hostDocs,
    dailyLimit: preferences.dailyLimit,
    allowedModels: [...preferences.allowedModels],
    limits: {
      chat: limits.chat,
      directWrite: limits.directWrite,
      hostMemory: limits.hostMemory,
      hostDocs: limits.hostDocs,
    },
  });
}

export function mapUserRow(row: DbUserRow, edition?: WorkbenchEdition | number): User {
  const resolved: WorkbenchEdition =
    edition === 'personal' ? 'personal' : 'enterprise';
  return readStoredUserAiPolicyMapped(row, resolved);
}

export function mapUserRowForEdition(row: DbUserRow, edition: WorkbenchEdition): User {
  return readStoredUserAiPolicyMapped(row, edition);
}

function readStoredUserAiPolicyMapped(row: DbUserRow, edition: WorkbenchEdition): User {
  const stored = readStoredUserAiPolicy(row, edition);
  const parsedModuleFlags = safeJsonParse<Partial<ModuleFlags> | null>(row.module_flags_json, null);
  const rawModuleFlags: Partial<ModuleFlags> =
    parsedModuleFlags && typeof parsedModuleFlags === 'object' && !Array.isArray(parsedModuleFlags)
      ? parsedModuleFlags
      : {};
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    moduleFlags: {
      // calendar/apps keep the role-default merge policy unchanged.
      ...defaultModuleFlagsForRole(row.role),
      ...rawModuleFlags,
      // news/learning require explicit persisted authorization: missing keys, wrong
      // types and disabled values all map to false, matching resolveModuleEnabled.
      news: rawModuleFlags.news === true,
      learning: rawModuleFlags.learning === true,
    },
    aiPolicy: stored.effective,
    aiLimits: stored.limits,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getUserById(db: DatabaseSync, userId: string): DbUserRow | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as DbUserRow | undefined;
  return row ?? null;
}

export function getUserByUsername(db: DatabaseSync, username: string): DbUserRow | null {
  const row = db
    .prepare('SELECT * FROM users WHERE username = ?')
    .get(username) as DbUserRow | undefined;
  return row ?? null;
}

export function countActiveSuperAdmins(db: DatabaseSync, excludeUserId?: string): number {
  const row = excludeUserId
    ? (db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM users WHERE role = 'super_admin' AND status = 'active' AND id != ?"
        )
        .get(excludeUserId) as { cnt: number })
    : (db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'super_admin' AND status = 'active'")
        .get() as { cnt: number });
  return Number(row?.cnt ?? 0);
}

export class DomainError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function updateUserRoleOrStatus(
  db: DatabaseSync,
  targetUserId: string,
  patch: { role?: SystemRole; status?: 'active' | 'disabled' }
): DbUserRow {
  const current = getUserById(db, targetUserId);
  if (!current) {
    throw new DomainError(404, 'not_found', 'User not found');
  }
  const nextRole = patch.role ?? current.role;
  const nextStatus = patch.status ?? current.status;

  if (
    current.role === 'super_admin' &&
    current.status === 'active' &&
    (nextRole !== 'super_admin' || nextStatus !== 'active') &&
    countActiveSuperAdmins(db, current.id) === 0
  ) {
    throw new DomainError(
      409,
      'last_super_admin_protected',
      'Cannot disable or demote the last active super_admin'
    );
  }

  const ts = nowIso();
  db.prepare('UPDATE users SET role = ?, status = ?, updated_at = ? WHERE id = ?').run(
    nextRole,
    nextStatus,
    ts,
    targetUserId
  );

  const updated = getUserById(db, targetUserId);
  if (!updated) throw new DomainError(500, 'internal_error', 'Failed to reload updated user');
  return updated;
}

export function getProjectMemberRole(
  db: DatabaseSync,
  projectId: string,
  userId: string
): ProjectRole | null {
  const row = db
    .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
    .get(projectId, userId) as { role: ProjectRole } | undefined;
  return row ? row.role : null;
}

export function listUserProjectRoles(
  db: DatabaseSync,
  userId: string
): Map<string, ProjectRole> {
  const rows = db
    .prepare('SELECT project_id, role FROM project_members WHERE user_id = ?')
    .all(userId) as Array<{ project_id: string; role: ProjectRole }>;
  return new Map(rows.map((r) => [r.project_id, r.role]));
}

export function getProjectAudienceUserIds(db: DatabaseSync, projectId: string): string[] {
  const project = db
    .prepare('SELECT owner_id FROM projects WHERE id = ?')
    .get(projectId) as { owner_id: string } | undefined;
  if (!project) return [];
  const members = db
    .prepare('SELECT user_id FROM project_members WHERE project_id = ?')
    .all(projectId) as Array<{ user_id: string }>;
  const set = new Set<string>([project.owner_id]);
  for (const m of members) set.add(m.user_id);
  return [...set];
}

/**
 * Lists projects visible to actor (row-level owner_id + shared project_members).
 * When forGlobalAi is true, projects with ai_scope_policy = 'isolated' are strictly excluded.
 */
export function listVisibleProjects(
  db: DatabaseSync,
  actor: Actor,
  options: { forGlobalAi?: boolean } = {}
): DbProjectRow[] {
  const isolateClause = options.forGlobalAi ? "AND p.ai_scope_policy != 'isolated'" : '';
  return db
    .prepare(
      `SELECT DISTINCT p.*
       FROM projects p
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE (p.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL))
         ${isolateClause}
       ORDER BY p.updated_at DESC`
    )
    .all(actor.userId, actor.userId) as unknown as DbProjectRow[];
}

/**
 * Lists tasks visible to actor (owned tasks or tasks belonging to shared projects where actor is a member).
 * When forGlobalAi is true, tasks belonging to privacy-isolated projects are excluded.
 */
export function listVisibleTasks(
  db: DatabaseSync,
  actor: Actor,
  options: { forGlobalAi?: boolean } = {}
): DbTaskRow[] {
  const isolateClause = options.forGlobalAi
    ? "AND (p.id IS NULL OR p.ai_scope_policy != 'isolated')"
    : '';
  return db
    .prepare(
      `SELECT DISTINCT t.*
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE (t.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL))
         ${isolateClause}
       ORDER BY t.updated_at DESC`
    )
    .all(actor.userId, actor.userId) as unknown as DbTaskRow[];
}

/**
 * Lists events visible to actor within [fromDate, toDate], respecting privacy isolation when forGlobalAi is true.
 */
export function listVisibleEventsInRange(
  db: DatabaseSync,
  actor: Actor,
  fromDate: string,
  toDate: string,
  options: { forGlobalAi?: boolean } = {}
): DbEventRow[] {
  const isolateClause = options.forGlobalAi
    ? "AND (p.id IS NULL OR p.ai_scope_policy != 'isolated')"
    : '';
  return db
    .prepare(
      `SELECT DISTINCT e.*
       FROM events e
       LEFT JOIN projects p ON p.id = e.project_id
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE (e.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL))
         AND (
           (e.start_date <= ? AND e.end_date >= ?)
           OR (e.rrule != '' AND e.start_date <= ?)
         )
         ${isolateClause}
       ORDER BY e.start_date ASC, e.start_time ASC`
    )
    .all(actor.userId, actor.userId, toDate, fromDate, toDate) as unknown as DbEventRow[];
}
