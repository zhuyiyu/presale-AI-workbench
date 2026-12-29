import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BootstrapStatusResponse } from '@workbench/shared';
import { ApiError } from '../src/lib/api';
import {
  applyAssistPreview, applyDeployerVerified, buildAssistPreviewPayload, buildOwnerPayload, cancelAssistToChoose,
  clearPairingBindingOnAuthRevoked, confirmAssistToPassword, createOnboardingFlowState, createOwnerForm, createPairingController,
  createSingleFlightGuard, DEFAULT_MODULE_SWITCHES, formatBootstrapError, persistPairingIfCurrent, resetOnboardingToStart,
  resolveBootstrapEntry, startAssistFromChoose, startManualFromChoose, switchAssistToManual, validateAssistDraft, validateOwnerForm,
  updateAssistDraft, validatePairingInput, type PairedWidgetUser, type WidgetPairingInput,
} from '../src/lib/onboarding-flow';
import { FirstUseOnboarding } from '../src/components/FirstUseOnboarding';
import { CloudPairingGuide } from '../src/components/CloudPairingGuide';
import { loadWidgetConnectionAsync, saveWidgetConnectionLocked, type PairingCredentialBackend, type StorageLike } from '../src/lib/offline/sync-queue';
const SRC = resolve(import.meta.dirname, '../src');
const readSrc = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');
const standaloneStatus: BootstrapStatusResponse = { ok: true, needsBootstrap: true, state: 'needs_bootstrap', mode: 'standalone', deployerVerificationRequired: false, canAssistNonSecretSteps: true };
const cloudStatus: BootstrapStatusResponse = { ...standaloneStatus, mode: 'cloud', deployerVerificationRequired: true, instanceId: 'inst_cloud_demo' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function deferred<T>() { let resolveFn!: (value: T) => void; const promise = new Promise<T>((res) => { resolveFn = res; }); return { promise, resolve: resolveFn }; }
const tick = () => new Promise<void>((res) => setTimeout(res, 0));

test('FIRST-04/06 entry routing routes bootstrap/recovery and keeps initialized on login', () => {
  assert.deepEqual(
    [resolveBootstrapEntry(null), resolveBootstrapEntry({ ...cloudStatus, needsBootstrap: false, state: 'initialized', deployerVerificationRequired: false, canAssistNonSecretSteps: false }), resolveBootstrapEntry(standaloneStatus), resolveBootstrapEntry(cloudStatus)],
    ['login', 'login', 'onboarding', 'onboarding']
  );
  for (const state of ['ambiguous_owner', 'owner_disabled', 'owner_error'] as const) {
    const status: BootstrapStatusResponse = { ...standaloneStatus, needsBootstrap: false, state, recoveryHint: '本地恢复提示', deployerVerificationRequired: false, canAssistNonSecretSteps: false };
    assert.deepEqual([resolveBootstrapEntry(status), status.recoveryHint], ['recovery', '本地恢复提示']);
  }
});

test('FIRST-01/02/06 onboarding state flow, validation, payload secrecy and cancel-to-start', () => {
  const start = createOnboardingFlowState(standaloneStatus);
  const cloud = createOnboardingFlowState(cloudStatus);
  const verified = applyDeployerVerified(cloud, { bootstrapTicket: 'bkt_inst_cloud_demo.synth', instanceId: 'inst_cloud_demo' });
  assert.deepEqual([cloud.step, start.step, verified.step, verified.bootstrapTicket, verified.instanceId], ['deployer', 'choose', 'choose', 'bkt_inst_cloud_demo.synth', 'inst_cloud_demo']);
  const form = { ...createOwnerForm(), username: 'owner_a', password: 'SYNTH-PASS-1234', confirmPassword: 'SYNTH-PASS-1234' };
  const mismatch = validateOwnerForm({ ...form, confirmPassword: 'SYNTH-PASS-9999' }, 'cloud');
  assert.equal(mismatch.ok, false);
  assert.match(!mismatch.ok ? mismatch.error : '', /不一致/);
  assert.deepEqual([
    validateOwnerForm({ ...form, password: 'short', confirmPassword: 'short' }, 'cloud').ok, validateOwnerForm(form, 'cloud').ok,
    validateOwnerForm({ ...createOwnerForm(), username: 'owner_local' }, 'standalone').ok,
    validateOwnerForm({ ...createOwnerForm(), username: 'owner_local', enablePasscodeLock: true }, 'standalone').ok,
    validateOwnerForm({ ...createOwnerForm(), username: 'owner_local', enablePasscodeLock: true, password: 'SYNTH6', confirmPassword: 'SYNTH6' }, 'standalone').ok,
    validateAssistDraft({ username: '   ', displayName: '', enablePasscodeLock: false }).ok,
  ], [false, true, true, false, true, false]);
  const manual = startManualFromChoose(verified);
  const assist = startAssistFromChoose(manual);
  const previewed = applyAssistPreview({ ...assist, assist: { username: 'owner_assist', displayName: '助手预填', enablePasscodeLock: true } }, { username: 'owner_assist', displayName: '助手预填', enablePasscodeLock: true });
  const switched = switchAssistToManual(previewed);
  const passwordStep = confirmAssistToPassword(previewed);
  const cancelled = cancelAssistToChoose(previewed);
  assert.deepEqual([
    manual.step, assist.step, assist.preview, previewed.preview?.username, previewed.preview?.enablePasscodeLock,
    switched.step, switched.manual.username, switched.manual.displayName, switched.manual.password,
    passwordStep.step, passwordStep.manual.username, passwordStep.manual.password, cancelled.step, cancelled.preview,
  ], ['manual', 'assist', undefined, 'owner_assist', true, 'manual', 'owner_assist', '助手预填', '', 'assist_password', 'owner_assist', '', 'choose', undefined]);
  const ownerPayload = buildOwnerPayload({ mode: 'cloud', form: { ...form, username: ' owner_a ', displayName: '机主' }, via: 'assisted', bootstrapTicket: 'bkt_inst_cloud_demo.synth', instanceId: 'inst_cloud_demo' });
  assert.deepEqual([ownerPayload.username, ownerPayload.via, ownerPayload.bootstrapTicket, ownerPayload.instanceId, ownerPayload.moduleSwitches, DEFAULT_MODULE_SWITCHES.learning, DEFAULT_MODULE_SWITCHES.news], ['owner_a', 'assisted', 'bkt_inst_cloud_demo.synth', 'inst_cloud_demo', DEFAULT_MODULE_SWITCHES, false, false]);
  const previewPayload = buildAssistPreviewPayload({ mode: 'cloud', draft: { username: 'owner_assist', displayName: '助手预填', enablePasscodeLock: false }, bootstrapTicket: 'bkt_inst_cloud_demo.synth', instanceId: 'inst_cloud_demo' });
  for (const key of Object.keys(previewPayload)) assert.equal(/^(password|confirmPassword|passcode|secret)$/i.test(key), false, `secret key leaked: ${key}`);
  assert.deepEqual([previewPayload.bootstrapTicket, previewPayload.instanceId], ['bkt_inst_cloud_demo.synth', 'inst_cloud_demo']);
  const standalonePayload = buildOwnerPayload({ mode: 'standalone', form: { ...createOwnerForm(), username: 'owner_local' }, via: 'manual', bootstrapTicket: 'ignored', instanceId: 'ignored' });
  assert.equal('password' in standalonePayload || 'bootstrapTicket' in standalonePayload || 'instanceId' in standalonePayload, false);
  const reset = resetOnboardingToStart({ ...verified, deployerCode: 'leftover', bootstrapTicket: 'bkt_stale' });
  assert.deepEqual([reset.step, reset.bootstrapTicket, reset.deployerCode, reset.manual.username, resetOnboardingToStart({ ...start, step: 'manual' }).step], ['deployer', undefined, '', '', 'choose']);
});

test('FIRST-04/06 error copy and single-flight submit guard', () => {
  const cases: Array<[ApiError, RegExp]> = [
    [new ApiError(403, 'deployer_code_invalid', 'invalid'), /不正确/], [new ApiError(410, 'deployer_code_expired', 'expired'), /过期/],
    [new ApiError(409, 'deployer_code_used', 'used'), /用过|使用/], [new ApiError(403, 'cross_instance_rejected', 'cross'), /不属于当前工作台/],
    [new ApiError(409, 'already_initialized', 'init'), /已有账号，请直接登录/], [new ApiError(403, 'bootstrap_ticket_invalid', 'bad'), /重新验证/],
    [new ApiError(400, 'password_not_allowed_in_assist', 'bad'), /密码不能交给助手/],
  ];
  for (const [err, pattern] of cases) assert.match(formatBootstrapError(err), pattern);
  assert.match(formatBootstrapError(new TypeError('Failed to fetch')), /网络/);
  const guard = createSingleFlightGuard();
  assert.deepEqual([guard.tryStart(), guard.tryStart()], [true, false]);
  guard.finish();
  assert.equal(guard.tryStart(), true);
  guard.finish();
});

test('FIRST-01..06 onboarding/pairing UI renders restrained Chinese cards without inline styles', () => {
  const cloudHtml = renderToStaticMarkup(React.createElement(FirstUseOnboarding, { status: cloudStatus, onCompleted: () => {}, onGoLogin: () => {} }));
  for (const text of ['部署者验证码', '验证部署者', '取消']) assert.ok(cloudHtml.includes(text), text);
  const standaloneHtml = renderToStaticMarkup(React.createElement(FirstUseOnboarding, { status: standaloneStatus, onCompleted: () => {}, onGoLogin: () => {} }));
  for (const text of ['交给 AI 助手自动配置', '含账号与密码', '我自己手动填写', '手动创建', '每日一知', '新闻']) assert.ok(standaloneHtml.includes(text), text);
  assert.equal(standaloneHtml.includes('让助手协助填写'), false);
  const recoveryHtml = renderToStaticMarkup(React.createElement(FirstUseOnboarding, { status: { ...standaloneStatus, needsBootstrap: false, state: 'ambiguous_owner', recoveryHint: '检测到多个活跃管理员，请先在本地用密码登录确认机主身份', deployerVerificationRequired: false, canAssistNonSecretSteps: false }, onCompleted: () => {}, onGoLogin: () => {} }));
  assert.ok(recoveryHtml.includes('检测到多个活跃管理员'));
  assert.equal(recoveryHtml.includes('data-action="create-owner"'), false);
  const pairHtml = renderToStaticMarkup(React.createElement(CloudPairingGuide, { variant: 'page', useCredentialStore: false }));
  for (const text of ['连接已有工作台', '工作台地址', '个人访问密钥']) assert.ok(pairHtml.includes(text), text);
  assert.equal([cloudHtml, standaloneHtml, recoveryHtml, pairHtml].some((html) => html.includes('style=')), false);
});

test('entry wiring checks bootstrap-status before auth/me and reuses components in App/store/WidgetView', () => {
  const storeSrc = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(storeSrc.includes("'/api/auth/bootstrap-status'"));
  assert.ok(storeSrc.indexOf("'/api/auth/bootstrap-status'") < storeSrc.indexOf("'/api/auth/me', { signal: bootSignal }"));
  const appSrc = readSrc('App.tsx');
  const onboardingSrc = readSrc('components/FirstUseOnboarding.tsx');
  assert.ok(appSrc.includes('FirstUseOnboarding') && appSrc.includes('CloudPairingGuide'));
  assert.ok(onboardingSrc.includes('createSingleFlightGuard') && onboardingSrc.includes('type="password"') && onboardingSrc.includes('previewAssistBootstrap'));
  assert.ok(readSrc('components/CloudPairingGuide.tsx').includes('createPairingController') && readSrc('views/WidgetView.tsx').includes('CloudPairingGuide'));
});

test('FIRST-05 pairing validation, valid identity, invalid credential and unreachable address', async () => {
  assert.deepEqual([
    validatePairingInput({ serverUrl: 'ftp://bad.example', token: 'wba_tok_1' }).ok,
    validatePairingInput({ serverUrl: 'https://cloud.example.com', token: '' }).ok,
    validatePairingInput({ serverUrl: 'https://cloud.example.com', token: 'bad_token' }).ok,
    JSON.stringify(validatePairingInput({ serverUrl: ' https://cloud.example.com/// ', token: ' wba_tok_1 ' })),
  ], [false, false, false, JSON.stringify({ ok: true, serverUrl: 'https://cloud.example.com', token: 'wba_tok_1' })]);
  const calls: Array<{ url: string; auth?: string }> = [];
  const okController = createPairingController({
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization; calls.push({ url, auth });
      return url.endsWith('/health') ? json({ ok: true }) : json({ ok: true, actor: { userId: 'usr_cloud_1', username: 'cloud_owner', displayName: '云端机主', tenantId: 'default' } });
    }) as typeof fetch,
  });
  const paired = await okController.pair({ serverUrl: 'https://cloud.example.com/', token: 'wba_valid_tok' });
  assert.equal(paired.status, 'paired');
  assert.deepEqual([paired.status === 'paired' && paired.serverUrl, paired.status === 'paired' && paired.user.userId, paired.status === 'paired' && paired.user.username], ['https://cloud.example.com', 'usr_cloud_1', 'cloud_owner']);
  assert.deepEqual(calls, [{ url: 'https://cloud.example.com/health', auth: undefined }, { url: 'https://cloud.example.com/api/auth/me', auth: 'Bearer wba_valid_tok' }]);
  const persisted: WidgetPairingInput[] = [];
  if (paired.status === 'paired') assert.equal((await persistPairingIfCurrent(okController, paired, async (cfg) => { persisted.push(cfg); return { ok: true }; })).status, 'saved');
  assert.deepEqual(persisted, [{ serverUrl: 'https://cloud.example.com', token: 'wba_valid_tok' }]);
  const invalid = await createPairingController({ fetchFn: (async (input: RequestInfo | URL) => (String(input).endsWith('/health') ? json({ ok: true }) : json({ ok: false, error: 'unauthorized' }, 401))) as typeof fetch }).pair({ serverUrl: 'https://cloud.example.com', token: 'wba_revoked_tok' });
  assert.equal(invalid.status, 'unauthorized');
  assert.match(invalid.status === 'unauthorized' ? invalid.error : '', /无效|失效/);
  const noSave: WidgetPairingInput[] = [];
  await persistPairingIfCurrent({ isCurrent: () => true }, invalid, async (cfg) => { noSave.push(cfg); return { ok: true }; });
  const down = await createPairingController({ fetchFn: (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch }).pair({ serverUrl: 'https://down.example.com', token: 'wba_valid_tok' });
  const wrong = await createPairingController({ fetchFn: (async () => json({ error: 'not found' }, 404)) as typeof fetch }).pair({ serverUrl: 'https://wrong.example.com', token: 'wba_valid_tok' });
  assert.deepEqual([noSave.length, down.status, down.status === 'unreachable' && /无法连接/.test(down.error), wrong.status], [0, 'unreachable', true, 'unreachable']);
});

test('FIRST-05.006/009 cancel, retry and late old response never overwrite the new identity', async () => {
  const pendingMe = new Map<string, ReturnType<typeof deferred<Response>>>();
  const calls: Array<{ url: string; auth?: string; signal?: AbortSignal }> = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
    calls.push({ url, auth, signal: init?.signal ?? undefined });
    if (url.endsWith('/health')) return json({ ok: true });
    const d = deferred<Response>(); pendingMe.set(auth ?? '', d); return d.promise;
  }) as typeof fetch;
  const controller = createPairingController({ fetchFn });
  const persisted: WidgetPairingInput[] = [];
  const persist = async (cfg: WidgetPairingInput) => { persisted.push(cfg); return { ok: true }; };
  const attemptA = controller.pair({ serverUrl: 'https://cloud.example.com', token: 'wba_account_a' });
  await tick();
  const attemptB = controller.pair({ serverUrl: 'https://cloud.example.com', token: 'wba_account_b' });
  await tick();
  const abortedA = calls.find((c) => c.auth === 'Bearer wba_account_a')?.signal?.aborted;
  const userB: PairedWidgetUser = { userId: 'usr_b', username: 'cloud_b', displayName: '乙', tenantId: 'default' };
  pendingMe.get('Bearer wba_account_b')!.resolve(json({ ok: true, actor: userB }));
  const outcomeB = await attemptB;
  assert.equal(outcomeB.status === 'paired' && outcomeB.user.userId, 'usr_b');
  if (outcomeB.status === 'paired') assert.equal((await persistPairingIfCurrent(controller, outcomeB, persist)).status, 'saved');
  pendingMe.get('Bearer wba_account_a')!.resolve(json({ ok: true, actor: { userId: 'usr_a', username: 'cloud_a', displayName: '甲' } }));
  const outcomeA = await attemptA;
  assert.equal(outcomeA.status, 'stale');
  assert.equal((await persistPairingIfCurrent(controller, outcomeA, persist)).status, 'stale');
  assert.deepEqual([abortedA, persisted], [true, [{ serverUrl: 'https://cloud.example.com', token: 'wba_account_b' }]]);
  const cancelledMe = new Map<string, ReturnType<typeof deferred<Response>>>();
  const cancelController = createPairingController({
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/health')) return json({ ok: true });
      const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? '';
      const d = deferred<Response>(); cancelledMe.set(auth, d); return d.promise;
    }) as typeof fetch,
  });
  const inFlight = cancelController.pair({ serverUrl: 'https://cloud.example.com', token: 'wba_cancel_me' });
  await tick();
  cancelController.cancel();
  cancelledMe.get('Bearer wba_cancel_me')!.resolve(json({ ok: true, actor: { userId: 'usr_x', username: 'x' } }));
  assert.equal((await inFlight).status, 'cancelled');
  const cancelPersist: WidgetPairingInput[] = [];
  await persistPairingIfCurrent(cancelController, { status: 'cancelled' }, async (cfg) => { cancelPersist.push(cfg); return { ok: true }; });
  assert.equal(cancelPersist.length, 0);
});

test('FIRST-05.008/010 401 revocation clears binding while other statuses keep it', async () => {
  const writes: WidgetPairingInput[] = [];
  const persist = async (cfg: WidgetPairingInput) => { writes.push(cfg); return { ok: true }; };
  assert.deepEqual([await clearPairingBindingOnAuthRevoked(403, persist), await clearPairingBindingOnAuthRevoked(500, persist), await clearPairingBindingOnAuthRevoked(401, persist)], [false, false, true]);
  assert.deepEqual(writes, [{ serverUrl: '', token: '' }]);
});

function createMemStorage(): StorageLike & { dump(): Record<string, string> } {
  const data = new Map<string, string>();
  return {
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
    dump: () => Object.fromEntries(data),
  };
}

test('FIRST-05.005 cancel while queued/locked never persists binding, preserves newer pairing, and stays unbound on reload', async () => {
  const storage = createMemStorage();
  const lockQueue: Array<() => void> = [];
  let lockHeld = false;
  const runLocked = async <R,>(_name: string, cb: () => Promise<R>): Promise<R> => {
    if (lockHeld) await new Promise<void>((res) => lockQueue.push(res));
    lockHeld = true;
    try { return await cb(); } finally { lockHeld = false; lockQueue.shift()?.(); }
  };
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { locks: { request: runLocked } }, configurable: true });
  try {
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/health')) return json({ ok: true });
      const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? '';
      const who = auth.includes('pair_b') ? { userId: 'usr_b', username: 'user_b', displayName: '乙' } : { userId: 'usr_a', username: 'user_a', displayName: '甲' };
      return json({ ok: true, actor: who });
    }) as typeof fetch;
    const controller = createPairingController({ fetchFn });
    const persist = (cfg: WidgetPairingInput, shouldCommit?: () => boolean) =>
      saveWidgetConnectionLocked(cfg, { storage, shouldCommit } as Parameters<typeof saveWidgetConnectionLocked>[1]);
    const blocker = deferred<void>();
    const hold = runLocked('wb_widget_verified_identity_lock', () => blocker.promise);
    const outA = await controller.pair({ serverUrl: 'https://cloud-a.example.com', token: 'wba_pair_a' });
    assert.equal(outA.status, 'paired');
    const savingA = persistPairingIfCurrent(controller, outA, persist);
    await tick();
    controller.cancel();
    blocker.resolve();
    await hold;
    assert.equal((await savingA).status, 'stale');
    assert.deepEqual(Object.keys(storage.dump()), []);
    const reloadedEmpty = await loadWidgetConnectionAsync({ storage });
    assert.deepEqual([reloadedEmpty.serverUrl, reloadedEmpty.token], ['', '']);
    // Cancel while holding lock during async credential load before commit, then start new pairing B
    const credLoad = deferred<{ ok: true; token: string | null }>();
    let savedCreds = 0;
    const credBackend: PairingCredentialBackend = {
      loadPairingToken: () => credLoad.promise,
      savePairingToken: async () => { savedCreds += 1; return { ok: true }; },
      clearPairingToken: async () => ({ ok: true }),
    };
    const outA2 = await controller.pair({ serverUrl: 'https://cloud-a.example.com', token: 'wba_pair_a2' });
    const savingA2 = persistPairingIfCurrent(controller, outA2, (cfg, shouldCommit) =>
      saveWidgetConnectionLocked(cfg, { storage, useCredentialStore: true, credentialStore: credBackend, shouldCommit } as Parameters<typeof saveWidgetConnectionLocked>[1])
    );
    await tick();
    controller.cancel();
    const outB = await controller.pair({ serverUrl: 'https://cloud-b.example.com', token: 'wba_pair_b' });
    const savingB = persistPairingIfCurrent(controller, outB, persist);
    credLoad.resolve({ ok: true, token: null });
    assert.deepEqual([(await savingA2).status, (await savingB).status, savedCreds], ['stale', 'saved', 0]);
    const reloadedB = await loadWidgetConnectionAsync({ storage });
    assert.deepEqual([reloadedB.serverUrl, reloadedB.token], ['https://cloud-b.example.com', 'wba_pair_b']);
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav); else delete (globalThis as Record<string, unknown>).navigator;
  }
});

test('FIRST-02.007 editing assist draft invalidates stale preview and preserves latest non-secret fields on manual switch', () => {
  const verified = applyDeployerVerified(createOnboardingFlowState(cloudStatus), { bootstrapTicket: 'bkt_inst_cloud_demo.synth', instanceId: 'inst_cloud_demo' });
  const assist = startAssistFromChoose(verified);
  const drafted = updateAssistDraft(assist, { username: 'draftone', displayName: '草稿一', enablePasscodeLock: false });
  const previewed = applyAssistPreview(drafted, { username: 'draftone', displayName: '草稿一', enablePasscodeLock: false }, drafted.assistDraftSeq);
  assert.equal(previewed.preview?.username, 'draftone');
  const edited = updateAssistDraft(previewed, { username: 'drafttwo', displayName: '草稿二', enablePasscodeLock: true });
  assert.equal(edited.preview, undefined);
  const switchedFromAssist = switchAssistToManual(edited);
  assert.deepEqual([switchedFromAssist.step, switchedFromAssist.manual.username, switchedFromAssist.manual.displayName, switchedFromAssist.manual.enablePasscodeLock, switchedFromAssist.manual.password], ['manual', 'drafttwo', '草稿二', true, '']);
  const afterLatePreview = applyAssistPreview(edited, { username: 'draftone', displayName: '草稿一', enablePasscodeLock: false }, drafted.assistDraftSeq);
  assert.deepEqual([afterLatePreview.assist.username, afterLatePreview.preview], ['drafttwo', undefined]);
  const pwdStep = confirmAssistToPassword(previewed);
  const editedPwdStep = { ...pwdStep, manual: { ...pwdStep.manual, username: 'draftthree', displayName: '草稿三', enablePasscodeLock: true, password: 'SynthPass#9', confirmPassword: 'SynthPass#9' } };
  const switchedFromPwd = switchAssistToManual(editedPwdStep);
  assert.deepEqual([switchedFromPwd.step, switchedFromPwd.manual.username, switchedFromPwd.manual.displayName, switchedFromPwd.manual.enablePasscodeLock, switchedFromPwd.manual.password, switchedFromPwd.manual.confirmPassword], ['manual', 'draftthree', '草稿三', true, '', '']);
});

test('WIDGET SSE onAuthError forwards real status so 403 does not clear pairing binding', async () => {
  const widgetSrc = readSrc('views/WidgetView.tsx');
  assert.match(widgetSrc, /onAuthError:\s*\(status\)\s*=>\s*\n?\s*invalidateWidgetAuthFor\(identityRef\.current,\s*WIDGET_AUTH_EXPIRED_NOTICE,\s*status\)/);
  const writes: WidgetPairingInput[] = [];
  const clearOn403 = await clearPairingBindingOnAuthRevoked(403, async (cfg) => { writes.push(cfg); return { ok: true }; });
  assert.deepEqual([clearOn403, writes.length], [false, 0]);
});
