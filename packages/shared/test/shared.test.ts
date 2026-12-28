import test from 'node:test';
import assert from 'node:assert/strict';
import {
  can,
  resolveRelayCapabilityMode,
  parseNaturalLanguageSchedule,
  expandRRuleInRange,
  computeCriticalDate,
  sortTasksByCriticalDate,
  groupTasksByTime,
  groupTasksByProject,
  renderMarkdownToHtml,
  WORKFLOW_FLOWS,
  PROJECT_TYPES,
  LEGACY_TYPE_ALIASES,
  normalizeProjectTypeName,
  getDefaultStageTemplateEntries,
  normalizeStageTemplatesSetting,
  resolveStageTemplateEntries,
  resolveEffectiveFlows,
  getProjectTypes,
  isTemplateModifiedFromDefault,
  stagesOfProjectType,
  CN_STATUTORY_HOLIDAYS,
  CN_MAKEUP_WORKDAYS,
  normalizeHolidayOverrides,
  isChinaWorkday,
  getDayBadge,
  DEFAULT_WORK_SCHEDULE,
  normalizeWorkSchedulePrefs,
  DEFAULT_PATROL_PREFS,
  normalizePatrolPrefs,
  timeToMinutesShared,
  slotFromTime,
  isHourWorking,
  getLunchSlotRange,
  layoutDayTimelineItems,
  DESIGN_TOKENS,
  defaultAiPolicyForRole,
  defaultModuleFlagsForRole,
  type Actor,
} from '../src/index.js';

function makeActor(overrides: Partial<Actor> = {}): Actor {
  const role = overrides.role ?? 'member';
  return {
    userId: 'u_default',
    username: 'user',
    displayName: 'User',
    role,
    status: 'active',
    moduleFlags: defaultModuleFlagsForRole(role),
    aiPolicy: defaultAiPolicyForRole(role),
    authType: 'session',
    allowDirectWrite: false,
    ...overrides,
  };
}

test('RBAC: host_memory and host_docs are hardcoded super_admin-only without restricted token', () => {
  const superAdmin = makeActor({ userId: 'u_sa', role: 'super_admin' });
  const adminForged = makeActor({
    userId: 'u_admin',
    role: 'admin',
    aiPolicy: { ...defaultAiPolicyForRole('admin'), hostMemory: true, hostDocs: true },
  });
  const memberForged = makeActor({
    userId: 'u_mem',
    role: 'member',
    aiPolicy: { ...defaultAiPolicyForRole('member'), hostMemory: true, hostDocs: true },
  });
  const guest = makeActor({ userId: 'u_guest', role: 'guest' });
  const saWidgetToken = makeActor({
    userId: 'u_sa',
    role: 'super_admin',
    authType: 'token',
    tokenId: 'tok_1',
    tokenScopes: ['widget:rw'],
  });
  const saFullToken = makeActor({
    userId: 'u_sa',
    role: 'super_admin',
    authType: 'token',
    tokenId: 'tok_2',
    tokenScopes: ['full'],
  });

  assert.equal(can(superAdmin, 'ai.host_memory'), true);
  assert.equal(can(superAdmin, 'ai.host_docs'), true);
  assert.equal(resolveRelayCapabilityMode(superAdmin), 'full');

  assert.equal(can(saFullToken, 'ai.host_memory'), true);
  assert.equal(resolveRelayCapabilityMode(saFullToken), 'full');

  // Restricted token held by super_admin MUST NOT access host memory/docs
  assert.equal(can(saWidgetToken, 'ai.host_memory'), false);
  assert.equal(can(saWidgetToken, 'ai.host_docs'), false);
  assert.equal(resolveRelayCapabilityMode(saWidgetToken), 'restricted');

  // Non-super_admin roles MUST ALWAYS be blocked even if policy flags were tampered
  assert.equal(can(adminForged, 'ai.host_memory'), false);
  assert.equal(can(adminForged, 'ai.host_docs'), false);
  assert.equal(resolveRelayCapabilityMode(adminForged), 'restricted');

  assert.equal(can(memberForged, 'ai.host_memory'), false);
  assert.equal(can(memberForged, 'ai.host_docs'), false);
  assert.equal(resolveRelayCapabilityMode(memberForged), 'restricted');

  assert.equal(can(guest, 'ai.host_memory'), false);
  assert.equal(resolveRelayCapabilityMode(guest), 'restricted');
});

test('RBAC: widget:rw scoped token enforces strict allowlist and field constraints', () => {
  const widgetActor = makeActor({
    userId: 'u_1',
    role: 'super_admin',
    authType: 'token',
    tokenId: 'tok_w',
    tokenScopes: ['widget:rw'],
  });

  assert.equal(can(widgetActor, 'widget.read'), true);
  assert.equal(can(widgetActor, 'calendar.read'), true);
  assert.equal(can(widgetActor, 'task.create', { ownerId: 'u_1' }), true);
  assert.equal(can(widgetActor, 'event.create', { ownerId: 'u_1' }), true);
  assert.equal(can(widgetActor, 'capture.create', { ownerId: 'u_1' }), true);
  assert.equal(can(widgetActor, 'note.create', { ownerId: 'u_1' }), false);
  assert.equal(
    can(widgetActor, 'task.update', { ownerId: 'u_1', updateFields: ['status', 'completedAt'] }),
    true
  );
  assert.equal(
    can(widgetActor, 'task.update', { ownerId: 'u_1', updateFields: ['scheduledDate', 'dueDate'] }),
    true
  );

  // Disallowed mutations for widget:rw
  assert.equal(
    can(widgetActor, 'task.update', { ownerId: 'u_1', updateFields: ['title', 'projectId'] }),
    false
  );
  assert.equal(can(widgetActor, 'task.delete', { ownerId: 'u_1' }), false);
  assert.equal(can(widgetActor, 'project.create'), false);
  assert.equal(can(widgetActor, 'project.delete', { ownerId: 'u_1' }), false);
  assert.equal(can(widgetActor, 'admin.users.read'), false);
  assert.equal(can(widgetActor, 'admin.users.manage'), false);
});

test('RBAC: role hierarchy, guest restrictions, shared ACL, and AI privacy isolation', () => {
  const admin = makeActor({ userId: 'u_admin', role: 'admin' });
  const memberA = makeActor({ userId: 'u_a', role: 'member' });
  const guest = makeActor({ userId: 'u_g', role: 'guest' });

  // Admin can manage members, NOT super_admin or other admins, and CANNOT read private projects
  assert.equal(can(admin, 'admin.users.manage', { targetUserRole: 'member' }), true);
  assert.equal(can(admin, 'admin.users.manage', { targetUserRole: 'super_admin' }), false);
  assert.equal(can(admin, 'admin.users.manage', { targetUserRole: 'admin' }), false);
  assert.equal(
    can(admin, 'project.read', { ownerId: 'u_a', projectVisibility: 'private', projectMemberRole: null }),
    false
  );

  // Guest restrictions
  assert.equal(can(guest, 'project.create'), false);
  assert.equal(can(guest, 'ai.chat'), false);
  assert.equal(can(guest, 'news.read'), false);
  assert.equal(can(guest, 'learning.read'), false);
  assert.equal(
    can(guest, 'project.read', { ownerId: 'u_a', projectVisibility: 'shared', projectMemberRole: 'viewer' }),
    true
  );
  assert.equal(
    can(guest, 'task.update', { ownerId: 'u_a', projectVisibility: 'shared', projectMemberRole: 'viewer' }),
    false
  );
  assert.equal(
    can(guest, 'task.update', { ownerId: 'u_a', projectVisibility: 'shared', projectMemberRole: 'editor' }),
    true
  );
  assert.equal(
    can(guest, 'project.read', { ownerId: 'u_a', projectVisibility: 'private', projectMemberRole: null }),
    false
  );

  // Privacy-isolated project is blocked in global AI context even for owner
  assert.equal(
    can(memberA, 'project.read', {
      ownerId: 'u_a',
      projectAiScopePolicy: 'isolated',
      isGlobalAiContext: true,
    }),
    false
  );
  // Still readable directly in normal non-global-AI view
  assert.equal(
    can(memberA, 'project.read', {
      ownerId: 'u_a',
      projectAiScopePolicy: 'isolated',
      isGlobalAiContext: false,
    }),
    true
  );
});

test('NL Calendar Parser: 10 Chinese schedule parsing test cases', () => {
  // Reference: Thursday, 2026-12-24 09:00 local time
  const ref = new Date(2026, 11, 24, 9, 0, 0);

  // 1. 明天下午2点到4点跟客户过偏离表
  const c1 = parseNaturalLanguageSchedule('明天下午2点到4点跟客户过偏离表', ref);
  assert.equal(c1.startDate, '2026-12-25');
  assert.equal(c1.startTime, '14:00');
  assert.equal(c1.endTime, '16:00');
  assert.equal(c1.allDay, false);
  assert.equal(c1.title, '跟客户过偏离表');

  // 2. 后天上午10点半技术标书评审
  const c2 = parseNaturalLanguageSchedule('后天上午10点半技术标书评审', ref);
  assert.equal(c2.startDate, '2026-12-26');
  assert.equal(c2.startTime, '10:30');
  assert.equal(c2.endTime, '11:30');
  assert.equal(c2.allDay, false);
  assert.match(c2.title, /技术标书评审/);

  // 3. 大后天全天出差上海
  const c3 = parseNaturalLanguageSchedule('大后天全天出差上海', ref);
  assert.equal(c3.startDate, '2026-12-27');
  assert.equal(c3.allDay, true);
  assert.equal(c3.startTime, '');
  assert.equal(c3.title, '出差上海');

  // 4. 下周三下午3点半客户回访 (2026-12-24 is Thu -> next Wed is 2026-12-30)
  const c4 = parseNaturalLanguageSchedule('下周三下午3点半客户回访', ref);
  assert.equal(c4.startDate, '2026-12-30');
  assert.equal(c4.startTime, '15:30');
  assert.equal(c4.endTime, '16:30');
  assert.equal(c4.title, '客户回访');

  // 5. 每周一下午3点周例会
  const c5 = parseNaturalLanguageSchedule('每周一下午3点周例会', ref);
  assert.equal(c5.rrule, 'FREQ=WEEKLY;BYDAY=MO');
  assert.equal(c5.startTime, '15:00');
  assert.equal(c5.endTime, '16:00');
  assert.equal(c5.title, '周例会');

  // 6. 每天早上9点站会
  const c6 = parseNaturalLanguageSchedule('每天早上9点站会', ref);
  assert.equal(c6.rrule, 'FREQ=DAILY');
  assert.equal(c6.startTime, '09:00');
  assert.equal(c6.endTime, '10:00');
  assert.equal(c6.title, '站会');

  // 7. 每月15号整理月度台账
  const c7 = parseNaturalLanguageSchedule('每月15号整理月度台账', ref);
  assert.equal(c7.rrule, 'FREQ=MONTHLY;BYMONTHDAY=15');
  assert.equal(c7.startDate, '2027-01-15');
  assert.equal(c7.allDay, true);
  assert.equal(c7.title, '整理月度台账');

  // 8. 每个工作日9:30-10:00售前晨会
  const c8 = parseNaturalLanguageSchedule('每个工作日9:30-10:00售前晨会', ref);
  assert.equal(c8.rrule, 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
  assert.equal(c8.startTime, '09:30');
  assert.equal(c8.endTime, '10:00');
  assert.equal(c8.title, '售前晨会');

  // 9. 12月28日14:00-15:30双活容灾架构对齐
  const c9 = parseNaturalLanguageSchedule('12月28日14:00-15:30双活容灾架构对齐', ref);
  assert.equal(c9.startDate, '2026-12-28');
  assert.equal(c9.startTime, '14:00');
  assert.equal(c9.endTime, '15:30');
  assert.equal(c9.title, '双活容灾架构对齐');

  // 10. 今天晚上8点到9点复盘报价单
  const c10 = parseNaturalLanguageSchedule('今天晚上8点到9点复盘报价单', ref);
  assert.equal(c10.startDate, '2026-12-24');
  assert.equal(c10.startTime, '20:00');
  assert.equal(c10.endTime, '21:00');
  assert.equal(c10.title, '复盘报价单');
});

test('RRULE expansion returns exact occurrence dates in range', () => {
  const dates = expandRRuleInRange(
    'FREQ=WEEKLY;BYDAY=MO,WE',
    '2026-12-21',
    '2026-12-21',
    '2026-12-31'
  );
  assert.deepEqual(dates, ['2026-12-21', '2026-12-23', '2026-12-28', '2026-12-30']);
});

test('Design Tokens match Swiss Modern Industrial + Braun five-signal palette', () => {
  assert.equal(DESIGN_TOKENS.surface.canvas, '#F7F7F5');
  assert.equal(DESIGN_TOKENS.ink.primary, '#18181B');
  assert.equal(DESIGN_TOKENS.signal.orange, '#FF5A00');
  assert.equal(DESIGN_TOKENS.signal.blue, '#0055FF');
  assert.equal(DESIGN_TOKENS.signal.green, '#16A34A');
  assert.equal(DESIGN_TOKENS.signal.amber, '#D97706');
  assert.equal(DESIGN_TOKENS.signal.red, '#DC2626');
});

test('Task Sorting & Grouping (Iron Rule 15): criticalDate = min(due, followUp), overdue first, same-day priority, time & project groups', () => {
  const today = '2026-12-24'; // Thursday; weekEnd = 2026-12-27 (Sunday)
  const tasks = [
    { id: 't_nodate', projectId: null, title: '无日期任务', status: 'todo', priority: '高', dueDate: '', followUpDate: '' },
    { id: 't_later', projectId: 'p2', title: '下月任务', status: 'todo', priority: '中', dueDate: '2027-01-05', followUpDate: '' },
    { id: 't_today_low', projectId: 'p1', title: '今日低优', status: 'todo', priority: '低', dueDate: '2026-12-24', followUpDate: '' },
    { id: 't_today_high', projectId: 'p1', title: '今日高优', status: 'todo', priority: '高', dueDate: '2026-12-30', followUpDate: '2026-12-24' },
    { id: 't_overdue', projectId: 'p2', title: '逾期跟进', status: 'waiting', priority: '中', dueDate: '2026-12-29', followUpDate: '2026-12-22' },
    { id: 't_week', projectId: 'p1', title: '本周任务', status: 'todo', priority: '中', dueDate: '2026-12-26', followUpDate: '' },
  ];

  assert.equal(computeCriticalDate(tasks[4]!), '2026-12-22');
  assert.equal(computeCriticalDate(tasks[3]!), '2026-12-24');

  const sorted = sortTasksByCriticalDate(tasks, today);
  assert.deepEqual(
    sorted.map((t) => t.id),
    ['t_overdue', 't_today_high', 't_today_low', 't_week', 't_later', 't_nodate']
  );

  const byTime = groupTasksByTime(tasks, today);
  assert.deepEqual(byTime.overdue.map((t) => t.id), ['t_overdue']);
  assert.deepEqual(byTime.today.map((t) => t.id), ['t_today_high', 't_today_low']);
  assert.deepEqual(byTime.thisWeek.map((t) => t.id), ['t_week']);
  assert.deepEqual(byTime.later.map((t) => t.id), ['t_later']);
  assert.deepEqual(byTime.unscheduled.map((t) => t.id), ['t_nodate']);

  const byProj = groupTasksByProject(tasks, today, { p1: '医院项目', p2: '银行项目' });
  assert.equal(byProj.length, 3);
  assert.equal(byProj[byProj.length - 1]?.projectId, null);
  assert.equal(byProj[byProj.length - 1]?.projectName, '未关联项目');
});

test('Markdown renderer sanitizes XSS and outputs zero inline style attributes', () => {
  const md = [
    '## 标题二',
    '',
    '点击 [安全链接](https://example.com) 和 [危险链接](javascript:alert(1)) 以及 <script>alert(1)</script>',
    '',
    '- [x] 已完成任务',
    '- [ ] 未完成任务',
    '',
    '| 列A | 列B |',
    '| :--- | ---: |',
    '| 1 | 2 |',
  ].join('\n');

  const html = renderMarkdownToHtml(md);
  assert.match(html, /class="md-h md-h2"/);
  assert.match(html, /https:\/\/example\.com/);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /\bstyle=/i);
  assert.ok(PROJECT_TYPES.length >= 10);
  assert.ok(stagesOfProjectType('技术标书撰写').includes('标书编制'));
});

test('CN holidays 2026 & 2027: statutory holidays, makeup workdays, normal weekdays and weekends', () => {
  // 2026 statutory holidays
  assert.equal(isChinaWorkday('2026-01-01'), false);
  assert.deepEqual(getDayBadge('2026-01-01'), { kind: 'holiday', label: '休', name: '元旦' });
  assert.equal(isChinaWorkday('2026-01-03'), false);
  assert.equal(isChinaWorkday('2026-01-04'), true);
  assert.deepEqual(getDayBadge('2026-01-04'), { kind: 'workday', label: '班', name: '元旦补班' });

  assert.equal(isChinaWorkday('2026-02-14'), true);
  assert.deepEqual(getDayBadge('2026-02-14'), { kind: 'workday', label: '班', name: '春节补班' });
  assert.equal(isChinaWorkday('2026-02-15'), false);
  assert.deepEqual(getDayBadge('2026-02-15'), { kind: 'holiday', label: '休', name: '春节' });
  assert.equal(isChinaWorkday('2026-02-23'), false);
  assert.equal(isChinaWorkday('2026-02-24'), true);
  assert.equal(isChinaWorkday('2026-02-28'), true);
  assert.deepEqual(getDayBadge('2026-02-28'), { kind: 'workday', label: '班', name: '春节补班' });

  assert.equal(isChinaWorkday('2026-04-04'), false);
  assert.deepEqual(getDayBadge('2026-04-06'), { kind: 'holiday', label: '休', name: '清明节' });
  assert.equal(isChinaWorkday('2026-05-01'), false);
  assert.equal(isChinaWorkday('2026-05-05'), false);
  assert.equal(isChinaWorkday('2026-05-09'), true);
  assert.deepEqual(getDayBadge('2026-05-09'), { kind: 'workday', label: '班', name: '劳动节补班' });
  assert.equal(isChinaWorkday('2026-06-19'), false);
  assert.deepEqual(getDayBadge('2026-06-21'), { kind: 'holiday', label: '休', name: '端午节' });
  assert.equal(isChinaWorkday('2026-09-20'), true);
  assert.deepEqual(getDayBadge('2026-09-20'), { kind: 'workday', label: '班', name: '国庆节补班' });
  assert.equal(isChinaWorkday('2026-09-25'), false);
  assert.deepEqual(getDayBadge('2026-09-27'), { kind: 'holiday', label: '休', name: '中秋节' });
  assert.equal(isChinaWorkday('2026-10-01'), false);
  assert.deepEqual(getDayBadge('2026-10-01'), { kind: 'holiday', label: '休', name: '国庆节' });
  assert.equal(isChinaWorkday('2026-10-07'), false);
  assert.equal(isChinaWorkday('2026-10-10'), true);
  assert.deepEqual(getDayBadge('2026-10-10'), { kind: 'workday', label: '班', name: '国庆节补班' });

  // 2027 statutory holidays & makeup workdays
  assert.equal(isChinaWorkday('2027-01-01'), false);
  assert.equal(isChinaWorkday('2027-01-31'), true);
  assert.deepEqual(getDayBadge('2027-01-31'), { kind: 'workday', label: '班', name: '春节补班' });
  assert.equal(isChinaWorkday('2027-02-05'), false);
  assert.deepEqual(getDayBadge('2027-02-05'), { kind: 'holiday', label: '休', name: '春节' });
  assert.equal(isChinaWorkday('2027-02-12'), false);
  assert.equal(isChinaWorkday('2027-02-14'), true);
  assert.deepEqual(getDayBadge('2027-02-14'), { kind: 'workday', label: '班', name: '春节补班' });
  assert.equal(isChinaWorkday('2027-04-03'), false);
  assert.equal(isChinaWorkday('2027-04-05'), false);
  assert.equal(isChinaWorkday('2027-04-25'), true);
  assert.equal(isChinaWorkday('2027-05-01'), false);
  assert.equal(isChinaWorkday('2027-05-08'), true);
  assert.equal(isChinaWorkday('2027-06-09'), false);
  assert.equal(isChinaWorkday('2027-06-12'), true);
  assert.deepEqual(getDayBadge('2027-06-12'), { kind: 'workday', label: '班', name: '端午节补班' });
  assert.equal(isChinaWorkday('2027-09-15'), false);
  assert.equal(isChinaWorkday('2027-09-18'), true);
  assert.deepEqual(getDayBadge('2027-09-18'), { kind: 'workday', label: '班', name: '中秋节补班' });
  assert.equal(isChinaWorkday('2027-09-26'), true);
  assert.equal(isChinaWorkday('2027-10-01'), false);
  assert.deepEqual(getDayBadge('2027-10-01'), { kind: 'holiday', label: '休', name: '国庆节' });
  assert.equal(isChinaWorkday('2027-10-09'), true);
  assert.deepEqual(getDayBadge('2027-10-09'), { kind: 'workday', label: '班', name: '国庆节补班' });

  // Normal weekday / weekend (no badge)
  assert.equal(isChinaWorkday('2026-12-24'), true); // Thursday
  assert.equal(getDayBadge('2026-12-24'), null);
  assert.equal(isChinaWorkday('2026-12-26'), false); // Saturday
  assert.equal(getDayBadge('2026-12-26'), null);
  assert.equal(isChinaWorkday('2026-12-27'), false); // Sunday
  assert.equal(getDayBadge('2026-12-27'), null);

  // Table completeness sanity
  assert.equal(Object.keys(CN_STATUTORY_HOLIDAYS).length, 65);
  assert.equal(Object.keys(CN_MAKEUP_WORKDAYS).length, 14);
  for (const [ymd, name] of Object.entries(CN_STATUTORY_HOLIDAYS)) {
    assert.equal(isChinaWorkday(ymd), false, ymd);
    const badge = getDayBadge(ymd);
    assert.equal(badge?.kind, 'holiday', ymd);
    assert.equal(badge?.label, '休', ymd);
    assert.equal(badge?.name, name, ymd);
  }
  for (const [ymd, name] of Object.entries(CN_MAKEUP_WORKDAYS)) {
    assert.equal(isChinaWorkday(ymd), true, ymd);
    const badge = getDayBadge(ymd);
    assert.equal(badge?.kind, 'workday', ymd);
    assert.equal(badge?.label, '班', ymd);
    assert.equal(badge?.name, name, ymd);
  }
});

test('Holiday overrides extend/correct the built-in calendar and normalize bad payloads', () => {
  const overrides = normalizeHolidayOverrides({
    holidays: { ' 2026-12-24 ': ' 公司假日 ', 'bad-date': 'X', '2026-12-25': '' },
    workdays: { '2026-12-26': '周末加班', '2026-13-40': '非法' },
    ignored: true,
  });
  assert.deepEqual(overrides, {
    holidays: { '2026-12-24': '公司假日' },
    workdays: { '2026-12-26': '周末加班' },
  });
  assert.equal(isChinaWorkday('2026-12-24', overrides), false);
  assert.deepEqual(getDayBadge('2026-12-24', overrides), {
    kind: 'holiday',
    label: '休',
    name: '公司假日',
  });
  assert.equal(isChinaWorkday('2026-12-26', overrides), true);
  assert.deepEqual(getDayBadge('2026-12-26', overrides), {
    kind: 'workday',
    label: '班',
    name: '周末加班',
  });
  // Unoverridden days remain built-in / weekday
  assert.equal(isChinaWorkday('2026-12-25', overrides), true);
  assert.equal(getDayBadge('2026-12-25', overrides), null);

  // Overrides win over built-in statutory holiday / makeup workday
  const flip = {
    holidays: { '2026-10-10': '公司假日' },
    workdays: { '2026-10-01': '临时补班' },
  };
  assert.equal(isChinaWorkday('2026-10-10', flip), false);
  assert.deepEqual(getDayBadge('2026-10-10', flip), {
    kind: 'holiday',
    label: '休',
    name: '公司假日',
  });
  assert.equal(isChinaWorkday('2026-10-01', flip), true);
  assert.deepEqual(getDayBadge('2026-10-01', flip), {
    kind: 'workday',
    label: '班',
    name: '临时补班',
  });

  // Invalid override payloads normalize safely
  assert.deepEqual(normalizeHolidayOverrides(null), {});
  assert.deepEqual(normalizeHolidayOverrides('nope'), {});
  assert.deepEqual(normalizeHolidayOverrides([1, 2]), {});
  assert.deepEqual(normalizeHolidayOverrides({ holidays: [] }), {});
  assert.equal(isChinaWorkday('not-a-date'), false);
  assert.equal(getDayBadge('not-a-date'), null);
});

test('Work schedule preferences: defaults, validation, slots, working hours and lunch range', () => {
  assert.deepEqual(DEFAULT_WORK_SCHEDULE, {
    workStart: '09:00',
    workEnd: '18:00',
    lunchEnabled: true,
    lunchStart: '12:00',
    lunchEnd: '13:30',
  });
  assert.equal(Object.isFrozen(DEFAULT_WORK_SCHEDULE), true);

  assert.deepEqual(normalizeWorkSchedulePrefs(null), { ...DEFAULT_WORK_SCHEDULE });
  assert.deepEqual(normalizeWorkSchedulePrefs({}), { ...DEFAULT_WORK_SCHEDULE });

  const custom = normalizeWorkSchedulePrefs({
    workStart: '8:30',
    workEnd: '17:30',
    lunchEnabled: false,
    lunchStart: '11:30',
    lunchEnd: '12:30',
  });
  assert.deepEqual(custom, {
    workStart: '08:30',
    workEnd: '17:30',
    lunchEnabled: false,
    lunchStart: '11:30',
    lunchEnd: '12:30',
  });

  // Invalid fields fall back to defaults
  const invalid = normalizeWorkSchedulePrefs({
    workStart: '25:00',
    workEnd: 'abc',
    lunchEnabled: 'yes',
    lunchStart: '12:60',
    lunchEnd: '',
  });
  assert.deepEqual(invalid, { ...DEFAULT_WORK_SCHEDULE });

  // Inverted windows fall back safely to defaults
  const inverted = normalizeWorkSchedulePrefs({
    workStart: '18:00',
    workEnd: '09:00',
    lunchEnabled: true,
    lunchStart: '13:30',
    lunchEnd: '12:00',
  });
  assert.deepEqual(inverted, { ...DEFAULT_WORK_SCHEDULE });

  // Partial valid values merge with defaults
  const partial = normalizeWorkSchedulePrefs({ workEnd: '19:00', lunchStart: '12:15' });
  assert.deepEqual(partial, {
    workStart: '09:00',
    workEnd: '19:00',
    lunchEnabled: true,
    lunchStart: '12:15',
    lunchEnd: '13:30',
  });

  assert.equal(timeToMinutesShared('09:00'), 540);
  assert.equal(timeToMinutesShared('18:30'), 1110);
  assert.equal(timeToMinutesShared('23:59'), 1439);
  assert.equal(timeToMinutesShared('bad'), -1);
  assert.equal(timeToMinutesShared('24:00'), -1);

  assert.equal(slotFromTime('00:00'), 0);
  assert.equal(slotFromTime('09:00'), 36);
  assert.equal(slotFromTime('12:00'), 48);
  assert.equal(slotFromTime('18:00'), 72);
  assert.equal(slotFromTime('23:45'), 95);
  assert.equal(slotFromTime('23:59'), 96);
  assert.equal(slotFromTime('bad'), 0);

  assert.equal(isHourWorking(8, DEFAULT_WORK_SCHEDULE), false);
  assert.equal(isHourWorking(9, DEFAULT_WORK_SCHEDULE), true);
  assert.equal(isHourWorking(12, DEFAULT_WORK_SCHEDULE), true);
  assert.equal(isHourWorking(17, DEFAULT_WORK_SCHEDULE), true);
  assert.equal(isHourWorking(18, DEFAULT_WORK_SCHEDULE), false);
  assert.equal(isHourWorking(23, DEFAULT_WORK_SCHEDULE), false);
  assert.equal(isHourWorking(8, custom), true); // 08:30 start overlaps the 08:00-09:00 hour
  assert.equal(isHourWorking(17, custom), true);
  assert.equal(isHourWorking(18, custom), false);

  assert.deepEqual(getLunchSlotRange(DEFAULT_WORK_SCHEDULE), { startSlot: 48, spanSlots: 6 });
  assert.equal(getLunchSlotRange({ ...DEFAULT_WORK_SCHEDULE, lunchEnabled: false }), null);
  assert.deepEqual(
    getLunchSlotRange({ ...DEFAULT_WORK_SCHEDULE, lunchStart: '11:45', lunchEnd: '12:15' }),
    { startSlot: 47, spanSlots: 2 }
  );
  assert.deepEqual(
    getLunchSlotRange({ ...DEFAULT_WORK_SCHEDULE, lunchStart: '12:05', lunchEnd: '13:20' }),
    { startSlot: 48, spanSlots: 6 }
  );
});

test('Patrol preferences: defaults, validation and safe fallbacks', () => {
  assert.deepEqual(DEFAULT_PATROL_PREFS, {
    morningEnabled: true,
    morningTime: '09:00',
    eodEnabled: true,
    eodTime: '17:45',
  });
  assert.equal(Object.isFrozen(DEFAULT_PATROL_PREFS), true);

  assert.deepEqual(normalizePatrolPrefs(null), { ...DEFAULT_PATROL_PREFS });
  assert.deepEqual(normalizePatrolPrefs(undefined), { ...DEFAULT_PATROL_PREFS });
  assert.deepEqual(normalizePatrolPrefs({}), { ...DEFAULT_PATROL_PREFS });
  assert.deepEqual(normalizePatrolPrefs('nope'), { ...DEFAULT_PATROL_PREFS });
  assert.deepEqual(normalizePatrolPrefs([1, 2]), { ...DEFAULT_PATROL_PREFS });

  assert.deepEqual(
    normalizePatrolPrefs({
      morningEnabled: false,
      morningTime: '8:05',
      eodEnabled: true,
      eodTime: '18:30',
    }),
    {
      morningEnabled: false,
      morningTime: '08:05',
      eodEnabled: true,
      eodTime: '18:30',
    }
  );

  // Invalid fields fall back to defaults while valid booleans/fields are preserved
  assert.deepEqual(
    normalizePatrolPrefs({
      morningEnabled: 'yes',
      morningTime: '25:00',
      eodEnabled: false,
      eodTime: '24:00',
    }),
    {
      morningEnabled: true,
      morningTime: '09:00',
      eodEnabled: false,
      eodTime: '17:45',
    }
  );
  assert.deepEqual(
    normalizePatrolPrefs({ morningTime: 'abc', eodTime: '9:5' }),
    { ...DEFAULT_PATROL_PREFS }
  );
  assert.deepEqual(normalizePatrolPrefs({ morningTime: '7:30', eodTime: '17:00' }), {
    morningEnabled: true,
    morningTime: '07:30',
    eodEnabled: true,
    eodTime: '17:00',
  });
});

test('Catalog: emoji-free flows, legacy aliases, and stage template CRUD resolution', () => {
  const types = Object.keys(WORKFLOW_FLOWS);
  assert.equal(types.length, 11);
  for (const type of types) {
    assert.equal(type.includes('💬'), false, type);
    assert.equal(type.includes('💅'), false, type);
    assert.doesNotMatch(type, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, type);
  }
  assert.ok(types.includes('AI功能请求'));
  assert.ok(types.includes('文档润色'));
  assert.equal(types.includes('💬 AI功能请求'), false);
  assert.equal(types.includes('💅 润色'), false);
  assert.deepEqual([...stagesOfProjectType('AI功能请求')], ['需求确认', '功能实现', '部署验证', '交付']);
  assert.deepEqual([...stagesOfProjectType('文档润色')], ['接收原稿', '润色', '交稿']);
  assert.deepEqual([...stagesOfProjectType('通用项目')], ['需求调研', '方案编制', '执行推进', '验收交付']);
  assert.deepEqual([...stagesOfProjectType(null)], ['需求调研', '方案编制', '执行推进', '验收交付']);

  // Legacy aliases preserve historical projects
  assert.equal(LEGACY_TYPE_ALIASES['💬 AI功能请求'], 'AI功能请求');
  assert.equal(LEGACY_TYPE_ALIASES['💅 润色'], '文档润色');
  assert.equal(LEGACY_TYPE_ALIASES['润色'], '文档润色');
  assert.equal(normalizeProjectTypeName('💬 AI功能请求'), 'AI功能请求');
  assert.equal(normalizeProjectTypeName('💅 润色'), '文档润色');
  assert.equal(normalizeProjectTypeName(' 润色 '), '文档润色');
  assert.equal(normalizeProjectTypeName(' 自定义类型 '), '自定义类型');
  assert.equal(normalizeProjectTypeName(''), '通用项目');
  assert.equal(normalizeProjectTypeName(undefined), '通用项目');
  assert.equal(normalizeProjectTypeName(null), '通用项目');
  assert.deepEqual(
    [...stagesOfProjectType('💬 AI功能请求')],
    ['需求确认', '功能实现', '部署验证', '交付']
  );
  assert.deepEqual([...stagesOfProjectType('💅 润色')], ['接收原稿', '润色', '交稿']);
  assert.deepEqual([...stagesOfProjectType('润色')], ['接收原稿', '润色', '交稿']);

  // Default templates
  const defaults = getDefaultStageTemplateEntries();
  assert.equal(defaults.length, 11);
  assert.deepEqual(
    defaults.map((e) => e.name),
    types
  );
  assert.ok(defaults.every((e) => e.builtinKey === e.name));
  assert.equal(isTemplateModifiedFromDefault(defaults[0]!), false);
  assert.equal(isTemplateModifiedFromDefault({ name: '自定义', stages: ['A'] }), false);
  assert.equal(
    isTemplateModifiedFromDefault({
      name: '需求管理',
      stages: ['需求确认', '功能实现', '部署验证', '交付'],
      builtinKey: 'AI功能请求',
    }),
    true
  );
  assert.equal(
    isTemplateModifiedFromDefault({ name: '总结', stages: ['阶段1'], builtinKey: '总结' }),
    true
  );
  assert.equal(
    isTemplateModifiedFromDefault({
      name: '总结',
      stages: [...WORKFLOW_FLOWS['总结']!],
      builtinKey: '总结',
    }),
    false
  );

  // Normalize `{ items: [...] }` form: trim, dedupe, legacy aliases, invalid handling
  const normalizedFromItems = normalizeStageTemplatesSetting({
    items: [
      { name: ' 自定义模板 ', stages: [' 收集 ', '整理', '收集', '', '   ', 42] },
      { name: '💬 AI功能请求', stages: ['需求确认', '交付'] },
      { name: '商务标书撰写', stages: [] },
      { name: '', stages: ['仅阶段'] },
      { name: '重复名', stages: ['甲'] },
      { name: '重复名', stages: ['乙'] },
    ],
  });
  assert.deepEqual(normalizedFromItems.items, [
    { name: '自定义模板', stages: ['收集', '整理'] },
    { name: 'AI功能请求', stages: ['需求确认', '交付'], builtinKey: 'AI功能请求' },
    {
      name: '商务标书撰写',
      stages: ['资格材料', '报价准备', '标书编制', '投标', '评标跟进', '结果'],
      builtinKey: '商务标书撰写',
    },
    { name: '重复名', stages: ['甲'] },
  ]);

  // Normalize plain Record<string, string[]> form
  const normalizedFromRecord = normalizeStageTemplatesSetting({
    自定义A: [' 第一步 ', '第二步', '第一步'],
    通用项目: ['需求调研', '执行推进'],
    空模板: [],
    坏数据: 'not-array',
  });
  assert.deepEqual(normalizedFromRecord.items, [
    { name: '自定义A', stages: ['第一步', '第二步'] },
    { name: '通用项目', stages: ['需求调研', '执行推进'], builtinKey: '通用项目' },
  ]);
  assert.deepEqual(normalizeStageTemplatesSetting({ '💅 润色': ['接收原稿', '精修', '交稿'] }), {
    items: [{ name: '文档润色', stages: ['接收原稿', '精修', '交稿'], builtinKey: '文档润色' }],
  });
  assert.deepEqual(normalizeStageTemplatesSetting(null), { items: [] });
  assert.deepEqual(normalizeStageTemplatesSetting([]), { items: [] });
  assert.deepEqual(normalizeStageTemplatesSetting({ items: 'bad' }), { items: [] });
  assert.deepEqual(normalizeStageTemplatesSetting('not-json'), { items: [] });

  // Empty/null settings resolve to defaults
  assert.deepEqual(resolveStageTemplateEntries(undefined), getDefaultStageTemplateEntries());
  assert.deepEqual(resolveStageTemplateEntries(null), getDefaultStageTemplateEntries());
  assert.deepEqual(resolveStageTemplateEntries({ items: [] }), getDefaultStageTemplateEntries());
  assert.deepEqual(getProjectTypes(undefined), [...PROJECT_TYPES]);
  assert.deepEqual(getProjectTypes({}), [...PROJECT_TYPES]);
  assert.deepEqual(Object.keys(resolveEffectiveFlows(undefined)), [...PROJECT_TYPES]);

  // Custom templates are honored directly, while 通用项目 is always guaranteed
  const customSetting = {
    items: [
      { name: '我的模板', stages: ['阶段一', '阶段二'] },
      { name: '需求管理', builtinKey: 'AI功能请求', stages: ['澄清', '启动', '验收'] },
    ],
  };
  const resolved = resolveStageTemplateEntries(customSetting);
  assert.deepEqual(
    resolved.map((e) => e.name),
    ['我的模板', '需求管理', '通用项目']
  );
  assert.deepEqual(resolved[2], {
    name: '通用项目',
    stages: ['需求调研', '方案编制', '执行推进', '验收交付'],
    builtinKey: '通用项目',
  });
  assert.deepEqual(getProjectTypes(customSetting), ['我的模板', '需求管理', '通用项目']);
  assert.deepEqual(Object.keys(resolveEffectiveFlows(customSetting)), [
    '我的模板',
    '需求管理',
    '通用项目',
  ]);
  assert.deepEqual(resolveEffectiveFlows(customSetting)['我的模板'], ['阶段一', '阶段二']);

  // Custom template stage lookup
  assert.deepEqual([...stagesOfProjectType('我的模板', customSetting)], ['阶段一', '阶段二']);
  // Renamed builtin: new name works and legacy/builtin key still resolves to renamed stages
  assert.deepEqual([...stagesOfProjectType('需求管理', customSetting)], ['澄清', '启动', '验收']);
  assert.deepEqual([...stagesOfProjectType('AI功能请求', customSetting)], ['澄清', '启动', '验收']);
  assert.deepEqual([...stagesOfProjectType('💬 AI功能请求', customSetting)], ['澄清', '启动', '验收']);
  // Deleted builtin falls back to WORKFLOW_FLOWS
  assert.deepEqual(
    [...stagesOfProjectType('技术标书撰写', customSetting)],
    [...WORKFLOW_FLOWS['技术标书撰写']!]
  );
  // Unknown type falls back to 通用项目 default stages
  assert.deepEqual([...stagesOfProjectType('不存在的类型', customSetting)], [
    '需求调研',
    '方案编制',
    '执行推进',
    '验收交付',
  ]);

  // Renaming a builtin in a full default list reflects in getProjectTypes and lookups
  const renamedSetting = {
    items: getDefaultStageTemplateEntries().map((entry) =>
      entry.builtinKey === '文档润色'
        ? { ...entry, name: '润色服务', stages: ['接收原稿', '精修', '交稿'] }
        : entry
    ),
  };
  assert.equal(getProjectTypes(renamedSetting).includes('润色服务'), true);
  assert.equal(getProjectTypes(renamedSetting).includes('文档润色'), false);
  assert.deepEqual([...stagesOfProjectType('润色服务', renamedSetting)], ['接收原稿', '精修', '交稿']);
  assert.deepEqual([...stagesOfProjectType('文档润色', renamedSetting)], ['接收原稿', '精修', '交稿']);
  assert.deepEqual([...stagesOfProjectType('💅 润色', renamedSetting)], ['接收原稿', '精修', '交稿']);
  const modifiedEntry = resolveStageTemplateEntries(renamedSetting).find(
    (e) => e.builtinKey === '文档润色'
  );
  assert.equal(isTemplateModifiedFromDefault(modifiedEntry!), true);
  const untouchedEntry = resolveStageTemplateEntries(renamedSetting).find(
    (e) => e.builtinKey === '总结'
  );
  assert.equal(isTemplateModifiedFromDefault(untouchedEntry!), false);
});

type TimelineTestItem = {
  id: string;
  kind: 'event' | 'task_block';
  startTime: string;
  endTime: string;
  allDay: boolean;
};

test('Timeline layout: Week view (2 lanes) keeps all-day task + 1 timed item visible and clusters overflow with all 4 items', () => {
  const items: TimelineTestItem[] = [
    { id: 'allday-1', kind: 'task_block', startTime: '', endTime: '', allDay: true },
    { id: 'timed-1', kind: 'event', startTime: '10:00', endTime: '11:00', allDay: false },
    { id: 'timed-2', kind: 'event', startTime: '10:00', endTime: '11:00', allDay: false },
    { id: 'timed-3', kind: 'task_block', startTime: '10:00', endTime: '11:00', allDay: false },
  ];
  const res = layoutDayTimelineItems(items, { maxVisibleLanes: 2, maxAllDayTaskLanes: 1 });

  assert.equal(res.visible.length, 2);
  const allday = res.visible.filter((e) => e.isAllDayTask);
  assert.equal(allday.length, 1);
  assert.equal(allday[0]!.item.id, 'allday-1');
  assert.equal(allday[0]!.startSlot, 0);
  assert.equal(allday[0]!.endSlot, 96);
  assert.equal(allday[0]!.spanSlots, 96);
  assert.equal(allday[0]!.lane, 0);
  assert.equal(allday[0]!.laneCount, 2);

  const timed = res.visible.filter((e) => !e.isAllDayTask);
  assert.equal(timed.length, 1);
  assert.equal(timed[0]!.item.id, 'timed-1');
  assert.equal(timed[0]!.lane, 1);
  assert.equal(timed[0]!.laneCount, 2);
  assert.equal(timed[0]!.startSlot, 40);
  assert.equal(timed[0]!.endSlot, 44);

  assert.equal(res.overflowAllDayTasks.length, 0);
  assert.equal(res.overflowClusters.length, 1);
  const cluster = res.overflowClusters[0]!;
  assert.equal(cluster.startSlot, 40);
  assert.equal(cluster.endSlot, 44);
  assert.equal(cluster.overflowCount, 2);
  assert.deepEqual(cluster.overflowItems.map((it) => it.id), ['timed-2', 'timed-3']);
  assert.equal(cluster.allItems.length, 4);
  assert.deepEqual(cluster.allItems.map((it) => it.id), [
    'allday-1',
    'timed-1',
    'timed-2',
    'timed-3',
  ]);
});

test('Timeline layout: Day view (4 lanes) gives 4 concurrent tasks equal-width lanes and overflows the 5th', () => {
  const makeItems = (ids: string[]): TimelineTestItem[] =>
    ids.map((id) => ({
      id,
      kind: 'event',
      startTime: '10:00',
      endTime: '11:00',
      allDay: false,
    }));

  const res4 = layoutDayTimelineItems(makeItems(['a', 'b', 'c', 'd']), {
    maxVisibleLanes: 4,
  });
  assert.equal(res4.visible.length, 4);
  assert.equal(res4.overflowClusters.length, 0);
  assert.deepEqual(res4.visible.map((e) => e.lane), [0, 1, 2, 3]);
  assert.deepEqual(res4.visible.map((e) => e.laneCount), [4, 4, 4, 4]);
  assert.deepEqual(
    res4.visible.map((e) => `lane-${e.lane}-of-${e.laneCount}`),
    ['lane-0-of-4', 'lane-1-of-4', 'lane-2-of-4', 'lane-3-of-4']
  );

  const res5 = layoutDayTimelineItems(makeItems(['a', 'b', 'c', 'd', 'e']), {
    maxVisibleLanes: 4,
  });
  assert.equal(res5.visible.length, 4);
  assert.deepEqual(res5.visible.map((e) => e.lane), [0, 1, 2, 3]);
  assert.deepEqual(res5.visible.map((e) => e.laneCount), [4, 4, 4, 4]);
  assert.equal(res5.overflowClusters.length, 1);
  assert.equal(res5.overflowClusters[0]!.overflowCount, 1);
  assert.deepEqual(res5.overflowClusters[0]!.overflowItems.map((it) => it.id), ['e']);
  assert.equal(res5.overflowClusters[0]!.allItems.length, 5);
  assert.deepEqual(res5.overflowClusters[0]!.allItems.map((it) => it.id), [
    'a',
    'b',
    'c',
    'd',
    'e',
  ]);
});

test('Timeline layout: all-day task quota protection keeps 1 all-day task in lane 0 and overflows extras', () => {
  const items: TimelineTestItem[] = [
    { id: 'ad-1', kind: 'task_block', startTime: '', endTime: '', allDay: true },
    { id: 'ad-2', kind: 'task_block', startTime: '', endTime: '', allDay: true },
    { id: 'ad-3', kind: 'task_block', startTime: '', endTime: '', allDay: true },
    { id: 'timed-1', kind: 'event', startTime: '10:00', endTime: '11:00', allDay: false },
  ];
  const res = layoutDayTimelineItems(items, { maxVisibleLanes: 2, maxAllDayTaskLanes: 1 });

  assert.equal(res.visible.length, 2);
  const allday = res.visible.filter((e) => e.isAllDayTask);
  assert.equal(allday.length, 1);
  assert.equal(allday[0]!.item.id, 'ad-1');
  assert.equal(allday[0]!.lane, 0);
  assert.equal(allday[0]!.laneCount, 2);

  const timed = res.visible.filter((e) => !e.isAllDayTask);
  assert.equal(timed.length, 1);
  assert.equal(timed[0]!.item.id, 'timed-1');
  assert.equal(timed[0]!.lane, 1);
  assert.equal(timed[0]!.laneCount, 2);

  assert.deepEqual(res.overflowAllDayTasks.map((it) => it.id), ['ad-2', 'ad-3']);
  assert.equal(res.overflowClusters.length, 0);
});

test('Timeline layout: overlapping overflow entries merge into one cluster and all-day events are ignored', () => {
  const items: TimelineTestItem[] = [
    { id: 'allday-event', kind: 'event', startTime: '', endTime: '', allDay: true },
    { id: 't1', kind: 'event', startTime: '10:00', endTime: '10:30', allDay: false },
    { id: 't2', kind: 'event', startTime: '10:15', endTime: '10:45', allDay: false },
    { id: 't3', kind: 'event', startTime: '10:15', endTime: '10:45', allDay: false },
  ];
  const res = layoutDayTimelineItems(items, { maxVisibleLanes: 1, maxAllDayTaskLanes: 1 });

  assert.equal(res.visible.length, 1);
  assert.equal(res.visible[0]!.item.id, 't1');
  assert.equal(res.overflowClusters.length, 1);
  const cluster = res.overflowClusters[0]!;
  assert.equal(cluster.startSlot, 41);
  assert.equal(cluster.endSlot, 43);
  assert.equal(cluster.overflowCount, 2);
  assert.deepEqual(cluster.overflowItems.map((it) => it.id), ['t2', 't3']);
  assert.deepEqual(cluster.allItems.map((it) => it.id), ['t1', 't2', 't3']);
});
