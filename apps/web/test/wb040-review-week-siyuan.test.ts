import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  REVIEW_HANDOFF_EXCERPT_LIMIT,
  buildReviewAiHandoff,
  resolveReviewAiAvailability,
  resolveReviewHandoffContent,
} from '../src/lib/review-ai-handoff';
import {
  buildWidgetWeeklyTodoGroups,
  resolveWidgetWeekRange,
} from '../src/lib/widget-weekly-todos';
import type { TaskItem } from '../src/lib/types';

const SRC = resolve(import.meta.dirname, '../src');
const readSrc = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');
const baseTask = (over: Partial<TaskItem>): TaskItem => ({
  id: over.id ?? 'task',
  owner_id: 'owner_demo',
  project_id: null,
  title: over.title ?? '演示任务',
  module: 'work',
  status: 'open',
  priority: '中',
  due_date: '',
  follow_up_date: '',
  waiting_for: '',
  scheduled_date: '',
  scheduled_start: '',
  scheduled_end: '',
  pinned_top3_date: '',
  note: '',
  version: 1,
  completed_at: '',
  created_at: '2026-12-20T00:00:00.000Z',
  updated_at: '2026-12-20T00:00:00.000Z',
  ...over,
});

test('REVIEW-AI-01.001/002/004: handoff priority, safe prompt payload and unavailable copy', () => {
  const base = {
    mode: 'week' as const,
    periodKey: 'review:week:2026-12-28',
    periodLabel: '2026-12-28 ~ 2027-01-03',
    startYmd: '2026-12-28',
    endYmd: '2027-01-03',
  };

  const live = buildReviewAiHandoff({
    ...base,
    liveEditorText: '编辑区未保存的实时复盘正文',
    draftCache: '缓存中的旧草稿',
    savedMarkdown: '已保存复盘稿',
    generatedMarkdown: '统计模板生成稿',
  });
  assert.equal(live.ok, true);
  if (!live.ok) return;
  assert.equal(live.source, 'live-editor');
  assert.equal(live.excerpt, '编辑区未保存的实时复盘正文');
  assert.equal(live.payload.kind, 'review');
  assert.equal(live.payload.periodKey, base.periodKey);
  assert.equal(live.payload.startYmd, base.startYmd);
  assert.equal(live.payload.endYmd, base.endYmd);
  assert.match(live.prompt, /每周复盘/);
  assert.match(live.prompt, /2026-12-28 ~ 2027-01-03/);
  assert.match(live.prompt, /2026-12-28 至 2027-01-03/);
  assert.match(live.prompt, /编辑区未保存实时稿/);
  assert.ok(live.prompt.includes('编辑区未保存的实时复盘正文'));
  assert.match(live.prompt, /征得我确认/);

  const cached = resolveReviewHandoffContent({
    draftCache: '当前周期未保存草稿缓存',
    savedMarkdown: '已保存复盘稿',
    generatedMarkdown: '统计模板生成稿',
  });
  assert.deepEqual(cached.ok ? [cached.source, cached.excerpt] : [], ['draft-cache', '当前周期未保存草稿缓存']);
  assert.equal(formatContent(cached), '当前周期未保存草稿缓存');

  const saved = resolveReviewHandoffContent({
    draftCache: null,
    savedMarkdown: '已保存复盘稿',
    generatedMarkdown: '统计模板生成稿',
  });
  assert.equal(saved.ok && saved.source, 'saved');
  assert.equal(formatContent(saved), '已保存复盘稿');

  const generated = resolveReviewHandoffContent({
    draftCache: null,
    savedMarkdown: '',
    generatedMarkdown: '实时统计模板稿',
  });
  assert.equal(generated.ok && generated.source, 'generated');
  assert.equal(formatContent(generated), '实时统计模板稿');

  const emptyCache = resolveReviewHandoffContent({
    draftCache: '',
    savedMarkdown: '不可越过空预览稿',
    generatedMarkdown: '也不应越级',
  });
  assert.equal(emptyCache.ok, false);
  assert.equal(!emptyCache.ok && emptyCache.reason, 'empty');
  assert.match(!emptyCache.ok ? emptyCache.message : '', /没有可交给 AI 的正文/);

  const allEmpty = buildReviewAiHandoff({
    ...base,
    draftCache: null,
    savedMarkdown: '   ',
    generatedMarkdown: '',
  });
  assert.equal(allEmpty.ok, false);
  assert.match(!allEmpty.ok ? allEmpty.message : '', /刷新复盘/);

  const long = buildReviewAiHandoff({
    ...base,
    mode: 'month',
    periodKey: 'review:month:2026-12',
    periodLabel: '2026年12月',
    startYmd: '2026-12-01',
    endYmd: '2026-12-31',
    savedMarkdown: '甲'.repeat(REVIEW_HANDOFF_EXCERPT_LIMIT + 300),
  });
  assert.equal(long.ok, true);
  if (!long.ok) return;
  assert.equal(long.truncated, true);
  assert.equal(long.excerpt.length, REVIEW_HANDOFF_EXCERPT_LIMIT);
  assert.equal(long.payload.truncated, true);
  assert.match(long.prompt, /每月分析/);

  const chatDisabled = resolveReviewAiAvailability({ chatAllowed: false, channelOnline: true });
  assert.equal(chatDisabled.available, false);
  assert.equal(chatDisabled.reason, 'chat-disabled');
  assert.match(chatDisabled.message, /对话权限/);
  assert.match(chatDisabled.message, /草稿已保留/);
  assert.match(chatDisabled.message, /未发送/);

  const offline = resolveReviewAiAvailability({ chatAllowed: true, channelOnline: false });
  assert.equal(offline.available, false);
  assert.equal(offline.reason, 'offline');
  assert.match(offline.message, /离线|不可用/);
  assert.match(offline.message, /草稿已保留/);
  assert.match(offline.message, /未发送/);

  const ready = resolveReviewAiAvailability({ chatAllowed: true, channelOnline: true });
  assert.deepEqual([ready.available, ready.reason, ready.message], [true, null, '']);
});

function formatContent(res: ReturnType<typeof resolveReviewHandoffContent>): string {
  return res.ok ? res.excerpt : '';
}

test('REVIEW-AI-01 wiring: ReviewView exposes 交给 AI in edit/preview and never auto-sends or mutates draft', () => {
  const src = readSrc('views/ReviewView.tsx');
  assert.ok(src.includes('buildReviewAiHandoff'));
  assert.ok(src.includes('resolveReviewAiAvailability'));
  assert.ok(src.includes('交给 AI'), 'ReviewView must render the 交给 AI action');
  assert.ok(src.includes('setAssistantDraftPrefill(handoff.prompt)'));
  assert.ok(src.includes('setAssistantOpen(true)'));
  assert.ok(src.includes("type: 'review'"));
  assert.equal(src.includes('setAssistantAutoSend'), false, 'review handoff must not silently auto-send');
  const handlerStart = src.indexOf('const handleHandoffToAi');
  assert.notEqual(handlerStart, -1, 'ReviewView should define handleHandoffToAi');
  const handlerEnd = src.indexOf('\n  const handleSave', handlerStart);
  assert.ok(handlerEnd > handlerStart, 'handler should precede handleSave');
  const handler = src.slice(handlerStart, handlerEnd);
  assert.equal(handler.includes('setDraft('), false, 'failed/successful handoff must keep unsaved draft');
  assert.equal(handler.includes('setSavedMarkdown('), false, 'handoff must not alter saved version');
  assert.equal(handler.includes('runAction('), false, 'handoff must not persist the draft');
  assert.ok(handler.includes('showToast('), 'unavailable/empty states must surface Chinese feedback');
  assert.ok(handler.includes("'error'"), 'unavailable/empty states must use error tone');
  const actionStart = src.indexOf('review-draft-actions');
  const actionEnd = src.indexOf('review-draft-foot', actionStart);
  assert.ok(actionStart !== -1 && actionEnd > actionStart);
  const actions = src.slice(actionStart, actionEnd);
  assert.ok(actions.includes('交给 AI'), '交给 AI must live in the review action toolbar');
});

test('WEEK-TODO-01.002: weekly range and per-day grouping includes this week non-today and excludes next week/done', () => {
  assert.deepEqual(resolveWidgetWeekRange('2026-12-29'), {
    startYmd: '2026-12-28',
    endYmd: '2027-01-03',
  });
  assert.deepEqual(resolveWidgetWeekRange('2027-01-03'), {
    startYmd: '2026-12-28',
    endYmd: '2027-01-03',
  });
  assert.deepEqual(
    resolveWidgetWeekRange('2026-12-29', '2026-12-28', '2027-01-03'),
    { startYmd: '2026-12-28', endYmd: '2027-01-03' }
  );

  const tasks: TaskItem[] = [
    baseTask({ id: 'overdue', title: '逾期旧任务', due_date: '2026-12-20', priority: '高' }),
    baseTask({ id: 'monday', title: '本周一已完成？不，逾期', due_date: '2026-12-28' }),
    baseTask({ id: 'today-pinned', title: '今日重点', due_date: '2026-12-29', pinned_top3_date: '2026-12-29', priority: '低' }),
    baseTask({ id: 'today-high', title: '今日普通高优', due_date: '2026-12-29', priority: '高' }),
    baseTask({ id: 'today-nodue-pin', title: '无日期今日重点', pinned_top3_date: '2026-12-29' }),
    baseTask({ id: 'wed', title: '周三非今日任务', due_date: '2026-12-30' }),
    baseTask({ id: 'thu-followup', title: '周四跟进任务', follow_up_date: '2026-12-31' }),
    baseTask({ id: 'sun-boundary', title: '周日边界任务', due_date: '2027-01-03' }),
    baseTask({ id: 'next-week', title: '下周任务不应出现', due_date: '2027-01-04' }),
    baseTask({ id: 'next-week-pinned', title: '下周即使置顶也不应越界', due_date: '2027-01-04', pinned_top3_date: '2026-12-29' }),
    baseTask({ id: 'later', title: '更晚任务不应出现', due_date: '2027-01-15' }),
    baseTask({ id: 'done-week', title: '本周已完成不应出现', due_date: '2026-12-30', status: 'done', completed_at: '2026-12-29T01:00:00.000Z' }),
    baseTask({ id: 'cancelled-week', title: '已取消不应出现', due_date: '2026-12-30', status: 'cancelled' }),
  ];

  const groups = buildWidgetWeeklyTodoGroups(tasks, '2026-12-29');
  assert.deepEqual(
    groups.map((g) => g.key),
    ['overdue', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-03']
  );
  const overdue = groups[0]!;
  assert.equal(overdue.isOverdue, true);
  assert.equal(overdue.label, '已逾期');
  assert.deepEqual(overdue.items.map((t) => t.id), ['overdue', 'monday']);

  const today = groups.find((g) => g.key === '2026-12-29')!;
  assert.equal(today.isToday, true);
  assert.equal(today.label, '今天 · 周二');
  assert.equal(today.dateLabel, '12/29');
  assert.deepEqual(today.items.map((t) => t.id), [
    'today-pinned',
    'today-nodue-pin',
    'today-high',
  ]);

  const wed = groups.find((g) => g.key === '2026-12-30')!;
  assert.deepEqual([wed.label, wed.dateLabel, wed.isToday], ['周三', '12/30', false]);
  assert.deepEqual(wed.items.map((t) => t.id), ['wed']);

  const thu = groups.find((g) => g.key === '2026-12-31')!;
  assert.equal(thu.weekdayLabel, '周四');
  assert.deepEqual(thu.items.map((t) => t.id), ['thu-followup']);

  const sun = groups.find((g) => g.key === '2027-01-03')!;
  assert.equal(sun.label, '周日');
  assert.deepEqual(sun.items.map((t) => t.id), ['sun-boundary']);

  const allIds = groups.flatMap((g) => g.items.map((t) => t.id));
  for (const excluded of ['next-week', 'next-week-pinned', 'later', 'done-week', 'cancelled-week']) {
    assert.equal(allIds.includes(excluded), false, `${excluded} must not leak into weekly todos`);
  }
  assert.deepEqual(
    buildWidgetWeeklyTodoGroups([baseTask({ id: 'only-next', due_date: '2027-01-05' })], '2026-12-29'),
    []
  );
});

test('WEEK-TODO-01 wiring: WidgetView keeps weekly tab, pairing guide and 401/403 semantics', () => {
  const src = readSrc('views/WidgetView.tsx');
  assert.ok(src.includes('buildWidgetWeeklyTodoGroups'), 'WidgetView must use weekly grouping helper');
  assert.ok(src.includes('本周待办'), 'WidgetView must label tasks tab 本周待办');
  assert.ok(src.includes('今日日程'), 'WidgetView must keep 今日日程 tab');
  assert.ok(src.includes('aria-label="本周待办"'), 'weekly section needs matching accessible label');
  assert.ok(src.includes('CloudPairingGuide'), '063aa5b CloudPairingGuide must remain');
  assert.ok(src.includes('WIDGET_AUTH_EXPIRED_NOTICE'));
  assert.ok(src.includes('WIDGET_FORBIDDEN_NOTICE'));
  assert.ok(src.includes('clearPairingBindingOnAuthRevoked'), '401 pairing clear logic must remain');
  assert.ok(src.includes('buildClearMatcher'), '403 identity matcher logic must remain');
});

test('SIYUAN-0.4.0: frontend removes SiYuan sync settings/status entry while keeping other modules', () => {
  const settingsSrc = readSrc('views/SettingsView.tsx');
  const appSrc = readSrc('App.tsx');
  assert.equal(/思源同步|siyuanSync|data-plugin-row="siyuanSync"/.test(settingsSrc), false);
  assert.equal(/siyuanSyncPluginEnabled|healthMeta\.siyuan|siyuan\.label/.test(appSrc), false);
  assert.ok(appSrc.includes('healthMeta.snapshot.label'), 'sidebar health status should still render snapshot label');
  assert.ok(settingsSrc.includes('data-module-row="learning"'), 'daily learning switch must remain');
  assert.ok(settingsSrc.includes('data-module-row="news"'), 'news switch must remain');
  assert.ok(settingsSrc.includes('calendarSync'), 'calendar sync switch must remain');
  assert.ok(settingsSrc.includes('显示每日一知'));
  assert.ok(settingsSrc.includes('显示新闻'));
});
