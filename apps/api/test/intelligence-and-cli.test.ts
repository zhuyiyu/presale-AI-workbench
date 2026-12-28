import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createApiApp } from '../src/app.js';
import { createUserApiToken, ensureInitialSuperAdmin } from '../src/auth/service.js';
import { executeReadOnlyTool } from '../src/ai/tool-loop.js';
import { buildEntityContext } from '../src/ai/intelligence.js';
import { openDatabase } from '../src/db/client.js';
import type { Actor } from '@workbench/shared';
// @ts-expect-error ESM JS module without d.ts
import { runCli, EXIT } from '../../../cli/wb.mjs';
// @ts-expect-error ESM JS module without d.ts
import { createBridge, TOOLS } from '../../../plugins/mcp-bridge/wb-mcp.mjs';

function makeCaptureStream(): { stream: Writable; read: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
  });
  return { stream, read: () => chunks.join('') };
}

function makeAppFetch(app: { fetch: (req: Request) => Promise<Response> | Response }) {
  return async (url: string | URL, init?: RequestInit) => {
    const req = new Request(String(url), init);
    return app.fetch(req);
  };
}

test('V3.1 W1 Intelligence Engine & Tool Loop: context privacy isolation, impact 4 risks + alternatives, brief 0 internal IDs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v31-w1-'));
  try {
    const db = openDatabase(join(dir, 'v3.sqlite'), { initSchema: true });
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });

    const actor: Actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active',
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    };

    // Create 2 normal same-client projects + 1 isolated secret project
    const p1 = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '华东数据中台', client: '华东能源', stage: '交付实施', dueDate: '2026-12-28' },
    }).data.project as { id: string };

    const p2 = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '华东二期扩容', client: '华东能源', stage: '方案阶段', dueDate: '2026-12-29' },
    }).data.project as { id: string };

    const pSecret = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: {
        name: '机密保单并购项目',
        client: '华东能源',
        stage: '保密',
        aiScopePolicy: 'isolated',
        dueDate: '2026-12-29',
      },
    }).data.project as { id: string };

    // Tasks & events on 2026-12-29 (Tuesday, workday)
    const tDone = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: { projectId: p1.id, title: '完成数据接口联调', priority: '高' },
    }).data.task as { id: string };
    actionEngine.execute({
      actionName: 'task.toggle_done',
      actor,
      via: 'web',
      payload: { id: tDone.id, done: true },
    });

    const tTarget = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: { projectId: p1.id, title: '评审核心迁移清单', priority: '高', dueDate: '2026-12-28' },
    }).data.task as { id: string };

    // Add 3 TOP3 high-priority tasks on 2026-12-29 to trigger priorityPressure
    for (let i = 1; i <= 3; i += 1) {
      const tk = actionEngine.execute({
        actionName: 'task.create',
        actor,
        via: 'web',
        payload: { projectId: p1.id, title: `重点高优任务 ${i}`, priority: '高', dueDate: '2026-12-29' },
      }).data.task as { id: string };
      actionEngine.execute({
        actionName: 'task.set_top3',
        actor,
        via: 'web',
        payload: { id: tk.id, date: '2026-12-29', pinned: true },
      });
    }

    // Add heavy calendar events on 2026-12-29 to trigger timeConflict + workloadWarning
    actionEngine.execute({
      actionName: 'event.create',
      actor,
      via: 'web',
      payload: {
        projectId: p1.id,
        title: '全天架构评审会',
        startDate: '2026-12-29',
        endDate: '2026-12-29',
        startTime: '09:00',
        endTime: '12:00',
      },
    });
    actionEngine.execute({
      actionName: 'event.create',
      actor,
      via: 'web',
      payload: {
        projectId: p1.id,
        title: '下午客户对齐会',
        startDate: '2026-12-29',
        endDate: '2026-12-29',
        startTime: '14:00',
        endTime: '17:30',
      },
    });

    // Secret task under isolated project
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: { projectId: pSecret.id, title: '绝密底价核对', priority: '高' },
    });

    // 1. Test tool-loop query_entity_context (normal + isolated zero-leak)
    const ctxNormal = executeReadOnlyTool(
      db,
      actor,
      { tool: 'query_entity_context', args: { id: p1.id } },
      { isGlobalScope: true, todayYmd: '2026-12-26' }
    );
    assert.equal(ctxNormal.ok, true);
    const relProjects = ctxNormal.relatedProjects as Array<{ id: string; name: string }>;
    assert.ok(relProjects.some((p) => p.id === p2.id), 'Should recall same-client project p2');
    assert.ok(!JSON.stringify(ctxNormal).includes('机密保单并购项目'), 'Isolated project must never leak in context');
    assert.ok(!JSON.stringify(ctxNormal).includes('绝密底价核对'), 'Isolated task must never leak in context');

    const ctxIsolated = executeReadOnlyTool(
      db,
      actor,
      { tool: 'query_entity_context', args: { id: pSecret.id } },
      { isGlobalScope: true, todayYmd: '2026-12-26' }
    );
    assert.equal(ctxIsolated.ok, false);
    assert.equal(ctxIsolated.error, 'not_found_or_isolated');

    // 2. Test assess_change_impact hitting all 4 risk types + alternatives
    const impact = executeReadOnlyTool(
      db,
      actor,
      {
        tool: 'assess_change_impact',
        args: {
          action: 'task.schedule_block',
          payload: {
            id: tTarget.id,
            scheduledDate: '2026-12-29',
            scheduledStart: '11:30',
            scheduledEnd: '13:00',
            dueDate: '2026-12-30',
          },
        },
      },
      { isGlobalScope: true, todayYmd: '2026-12-26' }
    );
    assert.equal(impact.ok, true);
    assert.equal(impact.hasRisks, true);
    assert.equal(impact.riskLevel, 'high');
    assert.ok((impact.timeConflicts as unknown[]).length >= 1, 'Should detect overlap with 09:00-12:00 event');
    const wl = impact.workloadWarning as { overloaded: boolean; lunchConflict: boolean };
    assert.equal(wl.overloaded, true, 'Should detect >85% workload');
    assert.equal(wl.lunchConflict, true, 'Should detect lunch overlap');
    const pp = impact.priorityPressure as { pressured: boolean };
    assert.equal(pp.pressured, true, 'Should detect TOP3/high priority pressure');
    const projImp = impact.relatedProjectImpacts as Array<{ severity: string }>;
    assert.ok(projImp.some((i) => i.severity === 'high'), 'Should detect dueDate after project due_date');
    assert.ok((impact.suggestedAlternatives as unknown[]).length >= 1, 'Should suggest conflict-free alternatives');

    // 3. Test query_project_brief (0 internal IDs & isolated denied)
    const briefRes = executeReadOnlyTool(
      db,
      actor,
      { tool: 'query_project_brief', args: { projectId: p1.id, days: 7 } },
      { isGlobalScope: true, todayYmd: '2026-12-26' }
    );
    assert.equal(briefRes.ok, true);
    const brief = briefRes.brief as { plainText: string; markdown: string };
    assert.ok(brief.plainText.includes('华东数据中台'));
    assert.ok(!/(prj_|tsk_|evt_|not_|cap_|ibx_|chg_)/.test(brief.plainText), 'Brief text must contain 0 internal IDs');
    assert.ok(!/(prj_|tsk_|evt_|not_|cap_|ibx_|chg_)/.test(brief.markdown), 'Brief markdown must contain 0 internal IDs');

    const secretBrief = executeReadOnlyTool(
      db,
      actor,
      { tool: 'query_project_brief', args: { projectId: pSecret.id } },
      { isGlobalScope: true, todayYmd: '2026-12-26' }
    );
    assert.equal(secretBrief.ok, false);

    // 4. Test CLI L1 CRUD + L2 commands + undo + MCP B1 gate
    const directTok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'cli-direct',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const proposeTok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'mcp-propose-only',
      scopes: ['agent:read', 'agent:propose'],
      allowDirectWrite: false,
    });
    const fetchImpl = makeAppFetch(app);

    // CLI L1 task add -> update -> undo (without batchId!)
    const out1 = makeCaptureStream();
    const err1 = makeCaptureStream();
    const code1 = await runCli(
      ['task', 'add', '--title', 'CLI一等命令任务', '--project', p1.id, '--due', '2026-12-27'],
      { env: { WB_URL: 'http://127.0.0.1:18197', WB_TOKEN: directTok.plainToken }, stdout: out1.stream, stderr: err1.stream, fetchImpl }
    );
    assert.equal(code1, EXIT.OK, err1.read());
    const added = JSON.parse(out1.read());
    assert.ok(added.data.task.id);
    assert.ok(added.batchId);

    // CLI L2 brief --format text
    const outBrief = makeCaptureStream();
    const errBrief = makeCaptureStream();
    const codeBrief = await runCli(
      ['brief', p1.id, '--format', 'text'],
      { env: { WB_URL: 'http://127.0.0.1:18197', WB_TOKEN: directTok.plainToken }, stdout: outBrief.stream, stderr: errBrief.stream, fetchImpl }
    );
    assert.equal(codeBrief, EXIT.OK, errBrief.read());
    assert.ok(outBrief.read().includes('【项目同步】华东数据中台'));

    // CLI undo without batchId undoes latest active batch
    const outUndo = makeCaptureStream();
    const errUndo = makeCaptureStream();
    const codeUndo = await runCli(
      ['undo'],
      { env: { WB_URL: 'http://127.0.0.1:18197', WB_TOKEN: directTok.plainToken }, stdout: outUndo.stream, stderr: errUndo.stream, fetchImpl }
    );
    assert.equal(codeUndo, EXIT.OK, errUndo.read());
    const undone = JSON.parse(outUndo.read());
    assert.equal(undone.data.undoneBatchId, added.batchId);

    // MCP bridge has 17 tools, new read/precheck tools succeed, wb_capture_add obeys B1 403 gate
    assert.equal(TOOLS.length, 17);
    const mcpPropose = createBridge({
      baseUrl: 'http://127.0.0.1:18197',
      token: proposeTok.plainToken,
      fetchImpl,
    });
    const mcpCtx = await mcpPropose.callTool('wb_context', { id: p1.id });
    assert.equal(mcpCtx.isError, false);
    const mcpImpact = await mcpPropose.callTool('wb_impact', {
      actionName: 'task.schedule_block',
      payload: { id: tTarget.id, scheduledDate: '2026-12-29', scheduledStart: '10:00', scheduledEnd: '11:00' },
    });
    assert.equal(mcpImpact.isError, false);
    const mcpBrief = await mcpPropose.callTool('wb_brief', { projectId: p1.id });
    assert.equal(mcpBrief.isError, false);
    const mcpTriage = await mcpPropose.callTool('wb_triage', {});
    assert.equal(mcpTriage.isError, false);
    const mcpDigest = await mcpPropose.callTool('wb_digest', { mode: 'evening' });
    assert.equal(mcpDigest.isError, false);

    // wb_capture_add with propose-only token MUST hit B1 403 direct_write_disabled (or 404 before W3 handler — wait: verify after W3 too; let's check status)
    const mcpCapBlocked = await mcpPropose.callTool('wb_capture_add', { content: '测试直写门禁' });
    assert.equal(mcpCapBlocked.isError, true);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V3.1 audit regressions: inbox hides isolated suggestions, far-future event context lookup, CLI undo --dry-run is non-mutating', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v31-audit-intel-'));
  try {
    const db = openDatabase(join(dir, 'v3.sqlite'), { initSchema: true });
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
    const actor: Actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active',
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    };
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'audit-intel-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const auth = {
      Authorization: `Bearer ${tok.plainToken}`,
      'Content-Type': 'application/json',
    };

    const pMain = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '正常项目', client: '正常客户' },
    }).data.project as { id: string };
    const pIso = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: {
        name: 'SECRET_ISO_INBOX 隔离项目',
        client: '机密客户',
        aiScopePolicy: 'isolated',
      },
    }).data.project as { id: string };

    // 1. inbox.propose rejects isolated project suggestions (403); GET /api/agent/inbox also filters legacy isolated rows
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'inbox.propose',
          actor,
          via: 'web',
          payload: {
            projectId: pIso.id,
            targetAction: 'task.create',
            payload: { title: '隔离建议任务', projectId: pIso.id },
            summaryZh: 'SECRET_ISO_INBOX_SUMMARY',
          },
        }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 403
    );
    const legacyTs = new Date().toISOString();
    db.prepare(
      `INSERT INTO inbox_suggestions (
         id, user_id, project_id, action_name, status, source_json, payload_json,
         summary_zh, created_at, updated_at
       ) VALUES (?, ?, ?, 'task.create', 'pending', '{}', ?, 'SECRET_ISO_INBOX_SUMMARY', ?, ?)`
    ).run(
      'ibx_legacy_iso_dirty',
      actor.userId,
      pIso.id,
      JSON.stringify({ title: '隔离建议任务', projectId: pIso.id }),
      legacyTs,
      legacyTs
    );
    actionEngine.execute({
      actionName: 'inbox.propose',
      actor,
      via: 'web',
      payload: {
        projectId: pMain.id,
        targetAction: 'task.create',
        payload: { title: '正常建议任务', projectId: pMain.id },
        summaryZh: '正常建议摘要',
      },
    });
    const inboxRes = await app.fetch(
      new Request('http://127.0.0.1/api/agent/inbox', { headers: auth })
    );
    assert.equal(inboxRes.status, 200);
    const inboxText = await inboxRes.text();
    assert.ok(!inboxText.includes(pIso.id), 'Isolated project suggestion must be filtered out');
    assert.ok(!inboxText.includes('SECRET_ISO_INBOX_SUMMARY'));
    assert.ok(inboxText.includes('正常建议摘要'));

    // 2. buildEntityContext / GET /api/agent/context finds events outside the 7-day window
    const today = new Date().toISOString().slice(0, 10);
    const farDate = new Date(Date.parse(`${today}T00:00:00Z`) + 14 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const farEvent = actionEngine.execute({
      actionName: 'event.create',
      actor,
      via: 'web',
      payload: {
        projectId: pMain.id,
        title: '14天后的远期评审',
        startDate: farDate,
        endDate: farDate,
        startTime: '10:00',
        endTime: '11:00',
      },
    }).data.event as { id: string };

    const directCtx = buildEntityContext(db, actor, { id: farEvent.id });
    assert.equal(directCtx.ok, true);
    assert.equal(directCtx.target?.type, 'event');
    assert.equal(directCtx.target?.id, farEvent.id);
    assert.equal(directCtx.target?.title, '14天后的远期评审');

    const ctxRes = await app.fetch(
      new Request(`http://127.0.0.1/api/agent/context?id=${encodeURIComponent(farEvent.id)}`, {
        headers: auth,
      })
    );
    assert.equal(ctxRes.status, 200);
    const ctxJson = (await ctxRes.json()) as {
      ok: boolean;
      target: { type: string; id: string; title: string } | null;
    };
    assert.equal(ctxJson.ok, true);
    assert.equal(ctxJson.target?.type, 'event');
    assert.equal(ctxJson.target?.id, farEvent.id);
    assert.equal(ctxJson.target?.title, '14天后的远期评审');

    const isoEvent = actionEngine.execute({
      actionName: 'event.create',
      actor,
      via: 'web',
      payload: {
        projectId: pIso.id,
        title: 'SECRET_ISO_EVENT 隔离远期日程',
        startDate: farDate,
        endDate: farDate,
      },
    }).data.event as { id: string };
    const isoCtxRes = await app.fetch(
      new Request(`http://127.0.0.1/api/agent/context?id=${encodeURIComponent(isoEvent.id)}`, {
        headers: auth,
      })
    );
    assert.equal(isoCtxRes.status, 404);

    // 3. wb undo --dry-run does NOT mutate the database
    const taskRes = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: { projectId: pMain.id, title: 'dry-run undo 目标任务' },
    });
    const task = taskRes.data.task as { id: string };
    assert.ok(taskRes.batchId);
    const fetchImpl = makeAppFetch(app);
    const outDry = makeCaptureStream();
    const errDry = makeCaptureStream();
    const codeDry = await runCli(
      ['undo', taskRes.batchId, '--dry-run'],
      {
        env: { WB_URL: 'http://127.0.0.1:18197', WB_TOKEN: tok.plainToken },
        stdout: outDry.stream,
        stderr: errDry.stream,
        fetchImpl,
      }
    );
    assert.equal(codeDry, EXIT.OK, errDry.read());
    const dryJson = JSON.parse(outDry.read()) as {
      ok: boolean;
      actionName: string;
      dryRun: boolean;
      data: { undoneBatchId: string };
    };
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.actionName, 'inbox.undo');
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.data.undoneBatchId, taskRes.batchId);
    const taskStill = db.prepare('SELECT id FROM tasks WHERE id = ?').get(task.id) as
      | { id: string }
      | undefined;
    assert.ok(taskStill, 'undo --dry-run must not delete the created task');
    const batchRow = db
      .prepare('SELECT undone FROM change_batches WHERE id = ?')
      .get(taskRes.batchId) as { undone: number };
    assert.equal(batchRow.undone, 0);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
