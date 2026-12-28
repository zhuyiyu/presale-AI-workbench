import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nowIso, withImmediateTransaction } from '../db/client.js';
import {
  DomainError,
  getProjectAudienceUserIds,
  safeJsonParse,
  type DbEventRow,
  type DbProjectRow,
  type DbTaskRow,
} from '../db/repositories.js';
import type { SseHub } from '../sse/hub.js';

export interface LegacyProjectSnapshot {
  id: string;
  name: string;
  client: string;
  type: string;
  stage: string;
  status: string;
  priority: string;
  risk: string;
  progress: string;
  nextStep: string;
  due: string;
  modules: string[];
  aiScopePolicy?: { excludeFromGlobalAi: boolean; forbidCrossProject: boolean };
  updatedAt: string;
  createdAt: string;
  [extraKey: string]: unknown;
}

export interface LegacyTaskSnapshot {
  id: string;
  projectId: string;
  title: string;
  module: string;
  status: string;
  done: boolean;
  waiting: boolean;
  waitingFor: string;
  priority: string;
  due: string;
  followUp: string;
  scheduledDate: string;
  scheduledStart: string;
  scheduledEnd: string;
  note: string;
  completedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface LegacyEventSnapshot {
  id: string;
  projectId: string;
  title: string;
  date: string;
  start: string;
  end: string;
  endDate: string;
  allDay: boolean;
  note: string;
  source: string;
  readOnly: boolean;
}

export interface LegacyNoteSnapshot {
  id: string;
  projectId: string;
  category: string;
  text: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LegacyStateSnapshot {
  revision: number;
  projects: LegacyProjectSnapshot[];
  tasks: LegacyTaskSnapshot[];
  events: LegacyEventSnapshot[];
  notes: LegacyNoteSnapshot[];
  inbox: Array<Record<string, unknown>>;
  settings: Record<string, unknown>;
}

export interface ApplyProjectionResult {
  projectsUpserted: number;
  tasksUpserted: number;
  eventsUpserted: number;
  notesUpserted: number;
}

export interface LegacyCalendarSyncConfig {
  source: 'ical' | 'feishu';
  icalText?: string;
  adapter?: {
    getICalText?: (ctx: { source: string }) => Promise<string> | string;
    listEvents?: (ctx: { source: string }) => Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>;
  };
  now?: string;
}

const BUNDLED_LEGACY_APP_DIR = fileURLToPath(new URL('./legacy', import.meta.url));

export function resolveLegacyModulePath(filename: string, legacyAppDir?: string): string {
  const explicit = legacyAppDir?.trim() || undefined;
  if (explicit) return resolve(explicit, filename);
  const envDir = (process.env.WB_LEGACY_APP_DIR ?? '').trim() || undefined;
  if (envDir) return resolve(envDir, filename);
  return resolve(BUNDLED_LEGACY_APP_DIR, filename);
}

export interface SiyuanHeartbeatReport {
  at: string;
  phase: 'running' | 'ok' | 'offline' | 'conflict';
  count: number;
  push: number;
  pull: number;
  revision: number;
  issues: number;
  details: string[];
}

const SIYUAN_HEARTBEAT_PHASES = new Set(['running', 'ok', 'offline', 'conflict']);

function safeNonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

export function sanitizeSiyuanHeartbeatReport(
  report: Partial<SiyuanHeartbeatReport> | Record<string, unknown>
): SiyuanHeartbeatReport {
  const source = report as Record<string, unknown>;
  const rawPhase = typeof source.phase === 'string' ? source.phase : '';
  const phase = SIYUAN_HEARTBEAT_PHASES.has(rawPhase)
    ? (rawPhase as SiyuanHeartbeatReport['phase'])
    : 'offline';
  const rawAt = typeof source.at === 'string' ? source.at.trim() : '';
  const at = rawAt ? rawAt.slice(0, 64) : nowIso();
  const rawDetails = Array.isArray(source.details) ? source.details : [];
  const details = rawDetails
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 30);
  return {
    at,
    phase,
    count: safeNonNegativeInt(source.count),
    push: safeNonNegativeInt(source.push),
    pull: safeNonNegativeInt(source.pull),
    revision: safeNonNegativeInt(source.revision),
    issues: safeNonNegativeInt(source.issues),
    details,
  };
}

/**
 * Sanitizes and persists the SiYuan heartbeat into user_settings
 * (`setting_key = 'siyuan_heartbeat'`), keyed per user.
 */
export function recordSiyuanHeartbeat(
  db: DatabaseSync,
  userId: string,
  report: SiyuanHeartbeatReport
): SiyuanHeartbeatReport {
  const sanitized = sanitizeSiyuanHeartbeatReport(report);
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, 'siyuan_heartbeat', ?, ?)
     ON CONFLICT(user_id, setting_key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`
  ).run(userId, JSON.stringify(sanitized), sanitized.at);
  return sanitized;
}

export async function loadLegacyModule<T = Record<string, unknown>>(
  filename: string,
  legacyAppDir?: string
): Promise<T> {
  const fullPath = resolveLegacyModulePath(filename, legacyAppDir);
  if (!existsSync(fullPath)) {
    throw new DomainError(503, 'legacy_unavailable', '旧版适配器未安装');
  }
  try {
    return (await import(pathToFileURL(fullPath).href)) as T;
  } catch {
    throw new DomainError(503, 'legacy_unavailable', '旧版适配器未安装');
  }
}

function parseTimeFromLegacyDateTime(raw: string): string {
  if (!raw) return '';
  if (/^\d{2}:\d{2}$/.test(raw)) return raw;
  const m = /T(\d{2}:\d{2})/.exec(raw);
  if (m && m[1]) return m[1];
  const m2 = /\s(\d{2}:\d{2})/.exec(raw);
  if (m2 && m2[1]) return m2[1];
  return '';
}

function parseDateFromLegacyDateTime(raw: string, fallback: string): string {
  if (!raw) return fallback;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return m && m[1] ? m[1] : fallback;
}

export interface OwnerStateProjection {
  readonly ownerId: string;
  snapshot(): LegacyStateSnapshot;
  applySnapshot(
    nextState: Partial<LegacyStateSnapshot>,
    options?: { eventSource?: string; eventReadOnly?: boolean }
  ): ApplyProjectionResult;
  syncCalendarWithLegacy(
    config: LegacyCalendarSyncConfig,
    legacyAppDir?: string
  ): Promise<{
    imported: number;
    deduped: number;
    errors: number;
    error: string | null;
    persistedToV3: number;
  }>;
  syncSiyuanWithLegacy(
    config: Record<string, unknown>,
    legacyAppDir?: string
  ): Promise<{
    ok: boolean;
    report: SiyuanHeartbeatReport;
    error?: string;
  }>;
  listProjectsForLearning(): LegacyProjectSnapshot[];
}

function sanitizeSiyuanErrorDetail(raw: unknown): string {
  const text = String(raw ?? '')
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|opt|etc|root|private)\/)[^\s'"]+/g, '[路径已隐藏]')
    .replace(/\s+/g, ' ')
    .trim();
  const redacted = text
    .replace(/(authorization\s*[:=]\s*)(?:token|bearer)?\s*[^\s,;]+/gi, '$1[redacted]')
    .replace(/((?:token|secret|password|api_?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/(token\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]');
  return redacted.slice(0, 120) || '思源同步失败';
}

function pickNewEntities<T extends { id?: string }>(prev: T[], next: T[] | undefined): T[] {
  if (!Array.isArray(next)) return [];
  const existingIds = new Set(prev.map((item) => item.id).filter(Boolean));
  const added: T[] = [];
  for (const item of next) {
    if (!item || !item.id || existingIds.has(item.id)) continue;
    existingIds.add(item.id);
    added.push(item);
  }
  return added;
}

/**
 * Thin Repository Adapter (Task 1.4):
 * Projects a single owner's V3 relational tables into the V2.5 app_state shape and routes
 * write-backs atomically into V3 SQLite tables + SSE fan-out, enabling zero-rewrite reuse of
 * legacy V2 {connectors,siyuan-fields,learning,news,stages}.mjs modules.
 */
export function createOwnerStateProjection(
  db: DatabaseSync,
  ownerId: string,
  sseHub?: SseHub
): OwnerStateProjection {
  function snapshot(): LegacyStateSnapshot {
    const projectsRows = db
      .prepare('SELECT * FROM projects WHERE owner_id = ? ORDER BY updated_at DESC')
      .all(ownerId) as unknown as DbProjectRow[];
    const tasksRows = db
      .prepare('SELECT * FROM tasks WHERE owner_id = ? ORDER BY updated_at DESC')
      .all(ownerId) as unknown as DbTaskRow[];
    const eventsRows = db
      .prepare('SELECT * FROM events WHERE owner_id = ? ORDER BY start_date ASC, start_time ASC')
      .all(ownerId) as unknown as DbEventRow[];
    const notesRows = db
      .prepare('SELECT * FROM notes WHERE owner_id = ? ORDER BY created_at DESC')
      .all(ownerId) as Array<{
      id: string;
      project_id: string | null;
      category: string;
      content: string;
      pinned: number;
      created_at: string;
      updated_at: string;
    }>;
    const inboxRows = db
      .prepare("SELECT * FROM inbox_suggestions WHERE user_id = ? AND status = 'pending'")
      .all(ownerId) as Array<{
      id: string;
      project_id: string | null;
      action_name: string;
      status: string;
      source_json: string;
      payload_json: string;
      summary_zh: string;
      created_at: string;
    }>;
    const settingRow = db
      .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'app_settings'")
      .get(ownerId) as { value_json: string } | undefined;

    const projects: LegacyProjectSnapshot[] = projectsRows.map((p) => {
      const extra = safeJsonParse<Record<string, unknown>>(p.extra_json, {});
      const isolated = p.ai_scope_policy === 'isolated';
      return {
        ...extra,
        id: p.id,
        name: p.name,
        client: p.client,
        type: p.type,
        stage: p.stage,
        status: p.status,
        priority: p.priority,
        risk: p.risk,
        progress: p.progress_summary,
        nextStep: p.next_step,
        due: p.due_date,
        modules: safeJsonParse<string[]>(p.modules_json, []),
        ...(isolated
          ? { aiScopePolicy: { excludeFromGlobalAi: true, forbidCrossProject: true } }
          : {}),
        createdAt: p.created_at,
        updatedAt: p.updated_at,
      };
    });

    const tasks: LegacyTaskSnapshot[] = tasksRows.map((t) => ({
      id: t.id,
      projectId: t.project_id ?? '',
      title: t.title,
      module: t.module,
      status: t.status,
      done: t.status === 'done',
      waiting: t.status === 'waiting',
      waitingFor: t.waiting_for,
      priority: t.priority,
      due: t.due_date,
      followUp: t.follow_up_date,
      scheduledDate: t.scheduled_date,
      scheduledStart: t.scheduled_start,
      scheduledEnd: t.scheduled_end,
      note: t.note,
      completedAt: t.completed_at,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
    }));

    const events: LegacyEventSnapshot[] = eventsRows.map((e) => ({
      id: e.id,
      projectId: e.project_id ?? '',
      title: e.title,
      date: e.start_date,
      endDate: e.end_date,
      start: e.start_time || e.start_date,
      end: e.end_time || e.end_date,
      allDay: Boolean(e.all_day),
      note: e.note,
      source: e.source,
      readOnly: Boolean(e.read_only),
    }));

    const notes: LegacyNoteSnapshot[] = notesRows.map((n) => ({
      id: n.id,
      projectId: n.project_id ?? '',
      category: n.category,
      text: n.content,
      pinned: Boolean(n.pinned),
      createdAt: n.created_at,
      updatedAt: n.updated_at,
    }));

    const inbox = inboxRows.map((r) => ({
      id: r.id,
      projectId: r.project_id ?? '',
      action: r.action_name,
      status: r.status,
      source: safeJsonParse(r.source_json, {}),
      payload: safeJsonParse(r.payload_json, {}),
      summary: r.summary_zh,
      createdAt: r.created_at,
    }));

    const revisionSum =
      projectsRows.reduce((acc, p) => acc + p.version, 0) +
      tasksRows.reduce((acc, t) => acc + t.version, 0) +
      eventsRows.reduce((acc, e) => acc + e.version, 0);

    return {
      revision: Math.max(1, revisionSum),
      projects,
      tasks,
      events,
      notes,
      inbox,
      settings: safeJsonParse<Record<string, unknown>>(settingRow?.value_json, {}),
    };
  }

  function applySnapshot(
    nextState: Partial<LegacyStateSnapshot>,
    options: { eventSource?: string; eventReadOnly?: boolean } = {}
  ): ApplyProjectionResult {
    const ts = nowIso();
    const counts: ApplyProjectionResult = {
      projectsUpserted: 0,
      tasksUpserted: 0,
      eventsUpserted: 0,
      notesUpserted: 0,
    };
    const ssePayloads: Array<{ recipients: string[]; entityType: string; entityId: string; projectId: string | null }> = [];

    withImmediateTransaction(db, () => {
      if (Array.isArray(nextState.projects)) {
        for (const p of nextState.projects) {
          if (!p || !p.id) continue;
          const existing = db
            .prepare('SELECT version, visibility FROM projects WHERE id = ? AND owner_id = ?')
            .get(p.id, ownerId) as { version: number; visibility: string } | undefined;

          const aiPolicy =
            p.aiScopePolicy && (p.aiScopePolicy.excludeFromGlobalAi || p.aiScopePolicy.forbidCrossProject)
              ? 'isolated'
              : 'normal';

          if (existing) {
            db.prepare(
              `UPDATE projects SET
                 name = ?, client = ?, type = ?, stage = ?, status = ?, priority = ?, risk = ?,
                 ai_scope_policy = ?, modules_json = ?, progress_summary = ?, next_step = ?,
                 due_date = ?, version = ?, updated_at = ?
               WHERE id = ? AND owner_id = ?`
            ).run(
              p.name || '未命名项目',
              p.client ?? '',
              p.type || '通用项目',
              p.stage || '进行中',
              p.status || 'active',
              p.priority || '中',
              p.risk || '低',
              aiPolicy,
              JSON.stringify(Array.isArray(p.modules) ? p.modules : []),
              p.progress ?? '',
              p.nextStep ?? '',
              p.due ?? '',
              existing.version + 1,
              ts,
              p.id,
              ownerId
            );
          } else {
            db.prepare(
              `INSERT INTO projects (
                 id, owner_id, name, client, type, stage, status, priority, risk,
                 visibility, ai_scope_policy, modules_json, progress_summary, next_step,
                 due_date, extra_json, version, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'private', ?, ?, ?, ?, ?, '{}', 1, ?, ?)`
            ).run(
              p.id,
              ownerId,
              p.name || '未命名项目',
              p.client ?? '',
              p.type || '通用项目',
              p.stage || '进行中',
              p.status || 'active',
              p.priority || '中',
              p.risk || '低',
              aiPolicy,
              JSON.stringify(Array.isArray(p.modules) ? p.modules : []),
              p.progress ?? '',
              p.nextStep ?? '',
              p.due ?? '',
              p.createdAt || ts,
              ts
            );
          }
          counts.projectsUpserted += 1;
          ssePayloads.push({
            recipients: getProjectAudienceUserIds(db, p.id),
            entityType: 'project',
            entityId: p.id,
            projectId: p.id,
          });
        }
      }

      if (Array.isArray(nextState.tasks)) {
        for (const t of nextState.tasks) {
          if (!t || !t.id) continue;
          const existing = db
            .prepare('SELECT version FROM tasks WHERE id = ? AND owner_id = ?')
            .get(t.id, ownerId) as { version: number } | undefined;
          const pid = t.projectId || null;
          const status = t.done ? 'done' : t.waiting ? 'waiting' : t.status || 'todo';

          if (existing) {
            db.prepare(
              `UPDATE tasks SET
                 project_id = ?, title = ?, module = ?, status = ?, priority = ?,
                 due_date = ?, follow_up_date = ?, waiting_for = ?,
                 scheduled_date = ?, scheduled_start = ?, scheduled_end = ?,
                 note = ?, completed_at = ?, version = ?, updated_at = ?
               WHERE id = ? AND owner_id = ?`
            ).run(
              pid, t.title || '未命名任务', t.module ?? '', status, t.priority || '中',
              t.due ?? '', t.followUp ?? '', t.waitingFor ?? '',
              t.scheduledDate ?? '', t.scheduledStart ?? '', t.scheduledEnd ?? '',
              t.note ?? '', t.completedAt ?? '', existing.version + 1, ts, t.id, ownerId
            );
          } else {
            db.prepare(
              `INSERT INTO tasks (
                 id, owner_id, project_id, title, module, status, priority,
                 due_date, follow_up_date, waiting_for, scheduled_date, scheduled_start,
                 scheduled_end, pinned_top3_date, note, external_ref_json, version,
                 completed_at, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, '{}', 1, ?, ?, ?)`
            ).run(
              t.id, ownerId, pid, t.title || '未命名任务', t.module ?? '', status, t.priority || '中',
              t.due ?? '', t.followUp ?? '', t.waitingFor ?? '',
              t.scheduledDate ?? '', t.scheduledStart ?? '', t.scheduledEnd ?? '',
              t.note ?? '', t.completedAt ?? '', t.createdAt || ts, ts
            );
          }
          counts.tasksUpserted += 1;
          ssePayloads.push({
            recipients: pid ? [...new Set([ownerId, ...getProjectAudienceUserIds(db, pid)])] : [ownerId],
            entityType: 'task',
            entityId: t.id,
            projectId: pid,
          });
        }
      }

      if (Array.isArray(nextState.events)) {
        for (const e of nextState.events) {
          if (!e || !e.id) continue;
          const existing = db
            .prepare('SELECT version, source, read_only FROM events WHERE id = ? AND owner_id = ?')
            .get(e.id, ownerId) as { version: number; source: string; read_only: number } | undefined;

          const startDate = parseDateFromLegacyDateTime(e.date || e.start, ts.slice(0, 10));
          const endDate = parseDateFromLegacyDateTime(e.endDate || e.end, startDate);
          const startTime = parseTimeFromLegacyDateTime(e.start);
          const endTime = parseTimeFromLegacyDateTime(e.end);
          const allDay = e.allDay !== undefined ? (e.allDay ? 1 : 0) : !startTime && !endTime ? 1 : 0;
          const source = e.source || options.eventSource || 'manual';
          const readOnly =
            e.readOnly !== undefined
              ? e.readOnly ? 1 : 0
              : options.eventReadOnly
                ? 1
                : source !== 'manual'
                  ? 1
                  : 0;
          const externalUid = source !== 'manual' ? e.id : '';
          const pid = e.projectId || null;

          if (existing) {
            db.prepare(
              `UPDATE events SET
                 title = ?, start_date = ?, end_date = ?, start_time = ?, end_time = ?,
                 all_day = ?, note = ?, version = ?, updated_at = ?
               WHERE id = ? AND owner_id = ?`
            ).run(
              e.title || '未命名日程', startDate, endDate, startTime, endTime,
              allDay, e.note ?? '', existing.version + 1, ts, e.id, ownerId
            );
          } else {
            db.prepare(
              `INSERT OR IGNORE INTO events (
                 id, owner_id, project_id, title, start_date, end_date,
                 start_time, end_time, all_day, category, location, meeting_url,
                 rrule, note, source, external_uid, read_only, version, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'work', '', '', '', ?, ?, ?, ?, 1, ?, ?)`
            ).run(
              e.id, ownerId, pid, e.title || '未命名日程', startDate, endDate,
              startTime, endTime, allDay, e.note ?? '', source, externalUid, readOnly, ts, ts
            );
          }
          counts.eventsUpserted += 1;
          ssePayloads.push({
            recipients: pid ? [...new Set([ownerId, ...getProjectAudienceUserIds(db, pid)])] : [ownerId],
            entityType: 'event',
            entityId: e.id,
            projectId: pid,
          });
        }
      }

      if (Array.isArray(nextState.notes)) {
        for (const n of nextState.notes) {
          if (!n || !n.id) continue;
          const existing = db
            .prepare('SELECT version FROM notes WHERE id = ? AND owner_id = ?')
            .get(n.id, ownerId) as { version: number } | undefined;
          const pid = n.projectId || null;
          if (existing) {
            db.prepare(
              `UPDATE notes SET project_id = ?, category = ?, content = ?, pinned = ?, version = ?, updated_at = ?
               WHERE id = ? AND owner_id = ?`
            ).run(pid, n.category || '其他', n.text ?? '', n.pinned ? 1 : 0, existing.version + 1, ts, n.id, ownerId);
          } else {
            db.prepare(
              `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
            ).run(n.id, ownerId, pid, n.category || '其他', n.text ?? '', n.pinned ? 1 : 0, n.createdAt || ts, ts);
          }
          counts.notesUpserted += 1;
        }
      }
    });

    if (sseHub) {
      for (const item of ssePayloads) {
        sseHub.broadcastToUsers(item.recipients, {
          type: 'mutation',
          actionName: 'legacy.sync',
          entityType: item.entityType,
          entityId: item.entityId,
          projectId: item.projectId,
          actorId: ownerId,
          timestamp: ts,
        });
      }
    }

    return counts;
  }

  /**
   * Reuses legacy V2 connectors.mjs syncOnce() without modifying a single line of V2.5 code.
   * Projects owner's current events into an ephemeral in-memory V2.5 DB, runs legacy syncOnce,
   * and writes only newly imported external events into V3 `events` with read_only = 1 + SSE broadcast.
   */
  async function syncCalendarWithLegacy(
    config: LegacyCalendarSyncConfig,
    legacyAppDir?: string
  ): Promise<{
    imported: number;
    deduped: number;
    errors: number;
    error: string | null;
    persistedToV3: number;
  }> {
    const connectors = await loadLegacyModule<{
      syncOnce: (
        db: DatabaseSync,
        cfg: Record<string, unknown>
      ) => Promise<{
        calendar: { imported: number; deduped: number; errors: number; error: string | null };
      }>;
    }>('connectors.mjs', legacyAppDir);

    const current = snapshot();
    const existingIds = new Set(current.events.map((e) => e.id));

    const memDb = new DatabaseSync(':memory:');
    try {
      memDb.exec(
        'CREATE TABLE app_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, data TEXT NOT NULL)'
      );
      memDb
        .prepare('INSERT INTO app_state (id, revision, data) VALUES (1, ?, ?)')
        .run(current.revision, JSON.stringify(current));

      const res = await connectors.syncOnce(memDb, {
        now: config.now ?? nowIso(),
        calendar: {
          enabled: true,
          source: config.source,
          ...(config.icalText !== undefined ? { icalText: config.icalText } : {}),
          ...(config.adapter ? { adapter: config.adapter } : {}),
        },
      });

      const updatedRow = memDb.prepare('SELECT data FROM app_state WHERE id = 1').get() as {
        data: string;
      };
      const updatedState = JSON.parse(updatedRow.data) as LegacyStateSnapshot;
      const newlyImported = updatedState.events
        .filter((e) => e && e.id && !existingIds.has(e.id))
        .map((e) => ({
          ...e,
          source: config.source,
          readOnly: true,
        }));

      let persistedToV3 = 0;
      if (newlyImported.length > 0) {
        const applied = applySnapshot(
          { events: newlyImported },
          { eventSource: config.source, eventReadOnly: true }
        );
        persistedToV3 = applied.eventsUpserted;
      }

      return {
        imported: res.calendar.imported,
        deduped: res.calendar.deduped,
        errors: res.calendar.errors,
        error: res.calendar.error ?? null,
        persistedToV3,
      };
    } finally {
      memDb.close();
    }
  }

  /**
   * Reuses legacy V2 connectors.mjs syncSiYuan() against an ephemeral in-memory
   * V2.5 DB projection, applies newly discovered notes back into V3, and records a
   * sanitized SiYuan heartbeat for the sidebar health metadata.
   */
  async function syncSiyuanWithLegacy(
    config: Record<string, unknown>,
    legacyAppDir?: string
  ): Promise<{ ok: boolean; report: SiyuanHeartbeatReport; error?: string }> {
    const ts = nowIso();
    const current = snapshot();
    const recordOffline = (
      message: string
    ): { ok: false; report: SiyuanHeartbeatReport; error: string } => {
      const detail = sanitizeSiyuanErrorDetail(message);
      const report = recordSiyuanHeartbeat(db, ownerId, {
        at: ts,
        phase: 'offline',
        count: 0,
        push: 0,
        pull: 0,
        revision: current.revision,
        issues: 1,
        details: [detail],
      });
      return { ok: false, report, error: detail };
    };

    try {
      const connectors = await loadLegacyModule<{
        syncOnce: (
          db: DatabaseSync,
          cfg: Record<string, unknown>
        ) => Promise<{
          siyuan: {
            enabled?: boolean;
            documents?: {
              created?: number;
              pushed?: number;
              pulled?: number;
              converged?: number;
              conflicts?: number;
              skipped?: number;
              errors?: number;
            };
            notes?: {
              created?: number;
              pushed?: number;
              pulled?: number;
              adopted?: number;
              converged?: number;
              conflicts?: number;
              errors?: number;
            };
            pendingRetries?: number;
            error?: string | null;
          };
        }>;
      }>('connectors.mjs', legacyAppDir);

      const memDb = new DatabaseSync(':memory:');
      try {
        memDb.exec(
          'CREATE TABLE app_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, data TEXT NOT NULL)'
        );
        memDb
          .prepare('INSERT INTO app_state (id, revision, data) VALUES (1, ?, ?)')
          .run(current.revision, JSON.stringify(current));

        const res = await connectors.syncOnce(memDb, {
          now: ts,
          siyuan: { enabled: true, ...config },
        });

        const updatedRow = memDb
          .prepare('SELECT data FROM app_state WHERE id = 1')
          .get() as { data: string } | undefined;
        let updatedState = current;
        if (updatedRow?.data) {
          try {
            updatedState = JSON.parse(updatedRow.data) as LegacyStateSnapshot;
          } catch {
            updatedState = current;
          }
        }

        const newProjects = pickNewEntities(current.projects, updatedState.projects);
        const newTasks = pickNewEntities(current.tasks, updatedState.tasks);
        const newEvents = pickNewEntities(current.events, updatedState.events);
        const newNotes = pickNewEntities(current.notes, updatedState.notes);
        if (
          newProjects.length > 0 ||
          newTasks.length > 0 ||
          newEvents.length > 0 ||
          newNotes.length > 0
        ) {
          applySnapshot({
            projects: newProjects,
            tasks: newTasks,
            events: newEvents,
            notes: newNotes,
          });
        }

        const siyuan = res.siyuan ?? {};
        const docs = siyuan.documents ?? {};
        const notes = siyuan.notes ?? {};
        const push =
          safeNonNegativeInt(docs.created) +
          safeNonNegativeInt(docs.pushed) +
          safeNonNegativeInt(notes.created) +
          safeNonNegativeInt(notes.pushed);
        const pull =
          safeNonNegativeInt(docs.pulled) +
          safeNonNegativeInt(notes.pulled) +
          safeNonNegativeInt(notes.adopted);
        const errors = safeNonNegativeInt(docs.errors) + safeNonNegativeInt(notes.errors);
        const conflicts =
          safeNonNegativeInt(docs.conflicts) + safeNonNegativeInt(notes.conflicts);
        const pendingRetries = safeNonNegativeInt(siyuan.pendingRetries);
        const errorText =
          typeof siyuan.error === 'string' && siyuan.error.trim()
            ? sanitizeSiyuanErrorDetail(siyuan.error)
            : '';

        const details: string[] = [];
        if (errorText) details.push(errorText);
        if (errors > 0) details.push(`同步错误 ${errors} 项`);
        if (conflicts > 0) details.push(`同步冲突 ${conflicts} 项`);
        if (pendingRetries > 0) details.push(`待重试 ${pendingRetries} 项`);

        const phase: SiyuanHeartbeatReport['phase'] =
          errorText || errors > 0 ? 'offline' : conflicts > 0 ? 'conflict' : 'ok';
        const issues = errors + conflicts + (errorText ? 1 : 0);
        const count =
          (updatedState.projects?.length ?? 0) +
          (updatedState.tasks?.length ?? 0) +
          (updatedState.notes?.length ?? 0) +
          (updatedState.events?.length ?? 0);

        const report = recordSiyuanHeartbeat(db, ownerId, {
          at: ts,
          phase,
          count,
          push,
          pull,
          revision: safeNonNegativeInt(updatedState.revision ?? current.revision),
          issues,
          details,
        });

        if (phase === 'offline') {
          return {
            ok: false,
            report,
            error: errorText || `思源同步存在 ${errors} 项错误`,
          };
        }
        return { ok: true, report };
      } finally {
        memDb.close();
      }
    } catch (err) {
      if (err instanceof DomainError && err.code === 'legacy_unavailable') {
        throw err;
      }
      return recordOffline(err instanceof Error ? err.message : '思源同步失败');
    }
  }

  return {
    ownerId,
    snapshot,
    applySnapshot,
    syncCalendarWithLegacy,
    syncSiyuanWithLegacy,
    listProjectsForLearning: () => snapshot().projects,
  };
}
