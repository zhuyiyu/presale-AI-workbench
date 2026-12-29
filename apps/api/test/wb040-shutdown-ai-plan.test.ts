import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Actor } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import type { RelayBridge } from '../src/ai/relay-bridge.js';
import { createUserApiToken, ensureInitialSuperAdmin } from '../src/auth/service.js';
import type { AuthEnv } from '../src/auth/middleware.js';
import { openDatabase } from '../src/db/client.js';
import { DomainError } from '../src/db/repositories.js';
import { createShutdownRoutes } from '../src/routes/shutdown.js';

type PreviewItem = { id: string; recommendedAction: string; recommendedReason: string; recommendedWaitingFor?: string; recommendedFollowUpDate?: string };
type PreviewBody = { ok: boolean; planSource: string; unfinishedTasks: PreviewItem[]; tomorrowTop3: Array<{ taskId: string }> };

function makeActor(u: Awaited<ReturnType<typeof ensureInitialSuperAdmin>>['user']): Actor {
  return { userId: u.id, username: u.username, displayName: u.displayName, role: u.role, status: 'active', moduleFlags: u.moduleFlags, aiPolicy: { ...u.aiPolicy, directWrite: true }, authType: 'session', allowDirectWrite: true };
}

function withDb(prefix: string, fn: (ctx: { db: ReturnType<typeof openDatabase>; dir: string; boot: ReturnType<typeof ensureInitialSuperAdmin>; app: ReturnType<typeof createApiApp>['app']; actionEngine: ReturnType<typeof createApiApp>['actionEngine'] }) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const db = openDatabase(join(dir, 'wb.sqlite'), { initSchema: true });
    try {
      const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
      const { app, actionEngine } = createApiApp({ db });
      await fn({ db, dir, boot, app, actionEngine });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function createTask(actionEngine: ReturnType<typeof createApiApp>['actionEngine'], actor: Actor, payload: Record<string, unknown>) {
  return actionEngine.execute({ actionName: 'task.create', actor, via: 'web', payload }).data.task as { id: string; version: number };
}

test('shutdown preview rule fallback: offline bridge preselects waiting/defer and stays read-only', withDb('wb-shutdown-ai-', async ({ db, boot, app, actionEngine }) => {
  const actor = makeActor(boot.user);
  const waiting = createTask(actionEngine, actor, { title: '等客户确认接口', priority: '高', dueDate: '2026-12-29', followUpDate: '2027-01-02' });
  actionEngine.execute({ actionName: 'task.to_waiting', actor, via: 'web', baseVersion: waiting.version, payload: { id: waiting.id, waitingFor: '客户张工' } });
  const normal = createTask(actionEngine, actor, { title: '整理周报', priority: '中', dueDate: '2026-12-29', pinnedTop3Date: '2026-12-29' });
  const tok = createUserApiToken(db, { userId: boot.user.id, name: 's-ai', scopes: ['full'], allowDirectWrite: true });
  const snapshot = () => JSON.stringify({
    tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
    batches: db.prepare('SELECT COUNT(*) AS n FROM change_batches').get(),
    notes: db.prepare('SELECT COUNT(*) AS n FROM notes').get(),
  });
  const before = snapshot();
  const res = await app.fetch(new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29', { headers: { Authorization: `Bearer ${tok.plainToken}` } }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as PreviewBody;
  assert.equal(body.planSource, 'rule');
  const w = body.unfinishedTasks.find((t) => t.id === waiting.id);
  const n = body.unfinishedTasks.find((t) => t.id === normal.id);
  assert.ok(w && n);
  assert.equal(w.recommendedAction, 'to_waiting');
  assert.equal(w.recommendedWaitingFor, '客户张工');
  assert.equal(w.recommendedFollowUpDate, '2027-01-02');
  assert.equal(n.recommendedAction, 'defer_tomorrow');
  for (const item of body.unfinishedTasks) assert.ok(item.recommendedReason.length > 0 && item.recommendedReason.length <= 24);
  assert.equal(snapshot(), before, 'preview must not write business data');
}));

test('shutdown preview agent plan: uses online assistant JSON, clamps reason, hides isolated data', withDb('wb-shutdown-ai-agent-', async ({ db, boot, actionEngine }) => {
  const actor = makeActor(boot.user);
  const now = '2026-12-29T01:00:00.000Z';
  db.prepare(`INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_iso_plan', ?, '隔离保险项目', 'shared', 'isolated', ?, ?)`).run(boot.user.id, now, now);
  createTask(actionEngine, actor, { projectId: 'p_iso_plan', title: 'SECRET_ISO_PLAN_TITLE', dueDate: '2026-12-29' });
  const tWait = createTask(actionEngine, actor, { title: '等法务回款', priority: '高', dueDate: '2026-12-29', followUpDate: '2027-01-03' });
  actionEngine.execute({ actionName: 'task.to_waiting', actor, via: 'web', baseVersion: tWait.version, payload: { id: tWait.id, waitingFor: '法务王姐' } });
  const tTodo = createTask(actionEngine, actor, { title: '补齐上线清单', priority: '中', dueDate: '2026-12-29' });
  const tok = createUserApiToken(db, { userId: boot.user.id, name: 's-ai2', scopes: ['full'], allowDirectWrite: true });
  let captured = '';
  const fake = {
    isOnline: () => true,
    ask: async (opts: { messages: Array<{ content: string }> }) => {
      captured = JSON.stringify(opts.messages);
      return JSON.stringify({
        tasks: [
          { taskId: tWait.id, action: 'to_waiting', reason: '已在等法务回复，保持等待', waitingFor: '法务王姐', followUpDate: '2027-01-03' },
          { taskId: tTodo.id, action: 'complete', reason: '这一步其实已经做完了所以建议直接标为完成不需要再拖到明天了' },
        ],
        tomorrowTop3Ids: [tTodo.id],
      });
    },
  } as unknown as RelayBridge;
  const { app } = createApiApp({ db, relayBridge: fake });
  const res = await app.fetch(new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29', { headers: { Authorization: `Bearer ${tok.plainToken}` } }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as PreviewBody;
  assert.equal(body.planSource, 'agent');
  const w = body.unfinishedTasks.find((t) => t.id === tWait.id);
  const n = body.unfinishedTasks.find((t) => t.id === tTodo.id);
  assert.ok(w && n);
  assert.equal(w.recommendedAction, 'to_waiting');
  assert.equal(w.recommendedWaitingFor, '法务王姐');
  assert.equal(w.recommendedFollowUpDate, '2027-01-03');
  assert.equal(n.recommendedAction, 'complete');
  assert.ok(n.recommendedReason.length <= 24, 'assistant reason must be clamped to 24 chars');
  assert.deepEqual(body.tomorrowTop3.map((x) => x.taskId), [tTodo.id]);
  assert.ok(!captured.includes('SECRET_ISO_PLAN_TITLE'), 'isolated task leaked into AI context');
  assert.ok(!captured.includes('隔离保险项目'), 'isolated project leaked into AI context');
  assert.ok(!JSON.stringify(body).includes('SECRET_ISO_PLAN_TITLE'));
}));

test('shutdown preview degrades to rule on garbled/error/timeout assistant replies', withDb('wb-shutdown-ai-fail-', async ({ db, boot, actionEngine }) => {
  const actor = makeActor(boot.user);
  const task = createTask(actionEngine, actor, { title: '未收尾事项', dueDate: '2026-12-29' });
  const previewWith = async (ask: RelayBridge['ask'], timeoutMs = 50) => {
    const bridge = { isOnline: () => true, ask } as unknown as RelayBridge;
    const app = new Hono<AuthEnv>();
    app.use('*', async (c, next) => { c.set('actor', actor); await next(); });
    app.route('/', createShutdownRoutes({ db, relayBridge: bridge, planTimeoutMs: timeoutMs }));
    const res = await app.request('http://127.0.0.1/preview?date=2026-12-29');
    assert.equal(res.status, 200);
    return (await res.json()) as PreviewBody;
  };
  const garbled = await previewWith(async () => '这不是 JSON');
  assert.equal(garbled.planSource, 'rule');
  assert.equal(garbled.unfinishedTasks.find((t) => t.id === task.id)?.recommendedAction, 'defer_tomorrow');
  assert.equal((await previewWith(async () => { throw new Error('relay exploded'); })).planSource, 'rule');
  const started = Date.now();
  const timedOut = await previewWith(() => new Promise<string>(() => {}), 60);
  assert.equal(timedOut.planSource, 'rule');
  assert.ok(Date.now() - started < 1_000, 'hanging assistant must not block shutdown preview');
  assert.ok(timedOut.unfinishedTasks.find((t) => t.id === task.id)?.recommendedReason);
}));

test('shutdown.commit decisions: to_waiting + defer + tomorrowTop3 batch and undo restores every field', withDb('wb-shutdown-ai-commit-', async ({ db, boot, actionEngine }) => {
  const actor = makeActor(boot.user);
  const tWait = createTask(actionEngine, actor, { title: '等接口确认', dueDate: '2026-12-29', followUpDate: '2027-01-10', pinnedTop3Date: '2026-12-29' });
  const tDefer = createTask(actionEngine, actor, { title: '顺延事项', dueDate: '2026-12-29', pinnedTop3Date: '2026-12-29' });
  const tLegacy = createTask(actionEngine, actor, { title: '旧动作事项', dueDate: '2026-12-29' });
  const read = (id: string) => db.prepare('SELECT id, status, due_date, follow_up_date, waiting_for, pinned_top3_date, completed_at, scheduled_date FROM tasks WHERE id = ?').get(id) as Record<string, unknown>;
  const before = { wait: read(tWait.id), defer: read(tDefer.id), legacy: read(tLegacy.id) };
  const commit = actionEngine.execute({
    actionName: 'shutdown.commit',
    actor,
    via: 'web',
    payload: {
      date: '2026-12-29',
      tomorrowDate: '2026-12-30',
      decisions: [
        { taskId: tWait.id, action: 'to_waiting', waitingFor: '客户李工', followUpDate: '2027-01-05' },
        { taskId: tDefer.id, action: 'defer_tomorrow' },
        { taskId: tLegacy.id, action: 'postpone_tomorrow' },
      ],
      tomorrowTop3Ids: [tDefer.id],
    },
  });
  assert.ok(commit.batchId);
  assert.equal(read(tWait.id).status, 'waiting');
  assert.equal(read(tWait.id).waiting_for, '客户李工');
  assert.equal(read(tWait.id).follow_up_date, '2027-01-05');
  assert.equal(read(tWait.id).pinned_top3_date, '');
  assert.equal(read(tDefer.id).due_date, '2026-12-30');
  assert.equal(read(tDefer.id).pinned_top3_date, '2026-12-30');
  assert.equal(read(tLegacy.id).due_date, '2026-12-30');
  actionEngine.execute({ actionName: 'inbox.undo', actor, via: 'web', payload: { batchId: commit.batchId } });
  assert.deepEqual(read(tWait.id), before.wait);
  assert.deepEqual(read(tDefer.id), before.defer);
  assert.deepEqual(read(tLegacy.id), before.legacy);
  assert.throws(() => actionEngine.execute({
    actionName: 'shutdown.commit',
    actor,
    via: 'web',
    payload: { date: '2026-12-29', decisions: [{ taskId: tWait.id, action: 'to_waiting' }] },
  }), (err: unknown) => err instanceof DomainError && err.status === 400);
  assert.deepEqual(read(tWait.id), before.wait);
}));
