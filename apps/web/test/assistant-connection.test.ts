import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import {
  ASSISTANT_CHANNEL_POLL_INTERVAL_MS,
  ASSISTANT_TEST_QUESTION,
  createAiChannelGuard,
  DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
  isAiChannelStatusEvent,
  mergeAssistantChannelSnapshot,
  resolveAssistantConnectionPresentation,
  resolveAssistantHistoryRecheckAction,
  resolveAssistantLocalVerifyResolution,
  resolveAssistantRecheckResolution,
  resolveLocalAgentTestResolution,
  resolveReadbackFailureSnapshot,
  resolveSseConnectEffects,
  shouldPollAssistantChannel,
  type AssistantChannelSnapshot,
} from '../src/lib/assistant-connection';
import { classifyActionSlices } from '../src/store/mutation-effects';

const SETTINGS_VIEW_PATH = fileURLToPath(new URL('../src/views/SettingsView.tsx', import.meta.url));
const ASSISTANT_PANEL_PATH = fileURLToPath(new URL('../src/components/AssistantPanel.tsx', import.meta.url));
const STORE_PATH = fileURLToPath(new URL('../src/store/useWorkbenchStore.tsx', import.meta.url));

test('resolveAssistantConnectionPresentation distinguishes standalone unconfigured, unverified, and online states', () => {
  const unconfigured = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      deploymentMode: 'standalone',
      localBridgeAllowed: true,
      localCliAllowed: true,
    },
    hasExternalTokens: false,
  });

  assert.equal(unconfigured.statusKind, 'offline');
  assert.equal(unconfigured.headerStatusText, '未连接');
  assert.equal(unconfigured.dotClass, '');
  assert.equal(unconfigured.card?.primaryAction?.kind, 'goto_local_agent');
  assert.equal(unconfigured.card?.primaryAction?.label, '前往配置本机 Agent');
  assert.equal(unconfigured.card?.secondaryAction?.kind, 'recheck');
  assert.deepEqual(
    unconfigured.card?.layers.map((item) => [item.label, item.value]),
    [
      ['机主账号', '已就绪'],
      ['Skill / CLI 通道', '未配置'],
      ['右侧对话通道', '未连接'],
    ],
  );

  const unverified = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      source: 'local',
      configured: true,
      online: false,
      localVerified: false,
      deploymentMode: 'standalone',
      localBridgeAllowed: true,
      localCliAllowed: true,
    },
    hasExternalTokens: false,
  });

  assert.equal(unverified.statusKind, 'unverified');
  assert.equal(unverified.headerStatusText, '待验证');
  assert.equal(unverified.dotClass, 'is-pending');
  assert.equal(unverified.card?.primaryAction?.kind, 'verify_local');
  assert.equal(unverified.card?.secondaryAction?.kind, 'goto_local_agent');
  assert.equal(unverified.card?.layers[2]?.value, '待验证');

  const online = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      source: 'local',
      configured: true,
      online: true,
      localVerified: true,
      deploymentMode: 'standalone',
      localBridgeAllowed: true,
      localCliAllowed: true,
    },
    hasExternalTokens: false,
  });

  assert.equal(online.statusKind, 'online');
  assert.equal(online.headerStatusText, '已连接');
  assert.equal(online.dotClass, 'is-online');
  assert.equal(online.card, null);
});

test('resolveAssistantConnectionPresentation keeps cloud/cloud-thin off local-agent dead-end and separates Skill/CLI from right-sidebar chat', () => {
  const cloudWithPat = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      source: 'none',
      configured: false,
      online: false,
      localVerified: false,
      deploymentMode: 'cloud-relay',
      localBridgeAllowed: false,
      localCliAllowed: false,
    },
    hasExternalTokens: true,
  });

  assert.equal(cloudWithPat.statusKind, 'offline');
  assert.equal(cloudWithPat.headerStatusText, '未连接');
  assert.notEqual(cloudWithPat.card?.primaryAction?.kind, 'goto_local_agent');
  assert.notEqual(cloudWithPat.card?.secondaryAction?.kind, 'goto_local_agent');
  assert.equal(cloudWithPat.card?.primaryAction?.kind, 'recheck');
  assert.equal(cloudWithPat.card?.secondaryAction?.kind, 'goto_external_agent');
  assert.deepEqual(
    cloudWithPat.card?.layers.map((item) => [item.label, item.value]),
    [
      ['机主账号', '已就绪'],
      ['Skill / CLI 通道', '已启用密钥'],
      ['右侧对话通道', '未连接'],
    ],
  );
  assert.match(cloudWithPat.card?.note ?? '', /不代表右侧实时对话已连通/);

  const disabled = resolveAssistantConnectionPresentation({
    chatEnabled: false,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      online: true,
    },
    hasExternalTokens: true,
  });
  assert.equal(disabled.statusKind, 'disabled');
  assert.equal(disabled.headerStatusText, '已关闭');
  assert.equal(disabled.card, null);
  assert.ok(ASSISTANT_TEST_QUESTION.length > 0);
});

test('SettingsView saves draft before testing local agent, refreshes AI status, and has zero inline styles', () => {
  const settingsSrc = readFileSync(SETTINGS_VIEW_PATH, 'utf8');
  const panelSrc = readFileSync(ASSISTANT_PANEL_PATH, 'utf8');

  assert.equal(settingsSrc.includes('style={{'), false, 'SettingsView must not use inline styles');
  assert.equal(panelSrc.includes('style={{'), false, 'AssistantPanel must not use inline styles');

  const testFnStart = settingsSrc.indexOf('const handleTestLocalAgent = async () =>');
  assert.ok(testFnStart > -1, 'handleTestLocalAgent should exist');
  const testFnSlice = settingsSrc.slice(testFnStart, settingsSrc.indexOf('const handleOpenAssistantTestChat =', testFnStart));

  const saveIdx = testFnSlice.indexOf('await saveLocalAgentConfig(');
  const testCallIdx = testFnSlice.indexOf("'/api/settings/local-agent/test'");
  const refreshIdx = testFnSlice.indexOf('await readbackAiChannel({');

  assert.ok(saveIdx > -1, 'handleTestLocalAgent should save draft when dirty');
  assert.ok(testCallIdx > -1, 'handleTestLocalAgent should call local-agent/test');
  assert.ok(saveIdx < testCallIdx, 'saveLocalAgentConfig must run BEFORE local-agent/test so verifiedByUser is preserved');
  assert.ok(refreshIdx > testCallIdx, 'unified readbackAiChannel must run AFTER local-agent/test (incl. failures)');
  assert.ok(settingsSrc.includes('const aiOnline = aiConnection.online;'));
  assert.equal(settingsSrc.includes('setLocalAgentTestResult'), false);
  assert.ok(settingsSrc.includes('data-open-assistant-test-chat="true"'), 'SettingsView should offer right-sidebar test chat CTA');
  assert.ok(settingsSrc.includes('data-local-bridge-allowed="false"'), 'SettingsView should show cloud explanation when local bridge is disallowed');
});

test('account switch clears full aiChannel snapshot and rejects old-account responses', () => {
  const storeSrc = readFileSync(STORE_PATH, 'utf8');
  const start = storeSrc.indexOf('const clearPrivateState = useCallback(() => {');
  assert.ok(start > -1);
  const clearBody = storeSrc.slice(start, storeSrc.indexOf('}, [setActiveView]);', start));
  assert.ok(clearBody.includes('setAiChannel(DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT)'));
  assert.ok(clearBody.includes('aiChannelGuardRef.current.resetAccount()'));
  assert.ok(storeSrc.includes('const readbackAiChannel = useCallback('));
  assert.ok(storeSrc.includes('aiChannelGuardRef.current.isSessionCurrent(account, ticket)'));

  const guard = createAiChannelGuard();
  const oldAccount = { generation: 1, userId: 'alice' };
  const oldTicket = guard.beginRequest(oldAccount);
  guard.resetAccount();
  const newAccount = { generation: 2, userId: 'bob' };
  let channel: AssistantChannelSnapshot = { ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT };
  assert.deepEqual(channel, DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT);
  assert.equal(guard.isRequestCurrent(newAccount, oldTicket), false);
  const bobTicket = guard.beginRequest(newAccount);
  assert.equal(guard.isRequestCurrent(newAccount, bobTicket), true);
  channel = mergeAssistantChannelSnapshot(channel, {
    source: 'remote',
    configured: true,
    online: true,
    deploymentMode: 'cloud-relay',
    agentDisplayName: 'Bob Cloud',
  });
  assert.equal(channel.online, true);
  assert.equal(channel.localVerified, false);
  assert.equal(guard.isRequestCurrent(newAccount, oldTicket), false);
});

test('same-account out-of-order responses keep new offline over old online', () => {
  const guard = createAiChannelGuard();
  const account = { generation: 1, userId: 'alice' };
  let channel: AssistantChannelSnapshot = { ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT };
  const apply = (ticket: ReturnType<typeof guard.beginRequest>, patch: Partial<AssistantChannelSnapshot>) => {
    if (!guard.isRequestCurrent(account, ticket)) return false;
    channel = mergeAssistantChannelSnapshot(channel, patch);
    return true;
  };
  const olderOnline = guard.beginRequest(account);
  const newerOffline = guard.beginRequest(account);
  assert.equal(
    apply(newerOffline, {
      source: 'local',
      configured: true,
      online: false,
      localVerified: false,
      deploymentMode: 'standalone',
      localBridgeAllowed: true,
    }),
    true
  );
  assert.equal(apply(olderOnline, { source: 'local', configured: true, online: true, localVerified: true }), false);
  assert.equal(channel.online, false);
  assert.equal(channel.localVerified, false);
});

test('config version changes discard in-flight status and test-session responses', () => {
  const guard = createAiChannelGuard();
  const account = { generation: 1, userId: 'alice' };
  const sessionBeforeConfig = guard.captureSession(account);
  const requestBeforeConfig = guard.beginRequest(account);
  guard.bumpConfigVersion();
  assert.equal(guard.isSessionCurrent(account, sessionBeforeConfig), false);
  assert.equal(guard.isRequestCurrent(account, requestBeforeConfig), false);
  const requestAfterConfig = guard.beginRequest(account);
  assert.equal(guard.isRequestCurrent(account, requestAfterConfig), true);
  assert.equal(guard.isSessionCurrent(account, guard.captureSession(account)), true);
});

test('async race regression discards late old online, old config, and old account responses', async () => {
  const guard = createAiChannelGuard();
  let account = { generation: 1, userId: 'alice' };
  let channel: AssistantChannelSnapshot = { ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT };
  const startRequest = (patch: Partial<AssistantChannelSnapshot>) => {
    const ticket = guard.beginRequest(account);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const settle = gate.then(() => {
      if (!guard.isRequestCurrent(account, ticket)) return 'stale' as const;
      channel = mergeAssistantChannelSnapshot(channel, patch);
      return 'applied' as const;
    });
    return { settle, release };
  };
  const oldOnline = startRequest({ source: 'local', configured: true, online: true, localVerified: true });
  const newOffline = startRequest({
    source: 'local', configured: true, online: false, localVerified: false, deploymentMode: 'standalone', localBridgeAllowed: true,
  });
  newOffline.release();
  assert.equal(await newOffline.settle, 'applied');
  oldOnline.release();
  assert.equal(await oldOnline.settle, 'stale');
  assert.equal(channel.online, false);

  const beforeConfig = startRequest({ online: true, localVerified: true });
  guard.bumpConfigVersion();
  beforeConfig.release();
  assert.equal(await beforeConfig.settle, 'stale');
  assert.equal(channel.online, false);

  const beforeSwitch = startRequest({ online: true, localVerified: true });
  account = { generation: 2, userId: 'bob' };
  guard.resetAccount();
  channel = { ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT };
  beforeSwitch.release();
  assert.equal(await beforeSwitch.settle, 'stale');
  assert.equal(channel.online, false);
});

test('502 failure reads back status and success only when current online and verified', () => {
  type Input = Parameters<typeof resolveLocalAgentTestResolution>[0];
  const base: Input = {
    sessionCurrent: true,
    testOk: true,
    refreshResult: 'applied',
    channel: { online: true, localVerified: true },
    latencyMs: 15.4,
  };
  const resolve = (patch: Partial<Input>) => resolveLocalAgentTestResolution({ ...base, ...patch });
  assert.deepEqual(
    resolve({
      testOk: false,
      testError: '本地 Agent 连通性测试失败：HTTP 502',
      channel: { online: false, localVerified: false },
    }),
    { kind: 'result', ok: false, text: '本地 Agent 连通性测试失败：HTTP 502' }
  );
  const refreshFailed = resolve({ refreshResult: 'failed' });
  assert.equal(refreshFailed.kind === 'result' && refreshFailed.ok, false);
  assert.deepEqual(resolve({ refreshResult: 'stale' }), { kind: 'discard' });
  assert.deepEqual(
    resolve({ sessionCurrent: true, testOk: false, testError: 'HTTP 502', refreshResult: 'stale' }),
    { kind: 'discard' }
  );
  for (const channel of [
    { online: true, localVerified: false },
    { online: false, localVerified: true },
    { online: false, localVerified: false },
  ]) {
    const out = resolve({ channel });
    assert.equal(out.kind === 'result' && out.ok, false);
  }
  assert.deepEqual(resolve({}), { kind: 'result', ok: true, text: '连接成功 · 15 ms' });
  assert.deepEqual(resolve({ sessionCurrent: false }), { kind: 'discard' });

  const settingsSrc = readFileSync(SETTINGS_VIEW_PATH, 'utf8');
  const start = settingsSrc.indexOf('const handleTestLocalAgent = async () =>');
  const slice = settingsSrc.slice(start, settingsSrc.indexOf('const handleOpenAssistantTestChat =', start));
  assert.ok(
    slice.indexOf('await readbackAiChannel({') > slice.indexOf("'/api/settings/local-agent/test'")
  );
  assert.ok(slice.includes('isTestCurrent()'));
});

test('AssistantPanel verify/recheck discard stale results and only toast when verified online', () => {
  type Input = Parameters<typeof resolveAssistantLocalVerifyResolution>[0];
  const base: Input = {
    sessionCurrent: true,
    testOk: true,
    refreshOutcome: 'applied',
    channel: { online: true, localVerified: true },
  };
  const verify = (patch: Partial<Input>) => resolveAssistantLocalVerifyResolution({ ...base, ...patch });
  assert.deepEqual(verify({ sessionCurrent: false }), { kind: 'discard' });
  assert.deepEqual(verify({}), { kind: 'toast', message: '本机助手已验证并连通' });
  assert.deepEqual(verify({ refreshOutcome: 'stale' }), { kind: 'discard' });
  assert.deepEqual(
    verify({ sessionCurrent: true, testOk: false, testError: 'HTTP 502', refreshOutcome: 'stale' }),
    { kind: 'discard' }
  );
  for (const patch of [
    { refreshOutcome: 'failed' as const },
    { channel: { online: true, localVerified: false } },
    { channel: { online: false, localVerified: true } },
    { testOk: false, refreshOutcome: 'failed' as const, testError: 'HTTP 502' },
  ]) {
    const out = verify(patch);
    assert.equal(out.kind === 'feedback' && out.tone, 'error');
  }
  assert.deepEqual(
    resolveAssistantRecheckResolution({ refreshOutcome: 'applied', channel: { online: true, localBridgeAllowed: false } }),
    { kind: 'clear' }
  );
  assert.deepEqual(
    resolveAssistantRecheckResolution({ refreshOutcome: 'stale', channel: { online: false, localBridgeAllowed: false } }),
    { kind: 'discard' }
  );
  const cloud = resolveAssistantRecheckResolution({ refreshOutcome: 'applied', channel: { online: false, localBridgeAllowed: false } });
  assert.match(cloud.kind === 'feedback' ? cloud.text : '', /agent-worker/);
  const localOut = resolveAssistantRecheckResolution({ refreshOutcome: 'applied', channel: { online: false, localBridgeAllowed: true } });
  assert.match(localOut.kind === 'feedback' ? localOut.text : '', /本机助手/);
});

test('reconnect refreshes channel status and historical chat still exposes a recheck entry', () => {
  assert.deepEqual(resolveSseConnectEffects(false), { refreshAiChannel: true, notifyJobRecovery: false });
  assert.deepEqual(resolveSseConnectEffects(true), { refreshAiChannel: true, notifyJobRecovery: true });
  const storeSrc = readFileSync(STORE_PATH, 'utf8');
  const onConnected = storeSrc.slice(
    storeSrc.indexOf('const onConnected = () => {'),
    storeSrc.indexOf('const onPing =')
  );
  assert.ok(onConnected.includes('resolveSseConnectEffects(isReconnect)'));
  assert.ok(onConnected.includes("readbackAiChannel({ affectedSource: 'active', background: true })"));

  const panelSrc = readFileSync(ASSISTANT_PANEL_PATH, 'utf8');
  const reconnectStart = panelSrc.indexOf("if (type === 'sse.reconnected')");
  const panelReconnect = panelSrc.slice(
    reconnectStart,
    panelSrc.indexOf('const jobId = String(d.jobId', reconnectStart)
  );
  assert.ok(panelReconnect.includes('recovery.reconnect()'));
  assert.equal(panelReconnect.includes('readbackAiChannel('), false);

  const offlineCloud = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: { ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT, deploymentMode: 'cloud-relay', localBridgeAllowed: false },
    hasExternalTokens: false,
  });
  const history = (
    connection: ReturnType<typeof resolveAssistantConnectionPresentation>,
    patch: { chatEnabled?: boolean; channelOnline?: boolean; hasChatMessages?: boolean } = {}
  ) =>
    resolveAssistantHistoryRecheckAction({
      chatEnabled: true,
      channelOnline: false,
      hasChatMessages: true,
      connection,
      ...patch,
    });
  assert.deepEqual(history(offlineCloud), { kind: 'recheck', label: '重新检测连接' });
  assert.equal(history(offlineCloud, { hasChatMessages: false }), null);
  assert.equal(history(offlineCloud, { channelOnline: true }), null);
  assert.equal(history(offlineCloud, { chatEnabled: false }), null);

  const unverifiedLocal = resolveAssistantConnectionPresentation({
    chatEnabled: true,
    channel: {
      ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
      source: 'local',
      configured: true,
      deploymentMode: 'standalone',
      localBridgeAllowed: true,
    },
    hasExternalTokens: false,
  });
  assert.deepEqual(history(unverifiedLocal), { kind: 'verify_local', label: '验证并连接' });
  assert.ok(panelSrc.includes('resolveAssistantHistoryRecheckAction'));
  assert.ok(panelSrc.includes('data-history-recheck-entry="true"'));
  assert.ok(panelSrc.includes('const hasChatMessages = messages.length > 0 || failedDrafts.length > 0;'));
});

test('first connect, low-frequency polling, channel-status SSE, and success readback keep assistant status fresh', () => {
  assert.equal(ASSISTANT_CHANNEL_POLL_INTERVAL_MS, 20_000);
  assert.equal(shouldPollAssistantChannel(DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT), true);
  assert.equal(shouldPollAssistantChannel({ online: false, unconfirmed: true }), true);
  assert.equal(shouldPollAssistantChannel({ online: false, unconfirmed: false }, { hidden: true }), false);
  assert.equal(shouldPollAssistantChannel({ online: true, unconfirmed: false }), false);
  assert.equal(shouldPollAssistantChannel({ online: true, unconfirmed: true }), true);
  assert.equal(isAiChannelStatusEvent({ type: 'ai.channel_status', online: true }), true);
  assert.equal(isAiChannelStatusEvent({ type: 'ai.channel_status', online: false }), false);
  assert.equal(isAiChannelStatusEvent({ type: 'mutation', online: true }), false);

  const storeSrc = readFileSync(STORE_PATH, 'utf8');
  const onConnected = storeSrc.slice(
    storeSrc.indexOf('const onConnected = () => {'),
    storeSrc.indexOf('const onPing =')
  );
  assert.ok(onConnected.includes('resolveSseConnectEffects(isReconnect)'));
  assert.ok(onConnected.includes("readbackAiChannel({ affectedSource: 'active', background: true })"));

  const pollingStart = storeSrc.indexOf('const assistantChannelNeedsPoll = shouldPollAssistantChannel(aiChannel);');
  assert.ok(pollingStart > -1, 'store should gate polling by authoritative channel status');
  const pollingSlice = storeSrc.slice(
    pollingStart,
    storeSrc.indexOf('const refreshAll = useCallback(', pollingStart)
  );
  assert.ok(pollingSlice.includes('ASSISTANT_CHANNEL_POLL_INTERVAL_MS'));
  assert.ok(pollingSlice.includes('document.hidden'));
  assert.ok(pollingSlice.includes("document.addEventListener('visibilitychange'"));
  assert.ok(pollingSlice.includes("window.addEventListener('focus'"));
  assert.ok(pollingSlice.includes('readbackAiChannel({ affectedSource: \'active\''));

  assert.ok(storeSrc.includes("es.addEventListener('ai.channel_status', onAiChannelStatus)"));
  assert.ok(storeSrc.includes('isAiChannelStatusEvent(parsed)'));
  assert.ok(storeSrc.includes('settingKey: derivedSettingKey'));
  assert.ok(classifyActionSlices('user.settings.update', { settingKey: 'local_agent_config' }).includes('aiStatus'));
  assert.ok(classifyActionSlices('user.settings.update', { settingKey: 'aiSlots' }).includes('aiStatus'));
  assert.ok(classifyActionSlices('user.settings.update', { settingKey: 'model' }).includes('aiStatus'));

  const settingsSrc = readFileSync(SETTINGS_VIEW_PATH, 'utf8');
  const slotStart = settingsSrc.indexOf('const handleTestSlot = async');
  assert.ok(slotStart > -1);
  const slotSlice = settingsSrc.slice(
    slotStart,
    settingsSrc.indexOf('const handleRefreshStatus = async', slotStart)
  );
  assert.ok(slotSlice.indexOf('readbackAiChannel({') > slotSlice.indexOf("'/api/settings/ai/test'"));

  const panelSrc = readFileSync(ASSISTANT_PANEL_PATH, 'utf8');
  const doneStart = panelSrc.indexOf('const applyJobDone = useCallback(');
  assert.ok(doneStart > -1);
  const doneSlice = panelSrc.slice(
    doneStart,
    panelSrc.indexOf('const runFailureChannelReadback = useCallback(', doneStart)
  );
  assert.ok(doneSlice.includes('readbackAiChannel({ affectedSource: \'active\' })'));
});

test('P2: SSE background readback coalesces with manual local test readback and preserves same-config receipt', async () => {
  const storeSrc = readFileSync(STORE_PATH, 'utf8');
  const start = storeSrc.indexOf('const readbackAiChannel = useCallback(');
  const code = storeSrc.slice(start, storeSrc.indexOf('const refreshAiStatus = useCallback(', start));
  assert.ok(storeSrc.includes("readbackAiChannel({ affectedSource: 'active', background: true })") && storeSrc.includes('markUnconfirmedOnFailure: false, background: true'));
  const settingsSrc = readFileSync(SETTINGS_VIEW_PATH, 'utf8');
  assert.ok(settingsSrc.includes('localAgentTestFeedbackRef') && settingsSrc.includes('savedLocalTest.fingerprint === localAgentFingerprint'));
  const makeStore = (pending: Array<(v: unknown) => void>) => {
    const guard = createAiChannelGuard(); const account = { generation: 1, userId: 'alice' };
    const aiChannelRef = { current: { ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT } };
    const state: { channel: AssistantChannelSnapshot; receipt: null | { ok: boolean; text: string } } = { channel: aiChannelRef.current, receipt: null };
    const js = ts.transpileModule(`${code}\n__out.readbackAiChannel = readbackAiChannel;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const out: Record<string, any> = {};
    vm.runInNewContext(js, { useCallback: (f: unknown) => f, Error, TypeError, __out: out, aiChannelGuardRef: { current: guard }, aiChannelRef, currentAiAccount: () => account, accountAbortRef: { current: new AbortController() }, apiFetch: () => new Promise((resolve) => pending.push(resolve)), commitAiChannel: (next: AssistantChannelSnapshot) => { aiChannelRef.current = next; state.channel = next; }, clearAiReceipt: () => { state.receipt = null; }, mergeAssistantChannelSnapshot, resolveReadbackFailureSnapshot, setConnectedAgent: () => {}, setModels: () => {}, setDefaultModel: () => {} });
    return { guard, account, state, readback: out.readbackAiChannel as (opts?: any) => Promise<any> };
  };
  const online = { source: 'local', configured: true, online: true, localVerified: true, deploymentMode: 'standalone', localBridgeAllowed: true }; const receipt = { ok: true, text: '连接成功 · 12 ms' };
  const bgPending: Array<(v: unknown) => void> = []; const s1 = makeStore(bgPending);
  const bg = s1.readback({ affectedSource: 'active', background: true });
  const manual = s1.readback({ affectedSource: 'local', expectedSession: s1.guard.captureSession(s1.account) });
  assert.equal(bgPending.length, 1, 'manual readback must join in-flight background readback');
  bgPending[0]!(online);
  assert.equal((await manual).outcome, 'applied');
  s1.state.receipt = receipt;
  assert.equal((await bg).outcome, 'applied');
  assert.deepEqual(s1.state.receipt, receipt, 'background readback must not clear same-config manual receipt');
  const manualPending: Array<(v: unknown) => void> = []; const s2 = makeStore(manualPending);
  const manual2 = s2.readback({ affectedSource: 'local', expectedSession: s2.guard.captureSession(s2.account) }); const bg2 = s2.readback({ affectedSource: 'active', background: true });
  assert.equal(manualPending.length, 1, 'background readback must join in-flight manual readback');
  manualPending[0]!(online);
  assert.equal((await manual2).outcome, 'applied');
  s2.state.receipt = receipt; await bg2;
  assert.deepEqual(s2.state.receipt, receipt, 'joined background readback must not mark manual readback stale');
  s2.guard.bumpConfigVersion(); assert.equal(s2.guard.getInFlightReadback(), null);
});
