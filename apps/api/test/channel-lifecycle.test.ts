import test from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { RelayBridge } from '../src/ai/relay-bridge.js';
import { LocalAgentBridge, computeLocalConfigFingerprint } from '../src/ai/local-agent-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

const RELAY_TOKEN = 'synth_relay_tok_wave2_lifecycle_0001';
const INST_A = 'inst_wave2_alpha_0001';
const INST_B = 'inst_wave2_bravo_0002';

function makeActor(id: string, role: Actor['role'] = 'super_admin', overrides: Partial<Actor['aiPolicy']> = {}): Actor {
  return {
    userId: id,
    username: id,
    displayName: id,
    role,
    status: 'active',
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
    aiPolicy: {
      chat: true,
      directWrite: true,
      hostMemory: true,
      hostDocs: true,
      dailyLimit: 100,
      allowedModels: [],
      ...overrides,
    },
    aiLimits: {
      chat: true,
      directWrite: true,
      hostMemory: role === 'super_admin',
      hostDocs: role === 'super_admin',
    },
    authType: 'session',
    allowDirectWrite: true,
  };
}

function relayHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${RELAY_TOKEN}`,
    ...extra,
  };
}

function bearer(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

test('Wave 2 RelayBridge: protocol 1.0/1.1 lease conflict, capability replacement, agent:null revocation, and owner binding', async () => {
  let nowMs = 1_000_000;
  const owner = makeActor('usr_owner', 'super_admin');
  const otherAdmin = makeActor('usr_admin2', 'super_admin');
  const bridge = new RelayBridge({
    now: () => nowMs,
    ownerUserId: owner.userId,
    onlineWindowMs: 10_000,
  });

  try {
    // Protocol 1.0 never grants hostMemory / hostDocs / structured even to owner.
    bridge.updateCatalog({
      protocolVersion: '1.0',
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'Legacy', driver: 'fixture', version: '1.0.0' },
    });
    const v10View = bridge.resolveForActor(owner);
    assert.equal(v10View.source, 'remote');
    assert.equal(v10View.protocolVersion, '1.0');
    assert.equal(v10View.features.memory.supported, false);
    assert.equal(v10View.features.memory.effective, false);
    assert.equal(v10View.features.hostDocs.effective, false);

    // P0-2: Active 1.0 lease must expire/release before switching to 1.1 (409 lease_conflict).
    assert.throws(
      () =>
        bridge.updateCatalog({
          protocolVersion: '1.1',
          instanceId: INST_A,
          headerInstanceId: INST_A,
          capabilities: { memory: true, hostDocs: true, structuredOutput: true },
          agent: { name: 'Agent A', driver: 'fixture', version: '1.1.0' },
        }),
      (err: unknown) => (err as { status?: number }).status === 409
    );
    nowMs += 15_000;

    // P0-2: 1.1 registration requires BOTH X-WB-Instance header and agent.instanceId strictly equal.
    assert.throws(
      () =>
        bridge.updateCatalog({
          protocolVersion: '1.1',
          instanceId: INST_A,
          capabilities: { memory: true },
          agent: { name: 'Agent A', driver: 'fixture' },
        }),
      (err: unknown) => (err as { status?: number }).status === 400
    );
    assert.throws(
      () =>
        bridge.updateCatalog({
          protocolVersion: '1.1',
          instanceId: INST_A,
          headerInstanceId: INST_B,
          capabilities: { memory: true },
          agent: { name: 'Agent A', driver: 'fixture' },
        }),
      (err: unknown) => (err as { status?: number }).status === 409
    );

    // Upgrade to 1.1 with INST_A and full capabilities.
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: true, hostDocs: true, structuredOutput: true },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'Agent A', driver: 'fixture', version: '1.1.0' },
    });

    // P0-2: Models-only update with matching header preserves 1.1 & capabilities (never downgrades to 1.0).
    bridge.updateCatalog({
      headerInstanceId: INST_A,
      defaultModel: 'm2',
      models: [{ id: 'm2', label: 'M2' }],
    });
    const afterModelsOnly = bridge.resolveForActor(owner);
    assert.equal(afterModelsOnly.protocolVersion, '1.1');
    assert.equal(afterModelsOnly.features.memory.effective, true);
    assert.equal(afterModelsOnly.features.hostDocs.effective, true);

    // P0-2: agent:null without matching X-WB-Instance header is rejected (409).
    assert.throws(
      () => bridge.updateCatalog({ agent: null }),
      (err: unknown) => (err as { status?: number }).status === 409
    );

    // Owner gets effective memory & hostDocs; second super_admin is blocked with not_owner.
    const ownerView = bridge.resolveForActor(owner);
    assert.equal(ownerView.features.memory.effective, true);
    assert.equal(ownerView.features.hostDocs.effective, true);
    assert.equal(ownerView.features.memory.reason, 'ok');

    const otherView = bridge.resolveForActor(otherAdmin);
    assert.equal(otherView.features.memory.effective, false);
    assert.equal(otherView.features.memory.reason, 'not_owner');
    assert.equal(otherView.features.hostDocs.effective, false);

    // Different instance cannot steal active lease (409 lease_conflict).
    assert.throws(
      () =>
        bridge.updateCatalog({
          protocolVersion: '1.1',
          instanceId: INST_B,
          headerInstanceId: INST_B,
          capabilities: { memory: true },
          agent: { name: 'Agent B', driver: 'fixture' },
        }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 409
    );

    // Refreshing SAME instance replaces ENTIRE capability set (omitted flags -> false).
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: true },
      agent: { name: 'Agent A', driver: 'fixture' },
    });
    const refreshed = bridge.resolveForActor(owner);
    assert.equal(refreshed.features.memory.supported, true);
    assert.equal(refreshed.features.hostDocs.supported, false);
    assert.equal(refreshed.features.hostDocs.reason, 'agent_unsupported');

    // Mismatched instance on take throws 409.
    assert.throws(
      () => bridge.take(0, undefined, INST_B),
      (err: unknown) => (err as { status?: number; code?: string }).status === 409
    );

    // Enqueue enhanced task, then send agent:null -> revokes lease & cancels unclaimed enhanced task.
    const pendingAsk = bridge.askTurn({
      actor: owner,
      scopeId: 'global',
      requestedCapability: 'work_assist',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 5_000,
    });
    bridge.updateCatalog({ agent: null, headerInstanceId: INST_A });
    await assert.rejects(pendingAsk, (err: unknown) => (err as { status?: number }).status === 503);

    // Wait past lease window -> lease expires cleanly.
    nowMs += 15_000;
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: true, hostDocs: true },
      agent: { name: 'Agent A', driver: 'fixture' },
    });
    nowMs += 15_000;
    const expiredView = bridge.resolveForActor(owner);
    assert.equal(expiredView.source, 'none');
    assert.equal(expiredView.online, false);
    assert.equal(expiredView.catalog.models.length, 0);
  } finally {
    await bridge.close();
  }
});

test('Wave 2 RelayBridge: take(waitMs, signal) abort, bad reply validation before removal, and expired reply 409', async () => {
  let nowMs = 2_000_000;
  const owner = makeActor('usr_life', 'super_admin');
  const bridge = new RelayBridge({ now: () => nowMs, ownerUserId: owner.userId });
  try {
    // Already-aborted signal returns null immediately and does not mark bridge online.
    const preAborted = new AbortController();
    preAborted.abort();
    const resPre = await bridge.take(5_000, preAborted.signal);
    assert.equal(resPre, null);
    assert.equal(bridge.isRemoteOnline(), false);

    // In-flight waiter aborted cleanly returns null.
    const waiterCtrl = new AbortController();
    const waitPromise = bridge.take(5_000, waiterCtrl.signal);
    waiterCtrl.abort();
    assert.equal(await waitPromise, null);

    // Bad reply (blank error / both error and text) throws 400 and does NOT destroy task!
    const askP = bridge.ask({
      actor: owner,
      scopeId: 'global',
      messages: [{ role: 'user', content: 'ping' }],
      timeoutMs: 1_000,
    });
    const task = await bridge.take(0);
    assert.ok(task);
    assert.throws(
      () => bridge.reply({ id: task.id, session: task.session, error: '   ' }),
      (err: unknown) => (err as { status?: number }).status === 400
    );
    assert.throws(
      () => bridge.reply({ id: task.id, session: task.session, text: 'hi', error: 'boom' }),
      (err: unknown) => (err as { status?: number }).status === 400
    );
    // Valid reply still succeeds!
    bridge.reply({ id: task.id, session: task.session, text: 'pong' });
    assert.equal(await askP, 'pong');

    // Expired reply finishes caller with timeout error first, then throws 409.
    const expP = bridge.ask({
      actor: owner,
      scopeId: 'global',
      messages: [{ role: 'user', content: 'slow' }],
      timeoutMs: 100,
    });
    const expTask = await bridge.take(0);
    assert.ok(expTask);
    nowMs += 200;
    assert.throws(
      () => bridge.reply({ id: expTask.id, session: expTask.session, text: 'late' }),
      (err: unknown) => (err as { status?: number }).status === 409
    );
    await assert.rejects(expP, (err: unknown) => (err as { status?: number }).status === 504);
  } finally {
    await bridge.close();
  }
});

test('Wave 2 Relay HTTP routes: body size limits return 413', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const bridge = new RelayBridge();
  const { app } = createApiApp({ db, relayBridge: bridge, relayAgentToken: RELAY_TOKEN });
  try {
    const bigHb = JSON.stringify({
      id: 'job_1',
      session: 'a'.repeat(64),
      detail: 'x'.repeat(10 * 1024),
    });
    const hbRes = await app.request('http://127.0.0.1/api/relay/heartbeat', {
      method: 'POST',
      headers: relayHeaders(),
      body: bigHb,
    });
    assert.equal(hbRes.status, 413);

    const bigCatalog = JSON.stringify({
      defaultModel: 'm',
      models: [{ id: 'm', label: 'x'.repeat(600 * 1024) }],
    });
    const catRes = await app.request('http://127.0.0.1/api/relay/catalog', {
      method: 'POST',
      headers: relayHeaders(),
      body: bigCatalog,
    });
    assert.equal(catRes.status, 413);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 Suggestion parser, allowDirectApply default false, and widget Mon-Sun work timezone stats', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'w2-owner',
    password: 'Password1234',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'w2-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const bridge = new RelayBridge({ ownerUserId: user.id });
  const { app, actionEngine } = createApiApp({ db, relayBridge: bridge });
  const actor = makeActor(user.id, 'super_admin');

  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      agent: { name: 'Worker', driver: 'fixture' },
    });

    // Duplicate/unclosed wb-suggestions produces ZERO business writes and returns suggestionNotice.
    const badChat = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: bearer(tok.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: 'test bad blocks' }),
    });
    const badTask = await bridge.take(500, undefined, INST_A);
    assert.ok(badTask);
    bridge.reply({
      id: badTask.id,
      session: badTask.session,
      instanceId: INST_A,
      text: '回复正文\n```wb-suggestions\n[{"actionName":"task.create","payload":{"title":"A"}}]\n```\n```wb-suggestions\n[{"actionName":"task.create","payload":{"title":"B"}}]\n```',
    });
    const badRes = await badChat;
    assert.equal(badRes.status, 200);
    const badBody = (await badRes.json()) as {
      suggestions: unknown[];
      appliedReceipts: unknown[];
      skippedCount: number;
      suggestionNotice?: string;
    };
    assert.equal(badBody.suggestions.length, 0);
    assert.equal(badBody.appliedReceipts.length, 0);
    assert.equal(badBody.skippedCount, 0);
    assert.ok(badBody.suggestionNotice);

    // Without allowDirectApply: true, explicit_command stays in inbox instead of direct write.
    const noDirectChat = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: bearer(tok.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: 'create task please' }),
    });
    const noDirectTask = await bridge.take(500, undefined, INST_A);
    assert.ok(noDirectTask);
    bridge.reply({
      id: noDirectTask.id,
      session: noDirectTask.session,
      instanceId: INST_A,
      text: '好的\n```wb-suggestions\n[{"actionName":"task.create","intent":"explicit_command","payload":{"title":"待确认任务"}}]\n```',
    });
    const noDirectRes = await noDirectChat;
    const noDirectBody = (await noDirectRes.json()) as {
      suggestions: unknown[];
      appliedReceipts: unknown[];
    };
    assert.equal(noDirectBody.appliedReceipts.length, 0);
    assert.equal(noDirectBody.suggestions.length, 1);

    // Widget weekly done count: Mon-Sun across month boundary in Asia/Shanghai.
    // 2026-12-31 is Thursday -> week is 2026-12-28 (Mon) .. 2027-01-03 (Sun).
    const tInWeek = actionEngine.execute({
      actionName: 'task.create',
      actor,
      payload: { title: '跨月本周完成' },
    });
    const tOldMonth = actionEngine.execute({
      actionName: 'task.create',
      actor,
      payload: { title: '月初非本周完成' },
    });
    const idInWeek = (tInWeek.data.task as { id: string }).id;
    const idOldMonth = (tOldMonth.data.task as { id: string }).id;
    db.prepare(`UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?`).run(
      '2026-12-31T20:00:00.000Z', // 2027-01-01 04:00 in Asia/Shanghai (still inside Mon–Sun week!)
      idInWeek
    );
    db.prepare(`UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?`).run(
      '2026-12-05T10:00:00.000Z', // same month (Dec) but NOT in Dec 28–Jan 3 week!
      idOldMonth
    );

    const widgetRes = await app.request(
      'http://127.0.0.1/api/widget/bootstrap?date=2026-12-31&tz=Asia/Shanghai',
      { headers: bearer(tok.plainToken) }
    );
    assert.equal(widgetRes.status, 200);
    const widgetBody = (await widgetRes.json()) as {
      weekStart: string;
      weekEnd: string;
      stats: { doneCount: number };
      doneTasks: Array<{ id: string }>;
    };
    assert.equal(widgetBody.weekStart, '2026-12-28');
    assert.equal(widgetBody.weekEnd, '2027-01-03');
    assert.equal(widgetBody.stats.doneCount, 1);
    assert.equal(widgetBody.doneTasks[0]?.id, idInWeek);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 LocalAgentBridge: draft fingerprint mismatch never verifies saved config', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const local = new LocalAgentBridge(db, { mode: 'standalone', allowLoopbackHttp: true });
  try {
    const saved = {
      mode: 'openai_compat' as const,
      name: 'Saved',
      endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
      model: 'saved-model',
      localToken: '',
      cliBin: '',
    };
    const draft = { ...saved, model: 'draft-model' };
    assert.notEqual(computeLocalConfigFingerprint(saved), computeLocalConfigFingerprint(draft));
    local.clearAllVerifications();
  } finally {
    db.close();
  }
});

test('Wave 2 RelayBridge: cancel-then-late-reply 409, >40s heartbeat watchdog, and restricted token isolation', async () => {
  let nowMs = 3_000_000;
  const owner = makeActor('usr_w2_owner', 'super_admin');
  const restrictedTokenActor: Actor = {
    ...owner,
    authType: 'token',
    tokenScopes: ['agent:read'],
    allowDirectWrite: false,
  };
  const bridge = new RelayBridge({
    now: () => nowMs,
    ownerUserId: owner.userId,
    defaultHeartbeatTimeoutMs: 40_000,
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: true, hostDocs: true, structuredOutput: true },
      agent: { name: 'Owner Worker', driver: 'fixture', host: 'private-host.local' },
    });

    // Restricted token never sees host and cannot use hostMemory/hostDocs.
    const restrictedView = bridge.resolveForActor(restrictedTokenActor);
    assert.equal(restrictedView.connectedAgent?.host, undefined);
    assert.equal(restrictedView.features.memory.effective, false);
    assert.equal(restrictedView.features.memory.reason, 'restricted_token');
    assert.equal(restrictedView.features.hostDocs.effective, false);

    // Cancel followed by late reply returns 409.
    const cancelAsk = bridge.ask({
      actor: owner,
      scopeId: 'global',
      messages: [{ role: 'user', content: 'cancel me' }],
      timeoutMs: 5_000,
    });
    const cancelTask = await bridge.take(0, undefined, INST_A);
    assert.ok(cancelTask);
    assert.equal(bridge.cancelTask(cancelTask.id), true);
    await assert.rejects(cancelAsk, (err: unknown) => (err as { code?: string }).code === 'cancelled');
    assert.throws(
      () => bridge.reply({ id: cancelTask.id, session: cancelTask.session, instanceId: INST_A, text: 'late' }),
      (err: unknown) => (err as { status?: number }).status === 409
    );

    // Heartbeat watchdog (>40s default) settles with heartbeat_timeout when agent stops pulsing.
    const hbAsk = bridge.ask({
      actor: owner,
      scopeId: 'global',
      messages: [{ role: 'user', content: 'silent' }],
      heartbeatTimeoutMs: 50,
      safetyCapMs: 5_000,
    });
    const hbTask = await bridge.take(0, undefined, INST_A);
    assert.ok(hbTask);
    nowMs += 60;
    await assert.rejects(hbAsk, (err: unknown) => (err as { code?: string }).code === 'heartbeat_timeout');

    // Structured reply round-trip over askTurn.
    const structAsk = bridge.askTurn({
      actor: owner,
      scopeId: 'global',
      messages: [{ role: 'user', content: 'structured' }],
      timeoutMs: 1_000,
    });
    const structTask = await bridge.take(0, undefined, INST_A);
    assert.ok(structTask);
    assert.equal(structTask.responseFormat, 'structured');
    bridge.reply({
      id: structTask.id,
      session: structTask.session,
      instanceId: INST_A,
      structured: {
        reply: '已生成结构化回复',
        suggestions: [{ action: 'task.create', payload: { title: '结构化任务' } }],
      },
    });
    const structResult = await structAsk;
    assert.equal(structResult.kind, 'structured');
    if (structResult.kind === 'structured') {
      assert.equal(structResult.reply, '已生成结构化回复');
      assert.equal(structResult.suggestions.length, 1);
    }
  } finally {
    await bridge.close();
  }
});

test('Wave 2 LocalAgentBridge: two concurrent local executions settle independently', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'w2-local-conc',
    password: 'Password1234',
    role: 'super_admin',
  });
  const local = new LocalAgentBridge(db, {
    mode: 'standalone',
    allowLoopbackHttp: true,
    allowCli: true,
    ownerUserId: owner.id,
    testCliExecution: {
      command: process.execPath,
      args: ['-e', 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>setTimeout(()=>process.stdout.write("echo:"+s.length),20));', '--'],
    },
  });
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at) VALUES (?, 'local_agent_config', ?, ?)`
  ).run(
    owner.id,
    JSON.stringify({ mode: 'cli_claude', name: 'ConcCLI', endpoint: '', model: '', localToken: '', cliBin: 'claude' }),
    new Date().toISOString()
  );
  const actor: Actor = { ...makeActor(owner.id, 'super_admin'), desktopAuth: true };
  try {
    const [r1, r2] = await Promise.all([
      local.ask({ actor, messages: [{ role: 'user', content: 'first-message' }], timeoutMs: 2_000 }),
      local.ask({ actor, messages: [{ role: 'user', content: 'second-longer-message' }], timeoutMs: 2_000 }),
    ]);
    assert.match(r1, /^echo:\d+$/);
    assert.match(r2, /^echo:\d+$/);
    assert.notEqual(r1, r2);
    const drained = await local.drain(1_000);
    assert.equal(drained.drained, true);
    assert.equal(drained.pending, 0);
  } finally {
    await local.drain(1_000);
    db.close();
  }
});

test('Wave 2 P0-1: aborting sync /api/ai/chat and disabling user blocks late direct-write and chat rows', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const admin1 = createUser(db, {
    username: 'p01-admin-1',
    password: 'StrongPassword123!',
    role: 'super_admin',
  });
  createUser(db, {
    username: 'p01-admin-2',
    password: 'StrongPassword123!',
    role: 'super_admin',
  });
  db.prepare("UPDATE users SET ai_policy_json = ? WHERE id = ?").run(
    JSON.stringify({ chat: true, directWrite: true, hostMemory: false, hostDocs: false, allowedModels: [] }),
    admin1.id
  );
  const tok = createUserApiToken(db, {
    userId: admin1.id,
    name: 'p01-full-token',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const bridge = new RelayBridge({ ownerUserId: admin1.id });
  const { app } = createApiApp({ db, relayBridge: bridge });
  const ac = new AbortController();
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      agent: { name: 'Worker', driver: 'fixture' },
    });
    const chatPromise = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: bearer(tok.plainToken),
      signal: ac.signal,
      body: JSON.stringify({
        scopeId: 'global',
        message: 'create task',
        allowDirectApply: true,
      }),
    });
    const task = await bridge.take(500, undefined, INST_A);
    assert.ok(task);
    // Abort sync request and disable initiating user before replying.
    ac.abort();
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(admin1.id);
    await new Promise((r) => setTimeout(r, 20));
    try {
      bridge.reply({
        id: task.id,
        session: task.session,
        instanceId: INST_A,
        text: 'OK\n```wb-suggestions\n[{"actionName":"task.create","intent":"explicit_command","payload":{"title":"MUST_NOT_EXIST"}}]\n```',
      });
    } catch {
      // Expected 409 when abort already cancelled task.
    }
    const res = await Promise.resolve(chatPromise).catch(() => null);
    if (res) assert.notEqual(res.status, 200, 'late reply after revoke/abort must never return 200');
    const chatCount = (db.prepare('SELECT COUNT(*) AS c FROM chat_messages').get() as { c: number }).c;
    const taskCount = (db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE title = 'MUST_NOT_EXIST'").get() as { c: number }).c;
    assert.equal(chatCount, 0, 'zero chat rows written after abort+disable');
    assert.equal(taskCount, 0, 'zero tasks direct-written after abort+disable');
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 P0-3: allowedModels allowlist rejects disallowed model independently of quota guard', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'p03-allowlist',
    password: 'StrongPassword123!',
    role: 'super_admin',
  });
  db.prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?').run(
    JSON.stringify({ chat: true, directWrite: false, hostMemory: false, hostDocs: false, allowedModels: ['model-one'] }),
    user.id
  );
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'p03-tok',
    scopes: ['full'],
    allowDirectWrite: false,
  });
  const bridge = new RelayBridge({ ownerUserId: user.id });
  const { app } = createApiApp({ db, relayBridge: bridge });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-one',
      models: [{ id: 'model-one', label: 'M1' }, { id: 'model-two', label: 'M2' }],
      agent: { name: 'Worker', driver: 'fixture' },
    });
    const res = await app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: bearer(tok.plainToken),
      body: JSON.stringify({ scopeId: 'global', model: 'model-two', message: 'hi' }),
    });
    assert.equal(res.status, 403);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 P1-11: LocalAgentBridge.testConnection with draft never verifies different saved config', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'p111-local-draft',
    password: 'StrongPassword123!',
    role: 'super_admin',
  });
  const actor: Actor = { ...makeActor(owner.id, 'super_admin'), desktopAuth: true };
  const local = new LocalAgentBridge(db, {
    mode: 'standalone',
    allowLoopbackHttp: true,
    allowCli: false,
    ownerUserId: owner.id,
  });
  const saved = {
    mode: 'openai_compat' as const,
    name: 'Saved',
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'saved-model',
    localToken: '',
    cliBin: '',
  };
  db.prepare(
    "INSERT INTO user_settings (user_id, setting_key, value_json, updated_at) VALUES (?, 'local_agent_config', ?, ?)"
  ).run(owner.id, JSON.stringify(saved), new Date().toISOString());
  const http = await import('node:http');
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const liveSaved = {
    ...saved,
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
  };
  db.prepare(
    "UPDATE user_settings SET value_json = ? WHERE user_id = ? AND setting_key = 'local_agent_config'"
  ).run(JSON.stringify(liveSaved), owner.id);
  try {
    const draft = { ...liveSaved, model: 'draft-model' };
    const draftRes = await local.testConnection(draft, owner.id, actor);
    assert.equal(draftRes.ok, true, 'synthetic loopback draft test must succeed');
    assert.equal(local.isVerifiedForActor(actor), false, 'draft success must never verify different saved config');
    const sameRes = await local.testConnection(liveSaved, owner.id, actor);
    assert.equal(sameRes.ok, true, 'same-config test must succeed');
    assert.equal(local.isVerifiedForActor(actor), true, 'same-config success must verify saved config');
  } finally {
    server.close();
    db.close();
  }
});

test('Wave 2 reaudit P0-2: delivered enhanced 1.1 task revoked by same-instance agent:null rejects late reply', async () => {
  const bridge = new RelayBridge({ ownerUserId: 'owner-1' });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: true, hostDocs: true, structuredOutput: true },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'A', agentDisplayName: 'Agent A', driver: 'fx' },
    });
    const askPromise = bridge.askTurn({
      actor: makeActor('owner-1', 'super_admin'),
      scopeId: 'global',
      messages: [{ role: 'user', content: 'hi' }],
      requestedCapability: 'work_assist',
    });
    const taken = await bridge.take(500, undefined, INST_A);
    assert.ok(taken);
    assert.equal(taken.wbCapability, 'work_assist');

    // Revoke agent capability on the same active instance while task is in flight.
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: null,
    });

    await assert.rejects(askPromise);
    assert.throws(
      () => bridge.reply({ id: taken.id, session: taken.session, instanceId: INST_A, text: 'late' }),
      (err: unknown) => (err as { status?: number })?.status === 409
    );
  } finally {
    await bridge.close();
  }
});

test('Wave 2 reaudit P0-3: pinned local route fails closed on config change and explicit restricted overrides owner 1.1', async () => {
  const bridge = new RelayBridge({ ownerUserId: 'owner-1' });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: true, hostDocs: true, structuredOutput: true },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'A', agentDisplayName: 'Agent A', driver: 'fx' },
    });
    const ownerActor = makeActor('owner-1', 'super_admin');
    const askPromise = bridge.askTurn({
      actor: ownerActor,
      scopeId: 'global',
      messages: [{ role: 'user', content: 'hi' }],
      requestedCapability: 'restricted',
    });
    const taken = await bridge.take(500, undefined, INST_A);
    assert.ok(taken);
    assert.equal(taken.wbCapability, 'restricted');
    bridge.reply({ id: taken.id, session: taken.session, instanceId: INST_A, text: 'ok' });
    await askPromise;

    await assert.rejects(
      () =>
        bridge.askTurn({
          actor: ownerActor,
          scopeId: 'global',
          messages: [{ role: 'user', content: 'hi' }],
          pinnedRoute: { source: 'local', configRevision: 'rev-1' },
        }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        return e?.code === 'local_agent_unavailable' || e?.code === 'route_changed' || e?.status === 409;
      }
    );
  } finally {
    await bridge.close();
  }
});

test('Wave 2 reaudit3 P0-2: agent:null releases waiting pollers, cancels ordinary delivered task, and expired heartbeat does not renew lease', async () => {
  let fakeNow = 10_000;
  const bridge = new RelayBridge({ ownerUserId: 'owner-1', now: () => fakeNow });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'A', agentDisplayName: 'Agent A', driver: 'fx' },
    });
    const textAsk = bridge.askTurn({
      actor: makeActor('owner-1', 'super_admin'),
      scopeId: 'global',
      messages: [{ role: 'user', content: 'plain text' }],
      requestedCapability: 'restricted',
      timeoutMs: 2_000,
    });
    const taken = await bridge.take(500, undefined, INST_A);
    assert.ok(taken);

    // Hang a long-polling waiter on the same instance.
    const waiterPromise = bridge.take(5_000, undefined, INST_A);

    // Revoke instance: waiter must resolve null immediately and ordinary task must terminate.
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: null,
    });

    assert.equal(await waiterPromise, null);
    await assert.rejects(textAsk);
    const hb = bridge.heartbeat({ id: taken.id, session: taken.session, instanceId: INST_A, stage: 'thinking' });
    assert.equal(hb.cancel, true);
    assert.throws(
      () => bridge.reply({ id: taken.id, session: taken.session, instanceId: INST_A, text: 'late' }),
      (err: unknown) => (err as { status?: number })?.status === 409
    );

    // Inject clock past deadline before timer fires: heartbeat must return cancel=true and NOT renew lease.
    // Advance clock past onlineWindowMs (120s) so the previous revoked session lease expires cleanly before INST_B registers.
    fakeNow += 120_000;
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_B,
      headerInstanceId: INST_B,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'B', agentDisplayName: 'Agent B', driver: 'fx' },
    });
    const expiringAsk = bridge.askTurn({
      actor: makeActor('owner-1', 'super_admin'),
      scopeId: 'global',
      messages: [{ role: 'user', content: 'expire me' }],
      requestedCapability: 'restricted',
      timeoutMs: 2_000,
    });
    const taken2 = await bridge.take(500, undefined, INST_B);
    assert.ok(taken2);
    fakeNow += 2_500;
    const hbExpired = bridge.heartbeat({ id: taken2.id, session: taken2.session, instanceId: INST_B, stage: 'thinking' });
    assert.equal(hbExpired.cancel, true);
    await assert.rejects(expiringAsk);
  } finally {
    await bridge.close();
  }
});

test('Wave 2 reaudit3 P0-3 & P1-4: /api/ai/chat honors explicit restricted and super_admin check gates eligible', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'p03-owner',
    password: '{{SECRET_u8qff1p2}}',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'owner-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const bridge = new RelayBridge({ ownerUserId: owner.id });
  const { app } = createApiApp({ db, relayBridge: bridge });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: true, hostDocs: true, structuredOutput: false },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'A', agentDisplayName: 'Agent A', driver: 'fx' },
    });
    // Downgrading owner role to member immediately revokes eligible.
    const baseMember = makeActor(owner.id, 'member');
    const memberActor = {
      ...baseMember,
      aiPolicy: { ...baseMember.aiPolicy, hostMemory: true, hostDocs: true },
    };
    assert.equal(bridge.resolveForActor(memberActor).features.memory.eligible, false);
    assert.equal(bridge.resolveForActor(memberActor).features.hostDocs.eligible, false);

    // Owner explicitly requesting restricted must receive restricted with host flags false.
    const chatPromise = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: bearer(tok.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: 'hi', capabilityMode: 'restricted' }),
    });
    const task = await bridge.take(500, undefined, INST_A);
    assert.ok(task);
    assert.equal(task.wbCapability, 'restricted');
    assert.equal(task.wbHostMemory, false);
    assert.equal(task.wbHostDocs, false);
    bridge.reply({ id: task.id, session: task.session, instanceId: INST_A, text: 'ok' });
    const res = await chatPromise;
    assert.equal(res.status, 200);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 reaudit3 P1-1: local cancel settles caller immediately without waiting for slow executor', async () => {
  let releaseExecutor!: () => void;
  const bridge = new RelayBridge({
    ownerUserId: 'owner-1',
    localFallback: {
      isConfigured: () => true,
      getConnectedAgent: () => ({ name: 'local', driver: 'local' }),
      getCatalog: () => ({ defaultModel: 'l1', models: [{ id: 'l1', label: 'L1' }], updatedAt: '' }),
      ask: () => new Promise<string>((resolve) => { releaseExecutor = () => resolve('late'); }),
      cancelAll: () => undefined,
      drain: async () => ({ pending: 0, drained: true }),
    },
  });
  let createdId = '';
  const askPromise = bridge.askTurn({
    actor: makeActor('owner-1', 'super_admin'),
    scopeId: 'global',
    messages: [{ role: 'user', content: 'slow local' }],
    onTaskCreated: (id) => { createdId = id; },
  });
  assert.ok(createdId);
  await Promise.resolve();
  assert.equal(bridge.cancelTask(createdId), true);
  // Caller MUST reject immediately even though releaseExecutor has NOT fired yet.
  await assert.rejects(askPromise, (err: unknown) => (err as Error)?.name === 'AbortError');
  releaseExecutor();
  await bridge.close();
});

test('Wave 2 reaudit3 P1-4: clearAllVerifications rejects late testConnection result', async () => {
  const http = await import('node:http');
  let releaseReply!: () => void;
  const server = http.createServer((_req, res) => {
    releaseReply = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    };
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'epoch-owner', password: '{{SECRET_u8qff1p2}}', role: 'super_admin' });
  const actor: Actor = { ...makeActor(owner.id, 'super_admin'), desktopAuth: true };
  const local = new LocalAgentBridge(db, { mode: 'standalone', allowLoopbackHttp: true, allowCli: false, ownerUserId: owner.id });
  const cfg = {
    mode: 'openai_compat' as const,
    name: 'EpochTest',
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'm1',
    localToken: '',
    cliBin: '',
  };
  db.prepare("INSERT INTO user_settings (user_id, setting_key, value_json, updated_at) VALUES (?, 'local_agent_config', ?, ?)").run(
    owner.id,
    JSON.stringify(cfg),
    new Date().toISOString()
  );
  try {
    const testPromise = local.testConnection(cfg, owner.id, actor);
    await new Promise((r) => setTimeout(r, 30));
    local.clearAllVerifications();
    releaseReply();
    await testPromise;
    assert.equal(local.isVerifiedForActor(actor), false, 'late testConnection must not restore verified=true after clearAllVerifications');
  } finally {
    server.close();
    db.close();
  }
});

test('Wave 2 reaudit4 P0-2: stale 1.1 instanceId rejected after revoke/downgrade and pending task heartbeat rejected', async () => {
  const bridge = new RelayBridge({ ownerUserId: 'owner-1' });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'A', agentDisplayName: 'Agent A', driver: 'fx' },
    });

    // Revoke agent:null -> queue a new task -> old INST_A calling take MUST get 409 and NOT claim the task.
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: null,
    });
    let pendingId = '';
    let pendingSession = '';
    const queuedAsk = bridge.askTurn({
      actor: makeActor('owner-1', 'super_admin'),
      scopeId: 'global',
      messages: [{ role: 'user', content: 'new queued task' }],
      requestedCapability: 'restricted',
      onTaskCreated: (id, session) => {
        pendingId = id;
        pendingSession = session;
      },
    });
    assert.ok(pendingId);
    assert.throws(
      () => bridge.take(0, undefined, INST_A),
      (err: unknown) => (err as { status?: number })?.status === 409
    );
    // Heartbeat on undelivered pending task MUST be rejected 409.
    assert.throws(
      () => bridge.heartbeat({ id: pendingId, session: pendingSession, stage: 'thinking' }),
      (err: unknown) => (err as { status?: number })?.status === 409
    );
    // Headless 1.0 worker can still consume and finish the task.
    const taken = await bridge.take(0);
    assert.ok(taken);
    assert.equal(taken.id, pendingId);
    bridge.reply({ id: taken.id, session: taken.session, text: 'ok' });
    await queuedAsk;
  } finally {
    await bridge.close();
  }
});

test('Wave 2 reaudit4 P0-3: calendar/ledger enforce allowedModels and remote online cancels in-flight local execution', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'r4-model-guard',
    password: '{{SECRET_u8qff1p2}}',
    role: 'member',
  });
  db.prepare(
    `UPDATE users SET ai_policy_json = ? WHERE id = ?`
  ).run(JSON.stringify({ chat: true, allowedModels: ['model-one'] }), user.id);
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'r4-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const bridge = new RelayBridge({ ownerUserId: user.id });
  const { app } = createApiApp({ db, relayBridge: bridge });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_A,
      headerInstanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-two',
      models: [{ id: 'model-one', label: 'M1' }, { id: 'model-two', label: 'M2' }],
      agent: { name: 'Worker', agentDisplayName: 'Worker', driver: 'fx' },
    });
    const calRes = await app.request('http://127.0.0.1/api/calendar/parse-nl', {
      method: 'POST',
      headers: bearer(tok.plainToken),
      body: JSON.stringify({ text: '明天下午3点开会', mode: 'ai', model: 'model-two' }),
    });
    assert.equal(calRes.status, 403);
    const ledgerRes = await app.request('http://127.0.0.1/api/review/effort-ledger/advice', {
      method: 'POST',
      headers: bearer(tok.plainToken),
      body: JSON.stringify({ period: 'week' }),
    });
    assert.equal(ledgerRes.status, 403);
  } finally {
    await bridge.close();
    db.close();
  }

  // Remote coming online cancels in-flight local execution and rejects stale local success.
  let releaseLocal!: () => void;
  const localBridge = new RelayBridge({
    ownerUserId: 'owner-1',
    localFallback: {
      isConfigured: () => true,
      getConnectedAgent: () => ({ name: 'local', driver: 'local' }),
      getCatalog: () => ({ defaultModel: 'local-agent', models: [{ id: 'local-agent', label: 'Local' }], updatedAt: '' }),
      ask: () => new Promise<string>((resolve) => { releaseLocal = () => resolve('stale-local'); }),
      cancelAll: () => undefined,
      drain: async () => ({ pending: 0, drained: true }),
    },
  });
  try {
    const localAsk = localBridge.askTurn({
      actor: makeActor('owner-1', 'super_admin'),
      scopeId: 'global',
      messages: [{ role: 'user', content: 'hi' }],
    });
    await new Promise((r) => setTimeout(r, 15));
    localBridge.updateCatalog({
      protocolVersion: '1.1',
      instanceId: INST_B,
      headerInstanceId: INST_B,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'Remote', agentDisplayName: 'Remote', driver: 'fx' },
    });
    releaseLocal();
    await assert.rejects(localAsk, (err: unknown) => (err as { code?: string })?.code === 'route_changed');
  } finally {
    await localBridge.close();
  }
});

test('Wave 2 reaudit4 P1-1: synchronous cancel inside onTaskCreated rejects immediately with 0 executor calls', async () => {
  let execCalls = 0;
  const bridge = new RelayBridge({
    ownerUserId: 'owner-1',
    localFallback: {
      isConfigured: () => true,
      getConnectedAgent: () => ({ name: 'local', driver: 'local' }),
      getCatalog: () => ({ defaultModel: 'local-agent', models: [{ id: 'local-agent', label: 'Local' }], updatedAt: '' }),
      ask: async () => {
        execCalls += 1;
        return 'should-not-run';
      },
      cancelAll: () => undefined,
      drain: async () => ({ pending: 0, drained: true }),
    },
  });
  try {
    const askPromise = bridge.askTurn({
      actor: makeActor('owner-1', 'super_admin'),
      scopeId: 'global',
      messages: [{ role: 'user', content: 'sync cancel' }],
      onTaskCreated: (id) => {
        bridge.cancelTask(id);
      },
    });
    await assert.rejects(askPromise, (err: unknown) => (err as Error)?.name === 'AbortError');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(execCalls, 0);
  } finally {
    await bridge.close();
  }
});

test('Wave 2 reaudit4 P1-4: regular ask() honors verification epoch and defaultModelForMode matches virtual defaults', async () => {
  const http = await import('node:http');
  let releaseReply!: () => void;
  let markArrived!: () => void;
  const arrived = new Promise<void>((resolve) => {
    markArrived = resolve;
  });
  let requestCount = 0;
  const server = http.createServer((_req, res) => {
    requestCount += 1;
    markArrived();
    releaseReply = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    };
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'epoch-ask', password: '{{SECRET_u8qff1p2}}', role: 'super_admin' });
  const actor: Actor = { ...makeActor(owner.id, 'super_admin'), desktopAuth: true };
  const local = new LocalAgentBridge(db, { mode: 'standalone', allowLoopbackHttp: true, allowCli: false, ownerUserId: owner.id });
  const cfg = {
    mode: 'openai_compat' as const,
    name: 'EpochAsk',
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: '',
    localToken: '',
    cliBin: '',
  };
  db.prepare("INSERT INTO user_settings (user_id, setting_key, value_json, updated_at) VALUES (?, 'local_agent_config', ?, ?)").run(
    owner.id,
    JSON.stringify(cfg),
    new Date().toISOString()
  );
  try {
    const snap = local.getResolvedSnapshot(actor);
    assert.equal(snap.catalog.defaultModel, 'local-agent');
    const askPromise = local.ask({
      userId: owner.id,
      actor,
      messages: [{ role: 'user', content: 'hi' }],
    });
    await arrived;
    assert.equal(requestCount, 1);
    local.clearAllVerifications();
    releaseReply();
    await askPromise;
    assert.equal(local.isVerifiedForActor(actor), false, 'late ask() must not restore verified=true after clearAllVerifications');
  } finally {
    server.close();
    db.close();
  }
});

// =========================================================================
// Wave 2 fifth-pass synchronized regression tests (reaudit4 P0-3, P1, P1-4, Widget origin)
// =========================================================================

function updateUserAiPolicy(
  db: ReturnType<typeof openDatabase>,
  userId: string,
  patch: Record<string, unknown>
): void {
  const row = db
    .prepare('SELECT ai_policy_json FROM users WHERE id = ?')
    .get(userId) as { ai_policy_json: string };
  const current = JSON.parse(row.ai_policy_json || '{}') as Record<string, unknown>;
  db.prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?').run(
    JSON.stringify({ ...current, ...patch }),
    userId
  );
}

function makeSlowJsonRequest(
  url: string,
  payload: unknown,
  headers: Record<string, string>
): { request: Request; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      await gate;
      controller.enqueue(encoded);
      controller.close();
    },
  });
  const request = new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  return { request, release };
}

test('Wave 2 fifth P0-3: chat re-authorizes across slow body, queued delivery, and in-flight reply while preserving valid flow', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'p03-chat', password: '{{SECRET_u8qff1p2}}', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'p03-chat-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  updateUserAiPolicy(db, owner.id, {
    chat: true,
    directWrite: true,
    hostMemory: false,
    hostDocs: true,
    allowedModels: ['model-1'],
  });
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  const register11 = () =>
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: true, hostDocs: true, structuredOutput: false },
      defaultModel: 'model-1',
      models: [
        { id: 'model-1', label: 'Model 1' },
        { id: 'model-2', label: 'Model 2' },
      ],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });
  try {
    register11();

    // 1. Positive control: model-1 + hostDocs allowed throughout.
    const okReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopeId: 'global', message: 'hello ok', model: 'model-1' }),
    });
    await new Promise((r) => setTimeout(r, 15));
    const okTask = await bridge.take(100, undefined, INST_A);
    assert.ok(okTask, 'valid chat task should be delivered');
    assert.equal(okTask.wbModel, 'model-1');
    assert.equal(okTask.wbHostDocs, true);
    bridge.reply({ id: okTask.id, session: okTask.session, instanceId: INST_A, text: 'ok reply' });
    const okRes = await okReq;
    assert.equal(okRes.status, 200);
    const countAfterOk = (db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?').get(owner.id) as { c: number }).c;
    assert.equal(countAfterOk, 2);

    // 2. Queued delivery: narrow allowedModels + revoke hostDocs before /take -> 0 delivery, 403, 0 new rows.
    const qReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopeId: 'global', message: 'queued revoked', model: 'model-1' }),
    });
    await new Promise((r) => setTimeout(r, 15));
    updateUserAiPolicy(db, owner.id, { hostDocs: false, allowedModels: ['model-2'] });
    const qTask = await bridge.take(20, undefined, INST_A);
    assert.equal(qTask, null, 'revoked queued chat task must NOT be delivered');
    const qRes = await qReq;
    assert.equal(qRes.status, 403);
    const countAfterQ = (db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?').get(owner.id) as { c: number }).c;
    assert.equal(countAfterQ, 2, 'revoked queued chat must not write history');

    // 3. In-flight delivered reply: revoke hostDocs + narrow model after /take, before /reply -> reply rejected, 403, 0 new rows.
    updateUserAiPolicy(db, owner.id, { hostDocs: true, allowedModels: ['model-1'] });
    const dReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopeId: 'global', message: 'delivered revoked', model: 'model-1' }),
    });
    await new Promise((r) => setTimeout(r, 15));
    const dTask = await bridge.take(100, undefined, INST_A);
    assert.ok(dTask, 'task delivered while permitted');
    updateUserAiPolicy(db, owner.id, { hostDocs: false, allowedModels: ['model-2'] });
    assert.throws(
      () => bridge.reply({ id: dTask.id, session: dTask.session, instanceId: INST_A, text: 'stale reply' }),
      /authorization|409|expired/i
    );
    const dRes = await dReq;
    assert.equal(dRes.status, 403);
    const countAfterD = (db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?').get(owner.id) as { c: number }).c;
    assert.equal(countAfterD, 2, 'revoked in-flight chat must not write history');

    // 4. Slow body parse: revoke ai.chat while body stream is paused -> 403, 0 delivery, 0 new rows.
    updateUserAiPolicy(db, owner.id, { chat: true, hostDocs: true, allowedModels: ['model-1'] });
    const slow = makeSlowJsonRequest(
      'http://127.0.0.1/api/ai/chat',
      { scopeId: 'global', message: 'slow body revoked', model: 'model-1' },
      bearer(tok.plainToken)
    );
    const slowPromise = app.request(slow.request);
    await new Promise((r) => setTimeout(r, 15));
    updateUserAiPolicy(db, owner.id, { chat: false });
    slow.release();
    const slowRes = await slowPromise;
    assert.equal(slowRes.status, 403);
    assert.equal(await bridge.take(20, undefined, INST_A), null, 'slow body revoked must not queue');
    const countAfterSlow = (db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?').get(owner.id) as { c: number }).c;
    assert.equal(countAfterSlow, 2);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 fifth P0-3: calendar parse-nl and workspace-ai test re-authorize across slow body and queued delivery', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'p03-other', password: '{{SECRET_u8qff1p2}}', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'p03-other-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  updateUserAiPolicy(db, owner.id, { chat: true, allowedModels: ['model-1'] });
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [
        { id: 'model-1', label: 'Model 1' },
        { id: 'model-2', label: 'Model 2' },
      ],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    // Calendar positive control
    const calOkReq = app.request('http://127.0.0.1/api/calendar/parse-nl', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '明天下午3点开会', mode: 'ai', model: 'model-1' }),
    });
    await new Promise((r) => setTimeout(r, 15));
    const calOkTask = await bridge.take(100, undefined, INST_A);
    assert.ok(calOkTask);
    bridge.reply({
      id: calOkTask.id,
      session: calOkTask.session,
      instanceId: INST_A,
      text: JSON.stringify({ items: [{ title: '周会', startDate: '2026-12-28', endDate: '2026-12-28', startTime: '15:00', endTime: '16:00' }] }),
    });
    const calOkRes = await calOkReq;
    assert.equal(calOkRes.status, 200);

    // Calendar slow body narrowing
    const calSlow = makeSlowJsonRequest(
      'http://127.0.0.1/api/calendar/parse-nl',
      { text: '明天下午4点对齐', mode: 'ai', model: 'model-1' },
      bearer(tok.plainToken)
    );
    const calSlowPromise = app.request(calSlow.request);
    await new Promise((r) => setTimeout(r, 15));
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
    calSlow.release();
    const calSlowRes = await calSlowPromise;
    assert.equal(calSlowRes.status, 403);
    assert.equal(await bridge.take(20, undefined, INST_A), null, 'calendar slow body revoked must not deliver');

    // Calendar queued delivery narrowing
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-1'] });
    const calQReq = app.request('http://127.0.0.1/api/calendar/parse-nl', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '明天下午5点评审', mode: 'ai', model: 'model-1' }),
    });
    await new Promise((r) => setTimeout(r, 15));
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
    assert.equal(await bridge.take(20, undefined, INST_A), null, 'calendar queued revoked must not deliver');
    const calQRes = await calQReq;
    assert.equal(calQRes.status, 403);

    // workspace-ai /settings/ai/test queued delivery narrowing
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-1'] });
    const testQReq = app.request('http://127.0.0.1/api/settings/ai/test', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot: 'chat', model: 'model-1' }),
    });
    await new Promise((r) => setTimeout(r, 15));
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
    assert.equal(await bridge.take(20, undefined, INST_A), null, 'ai/test queued revoked must not deliver');
    const testQRes = await testQReq;
    assert.equal(testQRes.status, 403);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 fifth P1: take, model-only catalog update, and config A->B->A immediately cancel in-flight local execution; same-catalog renewal does not abort remote task', async () => {
  const http = await import('node:http');
  let nowMs = 1_000_000;
  let releaseLocal!: () => void;
  let markLocalArrived!: () => void;
  let localArrived = new Promise<void>((resolve) => {
    markLocalArrived = resolve;
  });
  const resetLocalBarrier = () => {
    localArrived = new Promise<void>((resolve) => {
      markLocalArrived = resolve;
    });
  };
  const server = http.createServer((_req, res) => {
    const done = markLocalArrived;
    done();
    releaseLocal = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'stale-local-ok' } }] }));
    };
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'p1-route-inv', password: '{{SECRET_u8qff1p2}}', role: 'super_admin' });
  const actor: Actor = { ...makeActor(owner.id, 'super_admin'), desktopAuth: true };
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000, now: () => nowMs });
  const { actionEngine } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'standalone', allowLoopbackHttp: true, allowCli: false, ownerUserId: owner.id },
  });
  const cfgA = {
    mode: 'openai_compat',
    name: 'LocalA',
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'local-a',
  };
  const cfgB = {
    mode: 'openai_compat',
    name: 'LocalB',
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'local-b',
  };
  try {
    actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: cfgA },
    });

    // Case 1: remote take() arrives -> local task immediately cancelled, late reply after remote expiry rejected.
    resetLocalBarrier();
    const p1 = bridge.ask({ actor, scopeId: 'global', messages: [{ role: 'user', content: 'q1' }] });
    await localArrived;
    await bridge.take(0);
    nowMs += 10_000; // remote window expires before local replies
    releaseLocal();
    await assert.rejects(p1, (err: unknown) => err instanceof Error && /route_changed|已取消|已切换/.test(`${(err as { code?: string }).code ?? ''} ${err.message}`));

    // Case 2: remote model-only updateCatalog (no agent field) -> local task immediately cancelled.
    resetLocalBarrier();
    const p2 = bridge.ask({ actor, scopeId: 'global', messages: [{ role: 'user', content: 'q2' }] });
    await localArrived;
    bridge.updateCatalog({ defaultModel: 'remote-m', models: [{ id: 'remote-m', label: 'Remote M' }] });
    nowMs += 10_000; // remote window expires
    releaseLocal();
    await assert.rejects(p2, (err: unknown) => err instanceof Error && /route_changed|已取消|已切换/.test(`${(err as { code?: string }).code ?? ''} ${err.message}`));

    // Case 3: config A -> B -> A via app_setting.update -> old A task cancelled and rejected even after returning to A.
    resetLocalBarrier();
    const p3 = bridge.ask({ actor, scopeId: 'global', messages: [{ role: 'user', content: 'q3' }] });
    await localArrived;
    actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: cfgB },
    });
    actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: cfgA },
    });
    releaseLocal();
    await assert.rejects(p3, (err: unknown) => err instanceof Error && /route_changed|已变更|已取消/.test(`${(err as { code?: string }).code ?? ''} ${err.message}`));

    // Case 4: same-catalog renewal while remote task is in-flight does NOT interrupt it.
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'remote-m',
      models: [{ id: 'remote-m', label: 'Remote M' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });
    const remoteReq = bridge.ask({ actor, scopeId: 'global', messages: [{ role: 'user', content: 'remote-ok' }] });
    const remoteTask = await bridge.take(100, undefined, INST_A);
    assert.ok(remoteTask);
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'remote-m',
      models: [{ id: 'remote-m', label: 'Remote M' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });
    bridge.reply({ id: remoteTask.id, session: remoteTask.session, instanceId: INST_A, text: 'remote-success' });
    assert.equal(await remoteReq, 'remote-success');
  } finally {
    await bridge.close();
    server.close();
    db.close();
  }
});

test('Wave 2 fifth P1-4: stale config A test error or empty reply never clears verified config B; same-version failure clears', async () => {
  const http = await import('node:http');
  let releaseAError!: () => void;
  let releaseAEmpty!: () => void;
  let markAErrorArrived!: () => void;
  let markAEmptyArrived!: () => void;
  const aErrorArrived = new Promise<void>((r) => { markAErrorArrived = r; });
  const aEmptyArrived = new Promise<void>((r) => { markAEmptyArrived = r; });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      if (raw.includes('model-a-err')) {
        markAErrorArrived();
        releaseAError = () => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'boom' } }));
        };
        return;
      }
      if (raw.includes('model-a-empty')) {
        markAEmptyArrived();
        releaseAEmpty = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '   ' } }] }));
        };
        return;
      }
      if (raw.includes('model-b-fail')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'b failed' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'p14-user', password: '{{SECRET_u8qff1p2}}', role: 'super_admin' });
  const actor: Actor = { ...makeActor(owner.id, 'super_admin'), desktopAuth: true };
  const local = new LocalAgentBridge(db, { mode: 'standalone', allowLoopbackHttp: true, allowCli: false, ownerUserId: owner.id });
  const saveCfg = (model: string) => {
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'local_agent_config', ?, ?)
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(
      owner.id,
      JSON.stringify({ mode: 'openai_compat', name: 'P14', endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, model, localToken: '', cliBin: '' }),
      new Date().toISOString()
    );
  };
  try {
    // 1. A throws 500 after B succeeded -> B stays verified.
    saveCfg('model-a-err');
    const tA1 = local.testConnection(undefined, owner.id, actor);
    await aErrorArrived;
    saveCfg('model-b-ok');
    const tB1 = await local.testConnection(undefined, owner.id, actor);
    assert.equal(tB1.ok, true);
    assert.equal(local.isVerifiedForActor(actor), true);
    releaseAError();
    const resA1 = await tA1;
    assert.equal(resA1.ok, false);
    assert.equal(local.isVerifiedForActor(actor), true, 'stale A 500 must NOT clear verified B');

    // 2. A returns empty reply after B succeeded -> B stays verified.
    saveCfg('model-a-empty');
    const tA2 = local.testConnection(undefined, owner.id, actor);
    await aEmptyArrived;
    saveCfg('model-b-ok');
    const tB2 = await local.testConnection(undefined, owner.id, actor);
    assert.equal(tB2.ok, true);
    assert.equal(local.isVerifiedForActor(actor), true);
    releaseAEmpty();
    const resA2 = await tA2;
    assert.equal(resA2.ok, false);
    assert.equal(local.isVerifiedForActor(actor), true, 'stale A empty reply must NOT clear verified B');

    // 3. Same-version failure clears verified.
    saveCfg('model-b-fail');
    const tB3 = await local.testConnection(undefined, owner.id, actor);
    assert.equal(tB3.ok, false);
    assert.equal(local.isVerifiedForActor(actor), false, 'same-version failure must clear verified');
  } finally {
    server.close();
    db.close();
  }
});

test('Wave 2 fifth P1-4: GET /api/settings/ai reads local config at most once when remote is online', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'p14-noread', password: '{{SECRET_u8qff1p2}}', role: 'super_admin' });
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const sessId = 'p14-noread-session';
  db.prepare(
    `INSERT INTO sessions (id, user_id, csrf_token, user_agent, desktop_auth, expires_at, created_at)
     VALUES (?, ?, 'csrf-tok', 'test', 1, ?, ?)`
  ).run(sessId, owner.id, new Date(Date.now() + 3600_000).toISOString(), new Date().toISOString());
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'standalone', allowLoopbackHttp: true, allowCli: false, ownerUserId: owner.id },
  });
  let localReads = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql.includes('user_settings') && sql.includes('setting_key')) {
      const stmt = origPrepare(sql);
      const isLiteralLocalAgent = sql.includes('local_agent_config');
      return new Proxy(stmt, {
        get(target, prop) {
          if (prop === 'get') {
            return (...args: unknown[]) => {
              if (isLiteralLocalAgent || args.includes('local_agent_config')) localReads += 1;
              return (target.get as (...a: unknown[]) => unknown)(...args);
            };
          }
          const val = Reflect.get(target, prop);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }
    return origPrepare(sql);
  }) as typeof db.prepare;
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'remote-m',
      models: [{ id: 'remote-m', label: 'Remote M' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });
    localReads = 0;
    const res = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: { Cookie: `wb_session=${sessId}` },
    });
    assert.equal(res.status, 200);
    assert.equal(localReads, 1, `expected exactly 1 local_agent_config DB read when remote is online, got ${localReads}`);
  } finally {
    db.prepare = origPrepare;
    await bridge.close();
    db.close();
  }
});

test('Wave 2 fifth Widget origin contract: omit identity.origin without trusted public origin; ignore forwarded headers; use WB_PUBLIC_ORIGIN when valid', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'widget-origin', password: '{{SECRET_u8qff1p2}}', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'widget-origin-tok',
    scopes: ['full'],
    allowDirectWrite: false,
  });
  const bridge = new RelayBridge({ ownerUserId: owner.id });
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  const prevOrigin = process.env.WB_PUBLIC_ORIGIN;
  try {
    // 1. No WB_PUBLIC_ORIGIN, spoofed proxy headers -> omit identity.origin.
    delete process.env.WB_PUBLIC_ORIGIN;
    const r1 = await app.request('http://127.0.0.1/api/widget/bootstrap?date=2026-12-28&tz=Asia/Shanghai', {
      headers: {
        ...bearer(tok.plainToken),
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.example',
      },
    });
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as { identity: Record<string, unknown> };
    assert.equal('origin' in b1.identity, false, 'must omit identity.origin when no trusted public origin is configured');
    assert.equal(b1.identity.userId, owner.id);
    assert.equal(typeof b1.identity.tenantId, 'string');

    // 2. Trusted WB_PUBLIC_ORIGIN set -> return normalized origin, ignore spoofed proxy headers.
    process.env.WB_PUBLIC_ORIGIN = 'https://wb.example.com/some/path';
    const r2 = await app.request('http://127.0.0.1/api/widget/bootstrap?date=2026-12-28&tz=Asia/Shanghai', {
      headers: {
        ...bearer(tok.plainToken),
        'X-Forwarded-Proto': 'http',
        'X-Forwarded-Host': 'evil.example',
      },
    });
    assert.equal(r2.status, 200);
    const b2 = (await r2.json()) as { identity: Record<string, unknown> };
    assert.equal(b2.identity.origin, 'https://wb.example.com');
    assert.equal(b2.identity.userId, owner.id);

    // 3. Invalid WB_PUBLIC_ORIGIN -> omit identity.origin.
    process.env.WB_PUBLIC_ORIGIN = 'https://user:pass@wb.example.com';
    const r3 = await app.request('http://127.0.0.1/api/widget/bootstrap?date=2026-12-28&tz=Asia/Shanghai', {
      headers: bearer(tok.plainToken),
    });
    assert.equal(r3.status, 200);
    const b3 = (await r3.json()) as { identity: Record<string, unknown> };
    assert.equal('origin' in b3.identity, false);
    assert.equal(b3.identity.userId, owner.id);
  } finally {
    if (prevOrigin === undefined) delete process.env.WB_PUBLIC_ORIGIN;
    else process.env.WB_PUBLIC_ORIGIN = prevOrigin;
    await bridge.close();
    db.close();
  }
});

// =========================================================================
// Wave 2 sixth-pass (reaudit5) synchronized regression tests
// =========================================================================

function createQueuedBarrier(bridge: RelayBridge): { waitQueued: () => Promise<void>; reset: () => void } {
  const origAskTurn = bridge.askTurn.bind(bridge);
  let resolveQueued!: () => void;
  let queued = new Promise<void>((r) => { resolveQueued = r; });
  bridge.askTurn = ((options: Parameters<RelayBridge['askTurn']>[0]) => {
    const origCreated = options.onTaskCreated;
    return origAskTurn({
      ...options,
      onTaskCreated: (id, session) => {
        origCreated?.(id, session);
        queueMicrotask(() => resolveQueued());
      },
    });
  }) as RelayBridge['askTurn'];
  return {
    waitQueued: () => queued,
    reset: () => {
      queued = new Promise<void>((r) => { resolveQueued = r; });
    },
  };
}

test('Wave 2 sixth P0-1: ledger advice and capture triage reject revoked authorization with zero writes and preserve valid flow', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r6-p01-biz', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'r6-p01-biz-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  updateUserAiPolicy(db, owner.id, { chat: true, allowedModels: ['model-1'] });
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [
        { id: 'model-1', label: 'Model 1' },
        { id: 'model-2', label: 'Model 2' },
      ],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    // 1. Ledger advice: positive control
    barrier.reset();
    const lOkReq = app.request('http://127.0.0.1/api/review/effort-ledger/advice', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ period: 'week', date: '2026-12-28' }),
    });
    await barrier.waitQueued();
    const lOkTask = await bridge.take(100, undefined, INST_A);
    assert.ok(lOkTask);
    bridge.reply({ id: lOkTask.id, session: lOkTask.session, instanceId: INST_A, text: '建议一：上午集中处理核心项目任务' });
    const lOkRes = await lOkReq;
    assert.equal(lOkRes.status, 200);
    const lOkBody = (await lOkRes.json()) as { source: string };
    assert.equal(lOkBody.source, 'ai');

    // 2. Ledger advice: queued -> narrow model before /take -> 0 delivery, 403
    barrier.reset();
    const lQReq = app.request('http://127.0.0.1/api/review/effort-ledger/advice', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ period: 'week', date: '2026-12-28' }),
    });
    await barrier.waitQueued();
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
    assert.equal(await bridge.take(0, undefined, INST_A), null, 'revoked queued ledger task must NOT be delivered');
    const lQRes = await lQReq;
    assert.equal(lQRes.status, 403);

    // 3. Ledger advice: delivered -> narrow model before /reply -> reply rejected 409, HTTP 403
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-1'] });
    barrier.reset();
    const lDReq = app.request('http://127.0.0.1/api/review/effort-ledger/advice', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ period: 'week', date: '2026-12-28' }),
    });
    await barrier.waitQueued();
    const lDTask = await bridge.take(100, undefined, INST_A);
    assert.ok(lDTask);
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
    assert.throws(
      () => bridge.reply({ id: lDTask.id, session: lDTask.session, instanceId: INST_A, text: '过期工时建议内容应当被拒收' }),
      /authorization|409|expired/i
    );
    const lDRes = await lDReq;
    assert.equal(lDRes.status, 403);

    // 4. Capture triage: delivered -> narrow model before /reply -> reply rejected 409, HTTP 403, 0 inbox_suggestions written
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-1'] });
    const capId = 'cap_r6_test_1';
    db.prepare(
      `INSERT INTO captures (id, owner_id, content, source, status, created_at, updated_at)
       VALUES (?, ?, ?, 'web', 'pending', ?, ?)`
    ).run(capId, owner.id, 'R6合成捕获待分拣内容', new Date().toISOString(), new Date().toISOString());
    const suggBefore = (db.prepare('SELECT COUNT(*) AS c FROM inbox_suggestions WHERE user_id = ?').get(owner.id) as { c: number }).c;

    barrier.reset();
    const cDReq = app.request('http://127.0.0.1/api/captures/triage', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ captureIds: [capId] }),
    });
    await barrier.waitQueued();
    const cDTask = await bridge.take(100, undefined, INST_A);
    assert.ok(cDTask);
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
    assert.throws(
      () => bridge.reply({
        id: cDTask.id,
        session: cDTask.session,
        instanceId: INST_A,
        text: JSON.stringify([{ captureId: capId, actionName: 'task.create', projectId: null, payload: { title: '不应写入的建议' }, summaryZh: '不应写入' }]),
      }),
      /authorization|409|expired/i
    );
    const cDRes = await cDReq;
    assert.equal(cDRes.status, 403);
    const suggAfter = (db.prepare('SELECT COUNT(*) AS c FROM inbox_suggestions WHERE user_id = ?').get(owner.id) as { c: number }).c;
    assert.equal(suggAfter, suggBefore, 'revoked capture triage must NOT write inbox_suggestions (even via fallback)');
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 sixth P0-1: global scope chat tracks referenced and implicit active projects and cancels on isolation', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r6-p01-proj', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'r6-p01-proj-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const projId = 'proj_r6_secret';
  db.prepare(
    `INSERT INTO projects (id, owner_id, name, client, stage, risk, status, visibility, ai_scope_policy, version, created_at, updated_at)
     VALUES (?, ?, 'R6绝密合成项目', '测试客户', 'active', 'normal', 'active', 'private', 'normal', 1, ?, ?)`
  ).run(projId, owner.id, new Date().toISOString(), new Date().toISOString());
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    // Global scope referencing project -> isolate before /take -> 0 delivery, 403, 0 chat rows.
    barrier.reset();
    const gReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopeId: 'global', message: '总结项目', referencedProjectIds: [projId], model: 'model-1' }),
    });
    await barrier.waitQueued();
    db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = ?`).run(projId);
    assert.equal(await bridge.take(0, undefined, INST_A), null, 'global chat referencing newly isolated project must NOT be delivered');
    const gRes = await gReq;
    assert.equal(gRes.status, 403);
    const chatCount = (db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?').get(owner.id) as { c: number }).c;
    assert.equal(chatCount, 0);

    // Positive control: project allowed again -> 200.
    db.prepare(`UPDATE projects SET ai_scope_policy = 'normal' WHERE id = ?`).run(projId);
    barrier.reset();
    const okReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopeId: 'global', message: '总结项目', referencedProjectIds: [projId], model: 'model-1' }),
    });
    await barrier.waitQueued();
    const okTask = await bridge.take(100, undefined, INST_A);
    assert.ok(okTask);
    bridge.reply({ id: okTask.id, session: okTask.session, instanceId: INST_A, text: 'ok summary' });
    const okRes = await okReq;
    assert.equal(okRes.status, 200);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 sixth P1 #2: calendar parse-nl resolves default model from channel snapshot before allowlist check', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r6-p12-cal', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'r6-p12-cal-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  updateUserAiPolicy(db, owner.id, { chat: true, allowedModels: ['model-1'] });
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    // Omitting model when catalog defaultModel === allowedModels[0] MUST succeed (200)
    barrier.reset();
    const calReq = app.request('http://127.0.0.1/api/calendar/parse-nl', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '明天下午3点开会', mode: 'ai' }),
    });
    await barrier.waitQueued();
    const calTask = await bridge.take(100, undefined, INST_A);
    assert.ok(calTask);
    assert.equal(calTask.wbModel, 'model-1');
    bridge.reply({
      id: calTask.id,
      session: calTask.session,
      instanceId: INST_A,
      text: JSON.stringify({ items: [{ title: '例会', startDate: '2026-12-28', endDate: '2026-12-28', startTime: '15:00', endTime: '16:00' }] }),
    });
    const calRes = await calReq;
    assert.equal(calRes.status, 200);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 sixth P1 #3: dryRun local_agent_config update does not cancel in-flight local request or bump route revision', async () => {
  const http = await import('node:http');
  let releaseLocal!: () => void;
  let markLocalArrived!: () => void;
  const localArrived = new Promise<void>((r) => { markLocalArrived = r; });
  const server = http.createServer((_req, res) => {
    markLocalArrived();
    releaseLocal = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'dryrun-ok' } }] }));
    };
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r6-p13-dry', password: 'password123', role: 'super_admin' });
  const actor: Actor = { ...makeActor(owner.id, 'super_admin'), desktopAuth: true };
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const { actionEngine } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'standalone', allowLoopbackHttp: true, allowCli: false, ownerUserId: owner.id },
  });
  const cfgA = { mode: 'openai_compat', name: 'LocalA', endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'local-a' };
  const cfgB = { mode: 'openai_compat', name: 'LocalB', endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'local-b' };
  try {
    actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: cfgA },
    });
    const revBefore = bridge.getLocalRouteRevision();
    const askPromise = bridge.ask({ actor, scopeId: 'global', messages: [{ role: 'user', content: 'hi' }] });
    await localArrived;

    // dryRun=true MUST NOT bump revision or abort the active request.
    actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      dryRun: true,
      payload: { key: 'local_agent_config', value: cfgB },
    });
    assert.equal(bridge.getLocalRouteRevision(), revBefore, 'dryRun must NOT advance localRouteRevision');

    // Same-value save MUST NOT bump revision either.
    actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: cfgA },
    });
    assert.equal(bridge.getLocalRouteRevision(), revBefore, 'same-value save must NOT advance localRouteRevision');

    releaseLocal();
    assert.equal(await askPromise, 'dryrun-ok');
  } finally {
    await bridge.close();
    server.close();
    db.close();
  }
});

test('Wave 2 sixth P2: same-fingerprint testConnection failure after success clears verified flag', async () => {
  const http = await import('node:http');
  let failNext = false;
  const server = http.createServer((_req, res) => {
    if (failNext) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'temporary failure' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r6-samefp', password: 'password123', role: 'super_admin' });
  const actor: Actor = { ...makeActor(owner.id, 'super_admin'), desktopAuth: true };
  const local = new LocalAgentBridge(db, { mode: 'standalone', allowLoopbackHttp: true, allowCli: false, ownerUserId: owner.id });
  const cfg = {
    mode: 'openai_compat' as const,
    name: 'SameFP',
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'same-model',
    localToken: '',
    cliBin: '',
  };
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, 'local_agent_config', ?, ?)`
  ).run(owner.id, JSON.stringify(cfg), new Date().toISOString());
  try {
    const okRes = await local.testConnection(undefined, owner.id, actor);
    assert.equal(okRes.ok, true);
    assert.equal(local.isVerifiedForActor(actor), true);

    // Same exact saved config / fingerprint fails now -> MUST clear verified flag.
    failNext = true;
    const failRes = await local.testConnection(undefined, owner.id, actor);
    assert.equal(failRes.ok, false);
    assert.equal(local.isVerifiedForActor(actor), false, 'same-fingerprint failure must clear verified');
  } finally {
    server.close();
    db.close();
  }
});

// =========================================================================
// Wave 2 seventh-pass (reaudit6) synchronized regression tests
// =========================================================================

function seedProjectsForR7(
  db: ReturnType<typeof openDatabase>,
  ownerId: string,
  count: number,
  targetId: string,
  targetName: string
): void {
  const baseTs = Date.parse('2026-12-01T00:00:00.000Z');
  const insert = db.prepare(
    `INSERT INTO projects (id, owner_id, name, client, stage, risk, status, visibility, ai_scope_policy, version, created_at, updated_at)
     VALUES (?, ?, ?, '测试客户', 'active', 'normal', 'active', 'private', 'normal', 1, ?, ?)`
  );
  // Seed `count` newer projects so `targetId` is strictly OUTSIDE the top-15 active projects list.
  for (let i = 0; i < count; i += 1) {
    const ts = new Date(baseTs + (i + 10) * 60_000).toISOString();
    insert.run(`prj_r7_filler_${String(i).padStart(2, '0')}`, ownerId, `填充项目${i}`, ts, ts);
  }
  const oldTs = new Date(baseTs).toISOString();
  insert.run(targetId, ownerId, targetName, oldTs, oldTs);
}

test('Wave 2 seventh P0-1(a): page context project outside top-15 is tracked and cancels on isolation', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r7-page-ctx', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'r7-page-ctx-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const targetId = 'prj_r7_page_target';
  const targetName = 'R7页面非前15绝密目标项目';
  seedProjectsForR7(db, owner.id, 17, targetId, targetName);
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    // Queue global chat with uiContext focused on the non-top-15 project.
    barrier.reset();
    const req = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeId: 'global',
        message: '看看当前页面项目进展',
        model: 'model-1',
        uiContext: { view: 'projects', focusedEntityType: 'project', focusedEntityId: targetId },
      }),
    });
    await barrier.waitQueued();
    db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = ?`).run(targetId);
    assert.equal(await bridge.take(0, undefined, INST_A), null, 'page-context non-top-15 project must block delivery on isolation');
    const res = await req;
    assert.equal(res.status, 403);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?').get(owner.id) as { c: number }).c, 0);

    // Positive control: restore normal policy -> 200.
    db.prepare(`UPDATE projects SET ai_scope_policy = 'normal' WHERE id = ?`).run(targetId);
    barrier.reset();
    const okReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeId: 'global',
        message: '看看当前页面项目进展',
        model: 'model-1',
        uiContext: { view: 'projects', focusedEntityType: 'project', focusedEntityId: targetId },
      }),
    });
    await barrier.waitQueued();
    const okTask = await bridge.take(100, undefined, INST_A);
    assert.ok(okTask);
    assert.ok(JSON.stringify(okTask.messages).includes(targetName));
    bridge.reply({ id: okTask.id, session: okTask.session, instanceId: INST_A, text: 'ok page ctx' });
    const okRes = await okReq;
    assert.equal(okRes.status, 200);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 seventh P0-1(b): chat history from newly isolated non-top-15 project is excluded from next prompt', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r7-history', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'r7-history-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const targetId = 'prj_r7_hist_target';
  const targetName = 'R7历史非前15隐私项目';
  seedProjectsForR7(db, owner.id, 17, targetId, targetName);
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    // Turn 1: discuss the non-top-15 project via uiContext so its reply is saved with project provenance.
    barrier.reset();
    const t1Req = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeId: 'global',
        message: '记下秘密口令R7HISTSECRET',
        model: 'model-1',
        uiContext: { view: 'projects', focusedEntityType: 'project', focusedEntityId: targetId },
      }),
    });
    await barrier.waitQueued();
    const t1Task = await bridge.take(100, undefined, INST_A);
    assert.ok(t1Task);
    bridge.reply({ id: t1Task.id, session: t1Task.session, instanceId: INST_A, text: '已记住R7HISTSECRET' });
    assert.equal((await t1Req).status, 200);

    // Isolate the project, then send Turn 2 in global scope -> old messages referencing targetId MUST NOT enter prompt.
    db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = ?`).run(targetId);
    barrier.reset();
    const t2Req = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeId: 'global',
        message: '继续聊聊普通事项',
        model: 'model-1',
      }),
    });
    await barrier.waitQueued();
    const t2Task = await bridge.take(100, undefined, INST_A);
    assert.ok(t2Task);
    assert.equal(
      JSON.stringify(t2Task.messages).includes('R7HISTSECRET'),
      false,
      'isolated project history must NOT be injected into new global prompt'
    );
    bridge.reply({ id: t2Task.id, session: t2Task.session, instanceId: INST_A, text: 'ok' });
    assert.equal((await t2Req).status, 200);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 seventh P0-1(c): tool-loop tracks relatedTasks, recentNotes, upcomingEvents, and project_brief input projectId', async () => {
  const { runControlledToolLoop } = await import('../src/ai/tool-loop.js');
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r7-tool', password: 'password123', role: 'super_admin' });
  const actor = makeActor(owner.id, 'super_admin');
  const targetId = 'prj_r7_tool_target';
  const targetName = 'R7工具非前15项目';
  seedProjectsForR7(db, owner.id, 17, targetId, targetName);
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  // Seed a task, note, and event under the non-top-15 project so query_entity_context and query_project_brief return it.
  db.prepare(
    `INSERT INTO tasks (id, owner_id, project_id, title, status, priority, version, created_at, updated_at)
     VALUES ('tsk_r7_tool', ?, ?, 'R7工具关联任务', 'todo', 'normal', 1, ?, ?)`
  ).run(owner.id, targetId, now, now);
  db.prepare(
    `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
     VALUES ('not_r7_tool', ?, ?, '其他', '笔记内容R7', 0, 1, ?, ?)`
  ).run(owner.id, targetId, now, now);
  db.prepare(
    `INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, start_time, end_time, all_day, version, created_at, updated_at)
     VALUES ('evt_r7_tool', ?, ?, 'R7工具关联日程', ?, ?, '10:00', '11:00', 0, 1, ?, ?)`
  ).run(owner.id, targetId, today, today, now, now);

  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    // Test 1: query_project_brief succeeds first (records input projectId), then isolate BEFORE round 2 -> round 2 must fail 403!
    const trackedBrief = new Set<string>();
    let isolatedBrief = false;
    barrier.reset();
    const loopPromise = runControlledToolLoop({
      db,
      actor,
      relayBridge: bridge,
      scopeId: 'global',
      messages: [{ role: 'user', content: '生成项目简报' }],
      isGlobalScope: true,
      todayYmd: today,
      model: 'model-1',
      trackedProjectIds: trackedBrief,
      refreshActor: () => {
        if (!isolatedBrief && trackedBrief.has(targetId)) {
          isolatedBrief = true;
          db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = ?`).run(targetId);
        }
        return actor;
      },
    });
    await barrier.waitQueued();
    const r1Task = await bridge.take(100, undefined, INST_A);
    assert.ok(r1Task);
    bridge.reply({
      id: r1Task.id,
      session: r1Task.session,
      instanceId: INST_A,
      text: `\`\`\`wb-query\n{"tool":"query_project_brief","args":{"projectId":"${targetId}"}}\n\`\`\``,
    });
    await assert.rejects(loopPromise, /项目可见性已变更|forbidden/);
    assert.ok(trackedBrief.has(targetId), 'query_project_brief input projectId must be tracked');

    // Test 2: query_entity_context returning relatedTasks / recentNotes / upcomingEvents tracks non-top-15 projectId.
    db.prepare(`UPDATE projects SET ai_scope_policy = 'normal' WHERE id = ?`).run(targetId);
    const trackedEntity = new Set<string>();
    let isolatedEntity = false;
    barrier.reset();
    const entityLoopPromise = runControlledToolLoop({
      db,
      actor,
      relayBridge: bridge,
      scopeId: 'global',
      messages: [{ role: 'user', content: '查一下R7工具关联' }],
      isGlobalScope: true,
      todayYmd: today,
      model: 'model-1',
      trackedProjectIds: trackedEntity,
      refreshActor: () => {
        if (!isolatedEntity && trackedEntity.has(targetId)) {
          isolatedEntity = true;
          db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = ?`).run(targetId);
        }
        return actor;
      },
    });
    await barrier.waitQueued();
    const e1Task = await bridge.take(100, undefined, INST_A);
    assert.ok(e1Task);
    bridge.reply({
      id: e1Task.id,
      session: e1Task.session,
      instanceId: INST_A,
      text: `\`\`\`wb-query\n{"tool":"query_entity_context","args":{"q":"R7工具"}}\n\`\`\``,
    });
    await assert.rejects(entityLoopPromise, /项目可见性已变更|forbidden/);
    assert.ok(trackedEntity.has(targetId), 'query_entity_context relatedTasks/recentNotes/upcomingEvents projectId must be tracked');
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 seventh P0-1(d): capture triage upstream timeout with concurrent revocation returns 403 and writes nothing', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r7-cap-to', password: 'password123', role: 'super_admin' });
  // Second active super_admin so disabling `owner` isn't blocked by LAST_SUPER_ADMIN_PROTECTED.
  createUser(db, { username: 'r7-cap-to-backup', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'r7-cap-to-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const capId = 'cap_r7_timeout_1';
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO captures (id, owner_id, content, source, status, created_at, updated_at)
     VALUES (?, ?, 'R7超时撤权捕获', 'web', 'pending', ?, ?)`
  ).run(capId, owner.id, now, now);

  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    barrier.reset();
    const req = app.request('http://127.0.0.1/api/captures/triage', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ captureIds: [capId] }),
    });
    await barrier.waitQueued();
    const task = await bridge.take(100, undefined, INST_A);
    assert.ok(task);
    // Revoke user's ai.chat & disable user concurrently, then fail upstream with non-auth error (simulating timeout/502).
    db.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(owner.id);
    assert.throws(
      () => bridge.reply({ id: task.id, session: task.session, instanceId: INST_A, error: 'upstream_timeout' }),
      /authorization|expired|409/i
    );

    const res = await req;
    assert.equal(res.status, 403, 'revoked capture triage must return 403 even after upstream timeout (no heuristic write fallback)');
    const suggCount = (db.prepare('SELECT COUNT(*) AS c FROM inbox_suggestions WHERE user_id = ?').get(owner.id) as { c: number }).c;
    assert.equal(suggCount, 0, 'zero inbox_suggestions should be written');
    const capStatus = (db.prepare('SELECT status FROM captures WHERE id = ?').get(capId) as { status: string }).status;
    assert.equal(capStatus, 'pending', 'capture status must remain pending');
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 seventh P0-1(e): scheduler post-check enforces resolved finalModel and blocks write on model revocation', async () => {
  const { runNewsQueueTick } = await import('../src/jobs/scheduler.js');
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r7-sched', password: 'password123', role: 'super_admin' });
  updateUserAiPolicy(db, owner.id, { chat: true, allowedModels: ['model-1'] });
  // Fixed Beijing 11:00 (03:00 UTC), strictly inside 10:00-17:00 CST window.
  const now = new Date('2026-12-27T03:00:00.000Z');
  const ts = now.toISOString();
  db.prepare(
    `INSERT INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at)
     VALUES ('news_r7_1', ?, '{}', ?, ?)`
  ).run(JSON.stringify({ title: 'R7测试新闻', source: '测试源', summary: '原文摘要内容' }), ts, ts);

  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    barrier.reset();
    const tickPromise = runNewsQueueTick({
      db,
      relayBridge: bridge,
      ownerActor: makeActor(owner.id, 'super_admin', { allowedModels: ['model-1'] }),
      now,
      env: {},
    });
    // Race queued barrier against early tick exit so unexpected skips fail immediately instead of hanging.
    const raced = await Promise.race([
      barrier.waitQueued().then(() => 'queued' as const),
      tickPromise.then((res) => ({ early: res })),
    ]);
    assert.equal(raced, 'queued', `expected news task to be queued at 11:00 CST, got ${JSON.stringify(raced)}`);
    const task = await bridge.take(100, undefined, INST_A);
    assert.ok(task);
    // Narrow allowedModels while task is in flight.
    updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
    assert.throws(
      () => bridge.reply({ id: task.id, session: task.session, instanceId: INST_A, text: '不应写入的新闻摘要' }),
      /authorization|409|expired/i
    );
    const tickRes = await tickPromise;
    assert.equal(tickRes.summarized, 0);
    const row = db.prepare('SELECT ai_cache_json FROM news_items WHERE id = ?').get('news_r7_1') as { ai_cache_json: string };
    assert.ok(!row.ai_cache_json.includes('不应写入的新闻摘要'), 'revoked news summary must NOT be written');
  } finally {
    await bridge.close();
    db.close();
  }
});

// =========================================================================
// Wave 2 eighth-pass (reaudit7) synchronized regression tests
// =========================================================================

test('Wave 2 eighth P0-1(a): calendar page project outside top-15 is tracked, cancels before and after delivery, and passes 200 when normal', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r8-cal', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'r8-cal-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const targetId = 'prj_r8_cal_target';
  const targetName = 'R8日历非前15目标项目';
  seedProjectsForR7(db, owner.id, 17, targetId, targetName);
  const today = new Date().toISOString().slice(0, 10);
  const nowTs = new Date().toISOString();
  const eventTitle = 'R8日历机密评审日程';
  db.prepare(
    `INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, start_time, end_time, all_day, version, created_at, updated_at)
     VALUES ('evt_r8_cal', ?, ?, ?, ?, ?, '14:00', '15:00', 0, 1, ?, ?)`
  ).run(owner.id, targetId, eventTitle, today, today, nowTs, nowTs);

  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    const calendarUiCtx = { view: 'calendar', calendarRange: { from: today, to: today } };

    // 1. Queued then isolated -> 0 delivery, 403, 0 chat rows.
    barrier.reset();
    const qReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeId: 'global',
        message: '看看今天日历安排',
        model: 'model-1',
        uiContext: calendarUiCtx,
      }),
    });
    await barrier.waitQueued();
    db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = ?`).run(targetId);
    assert.equal(await bridge.take(0, undefined, INST_A), null, 'calendar non-top-15 project must block delivery on isolation');
    assert.equal((await qReq).status, 403);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?').get(owner.id) as { c: number }).c, 0);

    // 2. Delivered then isolated -> reply rejected, 403, 0 chat rows.
    db.prepare(`UPDATE projects SET ai_scope_policy = 'normal' WHERE id = ?`).run(targetId);
    barrier.reset();
    const dReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeId: 'global',
        message: '再看看今天日历安排',
        model: 'model-1',
        uiContext: calendarUiCtx,
      }),
    });
    await barrier.waitQueued();
    const dTask = await bridge.take(100, undefined, INST_A);
    assert.ok(dTask);
    assert.ok(JSON.stringify(dTask.messages).includes(eventTitle), 'calendar event title must be in prompt');
    db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = ?`).run(targetId);
    assert.throws(
      () => bridge.reply({ id: dTask.id, session: dTask.session, instanceId: INST_A, text: '不应写入的日历回复' }),
      /authorization|409|expired/i
    );
    assert.equal((await dReq).status, 403);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?').get(owner.id) as { c: number }).c, 0);

    // 3. Normal positive control -> 200.
    db.prepare(`UPDATE projects SET ai_scope_policy = 'normal' WHERE id = ?`).run(targetId);
    barrier.reset();
    const okReq = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeId: 'global',
        message: '正常查看日历',
        model: 'model-1',
        uiContext: calendarUiCtx,
      }),
    });
    await barrier.waitQueued();
    const okTask = await bridge.take(100, undefined, INST_A);
    assert.ok(okTask);
    assert.ok(JSON.stringify(okTask.messages).includes(eventTitle));
    bridge.reply({ id: okTask.id, session: okTask.session, instanceId: INST_A, text: '日历正常' });
    assert.equal((await okReq).status, 200);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 eighth P0-1(b): explicit referencedProjectIds beyond top-40 are tracked and legacy unmarked global history is excluded', async () => {
  const { loadSanitizedChatHistoryWithSources } = await import('../src/ai/context-builder.js');
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r8-ref42', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'r8-ref42-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const targetId = 'prj_r8_42';
  const targetName = 'R8第42位显式引用项目';
  seedProjectsForR7(db, owner.id, 41, targetId, targetName);

  // Insert one legacy unmarked global message and one explicitly marked empty-source message.
  const ts = new Date().toISOString();
  db.prepare(
    `INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at)
     VALUES (?, 'global', 'user', '旧无标记全局秘密', '[]', ?)`
  ).run(owner.id, ts);
  db.prepare(
    `INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at)
     VALUES (?, 'global', 'assistant', '新显式空来源回复', ?, ?)`
  ).run(owner.id, JSON.stringify([{ kind: 'source_projects', projectIds: [] }]), ts);

  const hist = loadSanitizedChatHistoryWithSources(db, owner.id, 'global', 20, new Set([targetId]));
  assert.equal(hist.messages.some((m) => typeof m.content === 'string' && m.content.includes('旧无标记全局秘密')), false, 'legacy unmarked global history must be excluded');
  assert.equal(hist.messages.some((m) => typeof m.content === 'string' && m.content.includes('新显式空来源回复')), true, 'marked empty-source message must be replayed');

  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'Model 1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });

    barrier.reset();
    const req = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeId: 'global',
        message: '查看第42位项目',
        model: 'model-1',
        referencedProjectIds: [targetId],
      }),
    });
    await barrier.waitQueued();
    db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = ?`).run(targetId);
    assert.equal(await bridge.take(0, undefined, INST_A), null, '42nd referenced project must block delivery after isolation');
    assert.equal((await req).status, 403);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('Wave 2 eighth P1-1: pure local heuristic capture triage succeeds without ai.chat and with zero inference calls', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, { username: 'r8-local-cap', password: 'password123', role: 'member' });
  updateUserAiPolicy(db, user.id, { chat: false });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'r8-local-cap-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const capId = 'cap_r8_local_1';
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO captures (id, owner_id, content, source, status, created_at, updated_at)
     VALUES (?, ?, '明天下午联系客户确认合同', 'web', 'pending', ?, ?)`
  ).run(capId, user.id, now, now);

  let askCalls = 0;
  const fakeBridge = {
    isOnline: () => true,
    ask: async () => {
      askCalls += 1;
      throw new Error('should never invoke inference on local heuristic path');
    },
    getCatalog: () => null,
    resolveForActor: () => ({ online: false, catalog: null }),
  } as unknown as RelayBridge;
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: fakeBridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    const res = await app.request('http://127.0.0.1/api/captures/triage', {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ captureIds: [capId] }),
    });
    assert.equal(res.status, 200, 'pure local heuristic triage must succeed with ai.chat=false');
    const json = (await res.json()) as { ok: boolean; source: string; triagedCount: number };
    assert.equal(json.ok, true);
    assert.equal(json.source, 'heuristic');
    assert.equal(json.triagedCount, 1);
    assert.equal(askCalls, 0, 'pure local triage must invoke inference 0 times');
    const suggCount = (db.prepare('SELECT COUNT(*) AS c FROM inbox_suggestions WHERE user_id = ?').get(user.id) as { c: number }).c;
    assert.equal(suggCount, 1);
  } finally {
    db.close();
  }
});

test('Wave 2 eighth P1-6: scheduler skips outside Beijing window (20:00 CST) and blocks write via accept-stage check', async () => {
  const { runNewsQueueTick } = await import('../src/jobs/scheduler.js');
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'r8-sched-accept', password: 'password123', role: 'super_admin' });
  updateUserAiPolicy(db, owner.id, { chat: true, allowedModels: ['model-1'] });
  const beijing11 = new Date('2026-12-27T03:00:00.000Z');
  const beijing20 = new Date('2026-12-27T12:00:00.000Z');
  const ts = beijing11.toISOString();
  db.prepare(
    `INSERT INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at)
     VALUES ('news_r8_1', ?, '{}', ?, ?)`
  ).run(JSON.stringify({ title: 'R8测试新闻', source: '测试源', summary: '原文摘要内容' }), ts, ts);

  // Stub bridge that bypasses bridge-side authorization and returns text after revoking model.
  const stubBridge = {
    isOnline: () => true,
    getCatalog: () => ({ defaultModel: 'model-1', models: [{ id: 'model-1', label: 'M1' }] }),
    resolveForActor: () => ({ online: true, catalog: { defaultModel: 'model-1', models: [{ id: 'model-1', label: 'M1' }] } }),
    ask: async () => {
      updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
      return '绕过桥接但应被调度器写前拦截的摘要';
    },
  } as unknown as RelayBridge;
  try {
    // 1. Outside window at 20:00 CST -> skippedReason: 'outside_window'.
    const outsideRes = await runNewsQueueTick({
      db,
      relayBridge: stubBridge,
      ownerActor: makeActor(owner.id, 'super_admin', { allowedModels: ['model-1'] }),
      now: beijing20,
      env: {},
    });
    assert.equal(outsideRes.executed, false);
    assert.equal(outsideRes.skippedReason, 'outside_window');

    // 2. Inside window at 11:00 CST -> scheduler's own stage:'accept' model check must block write!
    const insideRes = await runNewsQueueTick({
      db,
      relayBridge: stubBridge,
      ownerActor: makeActor(owner.id, 'super_admin', { allowedModels: ['model-1'] }),
      now: beijing11,
      env: {},
    });
    assert.equal(insideRes.summarized, 0);
    const row = db.prepare('SELECT ai_cache_json FROM news_items WHERE id = ?').get('news_r8_1') as { ai_cache_json: string };
    assert.ok(!row.ai_cache_json.includes('绕过桥接但应被调度器写前拦截的摘要'), 'scheduler post-check must block revoked model write');
  } finally {
    db.close();
  }
});

test('C1: followups/ledger/review bypass AI default model, live revocation and zero writes', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'c1-bypass-owner', password: 'password123', role: 'super_admin' });
  const tok = createUserApiToken(db, { userId: owner.id, name: 'c1-tok', scopes: ['full'], allowDirectWrite: true });
  updateUserAiPolicy(db, owner.id, { chat: true, allowedModels: ['model-1'] });
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tasks (id, owner_id, title, status, waiting_for, wait_contact, wait_contact_role, version, created_at, updated_at)
     VALUES ('tsk_c1_wait', ?, '确认报告盖章', 'waiting', '报告盖章', '王经理', 'vendor', 1, ?, ?)`
  ).run(owner.id, now, now);
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const barrier = createQueuedBarrier(bridge);
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: INST_A,
      instanceId: INST_A,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'M1' }, { id: 'model-2', label: 'M2' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: INST_A },
    });
    const cases = [
      { path: 'http://127.0.0.1/api/followups/tsk_c1_wait/draft', body: {}, reply: '王经理您好，想确认一下报告盖章的进展。', field: 'draft' },
      { path: 'http://127.0.0.1/api/review/effort-ledger/advice', body: { period: 'week', date: '2026-12-28' }, reply: '建议一：上午集中处理核心项目任务', field: 'advice' },
      { path: 'http://127.0.0.1/api/workspace/review-generate', body: { mode: 'weekly', startYmd: '2026-12-21', endYmd: '2026-12-27' }, reply: '# AI 周度复盘', field: 'markdown' },
    ] as const;
    const post = (path: string, body: unknown) => app.request(path, {
      method: 'POST',
      headers: { ...bearer(tok.plainToken), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    for (const item of cases) {
      barrier.reset();
      const req = post(item.path, item.body);
      await barrier.waitQueued();
      const task = await bridge.take(100, undefined, INST_A);
      assert.ok(task);
      assert.equal(task.wbModel, 'model-1', `${item.path} must use catalog default model`);
      bridge.reply({ id: task.id, session: task.session, instanceId: INST_A, text: item.reply });
      const res = await req;
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.source, 'ai');
      if (item.field === 'advice') assert.deepEqual(body.advice, [item.reply]);
      else assert.equal(body[item.field], item.reply);
    }

    const tables = ['projects', 'tasks', 'notes', 'chat_messages', 'inbox_suggestions', 'change_batches'];
    const snapshot = () => tables.map((t) => (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c);
    const beforeRevoke = snapshot();
    for (const item of cases) {
      updateUserAiPolicy(db, owner.id, { allowedModels: ['model-1'] });
      barrier.reset();
      const req = post(item.path, item.body);
      await barrier.waitQueued();
      updateUserAiPolicy(db, owner.id, { allowedModels: ['model-2'] });
      assert.equal(await bridge.take(0, undefined, INST_A), null, `${item.path} revoked task must not deliver`);
      const res = await req;
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { ok: false, code: 'model_not_allowed', error: '当前账号无权使用所选模型' });
    }
    assert.deepEqual(snapshot(), beforeRevoke, 'live revocation must not write');
  } finally {
    await bridge.close();
    db.close();
  }
});
