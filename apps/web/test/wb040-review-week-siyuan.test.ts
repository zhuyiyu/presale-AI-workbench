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

  const blankCache = resolveReviewHandoffContent({
    draftCache: '  ',
    savedMarkdown: 'SAVED-16',
    generatedMarkdown: '也不应越级',
  });
  assert.deepEqual(blankCache.ok ? [blankCache.source, blankCache.excerpt] : [], ['saved', 'SAVED-16']);
  const clearedLive = resolveReviewHandoffContent({ liveEditorText: ' ', draftCache: '旧缓存', savedMarkdown: 'SAVED-16' });
  assert.equal(clearedLive.ok, false);
  assert.equal(!clearedLive.ok && clearedLive.reason, 'empty');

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
  assert.ok(src.includes('probeReviewAiAvailability'), 'ReviewView must live-probe AI status on click');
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
    ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-03']
  );
  const mon = groups[0]!;
  assert.equal(mon.isOverdue, true);
  assert.equal(mon.label, '周一');
  assert.deepEqual(mon.items.map((t) => t.id), ['monday']);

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
  for (const excluded of ['overdue', 'next-week', 'next-week-pinned', 'later', 'done-week', 'cancelled-week']) {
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
  assert.equal(settingsSrc.includes('calendarSync'), false, 'external calendar sync switch is frozen in OSS 0.4.0');
  assert.ok(settingsSrc.includes('/api/workspace/sync-ical'), 'manual .ics import must remain');
  assert.ok(settingsSrc.includes('显示每日一知'));
  assert.ok(settingsSrc.includes('显示新闻'));
});

test('WEEK-TODO-01.002 Sunday 2027-01-03: 7 independent Mon–Sun buckets, pin stays on real date, progress accurate', async () => {
  const lib = await import('../src/lib/widget-weekly-todos');
  const days = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'];
  const sundayTasks: TaskItem[] = [
    baseTask({ id: 'pre-mon', due_date: '2026-12-27' }),
    ...days.map((d, i) => baseTask({ id: `d${i}`, due_date: d, priority: i === 6 ? '高' : '中' })),
    baseTask({ id: 'sun-pin', due_date: '2027-01-03', priority: '低', pinned_top3_date: '2027-01-03' }),
    baseTask({ id: 'thu-pin-today', due_date: '2026-12-31', pinned_top3_date: '2027-01-03' }),
    baseTask({ id: 'next-mon', due_date: '2027-01-04' }),
    baseTask({ id: 'next-pin', due_date: '2027-01-05', pinned_top3_date: '2027-01-03' }),
    baseTask({ id: 'done-sun', due_date: '2027-01-03', status: 'done', completed_at: '2027-01-02T10:00:00.000Z' }),
  ];
  const groups = buildWidgetWeeklyTodoGroups(sundayTasks, '2027-01-03');
  assert.deepEqual(groups.map((g) => g.key), days);
  assert.deepEqual(groups.map((g) => g.weekdayLabel), ['周一', '周二', '周三', '周四', '周五', '周六', '周日']);
  assert.deepEqual(groups.map((g) => g.dateLabel), ['12/28', '12/29', '12/30', '12/31', '01/01', '01/02', '01/03']);
  assert.equal(groups[6]?.label, '今天 · 周日');
  const idsAt = (i: number) => (groups[i]?.items ?? []).map((t) => t.id);
  assert.deepEqual(idsAt(0), ['d0'], 'pre-week 12/27 must not mix into Monday');
  assert.deepEqual(idsAt(3), ['thu-pin-today', 'd3']);
  assert.deepEqual(idsAt(6), ['sun-pin', 'd6']);
  const allIds = groups.flatMap((g) => g.items.map((t) => t.id));
  assert.equal(allIds.length, 9, 'every kept open item appears exactly once');
  for (const excluded of ['pre-mon', 'next-mon', 'next-pin', 'done-sun']) assert.equal(allIds.includes(excluded), false);

  assert.equal(typeof lib.summarizeWidgetWeekProgress, 'function');
  const progress = lib.summarizeWidgetWeekProgress(groups, 2);
  assert.deepEqual([progress.done, progress.open, progress.total], [2, 9, 11]);
  assert.match(progress.label, /本周进度：已完成 2 \/ 11/);
  assert.ok(readSrc('views/WidgetView.tsx').includes('weekProgress.label'), 'WidgetView renders weekly progress');
});

test('REVIEW-AI-01.004 offline start -> recover online retry on same page, canChat/timeout/stale guard', async () => {
  const lib = await import('../src/lib/review-ai-handoff');
  assert.equal(typeof lib.probeReviewAiAvailability, 'function', 'live probe helper must be exported');
  const probe = lib.probeReviewAiAvailability;
  let seq = 0, docKey = 'review:week:2026-12-28', draft = 'OFFLINE-16', composer = '上次预填', notice = '', assistantOpen = false;
  const clickHandoff = async (
    fetchModels: (signal: AbortSignal) => Promise<{ online?: boolean; canChat?: boolean }>, timeoutMs = 300
  ): Promise<string> => {
    const reqSeq = ++seq, capturedKey = docKey, capturedDraft = draft;
    const res = await probe(fetchModels, { chatAllowed: true, timeoutMs, isCurrent: () => seq === reqSeq && docKey === capturedKey });
    if (res.stale || seq !== reqSeq || docKey !== capturedKey) return 'stale';
    if (!res.available) { notice = res.message; return res.reason ?? ''; }
    const built = buildReviewAiHandoff({ mode: 'week', periodKey: capturedKey, startYmd: '2026-12-28', endYmd: '2027-01-03', liveEditorText: capturedDraft });
    if (built.ok) { composer = built.prompt; assistantOpen = true; notice = ''; }
    return 'ok';
  };

  assert.equal(await clickHandoff(async () => ({ online: false, canChat: true })), 'offline');
  assert.deepEqual([assistantOpen, composer], [false, '上次预填']);
  assert.ok(/离线/.test(notice) && /草稿已保留/.test(notice) && /未发送/.test(notice), notice);
  draft = 'OFFLINE-16-RECENT';
  assert.equal(await clickHandoff(async () => ({ online: true, canChat: true })), 'ok');
  assert.ok(assistantOpen && composer.includes('OFFLINE-16-RECENT') && draft === 'OFFLINE-16-RECENT');

  const prevComposer = composer;
  assert.equal(await clickHandoff(async () => ({ online: true, canChat: false })), 'chat-disabled');
  assert.equal(await clickHandoff(async () => { throw new Error('http 500'); }), 'offline');
  assert.ok(/离线|不可用/.test(notice) && /未发送/.test(notice), notice);
  assert.equal(await clickHandoff(() => new Promise(() => {}), 30), 'offline');
  assert.match(notice, /超时/);
  assert.equal(composer, prevComposer, 'failed attempts must never overwrite prefill or send old draft');

  let release!: (v: { online: boolean; canChat: boolean }) => void;
  const pending = clickHandoff(() => new Promise<{ online: boolean; canChat: boolean }>((r) => { release = r; }));
  docKey = 'review:week:2027-01-04'; seq += 1; // period switch invalidates in-flight click
  release({ online: true, canChat: true });
  assert.equal(await pending, 'stale');
  assert.deepEqual([composer, draft], [prevComposer, 'OFFLINE-16-RECENT']);
});
