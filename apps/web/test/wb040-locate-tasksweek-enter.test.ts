import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as tasksMod from '../src/views/TasksView';
import * as storeMod from '../src/store/useWorkbenchStore';
import * as panelMod from '../src/components/AssistantPanel';

const SRC = resolve(import.meta.dirname, '../src');
const readSrc = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');
const sliceBetween = (txt: string, from: string, to: string) => {
  const a = txt.indexOf(from);
  const b = txt.indexOf(to, a + from.length);
  return a >= 0 && b > a ? txt.slice(a, b) : '';
};
function pick<T>(mod: object, name: string): T {
  const fn = (mod as Record<string, unknown>)[name];
  assert.equal(typeof fn, 'function', `missing export ${name}`);
  return fn as T;
}

type BucketKey = 'overdue' | 'today' | 'week' | 'later';
const getBucket = () => pick<(u: string, today: string) => BucketKey>(tasksMod, 'taskTimeBucketKey');

test('WEEK-TODO-01.001: 12/29 本周内截至周日 01/03，01/04 与 01/05 归后续，周日无剩余本周内', () => {
  const bucket = getBucket();
  assert.deepEqual(
    ['2026-12-28', '2026-12-29', '2026-12-30', '2027-01-03', '2027-01-04', '2027-01-05'].map((d) => bucket(d, '2026-12-29')),
    ['overdue', 'today', 'week', 'week', 'later', 'later']
  );
  assert.equal(bucket('2027-01-03', '2027-01-03'), 'today');
  for (const d of ['2027-01-04', '2027-01-05', '2027-01-10']) assert.equal(bucket(d, '2027-01-03'), 'later');
  assert.equal(bucket('2027-01-03', '2026-12-28'), 'week');
  assert.equal(bucket('2027-01-04', '2026-12-28'), 'later');
  const src = sliceBetween(readSrc('views/TasksView.tsx'), 'const timeBuckets = useMemo', 'const projectGroups');
  assert.ok(src.includes('taskTimeBucketKey(u, today)') && !src.includes('diff <= 7'));
});

type ReviewTarget = { mode: 'week' | 'month' | null; dateYmd: string | null };
const getReviewParser = () => pick<(raw?: string | null) => ReviewTarget>(storeMod, 'parseReviewLocateTarget');

test('AI-LOCATE-01.001: parseReviewLocateTarget 支持 week:/month:/docKey/ISO 周与未知单 ID 回退', () => {
  const parse = getReviewParser();
  assert.deepEqual(parse('week:2026-12-28'), { mode: 'week', dateYmd: '2026-12-28' });
  assert.deepEqual(parse('week:2026-12-30'), { mode: 'week', dateYmd: '2026-12-28' });
  assert.deepEqual(parse('month:2026-12'), { mode: 'month', dateYmd: '2026-12-01' });
  assert.deepEqual(parse('u1|review:week:2026-12-28|'), { mode: 'week', dateYmd: '2026-12-28' });
  assert.deepEqual(parse('review:month:2026-12'), { mode: 'month', dateYmd: '2026-12-01' });
  assert.deepEqual(parse('review:week:2026-W01'), { mode: 'week', dateYmd: '2025-12-29' });
  assert.deepEqual(parse('plain-doc-id-9'), { mode: null, dateYmd: null });
  assert.deepEqual(parse(''), { mode: null, dateYmd: null });
  const storeSrc = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(storeSrc.includes("entityType === 'review'") && storeSrc.includes("setActiveView('review')"));
});

test('AI-LOCATE-01.002: focus 定位解析真实任务 ID，settings :focus 锚点不伪造任务 ID', () => {
  const resolveFocus = pick<(raw?: string | null) => string | null>(storeMod, 'resolveFocusLocateTaskId');
  assert.equal(resolveFocus('task_123'), 'task_123');
  assert.equal(resolveFocus('focus:task_456'), 'task_456');
  assert.equal(resolveFocus('usr_1:focus'), null);
  assert.equal(resolveFocus(''), null);
  const storeSrc = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(storeSrc.includes("entityType === 'focus'") && storeSrc.includes("setActiveView('today')"));
});

test('AI-LOCATE-01.001..003: canLocate 放行 review/focus，回执参数解析与无目标建议卡回退不伪造 ID', () => {
  const canLocate = pick<(e: Record<string, unknown> | null) => boolean>(panelMod, 'canLocate');
  assert.equal(canLocate({ entityType: 'review', entityId: 'week:2026-12-28' }), true);
  assert.equal(canLocate({ entityType: 'focus', entityId: 'task_1' }), true);
  assert.equal(canLocate({ entityType: 'review' }), true);
  assert.equal(canLocate({ entityType: 'focus', entityId: '' }), true);
  assert.equal(canLocate({ entity: 'focus' }), true);
  assert.equal(canLocate({ entityType: 'task', entityId: 't1' }), true);
  assert.equal(canLocate(null), false);
  const args = pick<(e: Record<string, unknown>, p?: string | null) => { entityType: string; entityId: string }>(
    panelMod,
    'resolveReceiptLocateArgs'
  );
  assert.equal(args({ entityType: 'review', entityId: 'month:2026-12' }, null).entityType, 'review');
  const docArgs = args({ entityType: 'document', entityId: 'u|review:week:2026-12-28|', afterRow: { project_id: 'review:week:2026-12-28' } }, null);
  assert.equal(docArgs.entityType, 'review');
  assert.equal(args({ entityType: 'focus', entityId: 'task_9' }, null).entityId, 'task_9');
  const panelSrc = readSrc('components/AssistantPanel.tsx');
  const locSug = sliceBetween(panelSrc, 'const locateSuggestion =', 'const startEdit =');
  assert.ok(!/locateEntity\([^)]*item\.id/.test(locSug));
  assert.ok(locSug.includes('review') && locSug.includes('focus') && locSug.includes('window.innerWidth <= 1000'));
  const receipt = sliceBetween(panelSrc, 'const renderReceipt =', 'return (\n    <aside');
  assert.ok(receipt.includes('canLocate(') && receipt.includes('resolveReceiptLocateArgs('));
});

test('OLD-03.003..005: Enter 发送一次、Shift+Enter 换行、IME isComposing/229 保护、Ctrl/⌘+Enter 兼容', () => {
  const shouldSend = pick<(e: Record<string, unknown>) => boolean>(panelMod, 'shouldSendComposerOnKeyDown');
  const ev = (over: Record<string, unknown> = {}) => ({
    key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, keyCode: 13,
    nativeEvent: { isComposing: false }, ...over,
  });
  assert.equal(shouldSend(ev()), true);
  assert.equal(shouldSend(ev({ shiftKey: true })), false);
  assert.equal(shouldSend(ev({ nativeEvent: { isComposing: true } })), false);
  assert.equal(shouldSend(ev({ keyCode: 229 })), false);
  assert.equal(shouldSend(ev({ shiftKey: true, keyCode: 229, nativeEvent: { isComposing: true } })), false);
  assert.equal(shouldSend(ev({ ctrlKey: true })), true);
  assert.equal(shouldSend(ev({ metaKey: true })), true);
  assert.equal(shouldSend(ev({ ctrlKey: true, keyCode: 229, nativeEvent: { isComposing: true } })), false);
  assert.equal(shouldSend(ev({ key: 'a' })), false);
  const panelSrc = readSrc('components/AssistantPanel.tsx');
  const composer = sliceBetween(panelSrc, 'className="composer-textarea"', 'placeholder=');
  assert.ok(composer.includes('shouldSendComposerOnKeyDown(e)') && composer.includes('e.preventDefault()'));
  assert.equal((composer.match(/handleSend\(e\)/g) ?? []).length, 1);
});

test('AI-LOCATE-01 视图消费定位锚点且全程 0 inline style，复盘「交给 AI」保持完整', () => {
  const reviewSrc = readSrc('views/ReviewView.tsx');
  assert.ok(reviewSrc.includes('reviewLocateTarget') && reviewSrc.includes('setOffset') && reviewSrc.includes('pulse-highlight'));
  assert.ok(reviewSrc.includes('data-action="review-ai-handoff"') && reviewSrc.includes('handleHandoffToAi'));
  const todaySrc = readSrc('views/TodayView.tsx');
  assert.ok(todaySrc.includes('focusLocateTarget') && todaySrc.includes('today-sec-focus') && todaySrc.includes('pulse-highlight'));
  for (const rel of ['store/useWorkbenchStore.tsx', 'components/AssistantPanel.tsx', 'views/ReviewView.tsx', 'views/TodayView.tsx', 'views/TasksView.tsx']) {
    assert.ok(!/\bstyle\s*=/.test(readSrc(rel)), `${rel} must have 0 inline style`);
  }
});

test('AI-LOCATE-01 R2: 桌面端从项目详情定位 review/focus 保留助手会话与草稿，且复盘定位按 nonce 一次性消费', () => {
  const resolvePid = pick<(m: 'global' | 'project', s: string | null, p: string | null) => string | null>(panelMod, 'resolveAssistantScopeProjectId');
  const resolveScope = pick<(m: 'global' | 'project', s: string | null, p: string | null) => string>(panelMod, 'resolveAssistantEffectiveScopeId');
  assert.equal(resolvePid('project', null, 'proj'), 'proj');
  assert.equal(resolveScope('project', null, 'proj'), 'project:proj');
  assert.equal(resolvePid('global', null, 'proj'), null);
  assert.equal(resolveScope('global', null, 'proj'), 'global');
  assert.equal(resolveScope('project', 'proj2', 'proj'), 'project:proj2');
  assert.equal(resolveScope('project', null, null), 'global');
  const panelSrc = readSrc('components/AssistantPanel.tsx');
  assert.ok(panelSrc.includes('[actor?.userId, accountGeneration, effectiveScopeId]'));
  assert.ok(!panelSrc.includes('[actor?.userId, accountGeneration, selectedProjectId, effectiveScopeId]'));
  assert.ok(panelSrc.includes("setScopeMode('global');\n  }, [actor?.userId, accountGeneration])"));
  const storeSrc = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(storeSrc.includes('preserveAssistantProjectRef') && storeSrc.includes('consumeReviewLocateTarget'));
  assert.ok(readSrc('views/ReviewView.tsx').includes('consumeReviewLocateTarget(reviewLocateTarget.nonce)'));
});
