import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createApp } from './server.mjs';
import { computeRiskSentinel } from './v22-services.mjs';

const __v22Dir = dirname(fileURLToPath(import.meta.url));
function resolveCliPath() {
  const candidates = [
    resolve(__v22Dir, 'cli/wb.mjs'),
    resolve(__v22Dir, '../cli/wb.mjs'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0];
}

function makeTempDir(prefix = 'wb-v22-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function startTestServer(extraEnv = {}) {
  const dir = makeTempDir();
  const saved = {};
  const keys = Object.keys(extraEnv);
  for (const k of keys) {
    saved[k] = process.env[k];
    if (extraEnv[k] === undefined) delete process.env[k];
    else process.env[k] = extraEnv[k];
  }
  const server = createApp(dir);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    dir,
    baseUrl,
    async close() {
      await new Promise(resolve => server.close(resolve));
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('computeRiskSentinel detects all 4 risk categories with configurable thresholds', () => {
  const state = {
    projects: [
      { id: 'p_stale', name: '停滞项目', type: '客户方案交流', stage: '方案编制', status: 'active', updatedAt: '2026-12-10T00:00:00Z' },
      { id: 'p_near', name: '临期无待办项目', type: '技术标书撰写', stage: '标书编制', status: 'active', bidDue: '2026-12-23', updatedAt: '2026-12-20T00:00:00Z' },
      { id: 'p_wait', name: '跟进逾期项目', type: 'POC测试', stage: '测试验证', status: 'active', waiting: true, waitingFor: '客户确认', followUp: '2026-12-18', updatedAt: '2026-12-20T00:00:00Z' },
      { id: 'p_arch', name: '已归档项目', type: '总结', stage: '提交', status: 'archived', updatedAt: '2026-01-01T00:00:00Z' },
    ],
    tasks: [
      { id: 't_over', projectId: 'p_stale', title: '逾期任务', status: 'todo', due: '2026-12-19' },
      { id: 't_fover', projectId: 'p_wait', title: '任务跟进逾期', status: 'todo', waiting: true, followUp: '2026-12-19' },
    ],
    settings: { sentinel: { staleDays: 7, nearDueDays: 3 } },
  };
  const report = computeRiskSentinel(state, { today: '2026-12-21' });
  assert.equal(report.staleDays, 7);
  assert.equal(report.nearDueDays, 3);
  assert.equal(report.counts.staleProjects, 1);
  assert.equal(report.counts.nearDueNoTasks, 1);
  assert.equal(report.counts.overdueFollowUps, 2);
  assert.equal(report.counts.overdueTasks, 1);
  assert.equal(report.total, 5);

  const relaxed = computeRiskSentinel(state, { today: '2026-12-21', staleDays: 20, nearDueDays: 1 });
  assert.equal(relaxed.counts.staleProjects, 0);
  assert.equal(relaxed.counts.nearDueNoTasks, 0);
});

test('export/import roundtrip (JSON & CSV), conflict strategy, and document preservation', async () => {
  const srv = await startTestServer({ WB_PASSWORD_FILE: undefined, WB_MODE: undefined, HERMES_URL: undefined, HERMES_TOKEN: undefined });
  try {
    // Seed 1 project + 1 doc
    const seed = await fetch(`${srv.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        revision: 0,
        state: {
          revision: 0,
          projects: [{ id: 'p1', num: 1, name: '智算网络方案', type: '客户方案交流', stage: '方案编制', status: 'active' }],
          tasks: [{ id: 't1', projectId: 'p1', title: '整理 BOM', status: 'todo', due: '2026-12-22' }],
          notes: [{ id: 'n1', projectId: 'p1', category: '客户沟通', text: '需要 100G 端口' }],
          events: [{ id: 'e1', title: '对齐会', date: '2026-12-21', start: '10:00' }],
          inbox: [],
          settings: { sentinel: { staleDays: 7, nearDueDays: 3 } },
        },
      }),
    });
    assert.equal(seed.status, 200);

    const docSave = await fetch(`${srv.baseUrl}/api/doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'p1', taskId: '', baseVersion: 0, markdown: '# 方案正文\n- 100G 交换机' }),
    });
    assert.equal(docSave.status, 200);

    // Export JSON + Markdown
    const expJson = await (await fetch(`${srv.baseUrl}/api/export?format=json`)).json();
    assert.equal(expJson.counts.projects, 1);
    assert.equal(expJson.counts.documents, 1);
    assert.equal(expJson.documents[0].markdown, '# 方案正文\n- 100G 交换机');

    const expMd = await (await fetch(`${srv.baseUrl}/api/export?format=markdown`)).json();
    assert.ok(expMd.fileCount >= 4);
    assert.match(expMd.bundleMarkdown, /智算网络方案/);
    assert.match(expMd.bundleMarkdown, /100G 交换机/);

    // CSV import preview + apply (1 duplicate name + 1 brand new)
    const csvText = 'name,client,type,stage,priority\n智算网络方案,新客户名,客户方案交流,方案编制,高\n新导入园区项目,示例客户,技术标书撰写,标书编制,高\n';
    const previewRes = await (await fetch(`${srv.baseUrl}/api/import/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'csv', kind: 'projects', text: csvText }),
    })).json();
    assert.equal(previewRes.summary.projects.add, 1);
    assert.equal(previewRes.summary.projects.conflict, 1);

    const applySkip = await (await fetch(`${srv.baseUrl}/api/import/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'csv', kind: 'projects', text: csvText, strategy: 'skip', baseRevision: previewRes.revision }),
    })).json();
    assert.equal(applySkip.imported.projects, 1);
    assert.equal(applySkip.imported.skipped, 1);

    const afterState = await (await fetch(`${srv.baseUrl}/api/state`)).json();
    assert.equal(afterState.projects.length, 2);
    assert.equal(afterState.projects.find(p => p.id === 'p1').client || '', '');
  } finally {
    await srv.close();
  }
});

test('Agent token auth, B1 direct-write gate, audit log, and wb.mjs CLI end-to-end contract', async () => {
  const passDir = makeTempDir('wb-pass-');
  const passFile = join(passDir, 'pass.txt');
  const pass = 'test-login-password-at-least-24-chars-long';
  writeFileSync(passFile, pass + '\n');
  const srv = await startTestServer({ WB_PASSWORD_FILE: passFile, WB_MODE: 'uat', HERMES_URL: undefined, HERMES_TOKEN: undefined });
  const cliPath = resolveCliPath();
  const runWb = (args, extraEnv = {}) => new Promise(resolvePromise => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, WB_URL: srv.baseUrl, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('close', status => resolvePromise({ status, stdout, stderr }));
  });

  try {
    // 1. Without token, CLI gets exit 3 (401)
    const unauth = await runWb(['status'], { WB_TOKEN: '' });
    assert.equal(unauth.status, 3);

    // 2. Passing --token raw flag is rejected with exit 2
    const rawFlag = await runWb(['status', '--token', 'leak']);
    assert.equal(rawFlag.status, 2);

    // 3. Log in as web user and generate an agent token
    const loginRes = await fetch(`${srv.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl },
      body: JSON.stringify({ token: pass }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    const rotRes = await (await fetch(`${srv.baseUrl}/api/settings/agent/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
      body: '{}',
    })).json();
    assert.ok(rotRes.token && rotRes.token.startsWith('wba_'));
    const agentToken = rotRes.token;

    // 4. CLI status & schema succeed with WB_TOKEN
    const st = await runWb(['status'], { WB_TOKEN: agentToken });
    assert.equal(st.status, 0, st.stderr);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.ok, true);
    assert.equal(stJson.directWriteEnabled, false);

    // 5. CLI propose works even with B1 off (safe default)
    const propFile = join(passDir, 'prop.json');
    writeFileSync(propFile, JSON.stringify([{ type: 'create_note', text: 'CLI 建议笔记', category: '其他' }]));
    const propDry = await runWb(['propose', '--file', propFile, '--dry-run'], { WB_TOKEN: agentToken });
    assert.equal(propDry.status, 0, propDry.stderr);
    assert.equal(JSON.parse(propDry.stdout).dryRun, true);

    const propReal = await runWb(['propose', '--file', propFile], { WB_TOKEN: agentToken });
    assert.equal(propReal.status, 0, propReal.stderr);
    assert.equal(JSON.parse(propReal.stdout).items.length, 1);

    // 6. CLI apply is blocked (exit 3 / 403 direct_write_disabled) when B1 is off
    const applyFile = join(passDir, 'apply.json');
    writeFileSync(applyFile, JSON.stringify({
      op: 'create_project',
      data: { name: 'CLI 直建项目', type: '客户方案交流', stage: '方案编制' },
    }));
    const blocked = await runWb(['apply', '--file', applyFile], { WB_TOKEN: agentToken });
    assert.equal(blocked.status, 3);
    assert.match(blocked.stderr, /direct_write_disabled/);

    // 7. Enable B1 direct write via web settings API, then CLI apply + doc put + conflict + export
    const enableRes = await (await fetch(`${srv.baseUrl}/api/settings/agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
      body: JSON.stringify({ directWriteEnabled: true }),
    })).json();
    assert.equal(enableRes.directWriteEnabled, true);

    const applied = await runWb(['apply', '--file', applyFile], { WB_TOKEN: agentToken });
    assert.equal(applied.status, 0, applied.stderr);
    const appliedJson = JSON.parse(applied.stdout);
    const pid = appliedJson.result.id;

    const mdFile = join(passDir, 'doc.md');
    writeFileSync(mdFile, '# CLI 文档\n内容来自 wb doc put');
    const docPut = await runWb(['doc', 'put', '--project', pid, '--base-version', '0', '--file', mdFile], { WB_TOKEN: agentToken });
    assert.equal(docPut.status, 0, docPut.stderr);
    assert.equal(JSON.parse(docPut.stdout).version, 1);

    // Stale base-version produces exit 4 (409 conflict)
    const docConflict = await runWb(['doc', 'put', '--project', pid, '--base-version', '0', '--file', mdFile], { WB_TOKEN: agentToken });
    assert.equal(docConflict.status, 4);

    // Export markdown folder to disk
    const outDir = join(passDir, 'exported-md');
    const expCli = await runWb(['export', '--format', 'markdown', '--out', outDir], { WB_TOKEN: agentToken });
    assert.equal(expCli.status, 0, expCli.stderr);
    assert.ok(existsSync(join(outDir, 'README.md')));
    assert.match(readFileSync(join(outDir, 'README.md'), 'utf8'), /CLI 直建项目/);

    // Revoke token -> CLI gets exit 3
    await fetch(`${srv.baseUrl}/api/settings/agent/token`, {
      method: 'DELETE',
      headers: { Origin: srv.baseUrl, Cookie: cookie },
    });
    const afterRevoke = await runWb(['status'], { WB_TOKEN: agentToken });
    assert.equal(afterRevoke.status, 3);
  } finally {
    await srv.close();
    rmSync(passDir, { recursive: true, force: true });
  }
});

test('Project AI privacy boundary blocks cross-project references and excludes private projects from global AI context', async () => {
  const passDir = makeTempDir('wb-priv-');
  const passFile = join(passDir, 'pass.txt');
  const pass = 'test-login-password-at-least-24-chars-long';
  writeFileSync(passFile, pass + '\n');

  const capturedBodies = [];
  const origFetch = globalThis.fetch;
  const mockHermesUrl = 'http://127.0.0.1:19991';
  const srv = await startTestServer({
    WB_PASSWORD_FILE: passFile,
    WB_MODE: 'uat',
    HERMES_URL: mockHermesUrl,
    HERMES_TOKEN: 'mock-hermes-token-123456',
  });

  try {
    const loginRes = await origFetch(`${srv.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl },
      body: JSON.stringify({ token: pass }),
    });
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    await origFetch(`${srv.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
      body: JSON.stringify({
        revision: 0,
        state: {
          revision: 0,
          projects: [
            { id: 'p_open', num: 1, name: '公开普通项目', type: '客户方案交流', stage: '方案编制', status: 'active' },
            {
              id: 'p_secret',
              num: 2,
              name: '机密客户报价项目',
              type: '技术标书撰写',
              stage: '标书编制',
              status: 'active',
              aiScopePolicy: { forbidCrossProject: true, excludeFromGlobalAi: true },
            },
          ],
          tasks: [
            { id: 't_open', projectId: 'p_open', title: '公开任务', status: 'todo', due: '2026-12-21' },
            { id: 't_secret', projectId: 'p_secret', title: '机密报价任务SECRET_999', status: 'todo', due: '2026-12-21' },
          ],
          notes: [],
          events: [],
          inbox: [],
          settings: {},
        },
      }),
    });

    // Mock upstream Hermes fetch only for mockHermesUrl
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(mockHermesUrl)) {
        capturedBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ reply: 'ok', suggestions: [] }) } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, init);
    };

    // 1. Cross-project referencing p_secret must fail with 400 cross_project_forbidden
    const badCross = await origFetch(`${srv.baseUrl}/api/extra/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
      body: JSON.stringify({
        projectId: 'p_open',
        message: '参考一下那个项目',
        crossProjectIds: ['p_secret'],
        crossProjectConfirmed: true,
      }),
    });
    assert.equal(badCross.status, 400);
    const badCrossJson = await badCross.json();
    assert.equal(badCrossJson.error.code, 'cross_project_forbidden');

    // 2. Global 'today' generation must NOT include p_secret or SECRET_999
    const genToday = await origFetch(`${srv.baseUrl}/api/extra/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
      body: JSON.stringify({ projectId: '', kind: 'today' }),
    });
    assert.equal(genToday.status, 200);
    assert.equal(capturedBodies.length, 1);
    const serialized = JSON.stringify(capturedBodies[0]);
    assert.equal(serialized.includes('机密客户报价项目'), false);
    assert.equal(serialized.includes('SECRET_999'), false);
    assert.equal(serialized.includes('公开普通项目'), true);
  } finally {
    globalThis.fetch = origFetch;
    await srv.close();
    rmSync(passDir, { recursive: true, force: true });
  }
});
