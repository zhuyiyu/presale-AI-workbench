import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { createApiApp } from '../src/app.js';
import { openDatabase } from '../src/db/client.js';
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
