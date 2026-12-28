import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiApp } from '../src/app.js';
import type { RelayAskOptions, RelayBridge } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import {
  buildDifficultyFeedbackPrompt,
  computeLearningDayStatus,
  isLegacyReadableCard,
  isStrictCardValid,
  mergeGeneratedCards,
  parseStrictLearningCardReply,
} from '../src/jobs/learning-content.js';
import { expandLearningRow, type LearningDayRow } from '../src/routes/workspace-shared.js';

type Db = ReturnType<typeof openDatabase>;
const hdr = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

function insertDay(db: Db, userId: string, day: string, article: unknown, progress: Record<string, unknown> = {}) {
  db.prepare(
    'INSERT INTO learning_days (user_id, day, article_json, progress_json, status) VALUES (?, ?, ?, ?, ?)'
  ).run(userId, day, JSON.stringify(article), JSON.stringify(progress), 'ready');
}

function createLoopbackBridge(): { bridge: RelayBridge; calls: RelayAskOptions[] } {
  const calls: RelayAskOptions[] = [];
  const bridge = {
    isOnline: () => true,
    ask: async (opts: RelayAskOptions) => {
      calls.push(opts);
      return `REPLY_FOR:${opts.scopeId}`;
    },
    getCatalog: () => ({ defaultModel: '', models: [], updatedAt: '', agent: null }),
    getConnectedAgent: () => null,
    take: async () => null,
    reply: () => ({ ok: true as const }),
    updateCatalog: () => ({ defaultModel: '', models: [], updatedAt: '', agent: null }),
    close: () => {},
  };
  return { bridge: bridge as unknown as RelayBridge, calls };
}

function question(n: number, overrides: Record<string, unknown> = {}) {
  return {
    prompt: `问题${n}`,
    options: ['选项A', '选项B', '选项C', '选项D'],
    answerIndex: 1,
    explanation: `解析${n}`,
    ...overrides,
  };
}

function strictCardInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '严格学习卡片',
    summary: '一句话摘要',
    body: '这是一段可读的正文内容。',
    source: '测试来源',
    quiz: [question(1), question(2), question(3)],
    ...overrides,
  };
}

test('Q1 probe L: legacy root progress follows first card on 2/4-card expansion without cross-talk', () => {
  const single: LearningDayRow = {
    day: '2026-12-28',
    status: 'ready',
    progress_json: JSON.stringify({ rating: '轻松' }),
    article_json: JSON.stringify({ title: '单篇', body: '单篇正文' }),
  };
  assert.equal(expandLearningRow(single)[0]!.progress.rating, '轻松');
  for (const count of [2, 4]) {
    const cards = expandLearningRow({
      day: '2026-12-28',
      status: 'ready',
      progress_json: JSON.stringify({ rating: '轻松' }),
      article_json: JSON.stringify({
        items: Array.from({ length: count }, (_, i) => ({ id: `c${i + 1}`, title: `卡片${i + 1}`, body: `正文${i + 1}` })),
      }),
    });
    assert.equal(cards.length, count);
    assert.equal(cards[0]!.day, '2026-12-28#c1');
    assert.equal(cards[0]!.progress.rating, '轻松');
    for (const card of cards.slice(1)) assert.deepEqual(card.progress, {});
  }
  const merged = expandLearningRow({
    day: '2026-12-28',
    status: 'ready',
    progress_json: JSON.stringify({
      rating: '轻松',
      note: '根批注',
      byId: { c1: { rating: '适中', favorite: true }, c2: { note: '第二篇' } },
    }),
    article_json: JSON.stringify({
      items: [
        { id: 'c1', title: '一', body: '正文一' },
        { id: 'c2', title: '二', body: '正文二' },
        { id: 'c3', title: '三', body: '正文三' },
      ],
    }),
  });
  assert.equal(merged[0]!.progress.rating, '适中');
  assert.equal(merged[0]!.progress.note, '根批注');
  assert.equal(merged[0]!.progress.favorite, true);
  assert.deepEqual(merged[1]!.progress, { note: '第二篇' });
  assert.deepEqual(merged[2]!.progress, {});
});

test('Q1 multi-card progress/favorite/vault/ask, user isolation and legacy bare-day compatibility', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const a = createUser(db, { username: 'q1-a', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const b = createUser(db, { username: 'q1-b', password: '{{SECRET_q1bpass}}', role: 'super_admin' });
  const tokA = createUserApiToken(db, { userId: a.id, name: 'a', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const tokB = createUserApiToken(db, { userId: b.id, name: 'b', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const { bridge, calls } = createLoopbackBridge();
  const { app } = createApiApp({ db, relayBridge: bridge });
  const cardsA = Array.from({ length: 4 }, (_, i) => ({ id: `c${i + 1}`, title: `A卡片${i + 1}`, body: `A_CARD_${i + 1}_BODY` }));
  const cardsB = Array.from({ length: 4 }, (_, i) => ({ id: `c${i + 1}`, title: `B卡片${i + 1}`, body: `B_CARD_${i + 1}_BODY` }));
  insertDay(db, a.id, '2026-12-28', { items: cardsA });
  insertDay(db, b.id, '2026-12-28', { items: cardsB });
  insertDay(db, a.id, '2026-12-27', { title: '旧单篇', body: 'LEGACY_BODY_27' }, { note: '旧批注' });
  insertDay(db, a.id, '2026-12-26', { items: [
    { id: 'a#b', title: '哈希卡', body: 'HASH_BODY' },
    { id: 'plain', title: '普通卡', body: 'PLAIN_BODY' },
  ] });

  const post = (path: string, token: string, body: Record<string, unknown>) =>
    app.request(`http://127.0.0.1${path}`, { method: 'POST', headers: hdr(token), body: JSON.stringify(body) });
  const getLearning = async (token: string) => {
    const res = await app.request('http://127.0.0.1/api/learning', { headers: hdr(token) });
    assert.equal(res.status, 200);
    return (await res.json()) as { days: Array<{ day: string; progress: Record<string, unknown> }> };
  };
  const byDay = (body: { days: Array<{ day: string; progress: Record<string, unknown> }> }, day: string) =>
    body.days.find((item) => item.day === day);
  const progressUrl = (key: string, suffix = 'progress') =>
    `/api/learning/${encodeURIComponent(key)}/${suffix}`;

  assert.equal((await post(progressUrl('2026-12-28#c1'), tokA, { rating: '轻松' })).status, 200);
  const favRes = await post(progressUrl('2026-12-28#c3'), tokA, { favorite: true });
  assert.equal(favRes.status, 200);
  let learned = await getLearning(tokA);
  assert.equal(byDay(learned, '2026-12-28#c1')!.progress.rating, '轻松');
  assert.equal(byDay(learned, '2026-12-28#c3')!.progress.favorite, true);
  assert.equal(byDay(learned, '2026-12-28#c2')!.progress.favorite, undefined);
  assert.equal(byDay(learned, '2026-12-28#c4')!.progress.rating, undefined);

  assert.equal((await post(progressUrl('2026-12-28#c3'), tokA, { favorite: false, note: '第三篇批注' })).status, 200);
  const vaultRes = await post(progressUrl('2026-12-28#c3', 'vault'), tokA, {});
  assert.equal(vaultRes.status, 200);
  assert.equal(((await vaultRes.json()) as { progress: Record<string, unknown> }).progress.vaultSaved, true);
  learned = await getLearning(tokA);
  assert.equal(byDay(learned, '2026-12-28#c3')!.progress.favorite, false);
  assert.equal(byDay(learned, '2026-12-28#c3')!.progress.note, '第三篇批注');
  assert.equal(byDay(learned, '2026-12-28#c3')!.progress.vaultSaved, true);
  assert.equal(byDay(learned, '2026-12-28#c1')!.progress.vaultSaved, undefined);

  const askRes = await post('/api/learning/ask', tokA, { day: '2026-12-28#c3', question: 'C3_QUESTION' });
  assert.equal(askRes.status, 200);
  assert.equal(calls.at(-1)!.scopeId, 'learning:2026-12-28#c3');
  const prompt = calls.at(-1)!.messages.map((m) => String(m.content)).join('\n');
  assert.ok(prompt.includes('A_CARD_3_BODY'));
  assert.equal(prompt.includes('A_CARD_1_BODY'), false);
  learned = await getLearning(tokA);
  const c3Chat = (byDay(learned, '2026-12-28#c3')!.progress.chat ?? []) as Array<{ content: string }>;
  assert.ok(c3Chat.some((turn) => turn.content === 'C3_QUESTION'));
  assert.ok(c3Chat.some((turn) => turn.content === 'REPLY_FOR:learning:2026-12-28#c3'));
  assert.equal(byDay(learned, '2026-12-28#c3')!.progress.note, '第三篇批注');
  for (const key of ['2026-12-28#c1', '2026-12-28#c2', '2026-12-28#c4']) {
    assert.equal(byDay(learned, key)!.progress.chat, undefined);
  }

  const learnedB = await getLearning(tokB);
  for (let i = 1; i <= 4; i += 1) assert.deepEqual(byDay(learnedB, `2026-12-28#c${i}`)!.progress, {});
  assert.equal((await post(progressUrl('2026-12-28#c3'), tokB, { favorite: true, note: 'B_NOTE' })).status, 200);
  learned = await getLearning(tokA);
  assert.equal(byDay(learned, '2026-12-28#c3')!.progress.favorite, false);
  assert.equal(byDay(learned, '2026-12-28#c3')!.progress.note, '第三篇批注');
  const learnedBAfter = await getLearning(tokB);
  assert.equal(byDay(learnedBAfter, '2026-12-28#c3')!.progress.favorite, true);
  assert.equal(byDay(learnedBAfter, '2026-12-28#c3')!.progress.note, 'B_NOTE');

  assert.equal(byDay(learned, '2026-12-27')!.progress.note, '旧批注');
  assert.equal((await post(progressUrl('2026-12-27'), tokA, { rating: '合适', favorite: true })).status, 200);
  assert.equal((await post('/api/learning/ask', tokA, { day: '2026-12-27', question: 'LEGACY_Q' })).status, 200);
  learned = await getLearning(tokA);
  const legacyAfter = byDay(learned, '2026-12-27')!;
  assert.equal(legacyAfter.progress.rating, '合适');
  assert.equal(legacyAfter.progress.favorite, true);
  assert.equal(legacyAfter.progress.note, '旧批注');
  assert.ok(((legacyAfter.progress.chat ?? []) as Array<{ content: string }>).some((t) => t.content === 'LEGACY_Q'));

  assert.equal((await post(progressUrl('2026-12-26#a#b'), tokA, { favorite: true })).status, 200);
  learned = await getLearning(tokA);
  assert.equal(byDay(learned, '2026-12-26#a#b')!.progress.favorite, true);
  assert.equal(byDay(learned, '2026-12-26#plain')!.progress.favorite, undefined);
  await bridge.close();
  db.close();
});

test('L1 strict parser accepts pure/fenced JSON, normalizes questions and rejects malformed replies', () => {
  const pure = parseStrictLearningCardReply(JSON.stringify(strictCardInput()), {
    ymd: '2026-12-28',
    explore: '混合',
    index: 0,
    createdAt: '2026-12-28T02:00:00.000Z',
  });
  assert.ok(pure.ok);
  assert.equal(pure.card.title, '严格学习卡片');
  assert.equal(pure.card.source, '测试来源');
  assert.equal(pure.card.quiz.length, 3);
  assert.equal(pure.card.quiz[0]!.answerIndex, 1);
  assert.equal(pure.card.quiz[0]!.answer, 1);
  assert.equal(pure.card.explore, '混合');
  assert.equal(pure.card.createdAt, '2026-12-28T02:00:00.000Z');

  const { quiz, ...withoutQuiz } = strictCardInput();
  const fromQuestions = parseStrictLearningCardReply(JSON.stringify({ ...withoutQuiz, questions: quiz }), { ymd: '2026-12-28' });
  assert.ok(fromQuestions.ok);
  assert.equal(fromQuestions.card.quiz.length, 3);
  assert.equal('questions' in fromQuestions.card, false);
  assert.equal(parseStrictLearningCardReply('```json\n' + JSON.stringify(strictCardInput()) + '\n```', { ymd: '2026-12-28' }).ok, true);

  const badInputs: Array<[string, string]> = [
    ['plain', 'invalid_json'],
    [JSON.stringify(strictCardInput({ source: '   ' })), 'missing_source'],
    [JSON.stringify(strictCardInput({ quiz: [question(1), question(2)] })), 'invalid_quiz'],
    [JSON.stringify(strictCardInput({ quiz: [question(1, { options: ['A', ' A ', 'C'] }), question(2), question(3)] })), 'invalid_quiz'],
    [JSON.stringify(strictCardInput({ quiz: [question(1, { answerIndex: 4 }), question(2), question(3)] })), 'invalid_quiz'],
    [JSON.stringify(strictCardInput({ quiz: [question(1, { explanation: ' ' }), question(2), question(3)] })), 'invalid_quiz'],
  ];
  for (const [raw, reason] of badInputs) {
    const result = parseStrictLearningCardReply(raw, { ymd: '2026-12-28' });
    assert.equal(result.ok, false, raw);
    if (!result.ok) {
      assert.equal(result.reason, reason, raw);
      assert.ok(Array.isArray(result.details) && result.details.length > 0, raw);
      assert.equal('card' in result, false);
    }
  }
});

test('L1 strict vs legacy validity and day status ready/missing counts', () => {
  const valid = parseStrictLearningCardReply(JSON.stringify(strictCardInput()), { ymd: '2026-12-28' });
  assert.ok(valid.ok);
  assert.equal(isStrictCardValid(valid.card), true);
  const legacy = { title: '旧历史卡片', content: '旧正文', quiz: [] };
  assert.equal(isStrictCardValid(legacy), false);
  assert.equal(isLegacyReadableCard(legacy), true);
  assert.equal(isLegacyReadableCard({ title: '旧卡', quiz: 'malformed' }), true);
  assert.equal(isLegacyReadableCard(null), false);
  assert.equal(isLegacyReadableCard({}), false);
  assert.equal(isStrictCardValid({ ...strictCardInput(), source: '' }), false);

  const emptyQuizCards = Array.from({ length: 4 }, (_, i) => ({ title: `空题卡${i + 1}`, body: '正文', source: '来源', quiz: [] }));
  const notReady = computeLearningDayStatus(emptyQuizCards, 4);
  assert.notEqual(notReady.status, 'ready');
  assert.equal(notReady.ready, false);
  assert.equal(notReady.validCount, 0);
  assert.equal(notReady.missingCount, 4);
  assert.equal(notReady.missing, 4);

  const validCards = Array.from({ length: 4 }, (_, i) => ({ ...strictCardInput(), id: `c${i + 1}` }));
  const ready = computeLearningDayStatus(validCards, 4);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.ready, true);
  assert.equal(ready.validCount, 4);
  assert.equal(ready.missingCount, 0);
  const partial = computeLearningDayStatus([...validCards.slice(0, 2), ...emptyQuizCards.slice(2)], 4);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.validCount, 2);
  assert.equal(partial.missingCount, 2);
  assert.equal(partial.remaining, 2);
  assert.equal(computeLearningDayStatus([], 4).status, 'generating');
  assert.equal(computeLearningDayStatus([], 4).missingCount, 4);
});

test('L1 mergeGeneratedCards fills only the gap while preserving existing ids, sources and annotations', () => {
  const existing = [
    strictCardInput({ id: 'c1', title: '已有1', source: '来源1', annotation: '批注1' }),
    strictCardInput({ id: 'c2', title: '已有2', source: '来源2', annotation: '批注2' }),
  ];
  const incoming = [
    strictCardInput({ id: 'c1', title: '不应覆盖1', source: '假来源', annotation: '不应覆盖批注' }),
    strictCardInput({ id: 'c3', title: '新增3', source: '来源3', annotation: '新批注3' }),
    strictCardInput({ id: 'c4', title: '新增4', source: '来源4' }),
    strictCardInput({ id: 'c5', title: '多余5', source: '来源5' }),
  ];
  const merged = mergeGeneratedCards(existing, incoming, 4);
  assert.equal(merged.length, 4);
  assert.deepEqual(merged.map((card) => card.id), ['c1', 'c2', 'c3', 'c4']);
  assert.deepEqual(merged[0], existing[0]);
  assert.deepEqual(merged[1], existing[1]);
  assert.equal(merged[0]!.annotation, '批注1');
  assert.equal(merged[0]!.source, '来源1');
  assert.equal(merged[2]!.annotation, '新批注3');
  assert.equal(merged.some((card) => card.title === '不应覆盖1' || card.title === '多余5'), false);
  assert.equal(existing.length, 2);
});

test('L1 buildDifficultyFeedbackPrompt reflects hard, easy, steady and mixed ratings', () => {
  const empty = buildDifficultyFeedbackPrompt([]);
  assert.match(empty, /默认/);
  assert.match(empty, /保持/);
  assert.match(empty, /难度/);
  assert.match(buildDifficultyFeedbackPrompt(['偏难', '偏难', '偏难']), /偏难/);
  assert.match(buildDifficultyFeedbackPrompt(['偏难', '偏难', '偏难']), /降低难度/);
  const easy = buildDifficultyFeedbackPrompt(['轻松', '轻松', '轻松']);
  assert.match(easy, /轻松/);
  assert.match(easy, /提高难度/);
  const mixed = buildDifficultyFeedbackPrompt(['偏难', '轻松', '适中']);
  assert.match(mixed, /混合|差异/);
  assert.match(mixed, /偏难/);
  assert.match(mixed, /轻松/);
  assert.match(mixed, /适中/);
  assert.match(buildDifficultyFeedbackPrompt(['吃力', '吃力']), /降低难度/);
  assert.match(buildDifficultyFeedbackPrompt(['合适']), /保持/);
});
