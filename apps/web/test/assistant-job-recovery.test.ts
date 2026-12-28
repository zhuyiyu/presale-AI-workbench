import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  RECOVERY_DELAYS_MS, classifyTerminalJobEvent, createJobRecoveryController, nextRecoveryDelayMs,
  normalizeJobDoneResult, resolveCancelFailureAction, shouldApplyHistoryLoad, shouldBufferEarlyTerminal,
  shouldSubscribeAiJobRecovery,
  type RecoveryLookupOutcome, type RecoverySource,
} from '../src/lib/assistant-job-recovery.js';

const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };
function createClock() {
  let now = 0, nextId = 1;
  const timers: Array<{ id: number; at: number; fn: () => void }> = [];
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => { const id = nextId++; timers.push({ id, at: now + ms, fn }); return id; },
    clearTimeout: (id: unknown) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    pending: () => timers.length,
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > target) break;
        timers.shift(); now = next.at; next.fn(); await flush();
      }
      now = target;
    },
  };
}
type Clock = ReturnType<typeof createClock>;
const recovery = (clock: Clock, onLookup: (source: RecoverySource, at: number) => Promise<RecoveryLookupOutcome> | RecoveryLookupOutcome) =>
  createJobRecoveryController({ timers: clock, lookup: async (source) => onLookup(source, clock.now()) });
const ok = (hasActiveJob = true): RecoveryLookupOutcome => ({ failed: false, reachedTerminal: false, hasActiveJob });

test('C3: initial history load survives active-job adoption with zero recovery GETs', async () => {
  const clock = createClock();
  const lookups: RecoverySource[] = [];
  const c = recovery(clock, (source) => { lookups.push(source); return ok(); });
  const requestSeq = 1, historySeq = 1;
  c.sync('job-restored', 'connected');
  c.touch();
  assert.equal(shouldApplyHistoryLoad(true, requestSeq, requestSeq, historySeq, historySeq), true);
  assert.equal(shouldApplyHistoryLoad(true, requestSeq, requestSeq, historySeq, historySeq + 1), false);
  await clock.advance(1_000);
  assert.deepEqual(lookups, []);
  c.dispose();
});

test('C3: terminal before SSE job id is buffered and settles without timers', async () => {
  const clock = createClock();
  const lookups: RecoverySource[] = [];
  const c = recovery(clock, (source) => { lookups.push(source); return ok(false); });
  assert.deepEqual(
    [shouldBufferEarlyTerminal('global', 'global', 'global'), shouldBufferEarlyTerminal('global', 'project:p1', 'global')],
    [true, false]
  );
  assert.deepEqual(['ai.job_done', 'ai.job_progress'].map(classifyTerminalJobEvent), ['done', null]);
  const result = normalizeJobDoneResult({ reply: 'ok', suggestions: [{ id: 's1' }], appliedReceipts: [{ actionName: 'task.create', summaryZh: '新建任务' }] });
  assert.equal(result.reply, 'ok'); assert.deepEqual(result.suggestions, [{ id: 's1' }]);
  c.sync(null, 'connected');
  await clock.advance(30_000);
  assert.deepEqual(lookups, []);
  assert.equal(clock.pending(), 0);
  c.dispose();
});

test('C3: stop failure keeps one active timer until terminal clears it', async () => {
  const clock = createClock();
  const lookups: RecoverySource[] = [];
  const c = recovery(clock, (source) => { lookups.push(source); return ok(); });
  c.sync('job-stop', 'offline'); c.touch(); await flush();
  assert.deepEqual(lookups, ['disconnect']); assert.equal(clock.pending(), 1);
  assert.equal(resolveCancelFailureAction('running', false), 'keep');
  c.sync('job-stop', 'offline'); assert.equal(clock.pending(), 1);
  await clock.advance(1_500);
  assert.deepEqual(lookups, ['disconnect', 'disconnect']); assert.equal(clock.pending(), 1);
  assert.equal(resolveCancelFailureAction('completed', true), 'done');
  assert.equal(resolveCancelFailureAction('completed', false), 'keep');
  c.terminal(); c.sync(null, 'offline');
  await clock.advance(30_000);
  assert.deepEqual(lookups, ['disconnect', 'disconnect']); assert.equal(clock.pending(), 0);
  c.dispose();
});

test('C3: disconnect backoff and reconnect stay single-flight with one timer', async () => {
  const clock = createClock();
  const lookups: Array<{ source: RecoverySource; at: number }> = [];
  let active = 0, maxActive = 0, gate = true;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const c = recovery(clock, async (source, at) => {
    lookups.push({ source, at });
    active += 1; maxActive = Math.max(maxActive, active);
    if (gate) { gate = false; await firstGate; }
    active -= 1;
    return ok();
  });
  c.sync('j1', 'connected'); c.touch(); c.sync('j1', 'offline');
  await flush();
  assert.deepEqual(lookups, [{ source: 'disconnect', at: 0 }]);
  c.foreground(); c.sync('j1', 'connecting'); c.sync('j1', 'offline');
  assert.equal(lookups.length, 1);
  releaseFirst(); await flush();
  assert.equal(maxActive, 1); assert.equal(clock.pending(), 1);
  await clock.advance(1_500);
  assert.deepEqual(lookups.map((x) => x.at), [0, 1500]);
  assert.equal(nextRecoveryDelayMs(1), 3000); assert.deepEqual([...RECOVERY_DELAYS_MS], [1500, 3000, 5000]);
  c.reconnect(); await flush(); c.sync('j1', 'connected');
  await clock.advance(30_000);
  assert.deepEqual(lookups.map((x) => x.source), ['disconnect', 'disconnect', 'reconnect']);
  c.dispose();
});

test('C3: account switch invalidates old in-flight lookup and pending timers', async () => {
  const clock = createClock();
  const lookups: RecoverySource[] = [];
  let releaseOld!: () => void, holdOld = true;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const c = recovery(clock, async (source) => {
    lookups.push(source);
    if (holdOld) { holdOld = false; await oldGate; return ok(); }
    return { failed: false, reachedTerminal: true, hasActiveJob: false };
  });
  c.sync('job-a', 'offline');
  await flush();
  assert.deepEqual(lookups, ['disconnect']);
  c.reset();
  releaseOld();
  await flush();
  await clock.advance(30_000);
  assert.deepEqual(lookups, ['disconnect']);
  assert.equal(clock.pending(), 0);
  c.sync('job-b', 'offline');
  await flush();
  assert.deepEqual(lookups, ['disconnect', 'disconnect']);
  c.dispose();
});

test('C3: healthy SSE stream makes zero periodic GETs in 30s and one-shot at 45s', async () => {
  const clock = createClock();
  const lookups: Array<{ source: RecoverySource; at: number }> = [];
  const c = recovery(clock, (source, at) => { lookups.push({ source, at }); return ok(); });
  c.sync('job-healthy', 'connected');
  for (let i = 0; i < 6; i += 1) { c.touch(); await clock.advance(5_000); }
  c.touch();
  assert.deepEqual(lookups, []);
  assert.equal(clock.pending(), 1);
  await clock.advance(44_000);
  assert.deepEqual(lookups, []);
  await clock.advance(1_000);
  assert.deepEqual(lookups, [{ source: 'foreground', at: 75_000 }]);
  assert.equal(clock.pending(), 0);
  c.dispose();
});

test('C3 P1-1: late first SSE connection still catches completed at 45s inactivity deadline once with no leftover timers', async () => {
  const clock = createClock();
  const lookupTimes: number[] = [];
  let settlements = 0;
  const c = recovery(clock, (_source, at) => {
    lookupTimes.push(at);
    if (at >= 44_800) {
      settlements += 1;
      return { failed: false, reachedTerminal: true, hasActiveJob: false };
    }
    return ok();
  });
  c.sync('job-late-sse', 'connecting');
  c.touch();
  await flush();
  await clock.advance(46_000);
  c.sync('job-late-sse', 'connected');
  await clock.advance(134_000);
  assert.equal(settlements, 1);
  assert.ok(lookupTimes.includes(45_000));
  assert.equal(clock.pending(), 0);
  c.dispose();
});

test('C3 P1-1: inactivity deadline is consumed once and coalesces with in-flight lookup', async () => {
  const clock = createClock();
  const lookupTimes: number[] = [];
  let active = 0, maxActive = 0;
  let release44500!: () => void;
  const gate44500 = new Promise<void>((resolve) => { release44500 = resolve; });
  const c = recovery(clock, async (_source, at) => {
    lookupTimes.push(at);
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (at === 44_500) await gate44500;
    active -= 1;
    return ok();
  });
  c.sync('job-inflight', 'connecting');
  c.touch();
  await flush();
  await clock.advance(45_000);
  assert.equal(maxActive, 1);
  assert.equal(lookupTimes[lookupTimes.length - 1], 44_500);
  release44500();
  await flush();
  await clock.advance(1_000);
  c.sync('job-inflight', 'connected');
  await clock.advance(134_000);
  assert.equal(lookupTimes.filter((t) => t >= 45_000).length, 0);
  assert.equal(clock.pending(), 0);
  c.dispose();
});

test('C3 P2-1: reset + immediate offline sync for new job is not blocked by old in-flight lookup', async () => {
  const clock = createClock();
  const started: Array<{ source: RecoverySource; at: number }> = [];
  let releaseOld!: () => void;
  let releaseNew!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const newGate = new Promise<void>((resolve) => { releaseNew = resolve; });
  let callCount = 0;
  const c = recovery(clock, async (source, at) => {
    callCount += 1;
    started.push({ source, at });
    if (callCount === 1) { await oldGate; return ok(); }
    if (callCount === 2) { await newGate; return { failed: false, reachedTerminal: true, hasActiveJob: false }; }
    return ok();
  });
  c.sync('job-a', 'offline');
  await flush();
  assert.equal(started.length, 1);
  c.reset();
  c.sync('job-b', 'offline');
  await flush();
  assert.equal(started.length, 2);
  releaseOld();
  await flush();
  c.foreground();
  await flush();
  assert.equal(started.length, 2);
  releaseNew();
  await flush();
  assert.equal(clock.pending(), 0);
  c.dispose();
});

test('C3 P1-2: same account chat disabled -> enabled establishes subscription and 45s inactivity lookup', async () => {
  assert.equal(shouldSubscribeAiJobRecovery('user-1', false), false);
  assert.equal(shouldSubscribeAiJobRecovery('user-1', true), true);
  assert.equal(shouldSubscribeAiJobRecovery(null, true), false);
  assert.equal(shouldSubscribeAiJobRecovery(undefined, true), false);

  const panelPath = fileURLToPath(new URL('../src/components/AssistantPanel.tsx', import.meta.url));
  const panelSource = fs.readFileSync(panelPath, 'utf8');
  const effectMatch = panelSource.match(
    /useEffect\(\(\) => \{\s*if \(!shouldSubscribeAiJobRecovery\(actor\?\.userId, chatEnabled\)\) return;[\s\S]*?\}, \[([^\]]+)\]\);/
  );
  assert.ok(effectMatch, 'subscription useEffect should guard on shouldSubscribeAiJobRecovery');
  assert.ok(effectMatch[1].split(',').map((s) => s.trim()).includes('chatEnabled'));

  const clock = createClock();
  let settlements = 0;
  let controller: ReturnType<typeof createJobRecoveryController> | null = null;
  const syncSubscription = (userId: string | null, chatEnabled: boolean, activeJobId: string | null) => {
    if (!shouldSubscribeAiJobRecovery(userId, chatEnabled)) {
      controller?.dispose();
      controller = null;
      return;
    }
    if (!controller) {
      controller = recovery(clock, () => {
        settlements += 1;
        return { failed: false, reachedTerminal: true, hasActiveJob: false };
      });
      controller.sync(activeJobId, 'connected');
    }
  };
  syncSubscription('user-1', false, null);
  assert.equal(controller, null);
  syncSubscription('user-1', true, null);
  assert.notEqual(controller, null);
  controller!.sync('job-after-enable', 'connected');
  controller!.touch();
  await clock.advance(45_000);
  assert.equal(settlements, 1);
  assert.equal(clock.pending(), 0);
  controller!.dispose();
});
