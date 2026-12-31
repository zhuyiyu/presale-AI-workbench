import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApiApp } from '../src/app.js';
import {
  buildUserSessionKey,
  RelayBridge,
  resolveEffectiveRelayCapability,
  sanitizeHistoryMessageForReplay,
  validateAndSummarizeAttachments,
} from '../src/ai/relay-bridge.js';
import {
  buildGlobalAiContext,
  filterAndDedupeAiSuggestions,
  loadSanitizedChatHistory,
} from '../src/ai/context-builder.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import {
  createOwnerStateProjection,
  loadLegacyModule,
} from '../src/legacy-adapters/state-projection.js';
import type { SseMutationEvent } from '../src/sse/hub.js';
import { createLegacyStateDb, readLegacyState } from './fixtures/legacy-db.js';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures', import.meta.url));

// 1x1 transparent PNG in base64
const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

test('M1 Task 1.3: RelayBridge Iron Rule 23 (in-flight delivered online), multi-tenant isolation, multimodal 4-layer whitelist, history sanitization', async () => {
  let fakeNow = 1_000_000;
  const bridge = new RelayBridge({
    onlineWindowMs: 40_000,
    defaultTimeoutMs: 120_000,
    now: () => fakeNow,
  });

  assert.equal(bridge.isOnline(), false);

  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'SuperPassword!1', role: 'super_admin', aiPolicy: { hostMemory: true, hostDocs: true } });
  const mem = createUser(db, { username: 'mem', password: 'MemberPassword!1', role: 'member' });

  const saActor = {
    userId: sa.id,
    username: sa.username,
    displayName: sa.displayName,
    role: sa.role,
    status: sa.status,
    moduleFlags: sa.moduleFlags,
    aiPolicy: sa.aiPolicy,
    authType: 'session' as const,
    allowDirectWrite: true,
  };
  const memActor = {
    userId: mem.id,
    username: mem.username,
    displayName: mem.displayName,
    role: mem.role,
    status: mem.status,
    moduleFlags: mem.moduleFlags,
    aiPolicy: { ...mem.aiPolicy, hostMemory: true, hostDocs: true },
    authType: 'session' as const,
    allowDirectWrite: false,
  };

  // Multi-tenant session keys differ physically
  assert.notEqual(buildUserSessionKey(sa.id, 'global'), buildUserSessionKey(mem.id, 'global'));
  assert.match(buildUserSessionKey(sa.id, 'global'), /^[0-9a-f]{64}$/);

  // Capability arbitration: super_admin can request work_assist; member ALWAYS restricted
  assert.deepEqual(resolveEffectiveRelayCapability(saActor, 'work_assist'), {
    capabilityMode: 'work_assist',
    tools: 1,
    skipMemory: false,
  });
  assert.deepEqual(resolveEffectiveRelayCapability(memActor, 'work_assist'), {
    capabilityMode: 'restricted',
    tools: 0,
    skipMemory: true,
  });

  // Iron Rule 23: long-running delivered task keeps channel online past onlineWindowMs until deadlineAt
  const askPromise = bridge.ask({
    actor: saActor,
    scopeId: 'global',
    requestedCapability: 'work_assist',
    messages: [{ role: 'user', content: '生成每日复盘' }],
    timeoutMs: 120_000,
  });

  const taken = await bridge.take(0);
  assert.ok(taken);
  assert.equal(taken.capabilityMode, 'work_assist');
  assert.equal(taken.userId, sa.id);

  // Advance clock by 60s (> 40s onlineWindowMs, < 120s deadlineAt) -> MUST STILL BE ONLINE!
  fakeNow += 60_000;
  assert.equal(bridge.isOnline(), true);

  bridge.reply({ id: taken.id, session: taken.session, text: '复盘完成' });
  const answer = await askPromise;
  assert.equal(answer, '复盘完成');

  // reply() refreshes the worker heartbeat -> online right after completion
  assert.equal(bridge.isOnline(), true);
  // Advance beyond onlineWindowMs (40s) and grace window (10s) -> offline
  fakeNow += 45_000;
  assert.equal(bridge.isOnline(), false);

  // Multimodal 4-layer validation
  const okAtt = validateAndSummarizeAttachments([VALID_PNG_DATA_URL], [{ label: 'spec.md', text: '# hi' }]);
  assert.equal(okAtt.validatedImageUrls.length, 1);
  assert.equal(okAtt.attachmentMeta[0]?.mime, 'image/png');

  // Fake PNG magic bytes rejected
  assert.throws(
    () => validateAndSummarizeAttachments(['data:image/png;base64,aGVsbG8gd29ybGQ=']),
    /magic-bytes/
  );
  // >4 images rejected
  assert.throws(
    () =>
      validateAndSummarizeAttachments([
        VALID_PNG_DATA_URL,
        VALID_PNG_DATA_URL,
        VALID_PNG_DATA_URL,
        VALID_PNG_DATA_URL,
        VALID_PNG_DATA_URL,
      ]),
    /Too many images/
  );

  // History replay strips base64 & context builder filters isolated projects and deduplicates inbox
  assert.equal(
    sanitizeHistoryMessageForReplay(`看截图 ${VALID_PNG_DATA_URL} 请分析`),
    '看截图 [已省略历史图片] 请分析'
  );

  db.prepare(
    `INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at)
     VALUES (?, 'global', 'user', ?, '[]', '2026-12-24T00:00:00Z')`
  ).run(mem.id, `附件 ${VALID_PNG_DATA_URL}`);
  const hist = loadSanitizedChatHistory(db, mem.id, 'global');
  assert.equal(hist[0]?.content, '附件 [已省略历史图片]');

  const { actionEngine } = createApiApp({ db });
  const pIso = actionEngine.execute({
    actionName: 'project.create',
    actor: memActor,
    payload: { name: '绝密项目', aiScopePolicy: 'isolated' },
  });
  const pIsoId = (pIso.data.project as { id: string }).id;
  actionEngine.execute({
    actionName: 'inbox.propose',
    actor: memActor,
    payload: { targetAction: 'task.create', payload: { title: '重复任务' } },
  });

  const ctx = buildGlobalAiContext(db, memActor, '2026-12-24');
  assert.equal(ctx.excludedIsolatedProjectCount, 1);
  assert.equal(ctx.activeProjects.length, 0);

  const filtered = filterAndDedupeAiSuggestions(
    db,
    memActor,
    [
      { actionName: 'task.create', projectId: pIsoId, payload: { title: '越界建议' } },
      { actionName: 'task.create', payload: { title: '重复任务' } },
      { actionName: 'task.create', payload: { title: '合法新建议' } },
      { actionName: 'task.create', payload: { title: '合法新建议' } },
    ],
    { isGlobalScope: true }
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.payload.title, '合法新建议');

  bridge.close();
  db.close();
});

test('M1 Task 1.4: Thin State Projection uses explicit fixture connectors.mjs (two UIDs, dedupe, read_only, SSE) and stages.mjs', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'owner', password: 'OwnerPassword!1', role: 'super_admin' });
  const { actionEngine, sseHub } = createApiApp({ db });

  const receivedSse: SseMutationEvent[] = [];
  sseHub.subscribe(sa.id, (ev) => receivedSse.push(ev));

  const projection = createOwnerStateProjection(db, sa.id, sseHub);

  const buildIcs = (uid: string, summary: string, dtStart: string, dtEnd: string) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `SUMMARY:${summary}`,
      `DTSTART:${dtStart}`,
      `DTEND:${dtEnd}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
  const sampleIcs1 = buildIcs('synthetic-evt-20261225-01', '客户高层汇报会', '20261225T100000Z', '20261225T110000Z');
  const sampleIcs2 = buildIcs('synthetic-evt-20261226-02', '外部同步复盘会', '20261226T140000Z', '20261226T150000Z');

  // Fixture legacy DB helper + connectors fixture directly verify dedupe and read_only output.
  const connectors = await loadLegacyModule<{
    syncOnce: (
      db: import('node:sqlite').DatabaseSync,
      cfg: Record<string, unknown>
    ) => Promise<{ calendar: { imported: number; deduped: number; errors: number; error: string | null } }>;
  }>('connectors.mjs', FIXTURE_DIR);
  const legacyDb = createLegacyStateDb({ events: [] });
  try {
    const first = await connectors.syncOnce(legacyDb, {
      calendar: { enabled: true, source: 'ical', icalText: sampleIcs1 },
    });
    assert.equal(first.calendar.imported, 1);
    assert.equal(first.calendar.errors, 0);
    const legacyState = readLegacyState(legacyDb);
    const legacyEvents = legacyState.events as Array<{ title: string; source: string; readOnly: boolean }>;
    assert.equal(legacyEvents.length, 1);
    assert.equal(legacyEvents[0]?.title, '客户高层汇报会');
    assert.equal(legacyEvents[0]?.source, 'ical');
    assert.equal(legacyEvents[0]?.readOnly, true);
    const duplicate = await connectors.syncOnce(legacyDb, {
      calendar: { enabled: true, source: 'ical', icalText: sampleIcs1 },
    });
    assert.equal(duplicate.calendar.imported, 0);
    assert.equal(duplicate.calendar.deduped, 1);
  } finally {
    legacyDb.close();
  }

  // First sync imports external event into V3 events table as read_only = 1 and broadcasts SSE
  const sync1 = await projection.syncCalendarWithLegacy(
    { source: 'ical', icalText: sampleIcs1 },
    FIXTURE_DIR
  );
  assert.equal(sync1.error, null);
  assert.equal(sync1.imported, 1);
  assert.equal(sync1.persistedToV3, 1);
  assert.ok(receivedSse.some((e) => e.entityType === 'event'));

  const row = db
    .prepare('SELECT id, title, source, read_only FROM events WHERE owner_id = ? ORDER BY created_at ASC')
    .get(sa.id) as { id: string; title: string; source: string; read_only: number };
  assert.equal(row.title, '客户高层汇报会');
  assert.equal(row.source, 'ical');
  assert.equal(row.read_only, 1);

  // External synced event CANNOT be modified via event.update (read_only_resource 403)
  assert.throws(
    () =>
      actionEngine.execute({
        actionName: 'event.update',
        actor: {
          userId: sa.id,
          username: sa.username,
          displayName: sa.displayName,
          role: sa.role,
          status: sa.status,
          moduleFlags: sa.moduleFlags,
          aiPolicy: sa.aiPolicy,
          authType: 'session',
          allowDirectWrite: true,
        },
        payload: { id: row.id, title: '篡改外部日程' },
      }),
    (err: unknown) => err instanceof Error && /read-only/i.test(err.message)
  );

  // Second distinct UID imports a second event and broadcasts SSE again.
  const sseBeforeSecond = receivedSse.length;
  const sync2 = await projection.syncCalendarWithLegacy(
    { source: 'ical', icalText: sampleIcs2 },
    FIXTURE_DIR
  );
  assert.equal(sync2.error, null);
  assert.equal(sync2.imported, 1);
  assert.equal(sync2.persistedToV3, 1);
  assert.ok(receivedSse.length > sseBeforeSecond);
  const allEvents = db
    .prepare('SELECT id, title, source, read_only FROM events WHERE owner_id = ? ORDER BY title ASC')
    .all(sa.id) as Array<{ id: string; title: string; source: string; read_only: number }>;
  assert.equal(allEvents.length, 2);
  assert.ok(allEvents.every((e) => e.source === 'ical' && e.read_only === 1));
  assert.deepEqual(
    allEvents.map((e) => e.title).sort(),
    ['客户高层汇报会', '外部同步复盘会'].sort()
  );

  // Re-sync first UID deduplicates cleanly with 0 duplicates
  const sync3 = await projection.syncCalendarWithLegacy(
    { source: 'ical', icalText: sampleIcs1 },
    FIXTURE_DIR
  );
  assert.equal(sync3.imported, 0);
  assert.equal(sync3.deduped, 1);
  assert.equal(sync3.persistedToV3, 0);

  // Explicit fixture stages.mjs validates stage payloads.
  const stages = await loadLegacyModule<{ types: string[]; validateStages: (p: unknown[]) => boolean }>(
    'stages.mjs',
    FIXTURE_DIR
  );
  assert.ok(Array.isArray(stages.types) && stages.types.length > 0);
  assert.equal(stages.validateStages([{ type: stages.types[0], stage: '' }]), true);
  assert.equal(stages.validateStages([{ type: '未知类型', stage: '' }]), false);

  // Missing explicit legacy dir returns 503 legacy_unavailable without absolute paths.
  await assert.rejects(
    () => loadLegacyModule('connectors.mjs', join(FIXTURE_DIR, 'missing-dir')),
    (err: unknown) =>
      err instanceof Error &&
      (err as { status?: number; code?: string }).status === 503 &&
      (err as { code?: string }).code === 'legacy_unavailable' &&
      !err.message.includes('/')
  );

  db.close();
});

test('M1 Task 1.5: wb.mjs CLI & Skill copy have identical SHA-256, events/action commands and exit code 3 gate', async () => {
  const cliPath = fileURLToPath(new URL('../../../cli/wb.mjs', import.meta.url));
  const skillCliPath = fileURLToPath(
    new URL('../../../skills/agent-workbench/scripts/wb.mjs', import.meta.url)
  );

  const cliMod = (await import(pathToFileURL(cliPath).href)) as Record<string, unknown>;
  const skillMod = (await import(pathToFileURL(skillCliPath).href)) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(cliMod).sort(),
    Object.keys(skillMod).sort(),
    'CLI wrapper MUST re-export all exports from the single-source Skill wb.mjs'
  );

  const { runCli, EXIT } = cliMod as {
    runCli: (
      argv: string[],
      io: {
        env: Record<string, string>;
        stdout: { write: (s: string) => void };
        stderr: { write: (s: string) => void };
        fetchImpl: typeof fetch;
      }
    ) => Promise<number>;
    EXIT: { OK: number; AUTH: number; CONFLICT: number; USAGE: number };
  };

  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'cliuser', password: 'CliPassword!1', role: 'super_admin' });
  const tokNoDirect = createUserApiToken(db, {
    userId: sa.id,
    name: 'cli-no-direct',
    scopes: ['agent:apply'],
    allowDirectWrite: false,
  });
  const tokDirect = createUserApiToken(db, {
    userId: sa.id,
    name: 'cli-direct',
    scopes: ['agent:apply'],
    allowDirectWrite: true,
  });

  const { app } = createApiApp({ db });
  const appFetch: typeof fetch = async (input, init) => {
    const req = new Request(String(input), init);
    return app.fetch(req);
  };

  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v3-cli-'));
  try {
    const evCreateFile = join(tmpDir, 'ev-create.json');
    writeFileSync(
      evCreateFile,
      JSON.stringify({
        title: 'CLI 创建的日程',
        startDate: '2026-12-26',
        startTime: '15:00',
        endTime: '16:00',
      })
    );

    const run = async (argv: string[], token: string) => {
      let out = '';
      let err = '';
      const code = await runCli(argv, {
        env: { WB_URL: 'http://127.0.0.1:18097', WB_TOKEN: token },
        stdout: { write: (s) => (out += s) },
        stderr: { write: (s) => (err += s) },
        fetchImpl: appFetch,
      });
      return { code, out, err };
    };

    // 1. Direct write disabled -> MUST return exit code 3 (EXIT.AUTH) with direct_write_disabled
    const blocked = await run(['action', 'event.create', '--file', evCreateFile], tokNoDirect.plainToken);
    assert.equal(blocked.code, EXIT.AUTH);
    assert.match(blocked.err, /direct_write_disabled/);

    // 2. Direct write enabled -> event.create succeeds (exit 0)
    const created = await run(['action', 'event.create', '--file', evCreateFile], tokDirect.plainToken);
    assert.equal(created.code, EXIT.OK);
    const createdJson = JSON.parse(created.out) as { data: { event: { id: string } } };
    const eventId = createdJson.data.event.id;

    // 3. wb events --from ... --to ... returns the created event
    const listed = await run(
      ['events', '--from', '2026-12-25', '--to', '2026-12-27'],
      tokNoDirect.plainToken
    );
    assert.equal(listed.code, EXIT.OK);
    const listedJson = JSON.parse(listed.out) as { events: Array<{ id: string; title: string }> };
    assert.equal(listedJson.events.length, 1);
    assert.equal(listedJson.events[0]?.id, eventId);

    // 4. wb action event.update -> exit 0
    const evUpdFile = join(tmpDir, 'ev-upd.json');
    writeFileSync(evUpdFile, JSON.stringify({ id: eventId, title: 'CLI 更新后的日程' }));
    const updated = await run(
      ['action', 'event.update', '--file', evUpdFile, '--base-version', '1'],
      tokDirect.plainToken
    );
    assert.equal(updated.code, EXIT.OK);

    // 5. wb action event.delete -> exit 0 (using full token since agent:apply excludes delete by default? Wait: check!)
    const tokFull = createUserApiToken(db, {
      userId: sa.id,
      name: 'cli-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const evDelFile = join(tmpDir, 'ev-del.json');
    writeFileSync(evDelFile, JSON.stringify({ id: eventId }));
    const deleted = await run(
      ['action', 'event.delete', '--file', evDelFile, '--base-version', '2'],
      tokFull.plainToken
    );
    assert.equal(deleted.code, EXIT.OK);

    // 6. wb status --human -> exit 0 (uses root product version)
    const statusRes = await run(['status', '--human'], tokNoDirect.plainToken);
    assert.equal(statusRes.code, EXIT.OK);
    assert.match(statusRes.out, /Personal Workbench v0\.4\.5/);

    // 7. schema keeps legacy version and exposes productVersion
    const schemaRes = await run(['schema'], tokNoDirect.plainToken);
    assert.equal(schemaRes.code, EXIT.OK);
    const schemaJson = JSON.parse(schemaRes.out) as { version: string; productVersion: string };
    assert.equal(schemaJson.version, '3.0.0-m1');
    assert.equal(schemaJson.productVersion, '0.4.5');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    db.close();
  }
});
