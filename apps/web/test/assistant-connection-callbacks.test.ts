import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {
  createAiChannelGuard,
  DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
  mergeAssistantChannelSnapshot,
  resolveAiConnectionView,
  resolveAssistantConnectionPresentation,
  resolveAssistantHistoryRecheckAction,
  resolveAssistantLocalVerifyResolution,
  resolveAssistantRecheckResolution,
  resolveChannelFailureReadbackResolution,
  resolveLocalAgentTestResolution,
  resolveReadbackFailureSnapshot,
  type AiChannelSession,
  type AssistantChannelSnapshot,
} from '../src/lib/assistant-connection';
import { runLocalAgentProgramAction } from '../src/lib/desktop';

const SETTINGS_SRC = readFileSync(new URL('../src/views/SettingsView.tsx', import.meta.url), 'utf8');
const PANEL_SRC = readFileSync(new URL('../src/components/AssistantPanel.tsx', import.meta.url), 'utf8');
const STORE_SRC = readFileSync(new URL('../src/store/useWorkbenchStore.tsx', import.meta.url), 'utf8');

const slice = (src: string, start: string, end: string) => {
  const i = src.indexOf(start);
  const j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, `slice markers found: ${start}`);
  return src.slice(i, j);
};

function loadFns(code: string, names: string[], deps: Record<string, unknown>): Record<string, any> {
  const src = `${code}\n${names.map((n) => `__out.${n} = ${n};`).join('\n')}`;
  const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const out: Record<string, any> = {};
  vm.runInNewContext(js, { useCallback: (fn: unknown) => fn, Error, TypeError, ...deps, __out: out });
  return out;
}

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const localSnap = (patch: Partial<AssistantChannelSnapshot> = {}): AssistantChannelSnapshot => ({
  ...DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
  source: 'local',
  configured: true,
  online: true,
  localVerified: true,
  deploymentMode: 'standalone',
  localBridgeAllowed: true,
  localCliAllowed: true,
  ...patch,
});

function makeStore(fetchImpl: (path: string, init?: unknown) => Promise<any>) {
  const guard = createAiChannelGuard();
  const account = { generation: 1, userId: 'alice' };
  const aiChannelRef = { current: localSnap() };
  const state: { channel: AssistantChannelSnapshot; receipt: any } = { channel: aiChannelRef.current, receipt: null };
  const getAiChannelSession = () => guard.captureSession(account);
  const isAiChannelSessionCurrent = (s: AiChannelSession) => guard.isSessionCurrent(account, s);
  const commitAiChannel = (next: AssistantChannelSnapshot) => { aiChannelRef.current = next; state.channel = next; };
  const clearAiReceipt = () => { state.receipt = null; };
  const commitAiReceipt = (input: any, expected?: AiChannelSession) => {
    if (expected && !isAiChannelSessionCurrent(expected)) return false;
    const s = getAiChannelSession();
    state.receipt = { ...input, ...s, requestOrder: guard.currentRequestOrder() };
    return true;
  };
  const markAiConfigChanged = () => { guard.bumpConfigVersion(); clearAiReceipt(); return getAiChannelSession(); };
  const { readbackAiChannel } = loadFns(
    slice(STORE_SRC, 'const readbackAiChannel = useCallback(', 'const refreshAiStatus = useCallback('),
    ['readbackAiChannel'],
    {
      aiChannelGuardRef: { current: guard }, aiChannelRef, currentAiAccount: () => account,
      accountAbortRef: { current: new AbortController() }, apiFetch: fetchImpl, commitAiChannel, clearAiReceipt,
      mergeAssistantChannelSnapshot, resolveReadbackFailureSnapshot,
      setConnectedAgent: () => {}, setModels: () => {}, setDefaultModel: () => {},
    }
  );
  const view = () => resolveAiConnectionView(state.channel, state.receipt, getAiChannelSession());
  const presentation = () => resolveAssistantConnectionPresentation({ chatEnabled: true, channel: state.channel, hasExternalTokens: false });
  const historyRecheck = () => {
    const p = presentation();
    return resolveAssistantHistoryRecheckAction({ chatEnabled: true, channelOnline: view().online, hasChatMessages: true, connection: p });
  };
  return {
    guard, account, state, readbackAiChannel, getAiChannelSession, isAiChannelSessionCurrent,
    commitAiChannel, commitAiReceipt, clearAiReceipt, markAiConfigChanged, view, presentation, historyRecheck,
  };
}

function loadPanelFailure(store: ReturnType<typeof makeStore>, apiFetch: (...a: any[]) => Promise<any>) {
  const toasts: string[] = [];
  const failedDrafts: any[] = [];
  const fns = loadFns(
    slice(PANEL_SRC, 'const runFailureChannelReadback = useCallback(', 'const applyJobCancelled = useCallback('),
    ['applyJobFailure', 'runFailureChannelReadback'],
    {
      ...store, showToast: (m: string) => toasts.push(m), apiFetch,
      releaseQuoteSourceMeta: () => {}, settledJobsRef: { current: { mark: () => {} } },
      quoteJobTrackerRef: { current: { isInvalidated: () => false } }, effectiveScopeRef: { current: 'global' },
      activeJobRef: { current: { jobId: 'j1', scopeId: 'global', userPreview: 'hi' } }, optimisticDraftRef: { current: null },
      setActiveJob: () => {}, setSending: () => {}, setJobNotice: () => {},
      finishingJobsRef: { current: new Set<string>() }, markFinishingJob: () => {},
      quoteSendContextRef: { current: { generation: 1, userId: 'alice', accountGeneration: 1, scopeId: 'global' } },
      failedIdRef: { current: 1 }, setFailedDrafts: (fn: (p: any[]) => any[]) => failedDrafts.push(...fn(failedDrafts).slice(failedDrafts.length)),
      resolveChannelFailureReadbackResolution,
    }
  );
  return { ...fns, toasts, failedDrafts };
}

function loadSettingsHandlers(store: ReturnType<typeof makeStore>, opts: Record<string, any>) {
  const ui = { testing: false, saving: false, programBusy: false, programError: '' };
  const code =
    slice(SETTINGS_SRC, 'const saveLocalAgentConfig = (', 'const handleOpenAssistantTestChat = ') +
    '\n' + slice(SETTINGS_SRC, 'const handleLocalProgramAction = useCallback(', '  useEffect(() => {\n    setStaleInput');
  const fns = loadFns(code, ['saveLocalAgentConfig', 'handleTestLocalAgent', 'handleLocalProgramAction'], {
    ...store,
    localAgentMode: 'openai_compat', localAgentName: 'demo', localAgentEndpoint: 'http://127.0.0.1:4000', localAgentModel: 'm1',
    publicLocalAgent: { mode: 'openai_compat', name: 'demo', endpoint: 'http://127.0.0.1:4000', model: 'm1' },
    localAgentTokenDraft: '', localAgentTesting: false,
    localAgentTestingRef: { current: false }, localAgentSaveChainRef: { current: Promise.resolve() },
    localAgentSaveSeqRef: { current: 0 }, localAgentTestSeqRef: { current: 0 }, localProgramOpSeqRef: { current: 0 },
    setLocalAgentTesting: (v: boolean) => { ui.testing = v; }, setLocalAgentSaving: (v: boolean) => { ui.saving = v; },
    setLocalProgramBusy: (v: boolean) => { ui.programBusy = v; }, setLocalProgramError: (v: string) => { ui.programError = v; },
    setLocalAgentMode: () => {}, setLocalAgentTokenDraft: () => {}, setLocalAgentHasToken: () => {},
    buildLocalAgentSavePayload: (p: unknown) => p, buildLocalAgentTestPayload: (p: unknown) => p,
    resolveLocalAgentTestResolution, runLocalAgentProgramAction, loadAiSettings: async () => 'ok',
    getAccountSession: () => ({ generation: store.account.generation, userId: store.account.userId }),
    ...opts,
  });
  return { ...fns, ui };
}

test('C1 chat terminal failure & submit error share readback, keep recheck on pending, and spare independent remote', async () => {
  const submitSlice = slice(PANEL_SRC, 'const submitMessage = async (', 'const handleSend = async');
  assert.ok(submitSlice.includes("runFailureChannelReadback('submit-error'"));

  const gets: string[] = [];
  const s1 = makeStore(async (p) => {
    gets.push(p);
    return { source: 'local', configured: true, online: false, localVerified: false, localBridgeAllowed: true };
  });
  const p1 = loadPanelFailure(s1, async () => ({}));
  p1.applyJobFailure('j1', 'global', '本地通道中断');
  await flush();
  assert.deepEqual(gets, ['/api/ai/models']);
  assert.equal(s1.view().online, false);
  assert.equal(s1.presentation().statusKind, 'unverified');
  assert.ok(s1.historyRecheck(), 'offline after chat failure keeps history recheck entry');

  const s2 = makeStore(async () => { throw new Error('HTTP 502'); });
  const p2 = loadPanelFailure(s2, async () => ({}));
  p2.applyJobFailure('j2', 'global', '通道连接中断');
  await flush();
  assert.equal(s2.state.channel.unconfirmed, true);
  assert.equal(s2.state.channel.localVerified, false);
  assert.equal(s2.view().online, false);
  assert.equal(s2.presentation().statusKind, 'pending');
  assert.equal(s2.presentation().headerStatusText, '待确认');
  assert.equal(s2.presentation().card?.primaryAction?.kind, 'recheck');
  assert.equal(s2.historyRecheck()?.kind, 'recheck');
  assert.equal(s2.state.receipt?.ok, false);

  const s3 = makeStore(async () => { throw new Error('readback GET down'); });
  const p3 = loadPanelFailure(s3, async () => ({}));
  p3.runFailureChannelReadback('submit-error', '发送失败（通道离线）');
  await flush();
  assert.equal(s3.state.channel.unconfirmed, true);
  assert.equal(s3.view().online, false);
  assert.equal(s3.state.receipt?.kind, 'submit-error');
  assert.equal(s3.historyRecheck()?.kind, 'recheck');

  const s4 = makeStore(async () => { throw new Error('readback GET down'); });
  s4.commitAiChannel(localSnap({ source: 'remote', localVerified: false }));
  const h4 = loadSettingsHandlers(s4, { apiFetch: async () => { throw new Error('HTTP 502'); } });
  await h4.handleTestLocalAgent();
  assert.equal(s4.view().online, true, 'local test 502 + GET failure never marks independent remote offline');
  assert.equal(s4.state.receipt?.ok, false, 'local test failure receipt still reports local failure');
});

test('C2 config/model save clears shared receipt immediately and 502 plus GET failure marks unconfirmed', async () => {
  const s0 = makeStore(async () => ({}));
  assert.ok(s0.commitAiReceipt({ kind: 'local-test', ok: true, text: '连接成功 · 10 ms' }));
  const otherCv = { ...s0.getAiChannelSession(), configVersion: s0.getAiChannelSession().configVersion + 1 };
  assert.equal(resolveAiConnectionView(s0.state.channel, s0.state.receipt, otherCv).receipt, null);
  assert.equal(resolveAiConnectionView({ ...s0.state.channel, online: true, unconfirmed: true }, null, s0.getAiChannelSession()).online, false);

  const saveGate = deferred<void>();
  const s1 = makeStore(async () => ({ source: 'local', configured: true, online: false, localVerified: false, localBridgeAllowed: true }));
  s1.commitAiReceipt({ kind: 'local-test', ok: true, text: '连接成功 · 12 ms' });
  const h1 = loadSettingsHandlers(s1, { runAction: async () => { await saveGate.promise; return { ok: true }; } });
  const saving = h1.saveLocalAgentConfig({ model: 'm2' });
  assert.equal(s1.state.receipt, null, 'save entry clears old success receipt synchronously before server ack');
  saveGate.resolve();
  await saving;
  assert.equal(s1.view().online, false);
  assert.equal(h1.ui.saving, false);

  const s2 = makeStore(async (path) => {
    if (path === '/api/settings/local-agent/test') throw new Error('HTTP 502');
    throw new Error('GET 502');
  });
  s2.commitAiReceipt({ kind: 'local-test', ok: true, text: '连接成功 · 8 ms' });
  const h2 = loadSettingsHandlers(s2, { apiFetch: async () => { throw new Error('HTTP 502'); } });
  await h2.handleTestLocalAgent();
  assert.equal(s2.state.channel.unconfirmed, true);
  assert.equal(s2.state.channel.online, false);
  assert.equal(s2.state.channel.localVerified, false);
  assert.equal(s2.view().online, false);
  assert.equal(s2.state.receipt?.ok, false);
  assert.match(s2.state.receipt?.text ?? '', /HTTP 502/);
  assert.match(s2.state.receipt?.text ?? '', /待确认/);
  assert.equal(h2.ui.testing, false);
  assert.ok(SETTINGS_SRC.includes('const aiOnline = aiConnection.online;'));
  assert.ok(PANEL_SRC.includes('const channelCheckFeedback = aiConnection.receipt'));
});

test('C3 stale precedence and generation/version/request-order checks drop error, receipt, GET and busy side effects', async () => {
  assert.deepEqual(
    resolveLocalAgentTestResolution({ sessionCurrent: true, testOk: false, testError: '502', refreshResult: 'stale', channel: { online: true, localVerified: true } }),
    { kind: 'discard' }
  );
  assert.deepEqual(
    resolveAssistantLocalVerifyResolution({ sessionCurrent: true, testOk: false, testError: '502', refreshOutcome: 'stale', channel: { online: true, localVerified: true } }),
    { kind: 'discard' }
  );
  assert.deepEqual(
    resolveAssistantRecheckResolution({ sessionCurrent: false, refreshOutcome: 'failed', channel: { online: true, localBridgeAllowed: false } }),
    { kind: 'discard' }
  );
  assert.deepEqual(
    resolveChannelFailureReadbackResolution({ sessionCurrent: false, refreshOutcome: 'failed', channel: localSnap(), failureText: 'x' }),
    { kind: 'discard' }
  );

  const pendingGets: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  const s = makeStore(() => new Promise((res, rej) => pendingGets.push({ resolve: res, reject: rej })));
  const r1 = s.readbackAiChannel();
  const r2 = s.readbackAiChannel();
  pendingGets[1]!.resolve({ source: 'local', online: false, localVerified: false });
  assert.equal((await r2).outcome, 'applied');
  pendingGets[0]!.resolve({ source: 'local', online: true, localVerified: true });
  assert.equal((await r1).outcome, 'stale');
  assert.equal(s.state.channel.online, false, 'older online cannot overwrite newer offline');

  const staleRejects = s.readbackAiChannel({ affectedSource: 'local', rethrow: true });
  s.markAiConfigChanged();
  pendingGets[2]!.reject(new Error('GET 502'));
  assert.equal((await staleRejects).outcome, 'stale', 'stale readback failure discards even with rethrow');
  assert.equal(s.state.channel.unconfirmed, false, 'stale failure never marks new config unconfirmed');

  const card = loadFns(
    slice(PANEL_SRC, 'const handleAssistantCardAction = useCallback(', 'const viewLabel ='),
    ['handleAssistantCardAction'],
    {
      ...s, channelCheckBusy: false, channelCheckBusyRef: { current: false }, channelCheckSeqRef: { current: 0 },
      navigateToAgentSettings: () => {}, setAssistantOpen: () => {}, showToast: () => { throw new Error('unexpected toast'); },
      commitAiReceipt: () => { throw new Error('unexpected receipt'); }, clearAiReceipt: () => {},
      apiFetch: async () => ({ ok: false, error: 'HTTP 502' }), readbackAiChannel: () => { throw new Error('unexpected GET'); },
      setChannelCheckBusy: (v: boolean) => { if (!v) throw new Error('stale finally touched busy'); },
      resolveAssistantLocalVerifyResolution, resolveAssistantRecheckResolution,
    }
  ).handleAssistantCardAction;
  const cardRun = card('verify_local');
  s.markAiConfigChanged();
  await cardRun;

  const seqRef = { current: 0 };
  let busyClearedByA = false;
  const card2 = loadFns(
    slice(PANEL_SRC, 'const handleAssistantCardAction = useCallback(', 'const viewLabel ='),
    ['handleAssistantCardAction'],
    {
      ...s, channelCheckBusy: false, channelCheckBusyRef: { current: false }, channelCheckSeqRef: seqRef,
      navigateToAgentSettings: () => {}, setAssistantOpen: () => {}, showToast: () => {},
      commitAiReceipt: () => { throw new Error('unexpected stale receipt'); }, clearAiReceipt: () => {},
      apiFetch: async () => { seqRef.current += 1; return { ok: false, error: 'HTTP 502' }; },
      readbackAiChannel: () => { throw new Error('stale op must not GET'); },
      setChannelCheckBusy: (v: boolean) => { if (!v) busyClearedByA = true; },
      resolveAssistantLocalVerifyResolution, resolveAssistantRecheckResolution,
    }
  ).handleAssistantCardAction;
  await card2('verify_local');
  assert.equal(busyClearedByA, false, 'superseded request sequence never clears newer op busy');
});

test('C4 program pick/remove callbacks never bump B version, GET on B, set B error, or clear B busy', async () => {
  const gets: string[] = [];
  const store = makeStore(async (path) => {
    gets.push(path);
    return { source: 'local', configured: true, online: false, localVerified: false, localBridgeAllowed: true };
  });
  const h = loadSettingsHandlers(store, { apiFetch: async () => ({ ok: true }) });
  const aPick = deferred<{ completed: true }>();
  const bPick = deferred<{ completed: true }>();
  h.handleLocalProgramAction(() => aPick.promise);

  store.account.generation = 2;
  store.account.userId = 'bob';
  store.guard.resetAccount();
  // Settings account-change effect resets stale program busy and invalidates A's op token.
  h.handleLocalProgramAction(() => bPick.promise);
  const bSession = store.getAiChannelSession();
  const bTicket = store.guard.beginRequest(store.account);
  const getsBeforeA = gets.length;

  aPick.resolve({ completed: true });
  await flush();
  assert.equal(gets.length, getsBeforeA, 'A callback must not issue GET after switching to B');
  assert.equal(store.getAiChannelSession().configVersion, bSession.configVersion, 'A callback must not bump B config version');
  assert.equal(store.guard.isRequestCurrent(store.account, bTicket), true, 'B in-flight ticket remains valid');
  assert.equal(h.ui.programBusy, true, 'A finally must not clear B busy');
  assert.equal(h.ui.programError, '');

  bPick.resolve({ completed: true });
  await flush();
  assert.equal(gets.length, getsBeforeA + 1, 'current B callback performs one unified readback GET');
  assert.equal(h.ui.programBusy, false, 'B finally clears B busy once current');
  assert.ok(SETTINGS_SRC.includes('markAiConfigChanged()'));
});
