import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearVerifiedIdentityForOriginAndVersionLocked,
  clearVerifiedIdentityIfMatchesLocked,
  enqueueOfflineOp,
  enqueueOfflineOpLocked,
  loadPendingQueue,
  loadReplayState,
  loadVerifiedIdentity,
  loadWidgetConnection,
  loadWidgetSnapshot,
  quarantineLegacyUnownedRecords,
  readWidgetPairingVersion,
  reconcileSnapshotWithQueueLocked,
  replayPendingQueue,
  saveReplayState,
  saveVerifiedIdentity,
  saveVerifiedIdentityLocked,
  saveWidgetConnection,
  saveWidgetConnectionLocked,
  saveWidgetSnapshot,
  WIDGET_PAIRING_VERSION_KEY,
  type WidgetBootstrapSnapshot,
  type WidgetIdentityKey,
} from '../src/lib/offline/sync-queue.js';
import {
  fetchVoiceStatus,
  setStandaloneHandshake,
  setStandaloneMode,
} from '../src/lib/api.js';

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const mock = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mock,
    configurable: true,
    writable: true,
  });
  return store;
}

function makeSnapshot(today: string): WidgetBootstrapSnapshot {
  return {
    today,
    weekEnd: today,
    syncedAt: `${today}T00:00:00.000Z`,
    stats: { doneCount: 0, openWeekCount: 0, totalWeekCount: 0 },
    projectNameMap: {},
    weekTasks: [],
    doneTasks: [],
    todayEvents: [],
    todayTaskBlocks: [],
  };
}

test('Wave 2 offline-queue: partitions by (origin, tenantId, userId) and quarantines legacy unowned keys', () => {
  const store = installMemoryLocalStorage();
  const idA: WidgetIdentityKey = { origin: 'https://a.example', tenantId: 't1', userId: 'u1' };
  const idB: WidgetIdentityKey = { origin: 'https://a.example', tenantId: 't1', userId: 'u2' };

  saveWidgetSnapshot(makeSnapshot('2026-12-26'), idA);
  assert.equal(loadWidgetSnapshot(idA)?.today, '2026-12-26');
  assert.equal(loadWidgetSnapshot(idB), null);

  enqueueOfflineOp(
    { idempotencyKey: 'k_u1', actionName: 'task.create', payload: { title: 'U1' }, queuedAt: '2026-12-26T00:00:00Z' },
    idA
  );
  assert.equal(loadPendingQueue(idA).length, 1);
  assert.equal(loadPendingQueue(idB).length, 0);

  // Legacy unowned records are quarantined and never attached to next login.
  store.set('wb_v3_widget_snapshot_v1', JSON.stringify(makeSnapshot('2026-01-01')));
  store.set('wb_v3_widget_pending_queue_v1', JSON.stringify([{ idempotencyKey: 'legacy_1' }]));
  const quarantined = quarantineLegacyUnownedRecords();
  assert.equal(quarantined.quarantinedSnapshot, true);
  assert.equal(quarantined.quarantinedQueue, true);
  assert.equal(loadWidgetSnapshot(idB), null);
  assert.equal(loadPendingQueue(idB).length, 0);
});

test('Wave 2 offline-queue: malformed surrogate identity reads return null/empty without throwing', () => {
  installMemoryLocalStorage();
  const malformed: WidgetIdentityKey = { origin: 'https://a.example', tenantId: 't1', userId: '\ud800' };
  assert.equal(loadWidgetSnapshot(malformed), null);
  assert.deepEqual(loadPendingQueue(malformed), []);
});

test('Wave 2 offline-queue: replay preserves concurrent enqueue, pauses on 401, backs off on 5xx, flags 409/4xx needs_attention', async () => {
  installMemoryLocalStorage();
  const identity: WidgetIdentityKey = { origin: 'https://a.example', tenantId: 't1', userId: 'u1' };

  await enqueueOfflineOpLocked(
    { idempotencyKey: 'k1', actionName: 'task.create', payload: { title: 'One' }, queuedAt: '2026-12-26T00:00:01Z' },
    identity
  );
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'k2', actionName: 'task.create', payload: { title: 'Two' }, queuedAt: '2026-12-26T00:00:02Z' },
    identity
  );

  // 401 pauses replay without dropping either op.
  const rAuth = await replayPendingQueue({
    identity,
    executeOp: async () => ({ ok: false, status: 401 }),
  });
  assert.equal(rAuth.authPaused, true);
  assert.equal(rAuth.remaining, 2);
  assert.equal(loadPendingQueue(identity).length, 2);

  // Subsequent replay without re-auth stays paused.
  const rStillPaused = await replayPendingQueue({
    identity,
    executeOp: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(rStillPaused.authPaused, true);
  assert.equal(rStillPaused.replayed, 0);

  // 503 stops replay and persists backoff until forceRetry/re-auth.
  const r503 = await replayPendingQueue({
    identity,
    allowAfterAuth: true,
    executeOp: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(r503.networkError, true);
  assert.ok((r503.backoffUntil ?? 0) > Date.now());
  assert.equal(loadPendingQueue(identity).length, 2);

  // k1 succeeds (and k3 is enqueued during network await!), k2 gets 409 -> needs_attention.
  const rMix = await replayPendingQueue({
    identity,
    allowAfterAuth: true,
    forceRetry: true,
    executeOp: async (op) => {
      if (op.idempotencyKey === 'k1') {
        await enqueueOfflineOpLocked(
          { idempotencyKey: 'k3', actionName: 'task.create', payload: { title: 'Three' }, queuedAt: '2026-12-26T00:00:03Z' },
          identity
        );
        return { ok: true, status: 200 };
      }
      return { ok: false, status: 409, error: '版本冲突' };
    },
  });
  assert.equal(rMix.replayed, 1);
  assert.equal(rMix.needsAttention, 1);
  const left = loadPendingQueue(identity);
  assert.deepEqual(
    left.map((o) => [o.idempotencyKey, o.status]),
    [
      ['k2', 'needs_attention'],
      ['k3', 'pending'],
    ]
  );
});

test('Wave 2 offline-queue: storage write failure returns ok=false', () => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => undefined,
    },
    configurable: true,
    writable: true,
  });
  const res = saveWidgetSnapshot(makeSnapshot('2026-12-26'), {
    origin: 'https://a.example',
    tenantId: 't1',
    userId: 'u1',
  });
  assert.equal(res.ok, false);
  assert.ok(res.error);
});

test('Wave 2 reaudit3 P1-9: write-back failure reports real persisted remaining count (1, not 0)', async () => {
  const store = new Map<string, string>();
  let failQueueSave = false;
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failQueueSave && k.includes('queue')) {
          throw new Error('QuotaExceededError');
        }
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    configurable: true,
    writable: true,
  });
  const identity: WidgetIdentityKey = { origin: 'https://wb.example', tenantId: 't1', userId: 'u1' };
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'wb-k1', actionName: 'task.create', payload: { title: 'Keep' }, queuedAt: '2026-12-27T00:00:00Z' },
    identity
  );
  failQueueSave = true;
  const r = await replayPendingQueue({
    identity,
    executeOp: async () => ({ ok: true, status: 200 }),
  });
  assert.ok(r.storageError);
  assert.equal(r.remaining, 1, 'must report actual persisted queue length on write-back failure');
});

test('Wave 2 reaudit4 P1-9: cross-window FIFO stops batch when queue head is claimed by another window', async () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  const identity: WidgetIdentityKey = { origin: 'https://fifo.example', tenantId: 't1', userId: 'u1' };
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'fifo-1', actionName: 'task.create', payload: { title: 'First' }, queuedAt: '2026-12-27T00:00:01Z' },
    identity
  );
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'fifo-2', actionName: 'task.create', payload: { title: 'Second' }, queuedAt: '2026-12-27T00:00:02Z' },
    identity
  );

  // Simulate window 1 holding an active lease on the queue head.
  const win1Mod = await import('../src/lib/offline/sync-queue.js?win=1' as string).catch(() => null);
  const win1 = win1Mod ?? { replayPendingQueue };
  const sentWin1: string[] = [];
  const sentWin2: string[] = [];
  let releaseHead!: () => void;
  let headStartedResolve!: () => void;
  const headStarted = new Promise<void>((r) => { headStartedResolve = r; });

  const p1 = win1.replayPendingQueue({
    identity,
    executeOp: (op) => {
      sentWin1.push(op.idempotencyKey);
      if (op.idempotencyKey === 'fifo-1') {
        headStartedResolve();
        return new Promise((resolve) => {
          releaseHead = () => resolve({ ok: true, status: 200 });
        });
      }
      return Promise.resolve({ ok: true, status: 200 });
    },
  });

  await headStarted;

  // Window 2 runs while window 1 holds the head claim: MUST NOT skip fifo-1 to send fifo-2.
  const r2 = await replayPendingQueue({
    identity,
    executeOp: async (op) => {
      sentWin2.push(op.idempotencyKey);
      return { ok: true, status: 200 };
    },
  });
  assert.deepEqual(sentWin2, [], 'window 2 must not skip claimed queue head');
  assert.equal(r2.remaining, 2);

  releaseHead();
  const r1 = await p1;
  assert.deepEqual(sentWin1, ['fifo-1', 'fifo-2']);
  assert.equal(r1.replayed, 2);
  assert.equal(r1.remaining, 0);
});

test('Wave 2 reaudit4 P1-9: expired window 1 late 200 and late 409 both preserve window 2 authPaused and queue', async () => {
  const realDateNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  const win1Mod = await import('../src/lib/offline/sync-queue.ts?win=stale_1' as string) as {
    replayPendingQueue: typeof replayPendingQueue;
  };
  const win2Mod = await import('../src/lib/offline/sync-queue.ts?win=stale_2' as string) as {
    replayPendingQueue: typeof replayPendingQueue;
  };
  assert.notEqual(
    win1Mod.replayPendingQueue,
    win2Mod.replayPendingQueue,
    'must use two independent module instances to simulate two windows'
  );
  try {
    for (const lateStatus of [200, 409] as const) {
      store.clear();
      const identity: WidgetIdentityKey = {
        origin: 'https://stale-claim.example',
        tenantId: 't1',
        userId: `u_${lateStatus}`,
      };
      await enqueueOfflineOpLocked(
        {
          idempotencyKey: `sc-${lateStatus}`,
          actionName: 'task.create',
          payload: { title: 'Preserve me' },
          queuedAt: '2026-12-27T00:00:01Z',
        },
        identity
      );

      let releaseWin1!: () => void;
      let win1StartedResolve!: () => void;
      const win1Started = new Promise<void>((r) => { win1StartedResolve = r; });

      const p1 = win1Mod.replayPendingQueue({
        identity,
        executeOp: () => {
          win1StartedResolve();
          return new Promise((resolve) => {
            releaseWin1 = () => resolve({ ok: lateStatus === 200, status: lateStatus, error: lateStatus === 409 ? 'conflict' : undefined });
          });
        },
      });
      await win1Started;

      // Simulate window 1 sleeping 31s past the 30s claim lease.
      fakeNow += 31_000;

      // Window 2 takes over the expired claim and hits 401 -> persists authPaused=true.
      const r2 = await win2Mod.replayPendingQueue({
        identity,
        executeOp: async () => ({ ok: false, status: 401 }),
      });
      assert.equal(r2.authPaused, true);
      assert.equal(loadPendingQueue(identity).length, 1);

      // Now window 1 wakes up with late 200 or late 409: MUST NOT clear queue, mark needs_attention, or wipe authPaused!
      releaseWin1();
      const r1 = await p1;
      assert.equal(r1.authPaused, true, `late ${lateStatus} must preserve window 2 authPaused`);
      const qAfter = loadPendingQueue(identity);
      assert.equal(qAfter.length, 1, `late ${lateStatus} must preserve queue length 1`);
      assert.notEqual(qAfter[0].status, 'needs_attention', `late ${lateStatus} must not mark item needs_attention`);
    }
  } finally {
    Date.now = realDateNow;
  }
});

test('Wave 2 reaudit4 P0-3: aborting while waiting for claim lock sends 0 requests', async () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  const identity: WidgetIdentityKey = { origin: 'https://abort-lock.example', tenantId: 't1', userId: 'u1' };
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'ab-1', actionName: 'task.create', payload: { title: 'Never send' }, queuedAt: '2026-12-27T00:00:01Z' },
    identity
  );
  const ctrl = new AbortController();
  let sent = 0;
  // Abort before replay acquires lock
  ctrl.abort();
  const r = await replayPendingQueue({
    identity,
    signal: ctrl.signal,
    executeOp: async () => {
      sent += 1;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(sent, 0);
  assert.equal(r.remaining, 1);
});

test('Wave 2 r6 P1-9: 429 triggers backoff and stops batch without marking needs_attention', async () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  const identity: WidgetIdentityKey = { origin: 'https://r6-429.example', tenantId: 't1', userId: 'u1' };
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'rl-1', actionName: 'task.create', payload: { title: 'First' }, queuedAt: '2026-12-27T00:00:01Z' },
    identity
  );
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'rl-2', actionName: 'task.create', payload: { title: 'Second' }, queuedAt: '2026-12-27T00:00:02Z' },
    identity
  );
  let calls = 0;
  const r = await replayPendingQueue({
    identity,
    executeOp: async () => {
      calls += 1;
      return { ok: false, status: 429, error: 'Too many requests' };
    },
  });
  assert.equal(calls, 1, '429 must stop the batch immediately');
  assert.equal(r.networkError, true);
  assert.equal(r.conflicts, 0);
  assert.equal(r.needsAttention, 0);
  assert.equal(r.remaining, 2);
  assert.ok(r.backoffUntil && r.backoffUntil > Date.now(), '429 must persist backoffUntil');
  const q = loadPendingQueue(identity);
  assert.equal(q.every((op) => op.status !== 'needs_attention'), true);
});

test('Wave 2 r6 P1-9: allowAfterAuth=true clears authPaused on successful replay', async () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  const identity: WidgetIdentityKey = { origin: 'https://r6-reauth.example', tenantId: 't1', userId: 'u1' };
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'ra-1', actionName: 'task.create', payload: { title: 'Replay me' }, queuedAt: '2026-12-27T00:00:01Z' },
    identity
  );
  const paused = await replayPendingQueue({
    identity,
    executeOp: async () => ({ ok: false, status: 401 }),
  });
  assert.equal(paused.authPaused, true);
  assert.equal(loadReplayState(identity).authPaused, true);

  const resumed = await replayPendingQueue({
    identity,
    allowAfterAuth: true,
    executeOp: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(resumed.replayed, 1);
  assert.equal(resumed.remaining, 0);
  assert.equal(resumed.authPaused, false);
  assert.equal(Boolean(loadReplayState(identity).authPaused), false);
});

test('Wave 2 r6 P1-9: two-item queue item1 ok then item2 lease lost after 401/503 preserves new window state', async () => {
  const realDateNow = Date.now;
  let fakeNow = Date.parse('2026-12-27T02:00:00.000Z');
  Date.now = () => fakeNow;
  try {
    for (const win2Status of [401, 503] as const) {
      const store = new Map<string, string>();
      Object.defineProperty(globalThis, 'localStorage', {
        value: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => { store.set(k, v); },
          removeItem: (k: string) => { store.delete(k); },
        },
        configurable: true,
        writable: true,
      });
      const win1Mod = await import(`../src/lib/offline/sync-queue.ts?r6_w1_${win2Status}`);
      const win2Mod = await import(`../src/lib/offline/sync-queue.ts?r6_w2_${win2Status}`);
      const identity: WidgetIdentityKey = {
        origin: `https://r6-2item-${win2Status}.example`,
        tenantId: 't1',
        userId: 'u1',
      };
      await win1Mod.enqueueOfflineOpLocked(
        { idempotencyKey: `t2-1-${win2Status}`, actionName: 'task.create', payload: { title: 'Item 1' }, queuedAt: '2026-12-27T00:00:01Z' },
        identity
      );
      await win1Mod.enqueueOfflineOpLocked(
        { idempotencyKey: `t2-2-${win2Status}`, actionName: 'task.create', payload: { title: 'Item 2' }, queuedAt: '2026-12-27T00:00:02Z' },
        identity
      );

      let releaseItem2!: () => void;
      let item2StartedResolve!: () => void;
      const item2Started = new Promise<void>((r) => { item2StartedResolve = r; });

      const p1 = win1Mod.replayPendingQueue({
        identity,
        executeOp: (op: { idempotencyKey: string }) => {
          if (op.idempotencyKey === `t2-1-${win2Status}`) {
            return Promise.resolve({ ok: true, status: 200 });
          }
          item2StartedResolve();
          return new Promise((resolve) => {
            releaseItem2 = () => resolve({ ok: true, status: 200 });
          });
        },
      });
      await item2Started;

      // Lease expires while win1 is stuck on item 2.
      fakeNow += 31_000;

      // Window 2 claims item 2 and hits 401 or 503.
      const r2 = await win2Mod.replayPendingQueue({
        identity,
        executeOp: async () => ({ ok: false, status: win2Status }),
      });
      assert.equal(r2.remaining, 1);

      // Late 200 from win1 MUST NOT overwrite win2's authPaused or backoffUntil!
      releaseItem2();
      await p1;
      const st = loadReplayState(identity);
      if (win2Status === 401) {
        assert.equal(st.authPaused, true, 'win2 authPaused must be preserved');
      } else {
        assert.ok(st.backoffUntil && st.backoffUntil > fakeNow, 'win2 backoffUntil must be preserved');
      }
      assert.equal(loadPendingQueue(identity).length, 1);
    }
  } finally {
    Date.now = realDateNow;
  }
});

test('Wave 2 r6 P1-1: clearVerifiedIdentityIfMatchesLocked protects newer pairing B', async () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  store.set(WIDGET_PAIRING_VERSION_KEY, 'pv_new_B');
  saveVerifiedIdentity({
    origin: 'https://r6-pair.example',
    tenantId: 't1',
    userId: 'user-B',
    pairingVersion: 'pv_new_B',
  });
  // Stale window A tries to clear old identity/version -> must NOT touch B.
  const staleRes = await clearVerifiedIdentityIfMatchesLocked({
    origin: 'https://r6-pair.example',
    tenantId: 't1',
    userId: 'user-A',
    pairingVersion: 'pv_old_A',
  });
  assert.equal(staleRes.cleared, false);
  assert.equal(loadVerifiedIdentity()?.userId, 'user-B');
  assert.equal(loadVerifiedIdentity()?.pairingVersion, 'pv_new_B');

  // Matching window B clears B cleanly.
  const matchRes = await clearVerifiedIdentityIfMatchesLocked({
    origin: 'https://r6-pair.example',
    tenantId: 't1',
    userId: 'user-B',
    pairingVersion: 'pv_new_B',
  });
  assert.equal(matchRes.cleared, true);
  assert.equal(loadVerifiedIdentity(), null);
});

test('Wave 2 r7 P1-1: empty origin rejected, readWidgetPairingVersion distinguishes error, saveWidgetConnection reports version write failure', async () => {
  const store = new Map<string, string>();
  let failVersionWrite = false;
  let failVersionRead = false;
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => {
        if (k === WIDGET_PAIRING_VERSION_KEY && failVersionRead) throw new Error('quota_read_error');
        return store.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        if (k === WIDGET_PAIRING_VERSION_KEY && failVersionWrite) throw new Error('quota_write_error');
        store.set(k, v);
      },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });

  // Missing key vs read error
  const missingRes = readWidgetPairingVersion();
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.version, '');
  failVersionRead = true;
  const errRes = readWidgetPairingVersion();
  assert.equal(errRes.ok, false);
  assert.match(errRes.error || '', /quota_read_error/);
  failVersionRead = false;

  // Empty origin must NEVER clear stored record
  store.set(WIDGET_PAIRING_VERSION_KEY, 'pv_live_1');
  saveVerifiedIdentity({ origin: 'https://r7-pair.example', tenantId: 't1', userId: 'u1', pairingVersion: 'pv_live_1' });
  const emptyOriginRes = await clearVerifiedIdentityIfMatchesLocked({
    origin: '   ',
    tenantId: 't1',
    userId: 'u1',
    pairingVersion: 'pv_live_1',
  });
  assert.equal(emptyOriginRes.cleared, false);
  assert.equal(loadVerifiedIdentity()?.userId, 'u1');

  // Version key write failure must return ok=false with error
  failVersionWrite = true;
  const connRes = saveWidgetConnection({ serverUrl: 'https://r7-new.example', token: 'tok_1' });
  assert.equal(connRes.ok, false);
  assert.equal(connRes.version, '');
  assert.match(connRes.error || '', /quota_write_error/);
  assert.equal(store.get(WIDGET_PAIRING_VERSION_KEY), 'pv_live_1', 'old version must stay intact on failure');
});

test('Wave 2 r7 P1-6: standalone mode fails closed with 0 fetch calls for missing or invalid sidecar URL in fetchVoiceStatus', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ ok: true, voice: {} }), { status: 200 });
  }) as typeof fetch;
  try {
    setStandaloneMode(true);
    setStandaloneHandshake(null);
    for (const badBase of [undefined, '', 'ftp://127.0.0.1:9999', 'file:///etc/passwd', 'null']) {
      await assert.rejects(
        () => fetchVoiceStatus({ baseUrl: badBase }),
        (err: unknown) => err instanceof Error && /standalone_origin_missing|侧车地址缺失/.test(err.message + ' ' + String((err as { code?: string }).code ?? ''))
      );
    }
    assert.equal(calls, 0, 'invalid/missing standalone URL must issue 0 fetch calls');
  } finally {
    setStandaloneMode(false);
    setStandaloneHandshake(null);
    globalThis.fetch = realFetch;
  }
});

test('Wave 2 r7 P1-9: 401 -> allowAfterAuth=true -> 409 clears old authPaused and empty runnable batch is strictly read-only', async () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  const identity: WidgetIdentityKey = { origin: 'https://r7-401-409.example', tenantId: 't1', userId: 'u1' };
  await enqueueOfflineOpLocked(
    { idempotencyKey: 'c409-1', actionName: 'task.create', payload: { title: 'Conflict after reauth' }, queuedAt: '2026-12-27T00:00:01Z' },
    identity
  );

  // First replay hits 401 -> authPaused=true
  const r1 = await replayPendingQueue({
    identity,
    executeOp: async () => ({ ok: false, status: 401 }),
  });
  assert.equal(r1.authPaused, true);
  assert.equal(loadReplayState(identity).authPaused, true);

  // Re-auth succeeded; replay hits business 409 -> needs_attention=1 and authPaused=false
  const r2 = await replayPendingQueue({
    identity,
    allowAfterAuth: true,
    executeOp: async () => ({ ok: false, status: 409, error: 'version conflict' }),
  });
  assert.equal(r2.needsAttention, 1);
  assert.equal(r2.authPaused, false);
  assert.equal(Boolean(loadReplayState(identity).authPaused), false);

  // Now persist a new authPaused/backoff state written by another window while queue has only needs_attention.
  saveReplayState(identity, { authPaused: true, backoffUntil: Date.now() + 30_000, failures: 2, stateVersion: 9999999999999 });
  const r3 = await replayPendingQueue({
    identity,
    executeOp: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(r3.replayed, 0);
  assert.equal(r3.needsAttention, 1);
  assert.equal(r3.authPaused, true);
  const stAfter = loadReplayState(identity);
  assert.equal(stAfter.authPaused, true, 'empty runnable batch must not wipe persisted authPaused');
  assert.equal(stAfter.stateVersion, 9999999999999, 'empty runnable batch must not overwrite stateVersion');
});

test('Wave 2 r8 P1 #2: cold-start 401 clears matching record, stale A preserves B, saveWidgetConnection rolls back old URL on version write failure, and saveVerifiedIdentityLocked rechecks version', async () => {
  const store = new Map<string, string>();
  let failVersionWrite = false;
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (k === WIDGET_PAIRING_VERSION_KEY && failVersionWrite) throw new Error('ver_write_boom');
        store.set(k, v);
      },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });

  // 1. Seed initial connection + pairing version + matching verified identity
  const initConn = await saveWidgetConnectionLocked({ serverUrl: 'https://r8-old.example', token: 'tok_old' });
  assert.equal(initConn.ok, true);
  assert.ok(initConn.version);

  const savedA = await saveVerifiedIdentityLocked(
    { origin: 'https://r8-old.example', tenantId: 't1', userId: 'user-A', pairingVersion: initConn.version },
    initConn.version
  );
  assert.equal(savedA.ok, true);
  assert.equal(loadVerifiedIdentity()?.userId, 'user-A');

  // 2. Version write failure must roll back CONN_KEY to old address
  failVersionWrite = true;
  const failedConn = saveWidgetConnection({ serverUrl: 'https://r8-bad-new.example', token: 'tok_new' });
  assert.equal(failedConn.ok, false);
  assert.match(failedConn.error || '', /ver_write_boom/);
  assert.equal(loadWidgetConnection().serverUrl, 'https://r8-old.example', 'CONN_KEY must roll back to old URL');
  assert.equal(loadWidgetConnection().token, 'tok_old', 'CONN_KEY token must roll back to old token');
  failVersionWrite = false;

  // 3. Cold-start 401 with empty in-memory identity clears matching record
  const coldClear = await clearVerifiedIdentityForOriginAndVersionLocked('https://r8-old.example', initConn.version);
  assert.equal(coldClear.cleared, true);
  assert.equal(loadVerifiedIdentity(), null);

  // 4. Newer pairing B cannot be overwritten by stale save or cleared by stale A
  const newConnB = await saveWidgetConnectionLocked({ serverUrl: 'https://r8-new-b.example', token: 'tok_b' });
  assert.equal(newConnB.ok, true);
  await saveVerifiedIdentityLocked(
    { origin: 'https://r8-new-b.example', tenantId: 't1', userId: 'user-B', pairingVersion: newConnB.version },
    newConnB.version
  );
  const staleSave = await saveVerifiedIdentityLocked(
    { origin: 'https://r8-old.example', tenantId: 't1', userId: 'user-A', pairingVersion: initConn.version },
    initConn.version
  );
  assert.equal(staleSave.ok, false);
  assert.equal(loadVerifiedIdentity()?.userId, 'user-B');
  const staleClear = await clearVerifiedIdentityForOriginAndVersionLocked('https://r8-old.example', initConn.version);
  assert.equal(staleClear.cleared, false);
  assert.equal(loadVerifiedIdentity()?.userId, 'user-B');
});

test('Wave 2 r8 P1 #3: reconcileSnapshotWithQueueLocked keeps newly queued op (1,1,1) across empty 409/late refresh baseline and stays idempotent', async () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  const identity: WidgetIdentityKey = { origin: 'https://r8-reconcile.example', tenantId: 't1', userId: 'u1' };
  const emptyBaseline: WidgetBootstrapSnapshot = {
    today: '2026-12-27',
    weekEnd: '2026-12-27',
    syncedAt: '2026-12-27T00:00:00Z',
    stats: { doneCount: 0, openWeekCount: 0, totalWeekCount: 0 },
    projectNameMap: {},
    weekTasks: [],
    doneTasks: [],
    todayEvents: [],
    todayTaskBlocks: [],
  };

  // New op succeeds offline enqueue into queue + snapshot.
  const newOp = {
    idempotencyKey: 'op-new-1',
    actionName: 'task.create' as const,
    payload: { title: 'Keep me across 409 refresh' },
    queuedAt: '2026-12-27T00:01:00Z',
  };
  await enqueueOfflineOpLocked(newOp, identity, emptyBaseline);

  // Old op hits 409 or late refresh returns empty server baseline while another op is in-flight.
  const inFlightOp = {
    idempotencyKey: 'op-inflight-2',
    actionName: 'task.create' as const,
    payload: { title: 'In-flight UI only' },
    queuedAt: '2026-12-27T00:02:00Z',
  };
  const rec = await reconcileSnapshotWithQueueLocked(emptyBaseline, identity, [inFlightOp, newOp]);
  assert.equal(rec.queue.length, 1, 'queue must retain 1 unconfirmed op');
  assert.equal(rec.persistedSnapshot.weekTasks.length, 1, 'persisted snapshot must retain queued op exactly once');
  assert.equal(rec.persistedSnapshot.weekTasks[0].title, 'Keep me across 409 refresh');
  assert.equal(rec.displaySnapshot.weekTasks.length, 2, 'display snapshot must overlay queued op once + in-flight op once');
  assert.equal(loadWidgetSnapshot(identity)?.weekTasks.length, 1, 'reloaded snapshot must retain queued op exactly once');
});

test('C2: offline-created todo mirrored as queued and in-flight appears exactly once in cache and display', async () => {
  installMemoryLocalStorage();
  const identity: WidgetIdentityKey = { origin: 'https://c2-once.example', tenantId: 't1', userId: 'u1' };
  const baseline = makeSnapshot('2026-12-27');
  const title = 'C2唯一离线待办';

  await enqueueOfflineOpLocked(
    {
      idempotencyKey: 'c2-once-create',
      actionName: 'task.create',
      payload: { title },
      queuedAt: '2026-12-27T03:00:00Z',
    },
    identity,
    baseline
  );

  const queued = loadPendingQueue(identity);
  assert.equal(queued.length, 1, 'offline create must queue once');
  assert.equal(
    loadWidgetSnapshot(identity)?.weekTasks.filter((t) => t.title === title).length,
    1,
    'cached snapshot must contain the offline todo once'
  );

  // Simulate the page overlaying the still-queued op as in-flight: it must not render twice.
  const rec = await reconcileSnapshotWithQueueLocked(baseline, identity, queued);
  assert.equal(rec.queue.length, 1);
  assert.equal(
    rec.persistedSnapshot.weekTasks.filter((t) => t.title === title).length,
    1,
    'persisted snapshot must contain the offline todo once'
  );
  assert.equal(
    rec.displaySnapshot.weekTasks.filter((t) => t.title === title).length,
    1,
    'display snapshot must contain the offline todo once'
  );
  assert.equal(
    loadWidgetSnapshot(identity)?.weekTasks.filter((t) => t.title === title).length,
    1,
    'reloaded cache must contain the offline todo once'
  );
});

test('C2: queued toggle mirrored as in-flight is projected once (no double toggle in display or cache)', async () => {
  installMemoryLocalStorage();
  const identity: WidgetIdentityKey = { origin: 'https://c2-toggle.example', tenantId: 't1', userId: 'u1' };
  const baseline = makeSnapshot('2026-12-27');
  baseline.weekTasks = [
    {
      id: 't-base',
      owner_id: 'u1',
      project_id: null,
      title: 'C2既有待办',
      module: '',
      status: 'todo',
      priority: '中',
      due_date: '2026-12-27',
      follow_up_date: '',
      waiting_for: '',
      scheduled_date: '',
      scheduled_start: '',
      scheduled_end: '',
      pinned_top3_date: '',
      note: '',
      version: 1,
      completed_at: '',
      created_at: '2026-12-27T00:00:00Z',
      updated_at: '2026-12-27T00:00:00Z',
    },
  ];
  baseline.stats = { doneCount: 0, openWeekCount: 1, totalWeekCount: 1 };
  saveWidgetSnapshot(baseline, identity);
  await enqueueOfflineOpLocked(
    {
      idempotencyKey: 'c2-once-toggle',
      actionName: 'task.toggle_done',
      payload: { id: 't-base' },
      queuedAt: '2026-12-27T03:05:00Z',
    },
    identity,
    baseline
  );

  const queued = loadPendingQueue(identity);
  assert.equal(queued.length, 1);
  const rec = await reconcileSnapshotWithQueueLocked(baseline, identity, queued);
  for (const [label, snap] of [
    ['persisted', rec.persistedSnapshot],
    ['display', rec.displaySnapshot],
    ['cached', loadWidgetSnapshot(identity)],
  ] as const) {
    assert.ok(snap, `${label} snapshot must exist`);
    const openCount = snap.weekTasks.filter((t) => t.id === 't-base').length;
    const doneCount = snap.doneTasks.filter((t) => t.id === 't-base').length;
    assert.equal(openCount, 0, `${label} must not double-toggle task back to open`);
    assert.equal(doneCount, 1, `${label} must show toggled task exactly once as done`);
  }
});

test('C2: switching accounts keeps snapshots, queues, replay and display isolated', async () => {
  installMemoryLocalStorage();
  const idA: WidgetIdentityKey = { origin: 'https://c2-switch.example', tenantId: 't1', userId: 'uA' };
  const idB: WidgetIdentityKey = { origin: 'https://c2-switch.example', tenantId: 't1', userId: 'uB' };
  const titleA = 'C2账号A待办';

  await enqueueOfflineOpLocked(
    {
      idempotencyKey: 'c2-switch-a',
      actionName: 'task.create',
      payload: { title: titleA },
      queuedAt: '2026-12-27T03:10:00Z',
    },
    idA,
    makeSnapshot('2026-12-27')
  );

  // Account B sees none of A's cache/queue, and replay under B sends nothing.
  assert.equal(loadWidgetSnapshot(idB), null);
  assert.equal(loadPendingQueue(idB).length, 0);
  const sentByB: string[] = [];
  const replayB = await replayPendingQueue({
    identity: idB,
    executeOp: async (op) => {
      sentByB.push(op.idempotencyKey);
      return { ok: true, status: 200 };
    },
  });
  assert.equal(replayB.replayed, 0);
  assert.deepEqual(sentByB, []);
  const recB = await reconcileSnapshotWithQueueLocked(makeSnapshot('2026-12-27'), idB);
  assert.equal(recB.queue.length, 0);
  assert.equal(recB.persistedSnapshot.weekTasks.length, 0);
  assert.equal(recB.displaySnapshot.weekTasks.length, 0);

  // Switching back to A still shows A's queued todo exactly once.
  assert.equal(loadPendingQueue(idA).length, 1);
  assert.equal(
    loadWidgetSnapshot(idA)?.weekTasks.filter((t) => t.title === titleA).length,
    1
  );
});

test('C2: identity cleanup helpers share lock comparison while preserving tenant/user and origin-version rules', async () => {
  const store = installMemoryLocalStorage();
  store.set(WIDGET_PAIRING_VERSION_KEY, 'pv_c2');
  saveVerifiedIdentity({
    origin: 'https://c2-clean.example/',
    tenantId: 't1',
    userId: 'u1',
    pairingVersion: 'pv_c2',
  });

  const wrongTenant = await clearVerifiedIdentityIfMatchesLocked({
    origin: 'https://c2-clean.example',
    tenantId: 't2',
    userId: 'u1',
    pairingVersion: 'pv_c2',
  });
  assert.equal(wrongTenant.cleared, false);
  assert.equal(loadVerifiedIdentity()?.userId, 'u1');

  const wrongUser = await clearVerifiedIdentityIfMatchesLocked({
    origin: 'https://c2-clean.example',
    tenantId: 't1',
    userId: 'u2',
    pairingVersion: 'pv_c2',
  });
  assert.equal(wrongUser.cleared, false);
  assert.equal(loadVerifiedIdentity()?.userId, 'u1');

  // Origin+version matcher ignores tenant/user but still requires matching normalized origin + version.
  const byOrigin = await clearVerifiedIdentityForOriginAndVersionLocked(
    'https://c2-clean.example/',
    'pv_c2'
  );
  assert.equal(byOrigin.cleared, true);
  assert.equal(loadVerifiedIdentity(), null);

  saveVerifiedIdentity({
    origin: 'https://c2-clean.example',
    tenantId: 't1',
    userId: 'u1',
    pairingVersion: 'pv_c2',
  });
  const emptyOrigin = await clearVerifiedIdentityForOriginAndVersionLocked('   ', 'pv_c2');
  assert.equal(emptyOrigin.cleared, false);
  assert.equal(loadVerifiedIdentity()?.userId, 'u1');
});
