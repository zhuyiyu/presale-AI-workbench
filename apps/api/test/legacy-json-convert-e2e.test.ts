import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/index.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CONVERT_SCRIPT = resolve(REPO_ROOT, 'scripts/convert-legacy-json.mjs');

/** 按 v0.3.1 原生 buildExportBundle / state 结构构造合成样本（24 项目、121 任务含 9 等待、20 日程、30 随手记）。 */
function makeLegacyBundle() {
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

interface RunningInstance {
  started: ReturnType<typeof startServer>;
  origin: string;
  cookie: string;
  csrf: string;
}

async function bootInstance(dbPath: string, pwFile: string): Promise<RunningInstance> {
  process.env.WB_DB_PATH = dbPath;
  process.env.WB_INIT_ADMIN_PASSWORD_FILE = pwFile;
  const started = startServer();
  try {
    if (!started.server.listening) await once(started.server, 'listening');
    const address = started.server.address();
    assert.ok(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}`;

    const res = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: readFileSync(pwFile, 'utf8').trim() }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `登录失败: ${text}`);
    const body = JSON.parse(text) as { csrfToken: string };
    const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const rawCookie = setCookie[0] ?? res.headers.get('set-cookie') ?? '';
    const sessionPair = rawCookie.split(';')[0] ?? '';
    assert.ok(sessionPair.startsWith('wb_session='), `未拿到会话 Cookie: ${rawCookie}`);
    return { started, origin, cookie: sessionPair, csrf: body.csrfToken };
  } catch (err) {
    await started.shutdown();
    throw err;
  }
}

async function postJson<T>(inst: RunningInstance, path: string, payload: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${inst.origin}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: inst.cookie,
      'x-csrf-token': inst.csrf,
      origin: inst.origin,
    },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: (await res.json()) as T };
}

function runConvert(inputPath: string, outputPath: string): string {
  const res = spawnSync(process.execPath, [CONVERT_SCRIPT, inputPath, '-o', outputPath], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  assert.equal(res.status, 0, `转换脚本失败: ${res.stderr}`);
  return res.stderr;
}

test('E2E: v0.3.1 真实格式合成样本 -> 独立脚本 -> 现有预检导入 9/9 等待、20/20 起止、复跑去重与新版备份兼容', async (t) => {
  const prevEnv = { ...process.env };
  const prevExit = process.exitCode;
  const tmp = mkdtempSync(join(tmpdir(), 'wb-legacy-convert-e2e-'));
  const pwFile = join(tmp, 'pw.txt');
  writeFileSync(pwFile, 'E1167-Legacy-Convert-password-9f3a2c\n', { mode: 0o600 });
  Object.assign(process.env, {
    WB_HOST: '127.0.0.1',
    WB_PORT: '0',
    WB_EDITION: 'personal',
    WB_PASSWORD_FILE: pwFile,
    WB_INIT_ADMIN_USER: 'admin',
    WB_INIT_ADMIN_PASSWORD_FILE: pwFile,
    WB_NEWS_DELIVERY: 'disabled',
    NEWS_WORKER: '0',
    WB_NEWS_BUILTIN_SOURCES: '0',
    WB_LEARNING_WORKER: '0',
    WB_DISABLE_PATROL: '1',
  });

  let instA: RunningInstance | undefined;
  let instB: RunningInstance | undefined;
  try {
    await t.test('旧版 JSON 转换后导入现有入口：9/9 waiting 与 20/20 起止时间全部落库', async () => {
      const legacy = makeLegacyBundle();
      const legacyPath = join(tmp, 'v031-backup.json');
      const convertedPath = join(tmp, 'v031-import.json');
      writeFileSync(legacyPath, JSON.stringify(legacy, null, 2));
      const shaBefore = createHash('sha256').update(readFileSync(legacyPath)).digest('hex');

      const stderrText = runConvert(legacyPath, convertedPath);
      assert.match(stderrText, /等待状态映射.*9 条/);
      const shaAfter = createHash('sha256').update(readFileSync(legacyPath)).digest('hex');
      assert.equal(shaAfter, shaBefore, '转换不得修改原文件');

      instA = await bootInstance(join(tmp, 'a.sqlite'), pwFile);
      const rawText = readFileSync(convertedPath, 'utf8');
      const preview = await postJson<{
        ok: boolean;
        summary: { projects: number; tasks: number; events: number; notes: number; duplicates: number; errors: number };
      }>(instA, '/api/workspace/import-preview', { format: 'json', rawText });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.ok, true);
      assert.deepEqual(preview.body.summary, {
        projects: 24, tasks: 121, events: 20, notes: 30, duplicates: 0, errors: 0,
      });

      const apply = await postJson<{
        ok: boolean;
        imported: { projects: number; tasks: number; events: number; notes: number; updated: number; skipped: number };
      }>(instA, '/api/workspace/import-apply', { format: 'json', rawText, strategy: 'skip' });
      assert.equal(apply.status, 200, JSON.stringify(apply.body));
      assert.deepEqual(apply.body.imported, {
        projects: 24, tasks: 121, events: 20, notes: 30, updated: 0, skipped: 0,
      });

      // 通过 HTTP 新版导出接口回读业务字段
      const exportRes = await fetch(`${instA.origin}/api/agent/export?format=json`, {
        headers: { cookie: instA.cookie },
      });
      assert.equal(exportRes.status, 200);
      const exported = (await exportRes.json()) as {
        projects: Array<{ id: string }>;
        tasks: Array<{ id: string; title: string; status: string; waiting_for: string; project_id: string | null }>;
        events: Array<{ id: string; title: string; startTime: string; endTime: string }>;
      };
      const waiting = exported.tasks.filter((row) => row.status === 'waiting');
      assert.equal(waiting.length, 9);
      assert.deepEqual(
        new Set(waiting.map((row) => row.title)),
        new Set(legacy.state.tasks.filter((x) => x.waiting).map((x) => x.title)),
      );
      for (const row of waiting) assert.equal(row.waiting_for, '示例客户确认');
      assert.equal(exported.tasks.filter((row) => row.status === 'done').length, 17);

      assert.equal(exported.events.length, 20);
      const expectedTimeById = new Map(legacy.state.events.map((e) => [e.id, `${e.start}|${e.end}`]));
      for (const row of exported.events) {
        assert.equal(`${row.startTime}|${row.endTime}`, expectedTimeById.get(row.id), `日程 ${row.title} 起止丢失`);
      }
      const linkedCounts = instA!.started.db
        .prepare('SELECT (SELECT COUNT(*) FROM tasks WHERE project_id IS NOT NULL) t, (SELECT COUNT(*) FROM events WHERE project_id IS NOT NULL) e')
        .get() as { t: number; e: number };
      assert.deepEqual({ ...linkedCounts }, { t: 121, e: 13 });

      // 复跑去重：再次预览 + 导入（默认 skip 策略），无新增、全部按现有判重跳过
      const rePreview = await postJson<{
        summary: { duplicates: number; errors: number };
      }>(instA, '/api/workspace/import-preview', { format: 'json', rawText });
      assert.equal(rePreview.status, 200);
      assert.equal(rePreview.body.summary.errors, 0);
      assert.equal(rePreview.body.summary.duplicates, 24 + 121 + 20 + 30);

      const reApply = await postJson<{
        imported: { projects: number; tasks: number; events: number; notes: number; updated: number; skipped: number };
      }>(instA, '/api/workspace/import-apply', { format: 'json', rawText, strategy: 'skip' });
      assert.equal(reApply.status, 200);
      assert.deepEqual(reApply.body.imported, {
        projects: 0, tasks: 0, events: 0, notes: 0, updated: 0, skipped: 24 + 121 + 20 + 30,
      });

      const afterCount = instA!.started.db
        .prepare('SELECT (SELECT COUNT(*) FROM projects) p, (SELECT COUNT(*) FROM tasks) t, (SELECT COUNT(*) FROM events) e, (SELECT COUNT(*) FROM notes) n')
        .get() as { p: number; t: number; e: number; n: number };
      assert.deepEqual({ ...afterCount }, { p: 24, t: 121, e: 20, n: 30 });
      const waitingCount = instA!.started.db
        .prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'waiting'")
        .get() as { n: number };
      assert.equal(waitingCount.n, 9);
      const timedCount = instA!.started.db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE start_time = '10:00' AND end_time = '11:00'")
        .get() as { n: number };
      assert.equal(timedCount.n, 20);

      // 沿用 overwrite 冲突策略：改一个非判重字段后覆盖导入，应更新全部 195 条且不新增、不改等待/时间映射
      const overwritePayload = JSON.parse(rawText) as {
        tasks: Array<{ id: string; module: string }>;
        projects: unknown[]; events: unknown[]; notes: unknown[];
      };
      const firstTask = overwritePayload.tasks[0];
      assert.ok(firstTask);
      firstTask.module = '覆盖更新验证模块';
      const overApply = await postJson<{
        imported: { projects: number; tasks: number; events: number; notes: number; updated: number; skipped: number };
      }>(instA, '/api/workspace/import-apply', {
        format: 'json', rawText: JSON.stringify(overwritePayload), strategy: 'overwrite',
      });
      assert.equal(overApply.status, 200);
      assert.deepEqual(overApply.body.imported, {
        projects: 0, tasks: 0, events: 0, notes: 0, updated: 195, skipped: 0,
      });
      const afterOver = instA!.started.db
        .prepare("SELECT (SELECT module FROM tasks WHERE id = ?) m, (SELECT COUNT(*) FROM tasks WHERE status = 'waiting') w, (SELECT COUNT(*) FROM events WHERE start_time = '10:00' AND end_time = '11:00') e")
        .get(firstTask.id) as { m: string; w: number; e: number };
      assert.deepEqual({ ...afterOver }, { m: '覆盖更新验证模块', w: 9, e: 20 });

      // 新版备份兼容：直接取 0.4.0 导出接口结果，经脚本转换后可在全新实例无损导入
      const newBackupPath = join(tmp, 'v040-new-backup.json');
      const newConvertedPath = join(tmp, 'v040-new-converted.json');
      writeFileSync(newBackupPath, JSON.stringify(exported, null, 2));
      runConvert(newBackupPath, newConvertedPath);
      const newRaw = readFileSync(newConvertedPath, 'utf8');

      instB = await bootInstance(join(tmp, 'b.sqlite'), pwFile);
      const previewB = await postJson<{
        summary: { projects: number; tasks: number; events: number; duplicates: number; errors: number };
      }>(instB, '/api/workspace/import-preview', { format: 'json', rawText: newRaw });
      assert.equal(previewB.status, 200);
      assert.deepEqual(previewB.body.summary, {
        projects: 24, tasks: 121, events: 20, notes: 0, duplicates: 0, errors: 0,
      });
      const applyB = await postJson<{
        ok: boolean;
        imported: { projects: number; tasks: number; events: number; skipped: number };
      }>(instB, '/api/workspace/import-apply', { format: 'json', rawText: newRaw, strategy: 'skip' });
      assert.equal(applyB.status, 200, JSON.stringify(applyB.body));
      assert.equal(applyB.body.ok, true);
      assert.equal(applyB.body.imported.tasks, 121);
      assert.equal(applyB.body.imported.events, 20);

      const checkB = instB.started.db
        .prepare("SELECT (SELECT COUNT(*) FROM tasks WHERE status = 'waiting') w, (SELECT COUNT(*) FROM events WHERE start_time = '10:00' AND end_time = '11:00') e")
        .get() as { w: number; e: number };
      assert.deepEqual({ ...checkB }, { w: 9, e: 20 });
    });
  } finally {
    if (instB) await instB.started.shutdown();
    if (instA) await instA.started.shutdown();
    process.exitCode = prevExit;
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
    rmSync(tmp, { recursive: true, force: true });
  }
});
