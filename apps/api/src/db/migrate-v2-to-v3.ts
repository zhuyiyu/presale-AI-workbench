import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  defaultAiPolicyForRole,
  defaultModuleFlagsForRole,
  LEGACY_TYPE_ALIASES,
  normalizeProjectTypeName,
} from '@workbench/shared';
import { hashPassword, sha256Hex } from '../auth/crypto.js';
import { insertStandaloneOwnerBindingIfAbsent } from '../auth/service.js';
import { normalizeSuggestion } from '../actions/suggestion-normalizer.js';
import { nowIso, openDatabase, withImmediateTransaction } from './client.js';
import { getUserByUsername } from './repositories.js';

export interface MigrateOptions {
  sourceDbPath: string;
  targetDbPath: string;
  adminUsername?: string;
  adminPassword?: string;
  adminDisplayName?: string;
}

export interface TableCounts {
  projects: number;
  tasks: number;
  events: number;
  notes: number;
  inbox: number;
  documents: number;
  chatMessages: number;
  changeBatches: number;
  learningDays: number;
  newsItems: number;
  newsUserStates: number;
}

export interface SampleCheckResult {
  entity: string;
  id: string;
  matched: boolean;
  detail: string;
}

export interface MigrationReport {
  ok: boolean;
  sourceDbPath: string;
  targetDbPath: string;
  ownerUserId: string;
  ownerUsername: string;
  sourceCounts: TableCounts;
  targetCounts: TableCounts;
  mismatches: string[];
  legacyTypeAliasesNormalized: number;
  sampleChecks: SampleCheckResult[];
  migratedAt: string;
}

function getSourceTables(src: DatabaseSync): Set<string> {
  const rows = src
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function str(v: unknown, fallback = ''): string {
  if (v === null || v === undefined) return fallback;
  return String(v);
}

function normalizeAiScopePolicy(raw: unknown): 'normal' | 'isolated' {
  if (raw === 'isolated') return 'isolated';
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj.excludeFromGlobalAi || obj.forbidCrossProject || obj.mode === 'isolated') {
      return 'isolated';
    }
  }
  return 'normal';
}

function extractTop3Map(settings: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  const focus = settings.focus;
  if (!focus || typeof focus !== 'object') return map;
  const dates = Object.keys(focus as Record<string, unknown>).sort();
  for (const dateKey of dates) {
    const entry = (focus as Record<string, unknown>)[dateKey];
    if (!entry || typeof entry !== 'object') continue;
    const items = (entry as Record<string, unknown>).items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (typeof item === 'string' && item) {
        map.set(item, dateKey);
      } else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).taskId === 'string') {
        map.set((item as Record<string, unknown>).taskId as string, dateKey);
      }
    }
  }
  return map;
}

/**
 * Lossless, idempotent V2.5 -> V3.0 SQLite migration engine.
 * Strictly opens the V2.5 source database with { readOnly: true }.
 */
export function migrateV2ToV3(options: MigrateOptions): MigrationReport {
  const {
    sourceDbPath,
    targetDbPath,
    adminUsername = 'admin',
    adminPassword = 'ChangeMeV3!2026',
    adminDisplayName = '超级管理员',
  } = options;

  // Iron Rule: NEVER write to the source V2.5 SQLite database
  const src = new DatabaseSync(sourceDbPath, { readOnly: true });
  const dst = openDatabase(targetDbPath, { initSchema: true });

  try {
    const srcTables = getSourceTables(src);
    const ts = nowIso();

    // Read V2.5 app_state JSON
    let state: Record<string, unknown> = {};
    if (srcTables.has('app_state')) {
      const cols = getTableColumns(src, 'app_state');
      const dataCol = cols.has('data') ? 'data' : cols.has('state_json') ? 'state_json' : null;
      if (dataCol) {
        const row = src.prepare(`SELECT ${dataCol} AS payload FROM app_state WHERE id = 1`).get() as
          | { payload: string }
          | undefined;
        if (row?.payload) {
          state = JSON.parse(row.payload) as Record<string, unknown>;
        }
      }
    }

    const srcProjects = Array.isArray(state.projects) ? (state.projects as Array<Record<string, unknown>>) : [];
    const srcTasks = Array.isArray(state.tasks) ? (state.tasks as Array<Record<string, unknown>>) : [];
    const srcEvents = Array.isArray(state.events) ? (state.events as Array<Record<string, unknown>>) : [];
    const srcNotes = Array.isArray(state.notes) ? (state.notes as Array<Record<string, unknown>>) : [];
    const srcInbox = Array.isArray(state.inbox) ? (state.inbox as Array<Record<string, unknown>>) : [];
    const srcSettings =
      state.settings && typeof state.settings === 'object'
        ? (state.settings as Record<string, unknown>)
        : {};

    const srcDocs = srcTables.has('document_versions')
      ? (src.prepare('SELECT project_id, task_id, version, markdown FROM document_versions').all() as Array<{
          project_id: string;
          task_id: string;
          version: number;
          markdown: string;
        }>)
      : [];

    const srcChats = srcTables.has('extra_chat_messages')
      ? (src
          .prepare('SELECT id, project_id, role, content, created_at FROM extra_chat_messages ORDER BY id ASC')
          .all() as Array<{
          id: number;
          project_id: string;
          role: string;
          content: string;
          created_at: string;
        }>)
      : [];

    const srcChangeBatches = srcTables.has('extra_change_batches')
      ? (src
          .prepare(
            `SELECT batch_id, project_id, before_revision, after_revision, entries_json,
                    undo_snapshot_json, undone, undone_at, created_at
             FROM extra_change_batches`
          )
          .all() as Array<{
          batch_id: string;
          project_id: string;
          before_revision: number;
          after_revision: number;
          entries_json: string;
          undo_snapshot_json: string;
          undone: number;
          undone_at: string;
          created_at: string;
        }>)
      : [];

    const srcLearningDays = srcTables.has('learning_days')
      ? (src
          .prepare('SELECT owner, day, article, progress, status, lease, expires FROM learning_days')
          .all() as Array<{
          owner: string;
          day: string;
          article: string | null;
          progress: string | null;
          status: string | null;
          lease: string | null;
          expires: number | null;
        }>)
      : [];

    const srcNewsSnapshots = srcTables.has('news_snapshots')
      ? (src
          .prepare('SELECT id, data_json, first_seen_at, last_seen_at FROM news_snapshots')
          .all() as Array<{
          id: string;
          data_json: string;
          first_seen_at: string;
          last_seen_at: string;
        }>)
      : [];

    const srcNewsAiCache = srcTables.has('news_ai_cache')
      ? (src
          .prepare('SELECT article_id, kind, input_hash, content, meta_json, created_at FROM news_ai_cache')
          .all() as Array<{
          article_id: string;
          kind: string;
          input_hash: string;
          content: string;
          meta_json: string;
          created_at: string;
        }>)
      : [];

    const srcNewsStates = srcTables.has('news_states')
      ? (src.prepare('SELECT article_id, state_json, updated_at FROM news_states').all() as Array<{
          article_id: string;
          state_json: string;
          updated_at: string;
        }>)
      : [];

    const srcNewsChats = srcTables.has('news_chat_messages')
      ? (src
          .prepare('SELECT id, article_id, role, content, created_at FROM news_chat_messages ORDER BY id ASC')
          .all() as Array<{
          id: number;
          article_id: string;
          role: string;
          content: string;
          created_at: string;
        }>)
      : [];

    const srcAiSettings = srcTables.has('ai_settings')
      ? (src.prepare('SELECT data_json, updated_at FROM ai_settings WHERE id = 1').get() as
          | { data_json: string; updated_at: string }
          | undefined)
      : undefined;

    const srcSiyuanHeartbeat = srcTables.has('siyuan_heartbeat')
      ? (src.prepare('SELECT report FROM siyuan_heartbeat WHERE id = 1').get() as
          | { report: string }
          | undefined)
      : undefined;

    const srcLearningSettings = srcTables.has('learning_settings')
      ? (src.prepare('SELECT owner, prefs FROM learning_settings').all() as Array<{
          owner: string;
          prefs: string;
        }>)
      : [];

    const srcIdempotency = srcTables.has('extra_idempotency')
      ? (src
          .prepare('SELECT idempotency_key, action, fingerprint, response_json, created_at FROM extra_idempotency')
          .all() as Array<{
          idempotency_key: string;
          action: string;
          fingerprint: string;
          response_json: string;
          created_at: string;
        }>)
      : [];

    const srcAuditLogs = srcTables.has('agent_audit_log')
      ? (src
          .prepare('SELECT id, actor, action, mode, target, ok, detail, created_at FROM agent_audit_log ORDER BY id ASC')
          .all() as Array<{
          id: number;
          actor: string;
          action: string;
          mode: string;
          target: string;
          ok: number;
          detail: string;
          created_at: string;
        }>)
      : [];

    const top3Map = extractTop3Map(srcSettings);
    let legacyTypeAliasesNormalized = 0;

    // Group news AI cache & news chat messages by article_id
    const aiCacheByArticle = new Map<string, Record<string, unknown>>();
    for (const row of srcNewsAiCache) {
      const cur = aiCacheByArticle.get(row.article_id) ?? {};
      cur[row.kind] = {
        inputHash: row.input_hash,
        content: row.content,
        meta: JSON.parse(row.meta_json || '{}'),
        createdAt: row.created_at,
      };
      aiCacheByArticle.set(row.article_id, cur);
    }

    const newsChatsByArticle = new Map<string, Array<Record<string, unknown>>>();
    for (const row of srcNewsChats) {
      const list = newsChatsByArticle.get(row.article_id) ?? [];
      list.push({ id: row.id, role: row.role, content: row.content, createdAt: row.created_at });
      newsChatsByArticle.set(row.article_id, list);
    }

    let ownerUserId = '';

    withImmediateTransaction(dst, () => {
      // 1. Ensure initial super_admin account (idempotent)
      const existingAdmin = getUserByUsername(dst, adminUsername);
      if (existingAdmin) {
        ownerUserId = existingAdmin.id;
      } else {
        ownerUserId = 'usr_super_admin_01';
        dst
          .prepare(
            `INSERT INTO users (
               id, username, display_name, password_hash, role, status,
               module_flags_json, ai_policy_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'super_admin', 'active', ?, ?, ?, ?)`
          )
          .run(
            ownerUserId,
            adminUsername,
            adminDisplayName,
            hashPassword(adminPassword),
            JSON.stringify(defaultModuleFlagsForRole('super_admin')),
            JSON.stringify(defaultAiPolicyForRole('super_admin')),
            ts,
            ts
          );
      }

      // Bind the migrated sole super_admin only when the target has no owner binding yet.
      // Existing bindings are preserved verbatim (including boundAt/updated_at), and the
      // unique-active-super_admin guard prevents binding ambiguous, disabled or ordinary users.
      insertStandaloneOwnerBindingIfAbsent(dst, ownerUserId, {
        requireUniqueActiveSuperAdmin: true,
      });

      // 2. Projects
      const validProjectIds = new Set<string>();
      const insertProject = dst.prepare(
        `INSERT OR IGNORE INTO projects (
           id, owner_id, name, client, type, stage, status, priority, risk,
           visibility, ai_scope_policy, modules_json, progress_summary, next_step,
           due_date, extra_json, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      );

      for (const p of srcProjects) {
        const id = str(p.id);
        if (!id) continue;
        validProjectIds.add(id);

        const aiScopePolicy = normalizeAiScopePolicy(p.aiScopePolicy);
        const modules = Array.isArray(p.modules) ? p.modules : [];
        const dueDate = str(p.due || p.bidDue);
        const createdAt = str(p.createdAt || p.updatedAt, ts);
        const updatedAt = str(p.updatedAt || p.createdAt, ts);
        const rawType = str(p.type, '通用项目');
        const normalizedType = normalizeProjectTypeName(rawType);

        // Preserve all legacy / extended fields losslessly in extra_json
        const extra: Record<string, unknown> = { ...p };
        for (const k of [
          'id', 'name', 'client', 'type', 'stage', 'status', 'priority', 'risk',
          'progress', 'nextStep', 'due', 'modules', 'createdAt', 'updatedAt',
        ]) {
          delete extra[k];
        }

        if (normalizedType !== rawType) {
          legacyTypeAliasesNormalized += 1;
          // Keep the original legacy type name verbatim for lossless traceability.
          extra.legacyType = rawType;
        }

        insertProject.run(
          id,
          ownerUserId,
          str(p.name, '未命名项目'),
          str(p.client),
          normalizedType,
          str(p.stage, '进行中'),
          str(p.status, 'active'),
          str(p.priority, '中'),
          str(p.risk, '低'),
          'private',
          aiScopePolicy,
          JSON.stringify(modules),
          str(p.progress || p.progressSummary),
          str(p.nextStep),
          dueDate,
          JSON.stringify(extra),
          createdAt,
          updatedAt
        );
      }

      // 3. Tasks
      const insertTask = dst.prepare(
        `INSERT OR IGNORE INTO tasks (
           id, owner_id, project_id, title, module, status, priority,
           due_date, follow_up_date, waiting_for, scheduled_date, scheduled_start,
           scheduled_end, pinned_top3_date, note, external_ref_json, version,
           completed_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      );

      for (const t of srcTasks) {
        const id = str(t.id);
        if (!id) continue;
        const rawProjId = str(t.projectId);
        const projectId = rawProjId && validProjectIds.has(rawProjId) ? rawProjId : null;
        const statusRaw = str(t.status).trim().toLowerCase();
        const status =
          t.done === true
            ? 'done'
            : t.waiting === true && (!statusRaw || statusRaw === 'todo' || statusRaw === 'pending')
              ? 'waiting'
              : statusRaw === 'pending' || !statusRaw
                ? 'todo'
                : str(t.status, 'todo');
        const note = str(t.note || t.delayReason);
        const pinnedTop3Date = top3Map.get(id) ?? str(t.pinnedTop3Date);
        const extRef: Record<string, unknown> = {};
        if (rawProjId && !projectId) extRef.orphanProjectId = rawProjId;
        if (t.delayReason) extRef.delayReason = t.delayReason;
        if (t.waiting !== undefined) extRef.waiting = Boolean(t.waiting);
        if (t.done !== undefined) extRef.done = Boolean(t.done);

        insertTask.run(
          id,
          ownerUserId,
          projectId,
          str(t.title, '未命名任务'),
          str(t.module),
          status,
          str(t.priority, '中'),
          str(t.due || t.dueDate),
          str(t.followUp || t.followUpDate),
          str(t.waitingFor),
          str(t.scheduledDate),
          str(t.scheduledStart),
          str(t.scheduledEnd),
          pinnedTop3Date,
          note,
          JSON.stringify(extRef),
          str(t.completedAt),
          str(t.createdAt, ts),
          str(t.updatedAt || t.createdAt, ts)
        );
      }

      // 4. Events
      const insertEvent = dst.prepare(
        `INSERT OR IGNORE INTO events (
           id, owner_id, project_id, title, start_date, end_date,
           start_time, end_time, all_day, category, location, meeting_url,
           rrule, note, source, external_uid, read_only, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      );

      for (const e of srcEvents) {
        const id = str(e.id);
        if (!id) continue;
        const rawProjId = str(e.projectId);
        const projectId = rawProjId && validProjectIds.has(rawProjId) ? rawProjId : null;
        const startDate = str(e.startDate || e.date, ts.slice(0, 10));
        const endDate = str(e.endDate || e.startDate || e.date, startDate);
        const startTime = str(e.startTime || e.start);
        const endTime = str(e.endTime || e.end);
        const allDay =
          e.allDay !== undefined ? (e.allDay ? 1 : 0) : !startTime && !endTime ? 1 : 0;

        insertEvent.run(
          id,
          ownerUserId,
          projectId,
          str(e.title, '未命名日程'),
          startDate,
          endDate,
          startTime,
          endTime,
          allDay,
          str(e.category, 'work'),
          str(e.location),
          str(e.meetingUrl),
          str(e.rrule),
          str(e.note),
          str(e.source, 'manual'),
          str(e.externalUid || e.external_uid),
          e.readOnly || e.read_only ? 1 : 0,
          str(e.createdAt, ts),
          str(e.updatedAt || e.createdAt, ts)
        );
      }

      // 5. Notes
      const insertNote = dst.prepare(
        `INSERT OR IGNORE INTO notes (
           id, owner_id, project_id, category, content, pinned, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      );

      for (const n of srcNotes) {
        const id = str(n.id);
        if (!id) continue;
        const rawProjId = str(n.projectId);
        const projectId = rawProjId && validProjectIds.has(rawProjId) ? rawProjId : null;

        insertNote.run(
          id,
          ownerUserId,
          projectId,
          str(n.category, '其他'),
          str(n.text ?? n.content),
          n.pinned ? 1 : 0,
          str(n.createdAt, ts),
          str(n.updatedAt || n.createdAt, ts)
        );
      }

      // 6. Inbox suggestions from app_state.inbox
      const insertInbox = dst.prepare(
        `INSERT OR IGNORE INTO inbox_suggestions (
           id, user_id, project_id, action_name, status, source_json, payload_json,
           summary_zh, result_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (let i = 0; i < srcInbox.length; i += 1) {
        const item = srcInbox[i]!;
        const id = str(item.id, `v2_inbox_${i}`);
        const statusRaw = str(item.status, 'pending');
        const status =
          statusRaw === 'confirmed' || statusRaw === 'ignored' || statusRaw === 'undone'
            ? statusRaw
            : 'pending';
        const rawAction = str(item.action || item.type || item.suggestionType || item.kind, 'legacy.inbox');
        const rawPayload =
          item.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
            ? (item.payload as Record<string, unknown>)
            : (item as Record<string, unknown>);
        const norm = normalizeSuggestion({
          actionName: rawAction,
          projectId: item.projectId ? str(item.projectId) : null,
          payload: rawPayload,
          summaryZh: str(item.summary || item.title),
          suggestionYmd: str(item.createdAt).slice(0, 10),
          refineTitle: false,
        });
        // Keep V2 evidence separate from V3 optimistic locks and live chat rounds.
        const source = item.source && typeof item.source === 'object' && !Array.isArray(item.source)
          ? item.source as Record<string, unknown> : {};
        const evidence = {
          ...source,
          legacyV2: true,
          legacyIndex: i,
          legacyItem: item,
          roundId: str(item.roundId || source.roundId || source.assistantMessageId || source.messageId),
          scopeProjectId: str(item.scopeProjectId ?? source.scopeProjectId),
          targetProjectId: str(item.targetProjectId ?? source.targetProjectId),
          crossProject: item.crossProject ?? source.crossProject,
          requiresCrossProject: item.requiresCrossProject ?? source.requiresCrossProject,
          baseProject: item.baseProject ?? source.baseProject,
          before: item.before ?? source.before,
          after: item.after ?? source.after,
          changes: item.changes ?? source.changes,
          impact: item.impact ?? source.impact,
          legacyVersion: item.version,
          ...(norm.ok ? {} : { invalidReasonZh: norm.reasonZh }),
        };
        const pid = (norm.ok ? norm.projectId : null) || str(item.projectId || item.targetProjectId || rawPayload.projectId);
        insertInbox.run(
          id,
          ownerUserId,
          pid && validProjectIds.has(pid) ? pid : null,
          norm.ok ? norm.actionName : rawAction,
          status,
          JSON.stringify(evidence),
          JSON.stringify(norm.ok ? norm.payload : rawPayload),
          norm.ok ? norm.summaryZh : norm.reasonZh,
          item.result ? JSON.stringify(item.result) : null,
          str(item.createdAt, ts),
          str(item.updatedAt || item.createdAt, ts)
        );
      }

      // 7. User Settings (app settings, ai_settings, siyuan_heartbeat, learning_settings)
      const upsertSetting = dst.prepare(
        `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, setting_key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      );
      upsertSetting.run(ownerUserId, 'app_settings', JSON.stringify(srcSettings), ts);
      if (srcAiSettings) {
        upsertSetting.run(
          ownerUserId,
          'ai_settings',
          srcAiSettings.data_json,
          srcAiSettings.updated_at || ts
        );
      }
      if (srcSiyuanHeartbeat) {
        upsertSetting.run(ownerUserId, 'siyuan_heartbeat', srcSiyuanHeartbeat.report, ts);
      }
      if (srcLearningSettings.length > 0) {
        upsertSetting.run(ownerUserId, 'learning_settings', JSON.stringify(srcLearningSettings), ts);
      }

      // 8. Document versions
      const insertDoc = dst.prepare(
        `INSERT OR IGNORE INTO document_versions (
           owner_id, project_id, task_id, version, markdown, updated_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const doc of srcDocs) {
        insertDoc.run(
          ownerUserId,
          doc.project_id,
          doc.task_id ?? '',
          doc.version,
          doc.markdown,
          ownerUserId,
          ts
        );
      }

      // 9. Chat messages (idempotent via deterministic migration marker in attachments_json)
      const existingMigratedChatMarker = new Set<string>(
        (
          dst
            .prepare('SELECT attachments_json FROM chat_messages WHERE user_id = ?')
            .all(ownerUserId) as Array<{ attachments_json: string }>
        )
          .map((r) => {
            try {
              const parsed = JSON.parse(r.attachments_json) as Array<Record<string, unknown>>;
              const marker = parsed.find((x) => typeof x._v2ChatId === 'number');
              return marker ? String(marker._v2ChatId) : '';
            } catch {
              return '';
            }
          })
          .filter(Boolean)
      );

      const insertChat = dst.prepare(
        `INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const msg of srcChats) {
        if (existingMigratedChatMarker.has(String(msg.id))) continue;
        const role = msg.role === 'user' || msg.role === 'assistant' ? msg.role : 'assistant';
        insertChat.run(
          ownerUserId,
          msg.project_id,
          role,
          msg.content,
          JSON.stringify([{ _v2ChatId: msg.id }]),
          msg.created_at || ts
        );
      }

      // 10. Change batches
      const insertBatch = dst.prepare(
        `INSERT OR IGNORE INTO change_batches (
           id, user_id, project_id, action_name, via, entries_json, summary_zh,
           undone, undone_at, created_at
         ) VALUES (?, ?, ?, 'legacy.v2_batch', 'ai_confirm', ?, ?, ?, ?, ?)`
      );
      for (const b of srcChangeBatches) {
        insertBatch.run(
          b.batch_id,
          ownerUserId,
          b.project_id || null,
          b.entries_json || '[]',
          `V2.5 迁移批次 (rev ${b.before_revision}→${b.after_revision})`,
          b.undone ? 1 : 0,
          b.undone_at || '',
          b.created_at || ts
        );
      }

      // 11. Idempotency keys
      const insertIdemp = dst.prepare(
        `INSERT OR IGNORE INTO idempotency_keys (
           user_id, idempotency_key, action_name, fingerprint, response_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const row of srcIdempotency) {
        insertIdemp.run(
          ownerUserId,
          row.idempotency_key,
          row.action,
          row.fingerprint,
          row.response_json,
          row.created_at || ts
        );
      }

      // 12. Learning days
      const insertLearning = dst.prepare(
        `INSERT OR IGNORE INTO learning_days (
           user_id, day, article_json, progress_json, status, lease, expires
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const ld of srcLearningDays) {
        insertLearning.run(
          ownerUserId,
          ld.day,
          ld.article,
          ld.progress || '{}',
          ld.status || '',
          ld.lease,
          ld.expires
        );
      }

      // 13. News items & user states
      const insertNewsItem = dst.prepare(
        `INSERT OR IGNORE INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)`
      );
      const insertedNewsIds = new Set<string>();
      for (const item of srcNewsSnapshots) {
        insertedNewsIds.add(item.id);
        insertNewsItem.run(
          item.id,
          item.data_json,
          JSON.stringify(aiCacheByArticle.get(item.id) ?? {}),
          item.first_seen_at || ts,
          item.last_seen_at || ts
        );
      }

      const insertNewsState = dst.prepare(
        `INSERT OR IGNORE INTO news_user_states (user_id, item_id, state_json, chat_json, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      );
      for (const ns of srcNewsStates) {
        if (!insertedNewsIds.has(ns.article_id)) {
          insertedNewsIds.add(ns.article_id);
          insertNewsItem.run(
            ns.article_id,
            JSON.stringify({ id: ns.article_id, migratedPlaceholder: true }),
            JSON.stringify(aiCacheByArticle.get(ns.article_id) ?? {}),
            ns.updated_at || ts,
            ns.updated_at || ts
          );
        }
        insertNewsState.run(
          ownerUserId,
          ns.article_id,
          ns.state_json || '{}',
          JSON.stringify(newsChatsByArticle.get(ns.article_id) ?? []),
          ns.updated_at || ts
        );
      }

      // 14. Legacy agent_audit_log (idempotent via deterministic hash in detail_json)
      const existingAuditMarkers = new Set<string>(
        (
          dst
            .prepare("SELECT detail_json FROM audit_logs WHERE action_name LIKE 'legacy.%'")
            .all() as Array<{ detail_json: string }>
        )
          .map((r) => {
            try {
              const p = JSON.parse(r.detail_json) as Record<string, unknown>;
              return typeof p._v2AuditId === 'number' ? String(p._v2AuditId) : '';
            } catch {
              return '';
            }
          })
          .filter(Boolean)
      );

      const insertAudit = dst.prepare(
        `INSERT INTO audit_logs (
           actor_id, via, action_name, target_type, target_id, ok, summary_zh, detail_json, created_at
         ) VALUES (?, 'cli', ?, 'legacy', ?, ?, ?, ?, ?)`
      );
      for (const a of srcAuditLogs) {
        if (existingAuditMarkers.has(String(a.id))) continue;
        insertAudit.run(
          ownerUserId,
          `legacy.${a.action}`,
          a.target || '',
          a.ok ? 1 : 0,
          a.detail || a.action,
          JSON.stringify({ _v2AuditId: a.id, actor: a.actor, mode: a.mode, hash: sha256Hex(`${a.id}:${a.created_at}`) }),
          a.created_at || ts
        );
      }
    });

    // Reconciliation & Sample Verification
    const sourceCounts: TableCounts = {
      projects: srcProjects.length,
      tasks: srcTasks.length,
      events: srcEvents.length,
      notes: srcNotes.length,
      inbox: srcInbox.length,
      documents: srcDocs.length,
      chatMessages: srcChats.length,
      changeBatches: srcChangeBatches.length,
      learningDays: srcLearningDays.length,
      newsItems: srcNewsSnapshots.length,
      newsUserStates: srcNewsStates.length,
    };

    const countOf = (table: string): number => {
      const r = dst.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number };
      return Number(r.n);
    };

    const targetCounts: TableCounts = {
      projects: countOf('projects'),
      tasks: countOf('tasks'),
      events: countOf('events'),
      notes: countOf('notes'),
      inbox: countOf('inbox_suggestions'),
      documents: countOf('document_versions'),
      chatMessages: countOf('chat_messages'),
      changeBatches: countOf('change_batches'),
      learningDays: countOf('learning_days'),
      newsItems: countOf('news_items'),
      newsUserStates: countOf('news_user_states'),
    };

    const mismatches: string[] = [];
    for (const key of Object.keys(sourceCounts) as Array<keyof TableCounts>) {
      if (sourceCounts[key] !== targetCounts[key]) {
        mismatches.push(
          `Count mismatch for ${key}: source=${sourceCounts[key]}, target=${targetCounts[key]}`
        );
      }
    }

    const sampleChecks: SampleCheckResult[] = [];

    if (srcProjects[0]) {
      const sp = srcProjects[0];
      const tp = dst.prepare('SELECT * FROM projects WHERE id = ?').get(str(sp.id)) as
        | Record<string, unknown>
        | undefined;
      const rawSourceType = str(sp.type, '通用项目');
      const expectedType = normalizeProjectTypeName(rawSourceType);
      const legacyAliasTarget = LEGACY_TYPE_ALIASES[rawSourceType.trim()];
      const matched =
        Boolean(tp) &&
        tp?.name === str(sp.name) &&
        tp?.type === expectedType &&
        (legacyAliasTarget === undefined || tp?.type === legacyAliasTarget) &&
        tp?.stage === str(sp.stage, '进行中') &&
        tp?.ai_scope_policy === normalizeAiScopePolicy(sp.aiScopePolicy);
      sampleChecks.push({
        entity: 'project',
        id: str(sp.id),
        matched,
        detail: matched ? 'name/type/stage/ai_scope_policy exact match' : 'project sample mismatch',
      });
      if (!matched) mismatches.push(`Sample mismatch on project ${str(sp.id)}`);
    }

    if (srcTasks[0]) {
      const st = srcTasks[0];
      const tt = dst.prepare('SELECT * FROM tasks WHERE id = ?').get(str(st.id)) as
        | Record<string, unknown>
        | undefined;
      const expectedTop3 = top3Map.get(str(st.id)) ?? str(st.pinnedTop3Date);
      const matched =
        Boolean(tt) &&
        tt?.title === str(st.title) &&
        tt?.due_date === str(st.due || st.dueDate) &&
        tt?.pinned_top3_date === expectedTop3;
      sampleChecks.push({
        entity: 'task',
        id: str(st.id),
        matched,
        detail: matched ? 'title/due_date/pinned_top3_date exact match' : 'task sample mismatch',
      });
      if (!matched) mismatches.push(`Sample mismatch on task ${str(st.id)}`);
    }

    if (srcEvents[0]) {
      const se = srcEvents[0];
      const te = dst.prepare('SELECT * FROM events WHERE id = ?').get(str(se.id)) as
        | Record<string, unknown>
        | undefined;
      const matched =
        Boolean(te) &&
        te?.title === str(se.title) &&
        te?.start_date === str(se.startDate || se.date) &&
        te?.start_time === str(se.startTime || se.start);
      sampleChecks.push({
        entity: 'event',
        id: str(se.id),
        matched,
        detail: matched ? 'title/start_date/start_time exact match' : 'event sample mismatch',
      });
      if (!matched) mismatches.push(`Sample mismatch on event ${str(se.id)}`);
    }

    if (srcNotes[0]) {
      const sn = srcNotes[0];
      const tn = dst.prepare('SELECT * FROM notes WHERE id = ?').get(str(sn.id)) as
        | Record<string, unknown>
        | undefined;
      const matched = Boolean(tn) && tn?.content === str(sn.text ?? sn.content);
      sampleChecks.push({
        entity: 'note',
        id: str(sn.id),
        matched,
        detail: matched ? 'content exact match' : 'note sample mismatch',
      });
      if (!matched) mismatches.push(`Sample mismatch on note ${str(sn.id)}`);
    }

    return {
      ok: mismatches.length === 0,
      sourceDbPath,
      targetDbPath,
      ownerUserId,
      ownerUsername: adminUsername,
      sourceCounts,
      targetCounts,
      mismatches,
      legacyTypeAliasesNormalized,
      sampleChecks,
      migratedAt: ts,
    };
  } finally {
    src.close();
    dst.close();
  }
}

// CLI execution entrypoint: tsx src/db/migrate-v2-to-v3.ts <source.sqlite> <target.sqlite>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sourceDbPath = process.argv[2];
  const targetDbPath = process.argv[3];
  if (!sourceDbPath || !targetDbPath) {
    console.error('Usage: migrate-v2-to-v3 <source-v2.sqlite> <target-v3.sqlite>');
    process.exit(2);
  }
  const report = migrateV2ToV3({
    sourceDbPath,
    targetDbPath,
    adminUsername: process.env.WB_INIT_ADMIN_USER || 'admin',
    adminPassword: process.env.WB_INIT_ADMIN_PASSWORD || 'ChangeMeV3!2026',
  });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
