import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { createApiApp } from '../src/app.js';
import { RelayBridge, type RelayDispatchPayload } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

type Db = ReturnType<typeof openDatabase>;
const hdr = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
const putDay = (db: Db, u: string, d: string, a: unknown, p: Record<string, unknown> = {}) =>
  db.prepare('INSERT INTO learning_days (user_id, day, article_json, progress_json, status) VALUES (?, ?, ?, ?, ?)')
    .run(u, d, JSON.stringify(a), JSON.stringify(p), 'ready');
const readProgress = (db: Db, u: string, d: string) =>
  (db.prepare('SELECT progress_json FROM learning_days WHERE user_id = ? AND day = ?').get(u, d) as { progress_json: string } | undefined)?.progress_json;
const taskText = (t: RelayDispatchPayload) => t.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');

async function startEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-learn-rework-'));
  const dbPath = join(dir, 'test.sqlite');
  const db = openDatabase(dbPath, { initSchema: true });
  const db2 = openDatabase(dbPath);
  const user = createUser(db, { username: 'rework-u', password: 'owner-pass-123', role: 'super_admin' });
  const token = createUserApiToken(db, { userId: user.id, name: 't', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const bridge = new RelayBridge({ ownerUserId: user.id });
  const server = await new Promise<ReturnType<typeof serve>>((res) => {
    const s = serve({ fetch: createApiApp({ db, relayBridge: bridge }).app.fetch, hostname: '127.0.0.1', port: 0 }, () => res(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let dispatches = 0;
  const origAsk = bridge.ask.bind(bridge);
  (bridge as unknown as { ask: typeof bridge.ask }).ask = ((o: Parameters<typeof bridge.ask>[0]) => { dispatches += 1; return origAsk(o); }) as typeof bridge.ask;
  await bridge.take(0);
  const ask = (body: Record<string, unknown>) =>
    fetch(`${baseUrl}/api/learning/ask`, { method: 'POST', headers: hdr(token), body: JSON.stringify(body) });
  return {
    db, db2, user, token, bridge, baseUrl, ask, dispatches: () => dispatches,
    async close() {
      await bridge.close();
      await new Promise<void>((done) => server.close(() => done()));
      db2.close(); db.close(); rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('rejects empty items collection and initial canonical-key ambiguity across all entry points', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  putDay(env.db, env.user.id, '2026-12-10', { items: [], content: 'RESIDUAL' });
  putDay(env.db, env.user.id, '2026-12-12', { items: [{ id: 'one', title: 'P1', content: 'BODY_ONE' }, { id: 'two', title: 'P2', content: 'BODY_TWO' }] });
  putDay(env.db, env.user.id, '2026-12-12#one', { title: 'S1', content: 'STANDALONE_ONE' });
  putDay(env.db, env.user.id, '2026-12-12#two', { title: 'S2', content: 'STANDALONE_TWO' });
  assert.equal((await env.ask({ day: '2026-12-10', question: 'Q' })).status, 404);
  assert.equal(readProgress(env.db, env.user.id, '2026-12-10'), '{}');
  for (const payload of [{ day: '2026-12-12#one', question: 'Q1' }, { day: '2026-12-12', question: 'Q2' }, { day: '2026-12-12', quote: 'BODY_TWO', question: 'Q3' }]) {
    const res = await env.ask(payload);
    assert.equal(res.status, 409, JSON.stringify(payload));
    assert.equal(((await res.json()) as { code?: string }).code, 'ambiguous_learning_day');
  }
  assert.equal(env.dispatches(), 0);
});

test('dual-connection article replacement and mid-flight ambiguity return 409 without writing', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  putDay(env.db, env.user.id, '2026-12-13', { items: [{ id: 'a', title: 'T', content: 'PARENT' }] }, { byId: { a: { note: 'keep' } } });
  const beforeReplace = readProgress(env.db, env.user.id, '2026-12-13');
  const r1P = env.ask({ day: '2026-12-13#a', question: 'Q1' });
  const t1 = await env.bridge.take(2000); assert.ok(t1);
  env.db2.prepare('UPDATE learning_days SET article_json = ? WHERE user_id = ? AND day = ?')
    .run(JSON.stringify({ items: [{ id: 'a', title: 'T', content: 'REPLACED' }] }), env.user.id, '2026-12-13');
  env.bridge.reply({ id: t1.id, session: t1.session, text: 'STALE_ANSWER' });
  assert.equal((await r1P).status, 409);
  assert.equal(readProgress(env.db2, env.user.id, '2026-12-13'), beforeReplace);

  putDay(env.db, env.user.id, '2026-12-16', { items: [{ id: 'a', title: 'T', content: 'PARENT' }] }, { byId: { a: { note: 'v0' } } });
  env.db2.exec('PRAGMA busy_timeout = 0');
  const origPrepare = env.db.prepare.bind(env.db);
  let raced = false, blocked = false;
  (env.db as unknown as { prepare: typeof env.db.prepare }).prepare = ((sql: string) => {
    if (!raced && sql.includes('UPDATE learning_days SET progress_json')) {
      raced = true;
      try { env.db2.prepare('UPDATE learning_days SET article_json = ? WHERE user_id = ? AND day = ?').run(JSON.stringify({ items: [{ id: 'a', title: 'T', content: 'REPLACED_MID' }] }), env.user.id, '2026-12-16'); } catch { blocked = true; }
    }
    return origPrepare(sql);
  }) as typeof env.db.prepare;
  const rRaceP = env.ask({ day: '2026-12-16#a', question: 'QR' });
  const tRace = await env.bridge.take(2000); assert.ok(tRace);
  env.bridge.reply({ id: tRace.id, session: tRace.session, text: 'RACE_ANSWER' });
  const rRace = await rRaceP;
  (env.db as unknown as { prepare: typeof env.db.prepare }).prepare = origPrepare;
  assert.equal(raced && (blocked || rRace.status === 409), true);

  putDay(env.db, env.user.id, '2026-12-14', { items: [{ id: 'one', title: 'P', content: 'ORIG' }] });
  const r2P = env.ask({ day: '2026-12-14#one', question: 'Q2' });
  const t2 = await env.bridge.take(2000); assert.ok(t2);
  putDay(env.db2, env.user.id, '2026-12-14#one', { title: 'DUP', content: 'CONFLICT' });
  env.bridge.reply({ id: t2.id, session: t2.session, text: 'AMBIGUOUS_ANSWER' });
  const r2 = await r2P;
  assert.equal(r2.status, 409);
  assert.equal(((await r2.json()) as { code?: string }).code, 'ambiguous_learning_day');
  assert.equal(readProgress(env.db2, env.user.id, '2026-12-14'), '{}');
  assert.equal(readProgress(env.db2, env.user.id, '2026-12-14#one'), '{}');
});

test('preserves concurrent note and isolates reverse-order two-card replies', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  putDay(env.db, env.user.id, '2026-12-15', { items: [{ id: 'a', title: 'A', content: 'CONTENT_ALPHA' }, { id: 'b', title: 'B', content: 'CONTENT_BETA' }] });
  const pA = env.ask({ day: '2026-12-15#a', question: 'QA' });
  const pB = env.ask({ day: '2026-12-15#b', question: 'QB' });
  const t1 = await env.bridge.take(2000), t2 = await env.bridge.take(2000);
  assert.ok(t1 && t2);
  const taskA = taskText(t1).includes('CONTENT_ALPHA') ? t1 : t2;
  const taskB = taskA === t1 ? t2 : t1;
  assert.ok(taskText(taskA).includes('CONTENT_ALPHA') && taskText(taskB).includes('CONTENT_BETA'));
  const noteRes = await fetch(`${env.baseUrl}/api/learning/${encodeURIComponent('2026-12-15#a')}/progress`, { method: 'POST', headers: hdr(env.token), body: JSON.stringify({ note: 'live-note' }) });
  assert.equal(noteRes.status, 200);
  env.bridge.reply({ id: taskB.id, session: taskB.session, text: 'REPLY_BETA' });
  assert.equal((await pB).status, 200);
  env.bridge.reply({ id: taskA.id, session: taskA.session, text: 'REPLY_ALPHA' });
  assert.equal((await pA).status, 200);
  const prog = JSON.parse(readProgress(env.db, env.user.id, '2026-12-15')!) as { byId: Record<string, { note?: string; chat?: Array<{ content: string }> }> };
  assert.equal(prog.byId.a?.note, 'live-note');
  assert.deepEqual(prog.byId.a?.chat?.map((m) => m.content), ['QA', 'REPLY_ALPHA']);
  assert.deepEqual(prog.byId.b?.chat?.map((m) => m.content), ['QB', 'REPLY_BETA']);
});

// ---------------------------------------------------------------------------
// Round-2 independent probes (arbitration matrix rows 24-29), appended after the
// extracted first-round tests above. Original assertions, timeouts and fixtures
// above are preserved verbatim.
// ---------------------------------------------------------------------------

test('missing day, non-expandable items and per-entry-point same-key duplication stay 404/409 with zero dispatch', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  // 初始不存在 → 404, zero dispatch, zero write-back
  const missing = await env.ask({ day: '2026-12-30', question: 'NO_ROW_Q' });
  assert.equal(missing.status, 404);
  // 存在集合但无有效项 → 404, never falls back to the residual root body
  putDay(env.db, env.user.id, '2026-12-28', { items: [null, 'x', 7], content: 'RESIDUAL_INVALID' });
  const invalid = await env.ask({ day: '2026-12-28', question: 'INVALID_Q' });
  assert.equal(invalid.status, 404);
  assert.equal(readProgress(env.db, env.user.id, '2026-12-28'), '{}');
  // 同键重复（生成键冲突）× 显式键 / 裸日首卡 / 唯一引用 → 409 ambiguous_learning_day
  putDay(env.db, env.user.id, '2026-12-29', { items: [{ title: 'DupA', body: 'DUP_QUOTE_TARGET' }, { id: 'c1', title: 'DupB', body: 'DUP_OTHER' }] });
  for (const payload of [
    { day: '2026-12-29#c1', question: 'DUP_EXPLICIT' },
    { day: '2026-12-29', question: 'DUP_BARE' },
    { day: '2026-12-29', quote: 'DUP_QUOTE_TARGET', question: 'DUP_QUOTED' },
  ]) {
    const res = await env.ask(payload);
    assert.equal(res.status, 409, JSON.stringify(payload));
    assert.equal(((await res.json()) as { code?: string }).code, 'ambiguous_learning_day');
  }
  assert.equal(env.dispatches(), 0);
  assert.equal(readProgress(env.db, env.user.id, '2026-12-29'), '{}');
  assert.equal(readProgress(env.db, env.user.id, '2026-12-28'), '{}');
});

test('second-connection same-ID body swap and parent-delete standalone-swap each end 409 with no new chat on either source', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  // Case 1: first query reads the value, then a second connection swaps the same-ID body.
  putDay(env.db, env.user.id, '2026-12-20', { items: [{ id: 'x', title: 'X1', content: 'BODY_V1' }] }, { byId: { x: { note: 'KEEP_X' } } });
  const beforeSwap = readProgress(env.db, env.user.id, '2026-12-20');
  const pSwap = env.ask({ day: '2026-12-20#x', question: 'SWAP_Q' });
  const tSwap = await env.bridge.take(2000); assert.ok(tSwap);
  // only the first-bound original body may be dispatched, never the replacement
  assert.ok(taskText(tSwap).includes('BODY_V1'));
  assert.equal(taskText(tSwap).includes('BODY_V2'), false);
  // WAL barrier: the second connection's swap commits before the reply triggers write-back
  env.db2.prepare('UPDATE learning_days SET article_json = ? WHERE user_id = ? AND day = ?')
    .run(JSON.stringify({ items: [{ id: 'x', title: 'X2', content: 'BODY_V2' }] }), env.user.id, '2026-12-20');
  env.bridge.reply({ id: tSwap.id, session: tSwap.session, text: 'SWAP_REPLY' });
  assert.equal((await pSwap).status, 409);
  assert.equal(readProgress(env.db, env.user.id, '2026-12-20'), beforeSwap);

  // Case 2: delete the parent row and insert an independent row under the same key.
  putDay(env.db, env.user.id, '2026-12-21', { items: [{ id: 'k', title: 'K1', content: 'K_PARENT_V1' }] }, { note: 'P_KEEP' });
  const pDel = env.ask({ day: '2026-12-21#k', question: 'DEL_Q' });
  const tDel = await env.bridge.take(2000); assert.ok(tDel);
  env.db2.prepare('DELETE FROM learning_days WHERE user_id = ? AND day = ?').run(env.user.id, '2026-12-21');
  putDay(env.db2, env.user.id, '2026-12-21#k', { title: 'K2', content: 'K_STANDALONE_V2' }, { note: 'S_KEEP' });
  env.bridge.reply({ id: tDel.id, session: tDel.session, text: 'DEL_REPLY' });
  const delRes = await pDel;
  assert.equal(delRes.status, 409);
  // zero new Q&A on either source: the parent stays deleted, the standalone keeps its committed progress
  assert.equal(env.db2.prepare('SELECT day FROM learning_days WHERE user_id = ? AND day = ?').get(env.user.id, '2026-12-21'), undefined);
  assert.equal(readProgress(env.db2, env.user.id, '2026-12-21#k'), JSON.stringify({ note: 'S_KEEP' }));
  // exactly one dispatch per ask, never a re-dispatch
  assert.equal(env.dispatches(), 2);
});

test('model-wait concurrent commits of replace, same-key insert and delete keep committed progress verbatim and return 409', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  // replace: concurrent progress commit survives byte-for-byte when the reply arrives
  putDay(env.db, env.user.id, '2026-12-22', { items: [{ id: 'm', title: 'M', content: 'M_V1' }] }, { byId: { m: { note: 'BASE' } } });
  const pR = env.ask({ day: '2026-12-22#m', question: 'R_Q' });
  const tR = await env.bridge.take(2000); assert.ok(tR);
  const concurrentProgress = JSON.stringify({ byId: { m: { note: 'CONCURRENT_NOTE', read: true } }, extra: 'KEEP_ME' });
  env.db2.prepare('UPDATE learning_days SET article_json = ?, progress_json = ? WHERE user_id = ? AND day = ?')
    .run(JSON.stringify({ items: [{ id: 'm', title: 'M2', content: 'M_V2' }] }), concurrentProgress, env.user.id, '2026-12-22');
  env.bridge.reply({ id: tR.id, session: tR.session, text: 'R_REPLY' });
  assert.equal((await pR).status, 409);
  assert.equal(readProgress(env.db, env.user.id, '2026-12-22'), concurrentProgress);

  // same-key insert: new dual-source ambiguity → 409, concurrent parent progress preserved verbatim
  putDay(env.db, env.user.id, '2026-12-23', { items: [{ id: 'n', title: 'N', content: 'N_V1' }] }, { note: 'P0' });
  const pI = env.ask({ day: '2026-12-23#n', question: 'I_Q' });
  const tI = await env.bridge.take(2000); assert.ok(tI);
  env.db2.prepare('UPDATE learning_days SET progress_json = ? WHERE user_id = ? AND day = ?')
    .run(JSON.stringify({ note: 'P_CONCURRENT' }), env.user.id, '2026-12-23');
  putDay(env.db2, env.user.id, '2026-12-23#n', { title: 'NDUP', content: 'N_DUP' });
  env.bridge.reply({ id: tI.id, session: tI.session, text: 'I_REPLY' });
  const iRes = await pI;
  assert.equal(iRes.status, 409);
  assert.equal(((await iRes.json()) as { code?: string }).code, 'ambiguous_learning_day');
  assert.equal(readProgress(env.db, env.user.id, '2026-12-23'), JSON.stringify({ note: 'P_CONCURRENT' }));
  assert.equal(readProgress(env.db2, env.user.id, '2026-12-23#n'), '{}');

  // delete during the wait: row stays deleted, no resurrection, no write-back
  putDay(env.db, env.user.id, '2026-12-24', { title: 'D', content: 'D_V1' }, { note: 'D_KEEP' });
  const pD = env.ask({ day: '2026-12-24', question: 'D_Q' });
  const tD = await env.bridge.take(2000); assert.ok(tD);
  env.db2.prepare('DELETE FROM learning_days WHERE user_id = ? AND day = ?').run(env.user.id, '2026-12-24');
  env.bridge.reply({ id: tD.id, session: tD.session, text: 'D_REPLY' });
  assert.equal((await pD).status, 409);
  assert.equal(env.db2.prepare('SELECT day FROM learning_days WHERE user_id = ? AND day = ?').get(env.user.id, '2026-12-24'), undefined);
  assert.equal(env.dispatches(), 3);
});

test('write-back lock keeps zero-wait replacement out between the final read and the update, original article yields 200', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  putDay(env.db, env.user.id, '2026-12-25', { items: [{ id: 'w', title: 'W', content: 'W_ORIGINAL' }] }, { byId: { w: { note: 'W0' } } });
  const articleBefore = (env.db.prepare('SELECT article_json FROM learning_days WHERE user_id = ? AND day = ?').get(env.user.id, '2026-12-25') as { article_json: string }).article_json;
  env.db2.exec('PRAGMA busy_timeout = 0');
  const origPrepare = env.db.prepare.bind(env.db);
  let raced = false; let blocked = false; let blockedErr = '';
  (env.db as unknown as { prepare: typeof env.db.prepare }).prepare = ((sql: string) => {
    if (!raced && sql.includes('UPDATE learning_days SET progress_json')) {
      raced = true;
      try {
        env.db2.prepare('UPDATE learning_days SET article_json = ? WHERE user_id = ? AND day = ?')
          .run(JSON.stringify({ items: [{ id: 'w', title: 'W2', content: 'W_REPLACED' }] }), env.user.id, '2026-12-25');
      } catch (err) {
        blocked = true;
        blockedErr = String((err as Error)?.message ?? err);
      }
    }
    return origPrepare(sql);
  }) as typeof env.db.prepare;
  const p = env.ask({ day: '2026-12-25#w', question: 'LOCK_Q' });
  const task = await env.bridge.take(2000); assert.ok(task);
  env.bridge.reply({ id: task.id, session: task.session, text: 'LOCK_REPLY' });
  const res = await p;
  (env.db as unknown as { prepare: typeof env.db.prepare }).prepare = origPrepare;
  assert.equal(raced, true);
  assert.equal(blocked, true, `expected zero-wait writer to be locked: ${blockedErr}`);
  assert.match(blockedErr, /locked|busy/i);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as Record<string, unknown>).ok, true);
  // the original article survived untouched and the answer was persisted onto it
  const articleAfter = (env.db.prepare('SELECT article_json FROM learning_days WHERE user_id = ? AND day = ?').get(env.user.id, '2026-12-25') as { article_json: string }).article_json;
  assert.equal(articleAfter, articleBefore);
  const prog = JSON.parse(readProgress(env.db, env.user.id, '2026-12-25')!) as { byId: Record<string, { note?: string; chat?: Array<{ content: string }> }> };
  assert.equal(prog.byId.w?.note, 'W0');
  assert.deepEqual(prog.byId.w?.chat?.map((m) => m.content), ['LOCK_Q', 'LOCK_REPLY']);
});

// ---------------------------------------------------------------------------
// Round-3 fixed-point probes (audit `/tmp/opencode/wb-040-learning-relay-rebuild-audit.md`
// lines 30-36 P1 and line 48 dispatch-pre barrier), appended after the round-2
// tests above. Original assertions, timeouts and fixtures above are preserved verbatim.
// ---------------------------------------------------------------------------

test('audit P1: raw body cleared while paragraphs still rebuild the same text ends 409 stale_article and keeps committed progress', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  // 裸日引用第二卡：正文派发原文，第二连接仅将 body 置空串（paragraphs 仍可重建同文）
  putDay(env.db, env.user.id, '2026-12-11', {
    items: [
      { id: 'first', title: 'F', content: 'OTHER_BODY' },
      { id: 'second', title: 'S', body: 'OLD_BODY TARGET', paragraphs: [{ text: 'OLD_BODY TARGET' }] },
    ],
  }, { byId: { second: { note: 'KEEP' } } });
  const p = env.ask({ day: '2026-12-11', quote: 'OLD_BODY TARGET', question: 'CLEAR_Q' });
  const task = await env.bridge.take(2000); assert.ok(task);
  // only the original raw body may be dispatched
  assert.ok(taskText(task).includes('OLD_BODY TARGET'));
  // WAL barrier: the raw-body clearing commits before the reply triggers write-back
  env.db2.prepare('UPDATE learning_days SET article_json = ? WHERE user_id = ? AND day = ?')
    .run(JSON.stringify({
      items: [
        { id: 'first', title: 'F', content: 'OTHER_BODY' },
        { id: 'second', title: 'S', body: '', paragraphs: [{ text: 'OLD_BODY TARGET' }] },
      ],
    }), env.user.id, '2026-12-11');
  env.bridge.reply({ id: task.id, session: task.session, text: 'CLEAR_REPLY' });
  const res = await p;
  // 修复前（缺陷）：规范化后正文经段落重建相同 → 200 且新增 chat；必须 409 stale_article
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, 'stale_article');
  assert.equal(readProgress(env.db, env.user.id, '2026-12-11'), JSON.stringify({ byId: { second: { note: 'KEEP' } } }));
  assert.equal(env.dispatches(), 1);
});

test('audit dispatch-pre barrier: source swap after snapshot read but before dispatch ends 409 with single dispatch; card reorder alone stays 200', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  // Hook the first-selection row read: right after a value returns from
  // `findLearningRow`'s SELECT (and while dispatches === 0), a second connection
  // commits its mutation synchronously, before the binding returns to the route.
  const origPrepare = env.db.prepare.bind(env.db);
  let races = 0; let dispatchesAtRace = -1;
  (env.db as unknown as { prepare: typeof env.db.prepare }).prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (
      sql.includes('SELECT day, article_json, progress_json, status FROM learning_days') &&
      sql.includes('AND day = ?')
    ) {
      const origGet = stmt.get.bind(stmt);
      (stmt as unknown as { get: typeof stmt.get }).get = ((...args: Array<never>) => {
        const row = origGet(...args);
        if (row && races < 2) {
          races += 1;
          dispatchesAtRace = env.dispatches();
          if (races === 1) {
            // 换文：同 ID 正文在快照读值后立即被第二连接替换
            env.db2.prepare('UPDATE learning_days SET article_json = ? WHERE user_id = ? AND day = ?')
              .run(JSON.stringify({ items: [{ id: 'x', title: 'X2', content: 'POST_BODY' }] }), env.user.id, '2026-12-17');
          } else {
            // 删父行并建同键独立行
            env.db2.prepare('DELETE FROM learning_days WHERE user_id = ? AND day = ?').run(env.user.id, '2026-12-18');
            env.db2.prepare('INSERT INTO learning_days (user_id, day, article_json, progress_json, status) VALUES (?, ?, ?, ?, ?)')
              .run(env.user.id, '2026-12-18#k', JSON.stringify({ title: 'K2', content: 'K_POST' }), JSON.stringify({ note: 'S_KEEP' }), 'ready');
          }
        }
        return row;
      }) as typeof stmt.get;
    }
    return stmt;
  }) as typeof env.db.prepare;

  // Case 1: parent-row body swapped after the row read, before the binding returns.
  putDay(env.db, env.user.id, '2026-12-17', { items: [{ id: 'x', title: 'X1', content: 'PRE_BODY' }] }, { byId: { x: { note: 'KEEP_X' } } });
  const beforeSwap = readProgress(env.db, env.user.id, '2026-12-17');
  const pSwap = env.ask({ day: '2026-12-17#x', question: 'BARRIER_SWAP_Q' });
  const tSwap = await env.bridge.take(2000); assert.ok(tSwap);
  // the binding predates the mutation: the original body is dispatched exactly once
  assert.ok(taskText(tSwap).includes('PRE_BODY'));
  assert.equal(taskText(tSwap).includes('POST_BODY'), false);
  assert.equal(races, 1);
  assert.equal(dispatchesAtRace, 0);
  env.bridge.reply({ id: tSwap.id, session: tSwap.session, text: 'BARRIER_REPLY' });
  const swapRes = await pSwap;
  assert.equal(swapRes.status, 409);
  assert.equal(((await swapRes.json()) as { code?: string }).code, 'stale_article');
  assert.equal(readProgress(env.db, env.user.id, '2026-12-17'), beforeSwap);

  // Case 2: parent row deleted and a same-key standalone row inserted before dispatch.
  putDay(env.db, env.user.id, '2026-12-18', { items: [{ id: 'k', title: 'K1', content: 'K_PRE' }] }, { note: 'P_KEEP' });
  const pDel = env.ask({ day: '2026-12-18#k', question: 'BARRIER_DEL_Q' });
  const tDel = await env.bridge.take(2000); assert.ok(tDel);
  assert.ok(taskText(tDel).includes('K_PRE'));
  assert.equal(taskText(tDel).includes('K_POST'), false);
  assert.equal(races, 2);
  assert.equal(dispatchesAtRace, 1);
  env.bridge.reply({ id: tDel.id, session: tDel.session, text: 'BARRIER_DEL_REPLY' });
  const delRes = await pDel;
  assert.equal(delRes.status, 409);
  assert.equal(((await delRes.json()) as { code?: string }).code, 'stale_article');
  // zero new Q&A on either source: parent stays deleted, standalone keeps its progress
  assert.equal(env.db2.prepare('SELECT day FROM learning_days WHERE user_id = ? AND day = ?').get(env.user.id, '2026-12-18'), undefined);
  assert.equal(readProgress(env.db2, env.user.id, '2026-12-18#k'), JSON.stringify({ note: 'S_KEEP' }));
  assert.equal(env.dispatches(), 2);
  (env.db as unknown as { prepare: typeof env.db.prepare }).prepare = origPrepare;

  // Case 3: pure card reorder (same raw card objects) still writes back 200 by full ID.
  putDay(env.db, env.user.id, '2026-12-19', { items: [{ id: 'r1', title: 'R1', content: 'R1_BODY' }, { id: 'r2', title: 'R2', content: 'R2_BODY' }] });
  const pRe = env.ask({ day: '2026-12-19#r2', question: 'REORDER_Q' });
  const tRe = await env.bridge.take(2000); assert.ok(tRe);
  env.db2.prepare('UPDATE learning_days SET article_json = ? WHERE user_id = ? AND day = ?')
    .run(JSON.stringify({ items: [{ id: 'r2', title: 'R2', content: 'R2_BODY' }, { id: 'r1', title: 'R1', content: 'R1_BODY' }] }), env.user.id, '2026-12-19');
  env.bridge.reply({ id: tRe.id, session: tRe.session, text: 'REORDER_REPLY' });
  const reRes = await pRe;
  assert.equal(reRes.status, 200);
  assert.equal(((await reRes.json()) as Record<string, unknown>).ok, true);
  const prog = JSON.parse(readProgress(env.db, env.user.id, '2026-12-19')!) as { byId: Record<string, { chat?: Array<{ content: string }> }> };
  assert.deepEqual(prog.byId.r2?.chat?.map((m) => m.content), ['REORDER_Q', 'REORDER_REPLY']);
  assert.equal(env.dispatches(), 3);
});

test('two users sharing day and card ID bind replies to dispatched bodies with exclusive histories and preserved notes', async (t) => {
  const env = await startEnv(); t.after(() => env.close());
  const userB = createUser(env.db, { username: 'rework-b', password: '{{SECRET_v5t9wqk2}}', role: 'super_admin' });
  const tokenB = createUserApiToken(env.db, { userId: userB.id, name: 'tb', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const askB = (body: Record<string, unknown>) =>
    fetch(`${env.baseUrl}/api/learning/ask`, { method: 'POST', headers: hdr(tokenB), body: JSON.stringify(body) });
  putDay(env.db, env.user.id, '2026-12-26', { items: [{ id: 'shared', title: 'A title', content: 'A_USER_BODY' }] }, {
    byId: { shared: { note: 'A_OLD_NOTE', chat: [{ role: 'user', content: 'A_HIST_Q' }, { role: 'assistant', content: 'A_HIST_A' }] } },
  });
  putDay(env.db, userB.id, '2026-12-26', { items: [{ id: 'shared', title: 'B title', content: 'B_USER_BODY' }] }, {
    byId: { shared: { chat: [{ role: 'user', content: 'B_HIST_Q' }] } },
  });
  const pA = env.ask({ day: '2026-12-26#shared', question: 'A_NEW_Q' });
  const pB = askB({ day: '2026-12-26#shared', question: 'B_NEW_Q' });
  const t1 = await env.bridge.take(2000), t2 = await env.bridge.take(2000);
  assert.ok(t1 && t2);
  // bind each reply to the task whose dispatched body carries that user's article
  const taskA = taskText(t1).includes('A_USER_BODY') ? t1 : t2;
  const taskB = taskA === t1 ? t2 : t1;
  assert.ok(taskText(taskA).includes('A_USER_BODY') && taskText(taskB).includes('B_USER_BODY'));
  assert.equal(taskA.userId, env.user.id);
  assert.equal(taskB.userId, userB.id);
  // mid-wait note update on A's card
  const noteRes = await fetch(`${env.baseUrl}/api/learning/${encodeURIComponent('2026-12-26#shared')}/progress`, { method: 'POST', headers: hdr(env.token), body: JSON.stringify({ note: 'A_LIVE_NOTE' }) });
  assert.equal(noteRes.status, 200);
  // answer B first, then A
  env.bridge.reply({ id: taskB.id, session: taskB.session, text: 'B_REPLY' });
  assert.equal((await pB).status, 200);
  env.bridge.reply({ id: taskA.id, session: taskA.session, text: 'A_REPLY' });
  assert.equal((await pA).status, 200);
  const progA = JSON.parse(readProgress(env.db, env.user.id, '2026-12-26')!) as { byId: Record<string, { note?: string; chat?: Array<{ content: string }> }> };
  const progB = JSON.parse(readProgress(env.db, userB.id, '2026-12-26')!) as { byId: Record<string, { note?: string; chat?: Array<{ content: string }> }> };
  // A: full question, answer, prior history exclusive to A, live note preserved
  assert.equal(progA.byId.shared?.note, 'A_LIVE_NOTE');
  assert.deepEqual(progA.byId.shared?.chat?.map((m) => m.content), ['A_HIST_Q', 'A_HIST_A', 'A_NEW_Q', 'A_REPLY']);
  assert.equal(JSON.stringify(progA).includes('B_NEW_Q'), false);
  assert.equal(JSON.stringify(progA).includes('B_REPLY'), false);
  assert.equal(JSON.stringify(progA).includes('B_HIST_Q'), false);
  // B: own full question and answer, no A-side content at all
  assert.deepEqual(progB.byId.shared?.chat?.map((m) => m.content), ['B_HIST_Q', 'B_NEW_Q', 'B_REPLY']);
  assert.equal(JSON.stringify(progB).includes('A_NEW_Q'), false);
  assert.equal(JSON.stringify(progB).includes('A_REPLY'), false);
  assert.equal(JSON.stringify(progB).includes('A_HIST_Q'), false);
  assert.equal(JSON.stringify(progB).includes('A_USER_BODY'), false);
});
