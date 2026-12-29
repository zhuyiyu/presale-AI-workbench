import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTomorrowPreview,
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
