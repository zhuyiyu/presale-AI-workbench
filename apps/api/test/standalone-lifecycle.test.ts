import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createApiApp, buildCspHeader } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { closeDatabaseSafely, openDatabase } from '../src/db/client.js';
import { createBackgroundScheduler, runNewsQueueTick } from '../src/jobs/scheduler.js';
import { RelayBridge } from '../src/ai/relay-bridge.js';
import { startServer } from '../src/index.js';
import { SseHub } from '../src/sse/hub.js';
import { createActionEngine } from '../src/actions/engine.js';
import rootPkg from '../../../package.json' with { type: 'json' };

const V3_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CONTROL_HEADER = 'x-workbench-control';
const STANDALONE_HEADER = 'x-workbench-standalone';
const makeSecret = (label: string) => `${label}-${randomBytes(16).toString('hex')}`;

function withDeadline<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => { if (timer) clearTimeout(timer); }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      timer.unref?.();
    }),
  ]);
}

const getFreePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') { srv.close(); reject(new Error('no port')); return; }
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });

function spawnApiChild(env: Record<string, string>) {
  return spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/index.ts'], {
    cwd: V3_ROOT,
    env: { ...process.env, WB_HOST: '127.0.0.1', WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('Standalone lifecycle: POST /api/internal/shutdown returns 404 in cloud mode', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const controlSecret = makeSecret('ctrl');
  try {
    const { app, relayBridge } = createApiApp({
      db, standaloneDesktop: false, standaloneControlSecret: controlSecret,
      getPeerAddress: () => '127.0.0.1', getListenPort: () => 18097,
    });
    const res = await app.request('http://127.0.0.1:18097/api/internal/shutdown', {
      method: 'POST', headers: { host: '127.0.0.1:18097', [CONTROL_HEADER]: controlSecret },
    });
    assert.equal(res.status, 404);
    relayBridge.close();
  } finally {
    db.close();
  }
});

test('Standalone lifecycle: strict auth/origin/host/peer validation on POST /api/internal/shutdown', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const webSecret = makeSecret('web');
  const controlSecret = makeSecret('ctrl');
  const relayToken = makeSecret('relay');
  let shutdownCalls = 0;
  let currentPeer = '127.0.0.1';
  const listenPort = 18999;
  const host = `127.0.0.1:${listenPort}`;
  const baseUrl = `http://${host}/api/internal/shutdown`;

  try {
    const user = createUser(db, { username: 'owner', password: makeSecret('pw'), role: 'super_admin' });
    const bizToken = createUserApiToken(db, { userId: user.id, name: 'biz-tok', scopes: ['full'], allowDirectWrite: true });
    const { app, relayBridge } = createApiApp({
      db, bindHost: '127.0.0.1', standaloneDesktop: true,
      standaloneHandshakeSecret: webSecret, standaloneControlSecret: controlSecret, relayAgentToken: relayToken,
      getListenPort: () => listenPort, getPeerAddress: () => currentPeer,
      onShutdownRequested: () => { shutdownCalls += 1; },
    });

    // Missing / wrong / weak control secret and alternate credentials -> 401
    for (const headers of [
      { host },
      { host, [CONTROL_HEADER]: 'wrong-secret' },
      { host, [CONTROL_HEADER]: '1' },
      { host, [STANDALONE_HEADER]: webSecret },
      { host, [CONTROL_HEADER]: webSecret },
      { host, authorization: `Bearer ${bizToken.plainToken}` },
      { host, authorization: `Bearer ${relayToken}` },
      { host, [CONTROL_HEADER]: relayToken },
      { host, cookie: 'wb_session=fake-session' },
    ] as Array<Record<string, string>>) {
      const r = await app.request(baseUrl, { method: 'POST', headers });
      assert.equal(r.status, 401, `expected 401 for ${Object.keys(headers).join(',')}`);
    }

    // Browser Origin header -> 403
    const originRes = await app.request(baseUrl, {
      method: 'POST', headers: { host, origin: 'http://evil.example', [CONTROL_HEADER]: controlSecret },
    });
    assert.equal(originRes.status, 403);

    // Non-exact Host header -> 403
    for (const badHost of ['localhost:18999', '127.0.0.1', '127.0.0.1:18000', 'evil.example:18999']) {
      const r = await app.request(`http://${badHost}/api/internal/shutdown`, {
        method: 'POST', headers: { host: badHost, [CONTROL_HEADER]: controlSecret },
      });
      assert.equal(r.status, 403, `expected 403 for Host ${badHost}`);
    }

    // Non-loopback peer address (even with forged X-Forwarded-For) -> 403
    currentPeer = '198.51.100.42';
    const peerRes = await app.request(baseUrl, {
      method: 'POST', headers: { host, 'x-forwarded-for': '127.0.0.1', [CONTROL_HEADER]: controlSecret },
    });
    assert.equal(peerRes.status, 403);
    assert.equal(shutdownCalls, 0);

    // Valid request from loopback -> 202 and atomic draining; duplicate -> 202 single dispatch
    currentPeer = '127.0.0.1';
    const ok1 = await app.request(baseUrl, { method: 'POST', headers: { host, [CONTROL_HEADER]: controlSecret } });
    assert.equal(ok1.status, 202);
    assert.deepEqual(await ok1.json(), { ok: true, state: 'draining' });
    assert.equal(ok1.headers.get('content-security-policy'), buildCspHeader(true));
    const ok2 = await app.request(baseUrl, { method: 'POST', headers: { host, [CONTROL_HEADER]: controlSecret } });
    assert.equal(ok2.status, 202);
    assert.deepEqual(await ok2.json(), { ok: true, state: 'draining' });
    assert.equal((await app.request(`http://${host}/health`)).status, 503);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shutdownCalls, 1);
    relayBridge.close();
  } finally { db.close(); }
});

test('Standalone lifecycle: SSE close, relay waiter wake, scheduler & AI background job drain before DB close', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'drain-owner', password: makeSecret('pw'), role: 'super_admin' });
  const tok = createUserApiToken(db, { userId: owner.id, name: 'drain-tok', scopes: ['full'], allowDirectWrite: true });
  const sseHub = new SseHub();
  const relayBridge = new RelayBridge({ defaultTimeoutMs: 5_000 });
  const actionEngine = createActionEngine(db, sseHub, { edition: 'personal', relayBridge });
  let sseClosed = false;
  sseHub.registerStreamCloser(() => { sseClosed = true; });
  const scheduler = createBackgroundScheduler({
    db, actionEngine, sseHub, relayBridge,
    env: { ...process.env, WB_DISABLE_PATROL: '1', WB_NEWS_DELIVERY: 'disabled' },
  });
  const api = createApiApp({
    db, sseHub, relayBridge, bindHost: '127.0.0.1', standaloneDesktop: true,
    standaloneHandshakeSecret: makeSecret('web'), standaloneControlSecret: makeSecret('ctrl'),
  });

  // 1. Idle long-polling relay waiter wakes with null on close().
  const idleRelay = new RelayBridge({ defaultTimeoutMs: 5_000 });
  const idleWaiter = idleRelay.take(5_000);
  idleRelay.close();
  assert.equal(await idleWaiter, null);

  // 2. Business /api/shutdown/* stays unaffected before draining.
  const bizShutdown = await api.app.request('http://127.0.0.1/api/shutdown/preview', {
    headers: { authorization: `Bearer ${tok.plainToken}` },
  });
  assert.notEqual(bizShutdown.status, 404);
  assert.notEqual(bizShutdown.status, 503);

  // 3. Register a remote waiter so relay is online, then launch an async AI background job.
  const jobWaiter = relayBridge.take(5_000);
  const jobRes = await api.app.request('http://127.0.0.1/api/ai/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.plainToken}` },
    body: JSON.stringify({ scopeId: 'global', message: 'drain test async job' }),
  });
  assert.equal(jobRes.status, 202);
  const jobBody = (await jobRes.json()) as { jobId: string };
  assert.ok(jobBody.jobId);
  assert.ok(await jobWaiter);

  // Start drain sequence: stop accepting, close SSE, drain scheduler, relay, AI jobs, then DB.
  api.setDraining(true);
  sseHub.close();
  assert.equal(sseClosed, true);
  assert.equal((await scheduler.stopAndDrain(2_000)).pending, 0);
  relayBridge.close();
  assert.equal((await api.drainAiJobs(2_000)).pending, 0);

  const row = db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(jobBody.jobId) as { status: string } | undefined;
  assert.ok(row);
  assert.notEqual(row.status, 'completed');
  assert.equal(closeDatabaseSafely(db, { busyTimeoutMs: 250 }).closed, true);
});

test('Standalone lifecycle: busy reader keeps WAL safe, integrity_check ok after reopen', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b1-wal-'));
  const dbPath = join(tmpDir, 'test.sqlite');
  const db = openDatabase(dbPath, { initSchema: true });
  const reader = openDatabase(dbPath, { readOnly: true, initSchema: false });
  try {
    const owner = createUser(db, { username: 'wal-owner', password: makeSecret('pw'), role: 'super_admin' });
    const ts = new Date().toISOString();
    db.prepare(`INSERT INTO projects (id, owner_id, name, visibility, created_at, updated_at) VALUES ('proj_wal_1', ?, 'WAL Test Project', 'private', ?, ?)`).run(owner.id, ts, ts);
    reader.exec('BEGIN; SELECT COUNT(*) FROM projects;');

    const closeRes = closeDatabaseSafely(db, { busyTimeoutMs: 250 });
    assert.equal(closeRes.closed, true);
    assert.equal(typeof closeRes.checkpointed, 'boolean');
    reader.exec('COMMIT;');
    reader.close();

    const reopened = openDatabase(dbPath, { initSchema: false });
    try {
      assert.equal((reopened.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
      assert.equal(reopened.prepare('PRAGMA foreign_key_check').all().length, 0);
      assert.equal((reopened.prepare('SELECT name FROM projects WHERE id = ?').get('proj_wal_1') as { name: string } | undefined)?.name, 'WAL Test Project');
    } finally { reopened.close(); }
  } finally {
    try { reader.close(); } catch { /* closed */ }
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Standalone lifecycle: real child process rejects invalid startup and shuts down cleanly via POST /api/internal/shutdown', async () => {
  const port = await getFreePort();
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b1-proc-'));
  const dbPath = join(tmpDir, 'standalone.sqlite');
  const webSecret = makeSecret('web');
  const controlSecret = makeSecret('ctrl');

  // 1. Rejects identical web & control secrets
  const badChild = spawnApiChild({ WB_PORT: String(port), WB_DB_PATH: dbPath, WB_STANDALONE_DESKTOP: '1', WB_STANDALONE_SECRET: webSecret, WB_STANDALONE_CONTROL_SECRET: webSecret });
  assert.notEqual(await withDeadline(new Promise<number | null>((resolve) => badChild.once('exit', resolve)), 15_000, 'badChild exit'), 0);

    // 2. Starts cleanly with distinct secrets, emits bounded ready JSON on stdout, serves root version on /health, drains cleanly on POST /api/internal/shutdown
  const child = spawnApiChild({ WB_PORT: String(port), WB_DB_PATH: dbPath, WB_STANDALONE_DESKTOP: '1', WB_STANDALONE_SECRET: webSecret, WB_STANDALONE_CONTROL_SECRET: controlSecret });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  try {
    const readyLine = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`start timeout\n${stdout}\n${stderr}`)), 15_000);
      const check = () => {
        const idx = stdout.indexOf('\n');
        if (idx >= 0) {
          clearTimeout(timer);
          resolve(stdout.slice(0, idx));
        }
      };
      child.stdout.on('data', check);
      child.once('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`exited early code=${code} signal=${signal}\n${stderr}`)); });
      check();
    });
    const readyPayload = JSON.parse(readyLine) as { ready: boolean; pid: number; port: number; version: string };
    assert.deepEqual(readyPayload, { ready: true, pid: child.pid, port, version: rootPkg.version });
    assert.equal(stdout.trim(), readyLine, 'standalone stdout must contain only the single ready JSON line');

    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { ok: boolean; version: string };
    assert.equal(health.ok, true);
    assert.equal(health.version, rootPkg.version);

    const [shut1, shut2] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/internal/shutdown`, { method: 'POST', headers: { [CONTROL_HEADER]: controlSecret } }),
      fetch(`http://127.0.0.1:${port}/api/internal/shutdown`, { method: 'POST', headers: { [CONTROL_HEADER]: controlSecret } }),
    ]);
    assert.equal(shut1.status, 202);
    assert.equal(shut2.status, 202);
    assert.deepEqual(await shut1.json(), { ok: true, state: 'draining' });
    assert.deepEqual(await shut2.json(), { ok: true, state: 'draining' });

    const exitRes = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`shutdown timeout\n${stderr}`)), 6_000)),
    ]);
    assert.equal(exitRes.code, 0, `expected exit code 0, got ${exitRes.code}\n${stderr}`);
    assert.equal(existsSync(dbPath), true);

    const reopened = openDatabase(dbPath, { initSchema: false });
    try {
      assert.equal((reopened.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
      assert.equal(reopened.prepare('PRAGMA foreign_key_check').all().length, 0);
    } finally { reopened.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('P1-1: slow in-flight request tracked, draining blocks new AI jobs, relay drain_incomplete skips db.close()', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'p11-owner', password: makeSecret('pw'), role: 'super_admin' });
  const tok = createUserApiToken(db, { userId: owner.id, name: 'p11-tok', scopes: ['full'], allowDirectWrite: true });
  const api = createApiApp({ db, bindHost: '127.0.0.1', standaloneDesktop: true, standaloneHandshakeSecret: makeSecret('w'), standaloneControlSecret: makeSecret('c') });
  let releaseSlow!: () => void;
  api.app.get('/slow-test', () => new Promise<Response>((r) => { releaseSlow = () => r(new Response('ok')); }));
  const slowReq = api.app.request('http://127.0.0.1/slow-test');
  await new Promise((r) => setTimeout(r, 15));
  api.setDraining(true);
  assert.equal((await api.waitForInFlightRequests(30)).pending, 1);
  releaseSlow();
  assert.equal((await slowReq).status, 200);
  assert.equal((await api.waitForInFlightRequests(100)).pending, 0);
  assert.equal((await api.app.request('http://127.0.0.1/api/ai/jobs', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.plainToken}` }, body: JSON.stringify({ scopeId: 'global', message: 'blocked' }) })).status, 503);
  api.relayBridge.close();
  db.close();
  const port = await getFreePort(), tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b1-p11-'));
  const prevEnv = { ...process.env }, prevExit = process.exitCode, origClose = RelayBridge.prototype.close, origErr = console.error;
  const logs: string[] = [];
  console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  RelayBridge.prototype.close = () => Promise.reject(new Error('drain_incomplete'));
  let started: ReturnType<typeof startServer> | undefined;
  try {
    Object.assign(process.env, { WB_HOST: '127.0.0.1', WB_PORT: String(port), WB_DB_PATH: join(tmpDir, 'p11.sqlite'), WB_STANDALONE_DESKTOP: '1', WB_STANDALONE_SECRET: makeSecret('w'), WB_STANDALONE_CONTROL_SECRET: makeSecret('c'), WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1' });
    started = startServer();
    await new Promise((r) => setTimeout(r, 50));
    await started.shutdown();
    assert.equal(process.exitCode, 1);
    assert.ok(logs.some((l) => l.includes('relay') && l.includes('skipping db.close()')));
  } finally {
    RelayBridge.prototype.close = origClose; console.error = origErr; process.exitCode = prevExit;
    for (const k of ['WB_HOST', 'WB_PORT', 'WB_DB_PATH', 'WB_STANDALONE_DESKTOP', 'WB_STANDALONE_SECRET', 'WB_STANDALONE_CONTROL_SECRET', 'WB_NEWS_DELIVERY', 'WB_DISABLE_PATROL']) {
      if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k];
    }
    try { started?.db.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('P1-2: stopping news tick preserves undispatched items instead of marking them failed', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b1-p12-')), dbPath = join(tmpDir, 'news.sqlite');
  const db = openDatabase(dbPath, { initSchema: true });
  try {
    createUser(db, { username: 'p12-owner', password: makeSecret('pw'), role: 'super_admin' });
    const ts = new Date().toISOString();
    for (const id of ['n1', 'n2', 'n3']) db.prepare(`INSERT INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at) VALUES (?, ?, '{}', ?, ?)`).run(id, JSON.stringify({ title: `Item ${id}` }), ts, ts);
    const relay = new RelayBridge({ defaultTimeoutMs: 5_000 }), waiter = relay.take(5_000);
    let stopping = false;
    const tick = runNewsQueueTick({
      db,
      relayBridge: relay,
      now: new Date('2026-12-26T04:00:00Z'),
      env: { ...process.env, WB_NEWS_DELIVERY: 'enabled', WB_NEWS_BUILTIN_SOURCES: '0' },
      isStopping: () => stopping,
    });
    assert.ok(await waiter);
    stopping = true; relay.close(); await tick; db.close();
    const reopened = openDatabase(dbPath, { initSchema: false });
    try {
      const rows = reopened.prepare('SELECT id, ai_cache_json FROM news_items ORDER BY id').all() as Array<{ id: string; ai_cache_json: string }>;
      assert.equal(rows.length, 3);
      for (const r of rows) assert.notEqual(JSON.parse(r.ai_cache_json).status, 'failed');
    } finally { reopened.close(); }
  } finally { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('P1-3: AI job terminal DB write failure is reported via persistFailures without unhandledRejection', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'p13-owner', password: makeSecret('pw'), role: 'super_admin' });
  const tok = createUserApiToken(db, { userId: owner.id, name: 'p13-tok', scopes: ['full'], allowDirectWrite: true });
  const relay = new RelayBridge({ defaultTimeoutMs: 5_000 });
  const api = createApiApp({ db, relayBridge: relay, bindHost: '127.0.0.1', standaloneDesktop: true, standaloneHandshakeSecret: makeSecret('w'), standaloneControlSecret: makeSecret('c') });
  let unhandled = 0;
  const onUnh = () => { unhandled += 1; }, origErr = console.error, logs: string[] = [];
  process.on('unhandledRejection', onUnh);
  console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  try {
    const waiter = relay.take(5_000);
    const res = await api.app.request('http://127.0.0.1/api/ai/jobs', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.plainToken}` }, body: JSON.stringify({ scopeId: 'global', message: 'fail persist' }) });
    assert.equal(res.status, 202);
    const { jobId } = (await res.json()) as { jobId: string };
    assert.ok(await waiter);
    db.exec(`CREATE TRIGGER deny_ai_job_update BEFORE UPDATE ON ai_jobs BEGIN SELECT RAISE(ABORT, 'disk_err'); END;`);
    relay.close();
    const drain = await api.drainAiJobs(2_000);
    assert.equal(drain.pending, 0);
    assert.ok(drain.persistFailures > 0);
    assert.equal(unhandled, 0);
    assert.ok(logs.some((l) => l.includes(jobId)));
    assert.equal((db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(jobId) as { status: string }).status, 'running');
  } finally { process.removeListener('unhandledRejection', onUnh); console.error = origErr; db.close(); }
});

test('P1-4: standalone startup rejects trimmed-duplicate, whitespace-padded, relay-duplicate, and explicit empty relay secrets without leaking values', async () => {
  const base = makeSecret('same'), other = makeSecret('other');
  const cases: Array<Record<string, string>> = [
    { WB_STANDALONE_SECRET: ` ${base} `, WB_STANDALONE_CONTROL_SECRET: base },
    { WB_STANDALONE_SECRET: other, WB_STANDALONE_CONTROL_SECRET: `${base} ` },
    { WB_STANDALONE_SECRET: other, WB_STANDALONE_CONTROL_SECRET: base, WB_RELAY_AGENT_TOKEN: base },
    { WB_STANDALONE_SECRET: other, WB_STANDALONE_CONTROL_SECRET: base, WB_RELAY_AGENT_TOKEN: '' },
  ];
  for (const extra of cases) {
    const port = await getFreePort(), tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b1-p14-'));
    const child = spawnApiChild({ WB_PORT: String(port), WB_DB_PATH: join(tmpDir, 's.sqlite'), WB_STANDALONE_DESKTOP: '1', ...extra });
    let output = '';
    child.stdout.on('data', (c: Buffer) => { output += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer) => { output += c.toString('utf8'); });
    const code = await withDeadline(new Promise<number | null>((resolve) => child.once('exit', resolve)), 15_000, 'startup reject child exit');
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    assert.notEqual(code, 0);
    assert.equal(output.includes(base), false);
    assert.equal(output.includes(other), false);
  }
});

test('B2: standalone EADDRINUSE falls back once to ephemeral port, updates shutdown Host check, and keeps stdout clean', async () => {
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockerAddr = blocker.address();
  assert.ok(blockerAddr && typeof blockerAddr !== 'string');
  const busyPort = blockerAddr.port;
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b2-fallback-'));
  const webSecret = makeSecret('web');
  const controlSecret = makeSecret('ctrl');
  const child = spawnApiChild({
    WB_PORT: String(busyPort),
    WB_DB_PATH: join(tmpDir, 'fallback.sqlite'),
    WB_STANDALONE_DESKTOP: '1',
    WB_STANDALONE_SECRET: webSecret,
    WB_STANDALONE_CONTROL_SECRET: controlSecret,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  const exitPromise = new Promise<number | null>((resolve) => child.once('exit', resolve));
  try {
    const readyLine = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fallback timeout\nstdout=${stdout}\nstderr=${stderr}`)), 15_000);
      const check = () => {
        const idx = stdout.indexOf('\n');
        if (idx >= 0) { clearTimeout(timer); resolve(stdout.slice(0, idx)); }
      };
      child.stdout.on('data', check);
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`exited early code=${code}\nstderr=${stderr}`)); });
      check();
    });
    const ready = JSON.parse(readyLine) as { ready: boolean; pid: number; port: number; version: string };
    assert.equal(ready.ready, true);
    assert.equal(ready.pid, child.pid);
    assert.equal(ready.version, rootPkg.version);
    assert.ok(ready.port > 0 && ready.port !== busyPort);
    assert.equal(stdout.trim(), readyLine);

    const health = (await (await fetch(`http://127.0.0.1:${ready.port}/health`)).json()) as { ok: boolean; version: string };
    assert.equal(health.ok, true);
    assert.equal(health.version, rootPkg.version);

    const shutRes = await fetch(`http://127.0.0.1:${ready.port}/api/internal/shutdown`, {
      method: 'POST',
      headers: { [CONTROL_HEADER]: controlSecret },
    });
    assert.equal(shutRes.status, 202);
    const code = await withDeadline(exitPromise, 10_000, 'fallback EADDRINUSE shutdown exit');
    assert.equal(code, 0, `expected exit 0, stderr=${stderr}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await new Promise((r) => blocker.close(r));
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('B2: active SSE stream receives clean EOF before forceTimer during shutdown', async () => {
  const port = await getFreePort();
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b2-sse-'));
  const webSecret = makeSecret('web');
  const controlSecret = makeSecret('ctrl');
  const child = spawnApiChild({
    WB_PORT: String(port),
    WB_DB_PATH: join(tmpDir, 'sse.sqlite'),
    WB_STANDALONE_DESKTOP: '1',
    WB_STANDALONE_SECRET: webSecret,
    WB_STANDALONE_CONTROL_SECRET: controlSecret,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  const exitPromise = new Promise<number | null>((resolve) => child.once('exit', resolve));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`start timeout\n${stderr}`)), 15_000);
      const check = () => { if (stdout.includes('\n')) { clearTimeout(timer); resolve(); } };
      child.stdout.on('data', check);
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code}\n${stderr}`)); });
      check();
    });
    const firstUse = await fetch(`http://127.0.0.1:${port}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'sse_owner', password: 'SYNTH-PASS-SSE-778899', confirmPassword: 'SYNTH-PASS-SSE-778899', via: 'manual' }),
    });
    assert.equal(firstUse.status, 201);
    const bootRes = await fetch(`http://127.0.0.1:${port}/api/auth/standalone-bootstrap`, {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: webSecret },
    });
    assert.equal(bootRes.status, 200);
    const cookie = (bootRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const sseRes = await fetch(`http://127.0.0.1:${port}/api/stream`, { headers: { cookie } });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body?.getReader();
    assert.ok(reader);
    await reader.read();

    const startedAt = Date.now();
    const shutRes = await fetch(`http://127.0.0.1:${port}/api/internal/shutdown`, {
      method: 'POST',
      headers: { [CONTROL_HEADER]: controlSecret },
    });
    assert.equal(shutRes.status, 202);
    let eofClean = false;
    try {
      while (Date.now() - startedAt < 2_500) {
        const chunk = await withDeadline(reader.read(), 2_000, 'SSE EOF read');
        if (chunk.done) { eofClean = true; break; }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const elapsed = Date.now() - startedAt;
    assert.equal(eofClean, true, `expected SSE EOF before forceTimer, elapsed=${elapsed}ms`);
    assert.ok(elapsed < 2_500, `expected SSE EOF well under 3s forceTimer, got ${elapsed}ms`);
    assert.equal(await withDeadline(exitPromise, 10_000, 'SSE child shutdown exit'), 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('B2: hanging relayBridge.close() times out within shutdown budget and skips db.close()', async () => {
  const port = await getFreePort();
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b2-relay-hang-'));
  const prevEnv = { ...process.env }, prevExit = process.exitCode, origClose = RelayBridge.prototype.close, origErr = console.error;
  const origNow = Date.now;
  let clockOffset = 0;
  const logs: string[] = [];
  let releaseHang!: () => void;
  let unhandled = 0;
  const onUnh = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnh);
  console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  RelayBridge.prototype.close = () =>
    new Promise<void>((_, reject) => {
      releaseHang = () => reject(new Error('late_relay_err'));
    });
  let started: ReturnType<typeof startServer> | undefined;
  try {
    Object.assign(process.env, {
      WB_HOST: '127.0.0.1', WB_PORT: String(port), WB_DB_PATH: join(tmpDir, 'hang.sqlite'),
      WB_STANDALONE_DESKTOP: '1', WB_STANDALONE_SECRET: makeSecret('w'), WB_STANDALONE_CONTROL_SECRET: makeSecret('c'),
      WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1',
    });
    started = startServer();
    await new Promise((r) => setTimeout(r, 50));
    const origCloseWait = started.shutdown;
    // Advance Date.now slightly less than 5s so budget is ~80ms
    Date.now = () => origNow() + clockOffset;
    const p = origCloseWait();
    clockOffset = 4_920;
    await Promise.race([
      p,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('shutdown hung past budget')), 2_500)),
    ]);
    assert.equal(process.exitCode, 1);
    assert.ok(logs.some((l) => l.includes('relay') && l.includes('skipping db.close()')));
    releaseHang();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, 0);
  } finally {
    Date.now = origNow;
    process.removeListener('unhandledRejection', onUnh);
    RelayBridge.prototype.close = origClose; console.error = origErr; process.exitCode = prevExit;
    for (const k of ['WB_HOST', 'WB_PORT', 'WB_DB_PATH', 'WB_STANDALONE_DESKTOP', 'WB_STANDALONE_SECRET', 'WB_STANDALONE_CONTROL_SECRET', 'WB_NEWS_DELIVERY', 'WB_DISABLE_PATROL']) {
      if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k];
    }
    try { started?.db.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('B2-R2: standalone child with hanging relayBridge.close() waits for drain timeout, skips db.close(), exits non-zero', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b2-r2-relay-'));
  const script = [
    "import { DatabaseSync } from 'node:sqlite';",
    "import { RelayBridge } from './apps/api/src/ai/relay-bridge.ts';",
    "import { startServer } from './apps/api/src/index.ts';",
    "const origDbClose = DatabaseSync.prototype.close;",
    "DatabaseSync.prototype.close = function (...args) { console.error('DB_CLOSE_CALLED'); return origDbClose.apply(this, args); };",
    "RelayBridge.prototype.close = () => new Promise(() => {});",
    "const started = startServer({ exitOnFatal: true });",
    "started.server.once('listening', () => { setImmediate(() => { void started.shutdown(); }); });",
  ].join('\n');
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: V3_ROOT,
    env: {
      ...process.env,
      WB_HOST: '127.0.0.1',
      WB_PORT: '0',
      WB_DB_PATH: join(tmpDir, 'relay-hang.sqlite'),
      WB_STANDALONE_DESKTOP: '1',
      WB_STANDALONE_SECRET: makeSecret('web'),
      WB_STANDALONE_CONTROL_SECRET: makeSecret('ctrl'),
      WB_NEWS_DELIVERY: 'disabled',
      WB_DISABLE_PATROL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  const startedAt = Date.now();
  try {
    const res = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`child exceeded 15s parent safety timeout\nstderr=${stderr}`));
      }, 15_000);
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.signal, null, `expected clean exit without signal, stderr=${stderr}`);
    assert.notEqual(res.code, 0, `expected non-zero exit after relay timeout, elapsed=${elapsed}ms, stderr=${stderr}`);
    assert.ok(elapsed >= 4_000, `expected child to wait for drain timeout, exited in ${elapsed}ms`);
    assert.ok(stderr.includes('relayBridge.close timed out'), `missing timeout diagnostic, stderr=${stderr}`);
    assert.ok(stderr.includes('skipping db.close()'), `missing skip db.close diagnostic, stderr=${stderr}`);
    assert.equal(stderr.includes('DB_CLOSE_CALLED'), false, `db.close() must not be called when relay hangs, stderr=${stderr}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('B3: local-agent-path control plane enforces guard, blocks unapproved binaries, and honors WB_DISABLE_LOCAL_CLI=1', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const webSecret = makeSecret('web');
  const controlSecret = makeSecret('ctrl');
  const listenPort = 18998;
  const host = `127.0.0.1:${listenPort}`;
  const pathUrl = `http://${host}/api/internal/local-agent-path`;
  let currentPeer = '127.0.0.1';
  const prevDisable = process.env.WB_DISABLE_LOCAL_CLI;

  try {
    // Cloud mode returns 404
    const cloudApp = createApiApp({
      db,
      standaloneDesktop: false,
      standaloneControlSecret: controlSecret,
      getListenPort: () => listenPort,
      getPeerAddress: () => '127.0.0.1',
    }).app;
    assert.equal(
      (await cloudApp.request(pathUrl, {
        method: 'POST',
        headers: { host, [CONTROL_HEADER]: controlSecret, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'clear' }),
      })).status,
      404
    );

    const owner = createUser(db, { username: 'b3-cli-owner', password: makeSecret('pw'), role: 'super_admin' });
    const { app, relayBridge } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      standaloneHandshakeSecret: webSecret,
      standaloneControlSecret: controlSecret,
      getListenPort: () => listenPort,
      getPeerAddress: () => currentPeer,
    });

    // Control auth checks (missing/wrong secret 401, Origin/Host/peer 403)
    assert.equal((await app.request(pathUrl, { method: 'POST', headers: { host } })).status, 401);
    assert.equal((await app.request(pathUrl, { method: 'POST', headers: { host, [STANDALONE_HEADER]: webSecret } })).status, 401);
    assert.equal((await app.request(pathUrl, { method: 'POST', headers: { host, origin: 'http://evil.example', [CONTROL_HEADER]: controlSecret } })).status, 403);
    assert.equal((await app.request(`http://localhost:${listenPort}/api/internal/local-agent-path`, { method: 'POST', headers: { host: `localhost:${listenPort}`, [CONTROL_HEADER]: controlSecret } })).status, 403);
    currentPeer = '198.51.100.1';
    assert.equal((await app.request(pathUrl, { method: 'POST', headers: { host, [CONTROL_HEADER]: controlSecret } })).status, 403);
    currentPeer = '127.0.0.1';

    // Invalid executablePath rejected (relative / NUL / newline)
    for (const badPath of ['relative/bin', '/bin/echo\0evil', '/bin/echo\nevil']) {
      const r = await app.request(pathUrl, {
        method: 'POST',
        headers: { host, [CONTROL_HEADER]: controlSecret, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'approve', driverId: 'cli_claude', executablePath: badPath, displayName: 'Bad' }),
      });
      assert.equal(r.status, 400);
    }

    // Valid approve succeeds and does NOT echo executablePath
    const approveRes = await app.request(pathUrl, {
      method: 'POST',
      headers: { host, [CONTROL_HEADER]: controlSecret, 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'approve',
        driverId: 'cli_claude',
        executablePath: process.execPath,
        displayName: 'Approved Node CLI',
      }),
    });
    assert.equal(approveRes.status, 200);
    const approveText = await approveRes.text();
    assert.equal(approveText.includes(process.execPath), false);
    assert.equal(approveText.includes('Approved Node CLI'), true);

    // Web bootstrap session trying to specify custom binaryPath/cliBin/command is rejected 403
    const boot = await app.request(`http://${host}/api/auth/standalone-bootstrap`, {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: webSecret },
    });
    const cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const { csrfToken } = (await boot.json()) as { csrfToken: string };
    for (const field of ['cliBin', 'binaryPath', 'command']) {
      const res = await app.request(`http://${host}/api/actions/user.settings.update`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrfToken, [STANDALONE_HEADER]: webSecret },
        body: JSON.stringify({
          via: 'web',
          payload: { key: 'local_agent_config', value: { mode: 'cli_claude', [field]: '/usr/bin/env' } },
        }),
      });
      assert.equal(res.status, 403, `custom ${field} must be rejected 403`);
    }

    // Clear approved driver -> saving cli_claude without approval rejected 403
    await app.request(pathUrl, {
      method: 'POST',
      headers: { host, [CONTROL_HEADER]: controlSecret, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'clear', driverId: 'cli_claude' }),
    });
    const unapproved = await app.request(`http://${host}/api/actions/user.settings.update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrfToken, [STANDALONE_HEADER]: webSecret },
      body: JSON.stringify({ via: 'web', payload: { key: 'local_agent_config', value: { mode: 'cli_claude' } } }),
    });
    assert.equal(unapproved.status, 403);

    // WB_DISABLE_LOCAL_CLI=1 disables local CLI even when approved
    process.env.WB_DISABLE_LOCAL_CLI = '1';
    const disabledApp = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      standaloneHandshakeSecret: webSecret,
      standaloneControlSecret: controlSecret,
      getListenPort: () => listenPort,
      getPeerAddress: () => '127.0.0.1',
    }).app;
    await disabledApp.request(pathUrl, {
      method: 'POST',
      headers: { host, [CONTROL_HEADER]: controlSecret, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve', driverId: 'cli_claude', executablePath: process.execPath, displayName: 'Blocked' }),
    });
    const disabledSave = await disabledApp.request(`http://${host}/api/actions/user.settings.update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrfToken, [STANDALONE_HEADER]: webSecret },
      body: JSON.stringify({ via: 'web', payload: { key: 'local_agent_config', value: { mode: 'cli_claude' } } }),
    });
    assert.equal(disabledSave.status, 403);
    assert.ok(owner.id);
    relayBridge.close();
  } finally {
    if (prevDisable === undefined) delete process.env.WB_DISABLE_LOCAL_CLI;
    else process.env.WB_DISABLE_LOCAL_CLI = prevDisable;
    db.close();
  }
});

test('B3-R2 P1-1: real startServer survives ambiguous/disabled legacy DB without passwordless auth and clears sessions on restart', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b3-r2-boot-'));
  const dbPath = join(tmpDir, 'legacy.sqlite');
  const webSecret = makeSecret('web');
  const controlSecret = makeSecret('ctrl');
  const prevEnv = { ...process.env };
  const keys = [
    'WB_HOST',
    'WB_PORT',
    'WB_DB_PATH',
    'WB_STANDALONE_DESKTOP',
    'WB_STANDALONE_SECRET',
    'WB_STANDALONE_CONTROL_SECRET',
    'WB_NEWS_DELIVERY',
    'WB_DISABLE_PATROL',
  ];
  const boot = async () => {
    Object.assign(process.env, {
      WB_HOST: '127.0.0.1',
      WB_PORT: '0',
      WB_DB_PATH: dbPath,
      WB_STANDALONE_DESKTOP: '1',
      WB_STANDALONE_SECRET: webSecret,
      WB_STANDALONE_CONTROL_SECRET: controlSecret,
      WB_NEWS_DELIVERY: 'disabled',
      WB_DISABLE_PATROL: '1',
    });
    const started = startServer();
    await new Promise<void>((r) => started.server.once('listening', () => r()));
    return started;
  };
  let srv: ReturnType<typeof startServer> | null = null;
  try {
    const seed = openDatabase(dbPath, { initSchema: true });
    createUser(seed, { username: 'sa1', password: 'sa1-pass-123', role: 'super_admin' });
    const sa2 = createUser(seed, { username: 'sa2', password: 'sa2-pass-123', role: 'super_admin' });
    seed.close();

    // 1. Unbound multi-admin legacy DB starts cleanly, blocks passwordless, allows password login to bind sa2
    srv = await boot();
    const base1 = `http://127.0.0.1:${srv.port}`;
    assert.equal((await fetch(`${base1}/api/auth/me`, { headers: { [STANDALONE_HEADER]: webSecret } })).status, 401);
    const bootRes = await fetch(`${base1}/api/auth/standalone-bootstrap`, {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: webSecret },
    });
    assert.equal(bootRes.status, 401);
    assert.equal(((await bootRes.json()) as { code: string }).code, 'standalone_owner_ambiguous');
    const loginRes = await fetch(`${base1}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [STANDALONE_HEADER]: webSecret },
      body: JSON.stringify({ username: 'sa2', password: 'sa2-pass-123' }),
    });
    assert.equal(loginRes.status, 200);
    const oldCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    await srv.shutdown();
    srv = null;

    // 2. Restart invalidates old session cookie
    srv = await boot();
    const base2 = `http://127.0.0.1:${srv.port}`;
    assert.equal((await fetch(`${base2}/api/auth/me`, { headers: { cookie: oldCookie } })).status, 401);
    await srv.shutdown();
    srv = null;

    // 3. Disabled bound owner still starts cleanly, disables passwordless with recovery hint
    const dbDis = openDatabase(dbPath, { initSchema: true });
    dbDis.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(sa2.id);
    dbDis.close();
    srv = await boot();
    const base3 = `http://127.0.0.1:${srv.port}`;
    assert.equal((await fetch(`${base3}/api/auth/me`, { headers: { [STANDALONE_HEADER]: webSecret } })).status, 401);
    const disBoot = await fetch(`${base3}/api/auth/standalone-bootstrap`, {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: webSecret },
    });
    assert.equal(disBoot.status, 403);
    assert.equal(((await disBoot.json()) as { code: string }).code, 'standalone_owner_disabled');
    await srv.shutdown();
    srv = null;
  } finally {
    if (srv) await srv.shutdown();
    for (const k of keys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('B3-R2: production default CLI approve/save/readback/test/revoke and custom-path rejection with zero-spawn assertions', async () => {
  const { chmodSync, readFileSync, writeFileSync } = await import('node:fs');
  const { resolveBearerTokenActor } = await import('../src/auth/service.js');
  const { LocalAgentBridge, resolveDefaultLocalAgentDeploymentPolicy } = await import('../src/ai/local-agent-bridge.js');
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v32-b3-r2-cli-'));
  const countFile = join(tmpDir, 'spawns.log');
  const runnerJs = join(tmpDir, 'count-cli.mjs');
  const isWin = process.platform === 'win32';
  const wrapperBin = join(tmpDir, isWin ? 'approved-cli.cmd' : 'approved-cli.sh');
  writeFileSync(
    runnerJs,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(countFile)}, '1\\n');\nprocess.stdout.write('approved-cli-ok');\n`
  );
  if (isWin) {
    writeFileSync(wrapperBin, `@echo off\r\n"${process.execPath}" "${runnerJs}" %*\r\n`);
  } else {
    writeFileSync(wrapperBin, `#!/bin/sh\nexec "${process.execPath}" "${runnerJs}" "$@"\n`);
    chmodSync(wrapperBin, 0o700);
  }
  const spawnCount = () =>
    existsSync(countFile) ? readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;

  const db = openDatabase(':memory:', { initSchema: true });
  const webSecret = makeSecret('web');
  const controlSecret = makeSecret('ctrl');
  const listenPort = 18997;
  const host = `127.0.0.1:${listenPort}`;
  const pathUrl = `http://${host}/api/internal/local-agent-path`;
  const saveUrl = `http://${host}/api/actions/user.settings.update`;
  const testUrl = `http://${host}/api/settings/local-agent/test`;
  const prevDisable = process.env.WB_DISABLE_LOCAL_CLI;
  try {
    const owner = createUser(db, { username: 'prod-cli-owner', password: makeSecret('pw'), role: 'super_admin' });
    const mkStandalone = () =>
      createApiApp({
        db, bindHost: '127.0.0.1', standaloneDesktop: true,
        standaloneHandshakeSecret: webSecret, standaloneControlSecret: controlSecret,
        getListenPort: () => listenPort, getPeerAddress: () => '127.0.0.1',
      });
    const { app, relayBridge } = mkStandalone();
    const boot = await app.request(`http://${host}/api/auth/standalone-bootstrap`, {
      method: 'POST', headers: { [STANDALONE_HEADER]: webSecret },
    });
    const cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const { csrfToken } = (await boot.json()) as { csrfToken: string };
    const webHeaders = { 'content-type': 'application/json', cookie, 'x-csrf-token': csrfToken, [STANDALONE_HEADER]: webSecret };
    const ctrlHeaders = { host, [CONTROL_HEADER]: controlSecret, 'content-type': 'application/json' };
    const postJson = (targetApp: typeof app, url: string, body: unknown, headers: Record<string, string> = webHeaders) =>
      targetApp.request(url, { method: 'POST', headers, body: JSON.stringify(body) });

    // Approve cli_claude under production default policy (allowCli=false)
    assert.equal(
      (await postJson(app, pathUrl, { action: 'approve', driverId: 'cli_claude', executablePath: wrapperBin, displayName: 'Safe Claude' }, ctrlHeaders)).status,
      200
    );

    // Save approved cli_claude -> 200 with safe displayName & zero path leak; unapproved & nested custom paths -> 403
    const saveOk = await postJson(app, saveUrl, { via: 'web', payload: { key: 'local_agent_config', value: { mode: 'cli_claude' } } });
    assert.equal(saveOk.status, 200);
    const saveText = await saveOk.text();
    assert.equal(saveText.includes('Safe Claude'), true);
    assert.equal(saveText.includes(wrapperBin), false);
    assert.equal(saveText.includes(JSON.stringify(wrapperBin).slice(1, -1)), false);
    for (const badVal of [
      { mode: 'cli_codex' },
      { mode: 'cli_claude', config: { binaryPath: wrapperBin } },
      { localAgent: { mode: 'cli_claude', command: wrapperBin } },
    ]) {
      assert.equal((await postJson(app, saveUrl, { via: 'web', payload: { key: 'local_agent_config', value: badVal } })).status, 403);
    }

    // Readback via /api/settings/ai and /api/bootstrap stays configured (NOT disabled) with safe displayName only
    for (const url of [`http://${host}/api/settings/ai`, `http://${host}/api/bootstrap`]) {
      const r = await app.request(url, { headers: { cookie, [STANDALONE_HEADER]: webSecret } });
      assert.equal(r.status, 200);
      const txt = await r.text();
      assert.equal(txt.includes(wrapperBin), false);
      assert.equal(txt.includes(JSON.stringify(wrapperBin).slice(1, -1)), false);
      assert.equal(txt.includes('Safe Claude'), true);
      const j = JSON.parse(txt) as Record<string, any>;
      const cfg = j.localAgent ?? j.settings?.local_agent_config;
      assert.equal(cfg?.mode, 'cli_claude');
      assert.equal(cfg?.cliBin, '');
    }

    // P1 #6: test connection rejects cliBin/binaryPath/command in ALL draft shapes + unapproved driver -> 0 spawns
    const badPayloads = [
      { mode: 'cli_claude', cliBin: wrapperBin },
      { mode: 'cli_claude', binaryPath: wrapperBin },
      { mode: 'cli_claude', command: wrapperBin },
      { config: { mode: 'cli_claude', binaryPath: wrapperBin } },
      { localAgent: { mode: 'cli_claude', command: wrapperBin } },
      { config: { mode: 'cli_claude' }, cliBin: wrapperBin },
      { mode: 'cli_codex' },
    ];
    for (const payload of badPayloads) {
      assert.equal((await postJson(app, testUrl, payload)).status, 403, `expected 403 for ${JSON.stringify(payload)}`);
    }
    assert.equal(spawnCount(), 0);

    // Valid test executes approved binary once and marks status verified
    assert.equal((await postJson(app, testUrl, {})).status, 200);
    assert.equal(spawnCount(), 1);
    const verifiedView = (await (await app.request(`http://${host}/api/settings/ai`, {
      headers: { cookie, [STANDALONE_HEADER]: webSecret },
    })).json()) as { localVerified: boolean; configured: boolean; connectedAgent?: { name: string } | null };
    assert.equal(verifiedView.configured, true);
    assert.equal(verifiedView.localVerified, true);
    assert.equal(verifiedView.connectedAgent?.name, 'Safe Claude');

    // Background automatic task (non-desktop actor / bare userId) and cloud mode spawn 0 processes while approved
    const fullTok = createUserApiToken(db, { userId: owner.id, name: 'owner-full', scopes: ['full'], allowDirectWrite: true });
    const bgActor = resolveBearerTokenActor(db, fullTok.plainToken);
    assert.ok(bgActor);
    assert.equal(relayBridge.isOnline(bgActor), false);
    await assert.rejects(() =>
      relayBridge.ask({ actor: bgActor, scopeId: 'bg', pinnedRoute: { source: 'local' }, messages: [{ role: 'user', content: 'ping' }] })
    );
    const bgBridge = new LocalAgentBridge(db, resolveDefaultLocalAgentDeploymentPolicy({ standaloneDesktop: true, bindHost: '127.0.0.1' }));
    bgBridge.approveCliDriver({ driverId: 'cli_claude', executablePath: wrapperBin, displayName: 'Safe Claude' });
    await assert.rejects(() => bgBridge.ask({ userId: owner.id, messages: [{ role: 'user', content: 'ping' }] }));
    const cloudApp = createApiApp({ db, standaloneDesktop: false });
    assert.equal(
      (await postJson(cloudApp.app, testUrl, { mode: 'cli_claude' }, { 'content-type': 'application/json', authorization: `Bearer ${fullTok.plainToken}` })).status,
      403
    );
    assert.equal(spawnCount(), 1);
    cloudApp.relayBridge.close();

    // Revoke approval -> readback disabled, test spawns 0 more processes
    assert.equal((await postJson(app, pathUrl, { action: 'clear', driverId: 'cli_claude' }, ctrlHeaders)).status, 200);
    const afterRevoke = (await (await app.request(`http://${host}/api/settings/ai`, { headers: { cookie } })).json()) as {
      localAgent: { mode: string };
      localVerified: boolean;
    };
    assert.equal(afterRevoke.localAgent.mode, 'disabled');
    assert.equal(afterRevoke.localVerified, false);
    assert.notEqual((await postJson(app, testUrl, {})).status, 200);
    assert.equal(spawnCount(), 1);

    // Windows real-spawn regression: .cmd and .bat wrappers under a spaced/parenthesized
    // directory must be approved and tested successfully with exactly one spawn and `-p` received.
    if (isWin) {
      const spacedDir = join(tmpDir, 'Program Files (x86) Vendor');
      mkdirSync(spacedDir, { recursive: true });
      const argsLog = join(tmpDir, 'wrapper-args.log');
      const argsRunner = join(tmpDir, 'record-args-cli.mjs');
      writeFileSync(
        argsRunner,
        `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.stdout.write('approved-cli-ok');\n`
      );
      const readWrapperSpawns = () =>
        existsSync(argsLog)
          ? readFileSync(argsLog, 'utf8')
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line) as string[])
          : [];
      for (const scriptName of ['approved-cli.cmd', 'approved-cli.bat']) {
        const scriptPath = join(spacedDir, scriptName);
        writeFileSync(scriptPath, `@echo off\r\n"${process.execPath}" "${argsRunner}" %*\r\n`);
        assert.equal(
          (await postJson(app, pathUrl, { action: 'approve', driverId: 'cli_claude', executablePath: scriptPath, displayName: 'Spaced Claude' }, ctrlHeaders)).status,
          200,
          `approve failed for ${scriptName}`
        );
        const beforeCount = readWrapperSpawns().length;
        assert.equal((await postJson(app, testUrl, {})).status, 200, `test failed for ${scriptName}`);
        const afterSpawns = readWrapperSpawns();
        assert.equal(afterSpawns.length, beforeCount + 1, `expected exactly one spawn for ${scriptName}`);
        assert.equal(afterSpawns[afterSpawns.length - 1]!.includes('-p'), true, `expected -p arg for ${scriptName}`);
      }
    }

    // WB_DISABLE_LOCAL_CLI=1 spawns 0 processes even after approve
    process.env.WB_DISABLE_LOCAL_CLI = '1';
    const dis = mkStandalone();
    await postJson(dis.app, pathUrl, { action: 'approve', driverId: 'cli_claude', executablePath: wrapperBin, displayName: 'Blocked' }, ctrlHeaders);
    assert.notEqual((await postJson(dis.app, testUrl, { mode: 'cli_claude' })).status, 200);
    assert.equal(spawnCount(), 1);
    dis.relayBridge.close();
    relayBridge.close();
  } finally {
    if (prevDisable === undefined) delete process.env.WB_DISABLE_LOCAL_CLI;
    else process.env.WB_DISABLE_LOCAL_CLI = prevDisable;
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    db.close();
  }
});
