import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApiApp } from '../src/app.js';
import { RelayBridge } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { runDailyLearningTick } from '../src/jobs/scheduler.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const WORKER = join(ROOT, 'channels/agent-worker/worker.mjs');
const RELAY_TOKEN = 'test-relay-token';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const readHealth = (p: string) => { try { const n = Number(readFileSync(p, 'utf8').trim()); return Number.isFinite(n) && n > 1 ? n : null; } catch { return null; } };
async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const v = await fn(); if (v) return v; await sleep(20); }
  throw new Error('waitFor timeout');
}

async function startModelFixture() {
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const text = ((JSON.parse(raw || '{}') as { messages?: Array<{ content?: string }> }).messages ?? []).map((m) => String(m.content ?? '')).join('\n');
      const content =
        text.includes('JSON') || (text.includes('每日一知') && text.includes('title'))
          ? JSON.stringify({
              title: 'T',
              summary: 'S',
              body: 'C',
              source: '本地夹具',
              quiz: [1, 2, 3].map((n) => ({
                question: `Q${n}`,
                options: ['A', 'B', 'C'],
                answerIndex: 0,
                explanation: `E${n}`,
              })),
              takeaways: ['k1'],
              tags: ['t1'],
            })
          : 'OK_REPLY';
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => closeServer(server) };
}

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function closeServer(server: {
  close(callback: () => void): unknown;
  closeAllConnections?: () => void;
}): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function spawnWorker(env: Record<string, string>) {
  const isWin = process.platform === 'win32';
  const child = spawn(process.execPath, [WORKER], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir(), ...env },
    stdio: isWin ? ['ignore', 'ignore', 'ignore', 'ipc'] : ['ignore', 'ignore', 'ignore'],
  });
  child.on('error', () => { /* surfaced via exit/timeout below */ });
  return {
    async stop(): Promise<number | null> {
      if (childExited(child)) return child.exitCode;
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      if (isWin) {
        // Windows has no POSIX signals; deliver the same graceful worker stop via IPC.
        if (typeof child.send === 'function' && child.connected) child.send('stop', () => {});
      } else {
        child.kill('SIGTERM');
      }
      const stopped = await Promise.race([exited.then(() => true), sleep(4_000).then(() => false)]);
      if (!stopped && !childExited(child)) {
        child.kill('SIGKILL');
        await Promise.race([exited, sleep(2_000)]);
      }
      if (child.connected) child.disconnect();
      return child.exitCode;
    },
  };
}

test('default-window unregister after reply and idle fails fast offline and recovers within 2s without 409', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-relay-rework-'));
  const db = openDatabase(join(dir, 'db.sqlite'), { initSchema: true });
  const owner = createUser(db, { username: 'rel-owner', password: 'r2-test-password', role: 'super_admin', aiPolicy: { chat: true, hostMemory: true } });
  const auth = { authorization: `Bearer ${createUserApiToken(db, { userId: owner.id, name: 'o', scopes: ['full'] }).plainToken}`, 'content-type': 'application/json' };
  db.prepare('INSERT INTO learning_days (user_id, day, article_json, progress_json, status) VALUES (?, ?, ?, ?, ?)')
    .run(owner.id, '2026-12-20', JSON.stringify({ title: 'L', content: 'BODY' }), '{}', 'ready');
  const bridge = new RelayBridge({ ownerUserId: owner.id });
  const conflicts: string[] = [];
  const origUpdate = bridge.updateCatalog.bind(bridge);
  (bridge as unknown as { updateCatalog: typeof bridge.updateCatalog }).updateCatalog = ((inp: Parameters<typeof bridge.updateCatalog>[0]) => {
    try { return origUpdate(inp); } catch (err) { conflicts.push(String((err as { code?: string })?.code ?? err)); throw err; }
  }) as typeof bridge.updateCatalog;
  const server = await new Promise<ReturnType<typeof serve>>((r) => {
    const s = serve({ fetch: createApiApp({ db, relayBridge: bridge, relayAgentToken: RELAY_TOKEN }).app.fetch, hostname: '127.0.0.1', port: 0 }, () => r(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const model = await startModelFixture();
  const health = join(dir, 'health');
  const wEnv = { WB_RELAY_BASE_URL: `${baseUrl}/api/relay`, WB_AGENT_KEY: RELAY_TOKEN, WB_MODEL_BASE_URL: model.baseUrl, WB_MODEL_KEY: 'k', WB_MODEL: 'm', WB_AGENT_HEALTH_FILE: health };
  const workers: Array<ReturnType<typeof spawnWorker>> = [];
  t.after(async () => {
    for (const w of workers) await w.stop();
    await bridge.close(); await closeServer(server); await model.close(); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const status = async () => (await (await fetch(`${baseUrl}/api/relay/status`, { headers: { authorization: `Bearer ${RELAY_TOKEN}` } })).json()) as { online?: boolean; connectedAgent?: unknown; catalog?: { protocolVersion?: string } };
  const startAndAwait = async () => {
    const w = spawnWorker(wEnv); workers.push(w); const t0 = Date.now();
    await waitFor(async () => { const st = await status(); return st.online === true && st.catalog?.protocolVersion === '1.1' && readHealth(health) !== null; }, 2000);
    return { w, elapsedMs: Date.now() - t0 };
  };

  const first = await startAndAwait();
  assert.equal((await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'hi' }) })).status, 200);
  assert.equal(await first.w.stop(), 0);
  const stOff = await status(); assert.equal(stOff.online, false); assert.equal(stOff.connectedAgent, null);
  const tOff = Date.now();
  const [offChat, offAsk] = await Promise.all([
    fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'off' }) }),
    fetch(`${baseUrl}/api/learning/ask`, { method: 'POST', headers: auth, body: JSON.stringify({ day: '2026-12-20', question: 'q' }) }),
  ]);
  assert.equal(offChat.status, 503); assert.equal(offAsk.status, 503); assert.ok(Date.now() - tOff < 1000);

  const second = await startAndAwait();
  assert.ok(second.elapsedMs < 2000); assert.deepEqual(conflicts, []);
  assert.equal((await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'back' }) })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/learning/ask`, { method: 'POST', headers: auth, body: JSON.stringify({ day: '2026-12-20', question: 'q2' }) })).status, 200);
  assert.equal((await runDailyLearningTick({ db, relayBridge: bridge, now: new Date('2026-12-21T03:00:00Z') })).generated, 4);

  assert.equal(await second.w.stop(), 0);
  const third = await startAndAwait(); assert.ok(third.elapsedMs < 2000);
  assert.equal(await third.w.stop(), 0);
  assert.equal((await status()).online, false);
  assert.equal((await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'idle-off' }) })).status, 503);
  const fourth = await startAndAwait(); assert.ok(fourth.elapsedMs < 2000); assert.deepEqual(conflicts, []);
  assert.equal(await fourth.w.stop(), 0);
});

test('preserves 1.0 lease conflict, wrong-instance rejection, 75s abnormal expiry, and no old-task resurrection', async () => {
  let now = 1_000_000;
  const bridge = new RelayBridge({ now: () => now, ownerUserId: 'u1' });
  const actor = { userId: 'u1', username: 'u1', displayName: 'u1', role: 'super_admin' as const, status: 'active' as const, moduleFlags: { calendar: true, news: true, learning: true, apps: true }, aiPolicy: { chat: true, directWrite: true, hostMemory: true, hostDocs: false, dailyLimit: 100, allowedModels: [] }, authType: 'session' as const, allowDirectWrite: true };
  await bridge.take(0);
  assert.throws(() => bridge.updateCatalog({ protocolVersion: '1.1', instanceId: 'inst-1111111111111111', headerInstanceId: 'inst-1111111111111111', agent: { name: 'a', driver: 'agent-worker' } }), /lease_conflict|Active 1\.0/);
  now += 74_999; assert.equal(bridge.isRemoteOnline(), true); now += 1; assert.equal(bridge.isRemoteOnline(), false);

  const idA = 'inst-aaaaaaaaaaaaaaaa', idB = 'inst-bbbbbbbbbbbbbbbb';
  bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idA, headerInstanceId: idA, agent: { name: 'a', driver: 'agent-worker' } });
  assert.throws(() => bridge.updateCatalog({ agent: null, headerInstanceId: idB }), /instance_mismatch|matching X-WB-Instance/);
  assert.equal(bridge.isRemoteOnline(), true);
  const askP = bridge.ask({ actor, scopeId: 's1', messages: [{ role: 'user', content: 'hi' }] });
  const task = await bridge.take(100, undefined, idA); assert.ok(task);
  bridge.updateCatalog({ agent: null, headerInstanceId: idA });
  await assert.rejects(askP, /已注销/); assert.equal(bridge.isRemoteOnline(), false);

  bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idB, headerInstanceId: idB, agent: { name: 'b', driver: 'agent-worker' } });
  assert.equal(await bridge.take(0, undefined, idB), null);
  assert.throws(() => bridge.reply({ id: task.id, session: task.session, text: 'late', instanceId: idB }), /not found|expired|already|instance|cancelled/i);
  now += 74_999; assert.equal(bridge.isRemoteOnline(), true); now += 1; assert.equal(bridge.isRemoteOnline(), false);
  await bridge.close();
});

// ---------------------------------------------------------------------------
// Second-round independent probes (WB-040 arbitration matrix, lines 37-44).
// Appended verbatim-premise: original cases above keep their assertions,
// timings, and fixtures untouched; new cases below cover ownership
// arbitration for unregister across protocol boundaries.
// ---------------------------------------------------------------------------

function makeOwnerActor(userId: string) {
  return {
    userId,
    username: userId,
    displayName: userId,
    role: 'super_admin' as const,
    status: 'active' as const,
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
    aiPolicy: { chat: true, directWrite: true, hostMemory: true, hostDocs: false, dailyLimit: 100, allowedModels: [] },
    aiLimits: { chat: true, directWrite: true, hostMemory: true, hostDocs: true },
    authType: 'session' as const,
    allowDirectWrite: true,
  };
}

function validInstanceId(seed: string): string {
  return `inst-${seed}`.padEnd(16, '0');
}

test('round2: late 1.1 unregister with expired instance header cannot break active 1.0 lease taken over by take(0)', async () => {
  let now = 2_000_000;
  const bridge = new RelayBridge({ now: () => now, ownerUserId: 'u2' });
  const actor = makeOwnerActor('u2');
  try {
    // A registers as 1.1.
    const idA = validInstanceId('aaaaaaaaaa');
    bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idA, headerInstanceId: idA, agent: { name: 'a', driver: 'agent-worker' } });
    assert.equal(bridge.isRemoteOnline(), true);

    // Advance 75001 ms: A's lease window is fully gone.
    now += 75_001;
    assert.equal(bridge.isRemoteOnline(), false);

    // A legacy 1.0 worker takes over with take(0) and registers a catalog (no instance header).
    await bridge.take(0);
    bridge.updateCatalog({ defaultModel: 'm10', models: [{ id: 'm10', label: 'M10' }], agent: { name: 'legacy', driver: 'openai-compat' } });
    assert.equal(bridge.isRemoteOnline(), true);

    // B registering as 1.1 BEFORE the late unregister must already be blocked.
    const idB = validInstanceId('bbbbbbbbbb');
    assert.throws(
      () => bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idB, headerInstanceId: idB, agent: { name: 'b', driver: 'agent-worker' } }),
      /lease_conflict|Active 1\.0/
    );

    // A late unregister from A arrives WITH its (now expired) 1.1 instance header.
    assert.throws(
      () => bridge.updateCatalog({ agent: null, headerInstanceId: idA }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 && e.code === 'lease_conflict';
      }
    );

    // Active 1.0 lease untouched: still online, task and waiter flow still works.
    assert.equal(bridge.isRemoteOnline(), true);
    const askP = bridge.ask({ actor, scopeId: 's-b', messages: [{ role: 'user', content: 'still alive' }] });
    const taken = await bridge.take(0);
    assert.ok(taken, 'active 1.0 lease must keep delivering tasks');

    // B registering as 1.1 AFTER the rejected unregister must still be blocked.
    assert.throws(
      () => bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idB, headerInstanceId: idB, agent: { name: 'b', driver: 'agent-worker' } }),
      /lease_conflict|Active 1\.0/
    );

    // Original expiry point not extended by the rejected unregister: 74999 ms after the
    // last take/reply refresh the channel is still online, one more ms it is gone.
    bridge.reply({ id: taken.id, session: taken.session, text: 'done' });
    await askP;
    assert.equal(bridge.isRemoteOnline(), true);
    now += 74_999;
    assert.equal(bridge.isRemoteOnline(), true);
    now += 1;
    assert.equal(bridge.isRemoteOnline(), false);
  } finally {
    await bridge.close();
  }
});

test('round2: active 1.1 rejects missing/wrong/stale-instance unregister and keeps state, timers, waiters, and in-flight task intact', async () => {
  let now = 3_000_000;
  const bridge = new RelayBridge({ now: () => now, ownerUserId: 'u3' });
  const actor = makeOwnerActor('u3');
  try {
    const idA = validInstanceId('aaaaaaaaaa');
    const idOld = validInstanceId('oooooooooo');
    bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idA, headerInstanceId: idA, agent: { name: 'a', driver: 'agent-worker' } });

    const askP = bridge.ask({ actor, scopeId: 's-c', messages: [{ role: 'user', content: 'in flight' }] });
    const taken = await bridge.take(0, undefined, idA);
    assert.ok(taken);
    const waiterP = bridge.take(30_000, undefined, idA);
    await new Promise((r) => setTimeout(r, 10));

    const catalogBefore = bridge.getRemoteCatalog();
    assert.equal(catalogBefore.protocolVersion, '1.1');
    assert.equal(catalogBefore.instanceId, idA);
    const onlineBefore = bridge.isRemoteOnline();
    assert.equal(onlineBefore, true);

    // Missing instance header.
    assert.throws(
      () => bridge.updateCatalog({ agent: null }),
      (err: unknown) => (err as { status?: number }).status === 409
    );
    // Wrong instance.
    assert.throws(
      () => bridge.updateCatalog({ agent: null, headerInstanceId: idOld }),
      (err: unknown) => (err as { status?: number }).status === 409
    );
    // Prior (expired predecessor) instance: refresh the SAME 1.1 lease, then prove a
    // stale instance id cannot revoke the refreshed lease of the current holder.
    bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idA, headerInstanceId: idA, agent: { name: 'a2', driver: 'agent-worker' } });
    assert.throws(
      () => bridge.updateCatalog({ agent: null, headerInstanceId: idOld }),
      (err: unknown) => (err as { status?: number }).status === 409
    );

    // Nothing changed: same lease, same instance, waiters intact, in-flight task still answerable.
    const catalogAfter = bridge.getRemoteCatalog();
    assert.equal(catalogAfter.protocolVersion, '1.1');
    assert.equal(catalogAfter.instanceId, idA);
    assert.equal(catalogAfter.agent?.name, 'a2');
    assert.equal(bridge.isRemoteOnline(), onlineBefore);
    const hb = bridge.heartbeat({ id: taken.id, session: taken.session, instanceId: idA, stage: 'thinking' });
    assert.equal(hb.cancel, false, 'current holder must keep answering after rejected unregister attempts');
    bridge.reply({ id: taken.id, session: taken.session, instanceId: idA, text: 'still current' });
    assert.equal(await askP, 'still current');

    // The hung waiter from before must still be alive and deliverable.
    const nextAsk = bridge.ask({ actor, scopeId: 's-c2', messages: [{ role: 'user', content: 'waiter check' }] });
    const waiterTask = await Promise.race([waiterP, new Promise<null>((r) => setTimeout(() => r(null), 500))]);
    assert.ok(waiterTask, 'waiter must still be waiting after rejected unregisters');
    bridge.reply({ id: waiterTask.id, session: waiterTask.session, instanceId: idA, text: 'waiter done' });
    assert.equal(await nextAsk, 'waiter done', 'surviving waiter must still deliver normally');

    // Matching unregister still works and immediately tears everything down.
    bridge.updateCatalog({ agent: null, headerInstanceId: idA });
    assert.equal(bridge.isRemoteOnline(), false);
    assert.equal(bridge.resolveForActor(actor).online, false, 'channel view must report offline right after unregister');
    assert.equal(bridge.getConnectedAgent(actor), null);
  } finally {
    await bridge.close();
  }
});

test('round2: headless 1.0 unregister and matching 1.1 unregister both go offline immediately, cancel old tasks, and block task resurrection', async () => {
  let now = 4_000_000;
  const bridge = new RelayBridge({ now: () => now, ownerUserId: 'u4' });
  const actor = makeOwnerActor('u4');
  try {
    // --- Headless 1.0 unregister ---
    await bridge.take(0);
    bridge.updateCatalog({ defaultModel: 'm', models: [{ id: 'm', label: 'M' }], agent: { name: 'legacy', driver: 'openai-compat' } });
    const ask10 = bridge.ask({ actor, scopeId: 's-d', messages: [{ role: 'user', content: 'legacy' }] });
    const task10 = await bridge.take(0);
    assert.ok(task10);
    bridge.updateCatalog({ agent: null });
    assert.equal(bridge.isRemoteOnline(), false, 'headless unregister must go offline immediately');
    await assert.rejects(ask10, /已注销|relay_offline/);
    assert.throws(
      () => bridge.reply({ id: task10.id, session: task10.session, text: 'late legacy' }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 || e.status === 404;
      }
    );
    // A new legacy worker cannot resurrect the cancelled old task.
    await bridge.take(0);
    const resurrectionAsk = bridge.ask({ actor, scopeId: 's-d2', messages: [{ role: 'user', content: 'new task' }] });
    const freshTask = await bridge.take(0);
    assert.ok(freshTask);
    assert.notEqual(freshTask.id, task10.id, 'old task must not be re-delivered to a new worker');
    assert.throws(
      () => bridge.reply({ id: task10.id, session: task10.session, text: 'zombie' }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 || e.status === 404;
      }
    );
    bridge.reply({ id: freshTask.id, session: freshTask.session, text: 'fresh' });
    assert.equal(await resurrectionAsk, 'fresh');

    // Drain the legacy lease window so the 1.1 half of this scenario starts clean.
    now += 80_000;

    // --- Matching 1.1 unregister ---
    const idA = validInstanceId('cccccccccc');
    bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idA, headerInstanceId: idA, agent: { name: 'c', driver: 'agent-worker' } });
    const ask11 = bridge.ask({ actor, scopeId: 's-d3', messages: [{ role: 'user', content: 'lease' }] });
    const task11 = await bridge.take(0, undefined, idA);
    assert.ok(task11);
    bridge.updateCatalog({ agent: null, headerInstanceId: idA });
    assert.equal(bridge.isRemoteOnline(), false, 'matching 1.1 unregister must go offline immediately');
    await assert.rejects(ask11, /已注销|relay_offline/);
    assert.throws(
      () => bridge.reply({ id: task11.id, session: task11.session, instanceId: idA, text: 'late lease' }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 || e.status === 404;
      }
    );
    // New 1.1 instance cannot claim the old cancelled task.
    const idB = validInstanceId('dddddddddd');
    bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idB, headerInstanceId: idB, agent: { name: 'd', driver: 'agent-worker' } });
    assert.equal(await bridge.take(0, undefined, idB), null);
    assert.throws(
      () => bridge.reply({ id: task11.id, session: task11.session, instanceId: idB, text: 'zombie lease' }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 || e.status === 404;
      }
    );
  } finally {
    await bridge.close();
  }
});

test('round2: both protocols abnormal-disconnect boundaries 74999 online / 75000 offline and real active legacy still blocks preemption', async () => {
  let now = 5_000_000;
  const bridge = new RelayBridge({ now: () => now, ownerUserId: 'u5' });
  const actor = makeOwnerActor('u5');
  try {
    // 1.0 abnormal disconnect boundary.
    await bridge.take(0);
    bridge.updateCatalog({ defaultModel: 'm', models: [{ id: 'm', label: 'M' }], agent: { name: 'legacy', driver: 'openai-compat' } });
    now += 74_999;
    assert.equal(bridge.isRemoteOnline(), true, '74999 ms must remain online');
    assert.throws(
      () => bridge.updateCatalog({ protocolVersion: '1.1', instanceId: validInstanceId('eeeeeeeeee'), headerInstanceId: validInstanceId('eeeeeeeeee'), agent: { name: 'e', driver: 'agent-worker' } }),
      /lease_conflict|Active 1\.0/,
      'real active legacy lease must keep blocking 1.1 preemption at 74999 ms'
    );
    now += 1;
    assert.equal(bridge.isRemoteOnline(), false, '75000 ms must be offline');

    // 1.1 abnormal disconnect boundary.
    const idF = validInstanceId('ffffffffff');
    bridge.updateCatalog({ protocolVersion: '1.1', instanceId: idF, headerInstanceId: idF, agent: { name: 'f', driver: 'agent-worker' } });
    now += 74_999;
    assert.equal(bridge.isRemoteOnline(), true, '1.1 at 74999 ms must remain online');
    assert.equal(bridge.getActiveInstanceId(), idF);
    now += 1;
    assert.equal(bridge.isRemoteOnline(), false, '1.1 at 75000 ms must be offline');
    assert.equal(bridge.getActiveInstanceId(), null, 'stale lease must be dropped once offline');
  } finally {
    await bridge.close();
  }
});

test('round2: idle and post-reply SIGTERM produce fast offline 503s, zero-409 re-register, sub-2s recovery, and fresh health stamps', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-relay-round2-'));
  const db = openDatabase(join(dir, 'db.sqlite'), { initSchema: true });
  const owner = createUser(db, { username: 'rel-owner-r2', password: 'r2-test-password', role: 'super_admin', aiPolicy: { chat: true, hostMemory: true } });
  const auth = { authorization: `Bearer ${createUserApiToken(db, { userId: owner.id, name: 'o', scopes: ['full'] }).plainToken}`, 'content-type': 'application/json' };
  db.prepare('INSERT INTO learning_days (user_id, day, article_json, progress_json, status) VALUES (?, ?, ?, ?, ?)')
    .run(owner.id, '2026-12-20', JSON.stringify({ title: 'L', content: 'BODY' }), '{}', 'ready');
  const bridge = new RelayBridge({ ownerUserId: owner.id });
  const conflicts: string[] = [];
  const origUpdate = bridge.updateCatalog.bind(bridge);
  (bridge as unknown as { updateCatalog: typeof bridge.updateCatalog }).updateCatalog = ((inp: Parameters<typeof bridge.updateCatalog>[0]) => {
    try { return origUpdate(inp); } catch (err) { conflicts.push(String((err as { code?: string })?.code ?? err)); throw err; }
  }) as typeof bridge.updateCatalog;
  const server = await new Promise<ReturnType<typeof serve>>((r) => {
    const s = serve({ fetch: createApiApp({ db, relayBridge: bridge, relayAgentToken: RELAY_TOKEN }).app.fetch, hostname: '127.0.0.1', port: 0 }, () => r(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const model = await startModelFixture();
  const health = join(dir, 'health');
  const wEnv = { WB_RELAY_BASE_URL: `${baseUrl}/api/relay`, WB_AGENT_KEY: RELAY_TOKEN, WB_MODEL_BASE_URL: model.baseUrl, WB_MODEL_KEY: 'k', WB_MODEL: 'm', WB_AGENT_HEALTH_FILE: health };
  const workers: Array<ReturnType<typeof spawnWorker>> = [];
  t.after(async () => {
    for (const w of workers) await w.stop();
    await bridge.close(); await closeServer(server); await model.close(); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const status = async () => (await (await fetch(`${baseUrl}/api/relay/status`, { headers: { authorization: `Bearer ${RELAY_TOKEN}` } })).json()) as { online?: boolean; connectedAgent?: unknown; catalog?: { protocolVersion?: string } };
  type StartedWorker = ReturnType<typeof spawnWorker>;
  const startAndAwait = async (): Promise<{ w: StartedWorker; elapsedMs: number }> => {
    const w = spawnWorker(wEnv); workers.push(w); const t0 = Date.now();
    await waitFor(async () => { const st = await status(); return st.online === true && st.catalog?.protocolVersion === '1.1' && readHealth(health) !== null; }, 2000);
    return { w, elapsedMs: Date.now() - t0 };
  };
  const exitCodeZero = async (w: StartedWorker) => {
    const code = await w.stop();
    assert.equal(code, 0, 'SIGTERM with default intervals must exit 0');
  };

  // --- Scenario 1: SIGTERM while idle ---
  const idleWorker = await startAndAwait();
  const healthBeforeIdleExit = readHealth(health);
  assert.ok(healthBeforeIdleExit !== null);
  await exitCodeZero(idleWorker.w);
  const tIdleOff = Date.now();
  const stIdleOff = await status();
  assert.equal(stIdleOff.online, false);
  assert.equal(stIdleOff.connectedAgent, null);
  const [idleChat, idleAsk] = await Promise.all([
    fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'idle off' }) }),
    fetch(`${baseUrl}/api/learning/ask`, { method: 'POST', headers: auth, body: JSON.stringify({ day: '2026-12-20', question: 'idle q' }) }),
  ]);
  assert.equal(idleChat.status, 503);
  assert.equal(((await idleChat.json()) as { code?: string }).code, 'channel_offline');
  assert.equal(idleAsk.status, 503);
  assert.equal(((await idleAsk.json()) as { code?: string }).code, 'relay_offline');
  assert.ok(Date.now() - tIdleOff < 1000, 'offline 503s must fail fast');

  const idleBack = await startAndAwait();
  assert.ok(idleBack.elapsedMs < 2000, 'first re-register within 2s of exit');
  assert.deepEqual(conflicts, [], 'first re-register must see zero 409 conflicts');
  const healthAfterIdleRestart = readHealth(health);
  assert.ok(healthAfterIdleRestart !== null && healthAfterIdleRestart > (healthBeforeIdleExit ?? 0), 'fresh health stamp by the new process, not earlier than exit');
  assert.equal((await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'idle back' }) })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/learning/ask`, { method: 'POST', headers: auth, body: JSON.stringify({ day: '2026-12-20', question: 'idle q2' }) })).status, 200);
  const idleTick = await runDailyLearningTick({ db, relayBridge: bridge, now: new Date('2026-12-21T03:00:00Z') });
  assert.equal(idleTick.generated, 4, 'four learning cards persisted after idle recovery');
  await exitCodeZero(idleBack.w);

  // --- Scenario 2: SIGTERM right after a reply ---
  const busyWorker = await startAndAwait();
  assert.equal((await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'busy warm' }) })).status, 200);
  const healthBeforeBusyExit = readHealth(health);
  assert.ok(healthBeforeBusyExit !== null);
  await exitCodeZero(busyWorker.w);
  const tBusyOff = Date.now();
  const stBusyOff = await status();
  assert.equal(stBusyOff.online, false);
  assert.equal(stBusyOff.connectedAgent, null);
  const [busyChat, busyAsk] = await Promise.all([
    fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'busy off' }) }),
    fetch(`${baseUrl}/api/learning/ask`, { method: 'POST', headers: auth, body: JSON.stringify({ day: '2026-12-20', question: 'busy q' }) }),
  ]);
  assert.equal(busyChat.status, 503);
  assert.equal(((await busyChat.json()) as { code?: string }).code, 'channel_offline');
  assert.equal(busyAsk.status, 503);
  assert.equal(((await busyAsk.json()) as { code?: string }).code, 'relay_offline');
  assert.ok(Date.now() - tBusyOff < 1000, 'offline 503s must fail fast after a reply');

  const busyBack = await startAndAwait();
  assert.ok(busyBack.elapsedMs < 2000, 'first re-register within 2s of exit');
  assert.deepEqual(conflicts, [], 'first re-register must see zero 409 conflicts');
  const healthAfterBusyRestart = readHealth(health);
  assert.ok(healthAfterBusyRestart !== null && healthAfterBusyRestart > (healthBeforeBusyExit ?? 0), 'fresh health stamp by the new process, not earlier than exit');
  assert.equal((await fetch(`${baseUrl}/api/ai/chat`, { method: 'POST', headers: auth, body: JSON.stringify({ message: 'busy back' }) })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/learning/ask`, { method: 'POST', headers: auth, body: JSON.stringify({ day: '2026-12-20', question: 'busy q2' }) })).status, 200);
  const busyTick = await runDailyLearningTick({ db, relayBridge: bridge, now: new Date('2026-12-22T03:00:00Z') });
  assert.equal(busyTick.generated, 4, 'four learning cards persisted after post-reply recovery');
  await exitCodeZero(busyBack.w);
  assert.equal((await status()).online, false);
});
