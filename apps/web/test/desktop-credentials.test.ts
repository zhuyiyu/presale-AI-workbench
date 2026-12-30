import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearLocalAgentProgram,
  clearPairingToken,
  loadPairingToken,
  pickLocalAgentProgram,
  resolveDesktopModeInfo,
  restartPairingSession,
  runLocalAgentProgramAction,
  savePairingToken,
} from '../src/lib/desktop';
import {
  loadWidgetConnectionAsync,
  saveWidgetConnectionAsync,
  WIDGET_PAIRING_VERSION_KEY,
  type PairingCredentialBackend,
} from '../src/lib/offline/sync-queue';

function memStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
  };
}

function fakeCred(initial: string | null = null) {
  let token: string | null = initial;
  let failSave: string | null = null;
  const calls: string[] = [];
  const backend: PairingCredentialBackend = {
    async savePairingToken(_u, t) { calls.push('save'); if (failSave) return { ok: false, error: failSave }; token = t; return { ok: true }; },
    async loadPairingToken() { calls.push('load'); return { ok: true, token }; },
    async clearPairingToken() { calls.push('clear'); token = null; return { ok: true }; },
  };
  return { backend, calls, getToken: () => token, setFailSave: (m: string | null) => { failSave = m; } };
}

function connEntry(storage: ReturnType<typeof memStorage>): Record<string, unknown> | null {
  for (const [k, v] of storage.data.entries()) {
    if (k === WIDGET_PAIRING_VERSION_KEY) continue;
    try { const p = JSON.parse(v) as Record<string, unknown>; if (p && typeof p === 'object' && 'serverUrl' in p) return p; } catch { /* skip */ }
  }
  return null;
}

test('cloud-thin uses credential store and stores only serverUrl in localStorage', async () => {
  const storage = memStorage();
  const fake = fakeCred();
  const saved = await saveWidgetConnectionAsync({ serverUrl: 'https://wb.example.com///', token: 'wba_secret_123' }, { useCredentialStore: true, credentialStore: fake.backend, storage });
  assert.equal(saved.ok, true);
  assert.deepEqual(JSON.parse(fake.getToken()!), { v: 1, serverUrl: 'https://wb.example.com', token: 'wba_secret_123' });
  assert.deepEqual(connEntry(storage), { serverUrl: 'https://wb.example.com' });
  for (const val of storage.data.values()) assert.equal(val.includes('wba_secret_123'), false);
  const loaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: fake.backend, storage });
  assert.deepEqual({ serverUrl: loaded.serverUrl, token: loaded.token }, { serverUrl: 'https://wb.example.com', token: 'wba_secret_123' });
});

test('browser mode continues using localStorage without touching credential store', async () => {
  const storage = memStorage();
  const fake = fakeCred('unused');
  const saved = await saveWidgetConnectionAsync({ serverUrl: 'https://browser.example.com/', token: 'wba_browser_1' }, { useCredentialStore: false, credentialStore: fake.backend, storage });
  assert.equal(saved.ok, true);
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(connEntry(storage), { serverUrl: 'https://browser.example.com', token: 'wba_browser_1' });
  const loaded = await loadWidgetConnectionAsync({ useCredentialStore: false, credentialStore: fake.backend, storage });
  assert.deepEqual(loaded, { serverUrl: 'https://browser.example.com', token: 'wba_browser_1' });
  assert.equal(fake.calls.length, 0);
});

test('migration deletes legacy token only after credential store write succeeds', async () => {
  const storage = memStorage();
  await saveWidgetConnectionAsync({ serverUrl: 'https://migrate.example.com', token: 'wba_legacy_1' }, { useCredentialStore: false, storage });
  const failFake = fakeCred(null);
  failFake.setFailSave('凭据库不可用');
  const failed = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: failFake.backend, storage });
  assert.equal(failed.migrated, undefined);
  assert.equal(failed.error, '凭据库不可用');
  assert.equal(connEntry(storage)?.token, 'wba_legacy_1');
  const okFake = fakeCred(null);
  const ok = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: okFake.backend, storage });
  assert.equal(ok.migrated, true);
  assert.deepEqual(JSON.parse(okFake.getToken()!), { v: 1, serverUrl: 'https://migrate.example.com', token: 'wba_legacy_1' });
  assert.deepEqual(connEntry(storage), { serverUrl: 'https://migrate.example.com' });
});

test('credential store write failure errors without persisting plaintext token', async () => {
  const storage = memStorage();
  const fake = fakeCred(null);
  fake.setFailSave('系统凭据库写入失败');
  const res = await saveWidgetConnectionAsync({ serverUrl: 'https://wb.example.com', token: 'wba_must_not_leak' }, { useCredentialStore: true, credentialStore: fake.backend, storage });
  assert.equal(res.ok, false);
  assert.equal(res.error, '系统凭据库写入失败');
  assert.equal(storage.data.size, 0);
});

test('pickLocalAgentProgram omits paths from request and response and stays silent on cancel', async () => {
  const captured: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const res = await pickLocalAgentProgram('cli_claude', async (cmd, args) => {
    captured.push({ cmd, args });
    return { displayName: 'claude', executablePath: 'C:\\Users\\demo\\claude.exe', path: 'C:\\Users\\demo\\claude.exe' };
  });
  assert.deepEqual(captured, [{ cmd: 'pick_local_agent_program', args: { driverId: 'cli_claude' } }]);
  assert.deepEqual(res, { status: 'picked', displayName: 'claude' });
  assert.equal(JSON.stringify(res).includes('Users'), false);
  assert.equal(JSON.stringify(captured).includes('Users'), false);
  assert.deepEqual(await pickLocalAgentProgram('cli_codex', async () => null), { status: 'cancelled' });
});

test('clearLocalAgentProgram and pairing IPC wrappers propagate outcomes', async () => {
  assert.deepEqual(await clearLocalAgentProgram('cli_opencode', async (cmd, args) => {
    assert.equal(cmd, 'clear_local_agent_program');
    assert.deepEqual(args, { driverId: 'cli_opencode' });
    return null;
  }), { ok: true });
  assert.deepEqual(await savePairingToken('https://wb.example.com', 'wba_tok', async (cmd, args) => {
    assert.equal(cmd, 'save_pairing_token');
    assert.deepEqual(args, { serverUrl: 'https://wb.example.com', token: 'wba_tok' });
    return null;
  }), { ok: true });
  assert.deepEqual(await loadPairingToken(async (cmd) => { assert.equal(cmd, 'load_pairing_token'); return 'wba_tok'; }), { ok: true, token: 'wba_tok' });
  assert.deepEqual(await clearPairingToken(async (cmd) => { assert.equal(cmd, 'clear_pairing_token'); return null; }), { ok: true });
});

function failSetStorage(base: ReturnType<typeof memStorage>, shouldFail: (key: string) => boolean) {
  return {
    getItem: (k: string) => base.getItem(k),
    setItem: (k: string, v: string) => { if (shouldFail(k)) throw new Error('storage write failed'); base.setItem(k, v); },
    removeItem: (k: string) => { base.removeItem(k); },
  };
}

test('migration does not report migrated when storage rejects cleanup, retries later, and detects conflict or read error', async () => {
  const storage = memStorage();
  await saveWidgetConnectionAsync({ serverUrl: 'https://m.example.com', token: 'wba_mig_1' }, { useCredentialStore: false, storage });
  const cred = fakeCred(null);
  let blockWrite = true;
  const guardedStorage = failSetStorage(storage, () => blockWrite);
  const first = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage: guardedStorage });
  assert.notEqual(first.migrated, true);
  assert.ok(first.error);
  assert.equal(connEntry(storage)?.token, 'wba_mig_1');

  blockWrite = false;
  const retried = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage: guardedStorage });
  assert.equal(retried.migrated, true);
  assert.equal(retried.error, undefined);
  assert.deepEqual(connEntry(storage), { serverUrl: 'https://m.example.com' });

  await saveWidgetConnectionAsync({ serverUrl: 'https://m.example.com', token: 'wba_local_other' }, { useCredentialStore: false, storage });
  const conflict = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.token, '');
  assert.ok(conflict.error?.includes('重新配对'));

  const badStorage = { getItem: () => '{broken json', setItem: () => {}, removeItem: () => {} };
  const badRes = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage: badStorage });
  assert.ok(badRes.error);
  assert.equal(badRes.serverUrl, '');
  assert.equal(badRes.token, '');
});

test('switching A to B restores A on local write failure and reports unavailable if restore fails', async () => {
  const storage = memStorage();
  const cred = fakeCred(null);
  assert.equal((await saveWidgetConnectionAsync({ serverUrl: 'https://a.example.com', token: 'wba_a' }, { useCredentialStore: true, credentialStore: cred.backend, storage })).ok, true);

  const failConnStorage = failSetStorage(storage, (k) => k !== WIDGET_PAIRING_VERSION_KEY);
  const switched = await saveWidgetConnectionAsync({ serverUrl: 'https://b.example.com', token: 'wba_b' }, { useCredentialStore: true, credentialStore: cred.backend, storage: failConnStorage });
  assert.equal(switched.ok, false);
  const reloaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage });
  assert.deepEqual({ serverUrl: reloaded.serverUrl, token: reloaded.token }, { serverUrl: 'https://a.example.com', token: 'wba_a' });

  const cleared = await saveWidgetConnectionAsync({ serverUrl: '', token: '' }, { useCredentialStore: true, credentialStore: cred.backend, storage: failConnStorage });
  assert.equal(cleared.ok, false);
  const afterClearFail = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage });
  assert.deepEqual({ serverUrl: afterClearFail.serverUrl, token: afterClearFail.token }, { serverUrl: 'https://a.example.com', token: 'wba_a' });

  let saveCalls = 0;
  const failRestoreCred: PairingCredentialBackend = {
    ...cred.backend,
    async savePairingToken(u, t) {
      saveCalls += 1;
      if (saveCalls === 2) return { ok: false, error: '凭据库恢复失败' };
      return cred.backend.savePairingToken(u, t);
    },
  };
  const broken = await saveWidgetConnectionAsync({ serverUrl: 'https://b.example.com', token: 'wba_b' }, { useCredentialStore: true, credentialStore: failRestoreCred, storage: failConnStorage });
  assert.equal(broken.ok, false);
  assert.equal(broken.pairingUnavailable, true);
  assert.ok(broken.error?.includes('配对不可用'));
});

test('version write failure rolls back both local config and credential store to A', async () => {
  const storage = memStorage();
  const cred = fakeCred(null);
  assert.equal((await saveWidgetConnectionAsync({ serverUrl: 'https://a.example.com', token: 'wba_a' }, { useCredentialStore: true, credentialStore: cred.backend, storage })).ok, true);
  const failVersionStorage = failSetStorage(storage, (k) => k === WIDGET_PAIRING_VERSION_KEY);
  const res = await saveWidgetConnectionAsync({ serverUrl: 'https://b.example.com', token: 'wba_b' }, { useCredentialStore: true, credentialStore: cred.backend, storage: failVersionStorage });
  assert.equal(res.ok, false);
  const reloaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage });
  assert.deepEqual({ serverUrl: reloaded.serverUrl, token: reloaded.token }, { serverUrl: 'https://a.example.com', token: 'wba_a' });
});

test('resolveDesktopModeInfo fails without web fallback on IPC error and succeeds on retry', async () => {
  const failed = await resolveDesktopModeInfo(async () => { throw new Error('ipc down'); });
  assert.equal(failed.ok, false);
  const invalid = await resolveDesktopModeInfo(async () => ({ mode: 'invalid' }));
  assert.equal(invalid.ok, false);
  const ok = await resolveDesktopModeInfo(async () => ({ mode: 'cloud-thin', standaloneUrl: null, handshakeSecret: null }));
  assert.deepEqual(ok, { ok: true, info: { mode: 'cloud-thin', standaloneUrl: null, handshakeSecret: null } });
});

test('runLocalAgentProgramAction reports refresh failure after pick/clear and ignores stale account switch', async () => {
  const pickedFailed = await runLocalAgentProgramAction(
    async () => ({ completed: true }),
    async () => 'failed'
  );
  assert.equal(pickedFailed.error, '操作已完成，状态刷新失败，请重试');
  const stale = await runLocalAgentProgramAction(
    async () => ({ completed: true }),
    async () => 'stale'
  );
  assert.equal(stale.error, '');
  let staleRefreshes = 0;
  const staleBeforeRefresh = await runLocalAgentProgramAction(
    async () => ({ completed: true }),
    async () => {
      staleRefreshes += 1;
      return 'ok' as const;
    },
    () => false
  );
  assert.deepEqual(staleBeforeRefresh, { error: '', stale: true });
  assert.equal(staleRefreshes, 0, 'stale program callback must not issue GET refresh on new account');
  let currentFlag = true;
  const staleDuringRefresh = await runLocalAgentProgramAction(
    async () => ({ completed: true }),
    async () => {
      currentFlag = false;
      return 'failed' as const;
    },
    () => currentFlag
  );
  assert.deepEqual(staleDuringRefresh, { error: '', stale: true }, 'stale callback must drop refresh error');
});

test('empty string local pairing record returns format error without credential', async () => {
  const cred = fakeCred(JSON.stringify({ v: 1, serverUrl: 'https://a.example.com', token: 'wba_a' }));
  const emptyStorage = { getItem: () => '', setItem: () => {}, removeItem: () => {} };
  const res = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage: emptyStorage });
  assert.equal(res.serverUrl, '');
  assert.equal(res.token, '');
  assert.equal(res.error, '本地配对配置格式异常，请重新配对');
});

test('double failure switching A to B reloads as conflict with empty token', async () => {
  const storage = memStorage();
  const cred = fakeCred(null);
  await saveWidgetConnectionAsync({ serverUrl: 'https://a.example.com', token: 'wba_a' }, { useCredentialStore: true, credentialStore: cred.backend, storage });
  const failConn = failSetStorage(storage, (k) => k !== WIDGET_PAIRING_VERSION_KEY);
  let saves = 0;
  const failRestore: PairingCredentialBackend = {
    ...cred.backend,
    async savePairingToken(u, t) {
      saves += 1;
      if (saves === 2) return { ok: false, error: '恢复失败' };
      return cred.backend.savePairingToken(u, t);
    },
  };
  const failed = await saveWidgetConnectionAsync({ serverUrl: 'https://b.example.com', token: 'wba_b' }, { useCredentialStore: true, credentialStore: failRestore, storage: failConn });
  assert.equal(failed.pairingUnavailable, true);
  const reloaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage });
  assert.equal(reloaded.conflict, true);
  assert.equal(reloaded.serverUrl, '');
  assert.equal(reloaded.token, '');
});

test('bound credential with mismatched serverUrl returns conflict', async () => {
  const storage = memStorage();
  await saveWidgetConnectionAsync({ serverUrl: 'https://a.example.com/', token: '' }, { useCredentialStore: false, storage });
  const cred = fakeCred(JSON.stringify({ v: 1, serverUrl: 'https://b.example.com', token: 'wba_b' }));
  const res = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage });
  assert.equal(res.conflict, true);
  assert.equal(res.serverUrl, '');
  assert.equal(res.token, '');
  assert.equal(res.error, '配对信息不一致，请重新配对');
});

test('savePairingToken surfaces restartRequired and restartPairingSession invokes restart_for_pairing', async () => {
  assert.deepEqual(await savePairingToken('https://a.example.com', 'wba_t', async () => true), { ok: true, restartRequired: true });
  assert.deepEqual(await savePairingToken('https://a.example.com', 'wba_t', async () => false), { ok: true });
  assert.deepEqual(await restartPairingSession(async (cmd, args) => {
    assert.equal(cmd, 'restart_for_pairing');
    assert.equal(args, undefined);
    return null;
  }), { ok: true });
  assert.deepEqual(await restartPairingSession(async (cmd, args) => {
    assert.equal(cmd, 'restart_for_pairing');
    assert.deepEqual(args, { recovery: true });
    return null;
  }, { recovery: true }), { ok: true });
  assert.equal((await restartPairingSession(async () => { throw new Error('spawn denied'); })).ok, false);
});

interface RestartSnapshot {
  localUrl: unknown;
  version: string | null;
  revoked: string[];
  granted: string[];
}

interface RecoverySnapshot extends RestartSnapshot {
  trustedOrigin: string | null;
  mainLocation: string;
  widgetVisible: boolean;
}

function cloudShellSim(storage: ReturnType<typeof memStorage>) {
  let keyring: string | null = null;
  let prefsUrl: string | null = null;
  let trustedOrigin: string | null = null;
  let granted = new Set<string>();
  let revoked = new Set<string>();
  const restartSnapshots: RestartSnapshot[] = [];
  const recoverySnapshots: RecoverySnapshot[] = [];
  const sim = {
    backend: null as unknown as PairingCredentialBackend,
    restartSnapshots,
    recoverySnapshots,
    events: [] as string[],
    failRestart: null as string | null,
    failRevokeConfirm: null as string | null,
    failClearTrust: false,
    failReturnShell: false,
    keyringReadError: null as string | null,
    bootCount: 0,
    mainLocation: 'shell',
    widgetVisible: false,
    exited: false,
    exitCode: null as number | null,
    get keyring() { return keyring; },
    get prefsUrl() { return prefsUrl; },
    get trustedOrigin() { return trustedOrigin; },
    get granted() { return granted; },
    get revoked() { return revoked; },
    setPersisted(prefs: string | null, raw: string | null) { prefsUrl = prefs; keyring = raw; },
    simulateStartupRestore() { boot(); },
  };
  const originOf = (u: string) => new URL(u).origin;
  const revoke = (origin: string) => { granted.delete(origin); revoked.add(origin); };
  const grant = (origin: string) => {
    if (revoked.has(origin)) return false;
    granted.add(origin);
    return true;
  };
  const boot = () => {
    sim.bootCount += 1;
    granted = new Set();
    revoked = new Set();
    trustedOrigin = null;
    sim.mainLocation = 'shell';
    if (prefsUrl !== null) {
      let valid = false;
      if (!sim.keyringReadError) {
        try {
          const bound = keyring ? JSON.parse(keyring) : null;
          valid = Boolean(bound && bound.v === 1 && bound.serverUrl === prefsUrl && bound.token);
        } catch { valid = false; }
      }
      if (!valid) {
        // Startup failure reset: deny origin, clear prefs + keyring, clear trusted origin, shell guide.
        revoke(originOf(prefsUrl));
        prefsUrl = null;
        keyring = null;
        trustedOrigin = null;
        sim.mainLocation = 'shell';
        sim.widgetVisible = false;
        return;
      }
      const origin = originOf(prefsUrl);
      if (grant(origin)) {
        trustedOrigin = origin;
        sim.mainLocation = origin;
      }
    }
  };
  sim.backend = {
    async savePairingToken(u, t) {
      keyring = t;
      prefsUrl = u;
      const targetOrigin = originOf(u);
      if (revoked.has(targetOrigin)) return { ok: true, restartRequired: true };
      if (!grant(targetOrigin)) return { ok: false, error: 'grant failed' };
      if (trustedOrigin && trustedOrigin !== targetOrigin) revoke(trustedOrigin);
      trustedOrigin = targetOrigin;
      sim.mainLocation = targetOrigin;
      return { ok: true };
    },
    async loadPairingToken() {
      if (sim.keyringReadError) return { ok: false, error: sim.keyringReadError };
      return { ok: true, token: keyring };
    },
    async clearPairingToken() {
      const prev = trustedOrigin;
      keyring = null;
      prefsUrl = null;
      if (prev) revoke(prev);
      trustedOrigin = null;
      sim.mainLocation = 'shell';
      sim.widgetVisible = false;
      return { ok: true };
    },
    async restartPairingSession(options?: { recovery?: boolean }) {
      if (options?.recovery === true) {
        sim.events.push('recovery:start');
        const target = prefsUrl ? originOf(prefsUrl) : null;
        const targets = new Set<string>();
        if (trustedOrigin) targets.add(trustedOrigin);
        for (const origin of granted) targets.add(origin);
        if (target) targets.add(target);
        for (const origin of [...targets].sort()) {
          if (sim.failRevokeConfirm === '*' || sim.failRevokeConfirm === origin) {
            sim.exited = true;
            sim.exitCode = 1;
            sim.events.push(`recovery:exit-unconfirmed:${origin}`);
            return { ok: false as const, error: `无法确认撤销当前运行来源，已退出应用: ${origin}` };
          }
          revoke(origin);
          sim.events.push(`revoke:${origin}`);
          if (!revoked.has(origin) || granted.has(origin)) {
            sim.exited = true;
            sim.exitCode = 1;
            sim.events.push(`recovery:exit-unconfirmed:${origin}`);
            return { ok: false as const, error: `无法确认撤销当前运行来源，已退出应用: ${origin}` };
          }
        }
        if (sim.failClearTrust) {
          sim.exited = true;
          sim.exitCode = 1;
          sim.events.push('recovery:exit-unconfirmed:trust');
          return { ok: false as const, error: '无法确认清除运行信任，已退出应用' };
        }
        trustedOrigin = null;
        sim.events.push('clear-trust');
        if (sim.failReturnShell) {
          sim.events.push('shell:failed');
          return { ok: false as const, error: '安全恢复失败，配对不可用，请重新配对: 返回本地壳失败' };
        }
        sim.mainLocation = 'shell';
        sim.widgetVisible = false;
        sim.events.push('shell');
        sim.events.push('hide-widget');
        recoverySnapshots.push({
          localUrl: connEntry(storage)?.serverUrl ?? null,
          version: storage.getItem(WIDGET_PAIRING_VERSION_KEY),
          revoked: [...revoked],
          granted: [...granted],
          trustedOrigin,
          mainLocation: sim.mainLocation,
          widgetVisible: sim.widgetVisible,
        });
        if (sim.failRestart) {
          sim.events.push('restart:failed');
          return { ok: false as const, error: `${sim.failRestart}（配对不可用，请重新配对）` };
        }
        sim.events.push('restart');
        boot();
        return { ok: true as const };
      }
      restartSnapshots.push({
        localUrl: connEntry(storage)?.serverUrl ?? null,
        version: storage.getItem(WIDGET_PAIRING_VERSION_KEY),
        revoked: [...revoked],
        granted: [...granted],
      });
      if (sim.failRestart) return { ok: false, error: sim.failRestart };
      boot();
      return { ok: true };
    },
  };
  return sim;
}

test('A→解绑→A defers restart until localStorage address and version persist, keeping A denied before restart', async () => {
  const A = 'https://a.example.com';
  const storage = memStorage();
  const sim = cloudShellSim(storage);
  const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
  assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
  assert.equal(sim.restartSnapshots.length, 0);

  assert.equal((await saveWidgetConnectionAsync({ serverUrl: '', token: '' }, opts)).ok, true);
  assert.ok(sim.revoked.has(A));
  assert.equal(sim.granted.has(A), false);
  assert.equal(sim.trustedOrigin, null);
  assert.equal(sim.restartSnapshots.length, 0);

  const versionBefore = storage.getItem(WIDGET_PAIRING_VERSION_KEY);
  const rePair = await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a2' }, opts);
  assert.equal(rePair.ok, true, rePair.error);
  assert.equal(sim.restartSnapshots.length, 1, 'exactly one deferred restart');
  const snap = sim.restartSnapshots[0]!;
  assert.equal(snap.localUrl, A, 'localStorage serverUrl must be persisted before restart');
  assert.ok(snap.version && snap.version !== versionBefore, 'pairing version must be bumped before restart');
  assert.ok(snap.revoked.includes(A) && !snap.granted.includes(A), 'A stays revoked/denied in old process before restart');
  assert.equal(sim.bootCount, 1);
  assert.equal(sim.trustedOrigin, A);
  assert.ok(sim.granted.has(A) && !sim.revoked.has(A));
  assert.equal(sim.keyring !== null && JSON.parse(sim.keyring).serverUrl, A);
  const loaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: sim.backend, storage });
  assert.deepEqual({ serverUrl: loaded.serverUrl, token: loaded.token, conflict: loaded.conflict, error: loaded.error }, { serverUrl: A, token: 'wba_a2', conflict: undefined, error: undefined });
  for (const value of storage.data.values()) assert.equal(value.includes('wba_a2'), false);
});

test('A→B→A keeps B runtime untouched until restart, then grants only A after restart', async () => {
  const A = 'https://a.example.com';
  const B = 'https://b.example.com';
  const storage = memStorage();
  const sim = cloudShellSim(storage);
  const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
  assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
  assert.equal((await saveWidgetConnectionAsync({ serverUrl: B, token: 'wba_b1' }, opts)).ok, true);
  assert.equal(sim.restartSnapshots.length, 0);
  assert.ok(sim.revoked.has(A) && !sim.granted.has(A));
  assert.equal(sim.trustedOrigin, B);

  const versionBefore = storage.getItem(WIDGET_PAIRING_VERSION_KEY);
  const backToA = await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a2' }, opts);
  assert.equal(backToA.ok, true, backToA.error);
  assert.equal(sim.restartSnapshots.length, 1);
  const snap = sim.restartSnapshots[0]!;
  assert.equal(snap.localUrl, A);
  assert.ok(snap.version && snap.version !== versionBefore);
  assert.ok(snap.revoked.includes(A) && !snap.granted.includes(A), 'revoked A never re-granted in current process');
  assert.ok(snap.granted.includes(B), 'previous active origin B is not disturbed before restart');
  assert.ok(sim.granted.has(A) && !sim.granted.has(B) && !sim.revoked.has(B), 'fresh boot grants only current pairing A');
  assert.equal(sim.trustedOrigin, A);
  const loaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: sim.backend, storage });
  assert.deepEqual({ serverUrl: loaded.serverUrl, token: loaded.token, conflict: loaded.conflict }, { serverUrl: A, token: 'wba_a2', conflict: undefined });
});

test('deferred restart failure rolls back localStorage version/address and keyring/prefs to previous pairing', async () => {
  const A = 'https://a.example.com';
  const B = 'https://b.example.com';

  // A→解绑→A restart failure restores unpaired state (keyring/prefs cleared, exact localStorage snapshot).
  {
    const storage = memStorage();
    const sim = cloudShellSim(storage);
    const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
    await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts);
    await saveWidgetConnectionAsync({ serverUrl: '', token: '' }, opts);
    const prevVersion = storage.getItem(WIDGET_PAIRING_VERSION_KEY);
    sim.failRestart = '重启启动新进程失败';
    const failed = await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a2' }, opts);
    assert.equal(failed.ok, false);
    assert.equal(failed.pairingUnavailable, undefined);
    assert.ok(failed.error?.includes('重启启动新进程失败') && failed.error?.includes('已恢复原配对'), failed.error);
    assert.equal(sim.keyring, null);
    assert.equal(sim.prefsUrl, null);
    assert.equal(storage.getItem(WIDGET_PAIRING_VERSION_KEY), prevVersion);
    assert.deepEqual(connEntry(storage), { serverUrl: '' });
    assert.ok(sim.revoked.has(A) && !sim.granted.has(A));
    const loaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: sim.backend, storage });
    assert.deepEqual({ serverUrl: loaded.serverUrl, token: loaded.token, conflict: loaded.conflict }, { serverUrl: '', token: '', conflict: undefined });
  }

  // A→B→A restart failure restores B in localStorage, version, keyring, prefs, and runtime capability.
  {
    const storage = memStorage();
    const sim = cloudShellSim(storage);
    const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
    await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts);
    await saveWidgetConnectionAsync({ serverUrl: B, token: 'wba_b1' }, opts);
    const prevVersion = storage.getItem(WIDGET_PAIRING_VERSION_KEY);
    sim.failRestart = '重启启动新进程失败';
    const failed = await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a2' }, opts);
    assert.equal(failed.ok, false);
    assert.ok(failed.error?.includes('已恢复原配对'));
    assert.equal(storage.getItem(WIDGET_PAIRING_VERSION_KEY), prevVersion);
    assert.equal(sim.prefsUrl, B);
    assert.equal(sim.trustedOrigin, B);
    assert.ok(sim.granted.has(B) && sim.revoked.has(A) && !sim.granted.has(A));
    assert.equal(sim.bootCount, 0);
    const loaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: sim.backend, storage });
    assert.deepEqual({ serverUrl: loaded.serverUrl, token: loaded.token, conflict: loaded.conflict }, { serverUrl: B, token: 'wba_b1', conflict: undefined });

    // Rollback failure surfaces explicit pairingUnavailable instead of silent half-state.
    const failRollback: PairingCredentialBackend = {
      ...sim.backend,
      async savePairingToken(u, t) {
        if (u === B) return { ok: false, error: '凭据恢复失败' };
        return sim.backend.savePairingToken(u, t);
      },
    };
    sim.failRestart = '重启启动新进程失败';
    const broken = await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a2' }, { ...opts, credentialStore: failRollback });
    assert.equal(broken.ok, false);
    assert.equal(broken.pairingUnavailable, true);
  }
});

test('deferred restart requires restartPairingSession bridge and handles localStorage failure before restart', async () => {
  const A = 'https://a.example.com';
  const B = 'https://b.example.com';
  const storage = memStorage();
  const sim = cloudShellSim(storage);
  const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
  await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts);
  await saveWidgetConnectionAsync({ serverUrl: B, token: 'wba_b1' }, opts);
  const { restartPairingSession: _omit, ...withoutBridge } = sim.backend;
  const noBridge = await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a2' }, { ...opts, credentialStore: withoutBridge });
  assert.equal(noBridge.ok, false);
  assert.equal(sim.restartSnapshots.length, 0, 'never restarts without persisting bridge');
  assert.equal(sim.prefsUrl, B, 'credential store rolled back to B when restart bridge missing');
  const loaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: sim.backend, storage });
  assert.equal(loaded.serverUrl, B);

  // LocalStorage write failure before restart: never calls restart and restores credentials.
  const failLocal = failSetStorage(storage, (k) => k !== WIDGET_PAIRING_VERSION_KEY);
  const writeFailed = await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a3' }, { ...opts, storage: failLocal });
  assert.equal(writeFailed.ok, false);
  assert.equal(sim.restartSnapshots.length, 0, 'never restarts when localStorage persistence failed');
  assert.equal(sim.prefsUrl, B);
});

async function assertWriteFailureRecovery(kind: 'switch' | 'unpair', failVersion: boolean) {
  const A = 'https://a.example.com';
  const B = 'https://b.example.com';
  const storage = memStorage();
  const sim = cloudShellSim(storage);
  const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
  assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
  const versionAfterA = storage.getItem(WIDGET_PAIRING_VERSION_KEY);
  assert.ok(versionAfterA);
  const failStorage = failSetStorage(
    storage,
    failVersion ? (k) => k === WIDGET_PAIRING_VERSION_KEY : (k) => k !== WIDGET_PAIRING_VERSION_KEY
  );
  const attempt = kind === 'unpair'
    ? await saveWidgetConnectionAsync({ serverUrl: '', token: '' }, { ...opts, storage: failStorage })
    : await saveWidgetConnectionAsync({ serverUrl: B, token: 'wba_b1' }, { ...opts, storage: failStorage });
  assert.equal(attempt.ok, false);
  assert.equal(attempt.pairingUnavailable, undefined, attempt.error);
  assert.ok(attempt.error?.includes(failVersion ? '配对版本写入失败' : '连接配置写入失败'), attempt.error);
  assert.ok(attempt.error?.includes('已恢复原配对并重启') && !attempt.error?.includes('配对不可用'), attempt.error);
  assert.equal(sim.recoverySnapshots.length, 1, 'exactly one safe recovery restart');
  assert.equal(sim.events.filter((event) => event === 'restart').length, 1);
  const snap = sim.recoverySnapshots[0]!;
  assert.deepEqual(
    { localUrl: snap.localUrl, version: snap.version, trustedOrigin: snap.trustedOrigin, mainLocation: snap.mainLocation, widgetVisible: snap.widgetVisible },
    { localUrl: A, version: versionAfterA, trustedOrigin: null, mainLocation: 'shell', widgetVisible: false }
  );
  assert.deepEqual(snap.granted, [], 'no granted origin remains before restart');
  assert.ok(snap.revoked.includes(A), 'old origin A stays denied in current process');
  if (kind === 'switch') assert.ok(snap.revoked.includes(B) && sim.events.includes(`revoke:${B}`), 'current origin B revoked');
  else assert.equal(snap.revoked.includes(B), false, 'B was never a runtime origin');
  const events = sim.events;
  const revokeAt = events.findIndex((event) => event.startsWith('revoke:'));
  const clearAt = events.indexOf('clear-trust');
  const shellAt = events.indexOf('shell');
  const hideAt = events.indexOf('hide-widget');
  const restartAt = events.indexOf('restart');
  assert.ok(revokeAt >= 0 && revokeAt < clearAt && clearAt < shellAt && shellAt < hideAt && hideAt < restartAt,
    `recovery order must revoke -> clear trust -> shell -> hide widget -> restart: ${events.join(',')}`);
  assert.equal(sim.bootCount, 1);
  assert.equal(sim.trustedOrigin, A);
  assert.ok(sim.granted.has(A) && !sim.granted.has(B) && !sim.revoked.has(A), 'fresh process grants only restored A');
  assert.equal(sim.prefsUrl, A);
  assert.equal(JSON.parse(sim.keyring!).serverUrl, A);
  assert.equal(sim.mainLocation, A);
  assert.equal(sim.exited, false);
  const loaded = await loadWidgetConnectionAsync(opts);
  assert.deepEqual(
    { serverUrl: loaded.serverUrl, token: loaded.token, conflict: loaded.conflict, error: loaded.error },
    { serverUrl: A, token: 'wba_a1', conflict: undefined, error: undefined }
  );
  for (const value of storage.data.values()) assert.equal(value.includes('wba_b1'), false);
}

for (const scenario of [
  { name: 'A→B address write failure', kind: 'switch' as const, failVersion: false },
  { name: 'A→B version write failure', kind: 'switch' as const, failVersion: true },
  { name: 'A→unpair address write failure', kind: 'unpair' as const, failVersion: false },
  { name: 'A→unpair version write failure', kind: 'unpair' as const, failVersion: true },
]) {
  test(`${scenario.name} recovers by revoking current origin, clearing trust, shelling and restoring only A after restart`, async () => {
    await assertWriteFailureRecovery(scenario.kind, scenario.failVersion);
  });
}

test('write-failure recovery exits when current origin revocation or trust clear cannot be confirmed', async () => {
  const A = 'https://a.example.com';
  const B = 'https://b.example.com';
  for (const failStep of ['revoke', 'clear-trust'] as const) {
    const storage = memStorage();
    const sim = cloudShellSim(storage);
    const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
    assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
    if (failStep === 'revoke') sim.failRevokeConfirm = B;
    else sim.failClearTrust = true;
    const failStorage = failSetStorage(storage, (k) => k !== WIDGET_PAIRING_VERSION_KEY);
    const res = await saveWidgetConnectionAsync({ serverUrl: B, token: 'wba_b1' }, { ...opts, storage: failStorage });
    assert.equal(res.ok, false, failStep);
    assert.equal(res.pairingUnavailable, true, failStep);
    assert.ok(res.error?.includes('重新配对'), `${failStep}: ${res.error}`);
    assert.equal(sim.exited, true, `${failStep}: process must exit when revocation cannot be confirmed`);
    assert.equal(sim.exitCode, 1, failStep);
    assert.equal(sim.bootCount, 0, failStep);
    assert.equal(sim.recoverySnapshots.length, 0, failStep);
    assert.equal(sim.events.includes('shell'), false, failStep);
    assert.equal(sim.events.includes('restart'), false, failStep);
    assert.ok(sim.revoked.has(A) && !sim.granted.has(A), `${failStep}: A must never be re-granted in current process`);
  }
});

test('write-failure recovery keeps runtime unavailable and prompts repair when shell return or restart fails', async () => {
  const A = 'https://a.example.com';
  const B = 'https://b.example.com';

  const storage = memStorage();
  const sim = cloudShellSim(storage);
  const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
  assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
  const versionAfterA = storage.getItem(WIDGET_PAIRING_VERSION_KEY);
  sim.failReturnShell = true;
  const failStorage = failSetStorage(storage, (k) => k !== WIDGET_PAIRING_VERSION_KEY);
  const shellFailed = await saveWidgetConnectionAsync({ serverUrl: B, token: 'wba_b1' }, { ...opts, storage: failStorage });
  assert.equal(shellFailed.ok, false);
  assert.equal(shellFailed.pairingUnavailable, true);
  assert.ok(shellFailed.error?.includes('重新配对'), shellFailed.error);
  assert.equal(sim.bootCount, 0);
  assert.equal(sim.recoverySnapshots.length, 0);
  assert.equal(sim.events.includes('restart'), false);
  assert.equal(sim.exited, false);
  assert.equal(sim.trustedOrigin, null);
  assert.deepEqual([...sim.granted], []);
  assert.ok(sim.revoked.has(A) && !sim.granted.has(A));
  assert.ok(sim.revoked.has(B) && !sim.granted.has(B));
  assert.equal(sim.prefsUrl, A);
  assert.equal(storage.getItem(WIDGET_PAIRING_VERSION_KEY), versionAfterA);

  for (const kind of ['switch', 'unpair'] as const) {
    const storage = memStorage();
    const sim = cloudShellSim(storage);
    const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
    assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
    const versionAfterA = storage.getItem(WIDGET_PAIRING_VERSION_KEY);
    sim.failRestart = '重启启动新进程失败';
    const failStorage = failSetStorage(storage, (k) => k !== WIDGET_PAIRING_VERSION_KEY);
    const cfg = kind === 'switch' ? { serverUrl: B, token: 'wba_b1' } : { serverUrl: '', token: '' };
    const res = await saveWidgetConnectionAsync(cfg, { ...opts, storage: failStorage });
    assert.equal(res.ok, false);
    assert.equal(res.pairingUnavailable, true);
    assert.ok(res.error?.includes('重启启动新进程失败') && res.error?.includes('重新配对'), res.error);
    assert.equal(sim.bootCount, 0);
    assert.equal(sim.exited, false);
    assert.equal(sim.recoverySnapshots.length, 1);
    const snap = sim.recoverySnapshots[0]!;
    assert.deepEqual(
      { localUrl: snap.localUrl, version: snap.version, trustedOrigin: snap.trustedOrigin, mainLocation: snap.mainLocation, widgetVisible: snap.widgetVisible },
      { localUrl: A, version: versionAfterA, trustedOrigin: null, mainLocation: 'shell', widgetVisible: false }
    );
    assert.deepEqual(snap.granted, []);
    assert.ok(snap.revoked.includes(A));
    if (kind === 'switch') assert.ok(snap.revoked.includes(B));
    assert.equal(sim.trustedOrigin, null);
    assert.equal(sim.granted.has(A), false, 'A stays denied in current process after restart failure');
    assert.ok(sim.revoked.has(A) && !sim.granted.has(A));
    if (kind === 'switch') assert.ok(sim.revoked.has(B) && !sim.granted.has(B));
    assert.equal(sim.mainLocation, 'shell');
    assert.equal(sim.widgetVisible, false);
    assert.equal(sim.prefsUrl, A);
    assert.equal(JSON.parse(sim.keyring!).serverUrl, A);
  }
});

test('write-failure recovery only runs when local and credential restore both succeed and needs restart', async () => {
  const A = 'https://a.example.com';
  const B = 'https://b.example.com';

  // Missing restart bridge: cannot safely recover -> unavailable prompt, no boot/restart.
  {
    const storage = memStorage();
    const sim = cloudShellSim(storage);
    const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
    assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
    const { restartPairingSession: _omit, ...withoutBridge } = sim.backend;
    const failStorage = failSetStorage(storage, (k) => k !== WIDGET_PAIRING_VERSION_KEY);
    const res = await saveWidgetConnectionAsync(
      { serverUrl: B, token: 'wba_b1' },
      { ...opts, credentialStore: withoutBridge, storage: failStorage }
    );
    assert.equal(res.ok, false);
    assert.equal(res.pairingUnavailable, true);
    assert.ok(res.error?.includes('重新配对'), res.error);
    assert.equal(sim.bootCount, 0);
    assert.equal(sim.recoverySnapshots.length, 0);
    assert.equal(sim.events.includes('restart'), false);
  }

  // Credential restore failure: mark unavailable without attempting recovery restart.
  {
    const storage = memStorage();
    const sim = cloudShellSim(storage);
    const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
    assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
    const failRestoreCred: PairingCredentialBackend = {
      ...sim.backend,
      async savePairingToken(u, t) {
        if (u === A) return { ok: false, error: '凭据恢复失败' };
        return sim.backend.savePairingToken(u, t);
      },
    };
    const failStorage = failSetStorage(storage, (k) => k !== WIDGET_PAIRING_VERSION_KEY);
    const res = await saveWidgetConnectionAsync(
      { serverUrl: B, token: 'wba_b1' },
      { ...opts, credentialStore: failRestoreCred, storage: failStorage }
    );
    assert.equal(res.ok, false);
    assert.equal(res.pairingUnavailable, true);
    assert.equal(sim.bootCount, 0);
    assert.equal(sim.recoverySnapshots.length, 0);
    assert.equal(sim.events.includes('restart'), false);
    assert.ok(sim.revoked.has(A) && !sim.granted.has(A));
  }

  // Local restore failure: even if credential restore returns restartRequired, never trigger recovery.
  {
    const storage = memStorage();
    const sim = cloudShellSim(storage);
    const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
    assert.equal((await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts)).ok, true);
    let connWrites = 0;
    const flakyStorage = {
      getItem: (k: string) => storage.getItem(k),
      removeItem: (k: string) => storage.removeItem(k),
      setItem: (k: string, v: string) => {
        if (k === WIDGET_PAIRING_VERSION_KEY) throw new Error('version write failed');
        connWrites += 1;
        if (connWrites === 1) { storage.setItem(k, v); return; }
        throw new Error('local restore failed');
      },
    };
    const res = await saveWidgetConnectionAsync(
      { serverUrl: B, token: 'wba_b1' },
      { ...opts, storage: flakyStorage }
    );
    assert.equal(res.ok, false);
    assert.equal(res.pairingUnavailable, true);
    assert.equal(sim.bootCount, 0);
    assert.equal(sim.recoverySnapshots.length, 0);
    assert.equal(sim.events.includes('restart'), false);
    assert.ok(sim.revoked.has(A) && !sim.granted.has(A));
  }
});

test('startup restore failure resets to consistent unpaired guide state with clean keyring and prefs', async () => {
  const A = 'https://a.example.com';
  const B = 'https://b.example.com';
  const storage = memStorage();
  const sim = cloudShellSim(storage);
  const opts = { useCredentialStore: true, credentialStore: sim.backend, storage };
  await saveWidgetConnectionAsync({ serverUrl: A, token: 'wba_a1' }, opts);
  const staleVersion = storage.getItem(WIDGET_PAIRING_VERSION_KEY);

  const brokenCases: Array<{ name: string; keyring: string | null; error?: string }> = [
    { name: 'missing keyring entry', keyring: null },
    { name: 'keyring read error', keyring: null, error: 'keyring locked' },
    { name: 'mismatched binding', keyring: JSON.stringify({ v: 1, serverUrl: B, token: 'wba_b1' }) },
    { name: 'malformed credential', keyring: 'not-json' },
  ];
  for (const broken of brokenCases) {
    storage.setItem(WIDGET_PAIRING_VERSION_KEY, staleVersion ?? 'pv_old');
    sim.bootCount = 0;
    sim.keyringReadError = broken.error ?? null;
    sim.setPersisted(A, broken.keyring);
    sim.simulateStartupRestore();
    assert.equal(sim.prefsUrl, null, `${broken.name}: prefs cleared`);
    assert.equal(sim.keyring, null, `${broken.name}: keyring cleared`);
    assert.equal(sim.trustedOrigin, null, `${broken.name}: trusted origin cleared`);
    assert.equal(sim.granted.has(A), false, `${broken.name}: no restored grant`);
    assert.ok(sim.revoked.has(A), `${broken.name}: broken origin denied for session`);
    // Main is back on shell; stale localStorage URL must evaluate as unpaired guide, never connected/conflict.
    sim.keyringReadError = null;
    const loaded = await loadWidgetConnectionAsync(opts);
    assert.equal(loaded.token, '', `${broken.name}: no token`);
    assert.equal(loaded.conflict, undefined, `${broken.name}: no stale mismatch conflict`);
    const pairingRequired = !loaded.serverUrl || !loaded.token || Boolean(loaded.conflict);
    assert.equal(pairingRequired, true, `${broken.name}: App enters pairing guide`);
  }
  sim.keyringReadError = null;
});

test('normal bound save and reload returns exact serverUrl and token', async () => {
  const storage = memStorage();
  const cred = fakeCred(null);
  assert.equal((await saveWidgetConnectionAsync({ serverUrl: 'https://ok.example.com/', token: 'wba_ok' }, { useCredentialStore: true, credentialStore: cred.backend, storage })).ok, true);
  const loaded = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage });
  assert.deepEqual({ serverUrl: loaded.serverUrl, token: loaded.token }, { serverUrl: 'https://ok.example.com', token: 'wba_ok' });
});

test('migrated legacy token is written to credential store in bound format', async () => {
  const storage = memStorage();
  await saveWidgetConnectionAsync({ serverUrl: 'https://leg.example.com/', token: 'wba_leg' }, { useCredentialStore: false, storage });
  const cred = fakeCred(null);
  const res = await loadWidgetConnectionAsync({ useCredentialStore: true, credentialStore: cred.backend, storage });
  assert.equal(res.migrated, true);
  assert.deepEqual(JSON.parse(cred.getToken()!), { v: 1, serverUrl: 'https://leg.example.com', token: 'wba_leg' });
});

test('resolveDesktopModeInfo rejects web in Tauri shell without caching and retries', async () => {
  const prev = (globalThis as { window?: unknown }).window;
  let calls = 0;
  try {
    (globalThis as { window?: unknown }).window = {
      __TAURI__: { core: { invoke: async () => ({ mode: ++calls === 1 ? 'web' : 'cloud-thin', standaloneUrl: null, handshakeSecret: null }) } },
    };
    const first = await resolveDesktopModeInfo();
    assert.equal(first.ok, false);
    const second = await resolveDesktopModeInfo();
    assert.deepEqual(second, { ok: true, info: { mode: 'cloud-thin', standaloneUrl: null, handshakeSecret: null } });
    assert.equal(calls, 2);
  } finally {
    if (prev === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prev;
  }
});
