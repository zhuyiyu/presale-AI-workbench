import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createApiApp } from '../src/app.js';
import { startServer } from '../src/index.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
const V3_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const authHeaders = (token: string): Record<string, string> => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });
type Row = Record<string, unknown>;
type InboxItem = { id: string; summaryZh: string; payload: Row };
const asRows = (v: unknown) => v as Array<Row>;
const sub = (v: unknown, key: string) => (v as Row)[key] as Row;
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') { srv.close(); reject(new Error('no free port')); return; }
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}
function nodeHttpJson(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, agent?: http.Agent): Promise<{ status: number; body: Row; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, method, path, agent,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.byteLength) } : {}), ...headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: Row;
        try { parsed = JSON.parse(text) as Row; } catch { parsed = { raw: text }; }
        resolve({ status: res.statusCode ?? 0, body: parsed, text });
      });
    });
    req.setTimeout(20_000, () => req.destroy(new Error('nodeHttpJson timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout waiting ${label}`)), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}
const IS_WIN = process.platform === 'win32';
function gracefulChildStopSignal(child: ChildProcess): void {
  // Windows kill('SIGTERM') force-terminates; send the same graceful shutdown request over IPC.
  if (IS_WIN) { if (child.connected && typeof child.send === 'function') child.send('shutdown', () => {}); }
  else child.kill('SIGTERM');
}

test('P1-1 (AC-AI-INBOX-02.001/.004): inbox.update custom summaryZh survives GET /api/inbox and refresh', async (t) => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'p1-inbox-owner', password: randomBytes(9).toString('hex'), role: 'super_admin' });
  const tok = createUserApiToken(db, { userId: owner.id, name: 'inbox-p1', scopes: ['full'], allowDirectWrite: true });
  const api1 = createApiApp({ db });
  let api2: ReturnType<typeof createApiApp> | null = null;
  t.after(() => { api1.relayBridge.close(); api2?.relayBridge.close(); db.close(); });
  const call = async (app: typeof api1.app, method: string, path: string, body?: unknown) => {
    const res = await app.request(`http://127.0.0.1${path}`, { method, headers: authHeaders(tok.plainToken), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as Row };
  };
  const postAction = (app: typeof api1.app, name: string, payload: Row) => call(app, 'POST', `/api/actions/${name}`, { via: 'web', payload });
  const taskId = sub(sub((await postAction(api1.app, 'task.create', { title: '原始任务标题' })).body, 'data'), 'task').id as string;
  const prop = await postAction(api1.app, 'inbox.propose', { targetAction: 'task.update', payload: { id: taskId, title: '编辑前标题' }, summaryZh: '原始摘要文本' });
  const id = sub(sub(prop.body, 'data'), 'suggestion').id as string;
  const controlProp = await postAction(api1.app, 'inbox.propose', { targetAction: 'task.create', payload: { title: '对照组未编辑建议' }, summaryZh: '对照组原始摘要' });
  const controlId = sub(sub(controlProp.body, 'data'), 'suggestion').id as string;
  const findItem = async (app: typeof api1.app): Promise<InboxItem | undefined> => {
    const list = await call(app, 'GET', '/api/inbox');
    assert.equal(list.status, 200);
    return (list.body.items as InboxItem[]).find((i) => i.id === id);
  };

  // Field-only edit without summaryZh keeps original auto-summary refresh behavior.
  assert.equal((await postAction(api1.app, 'inbox.update', { id, payload: { id: taskId, title: '编辑后字段新值ABC', priority: '高' } })).status, 200);
  const afterFieldOnly = await findItem(api1.app);
  assert.equal(afterFieldOnly?.payload.title, '编辑后字段新值ABC');
  assert.ok(String(afterFieldOnly?.summaryZh).includes('编辑后字段新值ABC'));

  // AC-AI-INBOX-02.001: summary-only custom edit is preserved on read.
  assert.equal((await postAction(api1.app, 'inbox.update', { id, summaryZh: '简短中文摘要' })).status, 200);
  assert.equal((db.prepare('SELECT summary_zh FROM inbox_suggestions WHERE id = ?').get(id) as Row).summary_zh, '简短中文摘要');
  const afterSummaryOnly = await findItem(api1.app);
  assert.equal(afterSummaryOnly?.summaryZh, '简短中文摘要');
  assert.equal(afterSummaryOnly?.payload.title, '编辑后字段新值ABC');

  // AC-AI-INBOX-02.004: fields + summary edited together survive re-read / page refresh.
  assert.equal((await postAction(api1.app, 'inbox.update', { id, payload: { id: taskId, title: '同时改字段最终值XYZ', priority: '低' }, summaryZh: '人工同时修改摘要保留' })).status, 200);
  const refreshed = await findItem(api1.app);
  assert.equal(refreshed?.summaryZh, '人工同时修改摘要保留');
  assert.equal(refreshed?.payload.title, '同时改字段最终值XYZ');
  assert.equal(refreshed?.payload.priority, '低');
  const boot = await call(api1.app, 'GET', '/api/bootstrap');
  assert.equal(boot.status, 200);
  assert.equal(asRows(boot.body.inbox).find((i) => i.id === id)?.summaryZh, '人工同时修改摘要保留');
  api2 = createApiApp({ db });
  assert.equal((await findItem(api2.app))?.summaryZh, '人工同时修改摘要保留');
  assert.equal(asRows((await call(api1.app, 'GET', '/api/inbox')).body.items).find((i) => i.id === controlId)?.summaryZh, '对照组原始摘要');
});

test('P1-2 (ADMIN-01.003): WB_EDITION=enterprise member aiPolicy.dailyLimit=1 enforced with 429 before upstream model', { timeout: 30_000 }, async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-p1-quota-'));
  const port = await getFreePort();
  const relayToken = `rel_${randomBytes(16).toString('hex')}`;
  const envKeys = ['WB_EDITION', 'WB_HOST', 'WB_PORT', 'WB_DB_PATH', 'WB_RELAY_PORT', 'WB_RELAY_AGENT_TOKEN', 'WB_DISABLE_PATROL', 'WB_NEWS_DELIVERY'] as const;
  const savedEnv = new Map(envKeys.map((k) => [k, process.env[k]]));
  const savedExitCode = process.exitCode;
  let started: ReturnType<typeof startServer> | null = null;
  let workerRunning = true;
  let workerLoop: Promise<void> | null = null;
  try {
    Object.assign(process.env, { WB_EDITION: 'enterprise', WB_HOST: '127.0.0.1', WB_PORT: String(port), WB_DB_PATH: join(tmpDir, 'enterprise.sqlite'), WB_RELAY_AGENT_TOKEN: relayToken, WB_DISABLE_PATROL: '1', WB_NEWS_DELIVERY: 'disabled' });
    delete process.env.WB_RELAY_PORT;
    started = startServer();
    const api = started;
    const baseUrl = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${baseUrl}/health`)).ok) break; } catch { /* wait */ }
      await sleep(50);
    }
    const admin = createUser(api.db, { username: 'quota_admin', password: randomBytes(9).toString('hex'), role: 'super_admin' });
    const member = createUser(api.db, { username: 'quota_member', password: randomBytes(9).toString('hex'), role: 'member' });
    const adminTok = createUserApiToken(api.db, { userId: admin.id, name: 'admin-full', scopes: ['full'], allowDirectWrite: true }).plainToken;
    const memberTok = createUserApiToken(api.db, { userId: member.id, name: 'member-full', scopes: ['full'], allowDirectWrite: true }).plainToken;
    const postJson = async (path: string, token: string, body: Row) => {
      const r = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: authHeaders(token), body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as Row };
    };
    const setPolicy = await postJson('/api/actions/admin.user.set_policy', adminTok, { via: 'web', payload: { userId: member.id, aiPolicy: { dailyLimit: 1, chat: true } } });
    assert.equal(setPolicy.status, 200, JSON.stringify(setPolicy.body));
    let modelCalls = 0;
    const instanceId = 'inst_quota_loop_001';
    const workerHeaders = { authorization: `Bearer ${relayToken}`, 'x-wb-instance': instanceId, 'content-type': 'application/json' };
    assert.equal((await fetch(`${baseUrl}/api/relay/catalog`, { method: 'POST', headers: workerHeaders,
      body: JSON.stringify({ defaultModel: 'mock/quota-model', models: [{ id: 'mock/quota-model', label: 'Quota Model' }], agent: { name: '回环配额助手', driver: 'loopback-quota', protocolVersion: '1.1', instanceId, capabilities: { memory: false, hostDocs: false, structuredOutput: false } } }),
    })).status, 200);
    workerLoop = (async () => {
      while (workerRunning) {
        try {
          const tr = await fetch(`${baseUrl}/api/relay/take?waitMs=200`, { method: 'POST', headers: workerHeaders });
          if (!workerRunning) break;
          if (tr.status !== 200) { await sleep(25); continue; }
          const task = (await tr.json()) as { id?: string; session?: string };
          if (!task.id || !task.session) continue;
          modelCalls += 1;
          await fetch(`${baseUrl}/api/relay/reply`, { method: 'POST', headers: workerHeaders, body: JSON.stringify({ id: task.id, session: task.session, text: 'QUOTA_REPLY_OK' }) });
        } catch { if (workerRunning) await sleep(30); }
      }
    })();
    const chat = () => postJson('/api/ai/chat', memberTok, { scopeId: 'global', message: '配额测试提问' });
    const first = await withTimeout(chat(), 15_000, 'first member chat');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.ok(String(first.body.reply).includes('QUOTA_REPLY_OK'));
    const callsAfterFirst = modelCalls;
    assert.ok(callsAfterFirst >= 1, 'first chat must reach upstream model');
    const second = await withTimeout(chat(), 10_000, 'second member chat');
    const third = await withTimeout(chat(), 10_000, 'third member chat');
    assert.equal(second.status, 429, JSON.stringify(second.body));
    assert.equal(second.body.code, 'quota_exceeded');
    assert.ok(String(second.body.error).trim().length > 0, '429 must include clear quota message');
    assert.equal(third.status, 429, JSON.stringify(third.body));
    assert.equal(third.body.code, 'quota_exceeded');
    assert.equal(modelCalls, callsAfterFirst, 'blocked chats must not invoke upstream model');
    // Super admin (dailyLimit=0) unaffected; dailyLimit<=0 lifts member cap.
    assert.equal((await postJson('/api/ai/chat', adminTok, { scopeId: 'global', message: '管理员提问' })).status, 200);
    assert.equal((await postJson('/api/actions/admin.user.set_policy', adminTok, { via: 'web', payload: { userId: member.id, aiPolicy: { dailyLimit: 0 } } })).status, 200);
    assert.equal((await withTimeout(chat(), 10_000, 'member chat after dailyLimit=0')).status, 200);
  } finally {
    workerRunning = false;
    if (workerLoop) await Promise.race([workerLoop, sleep(1_000)]);
    if (started) await started.shutdown();
    for (const k of envKeys) { const v = savedEnv.get(k); if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    process.exitCode = savedExitCode;
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('P1-3 (BACKUP-02.001): draining rejects new business & task pull but delivers in-flight AI reply cleanly on SIGTERM', { timeout: 40_000 }, async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-p1-drain-'));
  const port = await getFreePort();
  const dbPath = join(tmpDir, 'drain.sqlite');
  const relayToken = `rel_${randomBytes(16).toString('hex')}`;
  const seedDb = openDatabase(dbPath, { initSchema: true });
  const owner = createUser(seedDb, { username: 'drain_owner', password: randomBytes(9).toString('hex'), role: 'super_admin' });
  const tok = createUserApiToken(seedDb, { userId: owner.id, name: 'drain-full', scopes: ['full'], allowDirectWrite: true });
  seedDb.close();
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env, WB_HOST: '127.0.0.1', WB_PORT: String(port), WB_DB_PATH: dbPath, WB_RELAY_AGENT_TOKEN: relayToken,
    WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1', WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1', WB_OUTBOUND_ALLOWED_HOSTS: '127.0.0.1,localhost',
  };
  delete childEnv.WB_RELAY_PORT;
  delete childEnv.WB_STANDALONE_DESKTOP;
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/index.ts'], { cwd: V3_ROOT, env: childEnv, stdio: IS_WIN ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });
  const baseUrl = `http://127.0.0.1:${port}`;
  const workerAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const bizAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  let workerRunning = true;
  let sigSent = false;
  let taskTakenCount = 0;
  let markTaken!: () => void;
  let markReplyDone!: () => void;
  const takenP = new Promise<void>((r) => { markTaken = r; });
  const replyDoneP = new Promise<void>((r) => { markReplyDone = r; });
  const replyAttempts: Array<{ status: number; body: Row }> = [];
  const takeAfterSig: number[] = [];
  const replyText = `DRAIN_REPLY_OK_${randomBytes(4).toString('hex')}`;
  const workerHeaders = { authorization: `Bearer ${relayToken}`, 'x-wb-instance': 'inst_drain_loop_00001' };
  const takeLoop = (async () => {
    while (workerRunning) {
      try {
        const r = await nodeHttpJson(port, 'POST', '/api/relay/take?waitMs=300', {}, workerHeaders, workerAgent);
        if (!workerRunning) break;
        if (sigSent) takeAfterSig.push(r.status);
        if (r.status === 200 && typeof r.body.id === 'string' && typeof r.body.session === 'string') {
          const task = { id: r.body.id, session: r.body.session };
          taskTakenCount += 1;
          markTaken();
          void (async () => {
            await sleep(800);
            try {
              const rr = await nodeHttpJson(port, 'POST', '/api/relay/reply', { ...task, text: replyText }, workerHeaders, workerAgent);
              replyAttempts.push({ status: rr.status, body: rr.body });
            } catch (err) { replyAttempts.push({ status: -1, body: { error: String(err) } }); } finally { markReplyDone(); }
          })();
        } else await sleep(30);
      } catch { if (workerRunning) await sleep(40); }
    }
  })();
  try {
    await withTimeout((async () => {
      for (let i = 0; i < 200; i++) {
        try { if ((await fetch(`${baseUrl}/health`)).ok) return; } catch { /* retry */ }
        await sleep(100);
      }
      throw new Error(`server never became healthy\n${stderr}`);
    })(), 25_000, 'child /health');
    const cat = await nodeHttpJson(port, 'POST', '/api/relay/catalog', {
      defaultModel: 'mock/drain-model', models: [{ id: 'mock/drain-model', label: 'Drain Model' }],
      agent: { name: '回环排空助手', driver: 'loopback-drain', protocolVersion: '1.1', instanceId: 'inst_drain_loop_00001', capabilities: { memory: false, hostDocs: false, structuredOutput: false } },
    }, workerHeaders, workerAgent);
    assert.equal(cat.status, 200, cat.text);
    const chatOutcomeP = (async (): Promise<{ status: number; json: Row }> => {
      try {
        const r = await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: authHeaders(tok.plainToken), body: JSON.stringify({ scopeId: 'global', message: '在途排水提问' }) });
        return { status: r.status, json: (await r.json()) as Row };
      } catch (err) { return { status: 0, json: { error: String(err) } }; }
    })();
    await withTimeout(takenP, 10_000, 'worker take in-flight task');
    await sleep(150);
    sigSent = true;
    gracefulChildStopSignal(child);
    await sleep(120);
    // New business requests during drain must be rejected (503 server_draining or closed listener, never 2xx).
    for (const [method, path] of [['GET', '/api/projects'], ['POST', '/api/ai/chat']] as const) {
      try {
        const nr = await nodeHttpJson(port, method, path, method === 'POST' ? { scopeId: 'global', message: '关停后新提问' } : undefined, authHeaders(tok.plainToken), bizAgent);
        assert.equal(nr.status, 503, `${method} ${path} expected 503 during drain, got ${nr.status}`);
        assert.equal(nr.body.code, 'server_draining');
      } catch { /* listener closed to brand-new TCP connections is also rejected */ }
    }
    await withTimeout(replyDoneP, 8_000, 'delayed worker reply delivery');
    assert.equal(replyAttempts.length, 1, JSON.stringify(replyAttempts));
    assert.equal(replyAttempts[0]?.status, 200, `worker /reply blocked: ${JSON.stringify(replyAttempts)}`);
    const chatRes = await withTimeout(chatOutcomeP, 5_000, 'in-flight chat response');
    assert.equal(chatRes.status, 200, JSON.stringify(chatRes.json));
    assert.equal(chatRes.json.ok, true);
    assert.ok(String(chatRes.json.reply).includes(replyText), `unexpected reply: ${JSON.stringify(chatRes.json)}`);
    const exitRes = await withTimeout(exitPromise, 10_000, 'clean child exit after drain');
    assert.equal(exitRes.code, 0, `child exit=${JSON.stringify(exitRes)}\n${stderr}`);
    assert.equal(taskTakenCount, 1, 'no new task should be pulled during drain');
    assert.ok(takeAfterSig.every((s) => s === 503 || s === 204), `unexpected /take statuses during drain: ${takeAfterSig.join(',')}`);
  } finally {
    workerRunning = false;
    await Promise.race([takeLoop, sleep(1_000)]);
    workerAgent.destroy();
    bizAgent.destroy();
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await Promise.race([exitPromise, sleep(2_000)]); }
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // Deterministic drain-gate checks on app instance (exact 503 server_draining codes; reply passes).
  const db = openDatabase(':memory:', { initSchema: true });
  const gateOwner = createUser(db, { username: 'drain-gate-owner', password: randomBytes(9).toString('hex'), role: 'super_admin' });
  const gateTok = createUserApiToken(db, { userId: gateOwner.id, name: 'drain-gate', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const gateRelayToken = `rel_${randomBytes(12).toString('hex')}`;
  const api = createApiApp({ db, relayAgentToken: gateRelayToken });
  t.after(() => { api.relayBridge.close(); db.close(); });
  api.setDraining(true);
  const cases: Array<[string, string, Record<string, string>, unknown]> = [
    ['POST', '/api/ai/chat', authHeaders(gateTok), { scopeId: 'global', message: '新提问' }],
    ['POST', '/api/ai/jobs', authHeaders(gateTok), { scopeId: 'global', message: '新任务' }],
    ['GET', '/api/projects', { authorization: `Bearer ${gateTok}` }, undefined],
    ['POST', '/api/relay/take', { authorization: `Bearer ${gateRelayToken}` }, {}],
  ];
  for (const [method, path, headers, body] of cases) {
    const res = await api.app.request(`http://127.0.0.1${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    assert.equal(res.status, 503, `${method} ${path} should be 503`);
    assert.equal(((await res.json()) as Row).code, 'server_draining');
  }
  const replyPass = await api.app.request('http://127.0.0.1/api/relay/reply', { method: 'POST', headers: authHeaders(gateRelayToken), body: JSON.stringify({ id: 'missing-task', session: '0'.repeat(64), text: 'late reply' }) });
  assert.equal(replyPass.status, 404);
  assert.notEqual(((await replyPass.json()) as Row).code, 'server_draining');
});

test('P1-2b (ADMIN-01.003): concurrent sync chats respect dailyLimit=1 and upstream failure releases reservation', { timeout: 30_000 }, async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-p1-quota-conc-'));
  const port = await getFreePort();
  const relayToken = `rel_${randomBytes(16).toString('hex')}`;
  const envKeys = ['WB_HOST', 'WB_PORT', 'WB_DB_PATH', 'WB_EDITION', 'WB_RELAY_AGENT_TOKEN', 'WB_RELAY_PORT', 'WB_STANDALONE_DESKTOP', 'WB_NEWS_DELIVERY', 'WB_DISABLE_PATROL', 'WB_ALLOW_INSECURE_LOOPBACK_HTTP', 'WB_OUTBOUND_ALLOWED_HOSTS'] as const;
  const savedEnv = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]));
  const savedExitCode = process.exitCode;
  let started: ReturnType<typeof startServer> | null = null;
  let workerRunning = true, workerLoop: Promise<void> | null = null;
  try {
    Object.assign(process.env, {
      WB_HOST: '127.0.0.1', WB_PORT: String(port), WB_DB_PATH: join(tmpDir, 'quota-conc.sqlite'), WB_EDITION: 'enterprise', WB_RELAY_AGENT_TOKEN: relayToken,
      WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1', WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1', WB_OUTBOUND_ALLOWED_HOSTS: '127.0.0.1,localhost',
    });
    delete process.env.WB_RELAY_PORT; delete process.env.WB_STANDALONE_DESKTOP;
    started = startServer();
    const admin = createUser(started.db, { username: 'quota_c_admin', password: randomBytes(9).toString('hex'), role: 'super_admin' });
    const memberA = createUser(started.db, { username: 'quota_c_mem_a', password: randomBytes(9).toString('hex'), role: 'member' });
    const memberB = createUser(started.db, { username: 'quota_c_mem_b', password: randomBytes(9).toString('hex'), role: 'member' });
    const adminTok = createUserApiToken(started.db, { userId: admin.id, name: 'qa', scopes: ['full'], allowDirectWrite: true }).plainToken;
    const memATok = createUserApiToken(started.db, { userId: memberA.id, name: 'qma', scopes: ['full'], allowDirectWrite: true }).plainToken;
    const memBTok = createUserApiToken(started.db, { userId: memberB.id, name: 'qmb', scopes: ['full'], allowDirectWrite: true }).plainToken;
    const baseUrl = `http://127.0.0.1:${port}`;
    const postJson = async (path: string, token: string, body: unknown) => {
      const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: authHeaders(token), body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as Row };
    };
    await withTimeout((async () => {
      for (let i = 0; i < 80; i++) { try { if ((await fetch(`${baseUrl}/health`)).ok) return; } catch { /* retry */ } await sleep(50); }
      throw new Error('server never became healthy');
    })(), 10_000, 'health');
    for (const uid of [memberA.id, memberB.id])
      assert.equal((await postJson('/api/actions/admin.user.set_policy', adminTok, { via: 'web', payload: { userId: uid, aiPolicy: { dailyLimit: 1 } } })).status, 200);
    const projRes = await postJson('/api/actions/project.create', memATok, { via: 'web', payload: { name: '并发配额项目' } });
    assert.equal(projRes.status, 200, JSON.stringify(projRes.body));
    const projectId = sub(sub(projRes.body, 'data'), 'project').id as string;
    let modelCalls = 0, failNextCall = false;
    const instanceId = 'inst_quota_conc_001';
    const workerHeaders = { authorization: `Bearer ${relayToken}`, 'x-wb-instance': instanceId, 'content-type': 'application/json' };
    assert.equal((await fetch(`${baseUrl}/api/relay/catalog`, { method: 'POST', headers: workerHeaders,
      body: JSON.stringify({ defaultModel: 'mock/quota-model', models: [{ id: 'mock/quota-model', label: 'Quota Model' }], agent: { name: '并发配额助手', driver: 'loopback-quota', protocolVersion: '1.1', instanceId, capabilities: { memory: false, hostDocs: false, structuredOutput: false } } }),
    })).status, 200);
    workerLoop = (async () => {
      while (workerRunning) {
        try {
          const tr = await fetch(`${baseUrl}/api/relay/take?waitMs=200`, { method: 'POST', headers: workerHeaders });
          if (!workerRunning) break;
          if (tr.status !== 200) { await sleep(20); continue; }
          const task = (await tr.json()) as { id?: string; session?: string };
          if (!task.id || !task.session) continue;
          modelCalls += 1;
          const shouldFail = failNextCall; failNextCall = false;
          void (async () => {
            await sleep(300);
            const payload = shouldFail ? { id: task.id, session: task.session, error: 'simulated upstream failure' } : { id: task.id, session: task.session, text: 'CONC_QUOTA_OK' };
            await fetch(`${baseUrl}/api/relay/reply`, { method: 'POST', headers: workerHeaders, body: JSON.stringify(payload) }).catch(() => {});
          })();
        } catch { if (workerRunning) await sleep(30); }
      }
    })();
    const [r1, r2] = await withTimeout(Promise.all([
      postJson('/api/ai/chat', memATok, { scopeId: 'global', message: '并发提问一' }),
      postJson('/api/ai/chat', memATok, { scopeId: `project:${projectId}`, message: '并发提问二' }),
    ]), 15_000, 'concurrent sync chats');
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 429], JSON.stringify([r1, r2]));
    assert.equal((r1.status === 429 ? r1 : r2).body.code, 'quota_exceeded');
    assert.equal(modelCalls, 1, `expected upstream called once, got ${modelCalls}`);
    failNextCall = true;
    const failedRes = await withTimeout(postJson('/api/ai/chat', memBTok, { scopeId: 'global', message: '失败释放测试' }), 15_000, 'failed chat');
    assert.equal(failedRes.status, 502, JSON.stringify(failedRes.body));
    const retryOk = await withTimeout(postJson('/api/ai/chat', memBTok, { scopeId: 'global', message: '失败后重试成功' }), 15_000, 'retry chat');
    assert.equal(retryOk.status, 200, JSON.stringify(retryOk.body));
    const afterCap = await withTimeout(postJson('/api/ai/chat', memBTok, { scopeId: 'global', message: '超额拦截' }), 10_000, 'over limit chat');
    assert.equal(afterCap.status, 429, JSON.stringify(afterCap.body)); assert.equal(afterCap.body.code, 'quota_exceeded');
  } finally {
    workerRunning = false;
    if (workerLoop) await Promise.race([workerLoop, sleep(1_000)]);
    if (started) await started.shutdown();
    for (const k of envKeys) { const v = savedEnv.get(k); if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    process.exitCode = savedExitCode;
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('P1-3b (BACKUP-02.001): packaged server.mjs ONE_TASK=1 SIGNAL_MS=300 REPLY_MS=1200 delivers reply and returns exact 503', { timeout: 40_000 }, async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-p1-drain-dist-'));
  const port = await getFreePort();
  const dbPath = join(tmpDir, 'drain-dist.sqlite');
  const relayToken = `rel_${randomBytes(16).toString('hex')}`;
  const seedDb = openDatabase(dbPath, { initSchema: true });
  const owner = createUser(seedDb, { username: 'drain_dist_owner', password: randomBytes(9).toString('hex'), role: 'super_admin' });
  const tok = createUserApiToken(seedDb, { userId: owner.id, name: 'drain-dist', scopes: ['full'], allowDirectWrite: true });
  seedDb.close();
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env, WB_HOST: '127.0.0.1', WB_PORT: String(port), WB_DB_PATH: dbPath, WB_RELAY_AGENT_TOKEN: relayToken,
    WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1', WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1', WB_OUTBOUND_ALLOWED_HOSTS: '127.0.0.1,localhost',
  };
  delete childEnv.WB_RELAY_PORT; delete childEnv.WB_STANDALONE_DESKTOP;
  const distDir = join(V3_ROOT, 'apps/api/dist');
  const distServer = join(distDir, 'server.mjs');
  const distSchema = join(distDir, 'schema.sql');
  if (!existsSync(distServer) || !existsSync(distSchema)) {
    // Release desktop workflow runs API tests before its build step.
    mkdirSync(distDir, { recursive: true });
    const { build } = await import('esbuild');
    await build({
      entryPoints: [join(V3_ROOT, 'apps/api/src/index.ts')],
      bundle: true, platform: 'node', target: 'node22', format: 'esm',
      external: ['node:*'], minify: true, keepNames: true, outfile: distServer,
    });
    copyFileSync(join(V3_ROOT, 'apps/api/src/db/schema.sql'), distSchema);
  }
  const child = spawn(process.execPath, ['apps/api/dist/server.mjs'], { cwd: V3_ROOT, env: childEnv, stdio: IS_WIN ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });
  const baseUrl = `http://127.0.0.1:${port}`;
  const freshAgent = new http.Agent({ keepAlive: false });
  const replyText = `DRAIN_DIST_OK_${randomBytes(4).toString('hex')}`;
  const workerHeaders = { authorization: `Bearer ${relayToken}`, 'x-wb-instance': 'inst_drain_dist_0001' };
  try {
    await withTimeout((async () => {
      for (let i = 0; i < 120; i++) { try { if ((await fetch(`${baseUrl}/health`)).ok) return; } catch { /* retry */ } await sleep(80); }
      throw new Error(`packaged server never became healthy\n${stderr}`);
    })(), 15_000, 'packaged /health');
    const cat = await nodeHttpJson(port, 'POST', '/api/relay/catalog', {
      defaultModel: 'mock/drain-model', models: [{ id: 'mock/drain-model', label: 'Drain Model' }],
      agent: { name: '打包排空助手', driver: 'loopback-drain', protocolVersion: '1.1', instanceId: 'inst_drain_dist_0001', capabilities: { memory: false, hostDocs: false, structuredOutput: false } },
    }, workerHeaders, freshAgent);
    assert.equal(cat.status, 200, cat.text);
    const takeP = nodeHttpJson(port, 'POST', '/api/relay/take?waitMs=4000', {}, workerHeaders, freshAgent);
    await sleep(60);
    const chatP = (async (): Promise<{ status: number; json: Row }> => {
      const r = await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: authHeaders(tok.plainToken), body: JSON.stringify({ scopeId: 'global', message: '打包版在途排水提问' }) });
      return { status: r.status, json: (await r.json()) as Row };
    })();
    const taken = await withTimeout(takeP, 10_000, 'single /take');
    assert.equal(taken.status, 200, taken.text);
    const task = { id: String(taken.body.id), session: String(taken.body.session) };
    const replyP = sleep(1_200).then(() => nodeHttpJson(port, 'POST', '/api/relay/reply', { ...task, text: replyText }, workerHeaders, freshAgent));
    await sleep(300); gracefulChildStopSignal(child); await sleep(150);
    for (const [method, path] of [['GET', '/api/projects'], ['POST', '/api/ai/chat']] as const) {
      const nr = await nodeHttpJson(port, method, path, method === 'POST' ? { scopeId: 'global', message: '排空期新请求' } : undefined, authHeaders(tok.plainToken), freshAgent);
      assert.equal(nr.status, 503, `${method} ${path} expected 503 during drain, got ${nr.status}`); assert.equal(nr.body.code, 'server_draining');
    }
    const replyRes = await withTimeout(replyP, 8_000, 'delayed /reply on fresh TCP');
    assert.equal(replyRes.status, 200, replyRes.text);
    const chatRes = await withTimeout(chatP, 5_000, 'in-flight chat response');
    assert.equal(chatRes.status, 200, JSON.stringify(chatRes.json)); assert.equal(chatRes.json.ok, true);
    assert.ok(String(chatRes.json.reply).includes(replyText), `unexpected reply: ${JSON.stringify(chatRes.json)}`);
    const exitRes = await withTimeout(exitPromise, 10_000, 'clean packaged exit');
    assert.equal(exitRes.code, 0, `child exit=${JSON.stringify(exitRes)}\n${stderr}`);
  } finally {
    freshAgent.destroy();
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await Promise.race([exitPromise, sleep(2_000)]); }
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
