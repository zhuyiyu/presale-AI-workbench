import { safePending } from '../actions/suggestion-guard.js';
import { normalizeSuggestion, sanitizePublicSource } from '../actions/suggestion-normalizer.js';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import rootPkg from '../../../../package.json' with { type: 'json' };
import {
  SKILL_BUNDLE_PREFIX,
  buildZipArchive,
  collectSkillFiles,
} from '../../../../scripts/lib/skill-bundle.mjs';
import {
  ACTION_CONTRACTS,
  can,
  computeCriticalDate,
  groupTasksByProject,
  groupTasksByTime,
  hasDirectWriteCredential,
  resolveRelayCapabilityMode,
  sortTasksByCriticalDate,
} from '@workbench/shared';
import { extractIdempotencyKey, type ActionEngine } from '../actions/engine.js';
import {
  assessChangeImpact,
  buildDigestSnapshot,
  buildEntityContext,
  buildProjectBrief,
  buildTriageSnapshot,
} from '../ai/intelligence.js';
import type { LocalAgentBridge } from '../ai/local-agent-bridge.js';
import type { RelayBridge } from '../ai/relay-bridge.js';
import type { AuthEnv } from '../auth/middleware.js';
import { loadUserSettingsForActor } from './workspace-shared.js';
import {
  DomainError,
  listVisibleProjects,
  listVisibleTasks,
  safeJsonParse,
  type DbProjectRow,
  type DbTaskRow,
} from '../db/repositories.js';
import { queryCalendarRange } from './calendar.js';

const PRODUCT_VERSION: string = rootPkg.version;

export { buildZipArchive as buildZipBuffer };

function isExistingDirectory(path: string): boolean {
  try {
    return existsSync(path) && lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

interface SkillBundlePaths {
  rootDir: string;
  skillDir: string;
  mcpPath: string;
}

function resolveSkillBundlePaths(): SkillBundlePaths | null {
  const envDir = process.env.WB_SKILLS_DIR?.trim();
  if (envDir) {
    const skillDir = resolve(envDir);
    const parent = dirname(skillDir);
    if (basename(skillDir) !== 'agent-workbench' || basename(parent) !== 'skills') {
      return isExistingDirectory(skillDir)
        ? { rootDir: skillDir, skillDir, mcpPath: resolve(skillDir, 'plugins/wb-mcp.mjs') }
        : null;
    }
    const rootDir = dirname(parent);
    if (!isExistingDirectory(rootDir) || !existsSync(parent)) return null;
    const mcpRel =
      process.env.WB_STANDALONE_DESKTOP === '1'
        ? 'plugins/wb-mcp.mjs'
        : 'plugins/mcp-bridge/wb-mcp.mjs';
    return { rootDir, skillDir, mcpPath: resolve(rootDir, mcpRel) };
  }
  const here = moduleDir();
  const candidates: Array<{ rootDir: string; mcpRel: string }> = [
    { rootDir: here, mcpRel: 'plugins/wb-mcp.mjs' },
    { rootDir: resolve(here, '../../..'), mcpRel: 'plugins/mcp-bridge/wb-mcp.mjs' },
    { rootDir: resolve(here, '../../../..'), mcpRel: 'plugins/mcp-bridge/wb-mcp.mjs' },
    { rootDir: process.cwd(), mcpRel: 'plugins/mcp-bridge/wb-mcp.mjs' },
    { rootDir: resolve(process.cwd(), '../..'), mcpRel: 'plugins/mcp-bridge/wb-mcp.mjs' },
  ];
  const seen = new Set<string>();
  for (const { rootDir, mcpRel } of candidates) {
    if (seen.has(rootDir)) continue;
    seen.add(rootDir);
    if (existsSync(resolve(rootDir, 'skills'))) {
      return { rootDir, skillDir: resolve(rootDir, 'skills/agent-workbench'), mcpPath: resolve(rootDir, mcpRel) };
    }
  }
  return null;
}

function resolveSkillBundleEntries() {
  const paths = resolveSkillBundlePaths();
  if (!paths) {
    throw new Error('Skill 插件目录或 wb-mcp.mjs 未找到');
  }
  return collectSkillFiles(paths);
}

function todayYmd(): string {
  return new Date().toISOString().slice(0, 10);
}

function diffDays(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86400_000);
}

function computeRiskSentinel(
  projects: DbProjectRow[],
  tasks: DbTaskRow[],
  today: string,
  staleDays = 7,
  nearDueDays = 3
) {
  const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  const overdueTasks = openTasks
    .filter((t) => t.due_date && t.due_date < today)
    .map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      dueDate: t.due_date,
      overdueDays: diffDays(t.due_date, today),
    }));

  const overdueFollowUps = openTasks
    .filter((t) => t.follow_up_date && t.follow_up_date < today)
    .map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      followUpDate: t.follow_up_date,
      overdueDays: diffDays(t.follow_up_date, today),
    }));

  const activeProjects = projects.filter((p) => p.status !== 'archived');
  const openTasksByProject = new Set(openTasks.map((t) => t.project_id).filter(Boolean));

  const nearDueNoTasks = activeProjects
    .filter((p) => {
      if (!p.due_date || openTasksByProject.has(p.id)) return false;
      const d = diffDays(today, p.due_date);
      return d <= nearDueDays;
    })
    .map((p) => ({
      id: p.id,
      name: p.name,
      dateLabel: '截止日',
      date: p.due_date,
    }));

  const staleProjects = activeProjects
    .filter((p) => {
      const updatedYmd = (p.updated_at || '').slice(0, 10);
      return updatedYmd && diffDays(updatedYmd, today) > staleDays;
    })
    .map((p) => ({
      id: p.id,
      name: p.name,
      idleDays: diffDays((p.updated_at || '').slice(0, 10), today),
    }));

  const counts = {
    overdueTasks: overdueTasks.length,
    overdueFollowUps: overdueFollowUps.length,
    nearDueNoTasks: nearDueNoTasks.length,
    staleProjects: staleProjects.length,
  };
  return {
    today,
    staleDays,
    nearDueDays,
    total:
      counts.overdueTasks +
      counts.overdueFollowUps +
      counts.nearDueNoTasks +
      counts.staleProjects,
    counts,
    overdueTasks,
    overdueFollowUps,
    nearDueNoTasks,
    staleProjects,
  };
}

export function createAgentRoutes(options: {
  db: DatabaseSync;
  actionEngine: ActionEngine;
  relayBridge?: RelayBridge;
  localAgentBridge?: LocalAgentBridge;
}): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, actionEngine, relayBridge, localAgentBridge } = options;

  app.get('/capability', (c) => {
    const actor = c.get('actor');
    const channel = relayBridge ? relayBridge.resolveForActor(actor) : null;
    return c.json({
      ok: true,
      capabilityMode: resolveRelayCapabilityMode(actor),
      canHostMemory: channel ? channel.features.memory.effective : false,
      canHostDocs: channel ? channel.features.hostDocs.effective : false,
      channelOnline: channel ? channel.online : false,
      channelSource: channel ? channel.source : 'none',
    });
  });

  app.get('/status', (c) => {
    const actor = c.get('actor');
    const channel = relayBridge ? relayBridge.resolveForActor(actor) : null;
    const today = todayYmd();
    const projects = listVisibleProjects(db, actor, { forGlobalAi: true });
    const tasks = listVisibleTasks(db, actor, { forGlobalAi: true });
    const eventsRange = queryCalendarRange(db, actor, today, today, { forGlobalAi: true });
    const notesCount = (
      db.prepare('SELECT COUNT(*) AS n FROM notes WHERE owner_id = ?').get(actor.userId) as {
        n: number;
      }
    ).n;
    const pendingInbox = (
      db
        .prepare("SELECT COUNT(*) AS n FROM inbox_suggestions WHERE user_id = ? AND status = 'pending'")
        .get(actor.userId) as { n: number }
    ).n;
    const sentinel = computeRiskSentinel(projects, tasks, today);

    return c.json({
      ok: true,
      version: PRODUCT_VERSION,
      productVersion: PRODUCT_VERSION,
      revision: Math.max(
        1,
        projects.reduce((s, p) => s + p.version, 0) + tasks.reduce((s, t) => s + t.version, 0)
      ),
      // CLI/Agent B1 direct-write status: credential flag × admin limit × writable token scope.
      // Chat account preference is intentionally not part of this CLI status field.
      directWriteEnabled: hasDirectWriteCredential(actor) && can(actor, 'task.create'),
      channelOnline: channel ? channel.online : false,
      capabilityMode: resolveRelayCapabilityMode(actor),
      counts: {
        projects: projects.length,
        tasks: tasks.length,
        notes: Number(notesCount),
        events: eventsRange.events.length,
        pendingInbox: Number(pendingInbox),
      },
      sentinel,
    });
  });

  app.get('/schema', (c) => {
    return c.json({
      ok: true,
      version: '3.0.0-m1',
      productVersion: PRODUCT_VERSION,
      actions: Object.values(ACTION_CONTRACTS),
    });
  });

  app.get('/today', (c) => {
    const actor = c.get('actor');
    const today = c.req.query('date') ?? todayYmd();
    const projects = listVisibleProjects(db, actor, { forGlobalAi: true });
    const tasks = sortTasksByCriticalDate(
      listVisibleTasks(db, actor, { forGlobalAi: true }),
      today
    );
    const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    const focus = openTasks.filter((t) => t.pinned_top3_date === today);
    const dueTasks = openTasks.filter((t) => {
      const cd = computeCriticalDate(t);
      return cd !== '' && cd <= today;
    });
    const waitingTasks = openTasks.filter((t) => t.status === 'waiting');
    const range = queryCalendarRange(db, actor, today, today, { forGlobalAi: true });
    const sentinel = computeRiskSentinel(projects, tasks, today);

    return c.json({
      ok: true,
      today,
      focus,
      dueTasks,
      waitingTasks,
      events: range.events,
      taskBlocks: range.taskBlocks,
      sentinel,
    });
  });

  app.get('/stale', (c) => {
    const actor = c.get('actor');
    const today = todayYmd();
    const staleDays = Number(c.req.query('staleDays') ?? 7);
    const nearDueDays = Number(c.req.query('nearDueDays') ?? 3);
    const projects = listVisibleProjects(db, actor, { forGlobalAi: true });
    const tasks = listVisibleTasks(db, actor, { forGlobalAi: true });
    return c.json({
      ok: true,
      ...computeRiskSentinel(
        projects,
        tasks,
        today,
        Number.isFinite(staleDays) ? staleDays : 7,
        Number.isFinite(nearDueDays) ? nearDueDays : 3
      ),
    });
  });

  app.get('/projects', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'project.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Project read denied' }, 403);
    }
    const status = c.req.query('status') ?? 'active';
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    let projects = listVisibleProjects(db, actor, { forGlobalAi: true });
    if (status === 'active') {
      projects = projects.filter((p) => p.status !== 'archived');
    }
    if (q) {
      projects = projects.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.client.toLowerCase().includes(q) ||
          p.progress_summary.toLowerCase().includes(q)
      );
    }
    return c.json({ ok: true, projects });
  });

  app.get('/tasks', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'task.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Task read denied' }, 403);
    }
    const today = todayYmd();
    const statusFilter = c.req.query('status') ?? 'open';
    const projectId = c.req.query('projectId') ?? '';
    const groupBy = c.req.query('groupBy') ?? '';

    let tasks = listVisibleTasks(db, actor, { forGlobalAi: true });
    if (projectId) {
      tasks = tasks.filter((t) => t.project_id === projectId);
    }
    if (statusFilter === 'open') {
      tasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    } else if (statusFilter === 'done') {
      tasks = tasks.filter((t) => t.status === 'done');
    } else if (statusFilter === 'waiting') {
      tasks = tasks.filter((t) => t.status === 'waiting');
    }

    const sorted = sortTasksByCriticalDate(tasks, today);
    if (groupBy === 'time') {
      return c.json({ ok: true, today, tasks: sorted, groups: groupTasksByTime(sorted, today) });
    }
    if (groupBy === 'project') {
      const projects = listVisibleProjects(db, actor, { forGlobalAi: true });
      const nameMap = new Map(projects.map((p) => [p.id, p.name]));
      return c.json({
        ok: true,
        today,
        tasks: sorted,
        groups: groupTasksByProject(sorted, today, nameMap),
      });
    }
    return c.json({ ok: true, today, tasks: sorted });
  });

  app.get('/events', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'calendar.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Calendar access denied' }, 403);
    }
    const from = c.req.query('from') ?? '0000-01-01';
    const to = c.req.query('to') ?? '9999-12-31';
    const range = queryCalendarRange(db, actor, from, to, { forGlobalAi: true });
    return c.json({
      ok: true,
      from,
      to,
      events: range.events,
      taskBlocks: range.taskBlocks,
      items: range.items,
    });
  });

  app.get('/inbox', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'inbox.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Inbox permission denied' }, 403);
    }
    const isolatedIds = new Set(
      listVisibleProjects(db, actor, { forGlobalAi: false })
        .filter((p) => p.ai_scope_policy === 'isolated')
        .map((p) => p.id)
    );
    const rawRows = db
      .prepare(
        `SELECT * FROM inbox_suggestions
         WHERE user_id = ? AND status = 'pending'
         ORDER BY created_at DESC`
      )
      .all(actor.userId) as Array<Record<string, unknown> & { project_id?: string | null }>;
    const rows = rawRows
      .filter(
        (r) =>
          (!r.project_id || !isolatedIds.has(r.project_id)) &&
          safePending(
            db,
            actor.userId,
            {
              action_name: String(r.action_name),
              project_id: r.project_id ?? null,
              payload_json: String(r.payload_json),
              source_json: String(r.source_json ?? '{}'),
              created_at: String(r.created_at ?? ''),
            },
            {
              allowInvalidLegacy: true,
              suggestionYmd: String(r.created_at ?? '').slice(0, 10),
            }
          )
      )
      .map((r) => ({
        ...r,
        source_json: JSON.stringify(
          sanitizePublicSource(safeJsonParse<Record<string, unknown>>(String(r.source_json ?? '{}'), {}))
        ),
      }));
    return c.json({ ok: true, items: rows });
  });

  app.get('/context', (c) => {
    const actor = c.get('actor');
    const id = c.req.query('id') ?? '';
    const q = c.req.query('q') ?? '';
    const limitRaw = Number(c.req.query('limit') ?? 10);
    const result = buildEntityContext(db, actor, {
      id,
      q,
      limit: Number.isFinite(limitRaw) ? limitRaw : 10,
    });
    if (!result.ok) {
      return c.json(result, 404);
    }
    return c.json(result);
  });

  app.post('/impact', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => null)) as {
      action?: string;
      actionName?: string;
      payload?: Record<string, unknown>;
      date?: string;
    } | null;
    const action = (body?.action || body?.actionName || 'task.update').trim();
    const payload =
      body?.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? body.payload
        : {};
    const assessment = assessChangeImpact(db, actor, {
      action,
      payload,
      todayYmd: body?.date,
    });
    return c.json({ ok: true, ...assessment });
  });

  app.get('/brief/:projectId', (c) => {
    const actor = c.get('actor');
    const projectId = c.req.param('projectId');
    const daysRaw = Number(c.req.query('days') ?? 7);
    const brief = buildProjectBrief(db, actor, projectId, {
      days: Number.isFinite(daysRaw) ? daysRaw : 7,
    });
    if (!brief) {
      return c.json(
        { ok: false, code: 'not_found', error: 'Project not found or privacy-isolated' },
        404
      );
    }
    return c.json({ ok: true, brief });
  });

  app.get('/triage', (c) => {
    const actor = c.get('actor');
    const limitRaw = Number(c.req.query('limit') ?? 20);
    const snapshot = buildTriageSnapshot(db, actor, {
      limit: Number.isFinite(limitRaw) ? limitRaw : 20,
    });
    return c.json({ ok: true, ...snapshot });
  });

  app.get('/digest', (c) => {
    const actor = c.get('actor');
    const mode = c.req.query('mode') === 'evening' ? 'evening' : 'morning';
    const date = c.req.query('date') ?? undefined;
    const digest = buildDigestSnapshot(db, actor, { mode, date });
    return c.json({ ok: true, ...digest });
  });

  app.get('/settings', (c) => {
    const actor = c.get('actor');
    const settings = loadUserSettingsForActor(db, actor, { localAgentBridge });
    return c.json({ ok: true, settings });
  });

  app.post('/propose', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => null)) as {
      projectId?: string;
      summary?: string;
      actor?: string;
      dryRun?: boolean;
      suggestions?: Array<Record<string, unknown>>;
    } | null;
    if (!body || !Array.isArray(body.suggestions) || body.suggestions.length === 0) {
      return c.json(
        { ok: false, code: 'validation_error', error: 'suggestions array is required' },
        400
      );
    }

    const created: unknown[] = [];
    const roundId = `cli_${createHash('sha256').update(JSON.stringify([actor.userId,body.suggestions,body.projectId])).digest('hex')}`;
    const failures:string[]=[];
    try {
      for (let i = 0; i < body.suggestions.length; i += 1) {
        const s = body.suggestions[i];
        try {
        if(!s || typeof s!=='object')throw new DomainError(400,'validation_error','建议格式错误');
        const targetAction = String(s.targetAction || s.actionName || s.action_name || s.action || s.type || '');
        const payload =
          s.payload && typeof s.payload === 'object'
            ? (s.payload as Record<string, unknown>)
            : s;
        const resolvedProjectId =
          typeof s.projectId === 'string' && s.projectId
            ? s.projectId
            : body.projectId || null;
        const summaryZh = String(s.summaryZh || s.summary || body.summary || '');
        const normForKey = normalizeSuggestion({
          actionName: targetAction,
          projectId: resolvedProjectId,
          payload,
          summaryZh,
          suggestionYmd: new Date().toISOString().slice(0, 10),
          refineTitle: false,
        });
        const idempotencyKey =
          'proposal_' +
          createHash('sha256')
            .update(
              JSON.stringify([
                actor.userId,
                resolvedProjectId,
                normForKey.ok ? normForKey.actionName : targetAction,
                normForKey.ok ? normForKey.payload : payload,
              ])
            )
            .digest('hex');
        const res = actionEngine.execute({
          actionName: 'inbox.propose',
          actor,
          via: 'cli',
          dryRun: Boolean(body.dryRun),
          idempotencyKey,
          trustedSource: { via: 'cli', agentActor: body.actor || 'wb-cli', roundId, order: created.length },
          payload: {
            projectId: resolvedProjectId,
            targetAction,
            payload,
            summaryZh,
          },
        });
        created.push(res.data.suggestion);
        } catch(err){
          if(!(err instanceof DomainError)) throw err;
          failures.push(`第${i+1}条建议未通过校验，请核对目标、权限和参数`);
        }
      }
      return c.json({ ok: created.length>0, dryRun: Boolean(body.dryRun), count: created.length, items: created, failures, ...(failures.length?{error:failures.join('；')}:{}) },created.length?200:400);
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  app.post('/apply', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => null)) as {
      action?: string;
      actionName?: string;
      payload?: Record<string, unknown>;
      input?: Record<string, unknown>;
      baseVersion?: number;
      dryRun?: boolean;
      idempotencyKey?: string;
    } | null;

    const actionName = body?.actionName || body?.action || '';
    if (!actionName) {
      return c.json({ ok: false, code: 'validation_error', error: 'actionName is required' }, 400);
    }
    const idempotencyKey = extractIdempotencyKey({
      rawBody: body,
      idempotencyHeader: c.req.header('idempotency-key'),
      xIdempotencyHeader: c.req.header('x-idempotency-key'),
    });
    try {
      const res = actionEngine.execute({
        actionName,
        actor,
        via: 'cli',
        payload: body?.payload ?? body?.input ?? {},
        baseVersion: body?.baseVersion,
        idempotencyKey,
        dryRun: Boolean(body?.dryRun),
      });
      return c.json(res);
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  app.get('/doc', (c) => {
    const actor = c.get('actor');
    const projectId = c.req.query('projectId') ?? '';
    const taskId = c.req.query('taskId') ?? '';
    if (!projectId) {
      return c.json({ ok: false, code: 'validation_error', error: 'projectId is required' }, 400);
    }
    const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: true });
    const isReview = projectId.startsWith('review:') || projectId.startsWith('personal:');
    const proj = visibleProjects.find((p) => p.id === projectId);
    if (!isReview && !proj) {
      return c.json({ ok: false, code: 'not_found', error: 'Project document not found or isolated' }, 404);
    }
    const ownerId = proj ? proj.owner_id : actor.userId;
    const row = db
      .prepare(
        `SELECT version, markdown, updated_by, created_at FROM document_versions
         WHERE owner_id = ? AND project_id = ? AND task_id = ?
         ORDER BY version DESC LIMIT 1`
      )
      .get(ownerId, projectId, taskId) as
      | { version: number; markdown: string; updated_by: string; created_at: string }
      | undefined;

    return c.json({
      ok: true,
      projectId,
      taskId,
      version: row ? row.version : 0,
      markdown: row ? row.markdown : '',
    });
  });

  app.post('/doc', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => null)) as {
      projectId?: string;
      taskId?: string;
      baseVersion?: number;
      markdown?: string;
      dryRun?: boolean;
    } | null;
    if (!body?.projectId || typeof body.markdown !== 'string') {
      return c.json(
        { ok: false, code: 'validation_error', error: 'projectId and markdown are required' },
        400
      );
    }
    try {
      const res = actionEngine.execute({
        actionName: 'doc.save',
        actor,
        via: 'cli',
        dryRun: Boolean(body.dryRun),
        baseVersion: body.baseVersion,
        payload: {
          projectId: body.projectId,
          taskId: body.taskId ?? '',
          markdown: body.markdown,
          baseVersion: body.baseVersion,
        },
      });
      return c.json(res);
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  app.get('/export', (c) => {
    const actor = c.get('actor');
    const projects = listVisibleProjects(db, actor, { forGlobalAi: true });
    const tasks = listVisibleTasks(db, actor, { forGlobalAi: true });
    const range = queryCalendarRange(db, actor, '0000-01-01', '9999-12-31', { forGlobalAi: true });
    return c.json({
      ok: true,
      format: c.req.query('format') ?? 'json',
      exportedAt: new Date().toISOString(),
      counts: {
        projects: projects.length,
        tasks: tasks.length,
        events: range.events.length,
      },
      projects,
      tasks,
      events: range.events,
    });
  });

  app.get('/skill-bundle', (c) => {
    let files;
    try {
      files = resolveSkillBundleEntries();
    } catch {
      return c.json(
        { ok: false, code: 'skill_bundle_unavailable', error: 'Skill 插件包不完整或不可用' },
        503
      );
    }

    const format = (c.req.query('format') ?? 'zip').toLowerCase();
    if (format === 'json') {
      return c.json({
        ok: true,
        name: SKILL_BUNDLE_PREFIX,
        version: PRODUCT_VERSION,
        productVersion: PRODUCT_VERSION,
        fileCount: files.length,
        files: files.map((file) => {
          const lower = file.name.toLowerCase();
          const isText =
            lower.endsWith('.md') || lower.endsWith('.mjs') || lower.endsWith('.json');
          const entry: {
            path: string;
            size: number;
            sha256: string;
            content?: string;
          } = {
            path: file.name,
            size: file.size,
            sha256: file.sha256,
          };
          if (isText) {
            entry.content = file.data.toString('utf8');
          }
          return entry;
        }),
      });
    }

    const zipBuffer = buildZipArchive(files);
    return new Response(new Uint8Array(zipBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="agent-workbench-skill-v3.zip"',
        'Cache-Control': 'no-store',
      },
    });
  });

  return app;
}
