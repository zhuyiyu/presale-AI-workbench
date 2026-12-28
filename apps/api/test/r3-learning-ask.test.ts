import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { createApiApp } from '../src/app.js';
import { RelayBridge, type RelayDispatchPayload } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

type Db = ReturnType<typeof openDatabase>;

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function insertDay(
  db: Db,
  userId: string,
  day: string,
  article: unknown,
  progress: Record<string, unknown> = {},
  status = 'ready'
): void {
  db.prepare(
    'INSERT INTO learning_days (user_id, day, article_json, progress_json, status) VALUES (?, ?, ?, ?, ?)'
  ).run(userId, day, typeof article === 'string' ? article : JSON.stringify(article), JSON.stringify(progress), status);
}

function getRow(db: Db, userId: string, day: string): { article_json: string; progress_json: string } | undefined {
  return db
    .prepare('SELECT article_json, progress_json FROM learning_days WHERE user_id = ? AND day = ?')
    .get(userId, day) as { article_json: string; progress_json: string } | undefined;
}

function getProgress(db: Db, userId: string, day: string): Record<string, unknown> | null {
  const row = getRow(db, userId, day);
  return row ? (JSON.parse(row.progress_json) as Record<string, unknown>) : null;
}

function msgText(message: RelayDispatchPayload['messages'][number]): string {
  return typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
}

function allTaskText(task: RelayDispatchPayload): string {
  return task.messages.map(msgText).join('\n');
}

async function startHarness() {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'learn-owner', password: 'owner-pass-123', role: 'super_admin' });
  const alice = createUser(db, { username: 'learn-alice', password: 'alice-pass-123', role: 'super_admin' });
  const bob = createUser(db, { username: 'learn-bob', password: 'bob-pass-123', role: 'super_admin' });
  const token = (user: { id: string }, name: string) =>
    createUserApiToken(db, { userId: user.id, name, scopes: ['full'], allowDirectWrite: true }).plainToken;
  const tokenOwner = token(owner, 'owner');
  const tokenAlice = token(alice, 'alice');
  const tokenBob = token(bob, 'bob');
  const bridge = new RelayBridge({ ownerUserId: owner.id });
  const api = createApiApp({ db, relayBridge: bridge });
  const server = await new Promise<ReturnType<typeof serve>>((resolveServer) => {
    const s = serve({ fetch: api.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolveServer(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const scopeIds: string[] = [];
  const originalAsk = bridge.ask.bind(bridge);
  (bridge as unknown as { ask: typeof bridge.ask }).ask = ((options: Parameters<typeof bridge.ask>[0]) => {
    scopeIds.push(options.scopeId);
    return originalAsk(options);
  }) as typeof bridge.ask;
  await bridge.take(0);
  return {
    db,
    owner,
    alice,
    bob,
    tokenOwner,
    tokenAlice,
    tokenBob,
    bridge,
    baseUrl,
    scopeIds,
    async close() {
      await bridge.close();
      await new Promise<void>((done) => server.close(() => done()));
      db.close();
    },
  };
}

type Harness = Awaited<ReturnType<typeof startHarness>>;

function startAsk(h: Harness, token: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${h.baseUrl}/api/learning/ask`, {
    method: 'POST',
    headers: auth(token),
    body: JSON.stringify(body),
  });
}

async function takeTask(h: Harness, timeoutMs = 3000): Promise<RelayDispatchPayload> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await h.bridge.take(100);
    if (task) return task;
  }
  throw new Error('expected relay task');
}

function replyTask(h: Harness, task: RelayDispatchPayload, text: string): void {
  h.bridge.reply({ id: task.id, session: task.session, text });
}

async function askReply(
  h: Harness,
  token: string,
  body: Record<string, unknown>,
  reply: string
): Promise<{ task: RelayDispatchPayload; status: number; data: Record<string, unknown> }> {
  const pending = startAsk(h, token, body);
  const task = await takeTask(h);
  replyTask(h, task, reply);
  const res = await pending;
  return { task, status: res.status, data: (await res.json()) as Record<string, unknown> };
}

async function expectNoDispatch(
  h: Harness,
  token: string,
  body: Record<string, unknown>,
  status: number
): Promise<Record<string, unknown>> {
  const res = await startAsk(h, token, body);
  assert.equal(res.status, status, JSON.stringify(body));
  const data = (await res.json()) as Record<string, unknown>;
  assert.equal(data.ok, false);
  assert.equal(await h.bridge.take(0), null, 'rejected ask must not dispatch a relay task');
  return data;
}

async function postProgress(h: Harness, token: string, day: string, body: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${h.baseUrl}/api/learning/${encodeURIComponent(day)}/progress`, {
    method: 'POST',
    headers: auth(token),
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
}

test('R3 learning ask: full card key, bare date, follow-up, and user/day isolation', async () => {
  const h = await startHarness();
  const DAY = '2026-12-28';
  try {
    const cards = [
      { id: 'alpha', title: 'Alpha标题', summary: 'Alpha摘要', body: 'ALPHA_BODY_FACT_31' },
      { id: 'beta', title: 'Beta标题', summary: 'Beta摘要', content: 'BETA_CONTENT_FACT_47' },
      { id: 'gamma', title: 'Gamma标题', summary: 'Gamma摘要', body: 'GAMMA_BODY_FACT_59' },
      { title: 'NoId四', summary: 'NoId摘要', paragraphs: [{ text: 'NOID4_BODY_FACT_71' }] },
    ];
    insertDay(h.db, h.alice.id, DAY, { items: cards }, {
      read: true,
      note: 'ROOT_NOTE',
      chat: [{ role: 'user', content: 'ROOT_CHAT_LEAK' }, { role: 'assistant', content: 'ROOT_REPLY' }],
      byId: {
        alpha: { read: true, chat: [{ role: 'user', content: 'ALPHA_OLD_Q' }, { role: 'assistant', content: 'ALPHA_OLD_A' }] },
        beta: { notes: [{ id: 'bn1', text: 'BETA_NOTE' }] },
        gamma: {
          read: true,
          notes: [{ id: 'gn1', text: 'GAMMA_NOTE' }],
          chat: [{ role: 'user', content: 'GAMMA_OLD_Q' }, { role: 'assistant', content: 'GAMMA_OLD_A' }],
        },
      },
    });
    insertDay(h.db, h.bob.id, DAY, { title: 'Bob标题', content: 'BOB_ONLY_SECRET_88' }, {
      chat: [{ role: 'user', content: 'BOB_CHAT_LEAK' }],
    });
    insertDay(h.db, h.alice.id, '2026-12-27', { title: 'OtherDay', content: 'OTHER_DAY_SECRET_99' }, {
      chat: [{ role: 'user', content: 'OTHER_DAY_CHAT' }],
    });
    const initialAlice = getRow(h.db, h.alice.id, DAY)!.progress_json;
    const initialBob = getRow(h.db, h.bob.id, DAY)!.progress_json;
    const initialOther = getRow(h.db, h.alice.id, '2026-12-27')!.progress_json;

    const firstQ = 'GAMMA_FIRST_QUESTION_MARKER';
    const first = await askReply(h, h.tokenAlice, { day: `${DAY}#gamma`, question: firstQ }, 'ANSWER_GAMMA_ONE');
    assert.equal(first.status, 200);
    assert.deepEqual(first.data, { ok: true, day: `${DAY}#gamma`, reply: 'ANSWER_GAMMA_ONE' });
    assert.equal(first.task.userId, h.alice.id);
    assert.equal(h.scopeIds.at(-1), `learning:${DAY}#gamma`);
    const sys1 = msgText(first.task.messages[0]!);
    for (const want of ['Gamma标题', 'Gamma摘要', 'GAMMA_BODY_FACT_59']) assert.ok(sys1.includes(want), want);
    for (const deny of ['ALPHA_BODY_FACT_31', 'BETA_CONTENT_FACT_47', 'NOID4_BODY_FACT_71', 'BOB_ONLY_SECRET_88', 'OTHER_DAY_SECRET_99', 'ROOT_CHAT_LEAK']) {
      assert.equal(allTaskText(first.task).includes(deny), false, deny);
    }
    const msgs1 = first.task.messages.map(msgText);
    assert.ok(msgs1.some((m) => m.includes('GAMMA_OLD_Q')) && msgs1.some((m) => m.includes('GAMMA_OLD_A')));
    assert.equal(msgs1.at(-1), firstQ);
    let p = getProgress(h.db, h.alice.id, DAY)!;
    const gammaBranch = (p.byId as Record<string, Record<string, unknown>>).gamma!;
    assert.deepEqual(gammaBranch.notes, [{ id: 'gn1', text: 'GAMMA_NOTE' }]);
    assert.equal(gammaBranch.read, true);
    assert.deepEqual((gammaBranch.chat as Array<Record<string, unknown>>).slice(-2).map((x) => x.content), [firstQ, 'ANSWER_GAMMA_ONE']);
    assert.deepEqual(p.chat, [{ role: 'user', content: 'ROOT_CHAT_LEAK' }, { role: 'assistant', content: 'ROOT_REPLY' }]);
    assert.equal(p.note, 'ROOT_NOTE');
    assert.equal(p.read, true);
    assert.deepEqual((p.byId as Record<string, unknown>).alpha, { read: true, chat: [{ role: 'user', content: 'ALPHA_OLD_Q' }, { role: 'assistant', content: 'ALPHA_OLD_A' }] });
    assert.deepEqual((p.byId as Record<string, unknown>).beta, { notes: [{ id: 'bn1', text: 'BETA_NOTE' }] });
    assert.equal(getRow(h.db, h.bob.id, DAY)!.progress_json, initialBob);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-27')!.progress_json, initialOther);

    const second = await askReply(h, h.tokenAlice, { day: `${DAY}#gamma`, question: 'GAMMA_FOLLOWUP_QUESTION' }, 'ANSWER_GAMMA_TWO');
    assert.equal(second.status, 200);
    const followHistory = second.task.messages.slice(0, -1).map(msgText).join('\n');
    assert.ok(followHistory.includes(firstQ) && followHistory.includes('ANSWER_GAMMA_ONE'));
    assert.equal(followHistory.includes('ROOT_CHAT_LEAK'), false);
    p = getProgress(h.db, h.alice.id, DAY)!;
    const gammaChat = ((p.byId as Record<string, Record<string, unknown>>).gamma!.chat as Array<Record<string, unknown>>).slice(-4).map((x) => x.content);
    assert.deepEqual(gammaChat, [firstQ, 'ANSWER_GAMMA_ONE', 'GAMMA_FOLLOWUP_QUESTION', 'ANSWER_GAMMA_TWO']);
    const gammaAfterFollowup = (p.byId as Record<string, Record<string, unknown>>).gamma!;

    const beforeBare = getRow(h.db, h.alice.id, DAY)!.progress_json;
    const bare = await askReply(h, h.tokenAlice, { day: DAY, question: 'BARE_DATE_QUESTION' }, 'ANSWER_BARE_ALPHA');
    assert.equal(bare.status, 200);
    assert.deepEqual(bare.data, { ok: true, day: DAY, reply: 'ANSWER_BARE_ALPHA' });
    assert.equal(h.scopeIds.at(-1), `learning:${DAY}#alpha`);
    const bareSys = msgText(bare.task.messages[0]!);
    assert.ok(bareSys.includes('ALPHA_BODY_FACT_31'));
    assert.ok(allTaskText(bare.task).includes('ALPHA_OLD_Q'));
    assert.equal(bareSys.includes('GAMMA_BODY_FACT_59'), false);
    p = getProgress(h.db, h.alice.id, DAY)!;
    assert.ok((((p.byId as Record<string, Record<string, unknown>>).alpha!.chat as Array<Record<string, unknown>>)).slice(-2).some((x) => x.content === 'ANSWER_BARE_ALPHA'));
    assert.notEqual(getRow(h.db, h.alice.id, DAY)!.progress_json, beforeBare);
    assert.deepEqual((p.byId as Record<string, Record<string, unknown>>).gamma, gammaAfterFollowup);

    const bobAsk = await askReply(h, h.tokenBob, { day: DAY, question: 'BOB_QUESTION' }, 'ANSWER_BOB');
    assert.equal(bobAsk.status, 200);
    assert.equal(h.scopeIds.at(-1), `learning:${DAY}`);
    assert.ok(msgText(bobAsk.task.messages[0]!).includes('BOB_ONLY_SECRET_88'));
    assert.equal(allTaskText(bobAsk.task).includes('ALPHA_BODY_FACT_31'), false);
    assert.equal(bobAsk.task.userId, h.bob.id);

    const otherAsk = await askReply(h, h.tokenAlice, { day: '2026-12-27', question: 'OTHER_DAY_QUESTION' }, 'ANSWER_OTHER_DAY');
    assert.equal(otherAsk.status, 200);
    assert.equal(h.scopeIds.at(-1), 'learning:2026-12-27');
    assert.ok(msgText(otherAsk.task.messages[0]!).includes('OTHER_DAY_SECRET_99'));
    assert.equal(allTaskText(otherAsk.task).includes('ALPHA_BODY_FACT_31'), false);
    assert.equal(otherAsk.data.day, '2026-12-27');

    const beforeBobCross = getRow(h.db, h.bob.id, DAY)!.progress_json;
    await expectNoDispatch(h, h.tokenBob, { day: `${DAY}#gamma`, question: 'CROSS_USER' }, 404);
    assert.equal(getRow(h.db, h.bob.id, DAY)!.progress_json, beforeBobCross);
    assert.notEqual(initialAlice, getRow(h.db, h.alice.id, DAY)!.progress_json);
  } finally {
    await h.close();
  }
});

test('R3 learning ask: body fallback, quote selection, cN keys, suffix preservation and format errors', async () => {
  const h = await startHarness();
  try {
    insertDay(h.db, h.alice.id, '2026-12-21', {
      title: 'ContentTitle', summary: 'ContentSummary', content: 'CONTENT_WINS_1', body: 'BODY_LOSES_1', paragraphs: [{ text: 'PARA_LOSES_1' }],
    });
    insertDay(h.db, h.alice.id, '2026-12-22', {
      title: 'BodyTitle', summary: 'BodySummary', body: 'BODY_WINS_2', paragraphs: [{ text: 'PARA_LOSES_2' }],
    });
    insertDay(h.db, h.alice.id, '2026-12-23', {
      title: 'ParaTitle', summary: 'ParaSummary', paragraphs: [{ text: 'PARA_A_3' }, { text: 'PARA_B_3' }],
    });
    insertDay(h.db, h.alice.id, '2026-12-24', { title: '只有标题', summary: '只有摘要' });
    insertDay(h.db, h.alice.id, '2026-12-25', { items: [] });
    insertDay(h.db, h.alice.id, '2026-12-26', { items: [
      { id: 'alpha', title: 'AlphaOnlyTitle', body: 'ALPHA_Q_BODY' },
      { id: 'beta', title: 'BetaOnlyTitle', body: 'UNIQUE_BETA_QUOTE_PHRASE' },
      { id: 'gamma', title: 'GammaOnlyTitle', body: 'GAMMA_Q_BODY' },
    ] }, { byId: {} });
    insertDay(h.db, h.alice.id, '2026-12-20', { items: [
      { id: 'd1', title: 'DupOne', body: 'SHARED_QUOTE_FIRST' },
      { id: 'd2', title: 'DupTwo', body: 'SHARED_QUOTE_SECOND' },
    ] });
    insertDay(h.db, h.alice.id, '2026-12-19', { items: [
      { title: 'NoIdOne', body: 'NOID_ONE_FACT' },
      { title: 'NoIdTwo', body: 'NOID_TWO_FACT' },
    ] });
    insertDay(h.db, h.alice.id, '2026-12-18', { items: [
      { title: 'MissingIdCard', body: 'CONFLICT_FIRST' },
      { id: 'c1', title: 'ExplicitC1', body: 'CONFLICT_SECOND' },
    ] });
    insertDay(h.db, h.alice.id, '2026-12-17', { items: [
      { id: 'a#b', title: 'HashCard', body: 'HASH_FACT' },
      { id: 'plain', title: 'PlainCard', body: 'PLAIN_FACT' },
    ] });

    const cases: Array<[string, string[], string[]]> = [
      ['2026-12-21', ['CONTENT_WINS_1'], ['BODY_LOSES_1', 'PARA_LOSES_1']],
      ['2026-12-22', ['BODY_WINS_2'], ['PARA_LOSES_2']],
      ['2026-12-23', ['PARA_A_3', 'PARA_B_3'], []],
    ];
    for (const [day, wants, denies] of cases) {
      const out = await askReply(h, h.tokenAlice, { day, question: `Q_${day}` }, `R_${day}`);
      assert.equal(out.status, 200);
      assert.equal(out.data.day, day);
      assert.equal(h.scopeIds.at(-1), `learning:${day}`);
      const sys = msgText(out.task.messages[0]!);
      for (const want of wants) assert.ok(sys.includes(want), `${day} missing ${want}`);
      for (const deny of denies) assert.equal(sys.includes(deny), false, `${day} leaked ${deny}`);
    }
    for (const day of ['2026-12-24', '2026-12-25']) {
      const before = getRow(h.db, h.alice.id, day)!.progress_json;
      await expectNoDispatch(h, h.tokenAlice, { day, question: 'EMPTY_ARTICLE' }, 404);
      assert.equal(getRow(h.db, h.alice.id, day)!.progress_json, before);
    }

    const quoteOut = await askReply(h, h.tokenAlice, {
      day: '2026-12-26', question: 'QUOTE_SELECTS_BETA', quote: 'UNIQUE_BETA_QUOTE_PHRASE',
    }, 'ANSWER_QUOTE_BETA');
    assert.equal(quoteOut.status, 200);
    assert.equal(quoteOut.data.day, '2026-12-26');
    assert.equal(h.scopeIds.at(-1), 'learning:2026-12-26#beta');
    const quoteSys = msgText(quoteOut.task.messages[0]!);
    assert.ok(quoteSys.includes('UNIQUE_BETA_QUOTE_PHRASE'));
    assert.equal(quoteSys.includes('ALPHA_Q_BODY'), false);
    assert.equal(quoteSys.includes('GAMMA_Q_BODY'), false);
    const pQuote = getProgress(h.db, h.alice.id, '2026-12-26')!;
    assert.ok(((pQuote.byId as Record<string, Record<string, unknown>>).beta!.chat as Array<Record<string, unknown>>).some((x) => x.content === 'ANSWER_QUOTE_BETA'));

    const dupBefore = getRow(h.db, h.alice.id, '2026-12-20')!.progress_json;
    const dupErr = await expectNoDispatch(h, h.tokenAlice, { day: '2026-12-20', question: 'DUP_QUOTE', quote: 'SHARED_QUOTE' }, 400);
    assert.match(String(dupErr.error), /明确|选择|卡片/);
    const unknownQuote = await expectNoDispatch(h, h.tokenAlice, { day: '2026-12-26', question: 'UNKNOWN_QUOTE', quote: 'ABSENT_QUOTE' }, 400);
    assert.match(String(unknownQuote.error), /明确|选择|卡片/);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-20')!.progress_json, dupBefore);
    const p26Before = getRow(h.db, h.alice.id, '2026-12-26')!.progress_json;

    const explicitQuote = await askReply(h, h.tokenAlice, {
      day: '2026-12-26#gamma', question: 'EXPLICIT_WINS_WITH_QUOTE', quote: 'UNIQUE_BETA_QUOTE_PHRASE',
    }, 'EXPLICIT_QUOTE_REPLY');
    assert.equal(explicitQuote.status, 200);
    assert.equal(h.scopeIds.at(-1), 'learning:2026-12-26#gamma');
    const explicitSys = msgText(explicitQuote.task.messages[0]!);
    assert.ok(explicitSys.includes('GAMMA_Q_BODY') && explicitSys.includes('用户划词引用') && explicitSys.includes('UNIQUE_BETA_QUOTE_PHRASE'));
    assert.equal(explicitSys.includes('BetaOnlyTitle'), false);
    const p26 = getProgress(h.db, h.alice.id, '2026-12-26')!;
    assert.notEqual(getRow(h.db, h.alice.id, '2026-12-26')!.progress_json, p26Before);
    const p26Gamma = (p26.byId as Record<string, Record<string, unknown>>).gamma!;
    assert.deepEqual((p26Gamma.chat as Array<Record<string, unknown>>).map((x) => x.content), [
      'EXPLICIT_WINS_WITH_QUOTE', 'EXPLICIT_QUOTE_REPLY',
    ]);

    const freeQuote = await askReply(h, h.tokenAlice, {
      day: '2026-12-21', question: 'SINGLE_FREE_QUOTE', quote: 'FREE_QUOTE_NOT_IN_BODY',
    }, 'FREE_QUOTE_REPLY');
    assert.equal(freeQuote.status, 200);
    assert.ok(msgText(freeQuote.task.messages[0]!).includes('FREE_QUOTE_NOT_IN_BODY'));

    const c2 = await askReply(h, h.tokenAlice, { day: '2026-12-19#c2', question: 'CN_EXPLICIT' }, 'ANSWER_CN_C2');
    assert.equal(c2.status, 200);
    assert.equal(h.scopeIds.at(-1), 'learning:2026-12-19#c2');
    assert.ok(msgText(c2.task.messages[0]!).includes('NOID_TWO_FACT'));
    assert.equal(msgText(c2.task.messages[0]!).includes('NOID_ONE_FACT'), false);
    const c2Bare = await askReply(h, h.tokenAlice, {
      day: '2026-12-19', question: 'CN_BARE_QUOTE', quote: 'NOID_TWO_FACT',
    }, 'ANSWER_CN_BARE');
    assert.equal(c2Bare.status, 200);
    assert.equal(c2Bare.data.day, '2026-12-19');
    assert.equal(h.scopeIds.at(-1), 'learning:2026-12-19#c2');
    await expectNoDispatch(h, h.tokenAlice, { day: '2026-12-19#c3', question: 'CN_UNKNOWN' }, 404);

    const conflictBefore = getRow(h.db, h.alice.id, '2026-12-18')!.progress_json;
    await expectNoDispatch(h, h.tokenAlice, { day: '2026-12-18#c1', question: 'CONFLICT_KEY' }, 409);
    await expectNoDispatch(h, h.tokenAlice, { day: '2026-12-18', question: 'CONFLICT_BARE' }, 409);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-18')!.progress_json, conflictBefore);

    const hash = await askReply(h, h.tokenAlice, { day: '2026-12-17#a#b', question: 'HASH_KEY' }, 'HASH_REPLY');
    assert.equal(hash.status, 200);
    assert.equal(h.scopeIds.at(-1), 'learning:2026-12-17#a#b');
    assert.ok(msgText(hash.task.messages[0]!).includes('HASH_FACT'));
    assert.equal(msgText(hash.task.messages[0]!).includes('PLAIN_FACT'), false);
    await expectNoDispatch(h, h.tokenAlice, { day: '2026-12-17#a', question: 'TRUNCATED_SUFFIX' }, 404);
    await expectNoDispatch(h, h.tokenAlice, { day: '2026-12-17#missing', question: 'UNKNOWN_SUFFIX' }, 404);
    for (const bad of ['2026-12-28#', '#c1', 'not-a-date', '2026-02-30#c1']) {
      const data = await expectNoDispatch(h, h.tokenAlice, { day: bad, question: 'BAD_FORMAT' }, 400);
      assert.equal(data.code, 'validation_error');
    }
  } finally {
    await h.close();
  }
});

test('R3 learning ask: independent composite row, ambiguity, permissions, history truncation and latest-progress merge', async () => {
  const h = await startHarness();
  try {
    insertDay(h.db, h.alice.id, '2026-12-16#c3', { title: 'IndependentTitle', content: 'INDEPENDENT_FACT_16' }, {
      note: 'IND_NOTE',
      chat: [{ role: 'user', content: 'IND_OLD_Q' }, { role: 'assistant', content: 'IND_OLD_A' }],
    });
    insertDay(h.db, h.alice.id, '2026-12-16', { items: [{ id: 'other', title: 'ParentOther', body: 'PARENT_OTHER_FACT' }] });
    const independentBefore = getRow(h.db, h.alice.id, '2026-12-16')!.progress_json;
    const independent = await askReply(h, h.tokenAlice, { day: '2026-12-16#c3', question: 'IND_QUESTION' }, 'IND_ANSWER');
    assert.equal(independent.status, 200);
    assert.equal(h.scopeIds.at(-1), 'learning:2026-12-16#c3');
    const indText = allTaskText(independent.task);
    assert.ok(indText.includes('INDEPENDENT_FACT_16') && indText.includes('IND_OLD_Q'));
    assert.equal(indText.includes('PARENT_OTHER_FACT'), false);
    const indRow = getProgress(h.db, h.alice.id, '2026-12-16#c3')!;
    assert.equal(indRow.note, 'IND_NOTE');
    assert.deepEqual((indRow.chat as Array<Record<string, unknown>>).slice(-2).map((x) => x.content), ['IND_QUESTION', 'IND_ANSWER']);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-16')!.progress_json, independentBefore);

    insertDay(h.db, h.alice.id, '2026-12-15#c3', { title: 'AmbiguousIndependent', content: 'AMBIG_INDEPENDENT' });
    insertDay(h.db, h.alice.id, '2026-12-15', { items: [{ id: 'c3', title: 'AmbiguousParent', body: 'AMBIG_PARENT' }] });
    const ambIndBefore = getRow(h.db, h.alice.id, '2026-12-15#c3')!.progress_json;
    const ambParBefore = getRow(h.db, h.alice.id, '2026-12-15')!.progress_json;
    await expectNoDispatch(h, h.tokenAlice, { day: '2026-12-15#c3', question: 'AMBIGUOUS' }, 409);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-15#c3')!.progress_json, ambIndBefore);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-15')!.progress_json, ambParBefore);

    const noLearn = createUser(h.db, { username: 'no-learn', password: 'pass-no-learn', role: 'super_admin', moduleFlags: { learning: false } });
    const noLearnToken = createUserApiToken(h.db, { userId: noLearn.id, name: 'no-learn', scopes: ['full'], allowDirectWrite: true }).plainToken;
    const noAi = createUser(h.db, { username: 'no-ai', password: 'pass-no-ai', role: 'super_admin', aiPolicy: { chat: false } });
    const noAiToken = createUserApiToken(h.db, { userId: noAi.id, name: 'no-ai', scopes: ['full'], allowDirectWrite: true }).plainToken;
    const beforePerm = getRow(h.db, h.alice.id, '2026-12-16#c3')!.progress_json;
    await expectNoDispatch(h, noLearnToken, { day: '2026-12-16#c3', question: 'NO_LEARN' }, 403);
    await expectNoDispatch(h, noAiToken, { day: '2026-12-16#c3', question: 'NO_AI' }, 403);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-16#c3')!.progress_json, beforePerm);

    const longTurns = Array.from({ length: 50 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `TURN_${i}_BEGIN_${'x'.repeat(2500)}`,
    }));
    longTurns.push({ role: 'system', content: 'INVALID_ROLE_SHOULD_NOT_LEAK' }, { role: 'user', content: '' });
    const twoBefore = { notes: [{ id: 'two-note', text: 'TWO_NOTE' }], chat: [{ role: 'user', content: 'TWO_CHAT_KEEP' }] };
    insertDay(h.db, h.alice.id, '2026-12-10', { items: [
      { id: 'one', title: 'OneTitle', body: 'ONE_BODY_FACT' },
      { id: 'two', title: 'TwoTitle', body: 'TWO_BODY_FACT' },
    ] }, {
      read: true,
      note: 'ROOT_KEEP_NOTE',
      chat: [{ role: 'user', content: 'ROOT_CHAT_KEEP' }, { role: 'assistant', content: 'ROOT_REPLY_KEEP' }],
      byId: {
        one: { read: true, notes: [{ id: 'one-note', text: 'ONE_NOTE' }], chat: longTurns },
        two: twoBefore,
      },
    });
    const historyBefore = getRow(h.db, h.alice.id, '2026-12-10')!.progress_json;
    const longAsk = await askReply(h, h.tokenAlice, { day: '2026-12-10#one', question: 'LONG_HISTORY_QUESTION' }, 'LONG_HISTORY_ANSWER');
    assert.equal(longAsk.status, 200);
    const histMessages = longAsk.task.messages.slice(1, -1);
    assert.equal(histMessages.length, 8);
    assert.ok(histMessages.every((m) => typeof m.content === 'string' && m.content.length <= 2000));
    assert.ok(histMessages.some((m) => msgText(m).includes('TURN_49_BEGIN')));
    const histText = histMessages.map((m) => String(m.content)).join('\n');
    assert.equal(histText.includes('INVALID_ROLE_SHOULD_NOT_LEAK'), false);
    assert.equal(histText.includes('TURN_0_BEGIN'), false);
    const longAfter = getProgress(h.db, h.alice.id, '2026-12-10')!;
    const oneAfter = (longAfter.byId as Record<string, Record<string, unknown>>).one!;
    assert.deepEqual(oneAfter.notes, [{ id: 'one-note', text: 'ONE_NOTE' }]);
    assert.equal(oneAfter.read, true);
    assert.equal((oneAfter.chat as unknown[]).length, 50);
    assert.deepEqual((oneAfter.chat as Array<Record<string, unknown>>).slice(-2).map((x) => x.content), ['LONG_HISTORY_QUESTION', 'LONG_HISTORY_ANSWER']);
    assert.equal((oneAfter.chat as Array<Record<string, unknown>>)[0]!.content, longTurns[4]!.content);
    assert.deepEqual((longAfter.byId as Record<string, unknown>).two, twoBefore);
    assert.deepEqual(longAfter.chat, [{ role: 'user', content: 'ROOT_CHAT_KEEP' }, { role: 'assistant', content: 'ROOT_REPLY_KEEP' }]);
    assert.equal(longAfter.note, 'ROOT_KEEP_NOTE');
    assert.notEqual(getRow(h.db, h.alice.id, '2026-12-10')!.progress_json, historyBefore);

    const pendingOne = startAsk(h, h.tokenAlice, { day: '2026-12-10#one', question: 'DELAYED_Q_ONE' });
    const taskOne = await takeTask(h);
    await postProgress(h, h.tokenAlice, '2026-12-10#one', { notes: [{ id: 'late-note', text: 'LATE_NOTE_KEEP' }], read: true });
    await postProgress(h, h.tokenAlice, '2026-12-10#two', { read: true, note: 'TWO_CONCURRENT_NOTE' });
    replyTask(h, taskOne, 'DELAYED_A_ONE');
    assert.equal((await pendingOne).status, 200);
    const delayed = getProgress(h.db, h.alice.id, '2026-12-10')!;
    const delayedOneNotes = (delayed.byId as Record<string, Record<string, unknown>>).one!.notes as Array<Record<string, unknown>>;
    assert.equal(delayedOneNotes.length, 1);
    assert.equal(delayedOneNotes[0]!.id, 'late-note');
    assert.equal(delayedOneNotes[0]!.text, 'LATE_NOTE_KEEP');
    assert.deepEqual((delayed.byId as Record<string, Record<string, unknown>>).two!.notes, [{ id: 'two-note', text: 'TWO_NOTE' }]);
    assert.equal((delayed.byId as Record<string, Record<string, unknown>>).two!.note, 'TWO_CONCURRENT_NOTE');
    assert.equal((delayed.byId as Record<string, Record<string, unknown>>).two!.read, true);
    assert.equal((delayed.byId as Record<string, Record<string, unknown>>).one!.read, true);

    const pendingA = startAsk(h, h.tokenAlice, { day: '2026-12-10#one', question: 'CONCURRENT_ONE_Q' });
    const pendingB = startAsk(h, h.tokenAlice, { day: '2026-12-10#two', question: 'CONCURRENT_TWO_Q' });
    const taskA = await takeTask(h);
    const taskB = await takeTask(h);
    const byBody = (t: RelayDispatchPayload) => (msgText(t.messages[0]!).includes('ONE_BODY_FACT') ? 'one' : 'two');
    const firstTask = byBody(taskA) === 'two' ? taskA : taskB;
    const secondTask = firstTask === taskA ? taskB : taskA;
    replyTask(h, firstTask, 'CONCURRENT_FIRST_REPLY');
    replyTask(h, secondTask, 'CONCURRENT_SECOND_REPLY');
    assert.equal((await pendingA).status, 200);
    assert.equal((await pendingB).status, 200);
    const merged = getProgress(h.db, h.alice.id, '2026-12-10')!;
    const oneChat = (merged.byId as Record<string, Record<string, unknown>>).one!.chat as Array<Record<string, unknown>>;
    const twoChat = (merged.byId as Record<string, Record<string, unknown>>).two!.chat as Array<Record<string, unknown>>;
    assert.ok(oneChat.some((x) => x.content === 'CONCURRENT_ONE_Q'));
    assert.ok(twoChat.some((x) => x.content === 'CONCURRENT_TWO_Q'));
    assert.ok(twoChat.some((x) => x.content === 'CONCURRENT_TWO_Q') && twoChat.some((x) => x.content === 'CONCURRENT_FIRST_REPLY' || x.content === 'CONCURRENT_SECOND_REPLY'));
    assert.ok(oneChat.some((x) => x.content === 'DELAYED_Q_ONE') && twoChat.some((x) => x.content === 'TWO_CHAT_KEEP'));
    assert.deepEqual(merged.chat, [{ role: 'user', content: 'ROOT_CHAT_KEEP' }, { role: 'assistant', content: 'ROOT_REPLY_KEEP' }]);

    insertDay(h.db, h.alice.id, '2026-12-11', { items: [
      { id: 'three', title: 'ThreeTitle', body: 'THREE_OLD_BODY' },
      { id: 'four', title: 'FourTitle', body: 'FOUR_OLD_BODY' },
    ] }, { byId: { three: { notes: [{ id: 'stale-note', text: 'STALE_NOTE_KEEP' }] } } });
    const staleProgressBefore = getRow(h.db, h.alice.id, '2026-12-11')!.progress_json;
    const stalePending = startAsk(h, h.tokenAlice, { day: '2026-12-11#three', question: 'STALE_REPLACE_Q' });
    const staleTask = await takeTask(h);
    const replaced = JSON.stringify({ items: [
      { id: 'three', title: 'ThreeTitle', body: 'THREE_REPLACED_BODY' },
      { id: 'four', title: 'FourTitle', body: 'FOUR_OLD_BODY' },
    ] });
    h.db.prepare('UPDATE learning_days SET article_json = ? WHERE user_id = ? AND day = ?').run(replaced, h.alice.id, '2026-12-11');
    replyTask(h, staleTask, 'STALE_REPLACE_REPLY');
    const staleRes = await stalePending;
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as Record<string, unknown>;
    assert.equal(staleBody.ok, false);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-11')!.progress_json, staleProgressBefore);

    insertDay(h.db, h.alice.id, '2026-12-12', { title: 'DeleteTitle', content: 'DELETE_BODY' });
    const deletePending = startAsk(h, h.tokenAlice, { day: '2026-12-12', question: 'STALE_DELETE_Q' });
    const deleteTask = await takeTask(h);
    h.db.prepare('DELETE FROM learning_days WHERE user_id = ? AND day = ?').run(h.alice.id, '2026-12-12');
    replyTask(h, deleteTask, 'STALE_DELETE_REPLY');
    const deleteRes = await deletePending;
    assert.equal(deleteRes.status, 409);
    assert.equal((await deleteRes.json() as Record<string, unknown>).ok, false);
    assert.equal(getRow(h.db, h.alice.id, '2026-12-12'), undefined);
  } finally {
    await h.close();
  }
});
