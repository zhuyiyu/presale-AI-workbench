import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConversionError, convertLegacyBackup } from './convert-legacy-json.mjs';

const SCRIPT = fileURLToPath(new URL('./convert-legacy-json.mjs', import.meta.url));
const DOCS = fileURLToPath(new URL('../docs/migration.md', import.meta.url));

/** 与 v0.3.1 buildExportBundle 输出字段一致的真实旧版格式合成样本（项目级等待/负责人为空默认值）。 */
function buildV031Sample() {
  const projects = Array.from({ length: 24 }, (_, i) => ({
    id: `cmp-p${i + 1}`,
    name: `对照项目${String(i + 1).padStart(2, '0')}`,
    client: `示例客户${(i % 3) + 1}`,
    owner: '',
    type: '商务标书撰写',
    stage: '',
    priority: '中',
    risk: '低',
    status: 'active',
    due: `2027-01-${String((i % 28) + 1).padStart(2, '0')}`,
    bidDue: '',
    waiting: false,
    waitingFor: '',
    followUp: '',
    progress: '',
    nextStep: `下一步动作${i + 1}`,
    createdAt: '2026-12-29T08:43:43.685Z',
    updatedAt: '2026-12-29T08:43:43.685Z',
    num: i + 1,
  }));
  const tasks = Array.from({ length: 121 }, (_, i) => {
    const isWaiting = i < 9;
    const isDone = i >= 104;
    return {
      id: `cmp-t${i + 1}`,
      projectId: `cmp-p${(i % 24) + 1}`,
      title: `对照任务${String(i + 1).padStart(3, '0')}`,
      module: '',
      priority: isWaiting ? '低' : '中',
      status: isDone ? 'done' : 'todo',
      done: isDone,
      due: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
      waiting: isWaiting,
      waitingFor: isWaiting ? '示例客户确认' : '',
      followUp: isWaiting ? '2026-12-28' : '',
      scheduledDate: '',
      scheduledStart: '',
      scheduledEnd: '',
      createdAt: '2026-12-29T08:43:43.685Z',
      updatedAt: '2026-12-29T08:43:43.685Z',
    };
  });
  const events = Array.from({ length: 20 }, (_, i) => ({
    id: `cmp-e${i + 1}`,
    title: `对照日程${i + 1}`,
    date: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
    start: '10:00',
    end: '11:00',
    projectId: i % 3 === 0 ? '' : `cmp-p${(i % 24) + 1}`,
    note: '',
  }));
  const notes = Array.from({ length: 30 }, (_, i) => ({
    id: `cmp-n${i + 1}`,
    projectId: '',
    category: '其他',
    text: `对照随手记${i + 1}：合成内容，用于版本对比。`,
    createdAt: '2026-12-29T08:43:43.685Z',
  }));
  return {
    schemaVersion: 1,
    format: 'json',
    exportedAt: '2026-12-29T09:00:00.000Z',
    revision: 2,
    counts: { projects: 24, tasks: 121, notes: 30, events: 20, inbox: 0, documents: 0 },
    state: { revision: 2, projects, tasks, notes, events, inbox: [], settings: { nextProjectNumber: 25 } },
    documents: [],
  };
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-convert-legacy-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

/** 断言 CLI 失败退出、无半成品且原文件与既有输出均逐字节不变。 */
function assertCliFailsCleanly(payload, expectedPattern, extraArgs = []) {
  withTempDir((dir) => {
    const inPath = join(dir, 'in.json');
    const outPath = join(dir, 'out.json');
    const inputRaw = JSON.stringify(payload);
    writeFileSync(inPath, inputRaw);
    writeFileSync(outPath, 'PRE-EXISTING');
    const r = runCli([inPath, '-o', outPath, '--force', ...extraArgs]);
    assert.notEqual(r.status, 0, `预期失败退出，实际 stderr: ${r.stderr}`);
    assert.match(r.stderr, expectedPattern);
    assert.equal(readFileSync(inPath, 'utf8'), inputRaw);
    assert.equal(readFileSync(outPath, 'utf8'), 'PRE-EXISTING');
    assert.deepEqual(readdirSync(dir).sort(), ['in.json', 'out.json']);

    const freshOut = join(dir, 'fresh.json');
    const r2 = runCli([inPath, '-o', freshOut, ...extraArgs]);
    assert.notEqual(r2.status, 0);
    assert.throws(() => readFileSync(freshOut), /ENOENT/);
  });
}

test('v0.3.1 真实导出格式：9/9 等待与 20/20 start/end 映射、原文件不动、幂等', () => {
  const sample = buildV031Sample();
  const { bundle, report } = convertLegacyBackup(sample);
  assert.deepEqual(report.counts, { projects: 24, tasks: 121, events: 20, notes: 30 });
  assert.equal(report.stats.tasksMappedToWaiting, 9);
  assert.equal(report.stats.eventsMappedTimes, 20);
  const waitingTasks = bundle.tasks.filter((t) => t.status === 'waiting');
  assert.equal(waitingTasks.length, 9);
  for (const t of waitingTasks) {
    assert.equal(t.waitingFor, '示例客户确认');
    assert.equal(t.followUpDate, '2026-12-28');
  }
  assert.equal(bundle.tasks.filter((t) => t.status === 'done').length, 17);
  for (const e of bundle.events) {
    assert.equal(e.startTime, '10:00');
    assert.equal(e.endTime, '11:00');
  }
  assert.equal(bundle.events.find((e) => e.id === 'cmp-e2').projectId, 'cmp-p2');
  assert.equal(bundle.notes[0].content, sample.state.notes[0].text);
  assert.deepEqual(convertLegacyBackup(bundle).bundle, bundle);
});

test('CLI -o 原子写出、BOM 输入兼容与标准输出纯净', () => {
  withTempDir((dir) => {
    const inputPath = join(dir, 'legacy.json');
    const outputPath = join(dir, 'converted.json');
    writeFileSync(inputPath, `﻿${JSON.stringify(buildV031Sample())}`, { mode: 0o600 });
    const before = readFileSync(inputPath);
    const r = runCli([inputPath, '-o', outputPath]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /等待状态映射.*9 条/);
    assert.equal(readFileSync(inputPath).compare(before), 0);
    const converted = JSON.parse(readFileSync(outputPath, 'utf8'));
    assert.equal(converted.tasks.filter((t) => t.status === 'waiting').length, 9);
    assert.deepEqual(readdirSync(dir).sort(), ['converted.json', 'legacy.json']);
    const r2 = runCli([inputPath]);
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(JSON.parse(r2.stdout), converted);
  });
});

test('项目 owner/waiting/waitingFor/followUp 非空默认报错列字段与数量，放行仍有具体警告', () => {
  const sample = buildV031Sample();
  sample.state.projects[0].owner = '张负责人';
  sample.state.projects[0].waiting = true;
  sample.state.projects[0].waitingFor = '客户回款确认';
  sample.state.projects[0].followUp = '2026-12-31';
  sample.state.projects[1].owner = '李协同';
  sample.state.projects[1].followUp = '2027-01-05';

  assertCliFailsCleanly(sample, /项目字段 owner：2 处[\s\S]*项目字段 followUp：2 处/);
  assertCliFailsCleanly(sample, /waiting.*1 处[\s\S]*waitingFor.*1 处/);

  withTempDir((dir) => {
    const inPath = join(dir, 'in.json');
    const outPath = join(dir, 'out.json');
    writeFileSync(inPath, JSON.stringify(sample));
    const r = runCli([inPath, '-o', outPath, '--allow-unmapped-project-fields']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /警告：.*项目字段 owner：2 处/);
    assert.match(r.stderr, /张负责人/);
    assert.match(r.stderr, /项目字段 waiting：1 处/);
    assert.match(r.stderr, /项目字段 waitingFor：1 处/);
    assert.match(r.stderr, /项目字段 followUp：2 处/);
    const out = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(out.projects.length, 24);
    assert.equal(out.projects[0].owner, undefined, '未放行字段不得伪装成导入字段写入');
  });
});

test('严格日期时间校验：尾随垃圾、秒数非法、ISO 残缺、倒置与相等时段全部拒绝', () => {
  const badEvents = [
    { title: '尾随日期', date: '2026-12-29', start: '10:00', end: '11:00' },
    { title: '坏秒', date: '2026-12-29', start: '10:00:99', end: '11:00' },
    { title: '残缺 ISO', start: '2026-12-29T12:05oops', end: '2026-12-29T13:05:00+08:00' },
    { title: '倒置', date: '2026-12-29', start: '14:00', end: '11:00' },
    { title: '相等', date: '2026-12-29', start: '10:00', end: '10:00' },
    { title: '非零秒', date: '2026-12-29', start: '10:00:30', end: '11:00' },
    { title: '无效二月', date: '2026-02-30', start: '10:00', end: '11:00' },
    { title: '超界小时', date: '2026-12-29', start: '25:00', end: '26:00' },
    { title: '跨日结束早于开始', startDate: '2026-12-30', endDate: '2026-12-29' },
    { title: '坏时区偏移', start: '2026-12-29T12:05:00+99:99' },
  ];
  badEvents[0].startDate = '2026-12-29abc';
  for (const ev of badEvents) {
    assertCliFailsCleanly({ events: [ev] }, /转换失败（未写出文件）/);
  }
  assertCliFailsCleanly({ tasks: [{ title: 'T', due: '2026-12-29abc' }] }, /有效的 YYYY-MM-DD/);
  assertCliFailsCleanly({ tasks: [{ title: 'T', dueDate: '2026-12-28', due: '2026-12-29' }] }, /字段冲突/);
  assertCliFailsCleanly({ tasks: [{ title: 'T', status: 'cancelled', done: true }] }, /状态冲突/);
  assertCliFailsCleanly({ tasks: [{ id: 'd', title: 'T1' }, { id: 'd', title: 'T2' }] }, /id 在文件内重复/);
  assertCliFailsCleanly({ events: [{ title: 'E', date: '2026-12-29', start: '10:00', startTime: '09:00' }] }, /时间字段冲突/);
});

test('合法时间边界：跨午夜 ISO、:00 秒无损归一与新版字段优先级', () => {
  const { bundle } = convertLegacyBackup({
    tasks: [
      { id: 't1', title: '新版显式 waiting 优先', status: 'waiting', waiting: false },
      { id: 't2', title: '完成优先', status: 'done', waiting: true, done: true },
      { id: 't3', title: 'doing 加旧等待标记转 waiting', status: 'doing', waiting: true },
    ],
    events: [
      { id: 'e1', title: '跨午夜', start: '2026-12-19T23:30:00+08:00', end: '2026-12-20T00:30:00+08:00' },
      { id: 'e2', title: '整秒', date: '2026-12-29', start: '09:05:00', end: '10:00:00' },
    ],
  });
  assert.deepEqual(bundle.tasks.map((t) => t.status), ['waiting', 'done', 'waiting']);
  assert.equal(bundle.events[0].startDate, '2026-12-19');
  assert.equal(bundle.events[0].endDate, '2026-12-20');
  assert.equal(bundle.events[0].startTime, '23:30');
  assert.equal(bundle.events[0].endTime, '00:30');
  assert.equal(bundle.events[1].startTime, '09:05');
  assert.equal(bundle.events[1].endTime, '10:00');
});

test('未映射 inbox/documents 默认拦截与放行警告、保护原文件', () => {
  assertCliFailsCleanly({ tasks: [{ title: 'T' }], inbox: [{ id: 'i1' }] }, /inbox 含 1 项/);
  assertCliFailsCleanly({ documents: [{ id: 'd1' }], tasks: [] }, /documents 含 1 项/);
  assertCliFailsCleanly({ tasks: [{ title: 'T', projectId: 'ghost' }] }, /projectId=ghost/, ['--strict-refs']);
  withTempDir((dir) => {
    const inPath = join(dir, 'in.json');
    writeFileSync(inPath, JSON.stringify({ tasks: [{ title: 'T' }], inbox: [{ id: 'i1' }] }));
    const ok = runCli([inPath, '--allow-unmapped-extras']);
    assert.equal(ok.status, 0);
    assert.match(ok.stderr, /inbox.*1 项/);

    const orig = readFileSync(inPath, 'utf8');
    const sameOut = runCli([inPath, '-o', inPath, '--force']);
    assert.notEqual(sameOut.status, 0);
    assert.equal(readFileSync(inPath, 'utf8'), orig);
  });
});

test('迁移文档只推荐 -o 安全写出并说明源码取件与桌面/容器未内置', () => {
  const doc = readFileSync(DOCS, 'utf8');
  assert.match(doc, /convert-legacy-json\.mjs/);
  assert.match(doc, /-o/);
  assert.match(doc, /不推荐.*重定向|> out\.json/);
  assert.match(doc, /未内置本脚本/);
  assert.match(doc, /allow-unmapped-project-fields/);
  const codeBlocks = doc.match(/```bash\n[\s\S]*?```/g) ?? [];
  for (const block of codeBlocks) {
    assert.ok(!block.includes('convert-legacy-json') || !block.includes('> '), 'bash 示例不得以 > 重定向转换脚本输出');
  }
});
