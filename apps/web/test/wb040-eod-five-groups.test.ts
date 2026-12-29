import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildTomorrowPreview,
  commitShutdown,
  computeTomorrowFocusSummary,
  DailyShutdownModalView,
  DEFAULT_SHUTDOWN_SECTION_LIMIT,
  partitionShutdownTasks,
} from '../src/components/DailyShutdownModal';

const basePreview = {
  date: '2026-12-29',
  tomorrowDate: '2026-12-30',
  tomorrowTop3: [],
};

test('shutdown grouping restores due and waiting/follow-up groups with waiting object and date', () => {
  const { dueTasks, waitingTasks } = partitionShutdownTasks({
    ...basePreview,
    unfinishedTasks: [
      {
        id: 'due-1',
        projectId: null,
        projectName: '',
        title: '今日到期未完成',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-29',
        version: 1,
      },
      {
        id: 'wait-1',
        projectId: null,
        projectName: '',
        title: '等客户确认',
        status: 'waiting',
        priority: '高',
        dueDate: '2027-01-05',
        waitingFor: '客户张工',
        followUpDate: '2026-12-29',
        version: 1,
      },
    ],
    waitingTasks: [
      {
        id: 'wait-1',
        projectId: null,
        projectName: '',
        title: '等客户确认',
        status: 'waiting',
        priority: '高',
        dueDate: '2027-01-05',
        waitingFor: '客户张工',
        followUpDate: '2026-12-29',
      },
      {
        id: 'wait-only',
        projectId: null,
        projectName: '项目A',
        title: '等待供应商回复',
        status: 'waiting',
        priority: '中',
        dueDate: '2027-01-08',
        waitingFor: '供应商李工',
        followUpDate: '2027-01-02',
      },
    ],
  });

  assert.deepEqual(dueTasks.map((t) => t.id), ['due-1']);
  assert.equal(waitingTasks.length, 2);
  const actionable = waitingTasks.find((t) => t.id === 'wait-1');
  assert.ok(actionable?.actionTask, 'waiting row that is in unfinishedTasks stays editable');
  assert.equal(actionable?.waitingFor, '客户张工');
  assert.equal(actionable?.followUpDate, '2026-12-29');
  const infoOnly = waitingTasks.find((t) => t.id === 'wait-only');
  assert.ok(infoOnly && !infoOnly.actionTask, 'waiting-only rows still show real object and follow-up date');
  assert.equal(infoOnly?.waitingFor, '供应商李工');
  assert.equal(infoOnly?.followUpDate, '2027-01-02');
});

test('tomorrow plan previews the actual next-day list live and keeps count equal to rendered entries', () => {
  const preview = {
    ...basePreview,
    unfinishedTasks: [
      {
        id: 'today-due',
        projectId: null,
        projectName: '项目A',
        title: '今日到期顺延项',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-29',
        version: 1,
      },
      {
        id: 'today-wait',
        projectId: null,
        projectName: '项目A',
        title: '今日转等待项',
        status: 'todo',
        priority: '中',
        dueDate: '2026-12-29',
        version: 1,
      },
      {
        id: 'today-done',
        projectId: null,
        projectName: '项目B',
        title: '今日完成项',
        status: 'todo',
        priority: '中',
        dueDate: '2026-12-30',
        version: 1,
      },
      {
        id: 'today-scheduled-drop',
        projectId: null,
        projectName: '项目B',
        title: '明日已排期待放弃',
        status: 'todo',
        priority: '低',
        dueDate: '2027-01-05',
        scheduledDate: '2026-12-29',
        version: 1,
      },
    ],
    tomorrowTasks: [
      {
        id: 'base-due',
        taskId: 'base-due',
        projectId: null,
        projectName: '项目A',
        title: '明日原本到期',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-30',
      },
      {
        id: 'today-done',
        taskId: 'today-done',
        projectId: null,
        projectName: '项目B',
        title: '今日完成项',
        status: 'todo',
        priority: '中',
        dueDate: '2026-12-30',
      },
      {
        id: 'today-scheduled-drop',
        taskId: 'today-scheduled-drop',
        projectId: null,
        projectName: '项目B',
        title: '明日已排期待放弃',
        status: 'todo',
        priority: '低',
        dueDate: '2027-01-05',
        scheduledDate: '2026-12-30',
      },
    ],
    tomorrowTop3: [
      {
        taskId: 'candidate-later',
        title: '候选明日重点',
        priority: '高',
        projectName: '项目C',
        dueDate: '2027-01-03',
      },
    ],
  };

  const decisions = {
    'today-due': 'defer_tomorrow',
    'today-wait': 'to_waiting',
    'today-done': 'complete',
    'today-scheduled-drop': 'drop',
  } as const;
  const waitForDrafts = { 'today-wait': '客户王工' };
  const waitDateDrafts = { 'today-wait': '2026-12-30' };
  const selectedTop3 = { 'candidate-later': true };

  const plan = buildTomorrowPreview(
    preview,
    decisions,
    waitForDrafts,
    waitDateDrafts,
    selectedTop3
  );
  assert.equal(plan.length, plan.filter((x) => x.taskId).length, 'count is derived from the rendered list');
  assert.ok(plan.some((x) => x.taskId === 'today-due' && x.sources.includes('顺延明日')));
  assert.ok(plan.some((x) => x.taskId === 'today-wait' && x.sources.includes('等待跟进')));
  assert.ok(plan.some((x) => x.taskId === 'base-due'));
  assert.ok(plan.some((x) => x.taskId === 'candidate-later' && x.isFocus));
  assert.ok(!plan.some((x) => x.taskId === 'today-done'), 'completed task disappears from tomorrow plan');
  assert.ok(!plan.some((x) => x.taskId === 'today-scheduled-drop'), 'dropped scheduled task disappears');

  // Switching live dispositions immediately updates the same preview list.
  const switched = buildTomorrowPreview(
    preview,
    { ...decisions, 'today-due': 'to_waiting', 'today-wait': 'defer_tomorrow' },
    { ...waitForDrafts, 'today-due': '厂商' },
    { ...waitDateDrafts, 'today-due': '2027-01-02' },
    { ...selectedTop3, 'candidate-later': false }
  );
  assert.ok(!switched.some((x) => x.taskId === 'today-due'));
  assert.ok(switched.some((x) => x.taskId === 'today-wait' && x.sources.includes('顺延明日')));
  assert.ok(!switched.some((x) => x.taskId === 'candidate-later'));
  assert.equal(switched.length, 2);
});

test('future-due scheduled-today tasks stay out of 到期及逾期未完成 and are not silently mutated on commit', async () => {
  const preview = {
    ...basePreview,
    unfinishedTasks: [
      {
        id: 'due-real',
        projectId: null,
        projectName: '项目A',
        title: '今日到期真实项',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-29',
        version: 1,
      },
      {
        id: 'future-scheduled-today',
        projectId: null,
        projectName: '项目A',
        title: '未来到期但今天排期',
        status: 'todo',
        priority: '中',
        dueDate: '2027-01-05',
        scheduledDate: '2026-12-29',
        version: 1,
      },
    ],
  };
  const { dueTasks, waitingTasks } = partitionShutdownTasks(preview);
  assert.deepEqual(dueTasks.map((t) => t.id), ['due-real']);
  assert.deepEqual(waitingTasks, []);

  const submitted: unknown[] = [];
  await commitShutdown(
    {
      preview,
      decisions: { 'due-real': 'defer_tomorrow', 'future-scheduled-today': 'defer_tomorrow' },
      waitForDrafts: {},
      waitDateDrafts: {},
      selectedTop3: {},
    },
    async (_action, payload) => {
      submitted.push(payload.decisions);
      return { batchId: 'b-1' };
    }
  );
  assert.deepEqual(submitted, [[{ taskId: 'due-real', action: 'defer_tomorrow', baseVersion: 1 }]]);
});

test('tomorrow focus summary counts deduplicated effective fixed + candidate IDs and enforces 3-slot limit', async () => {
  const preview = {
    ...basePreview,
    unfinishedTasks: [
      {
        id: 'cand-drop',
        projectId: null,
        projectName: '项目A',
        title: '将被放弃的候选',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-29',
        version: 1,
      },
    ],
    tomorrowTasks: [
      {
        id: 'fixed-1',
        taskId: 'fixed-1',
        projectId: null,
        projectName: '项目A',
        title: '已有固定重点1',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-30',
        pinnedTop3Date: '2026-12-30',
      },
      {
        id: 'fixed-2',
        taskId: 'fixed-2',
        projectId: null,
        projectName: '项目A',
        title: '已有固定重点2',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-30',
        pinnedTop3Date: '2026-12-30',
      },
    ],
    tomorrowFocusFixedIds: ['fixed-1', 'fixed-2'],
    tomorrowTop3: [
      { taskId: 'fixed-1', title: '重复ID固定项', priority: '高', projectName: '项目A', dueDate: '2026-12-30' },
      { taskId: 'cand-drop', title: '将被放弃的候选', priority: '高', projectName: '项目A', dueDate: '2026-12-29' },
      { taskId: 'cand-1', title: '新增候选1', priority: '高', projectName: '项目B', dueDate: '2026-12-30' },
      { taskId: 'cand-2', title: '新增候选2', priority: '中', projectName: '项目B', dueDate: '2026-12-30' },
    ],
  };

  const summary = computeTomorrowFocusSummary(
    preview,
    { 'cand-drop': 'drop' },
    { 'fixed-1': true, 'cand-drop': true, 'cand-1': true, 'cand-2': true }
  );
  assert.deepEqual(summary.remainingFixedIds, ['fixed-1', 'fixed-2']);
  assert.deepEqual(summary.selectedCandidateIds, ['cand-1'], 'deduplicates fixed-1, skips dropped cand-drop, caps at 1 remaining slot');
  assert.deepEqual(summary.effectiveFocusIds, ['fixed-1', 'fixed-2', 'cand-1']);
  assert.equal(summary.effectiveFocusCount, 3);
  assert.equal(summary.availableSlots, 1);

  let sentTop3: unknown;
  const receipt = await commitShutdown(
    {
      preview,
      decisions: { 'cand-drop': 'drop' },
      waitForDrafts: {},
      waitDateDrafts: {},
      selectedTop3: { 'fixed-1': true, 'cand-drop': true, 'cand-1': true, 'cand-2': true },
    },
    async (_action, payload) => {
      sentTop3 = payload.tomorrowTop3Ids;
      return { batchId: 'batch-focus-1' };
    }
  );
  assert.deepEqual(sentTop3, ['cand-1']);
  assert.equal(receipt.counts.tomorrowTop3, 1);
  assert.equal(receipt.batchId, 'batch-focus-1');
});

test('DailyShutdownModalView renders true totals, explicit expand controls, deduplicated focus 3/3, and zero inline styles', () => {
  const completedToday = Array.from({ length: DEFAULT_SHUTDOWN_SECTION_LIMIT + 2 }, (_, idx) => ({
    taskId: `done-${idx + 1}`,
    id: `done-${idx + 1}`,
    title: `已完成事项 ${idx + 1}`,
    projectName: '主项目',
  }));
  const dueUnfinished = Array.from({ length: DEFAULT_SHUTDOWN_SECTION_LIMIT + 2 }, (_, idx) => ({
    id: `due-${idx + 1}`,
    projectId: null,
    projectName: '主项目',
    title: `今日到期事项 ${idx + 1}`,
    status: 'todo',
    priority: '高',
    dueDate: '2026-12-29',
    version: 1,
    recommendedAction: 'defer_tomorrow' as const,
  }));
  const preview = {
    ok: true as const,
    date: '2026-12-29',
    tomorrowDate: '2026-12-30',
    planSource: 'rule' as const,
    completedTodayCount: completedToday.length,
    completedToday,
    unfinishedTasks: [
      ...dueUnfinished,
      {
        id: 'future-scheduled-only',
        projectId: null,
        projectName: '主项目',
        title: '未来到期今日排期不应入到期组',
        status: 'todo',
        priority: '中',
        dueDate: '2027-01-08',
        scheduledDate: '2026-12-29',
        version: 1,
      },
    ],
    notesToday: Array.from({ length: DEFAULT_SHUTDOWN_SECTION_LIMIT + 1 }, (_, idx) => ({
      id: `note-${idx + 1}`,
      projectName: '主项目',
      category: '进展',
      content: `随手记内容 ${idx + 1}`,
    })),
    waitingTasks: [],
    tomorrowTasks: [
      {
        id: 'fixed-1',
        taskId: 'fixed-1',
        projectId: null,
        projectName: '主项目',
        title: '明日固定重点A',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-30',
        pinnedTop3Date: '2026-12-30',
      },
      {
        id: 'fixed-2',
        taskId: 'fixed-2',
        projectId: null,
        projectName: '主项目',
        title: '明日固定重点B',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-30',
        pinnedTop3Date: '2026-12-30',
      },
    ],
    tomorrowFocusFixedIds: ['fixed-1', 'fixed-2'],
    tomorrowTop3: [
      { taskId: 'cand-1', title: '明日候选重点1', priority: '高', projectName: '主项目', dueDate: '2026-12-30' },
      { taskId: 'cand-2', title: '明日候选重点2', priority: '中', projectName: '主项目', dueDate: '2026-12-30' },
    ],
  };

  const baseProps = {
    loading: false,
    loadError: null,
    preview,
    receipt: null,
    actionError: null,
    committing: false,
    undoing: false,
    decisions: {},
    waitForDrafts: {},
    waitDateDrafts: {},
    selectedTop3: { 'cand-1': true },
    onClose: () => {},
    onReload: () => {},
    onCommit: () => {},
    onUndo: () => {},
    onDecisionChange: () => {},
    onWaitForChange: () => {},
    onWaitDateChange: () => {},
    onToggleTop3: () => {},
  };

  const collapsedHtml = renderToStaticMarkup(React.createElement(DailyShutdownModalView, baseProps));
  assert.ok(!/\bstyle\s*=/.test(collapsedHtml), 'rendered DOM must have zero inline styles');
  assert.ok(collapsedHtml.includes('重点 3/3'), 'must include existing fixed + selected candidate in focus count');
  assert.ok(!collapsedHtml.includes('未来到期今日排期不应入到期组'), 'future-due scheduled-today task must not render in 到期及逾期未完成');
  assert.ok(collapsedHtml.includes(`展开全部（已显示 ${DEFAULT_SHUTDOWN_SECTION_LIMIT} / 共 ${completedToday.length} 项）`));
  assert.ok(collapsedHtml.includes('data-action="shutdown-expand-done"'));
  assert.ok(collapsedHtml.includes('data-action="shutdown-expand-due"'));
  assert.ok(collapsedHtml.includes('data-action="shutdown-expand-notes"'));
  assert.ok(!collapsedHtml.includes('已完成事项 12'));
  assert.ok(collapsedHtml.includes('disabled=""'), 'extra candidate checkbox must be disabled when 3/3 slots are full');

  const expandedHtml = renderToStaticMarkup(
    React.createElement(DailyShutdownModalView, {
      ...baseProps,
      expandedSections: { done: true, due: true, notes: true },
    })
  );
  assert.ok(expandedHtml.includes('已完成事项 12'), 'expanding done section reveals all items');
  assert.ok(expandedHtml.includes('今日到期事项 12'), 'expanding due section reveals all items');
  assert.ok(expandedHtml.includes('随手记内容 11'), 'expanding notes section reveals all items');
  assert.ok(expandedHtml.includes(`收起（共 ${completedToday.length} 项）`));
});

test('e1359: defer_tomorrow and keep_today preserve existing tomorrow focus while drop/to_waiting/complete release slots in preview and commit', async () => {
  const preview = {
    date: '2026-12-29',
    tomorrowDate: '2026-12-30',
    unfinishedTasks: [
      {
        id: 't-fixed-defer',
        projectId: null,
        projectName: '主项目',
        title: '已有明日重点-顺延',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-29',
        pinnedTop3Date: '',
        version: 1,
        recommendedAction: 'defer_tomorrow' as const,
      },
      {
        id: 't-fixed-drop',
        projectId: null,
        projectName: '主项目',
        title: '已有明日重点-放弃',
        status: 'todo',
        priority: '中',
        dueDate: '2026-12-29',
        pinnedTop3Date: '2026-12-30',
        version: 1,
        recommendedAction: 'drop' as const,
      },
    ],
    tomorrowTasks: [
      {
        id: 't-fixed-defer',
        taskId: 't-fixed-defer',
        projectId: null,
        projectName: '主项目',
        title: '已有明日重点-顺延',
        status: 'todo',
        priority: '高',
        dueDate: '2026-12-29',
        pinnedTop3Date: '2026-12-30',
      },
      {
        id: 't-fixed-drop',
        taskId: 't-fixed-drop',
        projectId: null,
        projectName: '主项目',
        title: '已有明日重点-放弃',
        status: 'todo',
        priority: '中',
        dueDate: '2026-12-29',
        pinnedTop3Date: '2026-12-30',
      },
    ],
    tomorrowFocusFixedIds: ['t-fixed-defer', 't-fixed-drop'],
    tomorrowFocusHiddenCount: 1,
    tomorrowTop3: [
      { taskId: 't-cand-new', title: '新候选重点', priority: '高', projectName: '主项目', dueDate: '2026-12-30' },
    ],
  };

  // With 1 hidden isolated + 2 visible fixed: defer keeps its slot, drop frees 1 slot -> candidate fills 3/3
  const summarySwap = computeTomorrowFocusSummary(
    preview,
    { 't-fixed-defer': 'defer_tomorrow', 't-fixed-drop': 'drop' },
    { 't-cand-new': true }
  );
  assert.deepEqual(summarySwap.remainingFixedIds, ['t-fixed-defer']);
  assert.deepEqual(summarySwap.selectedCandidateIds, ['t-cand-new']);
  assert.equal(summarySwap.effectiveFocusCount, 3);

  // Preview entries match post-commit state: deferred item keeps 重点, dropped item does not appear
  const entries = buildTomorrowPreview(
    preview,
    { 't-fixed-defer': 'defer_tomorrow', 't-fixed-drop': 'drop' },
    {},
    {},
    { 't-cand-new': true }
  );
  const deferEntry = entries.find((e) => e.taskId === 't-fixed-defer');
  assert.ok(deferEntry, 'deferred fixed task must appear in tomorrow preview');
  assert.equal(deferEntry.isFocus, true);
  assert.ok(deferEntry.sources.includes('重点'));
  assert.ok(!entries.some((e) => e.taskId === 't-fixed-drop'), 'dropped task must not appear as fixed tomorrow focus');

  // keep_today also preserves existing tomorrow focus, leaving 0 slots when 3/3 are already full
  const summaryKeepFull = computeTomorrowFocusSummary(
    preview,
    { 't-fixed-defer': 'defer_tomorrow', 't-fixed-drop': 'keep_today' },
    { 't-cand-new': true }
  );
  assert.deepEqual(summaryKeepFull.remainingFixedIds, ['t-fixed-defer', 't-fixed-drop']);
  assert.deepEqual(summaryKeepFull.selectedCandidateIds, []);
  assert.equal(summaryKeepFull.effectiveFocusCount, 3);
});
