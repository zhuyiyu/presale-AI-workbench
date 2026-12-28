import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBoundedIdSet,
  resolvePost202JobAction,
  selectRoundSuggestions,
  type AssistantRoundItem,
} from '../src/lib/assistant-round.js';
import { createAiSlotsQueueController, type AiSlotConfig, type AiSlotId } from '../src/lib/ai-slots-queue.js';

function makeItem(
  id: string,
  via: string,
  roundId: string | undefined,
  createdAt: string,
  extraSource: Record<string, unknown> = {}
): AssistantRoundItem {
  return {
    id,
    createdAt,
    source: { via, ...(roundId ? { roundId } : {}), scopeId: 'global', ...extraSource },
  };
}

test('Stage 3E P1-SSE: settledJobs bounded set prevents SSE-before-POST-202 deadlock', () => {
  const settled = createBoundedIdSet(100);
  // Before any terminal event, POST 202 should adopt the job normally.
  assert.equal(resolvePost202JobAction(settled, 'job_race_1'), 'adopt');

  // SSE ai.job_done arrives BEFORE POST 202 resolves.
  settled.mark('job_race_1');
  assert.equal(resolvePost202JobAction(settled, 'job_race_1'), 'already_settled');

  // Bounded cap evicts oldest entries beyond 100.
  for (let i = 0; i < 105; i += 1) {
    settled.mark(`job_${i}`);
  }
  assert.equal(settled.size, 100);
  assert.equal(settled.has('job_race_1'), false);
  assert.equal(settled.has('job_0'), false);
  assert.equal(settled.has('job_4'), false);
  assert.equal(settled.has('job_5'), true);
  assert.equal(settled.has('job_104'), true);
});

test('Stage 3E P1-1: selectRoundSuggestions handles focus, busy, 0-suggestion reply, and reload recovery', () => {
  const oldTop3A = makeItem('ibx_top3_a', 'top3_fill', 't_r1', '2026-12-26T08:00:00.000Z');
  const oldTop3B = makeItem('ibx_top3_b', 'top3_fill', 't_r1', '2026-12-26T08:00:01.000Z');
  const olderSched = makeItem('ibx_sched_1', 'smart_schedule', 's_r1', '2026-12-26T07:50:00.000Z');
  const chatReplyItem = makeItem('ibx_chat_1', 'ai_chat', 'c_r1', '2026-12-26T09:00:00.000Z');
  const legacyItem = makeItem('ibx_legacy', 'top3_fill', 't_old', '2026-12-26T10:00:00.000Z', { legacyV2: true });

  // 1. Explicit focus round selects ONLY matching round.
  const focused = selectRoundSuggestions({
    inbox: [chatReplyItem, oldTop3A, oldTop3B, olderSched, legacyItem],
    messages: [{ id: 10, role: 'assistant', createdAt: '2026-12-26T09:00:00.000Z' }],
    effectiveScopeId: 'global',
    focus: { via: 'top3_fill', roundId: 't_r1' },
    round: { messageId: 10, ids: ['ibx_chat_1'], roundId: 'c_r1' },
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(focused.map((i) => i.id), ['ibx_top3_a', 'ibx_top3_b']);

  // 2. While busy (sending || activeJob), NEVER resurrect old top3_fill/smart_schedule.
  const busyRes = selectRoundSuggestions({
    inbox: [oldTop3A, oldTop3B, olderSched],
    messages: [{ id: 10, role: 'assistant', createdAt: '2026-12-26T07:00:00.000Z' }],
    effectiveScopeId: 'global',
    focus: null,
    round: null,
    isBusy: true,
    isInvalid: () => false,
  });
  assert.deepEqual(busyRes, []);

  // 3. Newer ai_chat assistant message with 0 suggestions MUST NOT fall back to older top3_fill/smart_schedule.
  const zeroSuggestionReload = selectRoundSuggestions({
    inbox: [oldTop3A, oldTop3B, olderSched],
    messages: [
      { id: 1, role: 'user', createdAt: '2026-12-26T09:10:00.000Z' },
      { id: 2, role: 'assistant', createdAt: '2026-12-26T09:10:05.000Z' },
    ],
    effectiveScopeId: 'global',
    focus: null,
    round: null,
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(zeroSuggestionReload, []);

  // 4. Reload when latest event is an ai_chat round with pending suggestions recovers THAT round.
  const chatReload = selectRoundSuggestions({
    inbox: [chatReplyItem, oldTop3A, olderSched],
    messages: [{ id: 10, role: 'assistant', createdAt: '2026-12-26T09:00:00.000Z' }],
    effectiveScopeId: 'global',
    focus: null,
    round: null,
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(chatReload.map((i) => i.id), ['ibx_chat_1']);

  // 5. Reload when latest pending round is top3_fill strictly newer than latest ai_chat recovers ONLY that single round.
  const newTop3 = makeItem('ibx_top3_new', 'top3_fill', 't_r2', '2026-12-26T09:30:00.000Z');
  const standaloneReload = selectRoundSuggestions({
    inbox: [newTop3, chatReplyItem, oldTop3A, olderSched, legacyItem],
    messages: [{ id: 10, role: 'assistant', createdAt: '2026-12-26T09:00:00.000Z' }],
    effectiveScopeId: 'global',
    focus: null,
    round: null,
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(standaloneReload.map((i) => i.id), ['ibx_top3_new']);
});

test('Stage 3E P1-2: concurrent resetAllSlots -> select model -> change reasoning never loses model', async () => {
  const ctrl = createAiSlotsQueueController();
  const basePref: Partial<Record<AiSlotId, Partial<AiSlotConfig>>> = {
    chat: { model: 'old-model', reasoning: 'low' },
    news: { model: 'old-news', reasoning: '' },
  };
  const slotCfg = (slot: AiSlotId): AiSlotConfig => {
    const merged = { ...basePref[slot], ...ctrl.getLatest()[slot] };
    return { model: merged.model ?? '', reasoning: merged.reasoning ?? '' };
  };

  const committed: Array<{ chat: AiSlotConfig; news: AiSlotConfig }> = [];
  let releaseReset!: () => void;
  const resetGate = new Promise<void>((resolve) => {
    releaseReset = resolve;
  });

  // 1. User clicks "恢复默认" (resetAllSlots).
  const { version: resetVer, emptySlots } = ctrl.markReset();
  const resetPromise = ctrl.enqueue(async () => {
    await resetGate;
    committed.push(emptySlots);
    // Must NOT wipe latest ref because newer ops were already queued.
    const cleared = ctrl.reconcileAfterReset(resetVer);
    assert.equal(cleared, false);
  });

  // 2. While reset request is in flight, user selects a new model.
  const modelOp = ctrl.mergeForSave('chat', { model: 'new-model' }, basePref, slotCfg);
  const modelPromise = ctrl.enqueue(async () => {
    committed.push(modelOp.nextSlots);
    ctrl.reconcileAfterSave(modelOp.version);
  });

  // 3. Before model save executes, user also changes reasoning depth.
  const reasonOp = ctrl.mergeForSave('chat', { reasoning: 'high' }, basePref, slotCfg);
  const reasonPromise = ctrl.enqueue(async () => {
    committed.push(reasonOp.nextSlots);
    assert.equal(ctrl.reconcileAfterSave(reasonOp.version), true);
  });

  releaseReset();
  await Promise.all([resetPromise, modelPromise, reasonPromise]);

  assert.equal(committed.length, 3);
  assert.deepEqual(committed[0].chat, { model: '', reasoning: '' });
  assert.deepEqual(committed[1].chat, { model: 'new-model', reasoning: '' });
  assert.deepEqual(committed[2].chat, { model: 'new-model', reasoning: 'high' });
});
