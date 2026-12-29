import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { createApiApp } from '../src/app.js';
import { startServer } from '../src/index.js';
import { openDatabase } from '../src/db/client.js';
import { SESSION_COOKIE_NAME } from '../src/auth/service.js';
import type { AuthEnv } from '../src/auth/middleware.js';

const synthPw = ['Synth', 'Owner', '2026', 'Ok'].join('-');
const postJson = (app: Hono<AuthEnv>, path: string, body: unknown) =>
  app.request(`http://127.0.0.1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const countUsers = (db: DatabaseSync) => Number((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n);
const login = (app: Hono<AuthEnv>, username: string, password: string) =>
  postJson(app, '/api/auth/login', { username, password });

test('AGENT-SETUP standalone: server-generated strong password, preferences, one-time return, login & full owner rights, no plaintext persistence/logs, 409 afterwards', async () => {
  const db = openDb();
  const { app } = createApiApp({ db, standaloneDesktop: true, edition: 'personal' });
  const captured: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  let createdBody: Record<string, any>;
  try {
    const res = await postJson(app, '/api/auth/bootstrap/agent-setup', {
      username: 'agent_owner', displayName: '机主本人', preferences: { enableNews: true, enableLearning: false },
    });
    assert.equal(res.status, 201);
    createdBody = (await res.json()) as Record<string, any>;
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.createdBy, 'agent');
  assert.equal(createdBody.username, 'agent_owner');
  assert.equal(createdBody.displayName, '机主本人');
  assert.equal(createdBody.passwordGenerated, true);
  assert.equal(typeof createdBody.initialPassword, 'string');
  assert.ok(createdBody.initialPassword.length >= 16);
  assert.equal(typeof createdBody.credentialsNote, 'string');
  assert.equal(createdBody.preferencesApplied.enableNews, true);
  assert.equal(createdBody.preferencesApplied.enableLearning, false);
  assert.equal(createdBody.user.role, 'super_admin');
  assert.equal(createdBody.user.moduleFlags.news, true);
  assert.equal('sessionId' in createdBody, false);
  const genPw = createdBody.initialPassword as string;
  assert.equal(captured.join('\n').includes(genPw), false, 'console output must not contain plaintext password');
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM audit_logs').all()).includes(genPw), false);
  assert.equal(JSON.stringify(db.prepare('SELECT password_hash FROM users').all()).includes(genPw), false);

  const loginRes = await login(app, 'agent_owner', genPw);
  assert.equal(loginRes.status, 200);
  const loginBody = (await loginRes.json()) as { csrfToken: string; user: { role: string } };
  assert.equal(loginBody.user.role, 'super_admin');
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  assert.ok(cookie.includes('='));
  const meRes = await app.request('http://127.0.0.1/api/auth/me', { headers: { cookie } });
  assert.equal(meRes.status, 200);
  assert.equal(((await meRes.json()) as any).actor.username, 'agent_owner');
  const taskRes = await app.request('http://127.0.0.1/api/actions/task.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': loginBody.csrfToken },
    body: JSON.stringify({ payload: { title: 'agent 初始化后首任务' } }),
  });
  assert.equal(taskRes.status, 200);

  const status = (await (await app.request('http://127.0.0.1/api/auth/bootstrap/status')).json()) as any;
  assert.deepEqual([status.needsBootstrap, status.state], [false, 'initialized']);
  const second = await postJson(app, '/api/auth/bootstrap/agent-setup', { username: 'hijacker', generatePassword: true });
  assert.equal(second.status, 409);
  assert.equal(((await second.json()) as any).code, 'already_initialized');
  assert.equal(countUsers(db), 1);
  assert.equal((await login(app, 'agent_owner', genPw)).status, 200);
  assert.equal((await postJson(app, '/api/auth/bootstrap', { username: 'manual_after', password: synthPw, confirmPassword: synthPw })).status, 409);
  db.close();
});

const openDb = () => openDatabase(':memory:', { initSchema: true });

test('AGENT-SETUP standalone: agent-specified password, weak password/bad username 400 without creating users, concurrent race only one winner', async () => {
  const db = openDb();
  const { app } = createApiApp({ db, standaloneDesktop: true, edition: 'personal' });
  assert.equal((await postJson(app, '/api/auth/bootstrap/agent-setup', { username: 'weakpw', password: '123' })).status, 400);
  assert.equal((await postJson(app, '/api/auth/bootstrap/agent-setup', { username: '   ' })).status, 400);
  assert.equal(countUsers(db), 0);

  const specified = await postJson(app, '/api/auth/bootstrap/agent-setup', { username: 'picked_owner', password: synthPw, preferences: { enableLearning: true } });
  assert.equal(specified.status, 201);
  const body = (await specified.json()) as any;
  assert.equal(body.passwordGenerated, false);
  assert.equal(body.user.moduleFlags.learning, true);
  assert.equal((await login(app, 'picked_owner', synthPw)).status, 200);
  db.close();

  const raceDb = openDb();
  const { app: raceApp } = createApiApp({ db: raceDb, standaloneDesktop: true, edition: 'personal' });
  const results = await Promise.all(['r1', 'r2', 'r3', 'r4'].map((u) => postJson(raceApp, '/api/auth/bootstrap/agent-setup', { username: u, generatePassword: true })));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409]);
  assert.equal(countUsers(raceDb), 1);
  raceDb.close();
});

test('AGENT-SETUP cloud: deployerCode or bootstrapTicket required (403 otherwise), code file deleted on success, ticket path & replay protection work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-agent-setup-cloud-'));
  const codePath = join(dir, 'bootstrap-deployer-code.txt');
  try {
    const db = openDb();
    const { app } = createApiApp({ db, standaloneDesktop: false, edition: 'personal', bootstrap: { instanceId: 'inst_agent_cloud', dataDir: dir, deployerCode: undefined, env: { ...process.env, WB_DEPLOYER_CODE: '', WB_DEPLOYER_CODE_FILE: '' } } });
    assert.equal(existsSync(codePath), true);
    const code = /^code=(.+)$/m.exec(readFileSync(codePath, 'utf8'))?.[1]?.trim() ?? '';
    assert.ok(code.startsWith('wbdep_'));

    assert.equal((await postJson(app, '/api/auth/bootstrap/agent-setup', { username: 'c_owner' })).status, 403);
    assert.equal((await postJson(app, '/api/auth/bootstrap/agent-setup', { username: 'c_owner', deployerCode: 'wrong-code' })).status, 403);
    assert.equal((await postJson(app, '/api/auth/bootstrap/agent-setup', { username: 'c_owner', bootstrapTicket: 'bkt_wrong.bad' })).status, 403);
    assert.equal(countUsers(db), 0);
    assert.equal(existsSync(codePath), true, 'failed attempts must not delete code file');

    const okRes = await postJson(app, '/api/auth/bootstrap/agent-setup', { username: 'c_owner', deployerCode: code, generatePassword: true });
    assert.equal(okRes.status, 201);
    const okBody = (await okRes.json()) as any;
    assert.equal(okBody.createdBy, 'agent');
    assert.equal(okBody.passwordGenerated, true);
    assert.ok(okBody.initialPassword.length >= 16);
    assert.equal(existsSync(codePath), false, 'deployer code file must be deleted after creation');
    assert.equal((await login(app, 'c_owner', okBody.initialPassword)).status, 200);
    assert.equal((await postJson(app, '/api/auth/bootstrap/agent-setup', { username: 'again', deployerCode: code })).status, 409);
    assert.equal(countUsers(db), 1);
    db.close();

    const db2 = openDb();
    const { app: app2 } = createApiApp({ db: db2, standaloneDesktop: false, edition: 'personal', bootstrap: { instanceId: 'inst_ticket', deployerCode: 'CODE-TICKET-1' } });
    const verify = await postJson(app2, '/api/auth/bootstrap/deployer-verify', { code: 'CODE-TICKET-1' });
    const { bootstrapTicket } = (await verify.json()) as any;
    const viaTicket = await postJson(app2, '/api/auth/bootstrap/agent-setup', { username: 'ticket_owner', bootstrapTicket, password: synthPw });
    assert.equal(viaTicket.status, 201);
    assert.equal(((await viaTicket.json()) as any).passwordGenerated, false);
    assert.equal((await login(app2, 'ticket_owner', synthPw)).status, 200);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type HttpResult = { status: number; text: string; setCookie: string | null };
type StartedInstance = ReturnType<typeof startServer>;

async function httpOnServer(
  base: string,
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; cookie?: string } = {},
): Promise<HttpResult> {
  const method = options.method ?? 'GET';
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { status: res.status, text: await res.text(), setCookie: res.headers.get('set-cookie') };
}

function jsonObject(res: HttpResult, expectedStatus: number): Record<string, unknown> {
  assert.equal(res.status, expectedStatus, 'unexpected HTTP status');
  const parsed: unknown = JSON.parse(res.text);
  assert.equal(Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed)), true, 'expected JSON object');
  return parsed as Record<string, unknown>;
}

function sessionCookiePair(setCookie: string | null): string {
  assert.equal(typeof setCookie, 'string', 'expected Set-Cookie header');
  const header = setCookie ?? '';
  const prefix = `${SESSION_COOKIE_NAME}=`;
  const start = header.indexOf(prefix);
  assert.ok(start >= 0, 'expected session cookie pair');
  return header.slice(start).split(';', 1)[0] ?? '';
}

function nestedRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function assertNoSecretText(label: string, text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    assert.ok(secret.length >= 8, 'synthetic secret sentinel must be non-trivial');
    assert.equal(text.includes(secret), false, label);
  }
}

function assertCleanInitializedResponse(res: HttpResult, secrets: readonly string[], label: string): Record<string, unknown> {
  assertNoSecretText(label, res.text, secrets);
  const body = jsonObject(res, 200);
  assert.equal('initialPassword' in body, false, 'initial password field must not be echoed');
  return body;
}

async function startListeningInstance(): Promise<StartedInstance> {
  const started = startServer();
  if (!started.server.listening) {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        started.server.off('listening', onListening);
        started.server.off('error', onError);
      };
      const onListening = () => { cleanup(); resolve(); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      started.server.once('listening', onListening);
      started.server.once('error', onError);
    });
  }
  return started;
}

async function withTempServerEnv<T>(dbPath: string, fn: () => Promise<T>): Promise<T> {
  const overrides: Record<string, string | undefined> = {
    WB_HOST: '127.0.0.1',
    WB_PORT: '0',
    WB_DB_PATH: dbPath,
    WB_EDITION: 'personal',
    WB_STANDALONE_DESKTOP: '0',
    WB_NEWS_DELIVERY: 'disabled',
    WB_DISABLE_PATROL: '1',
    WB_ENABLE_EXTERNAL_JOBS: '0',
    WB_DEPLOYER_CODE: undefined,
    WB_DEPLOYER_CODE_FILE: undefined,
    WB_DEPLOYER_CODE_TTL_MS: undefined,
    WB_BOOTSTRAP_TICKET_TTL_MS: undefined,
    WB_INSTANCE_ID: undefined,
    WB_INIT_ADMIN_USER: undefined,
    WB_INIT_ADMIN_PASSWORD_FILE: undefined,
    WB_INIT_ADMIN_PASSWORD: undefined,
  };
  const previous = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  }
}

function captureConsoleOutput(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const sink = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  console.log = sink;
  console.info = sink;
  console.warn = sink;
  console.error = sink;
  return {
    lines,
    restore() {
      console.log = original.log;
      console.info = original.info;
      console.warn = original.warn;
      console.error = original.error;
    },
  };
}

test('AGENT-SETUP cloud file SQLite restart: one-time initial password delivery, initialized status & login after restart, no later echo or plaintext logs', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-agent-restart-cloud-'));
  const dataDir = join(dir, 'nested', 'data');
  const dbPath = join(dataDir, 'workbench.sqlite');
  const codePath = join(dataDir, 'bootstrap-deployer-code.txt');
  const username = 'cloud_auto_owner';
  const capture = captureConsoleOutput();
  let initialPassword = '';
  let deployerCode = '';

  try {
    await withTempServerEnv(dbPath, async () => {
      let started: StartedInstance | null = null;
      try {
        started = await startListeningInstance();
        let base = `http://127.0.0.1:${started.port}`;
        assert.equal(existsSync(dbPath), true, 'expected temporary file SQLite database');
        assert.equal(countUsers(started.db), 0);
        assert.equal(existsSync(codePath), true);
        if (process.platform !== 'win32') assert.equal(statSync(codePath).mode & 0o777, 0o600);

        const codeFileText = readFileSync(codePath, 'utf8');
        deployerCode = /^code=(.+)$/m.exec(codeFileText)?.[1]?.trim() ?? '';
        assert.ok(deployerCode.length >= 8);

        const preStatusRes = await httpOnServer(base, '/api/auth/bootstrap-status');
        assertNoSecretText('pre-init status must not leak deployer code', preStatusRes.text, [deployerCode]);
        const preStatus = jsonObject(preStatusRes, 200);
        assert.deepEqual(
          [preStatus.needsBootstrap, preStatus.state, preStatus.mode, preStatus.deployerVerificationRequired],
          [true, 'needs_bootstrap', 'cloud', true],
        );

        const createRes = await httpOnServer(base, '/api/auth/bootstrap/agent-setup', {
          method: 'POST',
          body: { username, generatePassword: true, deployerCode },
        });
        const created = jsonObject(createRes, 201);
        assert.equal(created.ok, true);
        assert.equal(created.createdBy, 'agent');
        assert.equal(created.passwordGenerated, true);
        assert.equal(typeof created.initialPassword, 'string');
        assert.equal(typeof created.credentialsNote, 'string');
        initialPassword = created.initialPassword as string;
        assert.ok(initialPassword.length >= 16);
        assert.equal('sessionId' in created, false);
        assert.equal(nestedRecord(created.user).role, 'super_admin');
        assert.equal(existsSync(codePath), false, 'deployer code file removed after setup');

        const secretValues = [initialPassword, deployerCode];
        assertCleanInitializedResponse(await httpOnServer(base, '/api/auth/bootstrap-status'), secretValues, 'status must not echo secrets');
        assertCleanInitializedResponse(await httpOnServer(base, '/health'), secretValues, 'health must not echo secrets');

        const loginBefore = await httpOnServer(base, '/api/auth/login', {
          method: 'POST',
          body: { username, password: initialPassword },
        });
        const loginBeforeBody = assertCleanInitializedResponse(loginBefore, secretValues, 'login response must not echo initial password');
        assert.equal(loginBeforeBody.ok, true);
        const cookieBefore = sessionCookiePair(loginBefore.setCookie);
        const meBefore = assertCleanInitializedResponse(
          await httpOnServer(base, '/api/auth/me', { cookie: cookieBefore }),
          secretValues,
          'me response must not echo initial password',
        );
        assert.equal(nestedRecord(meBefore.actor).username === username, true);
        assertCleanInitializedResponse(await httpOnServer(base, '/api/bootstrap', { cookie: cookieBefore }), secretValues, 'boot payload must not echo initial password');

        const repeatAgent = await httpOnServer(base, '/api/auth/bootstrap/agent-setup', {
          method: 'POST',
          body: { username: 'second_agent', generatePassword: true, deployerCode },
        });
        assert.equal(jsonObject(repeatAgent, 409).code, 'already_initialized');
        assertNoSecretText('repeat agent-setup must not echo secrets', repeatAgent.text, secretValues);

        assert.equal(countUsers(started.db), 1);
        const storedRows = JSON.stringify({
          users: started.db.prepare('SELECT * FROM users').all(),
          audits: started.db.prepare('SELECT * FROM audit_logs').all(),
        });
        assertNoSecretText('database rows must not persist initial password plaintext', storedRows, [initialPassword]);

        await started.shutdown();
        started = null;
        started = await startListeningInstance();
        base = `http://127.0.0.1:${started.port}`;
        assert.equal(countUsers(started.db), 1, 'restart must not auto-create a second account');
        assert.equal(existsSync(codePath), false);

        const statusAfter = assertCleanInitializedResponse(
          await httpOnServer(base, '/api/auth/bootstrap-status'),
          secretValues,
          'status after restart must not echo secrets',
        );
        assert.deepEqual(
          [statusAfter.needsBootstrap, statusAfter.state, statusAfter.mode, statusAfter.deployerVerificationRequired],
          [false, 'initialized', 'cloud', false],
        );

        const loginAfter = await httpOnServer(base, '/api/auth/login', {
          method: 'POST',
          body: { username, password: initialPassword },
        });
        assert.equal(loginAfter.setCookie !== null, true);
        assertCleanInitializedResponse(loginAfter, secretValues, 'login after restart must not echo initial password');
        const cookieAfter = sessionCookiePair(loginAfter.setCookie);
        assertCleanInitializedResponse(
          await httpOnServer(base, '/api/auth/me', { cookie: cookieAfter }),
          secretValues,
          'me after restart must not echo initial password',
        );

        const repeatAfterRestart = await httpOnServer(base, '/api/auth/bootstrap/agent-setup', {
          method: 'POST',
          body: { username: 'second_after_restart', generatePassword: true },
        });
        assert.equal(jsonObject(repeatAfterRestart, 409).code, 'already_initialized');
        assertNoSecretText('post-restart repeat must not echo secrets', repeatAfterRestart.text, secretValues);
        assert.equal(countUsers(started.db), 1);
      } finally {
        if (started) await started.shutdown();
      }
    });
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }

  const allLogs = capture.lines.join('\n');
  assert.equal(allLogs.includes(codePath), true, 'cloud startup should log deployer code file path');
  assertNoSecretText('cloud logs must not contain deployer code or generated initial password plaintext', allLogs, [initialPassword, deployerCode]);
});

test('Manual owner entry cloud file SQLite: deployer-verify ticket -> manual create (no password echo) -> restart login, initialized status, clean logs', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-agent-manual-cloud-'));
  const dbPath = join(dir, 'manual.sqlite');
  const codePath = join(dir, 'bootstrap-deployer-code.txt');
  const username = 'manual_cloud_owner';
  const manualPassword = randomBytes(18).toString('base64url');
  const capture = captureConsoleOutput();
  let deployerCode = '';
  let bootstrapTicket = '';

  try {
    await withTempServerEnv(dbPath, async () => {
      let started: StartedInstance | null = null;
      try {
        started = await startListeningInstance();
        let base = `http://127.0.0.1:${started.port}`;
        deployerCode = /^code=(.+)$/m.exec(readFileSync(codePath, 'utf8'))?.[1]?.trim() ?? '';
        assert.ok(deployerCode.length >= 8);

        const verifyRes = await httpOnServer(base, '/api/auth/bootstrap/deployer-verify', {
          method: 'POST',
          body: { code: deployerCode },
        });
        assertNoSecretText('deployer verify response must not echo code plaintext', verifyRes.text, [deployerCode]);
        const verifyBody = jsonObject(verifyRes, 200);
        assert.equal(verifyBody.ok, true);
        bootstrapTicket = typeof verifyBody.bootstrapTicket === 'string' ? verifyBody.bootstrapTicket : '';
        assert.ok(bootstrapTicket.length >= 16);

        const createRes = await httpOnServer(base, '/api/auth/bootstrap', {
          method: 'POST',
          body: {
            username,
            displayName: '合成手动机主',
            password: manualPassword,
            confirmPassword: manualPassword,
            bootstrapTicket,
            via: 'manual',
          },
        });
        assertNoSecretText('manual create response must not echo password plaintext', createRes.text, [manualPassword, deployerCode]);
        const created = jsonObject(createRes, 201);
        assert.equal(created.ok, true);
        assert.equal('initialPassword' in created, false);
        assert.equal(nestedRecord(created.user).role, 'super_admin');
        assert.equal(existsSync(codePath), false);

        await started.shutdown();
        started = null;
        started = await startListeningInstance();
        base = `http://127.0.0.1:${started.port}`;
        assert.equal(countUsers(started.db), 1);
        assert.equal(existsSync(codePath), false);

        const secretValues = [manualPassword, deployerCode, bootstrapTicket];
        const statusRes = await httpOnServer(base, '/api/auth/bootstrap-status');
        const status = assertCleanInitializedResponse(statusRes, secretValues, 'manual status after restart must not echo secrets');
        assert.deepEqual([status.needsBootstrap, status.state, status.deployerVerificationRequired], [false, 'initialized', false]);

        const loginRes = await httpOnServer(base, '/api/auth/login', {
          method: 'POST',
          body: { username, password: manualPassword },
        });
        assertCleanInitializedResponse(loginRes, secretValues, 'manual login after restart must not echo password');
        const cookie = sessionCookiePair(loginRes.setCookie);
        assertCleanInitializedResponse(
          await httpOnServer(base, '/api/auth/me', { cookie }),
          secretValues,
          'manual me after restart must not echo password',
        );
      } finally {
        if (started) await started.shutdown();
      }
    });
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }

  assertNoSecretText(
    'cloud manual flow logs must not contain deployer code, ticket, or password plaintext',
    capture.lines.join('\n'),
    [manualPassword, deployerCode, bootstrapTicket],
  );
});

test('Legacy startup seed (WB_INIT_ADMIN_USER) on temp SQLite: 0600 init-admin.txt delivery, restart login, safe to remove file without re-seed or log leak', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-agent-legacy-seed-'));
  const dbPath = join(dir, 'seed.sqlite');
  const initPath = join(dir, 'init-admin.txt');
  const codePath = join(dir, 'bootstrap-deployer-code.txt');
  const username = 'legacy_seed_owner';
  const capture = captureConsoleOutput();
  let legacyPassword = '';

  try {
    await withTempServerEnv(dbPath, async () => {
      process.env.WB_INIT_ADMIN_USER = username;
      let started: StartedInstance | null = null;
      try {
        started = await startListeningInstance();
        let base = `http://127.0.0.1:${started.port}`;
        assert.equal(countUsers(started.db), 1);
        assert.equal(existsSync(initPath), true);
        assert.equal(existsSync(codePath), false, 'legacy seed skips deployer code file');
        if (process.platform !== 'win32') assert.equal(statSync(initPath).mode & 0o777, 0o600);

        legacyPassword = /^password=(.+)$/m.exec(readFileSync(initPath, 'utf8'))?.[1]?.trim() ?? '';
        assert.ok(legacyPassword.length >= 8);

        const status = jsonObject(await httpOnServer(base, '/api/auth/bootstrap-status'), 200);
        assert.deepEqual([status.needsBootstrap, status.state], [false, 'initialized']);
        assertNoSecretText('seed file plaintext must not appear in status', JSON.stringify(status), [legacyPassword]);

        const loginBefore = await httpOnServer(base, '/api/auth/login', {
          method: 'POST',
          body: { username, password: legacyPassword },
        });
        assert.equal(jsonObject(loginBefore, 200).ok, true);
        assertNoSecretText('login response must not echo seeded initial password', loginBefore.text, [legacyPassword]);

        const storedUsers = JSON.stringify(started.db.prepare('SELECT * FROM users').all());
        assertNoSecretText('users table must store only password hash', storedUsers, [legacyPassword]);

        rmSync(initPath);
        await started.shutdown();
        started = null;
        started = await startListeningInstance();
        base = `http://127.0.0.1:${started.port}`;
        assert.equal(existsSync(initPath), false, 'removing seed file must not re-seed password on restart');
        assert.equal(countUsers(started.db), 1);

        const restartStatus = jsonObject(await httpOnServer(base, '/api/auth/bootstrap-status'), 200);
        assert.deepEqual([restartStatus.needsBootstrap, restartStatus.state], [false, 'initialized']);
        const loginAfter = await httpOnServer(base, '/api/auth/login', {
          method: 'POST',
          body: { username, password: legacyPassword },
        });
        assert.equal(jsonObject(loginAfter, 200).ok, true);
        assertNoSecretText('restart login must not echo seeded initial password', loginAfter.text, [legacyPassword]);
      } finally {
        if (started) await started.shutdown();
      }
    });
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }

  assertNoSecretText('legacy seed logs must not contain initial password plaintext', capture.lines.join('\n'), [legacyPassword]);
});
