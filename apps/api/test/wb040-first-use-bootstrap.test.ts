import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { createApiApp } from '../src/app.js';
import { startServer } from '../src/index.js';
import { openDatabase } from '../src/db/client.js';
import { createUser, createUserApiToken, revokeUserApiToken } from '../src/auth/service.js';
import { runDailyLearningTick, runNewsQueueTick } from '../src/jobs/scheduler.js';
import type { RelayBridge } from '../src/ai/relay-bridge.js';
import type { AuthEnv } from '../src/auth/middleware.js';

function extractCookie(header: string | null): string {
  const match = header ? /wb_session=([^;]+)/.exec(header) : null;
  assert.ok(match, `expected wb_session cookie in ${header}`);
  return `wb_session=${match[1]}`;
}

function postJson(app: Hono<AuthEnv>, path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(`http://127.0.0.1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function createCountingRelayBridge() {
  let calls = 0;
  const bridge = {
    isConfigured: () => true,
    isOnline: () => true,
    resolveForActor: () => ({
      source: 'relay', configured: true, online: true, protocolVersion: 2,
      catalog: { models: [{ id: 'mock-model', label: 'Mock' }] },
      connectedAgent: 'mock-agent', agentDisplayName: 'Mock Agent', features: {},
    }),
    ask: async () => { calls += 1; return '{"title":"x","summary":"y","body":"z","source":"s"}'; },
    setLocalFallback: () => {},
  } as unknown as RelayBridge;
  return { bridge, getCalls: () => calls };
}

test('FIRST-01/03/06: standalone empty onboarding -> mismatch 400 -> create -> restart preserves identity & data -> second bootstrap 409', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-first-standalone-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const synthPass = 'SYNTH-PASS-778899';
  try {
    const db1 = openDatabase(dbPath, { initSchema: true });
    const { app: app1 } = createApiApp({ db: db1, standaloneDesktop: true, standaloneHandshakeSecret: 'test-standalone-secret-0123456789abcdef', edition: 'personal' });

    const st1 = (await (await app1.request('http://127.0.0.1/api/auth/bootstrap-status')).json()) as Record<string, unknown>;
    assert.deepEqual(
      { needsBootstrap: st1.needsBootstrap, state: st1.state, mode: st1.mode, deployer: st1.deployerVerificationRequired, assist: st1.canAssistNonSecretSteps },
      { needsBootstrap: true, state: 'needs_bootstrap', mode: 'standalone', deployer: false, assist: true }
    );

    // FIRST-01.005: mismatched passwords -> 400 and 0 users
    const mismatch = await postJson(app1, '/api/auth/bootstrap', { username: 'owner_local', displayName: '本机机主', password: synthPass, confirmPassword: 'WRONG', enablePasscodeLock: true });
    assert.equal(mismatch.status, 400);
    assert.equal((db1.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 0);

    // FIRST-06.012 & FIRST-01.006: retry with valid fields succeeds
    const created = await postJson(app1, '/api/auth/bootstrap', { username: 'owner_local', displayName: '本机机主', password: synthPass, confirmPassword: synthPass, enablePasscodeLock: true });
    assert.equal(created.status, 201);
    const createText = await created.text();
    assert.equal(createText.includes(synthPass), false);
    const createBody = JSON.parse(createText) as { ok: boolean; csrfToken: string; user: { id: string; username: string; role: string; moduleFlags: Record<string, boolean> }; moduleSwitches: Record<string, boolean> };
    assert.equal(createBody.user.role, 'super_admin');
    assert.equal(createBody.user.moduleFlags.learning, false);
    assert.equal(createBody.user.moduleFlags.news, false);
    assert.equal(createBody.moduleSwitches.learning, false);
    assert.equal(createBody.moduleSwitches.news, false);

    const cookie = extractCookie(created.headers.get('set-cookie'));
    const meBody = (await (await app1.request('http://127.0.0.1/api/auth/me', { headers: { cookie } })).json()) as { actor: { userId: string } };
    assert.equal(meBody.actor.userId, createBody.user.id);
    assert.equal((await postJson(app1, '/api/actions/task.create', { payload: { title: '首日持久化任务' } }, { cookie, 'x-csrf-token': createBody.csrfToken })).status, 200);

    // FIRST-02.006: sanitized audit log, zero plaintext password
    assert.equal((db1.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action_name = 'auth.bootstrap'").get() as { n: number }).n, 1);
    assert.equal(JSON.stringify(db1.prepare('SELECT * FROM audit_logs').all()).includes(synthPass), false);
    db1.close();

    // FIRST-01.007 & FIRST-03.003 & FIRST-03.006: reopen DB after simulated restart
    const db2 = openDatabase(dbPath, { initSchema: true });
    const { app: app2 } = createApiApp({ db: db2, standaloneDesktop: true, standaloneHandshakeSecret: 'test-standalone-secret-0123456789abcdef', edition: 'personal' });
    const st2Text = await (await app2.request('http://127.0.0.1/api/auth/bootstrap-status')).text();
    assert.equal(st2Text.includes('owner_local'), false);
    const st2 = JSON.parse(st2Text) as Record<string, unknown>;
    assert.equal(st2.needsBootstrap, false);
    assert.equal(st2.state, 'initialized');
    assert.equal(((await (await app2.request('http://127.0.0.1/api/auth/mode')).json()) as { standaloneLockEnabled: boolean }).standaloneLockEnabled, true);
    assert.equal((await postJson(app2, '/api/auth/bootstrap', { username: 'attacker', password: 'AnotherPassword123', confirmPassword: 'AnotherPassword123' })).status, 409);

    const loginRes = await postJson(app2, '/api/auth/login', { username: 'owner_local', password: synthPass });
    assert.equal(loginRes.status, 200);
    const tasksBody = (await (await app2.request('http://127.0.0.1/api/tasks', { headers: { cookie: extractCookie(loginRes.headers.get('set-cookie')) } })).json()) as { tasks: Array<{ title: string }> };
    assert.equal(tasksBody.tasks.some((t) => t.title === '首日持久化任务'), true);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e716 P2: newly bootstrapped owner defaults learning/news to false and triggers zero background AI calls', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const { app } = createApiApp({ db, standaloneDesktop: true, edition: 'personal' });
  assert.equal((await postJson(app, '/api/auth/bootstrap', { username: 'quota_guard_owner', password: 'SYNTH-PASS-QUOTA-01', confirmPassword: 'SYNTH-PASS-QUOTA-01' })).status, 201);
  db.prepare(`INSERT INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at) VALUES ('n_1', '{"title":"T","source":"S","body":"B"}', '{}', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`).run();
  const { bridge, getCalls } = createCountingRelayBridge();
  const now = new Date('2026-12-25T03:00:00.000Z');
  const env = { WB_ENABLE_EXTERNAL_JOBS: '1', WB_NEWS_BUILTIN_SOURCES: '0' } as NodeJS.ProcessEnv;
  assert.equal((await runDailyLearningTick({ db, relayBridge: bridge, now, env })).executed, false);
  assert.equal((await runNewsQueueTick({ db, relayBridge: bridge, now, env })).executed, false);
  assert.equal(getCalls(), 0);
  db.close();
});

test('FIRST-04.001..009: cloud deployer verification gate (unverified, wrong code, expired, cancelled, cross-instance, reuse, visitor)', async () => {
  let nowMs = Date.parse('2026-12-28T10:00:00.000Z');
  const dbA = openDatabase(':memory:', { initSchema: true });
  const dbB = openDatabase(':memory:', { initSchema: true });
  const { app: appA } = createApiApp({ db: dbA, standaloneDesktop: false, edition: 'personal', bootstrap: { instanceId: 'inst_cloud_alpha', deployerCode: 'DEPLOY-CODE-ALPHA-999', codeTtlMs: 60_000, ticketTtlMs: 30_000, now: () => nowMs } });
  const { app: appB } = createApiApp({ db: dbB, standaloneDesktop: false, edition: 'personal', bootstrap: { instanceId: 'inst_cloud_beta', deployerCode: 'DEPLOY-CODE-BETA-888', codeTtlMs: 60_000, ticketTtlMs: 30_000, now: () => nowMs } });

  const st = (await (await appA.request('http://127.0.0.1/api/auth/bootstrap-status')).json()) as Record<string, unknown>;
  assert.equal(st.needsBootstrap, true);
  assert.equal(st.mode, 'cloud');
  assert.equal(st.deployerVerificationRequired, true);
  assert.equal(st.instanceId, 'inst_cloud_alpha');

  // Unverified direct bootstrap & assist-preview rejected (FIRST-04.001, FIRST-04.009)
  assert.equal((await postJson(appA, '/api/auth/bootstrap', { username: 'cloud_owner', password: 'SYNTH-PASS-CLOUD-1', confirmPassword: 'SYNTH-PASS-CLOUD-1' })).status, 403);
  assert.equal((await postJson(appA, '/api/auth/bootstrap/assist-preview', { username: 'cloud_owner', displayName: 'Cloud Owner' })).status, 403);

  // Wrong code rejected without leaking real code (FIRST-04.002)
  const wrong = await postJson(appA, '/api/auth/bootstrap/deployer-verify', { code: 'WRONG-CODE' });
  assert.equal(wrong.status, 403);
  assert.equal((await wrong.text()).includes('DEPLOY-CODE-ALPHA-999'), false);

  // Verify -> cancel -> invalidated (FIRST-04.003, FIRST-04.004)
  const { bootstrapTicket: t1 } = (await (await postJson(appA, '/api/auth/bootstrap/deployer-verify', { code: 'DEPLOY-CODE-ALPHA-999' })).json()) as { bootstrapTicket: string };
  assert.equal((await postJson(appA, '/api/auth/bootstrap/cancel', { bootstrapTicket: t1 })).status, 200);
  assert.equal((await postJson(appA, '/api/auth/bootstrap', { username: 'cloud_owner', password: 'SYNTH-PASS-CLOUD-1', confirmPassword: 'SYNTH-PASS-CLOUD-1', bootstrapTicket: t1 })).status, 401);

  // Cross-instance ticket rejected (FIRST-04.008) & expired ticket rejected (FIRST-04.005)
  const { bootstrapTicket: t2 } = (await (await postJson(appA, '/api/auth/bootstrap/deployer-verify', { code: 'DEPLOY-CODE-ALPHA-999' })).json()) as { bootstrapTicket: string };
  assert.equal((await postJson(appB, '/api/auth/bootstrap', { username: 'cloud_owner_b', password: 'SYNTH-PASS-CLOUD-2', confirmPassword: 'SYNTH-PASS-CLOUD-2', bootstrapTicket: t2 })).status, 403);
  nowMs += 31_000;
  assert.equal((await postJson(appA, '/api/auth/bootstrap', { username: 'cloud_owner', password: 'SYNTH-PASS-CLOUD-1', confirmPassword: 'SYNTH-PASS-CLOUD-1', bootstrapTicket: t2 })).status, 410);

  // Re-verify & complete -> reuse rejected (FIRST-04.006) & visitor sees initialized (FIRST-04.007)
  const { bootstrapTicket: t3 } = (await (await postJson(appA, '/api/auth/bootstrap/deployer-verify', { code: 'DEPLOY-CODE-ALPHA-999' })).json()) as { bootstrapTicket: string };
  assert.equal((await postJson(appA, '/api/auth/bootstrap', { username: 'cloud_owner', displayName: '云端机主', password: 'SYNTH-PASS-CLOUD-1', confirmPassword: 'SYNTH-PASS-CLOUD-1', bootstrapTicket: t3 })).status, 201);
  assert.equal((await postJson(appA, '/api/auth/bootstrap/deployer-verify', { code: 'DEPLOY-CODE-ALPHA-999' })).status, 409);
  assert.equal((await postJson(appA, '/api/auth/bootstrap', { username: 'cloud_owner_2', password: 'SYNTH-PASS-CLOUD-2', confirmPassword: 'SYNTH-PASS-CLOUD-2', bootstrapTicket: t3 })).status, 409);

  const visitorText = await (await appA.request('http://127.0.0.1/api/auth/bootstrap-status')).text();
  assert.equal(visitorText.includes('cloud_owner'), false);
  assert.equal((JSON.parse(visitorText) as { needsBootstrap: boolean }).needsBootstrap, false);

  // Expired deployer code on Instance B
  nowMs += 40_000;
  assert.equal((await postJson(appB, '/api/auth/bootstrap/deployer-verify', { code: 'DEPLOY-CODE-BETA-888' })).status, 410);
  dbA.close();
  dbB.close();
});

test('FIRST-06.005/006/009/011: concurrent bootstrap attempts allow strictly one owner and return 409 to the rest', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const { app } = createApiApp({ db, standaloneDesktop: true, edition: 'personal' });
  const responses = await Promise.all([
    postJson(app, '/api/auth/bootstrap', { username: 'race_1', password: 'SYNTH-PASS-RACE-1', confirmPassword: 'SYNTH-PASS-RACE-1', via: 'manual' }),
    postJson(app, '/api/auth/bootstrap', { username: 'race_2', password: 'SYNTH-PASS-RACE-2', confirmPassword: 'SYNTH-PASS-RACE-2', via: 'assisted' }),
    postJson(app, '/api/auth/bootstrap', { username: 'race_3', password: 'SYNTH-PASS-RACE-3', confirmPassword: 'SYNTH-PASS-RACE-3', via: 'manual' }),
    postJson(app, '/api/auth/bootstrap', { username: 'race_4', password: 'SYNTH-PASS-RACE-4', confirmPassword: 'SYNTH-PASS-RACE-4', via: 'assisted' }),
  ]);
  assert.deepEqual(responses.map((r) => r.status).sort((a, b) => a - b), [201, 409, 409, 409]);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 1);
  db.close();
});

test('FIRST-06.001..004 & FIRST-03.004..005: legacy DB upgrade and standalone recovery states (ambiguous & disabled)', async () => {
  const legacyDb = openDatabase(':memory:', { initSchema: true });
  const legacyOwner = createUser(legacyDb, { username: 'legacy_boss', displayName: '旧库机主', password: 'SYNTH-LEGACY-PASS-1', role: 'super_admin' });
  legacyDb.prepare(`INSERT INTO tasks (id, owner_id, title, status, created_at, updated_at) VALUES ('tsk_legacy_1', ?, '旧库保留任务', 'todo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(legacyOwner.id);
  const { app: legacyApp } = createApiApp({ db: legacyDb, standaloneDesktop: false, edition: 'personal' });
  assert.equal(((await (await legacyApp.request('http://127.0.0.1/api/auth/bootstrap-status')).json()) as { needsBootstrap: boolean }).needsBootstrap, false);
  const legacyLogin = await postJson(legacyApp, '/api/auth/login', { username: 'legacy_boss', password: 'SYNTH-LEGACY-PASS-1' });
  assert.equal(legacyLogin.status, 200);
  const legacyTasks = (await (await legacyApp.request('http://127.0.0.1/api/tasks', { headers: { cookie: extractCookie(legacyLogin.headers.get('set-cookie')) } })).json()) as { tasks: Array<{ id: string }> };
  assert.equal(legacyTasks.tasks.some((t) => t.id === 'tsk_legacy_1'), true);
  assert.equal((await postJson(legacyApp, '/api/auth/bootstrap', { username: 'intruder', password: 'SYNTH-PASS-INTRUDE', confirmPassword: 'SYNTH-PASS-INTRUDE' })).status, 409);
  legacyDb.close();

  // Standalone ambiguous (FIRST-03.004)
  const multiDb = openDatabase(':memory:', { initSchema: true });
  createUser(multiDb, { username: 'admin_a', password: 'SYNTH-PASS-A1', role: 'super_admin' });
  createUser(multiDb, { username: 'admin_b', password: 'SYNTH-PASS-B1', role: 'super_admin' });
  const { app: multiApp } = createApiApp({ db: multiDb, standaloneDesktop: true, edition: 'personal' });
  const multiStatus = (await (await multiApp.request('http://127.0.0.1/api/auth/bootstrap-status')).json()) as Record<string, unknown>;
  assert.equal(multiStatus.state, 'ambiguous_owner');
  assert.equal(typeof multiStatus.recoveryHint, 'string');
  multiDb.close();

  // Standalone disabled sole owner (FIRST-03.005)
  const disabledDb = openDatabase(':memory:', { initSchema: true });
  const sole = createUser(disabledDb, { username: 'sole_owner', password: 'SYNTH-PASS-S1', role: 'super_admin' });
  disabledDb.exec('DROP TRIGGER IF EXISTS trg_protect_last_super_admin_update');
  disabledDb.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(sole.id);
  const { app: disabledApp } = createApiApp({ db: disabledDb, standaloneDesktop: true, edition: 'personal' });
  const disabledStatus = (await (await disabledApp.request('http://127.0.0.1/api/auth/bootstrap-status')).json()) as Record<string, unknown>;
  assert.equal(disabledStatus.state, 'owner_disabled');
  assert.equal((await postJson(disabledApp, '/api/auth/bootstrap', { username: 'overwrite', password: 'SYNTH-PASS-OVR1', confirmPassword: 'SYNTH-PASS-OVR1' })).status, 409);
  disabledDb.close();
});

test('FIRST-02.003..009 & FIRST-05.003/004/008: assist-preview rejects password fields; scoped API token pairing & revocation', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const { app } = createApiApp({ db, standaloneDesktop: true, edition: 'personal' });
  assert.equal((await postJson(app, '/api/auth/bootstrap/assist-preview', { username: 'owner_assist', password: 'SYNTH-PASS-LEAK' })).status, 400);
  assert.equal((await postJson(app, '/api/auth/bootstrap/assist-preview', { username: 'owner_assist', displayName: '助手预填机主' })).status, 200);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 0);

  const boot = await postJson(app, '/api/auth/bootstrap', { username: 'owner_assist', displayName: '助手预填机主', password: 'SYNTH-PASS-ASSIST-1', confirmPassword: 'SYNTH-PASS-ASSIST-1', via: 'assisted' });
  assert.equal(boot.status, 201);
  const bootBody = (await boot.json()) as { user: { id: string }; assistSummary?: { completed: boolean } };
  assert.equal(bootBody.assistSummary?.completed, true);

  const issued = createUserApiToken(db, { userId: bootBody.user.id, name: 'light-client-pair', scopes: ['agent:read'], allowDirectWrite: false });
  const pairOk = await app.request('http://127.0.0.1/api/auth/me', { headers: { authorization: `Bearer ${issued.plainToken}` } });
  assert.equal(pairOk.status, 200);
  assert.equal(((await pairOk.json()) as { actor: { username: string } }).actor.username, 'owner_assist');
  assert.equal((await app.request('http://127.0.0.1/api/auth/me', { headers: { authorization: 'Bearer wba_invalid_token_xyz' } })).status, 401);
  assert.equal(revokeUserApiToken(db, bootBody.user.id, issued.id), true);
  assert.equal((await app.request('http://127.0.0.1/api/auth/me', { headers: { authorization: `Bearer ${issued.plainToken}` } })).status, 401);
  db.close();
});

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return await fn(); } finally {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
  }
}
function countUsers(db: DatabaseSync): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n);
}
async function startListening() {
  const started = startServer();
  await new Promise<void>((resolve) => started.server.once('listening', () => resolve()));
  return started;
}
async function api(base: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const baseEnv = (dbPath: string, standalone: boolean): Record<string, string | undefined> => ({
  WB_HOST: '127.0.0.1', WB_PORT: '0', WB_DB_PATH: dbPath,
  WB_STANDALONE_DESKTOP: standalone ? '1' : '0',
  WB_STANDALONE_SECRET: standalone ? 'standalone-handshake-r2' : undefined,
  WB_STANDALONE_CONTROL_SECRET: standalone ? 'standalone-control-r2' : undefined,
  WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1',
  WB_DEPLOYER_CODE: undefined, WB_DEPLOYER_CODE_FILE: undefined,
  WB_INIT_ADMIN_USER: undefined, WB_INIT_ADMIN_PASSWORD_FILE: undefined,
});
test('startServer cloud empty: 0 users until bootstrap, auto 0600 deployer code, code rejected after init, restart initialized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-start-cloud-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const codePath = join(dir, 'bootstrap-deployer-code.txt');
  try {
    await withEnv(baseEnv(dbPath, false), async () => {
      let started: ReturnType<typeof startServer> | null = null;
      try {
        const logs: string[] = [];
        const origLog = console.log;
        console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
        try { started = await startListening(); } finally { console.log = origLog; }
        assert.equal(countUsers(started.db), 0);
        const base = `http://127.0.0.1:${started.port}`;
        const statusText = await (await fetch(`${base}/api/auth/bootstrap-status`)).text();
        const status = JSON.parse(statusText) as Record<string, unknown>;
        assert.deepEqual({ needsBootstrap: status.needsBootstrap, mode: status.mode, state: status.state, users: countUsers(started.db) }, { needsBootstrap: true, mode: 'cloud', state: 'needs_bootstrap', users: 0 });
        const code = /^code=(.+)$/m.exec(readFileSync(codePath, 'utf8'))?.[1];
        assert.ok(code);
        assert.equal(statSync(codePath).mode & 0o777, 0o600);
        assert.equal(logs.some((line) => line.includes(codePath)), true);
        assert.equal(logs.join('\n').includes(code), false);
        assert.equal(statusText.includes(code), false);
        const verify = await api(base, '/api/auth/bootstrap/deployer-verify', { code });
        assert.equal(verify.status, 200);
        const created = await api(base, '/api/auth/bootstrap', { username: 'cloud_owner_r2', displayName: '云端机主', password: 'SYNTH-PASS-CLOUD-R2', confirmPassword: 'SYNTH-PASS-CLOUD-R2', bootstrapTicket: verify.body.bootstrapTicket });
        assert.equal(created.status, 201);
        assert.equal(countUsers(started.db), 1);
        assert.equal(existsSync(codePath), false);
        const reuse = await api(base, '/api/auth/bootstrap/deployer-verify', { code });
        assert.equal(reuse.status, 409);
        assert.equal(reuse.body.code, 'already_initialized');
        await started.shutdown();
        started = null;
        started = await startListening();
        const restart = await api(`http://127.0.0.1:${started.port}`, '/api/auth/bootstrap-status');
        assert.deepEqual({ needsBootstrap: restart.body.needsBootstrap, mode: restart.body.mode, state: restart.body.state, users: countUsers(started.db) }, { needsBootstrap: false, mode: 'cloud', state: 'initialized', users: 1 });
        assert.equal(existsSync(codePath), false);
        await started.shutdown();
        started = null;
      } finally {
        if (started) await started.shutdown();
      }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('startServer cloud empty with explicit WB_DEPLOYER_CODE verifies and bootstraps without auto code file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-start-cloud-explicit-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const codePath = join(dir, 'bootstrap-deployer-code.txt');
  const code = 'SYNTH-DEPLOYER-CODE-R2';
  try {
    await withEnv({ ...baseEnv(dbPath, false), WB_DEPLOYER_CODE: code }, async () => {
      let started: ReturnType<typeof startServer> | null = null;
      try {
        started = await startListening();
        assert.equal(existsSync(codePath), false);
        const base = `http://127.0.0.1:${started.port}`;
        const status = await api(base, '/api/auth/bootstrap-status');
        assert.equal(status.body.needsBootstrap, true);
        assert.equal(status.body.mode, 'cloud');
        assert.equal(countUsers(started.db), 0);
        const verify = await api(base, '/api/auth/bootstrap/deployer-verify', { code });
        assert.equal(verify.status, 200);
        const created = await api(base, '/api/auth/bootstrap', { username: 'cloud_owner_explicit', password: 'SYNTH-PASS-CLOUD-R2', confirmPassword: 'SYNTH-PASS-CLOUD-R2', bootstrapTicket: verify.body.bootstrapTicket });
        assert.equal(created.status, 201);
        assert.equal(countUsers(started.db), 1);
        await started.shutdown();
        started = null;
      } finally {
        if (started) await started.shutdown();
      }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('startServer standalone empty: 0 users until bootstrap, no deployer file, 1 bound owner, restart initialized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-start-standalone-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const codePath = join(dir, 'bootstrap-deployer-code.txt');
  try {
    await withEnv(baseEnv(dbPath, true), async () => {
      let started: ReturnType<typeof startServer> | null = null;
      try {
        started = await startListening();
        assert.equal(countUsers(started.db), 0);
        const base = `http://127.0.0.1:${started.port}`;
        const status = await api(base, '/api/auth/bootstrap-status');
        assert.deepEqual({ needsBootstrap: status.body.needsBootstrap, mode: status.body.mode, state: status.body.state, deployer: status.body.deployerVerificationRequired, users: countUsers(started.db) }, { needsBootstrap: true, mode: 'standalone', state: 'needs_bootstrap', deployer: false, users: 0 });
        assert.equal(existsSync(codePath), false);
        const created = await api(base, '/api/auth/bootstrap', { username: 'standalone_owner_r2', displayName: '本机机主', password: 'SYNTH-PASS-LOCAL-R2', confirmPassword: 'SYNTH-PASS-LOCAL-R2', enablePasscodeLock: true });
        assert.equal(created.status, 201);
        assert.equal(countUsers(started.db), 1);
        assert.equal((started.db.prepare("SELECT COUNT(*) AS n FROM user_settings WHERE setting_key = '__standalone_owner_binding'").get() as { n: number }).n, 1);
        await started.shutdown();
        started = null;
        process.env.WB_STANDALONE_SECRET = 'standalone-handshake-r2';
        process.env.WB_STANDALONE_CONTROL_SECRET = 'standalone-control-r2';
        started = await startListening();
        const restart = await api(`http://127.0.0.1:${started.port}`, '/api/auth/bootstrap-status');
        assert.deepEqual({ needsBootstrap: restart.body.needsBootstrap, mode: restart.body.mode, state: restart.body.state, users: countUsers(started.db) }, { needsBootstrap: false, mode: 'standalone', state: 'initialized', users: 1 });
        assert.equal(existsSync(codePath), false);
        await started.shutdown();
        started = null;
      } finally {
        if (started) await started.shutdown();
      }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('FIRST-06.005/011: two processes on one SQLite file allow one owner (manual/manual & manual/assisted)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-multiproc-'));
  const appUrl = new URL('../src/app.ts', import.meta.url).href;
  const dbUrl = new URL('../src/db/client.ts', import.meta.url).href;
  const script = `
    import { openDatabase } from ${JSON.stringify(dbUrl)};
    import { createApiApp } from ${JSON.stringify(appUrl)};
    const db = openDatabase(process.env.WB_TEST_DB_PATH, { initSchema: false });
    const { app } = createApiApp({ db, standaloneDesktop: true, edition: 'personal' });
    process.stdout.write('READY\\n');
    process.stdin.once('data', async () => {
      const via = process.env.WB_TEST_VIA;
      const res = await app.request('http://127.0.0.1/api/auth/bootstrap', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'race_' + via, password: 'SYNTH-PASS-RACE-R2', confirmPassword: 'SYNTH-PASS-RACE-R2', via }),
      });
      const body = await res.json().catch(() => ({}));
      process.stdout.write(JSON.stringify({ status: res.status, code: body.code }) + '\\n');
      db.close();
      process.exit(0);
    });
  `;
  const runChild = (dbPath: string, via: string) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      env: { ...process.env, WB_TEST_DB_PATH: dbPath, WB_TEST_VIA: via }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      child.once('error', reject);
      child.once('exit', (code) => { if (!out.includes('READY\n')) reject(new Error(`child exited early code=${code}`)); });
    });
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); if (out.includes('READY\n')) resolveReady(); });
    const result = new Promise<{ status: number; code?: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        const line = out.split('\n').find((l) => l.startsWith('{'));
        if (line) resolve(JSON.parse(line) as { status: number; code?: string });
        else reject(new Error(`no result code=${code} stderr=${out}`));
      });
    });
    result.catch(() => {});
    child.stdin.on('error', () => {});
    return { child, ready, result };
  };
  const runRound = async (dbPath: string, vias: [string, string]) => {
    const seed = openDatabase(dbPath, { initSchema: true });
    seed.close();
    const children = vias.map((via) => runChild(dbPath, via));
    try {
      await Promise.all(children.map((entry) => entry.ready));
      for (const entry of children) entry.child.stdin.write('go\n');
      const results = await Promise.all(children.map((entry) => entry.result));
      assert.deepEqual(results.map((r) => r.status).sort((a, b) => a - b), [201, 409]);
      assert.equal(results.find((r) => r.status === 409)?.code, 'already_initialized');
      const check = openDatabase(dbPath, { initSchema: false });
      try { assert.equal(countUsers(check), 1); } finally { check.close(); }
    } finally {
      for (const entry of children) if (entry.child.exitCode === null) entry.child.kill('SIGKILL');
    }
  };
  try {
    await runRound(join(dir, 'manual.sqlite'), ['manual', 'manual']);
    await runRound(join(dir, 'mixed.sqlite'), ['manual', 'assisted']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startup creates missing nested data dir as 0700 with 0600 deployer code, and legacy WB_INIT_ADMIN_USER seed skips deployer code file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-start-perms-'));
  const dataDir = join(dir, 'nested', 'data');
  const codePath = join(dataDir, 'bootstrap-deployer-code.txt');
  try {
    await withEnv(baseEnv(join(dataDir, 'test.sqlite'), false), async () => {
      let started: ReturnType<typeof startServer> | null = null;
      try {
        started = await startListening();
        assert.deepEqual([statSync(dataDir).mode & 0o777, statSync(codePath).mode & 0o777, countUsers(started.db)], [0o700, 0o600, 0]);
        await started.shutdown(); started = null;
      } finally { if (started) await started.shutdown(); }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const legacyDir = mkdtempSync(join(tmpdir(), 'wb040-start-legacy-seed-'));
  const legacyDbPath = join(legacyDir, 'nested', 'workbench.sqlite');
  try {
    await withEnv({ ...baseEnv(legacyDbPath, false), WB_INIT_ADMIN_USER: 'legacy_owner' }, async () => {
      let started: ReturnType<typeof startServer> | null = null;
      try {
        started = await startListening();
        const status = await api(`http://127.0.0.1:${started.port}`, '/api/auth/bootstrap-status');
        assert.deepEqual([countUsers(started.db), existsSync(join(legacyDir, 'nested', 'bootstrap-deployer-code.txt')), status.body.needsBootstrap, status.body.state], [1, false, false, 'initialized']);
        await started.shutdown(); started = null;
      } finally { if (started) await started.shutdown(); }
    });
  } finally { rmSync(legacyDir, { recursive: true, force: true }); }
});
