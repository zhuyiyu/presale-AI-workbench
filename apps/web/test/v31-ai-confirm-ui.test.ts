import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  createBoundedIdSet,
  resolvePost202JobAction,
  selectRoundSuggestions,
  type AssistantRoundItem,
} from '../src/lib/assistant-round.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function makeRoundItem(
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

test('AI confirm UI pure logic: round selection keeps only the active round and honors invalid/busy/focus guards', () => {
  const roundItems = [
    makeRoundItem('ibx_r1_a', 'ai_chat', 'r1', '2026-12-27T01:00:00.000Z'),
    makeRoundItem('ibx_r1_b', 'ai_chat', 'r1', '2026-12-27T01:00:01.000Z'),
    makeRoundItem('ibx_r0_old', 'ai_chat', 'r0', '2026-12-26T01:00:00.000Z'),
    makeRoundItem('ibx_top3', 'top3_fill', 't1', '2026-12-26T02:00:00.000Z'),
  ];

  const selected = selectRoundSuggestions({
    inbox: roundItems,
    messages: [{ id: 10, role: 'assistant', createdAt: '2026-12-27T01:00:02.000Z' }],
    effectiveScopeId: 'global',
    focus: null,
    round: { messageId: 10, ids: ['ibx_r1_a', 'ibx_r1_b'], roundId: 'r1' },
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(
    selected.map((item) => item.id),
    ['ibx_r1_a', 'ibx_r1_b']
  );

  // Busy (sending / active job) hides the transient round list.
  assert.deepEqual(
    selectRoundSuggestions({
      inbox: roundItems,
      messages: [{ id: 10, role: 'assistant', createdAt: '2026-12-27T01:00:02.000Z' }],
      effectiveScopeId: 'global',
      focus: null,
      round: { messageId: 10, ids: ['ibx_r1_a', 'ibx_r1_b'], roundId: 'r1' },
      isBusy: true,
      isInvalid: () => false,
    }),
    []
  );

  // Invalid suggestions are excluded from the actionable round.
  const withInvalid = selectRoundSuggestions({
    inbox: roundItems,
    messages: [{ id: 10, role: 'assistant', createdAt: '2026-12-27T01:00:02.000Z' }],
    effectiveScopeId: 'global',
    focus: null,
    round: { messageId: 10, ids: ['ibx_r1_a', 'ibx_r1_b'], roundId: 'r1' },
    isBusy: false,
    isInvalid: (item) => item.id === 'ibx_r1_b',
  });
  assert.deepEqual(
    withInvalid.map((item) => item.id),
    ['ibx_r1_a']
  );

  // Legacy V2 rows never enter the actionable round.
  const legacy = selectRoundSuggestions({
    inbox: [makeRoundItem('ibx_legacy', 'ai_chat', 'r2', '2026-12-27T03:00:00.000Z', { legacyV2: true })],
    messages: [{ id: 11, role: 'assistant', createdAt: '2026-12-27T03:00:01.000Z' }],
    effectiveScopeId: 'global',
    focus: null,
    round: { messageId: 11, ids: ['ibx_legacy'], roundId: 'r2' },
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(legacy, []);

  // Focus round selects only matching standalone suggestions.
  const focused = selectRoundSuggestions({
    inbox: roundItems,
    messages: [],
    effectiveScopeId: 'global',
    focus: { via: 'top3_fill', roundId: 't1' },
    round: null,
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(
    focused.map((item) => item.id),
    ['ibx_top3']
  );
});

test('AI confirm UI pure logic: bounded settled-job set prevents post-202 races without leaking memory', () => {
  const settled = createBoundedIdSet(2);
  assert.equal(resolvePost202JobAction(settled, 'job_1'), 'adopt');
  settled.mark('job_1');
  assert.equal(resolvePost202JobAction(settled, 'job_1'), 'already_settled');
  settled.mark('job_2');
  settled.mark('job_3');
  assert.equal(settled.size, 2);
  assert.equal(settled.has('job_1'), false);
  assert.equal(settled.has('job_2'), true);
  assert.equal(settled.has('job_3'), true);
});

let helperPromise: Promise<Record<string, any>> | null = null;

function loadAssistantPanelPureHelpers(): Promise<Record<string, any>> {
  if (!helperPromise) {
    helperPromise = (async () => {
      const entry = `
import { invalidReason, sortRoundSuggestions, buildInboxUpdatePayload } from './apps/web/src/components/AssistantPanel';
export { invalidReason, sortRoundSuggestions, buildInboxUpdatePayload };
`;
      const result = await build({
        stdin: { contents: entry, resolveDir: REPO_ROOT, loader: 'ts' },
        bundle: true,
        format: 'esm',
        platform: 'node',
        write: false,
        jsx: 'automatic',
        define: { 'process.env.NODE_ENV': '"test"' },
      });
      const out = result.outputFiles.find((file) => file.path.endsWith('.js')) ?? result.outputFiles[0];
      assert.ok(out, 'esbuild must emit the pure-helper module');
      const dir = mkdtempSync(join(tmpdir(), 'wb-ui-pure-'));
      const file = join(dir, 'helpers.mjs');
      writeFileSync(file, out.text, 'utf8');
      try {
        return (await import(pathToFileURL(file).href)) as Record<string, any>;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    })();
  }
  return helperPromise;
}

test('AI confirm UI pure logic: invalid reason, round ordering, and update payload helpers', async () => {
  const helpers = await loadAssistantPanelPureHelpers();

  assert.equal(
    helpers.invalidReason({ id: 'x', source: { invalidReasonZh: '目标已删除' } }),
    '目标已删除'
  );
  assert.equal(
    helpers.invalidReason({ id: 'x', source: { invalidReasonZh: 'English raw reason' } }),
    '建议已失效，请忽略并重新生成'
  );
  assert.equal(helpers.invalidReason({ id: 'x', source: {} }), '');

  const sorted = helpers.sortRoundSuggestions([
    { id: 'b', source: { roundId: 'r1', order: 2 } },
    { id: 'c', source: { roundId: 'r1', order: 3 } },
    { id: 'a', source: { roundId: 'r1', order: 1 } },
  ]);
  assert.deepEqual(
    sorted.map((item: any) => item.id),
    ['a', 'b', 'c']
  );

  assert.deepEqual(
    helpers.buildInboxUpdatePayload({ id: 'i1', summaryZh: '旧摘要' }, { title: '新标题' }, ' 新摘要 '),
    { id: 'i1', payload: { title: '新标题' }, summaryZh: '新摘要' }
  );
  assert.deepEqual(
    helpers.buildInboxUpdatePayload({ id: 'i2', summaryZh: '旧摘要' }, { title: '新标题' }, ' 旧摘要 '),
    { id: 'i2', payload: { title: '新标题' } }
  );
});
