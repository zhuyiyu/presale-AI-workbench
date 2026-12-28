import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLocalAgentSavePayload,
  buildLocalAgentTestPayload,
  buildStandaloneLockPayload,
  finalizeStandaloneLockCommit,
  formatLocalAgentProgramStatus,
  formatStandaloneLockError,
} from '../src/views/SettingsView';
import { formatStandaloneLoginError } from '../src/views/LoginView';
import {
  extractStandaloneLockIssue,
  resolveStandaloneBootLockState,
  resolveStandaloneUiMode,
} from '../src/store/useWorkbenchStore';
import {
  checkSidecarHealth,
  initialSidecarStatusState,
  restartSidecar,
  transitionSidecarStatus,
} from '../src/lib/desktop';
import { ApiError } from '../src/lib/api';

test('buildStandaloneLockPayload builds payloads for all four lock operations', () => {
  assert.deepEqual(
    buildStandaloneLockPayload({ op: 'enable_initial', newPassword: 'secret-pass-1', confirmPassword: 'secret-pass-1' }),
    { ok: true, body: { action: 'enable', newPassword: 'secret-pass-1', confirmPassword: 'secret-pass-1' } }
  );
  assert.equal(buildStandaloneLockPayload({ op: 'enable_initial', newPassword: '123', confirmPassword: '123' }).ok, false);
  assert.equal(buildStandaloneLockPayload({ op: 'enable_initial', newPassword: 'secret-pass-1', confirmPassword: 'secret-pass-2' }).ok, false);

  assert.deepEqual(
    buildStandaloneLockPayload({ op: 'enable_existing', currentPassword: 'old-password' }),
    { ok: true, body: { action: 'enable', currentPassword: 'old-password' } }
  );
  assert.equal(buildStandaloneLockPayload({ op: 'enable_existing', currentPassword: '' }).ok, false);

  assert.deepEqual(
    buildStandaloneLockPayload({ op: 'change', currentPassword: 'old-password', newPassword: 'new-password-1', confirmPassword: 'new-password-1' }),
    { ok: true, body: { action: 'change', currentPassword: 'old-password', newPassword: 'new-password-1', confirmPassword: 'new-password-1' } }
  );
  assert.equal(
    buildStandaloneLockPayload({ op: 'change', currentPassword: 'old-password', newPassword: 'new-password-1', confirmPassword: 'new-password-2' }).ok,
    false
  );

  assert.deepEqual(
    buildStandaloneLockPayload({ op: 'disable', currentPassword: 'old-password' }),
    { ok: true, body: { action: 'disable', currentPassword: 'old-password' } }
  );
  assert.equal(buildStandaloneLockPayload({ op: 'disable', currentPassword: '' }).ok, false);
});

test('formatStandaloneLockError maps HTTP statuses and lock error codes to Chinese messages', () => {
  assert.equal(formatStandaloneLockError(new ApiError(400, 'validation_error', '两次输入的口令需一致且至少 6 位')), '两次输入的口令需一致且至少 6 位');
  assert.match(formatStandaloneLockError(new ApiError(400, 'validation_error', '')), /参数/);
  assert.equal(formatStandaloneLockError(new ApiError(401, 'unauthorized', '当前口令不正确')), '当前口令不正确');
  assert.match(formatStandaloneLockError(new ApiError(401, 'unauthorized', '')), /口令|登录/);
  assert.equal(formatStandaloneLockError(new ApiError(403, 'forbidden', '仅绑定机主可管理本地口令锁')), '仅绑定机主可管理本地口令锁');
  assert.match(formatStandaloneLockError(new ApiError(403, 'forbidden', '')), /权限|校验|无权/);
  assert.match(formatStandaloneLockError(new ApiError(409, 'standalone_lock_conflict', '本地口令锁状态在提交前已变更，请刷新后重试')), /刷新/);
  assert.match(formatStandaloneLockError(new ApiError(409, 'standalone_lock_corrupt', 'corrupt')), /已保持锁定，需要恢复/);
  assert.match(formatStandaloneLockError(new ApiError(409, 'standalone_lock_conflict', 'conflict')), /已保持锁定，需要恢复/);
  assert.doesNotMatch(formatStandaloneLockError(new Error('NetworkError failed to fetch')), /[A-Za-z]{4,}/);
});

test('formatLocalAgentProgramStatus displays approved name or unselected fallback', () => {
  assert.deepEqual(formatLocalAgentProgramStatus({ name: 'Claude Code CLI' }), { approved: true, text: 'Claude Code CLI' });
  assert.deepEqual(formatLocalAgentProgramStatus({ name: '   ' }), { approved: false, text: '未选择本机程序，可在桌面版中选择' });
  assert.deepEqual(formatLocalAgentProgramStatus({ name: '' }), { approved: false, text: '未选择本机程序，可在桌面版中选择' });
});

test('local agent save and test payloads never include path fields', () => {
  const saveBody = buildLocalAgentSavePayload({ mode: 'cli_claude', name: 'My Local CLI', endpoint: 'http://127.0.0.1:8080/v1', model: 'demo-model', localToken: 'tok-1' });
  assert.equal('cliBin' in saveBody, false);
  assert.equal('binaryPath' in saveBody, false);
  assert.equal('command' in saveBody, false);
  assert.equal(saveBody.mode, 'cli_claude');
  assert.equal(saveBody.localToken, 'tok-1');

  const testBody = buildLocalAgentTestPayload({ mode: 'cli_codex', name: 'Local Codex', endpoint: '', model: '', localTokenDraft: '  tok-2  ' });
  assert.equal('cliBin' in testBody, false);
  assert.equal('binaryPath' in testBody, false);
  assert.equal('command' in testBody, false);
  assert.equal(testBody.mode, 'cli_codex');
  assert.equal(testBody.localToken, 'tok-2');
});

test('sidecar status transitions cleanly on disconnect, health check, and restart', () => {
  let state = initialSidecarStatusState();
  assert.equal(state.phase, 'unknown');
  state = transitionSidecarStatus(state, { type: 'sse_connected' });
  assert.equal(state.phase, 'running');
  state = transitionSidecarStatus(state, { type: 'health_checked', alive: false });
  assert.equal(state.phase, 'stopped');
  state = transitionSidecarStatus(state, { type: 'restart_started' });
  assert.equal(state.phase, 'restarting');
  state = transitionSidecarStatus(state, { type: 'restart_failed', error: 'spawn failed ENOENT' });
  assert.equal(state.phase, 'restart_failed');
  assert.ok(state.error);
  assert.doesNotMatch(state.error, /ENOENT|spawn/i);
  state = transitionSidecarStatus(state, { type: 'restart_started' });
  assert.equal(state.phase, 'restarting');
  state = transitionSidecarStatus(state, { type: 'restart_succeeded' });
  assert.equal(state.phase, 'running');
  assert.equal(state.error, null);
  state = transitionSidecarStatus(state, { type: 'health_checked', alive: true });
  assert.equal(state.phase, 'running');
  state = transitionSidecarStatus(state, { type: 'health_check_failed', error: 'IPC timeout' });
  assert.equal(state.phase, 'check_failed');
  assert.ok(state.error);
  assert.doesNotMatch(state.error, /IPC|timeout/i);
  state = transitionSidecarStatus(state, { type: 'health_checked', alive: false });
  assert.equal(state.phase, 'stopped');
});

test('standalone boot mode + bootstrap code selects unlock, recovery, or concurrent 409 branch', () => {
  const mode = { standaloneDesktop: true, standaloneLockEnabled: true };
  const cases: Array<[ApiError, 'unlock' | 'recovery', string | undefined]> = [
    [new ApiError(401, 'standalone_lock_enabled', '已开启本地口令锁，请使用口令登录'), 'unlock', undefined],
    [new ApiError(401, 'standalone_lock_corrupt', 'corrupt'), 'recovery', 'standalone_lock_corrupt'],
    [new ApiError(401, 'standalone_lock_conflict', 'conflict'), 'recovery', 'standalone_lock_conflict'],
  ];
  for (const [err, expectedBranch, expectedCode] of cases) {
    const boot = resolveStandaloneBootLockState(mode, err);
    assert.equal(boot.locked, true);
    assert.equal(boot.issue?.code, expectedCode);
    assert.equal(
      resolveStandaloneUiMode({ standaloneDesktop: true, standaloneLockEnabled: boot.locked, standaloneLockIssue: boot.issue }),
      expectedBranch
    );
  }

  const concurrent409 = new ApiError(409, 'standalone_lock_conflict', '本地口令锁状态在提交前已变更，请刷新后重试');
  assert.equal(extractStandaloneLockIssue(concurrent409), null);
  assert.match(formatStandaloneLockError(concurrent409), /刷新/);
  assert.doesNotMatch(formatStandaloneLoginError(new Error('Failed to fetch'), true), /[A-Za-z]{4,}/);
});

test('finalizeStandaloneLockCommit applies state immediately and reports partial refresh failure per endpoint', async () => {
  for (const failing of ['none', 'mode', 'settings', 'me'] as const) {
    const calls: string[] = [];
    const step = (name: 'mode' | 'settings' | 'me') => async () => {
      calls.push(name);
      if (failing === name) throw new Error(`${name} failed`);
    };
    const outcome = await finalizeStandaloneLockCommit(
      'enable_initial',
      { enabled: true, configured: true, csrfToken: 'csrf-next' },
      {
        applyCsrf: (tok) => calls.push(`csrf:${tok}`),
        applyLockState: (st) => calls.push(`lock:${st.enabled}:${st.configured}`),
        resetForm: () => calls.push('reset'),
        refreshMode: step('mode'),
        refreshSettings: step('settings'),
        refreshActor: step('me'),
      }
    );
    assert.deepEqual(calls.slice(0, 3), ['csrf:csrf-next', 'lock:true:true', 'reset']);
    assert.equal(outcome.partialRefreshFailed, failing !== 'none');
    assert.equal(outcome.message, failing === 'none' ? '已开启本地口令锁' : '口令锁已更新，状态刷新失败，请刷新页面');
  }
});

test('checkSidecarHealth and restartSidecar handle rejection, alive:false, and alive:true strictly', async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const setInvoke = (invoke: (cmd: string) => Promise<unknown>) => {
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } } };
  };
  try {
    setInvoke(async () => { throw new Error('IPC permission denied'); });
    const checkDenied = await checkSidecarHealth();
    assert.equal(checkDenied.ok, false);
    assert.doesNotMatch(checkDenied.error, /IPC|denied/i);
    const restartDenied = await restartSidecar();
    assert.equal(restartDenied.ok, false);
    assert.doesNotMatch(restartDenied.error, /IPC|denied/i);

    setInvoke(async () => ({ alive: 'true', shuttingDown: false }));
    assert.equal((await checkSidecarHealth()).ok, false);

    setInvoke(async () => ({ alive: false, port: null, pid: null, jobBound: null, shuttingDown: false }));
    const checkStopped = await checkSidecarHealth();
    assert.equal(checkStopped.ok && checkStopped.status.alive, false);
    const restartStopped = await restartSidecar();
    assert.equal(restartStopped.ok, false);
    assert.doesNotMatch(restartStopped.error, /[A-Za-z]{4,}/);

    setInvoke(async () => ({ alive: true, port: 18080, pid: 99, jobBound: true, shuttingDown: false }));
    const checkAlive = await checkSidecarHealth();
    assert.equal(checkAlive.ok && checkAlive.status.alive, true);
    const restartAlive = await restartSidecar();
    assert.equal(restartAlive.ok && restartAlive.status.alive, true);
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});
