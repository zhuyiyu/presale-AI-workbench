import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyActionSlices,
  createMutationRefreshCoordinator,
  type RefreshSliceKey,
} from '../src/store/mutation-effects.js';

test('Wave 2 mutation-effects: action slice classification and refresh budgets', () => {
  assert.deepEqual(
    classifyActionSlices('inbox.ignore', {
      loadedSlices: new Set(['inbox', 'projects', 'tasks', 'events', 'notes', 'changes']),
    }),
    ['inbox']
  );

  assert.deepEqual(
    classifyActionSlices('user.policy.update_self', {
      loadedSlices: new Set(['inbox', 'projects', 'tasks', 'events', 'notes', 'changes']),
    }),
    ['me']
  );

  const confirmSlices = classifyActionSlices('inbox.confirm', {
    loadedSlices: new Set(['inbox', 'projects', 'tasks', 'events', 'notes', 'changes']),
    hasBatchReceipt: true,
    involvesCapture: true,
  });
  assert.deepEqual(
    new Set(confirmSlices),
    new Set(['inbox', 'projects', 'tasks', 'events', 'notes', 'changes', 'pendingCount'])
  );

  const confirmNoNotes = classifyActionSlices('inbox.confirm', {
    loadedSlices: new Set(['inbox', 'projects', 'tasks', 'events']),
    hasBatchReceipt: false,
  });
  assert.equal(confirmNoNotes.includes('notes'), false);
  assert.equal(confirmNoNotes.includes('changes'), false);
});

test('Wave 2 mutation-effects: bulk budget coalesces 10 confirms to <=1 GET per slice and 0 successes to 0 GETs', async () => {
  const counts = new Map<RefreshSliceKey, number>();
  const coord = createMutationRefreshCoordinator({
    refreshSlice: async (slice) => {
      counts.set(slice, (counts.get(slice) ?? 0) + 1);
    },
  });

  // 10 valid confirms inside bulk
  coord.beginBulk();
  for (let i = 0; i < 10; i += 1) {
    coord.collectBulk(
      classifyActionSlices('inbox.confirm', {
        loadedSlices: new Set(['inbox', 'projects', 'tasks', 'events', 'notes', 'changes']),
      })
    );
  }
  await coord.flushBulk();
  for (const slice of ['inbox', 'projects', 'tasks', 'events', 'notes', 'changes'] as RefreshSliceKey[]) {
    assert.equal(counts.get(slice), 1, `expected exactly 1 GET for ${slice}`);
  }

  // 10 ignores inside bulk -> only inbox refreshed once
  counts.clear();
  coord.beginBulk();
  for (let i = 0; i < 10; i += 1) {
    coord.collectBulk(classifyActionSlices('inbox.ignore'));
  }
  await coord.flushBulk();
  assert.equal(counts.get('inbox'), 1);
  assert.equal(counts.size, 1);

  // 0 successes -> 0 GETs
  counts.clear();
  coord.beginBulk();
  await coord.flushBulk();
  assert.equal(counts.size, 0);
});

test('Wave 2 mutation-effects: single-flight + one trailing coalesce and exact clientMutationId echo matching', async () => {
  let runs = 0;
  let releaseFirst: (() => void) | null = null;
  const coord = createMutationRefreshCoordinator({
    refreshSlice: async () => {
      runs += 1;
      if (runs === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
    },
  });

  const p1 = coord.refresh(['tasks']);
  const p2 = coord.refresh(['tasks']);
  const p3 = coord.refresh(['tasks']);
  assert.equal(runs, 1);
  releaseFirst!();
  await Promise.all([p1, p2, p3]);
  // First flight + exactly ONE coalesced trailing rerun.
  assert.equal(runs, 2);

  // Exact clientMutationId matching never consumes unrelated mutations with the same actionName.
  coord.trackClientMutation('mut-aaa');
  assert.equal(coord.consumeClientMutation('mut-bbb'), false);
  assert.equal(coord.consumeClientMutation('mut-aaa'), true);
  assert.equal(coord.consumeClientMutation('mut-aaa'), false);
});

test('Wave 2 reaudit3 P1-7: waiting callers share real failure outcome when initial and trailing refresh both fail', async () => {
  let releaseFirst!: () => void;
  let calls = 0;
  const coord = createMutationRefreshCoordinator({
    refreshSlice: async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((r) => { releaseFirst = r; });
      }
      throw new Error('boom');
    },
  });
  const w1 = coord.refresh(['tasks']);
  const w2 = coord.refresh(['tasks']);
  releaseFirst();
  const [r1, r2] = await Promise.all([w1, w2]);
  assert.equal(calls, 2);
  assert.equal(r1[0].ok, false);
  assert.equal(r2[0].ok, false);
});
