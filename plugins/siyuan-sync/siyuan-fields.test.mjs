import test from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode, merge } from './siyuan-fields.mjs';

function roundtrip(kind, row) {
  const text = encode(kind, row);
  const decoded = decode(kind, text, row);
  assert.deepEqual(decoded, row);
  return text;
}

const baseProject = {
  id: 'p_1', num: 7, name: '某客户售前方案', client: '某客户', owner: '张三',
  type: '技术标书撰写', stage: '标书编制', priority: '高', risk: '中', status: 'active',
  due: '2026-12-30', bidDue: '2026-12-20', waitingFor: '客户确认', followUp: '2026-12-22',
  progress: '已完成初稿', nextStep: '补充技术参数', waiting: true,
  createdAt: '2026-12-01T01:02:03.000Z', updatedAt: '2026-12-18T01:02:03.000Z',
  siyuanBlockID: 'blk-1', siyuanDocID: 'doc-1', legacyStage: '旧阶段',
};

const baseTask = {
  id: 't_1', projectId: 'p_1', title: '准备技术方案初稿', module: '技术',
  priority: '高', status: 'doing', due: '2026-12-25', followUp: '2026-12-22',
  waiting: false, waitingFor: '', scheduledDate: '2026-12-19', scheduledStart: '09:00',
  scheduledEnd: '10:30', delayReason: '等待客户反馈',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
  completedAt: '',
};

const baseNote = {
  id: 'n_1', text: '客户提到预算与交付节点', projectId: 'p_1', category: '客户沟通',
  createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
};

const baseEvent = {
  id: 'ev_1', title: '客户方案评审会', date: '2026-12-19', start: '10:00', end: '11:00',
  projectId: 'p_1', note: '线上会议', createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
};

const baseInbox = {
  id: 'ibx_1', type: 'create_task', kind: 'create_task', suggestionType: 'create_task',
  title: '准备方案', summary: '摘要', text: '摘要', status: 'confirmed', editable: true,
  payload: { projectId: 'p_1', title: '准备方案', priority: '高', waiting: true },
  scopeProjectId: 'p_1', targetProjectId: 'p_1', crossProject: false, requiresCrossProject: false,
  source: { kind: 'chat', label: '对话', projectId: 'p_1', messageId: 9 },
  version: 2, createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:01.000Z',
  edited: true, editedAt: '2026-12-18T00:00:02.000Z', action: 'confirm', result: { status: 'confirmed' },
};

const baseSettings = {
  nextProjectNumber: 8, legacyRevision: 447, eodTime: '17:30',
  lastEod: { date: '2026-12-18', at: '2026-12-18T09:30:00.000Z' },
  focus: { '2026-12-18': { items: [{ taskId: 't_1', locked: true }] } },
  templates: { '技术标书撰写': ['投标确认', '材料准备'] },
  reviews: [
    { id: 'rv_1', type: 'weekly', period: 'weekly:2026-12-14', content: '本周完成：\n- 初稿\n- 评审', updatedAt: '2026-12-18T08:00:00.000Z' },
    { id: 'rv_2', type: 'monthly', period: 'monthly:2026-12', content: '月度草稿', updatedAt: '2026-12-18T08:10:00.000Z' },
  ],
  permissions: { scope: ['projects', 'tasks'], readOnly: false },
  scope: ['p_1'],
  integrations: { siyuan: { notebookId: 'nb-1' } },
};

test('encode is single-line Chinese key=value text without code fences', () => {
  const text = encode('projects', baseProject);
  assert.equal(text.includes('```'), false);
  for (const line of text.split('\n')) {
    assert.match(line, /^[^=]+（?[^=]*）? = /);
    assert.match(line, /[\u4e00-\u9fff]/);
  }
  assert.match(text, /项目名称 = 某客户售前方案/);
  assert.match(text, /状态 = 推进中/);
  assert.match(text, /当前阶段 = 标书编制/);
  assert.match(text, /截止日期 = 2026-12-30/);
  assert.match(text, /等待反馈 = 是/);
});

test('roundtrip all kinds with deep equality', () => {
  roundtrip('projects', baseProject);
  roundtrip('tasks', baseTask);
  roundtrip('notes', baseNote);
  roundtrip('events', baseEvent);
  roundtrip('inbox', baseInbox);
  roundtrip('settings', baseSettings);
});

test('roundtrip preserves missing keys, empty values, null, legacy aliases and escaped strings', () => {
  const legacyTask = {
    id: 't_legacy', title: '旧任务\n第二行\t含\\反斜杠', pid: 'p_old', prio: 1, priority: '低',
    done: true, doneAt: '2026-12-01T00:00:00.000Z', status: 'todo', dueDate: '2026-11-30',
    followUpDate: null, waitingOn: '客户', rolls: 2, carried: false, siyuanTaskBlockID: 'blk-old',
    completedAt: null, unknownExtra: { nested: [1, '二', { three: true }] },
  };
  const text = roundtrip('tasks', legacyTask);
  assert.match(text, /旧优先级编号（只读） = 1/);
  assert.match(text, /优先级 = 低/);
  assert.match(text, /旧完成标记（只读） = 是/);
  assert.equal(text.includes('\n第二行'), false);
  assert.match(text, /任务标题 = 旧任务\\n第二行\\t含\\\\反斜杠/);
  assert.match(text, /其他未识别字段（只读）/);

  // absent optional keys and present empty string / null are different
  const sparseNote = { id: 'n_sparse', text: '', tags: [] };
  // text is required, so empty text must fail
  assert.throws(() => decode('notes', encode('notes', sparseNote), sparseNote), /内容不能为空/);

  const sparseEvent = { id: 'ev_sparse', title: '日程', date: '2026-12-19', start: '', end: null, unknownNull: null };
  const sparseText = roundtrip('events', sparseEvent);
  assert.match(sparseText, /开始时间 = /);
  assert.match(sparseText, /结束时间 = ∅空值/);
  assert.match(sparseText, /备注 = ∅未填写/);

  const weirdStrings = {
    id: 'p_weird', name: '∅未填写', type: '技术标书撰写', stage: '', priority: '中', risk: '低',
    status: 'active', progress: 'line1\r\nline2\ntab\tend','createdAt': '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z', waiting: null,
  };
  const weirdText = roundtrip('projects', weirdStrings);
  assert.match(weirdText, /项目名称 = \\∅未填写/);
  assert.match(weirdText, /进展描述 = line1\\r\\nline2\\n/);
});

test('absent optional fields can be filled in without forcing other missing fields', () => {
  const sparseTask = { id: 't_sparse', title: '仅有标题', projectId: 'p_1' };
  let text = encode('tasks', sparseTask);
  assert.match(text, /截止日期 = ∅未填写/);
  assert.match(text, /跟进日期 = ∅未填写/);
  assert.match(text, /等待中 = ∅未填写/);
  assert.match(text, /优先级 = ∅未填写/);
  assert.equal(decode('tasks', text, sparseTask).due, undefined);

  text = text
    .replace('截止日期 = ∅未填写', '截止日期 = 2026-12-31')
    .replace('等待中 = ∅未填写', '等待中 = 是')
    .replace('等待对象 = ∅未填写', '等待对象 = 客户反馈');
  const filled = decode('tasks', text, sparseTask);
  assert.equal(filled.due, '2026-12-31');
  assert.equal(filled.waiting, true);
  assert.equal(filled.waitingFor, '客户反馈');
  assert.equal(Object.hasOwn(filled, 'done'), false);
  assert.equal(Object.hasOwn(filled, 'prio'), false);
  assert.equal(Object.hasOwn(filled, 'followUp'), false);
});

test('decode rejects malformed, incomplete, duplicated, unknown and readonly-modified text', () => {
  const text = encode('projects', baseProject);
  assert.throws(() => decode('projects', text.replace('项目名称 = 某客户售前方案\n', ''), baseProject), /缺少字段/);
  assert.throws(() => decode('projects', `${text}\n项目名称 = 重复`, baseProject), /重复字段/);
  assert.throws(() => decode('projects', text.replace('客户 = 某客户', '不存在字段 = 值'), baseProject), /未知或不应出现/);
  assert.throws(() => decode('projects', text.replace('项目ID（只读） = p_1', '项目ID（只读） = p_2'), baseProject), /只读字段不可修改/);
  assert.throws(() => decode('projects', text.replace('项目编号（只读） = 7', '项目编号（只读） = 8'), baseProject), /只读字段不可修改/);
  assert.throws(() => decode('projects', text.replace('创建时间（只读） = 2026-12-01T01:02:03.000Z', '创建时间（只读） = 2026-12-01T01:02:04.000Z'), baseProject), /只读字段不可修改/);
  assert.throws(() => decode('projects', '```\n' + text + '\n```', baseProject), /未知|缺少/);
  assert.throws(() => decode('bogus', text, baseProject), /不支持/);

  const taskText = encode('tasks', { ...baseTask, done: false, prio: 1, dueDate: '2026-12-01' });
  assert.throws(() => decode('tasks', taskText.replace('旧完成标记（只读） = 否', '旧完成标记（只读） = 是'), { ...baseTask, done: false, prio: 1, dueDate: '2026-12-01' }), /只读字段不可修改/);
  assert.throws(() => decode('tasks', taskText.replace('旧优先级编号（只读） = 1', '旧优先级编号（只读） = 2'), { ...baseTask, done: false, prio: 1, dueDate: '2026-12-01' }), /只读字段不可修改/);
  assert.throws(() => decode('tasks', taskText.replace('所属项目ID（只读） = p_1', '所属项目ID（只读） = p_2'), { ...baseTask, done: false, prio: 1, dueDate: '2026-12-01' }), /只读字段不可修改/);

  const taskWithUnknown = { ...baseTask, customUnknown: { a: 1 } };
  const unknownText = encode('tasks', taskWithUnknown);
  assert.throws(() => decode('tasks', unknownText.replace('{"a":1}', '{"a":2}'), taskWithUnknown), /未识别只读字段不可修改/);
});

test('decode validates required fields, enums, dates, times, stages and types', () => {
  const p = encode('projects', baseProject);
  assert.throws(() => decode('projects', p.replace('项目名称 = 某客户售前方案', '项目名称 = '), baseProject), /项目名称不能为空/);
  assert.throws(() => decode('projects', p.replace('项目类型 = 技术标书撰写', '项目类型 = 不存在类型'), baseProject), /项目类型/);
  assert.throws(() => decode('projects', p.replace('当前阶段 = 标书编制', '当前阶段 = 资格材料'), baseProject), /不属于项目类型/);
  assert.throws(() => decode('projects', p.replace('状态 = 推进中', '状态 = 乱写'), baseProject), /状态/);
  assert.throws(() => decode('projects', p.replace('截止日期 = 2026-12-30', '截止日期 = 2026-02-30'), baseProject), /日期不合法/);
  assert.throws(() => decode('projects', p.replace('项目名称 = 某客户售前方案\n', ''), baseProject), /缺少/);

  const t = encode('tasks', baseTask);
  assert.throws(() => decode('tasks', t.replace('任务标题 = 准备技术方案初稿', '任务标题 = '), baseTask), /任务标题不能为空/);
  assert.throws(() => decode('tasks', t.replace('状态 = 进行中', '状态 = 未知'), baseTask), /状态/);
  assert.throws(() => decode('tasks', t.replace('优先级 = 高', '优先级 = 最高'), baseTask), /优先级/);
  assert.throws(() => decode('tasks', t.replace('安排开始时间 = 09:00', '安排开始时间 = 25:00'), baseTask), /时间不合法/);
  assert.throws(() => decode('tasks', t.replace('安排结束时间 = 10:30', '安排结束时间 = 08:00'), baseTask), /晚于开始时间/);
  assert.throws(() => decode('tasks', t.replace('安排日期 = 2026-12-19', '安排日期 = '), baseTask), /安排日期/);

  const n = encode('notes', baseNote);
  assert.throws(() => decode('notes', n.replace('内容 = 客户提到预算与交付节点', '内容 = '), baseNote), /内容不能为空/);
  assert.throws(() => decode('notes', n.replace('类型 = 客户沟通', '类型 = 未知类型'), baseNote), /类型/);
  assert.throws(() => decode('notes', n.replace('关联项目ID（只读） = p_1', '关联项目ID（只读） = p_2'), baseNote), /只读字段/);

  const e = encode('events', baseEvent);
  assert.throws(() => decode('events', e.replace('标题 = 客户方案评审会', '标题 = '), baseEvent), /标题不能为空/);
  assert.throws(() => decode('events', e.replace('日期 = 2026-12-19', '日期 = 2026-13-01'), baseEvent), /日期不合法/);
  assert.throws(() => decode('events', e.replace('日期 = 2026-12-19', '日期 = '), baseEvent), /日期不能为空/);
  assert.throws(() => decode('events', e.replace('结束时间 = 11:00', '结束时间 = 09:00'), baseEvent), /晚于开始时间/);
  assert.throws(() => decode('events', e.replace('开始时间 = 10:00', '开始时间 = '), baseEvent), /必须设置开始时间/);
});

test('inbox fields are Chinese-labelled and read-only', () => {
  const text = encode('inbox', baseInbox);
  assert.match(text, /收件ID（只读） = ibx_1/);
  assert.match(text, /状态（只读） = 已确认/);
  assert.match(text, /建议类型（只读） = 创建任务/);
  assert.match(text, /建议内容（只读） = \{/);
  assert.equal(roundtrip('inbox', baseInbox), text);
  assert.throws(() => decode('inbox', text.replace('标题（只读） = 准备方案', '标题（只读） = 修改'), baseInbox), /只读字段不可修改/);
  assert.throws(() => decode('inbox', text.replace('状态（只读） = 已确认', '状态（只读） = 待确认'), baseInbox), /只读字段不可修改/);
  assert.throws(() => decode('inbox', text.replace('{"projectId":"p_1"', '{"projectId":"p_2"'), baseInbox), /未识别|只读字段不可修改/);
});

test('settings allow editing review text only and keep permissions/templates/history readonly', () => {
  const text = encode('settings', baseSettings);
  assert.match(text, /复盘记录（文字内容可编辑） = \[/);
  assert.match(text, /阶段模板设置（只读） = \{/);
  assert.match(text, /权限范围（只读） = \{/);
  assert.match(text, /下班提醒时间 = 17:30/);
  assert.equal(roundtrip('settings', baseSettings), text);

  const editedText = text.replace('本周完成：\\n- 初稿\\n- 评审', '本周完成：\\n- 二稿\\n- 评审与确认');
  const edited = decode('settings', editedText, baseSettings);
  assert.equal(edited.reviews[0].content, '本周完成：\n- 二稿\n- 评审与确认');
  assert.equal(edited.reviews[1].content, '月度草稿');
  assert.deepEqual(edited.permissions, baseSettings.permissions);

  assert.throws(() => decode('settings', text.replace('"id":"rv_1"', '"id":"rv_9"'), baseSettings), /只读字段/);
  assert.throws(() => decode('settings', text.replace('"scope":["projects","tasks"]', '"scope":["all"]'), baseSettings), /只读字段不可修改/);
  assert.throws(() => decode('settings', text.replace('权限范围（只读） = {"scope":["projects","tasks"],"readOnly":false}', '权限范围（只读） = {"scope":["all"],"readOnly":false}'), baseSettings), /只读字段不可修改/);
  assert.throws(() => decode('settings', text.replace('阶段模板设置（只读） = {"技术标书撰写":["投标确认","材料准备"]}', '阶段模板设置（只读） = {"技术标书撰写":["改"]}'), baseSettings), /只读字段不可修改/);
  assert.throws(() => decode('settings', text.replace('下班提醒时间 = 17:30', '下班提醒时间 = 25:00'), baseSettings), /时间不合法/);
  assert.throws(() => decode('settings', text.replace('本周完成：\\n- 初稿\\n- 评审"', '本周完成：\\n- 初稿\\n- 评审"},"extra":1'), baseSettings), /复盘记录/);
  assert.throws(() => decode('settings', text.replace('"updatedAt":"2026-12-18T08:00:00.000Z"', '"updatedAt":"2026-12-18T09:00:00.000Z"'), baseSettings), /只读字段/);
});

test('status edits synchronize linked done/waiting/archived fields only when they exist', () => {
  const oldTask = { ...baseTask, status: 'doing', done: false, waiting: true };
  let text = encode('tasks', oldTask);
  text = text.replace('状态 = 进行中', '状态 = 已完成');
  let row = decode('tasks', text, oldTask);
  assert.equal(row.status, 'done');
  assert.equal(row.done, true);
  assert.equal(row.waiting, false);

  const baseWaiting = { ...baseTask, status: 'todo', waiting: false };
  text = encode('tasks', baseWaiting).replace('状态 = 待办', '状态 = 等待中');
  row = decode('tasks', text, baseWaiting);
  assert.equal(row.status, 'waiting');
  assert.equal(row.waiting, true);
  assert.equal(Object.hasOwn(row, 'done'), false);

  const baseDone = { ...baseTask, status: 'done', done: true, waiting: false };
  text = encode('tasks', baseDone).replace('状态 = 已完成', '状态 = 待办');
  row = decode('tasks', text, baseDone);
  assert.equal(row.done, false);
  assert.equal(row.waiting, false);

  // Historical inconsistent copy survives an untouched roundtrip.
  const inconsistent = { ...baseTask, status: 'done', done: false, waiting: true };
  roundtrip('tasks', inconsistent);

  const project = { ...baseProject, status: 'active', archived: false, waiting: true };
  text = encode('projects', project).replace('状态 = 推进中', '状态 = 已归档');
  row = decode('projects', text, project);
  assert.equal(row.status, 'archived');
  assert.equal(row.archived, true);
  assert.equal(row.waiting, false);

  const projectNoLegacy = { ...baseProject, status: 'active' };
  delete projectNoLegacy.archived;
  text = encode('projects', projectNoLegacy).replace('状态 = 推进中', '状态 = 已归档');
  row = decode('projects', text, projectNoLegacy);
  assert.equal(row.status, 'archived');
  assert.equal(Object.hasOwn(row, 'archived'), false);
});

test('prototype pollution and unsafe structures are rejected everywhere', () => {
  assert.throws(() => encode('projects', JSON.parse('{"__proto__":{"polluted":true},"name":"P","type":"总结"}')), /原型污染/);
  const base = JSON.parse('{"id":"p1","name":"P","type":"总结","constructor":{"x":1}}');
  assert.throws(() => encode('projects', base), /原型污染/);
  assert.throws(() => decode('projects', '', { __proto__: { bad: true } }), /原型污染|必须是纯对象/);
  assert.throws(() => merge('projects', { name: 'P', type: '总结' }, JSON.parse('{"__proto__":{"x":1}}'), { name: 'P', type: '总结' }), /原型污染/);
  assert.throws(() => encode('tasks', JSON.parse('{"title":"x","tags":{"__proto__":{"bad":1}}}')), /原型污染/);
  const text = encode('notes', baseNote);
  assert.throws(() => decode('notes', text.replace('类型 = 客户沟通', '类型 = __proto__'), baseNote), /类型/);
});

test('merge auto-merges different fields and keeps local on same-field conflicts', () => {
  const base = structuredClone(baseTask);
  const local = { ...structuredClone(baseTask), title: '本地标题', due: '2026-12-28' };
  const remote = { ...structuredClone(baseTask), status: 'done', delayReason: '远端原因' };
  const { row, conflicts } = merge('tasks', base, local, remote);
  assert.equal(row.title, '本地标题');
  assert.equal(row.due, '2026-12-28');
  assert.equal(row.status, 'done');
  assert.equal(row.delayReason, '远端原因');
  assert.deepEqual(conflicts, []);

  // Timestamps remain readonly even if a remote row tries to change them.
  const remoteTamper = { ...structuredClone(baseTask), completedAt: '2026-12-18T09:00:00.000Z' };
  const tampered = merge('tasks', base, structuredClone(baseTask), remoteTamper);
  assert.equal(tampered.row.completedAt, '');
  assert.ok(tampered.conflicts.some(message => /完成时间|只读/.test(message)));

  const localConflict = { ...structuredClone(baseTask), title: '本地标题', module: '本地模块' };
  const remoteConflict = { ...structuredClone(baseTask), title: '远端标题', module: '远端模块', delayReason: '远端原因' };
  const result = merge('tasks', base, localConflict, remoteConflict);
  assert.equal(result.row.title, '本地标题');
  assert.equal(result.row.module, '本地模块');
  assert.equal(result.row.delayReason, '远端原因');
  assert.equal(result.conflicts.length, 2);
  assert.ok(result.conflicts.every(message => /标题|模块|title|module/.test(message)));

  // Same value on both sides converges without conflict.
  const same = merge('tasks', base, { ...structuredClone(baseTask), title: '一致' }, { ...structuredClone(baseTask), title: '一致' });
  assert.equal(same.row.title, '一致');
  assert.deepEqual(same.conflicts, []);

  // Presence: local deletion vs remote change, remote addition.
  const noDue = structuredClone(baseTask);
  delete noDue.due;
  const presence = merge('tasks', base, noDue, { ...structuredClone(baseTask), module: '远端模块', delayReason: '新增' });
  assert.equal(Object.hasOwn(presence.row, 'due'), false);
  assert.equal(presence.row.module, '远端模块');
  assert.equal(presence.row.delayReason, '新增');
  assert.deepEqual(presence.conflicts, []);
});

test('merge preserves unknown/readonly fields and reports tampering', () => {
  const base = { ...structuredClone(baseTask), custom: { keep: true } };
  const local = { ...structuredClone(base), title: '本地', custom: { keep: false } };
  const remote = { ...structuredClone(base), module: '远端', custom: { keep: true } };
  const { row, conflicts } = merge('tasks', base, local, remote);
  assert.equal(row.title, '本地');
  assert.equal(row.module, '远端');
  assert.deepEqual(row.custom, { keep: true });
  assert.ok(conflicts.some(message => /custom|未识别|只读/.test(message)));

  const idLocal = { ...structuredClone(base), id: 't_other' };
  const idMerge = merge('tasks', base, idLocal, structuredClone(base));
  assert.equal(idMerge.row.id, 't_1');
  assert.ok(idMerge.conflicts.some(message => /任务ID|只读/.test(message)));

  // Missing key must not be added by merge.
  const noCustomBase = structuredClone(baseTask);
  const noCustomRemote = structuredClone(baseTask);
  const added = merge('tasks', noCustomBase, { ...structuredClone(noCustomBase), custom: 1 }, noCustomRemote);
  assert.equal(Object.hasOwn(added.row, 'custom'), false);
  assert.ok(added.conflicts.length > 0);
});

test('merge validates linkage risks for status/waiting, project type/stage, and reviews', () => {
  // Local completes task while remote changes waiting to true: conflict reported, sync wins.
  const baseTaskRow = { ...structuredClone(baseTask), status: 'todo', done: false, waiting: false };
  const localTask = { ...structuredClone(baseTaskRow), status: 'done', done: true, waiting: false };
  const remoteTask = { ...structuredClone(baseTaskRow), waiting: true };
  const taskResult = merge('tasks', baseTaskRow, localTask, remoteTask);
  assert.equal(taskResult.row.status, 'done');
  assert.equal(taskResult.row.done, true);
  assert.equal(taskResult.row.waiting, false);
  assert.ok(taskResult.conflicts.some(message => /联动/.test(message)));

  // Project type changed with incompatible stage from other side.
  const baseP = { ...structuredClone(baseProject), type: '技术标书撰写', stage: '标书编制' };
  const localP = { ...structuredClone(baseP), type: '客户方案交流', stage: '方案编制' };
  const remoteP = { ...structuredClone(baseP), stage: '资格材料', owner: '远端负责人' };
  const pResult = merge('projects', baseP, localP, remoteP);
  assert.equal(pResult.row.type, '客户方案交流');
  assert.equal(pResult.row.stage, '方案编制');
  assert.equal(pResult.row.owner, '远端负责人');
  assert.ok(pResult.conflicts.some(message => /联动冲突|阶段/.test(message)));

  // Settings: local edits review text, remote edits eodTime.
  const localS = structuredClone(baseSettings);
  localS.reviews[0].content = '本地复盘文字';
  const remoteS = structuredClone(baseSettings);
  remoteS.eodTime = '18:00';
  const sResult = merge('settings', baseSettings, localS, remoteS);
  assert.equal(sResult.row.reviews[0].content, '本地复盘文字');
  assert.equal(sResult.row.eodTime, '18:00');
  assert.deepEqual(sResult.conflicts, []);

  // Settings review structural change rejected.
  const badS = structuredClone(baseSettings);
  badS.reviews[0].id = 'rv_bad';
  assert.throws(() => merge('settings', baseSettings, badS, structuredClone(baseSettings)), /复盘记录只读字段/);
});

test('merge itself rejects prototype pollution and invalid kind', () => {
  assert.throws(() => merge('bogus', {}, {}, {}), /不支持/);
  assert.throws(() => merge('tasks', [], {}, {}), /纯对象/);
  const polluted = JSON.parse('{"title":"x","__proto__":{"polluted":1}}');
  assert.throws(() => merge('tasks', polluted, polluted, polluted), /原型污染/);
});
