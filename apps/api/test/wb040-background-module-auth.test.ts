import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { can, resolveModuleEnabled, type Actor } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import type { RelayAskOptions, RelayBridge } from '../src/ai/relay-bridge.js';
import { createUser } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { mapUserRow } from '../src/db/repositories.js';
import { computeLearningDayStatus } from '../src/jobs/learning-content.js';
import {
  createBackgroundScheduler,
  runDailyLearningTick,
  runNewsQueueTick,
} from '../src/jobs/scheduler.js';

// WB-040 background module authorization acceptance.
// Synthetic two-user SQLite + loopback model fixture only; no network, no real data.

const NOW_IN_WINDOW = new Date('2026-12-25T10:05:00+08:00');
const DAY = '2026-12-25';

function buildStrictQuiz(label: string) {
  return [1, 2, 3].map((n) => ({
    question: `${label} 问题 ${n}`,
    options: ['选项 A', '选项 B', '选项 C'],
    answerIndex: 1,
    explanation: `${label} 解析 ${n}`,
  }));
}

function createLoopbackRelay(options: {
  ask?: (opts: RelayAskOptions, index: number) => string | Promise<string>;
} = {}): { bridge: RelayBridge; calls: RelayAskOptions[] } {
  const calls: RelayAskOptions[] = [];
  const bridge = {
    isOnline: () => true,
    ask: async (opts: RelayAskOptions) => {
      const index = calls.length;
      calls.push(opts);
      if (options.ask) return await options.ask(opts, index);
      if (opts.scopeId.startsWith('learning:')) {
        return JSON.stringify({
          title: `合成学习卡片 ${index + 1}`,
          summary: `合成摘要 ${index + 1}`,
          body: `合成正文 ${index + 1}`,
          source: '合成学习源',
          quiz: buildStrictQuiz(`卡片${index + 1}`),
        });
      }
      return `合成新闻摘要 ${index + 1}`;
    },
    getCatalog: () => ({
      defaultModel: 'mock/model',
      models: [{ id: 'mock/model', label: 'Mock' }],
      updatedAt: '',
      agent: null,
    }),
    getConnectedAgent: () => null,
    take: async () => null,
    reply: () => ({ ok: true as const }),
    updateCatalog: () => ({
      defaultModel: 'mock/model',
      models: [],
      updatedAt: '',
      agent: null,
    }),
    close: () => {},
  };
  return { bridge: bridge as unknown as RelayBridge, calls };
}

function insertNewsItem(
  db: DatabaseSync,
  id: string,
  aiCache: Record<string, unknown> = {},
  lastSeenAt = '2026-12-25T01:00:00.000Z'
): void {
  db.prepare(
    `INSERT OR IGNORE INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    id,
    JSON.stringify({ id, title: `合成新闻 ${id}`, source: '合成源', body: `合成正文 ${id}` }),
    JSON.stringify(aiCache),
    lastSeenAt,
    lastSeenAt
  );
}

function setRawFlags(db: DatabaseSync, userId: string, rawFlags: string): void {
  db.prepare('UPDATE users SET module_flags_json = ? WHERE id = ?').run(rawFlags, userId);
}

function rawFlagsOf(db: DatabaseSync, userId: string): string {
  return (
    db.prepare('SELECT module_flags_json FROM users WHERE id = ?').get(userId) as {
      module_flags_json: string;
    }
  ).module_flags_json;
}

function readLearningSummary(
  db: DatabaseSync,
  userId: string,
  day: string
): { status: string; cards: number } | null {
  const row = db
    .prepare('SELECT article_json, status FROM learning_days WHERE user_id = ? AND day = ?')
    .get(userId, day) as { article_json: string; status: string } | undefined;
  if (!row) return null;
  const parsed = JSON.parse(row.article_json) as Record<string, unknown>;
  const items = Array.isArray(parsed.items) ? parsed.items : [parsed];
  return { status: row.status, cards: items.length };
}

function readNewsCache(db: DatabaseSync, id: string): Record<string, unknown> {
  const row = db
    .prepare('SELECT ai_cache_json FROM news_items WHERE id = ?')
    .get(id) as { ai_cache_json: string } | undefined;
  assert.ok(row, `news row ${id} should exist`);
  return JSON.parse(row.ai_cache_json) as Record<string, unknown>;
}

function readQuota(db: DatabaseSync, userId: string): { date: string; count: number } | null {
  const row = db
    .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'news_ai_daily_quota'")
    .get(userId) as { value_json: string } | undefined;
  return row ? (JSON.parse(row.value_json) as { date: string; count: number }) : null;
}

function makeNewsDir(items: Array<Record<string, unknown>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-newsdir-'));
  writeFileSync(join(dir, 'feed.json'), JSON.stringify({ items }));
  return dir;
}

function countLearningCalls(calls: RelayAskOptions[]): number {
  return calls.filter((c) => c.scopeId.startsWith('learning:')).length;
}

function countNewsCalls(calls: RelayAskOptions[]): number {
  return calls.filter((c) => c.scopeId === 'system:news-overview').length;
}

// ---------------------------------------------------------------------------
// 1. 双关：both modules off, two-user DB -> zero model requests, no proxy user
// ---------------------------------------------------------------------------

test('WB-040 双关：机主两个模块都关闭时两个 tick 零模型请求，不换人代跑，公共新闻导入与历史保留', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'synth_owner',
    password: 'test-pass-1234',
    role: 'super_admin',
    moduleFlags: { news: false, learning: false },
  });
  const member = createUser(db, {
    username: 'synth_member',
    password: 'test-pass-1234',
    role: 'member',
  });
  // History that must survive: a prior learning day and a summarized news row.
  db.prepare(
    `INSERT INTO learning_days (user_id, day, article_json, progress_json, status)
     VALUES (?, '2026-12-24', ?, '{}', 'ready')`
  ).run(owner.id, JSON.stringify({ items: [{ title: '历史学习卡片' }] }));
  insertNewsItem(db, 'hist_done', { status: 'ready', summary: '历史摘要' });
  insertNewsItem(db, 'hist_pending');
  const newsDir = makeNewsDir([
    { id: 'feed_off_1', title: '公共导入快讯', source: '合成源', body: '合成正文' },
  ]);
  const { bridge, calls } = createLoopbackRelay();

  try {
    const learning = await runDailyLearningTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
    const news = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: NOW_IN_WINDOW,
      env: {},
      newsDir,
    });

    assert.equal(calls.length, 0);
    assert.equal(learning.executed, false);
    assert.equal(learning.skippedReason, 'module_disabled');
    assert.equal(learning.generated, 0);
    assert.equal(news.executed, false);
    assert.equal(news.skippedReason, 'module_disabled');
    assert.equal(news.summarized, 0);
    // Public news ingestion is not a module-gated AI action and still runs.
    assert.equal(news.ingested, 1);

    // No learning rows were created for either user; the historical row remains untouched.
    const learningRows = db
      .prepare('SELECT user_id, day, article_json FROM learning_days')
      .all() as Array<{ user_id: string; day: string; article_json: string }>;
    assert.equal(learningRows.length, 1);
    assert.equal(learningRows[0]!.user_id, owner.id);
    assert.equal(learningRows[0]!.day, '2026-12-24');
    assert.match(learningRows[0]!.article_json, /历史学习卡片/);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS c FROM learning_days WHERE user_id = ?').get(member.id) as { c: number }).c,
      0
    );

    // Ingested item exists but stays unsummarized; pending stays pending; history keeps summary.
    assert.deepEqual(readNewsCache(db, 'feed_off_1'), {});
    assert.deepEqual(readNewsCache(db, 'hist_pending'), {});
    assert.deepEqual(readNewsCache(db, 'hist_done'), { status: 'ready', summary: '历史摘要' });
    assert.equal(readQuota(db, owner.id), null);
    assert.equal(readQuota(db, member.id), null);

    // No proxy run as member: member flags remain enabled and untouched.
    assert.deepEqual(JSON.parse(rawFlagsOf(db, member.id)), {
      calendar: true,
      news: true,
      learning: true,
      apps: true,
    });
    assert.deepEqual(JSON.parse(rawFlagsOf(db, owner.id)), {
      calendar: true,
      news: false,
      learning: false,
      apps: true,
    });
  } finally {
    db.close();
    rmSync(newsDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. 单开：learning only / news only
// ---------------------------------------------------------------------------

test('WB-040 单开：仅学习开启只生成 4 张学习卡，新闻摘要 0 请求且导入继续', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'synth_owner',
    password: 'test-pass-1234',
    role: 'super_admin',
    moduleFlags: { news: false, learning: true },
  });
  const member = createUser(db, {
    username: 'synth_member',
    password: 'test-pass-1234',
    role: 'member',
  });
  insertNewsItem(db, 'pending_news');
  const newsDir = makeNewsDir([
    { id: 'feed_learning_only', title: '仅学习开启时的导入', source: '合成源' },
  ]);
  const { bridge, calls } = createLoopbackRelay();

  try {
    const learning = await runDailyLearningTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
    assert.equal(learning.executed, true);
    assert.equal(learning.generated, 4);
    assert.equal(calls.length, 4);
    assert.equal(countLearningCalls(calls), 4);
    assert.equal(countNewsCalls(calls), 0);
    for (const call of calls) {
      assert.equal(call.scopeId, `learning:${DAY}`);
      assert.equal(call.actor.userId, owner.id);
    }
    assert.deepEqual(readLearningSummary(db, owner.id, DAY), { status: 'ready', cards: 4 });
    assert.equal(readLearningSummary(db, member.id, DAY), null);

    const news = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: NOW_IN_WINDOW,
      env: {},
      newsDir,
    });
    assert.equal(news.executed, false);
    assert.equal(news.skippedReason, 'module_disabled');
    assert.equal(news.summarized, 0);
    assert.equal(news.ingested, 1);
    assert.equal(calls.length, 4);
    assert.deepEqual(readNewsCache(db, 'pending_news'), {});
    assert.deepEqual(readNewsCache(db, 'feed_learning_only'), {});
    assert.equal(readQuota(db, owner.id), null);
  } finally {
    db.close();
    rmSync(newsDir, { recursive: true, force: true });
  }
});

test('WB-040 单开：仅新闻开启只生成 1 条摘要，学习生成 0 请求', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'synth_owner',
    password: 'test-pass-1234',
    role: 'super_admin',
    moduleFlags: { news: true, learning: false },
  });
  insertNewsItem(db, 'news_only_1');
  const { bridge, calls } = createLoopbackRelay();

  try {
    const news = await runNewsQueueTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
    assert.equal(news.executed, true);
    assert.equal(news.summarized, 1);
    assert.equal(news.failed, 0);
    assert.equal(calls.length, 1);
    assert.equal(countNewsCalls(calls), 1);
    assert.equal(countLearningCalls(calls), 0);
    assert.equal(calls[0]!.scopeId, 'system:news-overview');
    assert.equal(calls[0]!.actor.userId, owner.id);
    assert.equal(readNewsCache(db, 'news_only_1').status, 'ready');
    assert.equal(readQuota(db, owner.id)?.count, 1);

    const learning = await runDailyLearningTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
    assert.equal(learning.executed, false);
    assert.equal(learning.skippedReason, 'module_disabled');
    assert.equal(learning.generated, 0);
    assert.equal(calls.length, 1);
    assert.equal(readLearningSummary(db, owner.id, DAY), null);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 3. 全开 + member preference isolation
// ---------------------------------------------------------------------------

test('WB-040 全开：机主两个模块开启共 5 次请求；普通成员关闭只影响其自身', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'synth_owner',
    password: 'test-pass-1234',
    role: 'super_admin',
  });
  const member = createUser(db, {
    username: 'synth_member',
    password: 'test-pass-1234',
    role: 'member',
    moduleFlags: { news: false, learning: false },
  });
  insertNewsItem(db, 'all_on_1');
  const { bridge, calls } = createLoopbackRelay();

  try {
    const learning = await runDailyLearningTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
    const news = await runNewsQueueTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });

    assert.equal(learning.generated, 4);
    assert.equal(news.summarized, 1);
    assert.equal(calls.length, 5);
    assert.equal(countLearningCalls(calls), 4);
    assert.equal(countNewsCalls(calls), 1);
    for (const call of calls) assert.equal(call.actor.userId, owner.id);

    assert.deepEqual(readLearningSummary(db, owner.id, DAY), { status: 'ready', cards: 4 });
    assert.equal(readNewsCache(db, 'all_on_1').status, 'ready');
    assert.equal(readQuota(db, owner.id)?.count, 1);

    // Member rows untouched and member's own flags still deny their own reads.
    assert.equal(readLearningSummary(db, member.id, DAY), null);
    assert.equal(readQuota(db, member.id), null);
    const memberActor = {
      userId: member.id,
      username: member.username,
      displayName: member.displayName,
      role: member.role,
      status: member.status,
      moduleFlags: mapUserRow(
        db.prepare('SELECT * FROM users WHERE id = ?').get(member.id) as never
      ).moduleFlags,
      aiPolicy: member.aiPolicy,
      authType: 'session' as const,
      allowDirectWrite: false,
      tenantId: 'default',
    } as Actor;
    assert.equal(resolveModuleEnabled(memberActor, 'learning'), false);
    assert.equal(resolveModuleEnabled(memberActor, 'news'), false);
    assert.equal(can(memberActor, 'learning.read'), false);
    assert.equal(can(memberActor, 'news.read'), false);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Persisted missing key / wrong type / empty -> default deny; explicit true kept
// ---------------------------------------------------------------------------

test('WB-040 持久化缺键、错型、无明确授权默认拒绝；显式 true 放行；其他模块默认策略不变', async () => {
  const cases: Array<{ label: string; rawFlags: string; expectLearning: number; expectNews: number }> = [
    { label: 'missing_keys', rawFlags: '{"calendar":true,"apps":true}', expectLearning: 0, expectNews: 0 },
    { label: 'wrong_type', rawFlags: '{"calendar":true,"news":"true","learning":1,"apps":true}', expectLearning: 0, expectNews: 0 },
    { label: 'empty_no_explicit_auth', rawFlags: '{}', expectLearning: 0, expectNews: 0 },
    { label: 'partial_missing_learning', rawFlags: '{"calendar":true,"news":true,"apps":true}', expectLearning: 0, expectNews: 1 },
    { label: 'partial_missing_news', rawFlags: '{"calendar":true,"learning":true,"apps":true}', expectLearning: 4, expectNews: 0 },
    { label: 'explicit_true', rawFlags: '{"calendar":true,"news":true,"learning":true,"apps":true}', expectLearning: 4, expectNews: 1 },
  ];

  for (const testCase of cases) {
    const db = openDatabase(':memory:', { initSchema: true });
    const owner = createUser(db, {
      username: 'synth_owner',
      password: 'test-pass-1234',
      role: 'super_admin',
    });
    setRawFlags(db, owner.id, testCase.rawFlags);
    insertNewsItem(db, `news_${testCase.label}`);
    const { bridge, calls } = createLoopbackRelay();

    try {
      const parsed = JSON.parse(testCase.rawFlags) as Record<string, unknown>;
      const row = db.prepare('SELECT * FROM users WHERE id = ?').get(owner.id) as never;
      const mapped = mapUserRow(row);
      // news/learning: explicit boolean true only; missing/wrong type -> false.
      assert.equal(mapped.moduleFlags.news, parsed.news === true, `${testCase.label}: news mapping`);
      assert.equal(
        mapped.moduleFlags.learning,
        parsed.learning === true,
        `${testCase.label}: learning mapping`
      );
      // Other modules keep role-default merge policy (calendar/apps default true for super_admin).
      assert.equal(mapped.moduleFlags.calendar, true, `${testCase.label}: calendar default kept`);
      assert.equal(mapped.moduleFlags.apps, true, `${testCase.label}: apps default kept`);

      const actor = {
        userId: owner.id,
        username: owner.username,
        displayName: owner.displayName,
        role: owner.role,
        status: owner.status,
        moduleFlags: mapped.moduleFlags,
        aiPolicy: mapped.aiPolicy,
        authType: 'session' as const,
        allowDirectWrite: false,
        tenantId: 'default',
      } as Actor;
      assert.equal(can(actor, 'calendar.read'), true, `${testCase.label}: calendar.read kept`);
      assert.equal(
        can(actor, 'news.read'),
        testCase.expectNews > 0,
        `${testCase.label}: news.read follows explicit flag`
      );
      assert.equal(
        can(actor, 'learning.read'),
        testCase.expectLearning > 0,
        `${testCase.label}: learning.read follows explicit flag`
      );

      const learning = await runDailyLearningTick({
        db,
        relayBridge: bridge,
        now: NOW_IN_WINDOW,
        env: {},
      });
      const news = await runNewsQueueTick({
        db,
        relayBridge: bridge,
        now: NOW_IN_WINDOW,
        env: {},
      });

      assert.equal(countLearningCalls(calls), testCase.expectLearning, `${testCase.label}: learning calls`);
      assert.equal(countNewsCalls(calls), testCase.expectNews, `${testCase.label}: news calls`);
      if (testCase.expectLearning === 0) {
        assert.equal(learning.executed, false, `${testCase.label}: learning skipped`);
        assert.equal(learning.skippedReason, 'module_disabled');
        assert.equal(readLearningSummary(db, owner.id, DAY), null);
      } else {
        assert.equal(learning.generated, 4);
        assert.deepEqual(readLearningSummary(db, owner.id, DAY), { status: 'ready', cards: 4 });
      }
      if (testCase.expectNews === 0) {
        assert.equal(news.executed, false, `${testCase.label}: news skipped`);
        assert.equal(news.skippedReason, 'module_disabled');
        assert.deepEqual(readNewsCache(db, `news_${testCase.label}`), {});
        assert.equal(readQuota(db, owner.id), null);
      } else {
        assert.equal(news.summarized, 1);
        assert.equal(readNewsCache(db, `news_${testCase.label}`).status, 'ready');
        assert.equal(readQuota(db, owner.id)?.count, 1);
      }
    } finally {
      db.close();
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Revocation: re-checked before every dispatch; in-flight replies not persisted
// ---------------------------------------------------------------------------

test('WB-040 撤权：每次派发前复核，撤权后不再新发，进行中响应不回写，历史保留', async () => {
  // News: revoke while the 2nd item is in flight -> 1st persists, 2nd reply dropped, 3rd never sent.
  {
    const db = openDatabase(':memory:', { initSchema: true });
    const owner = createUser(db, {
      username: 'synth_owner',
      password: 'test-pass-1234',
      role: 'super_admin',
    });
    insertNewsItem(db, 'rev_a', {}, '2026-12-25T03:00:00.000Z');
    insertNewsItem(db, 'rev_b', {}, '2026-12-25T02:00:00.000Z');
    insertNewsItem(db, 'rev_c', {}, '2026-12-25T01:00:00.000Z');
    let revoked = false;
    const { bridge, calls } = createLoopbackRelay({
      ask: (_opts, index) => {
        if (index === 1) {
          revoked = true;
          setRawFlags(db, owner.id, '{"calendar":true,"news":false,"learning":true,"apps":true}');
        }
        return `摘要 ${index + 1}`;
      },
    });
    try {
      const res = await runNewsQueueTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
      assert.equal(revoked, true);
      assert.equal(res.summarized, 1);
      assert.equal(res.failed, 0);
      assert.equal(countNewsCalls(calls), 2);
      assert.equal(readNewsCache(db, 'rev_a').status, 'ready');
      assert.deepEqual(readNewsCache(db, 'rev_b'), {});
      assert.deepEqual(readNewsCache(db, 'rev_c'), {});
      assert.equal(readQuota(db, owner.id)?.count, 1);

      const after = await runNewsQueueTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
      assert.equal(after.executed, false);
      assert.equal(after.skippedReason, 'module_disabled');
      assert.equal(countNewsCalls(calls), 2);
      assert.deepEqual(readNewsCache(db, 'rev_b'), {});
      assert.deepEqual(readNewsCache(db, 'rev_c'), {});
    } finally {
      db.close();
    }
  }

  // Learning: revoke while the 3rd card is in flight -> first 2 cards kept, 3rd dropped, no 4th sent.
  {
    const db = openDatabase(':memory:', { initSchema: true });
    const owner = createUser(db, {
      username: 'synth_owner',
      password: 'test-pass-1234',
      role: 'super_admin',
    });
    let revoked = false;
    const { bridge, calls } = createLoopbackRelay({
      ask: (_opts, index) => {
        if (index === 2) {
          revoked = true;
          setRawFlags(db, owner.id, '{"calendar":true,"news":true,"learning":false,"apps":true}');
        }
        return JSON.stringify({
          title: `撤权前卡片 ${index + 1}`,
          summary: '摘要',
          body: '正文',
          source: '合成学习源',
          quiz: buildStrictQuiz(`撤权前${index + 1}`),
        });
      },
    });
    try {
      const res = await runDailyLearningTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
      assert.equal(revoked, true);
      assert.equal(res.executed, true);
      assert.equal(res.generated, 2);
      assert.match(res.error ?? '', /未被机主授权/);
      assert.equal(countLearningCalls(calls), 3);
      const summary = readLearningSummary(db, owner.id, DAY);
      assert.ok(summary);
      assert.equal(summary.cards, 2);
      const rawRow = db
        .prepare('SELECT article_json FROM learning_days WHERE user_id = ? AND day = ?')
        .get(owner.id, DAY) as { article_json: string };
      const parsedArticle = JSON.parse(rawRow.article_json) as { items?: unknown[] };
      const dayState = computeLearningDayStatus(parsedArticle.items);
      assert.equal(summary.status, 'partial');
      assert.equal(dayState.validCount, 2);
      assert.equal(dayState.targetCount, 4);

      const after = await runDailyLearningTick({ db, relayBridge: bridge, now: NOW_IN_WINDOW, env: {} });
      assert.equal(after.executed, false);
      assert.equal(after.skippedReason, 'module_disabled');
      assert.equal(countLearningCalls(calls), 3);
      // Partial history survives revocation.
      assert.equal(readLearningSummary(db, owner.id, DAY)?.cards, 2);
    } finally {
      db.close();
    }
  }
});

// ---------------------------------------------------------------------------
// 6. Authoritative DB re-check even when a stale ownerActor is supplied
// ---------------------------------------------------------------------------

test('WB-040 机主核对：传入过期 ownerActor 时仍以数据库有效状态为准，全局离线开关优先', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'synth_owner',
    password: 'test-pass-1234',
    role: 'super_admin',
  });
  insertNewsItem(db, 'stale_news');
  // Persisted row revokes both modules after the caller cached an "enabled" actor.
  setRawFlags(db, owner.id, '{"calendar":true,"news":false,"learning":false,"apps":true}');
  const staleOwnerActor: Actor = {
    userId: owner.id,
    username: owner.username,
    displayName: owner.displayName,
    role: owner.role,
    status: owner.status,
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
    aiPolicy: owner.aiPolicy,
    authType: 'session',
    allowDirectWrite: false,
    tenantId: 'default',
  };
  const { bridge, calls } = createLoopbackRelay();

  try {
    const base = { db, relayBridge: bridge, now: NOW_IN_WINDOW, ownerActor: staleOwnerActor };
    const learning = await runDailyLearningTick({ ...base, env: {} });
    assert.equal(learning.generated, 0);
    assert.match(learning.error ?? '', /未被机主授权/);
    assert.equal(readLearningSummary(db, owner.id, DAY), null);

    const news = await runNewsQueueTick({ ...base, env: {} });
    assert.equal(news.summarized, 0);
    assert.equal(news.failed, 0);
    assert.deepEqual(readNewsCache(db, 'stale_news'), {});
    assert.equal(readQuota(db, owner.id), null);
    assert.equal(calls.length, 0);

    // Global offline/standalone switches still take precedence over module state.
    for (const env of [{ WB_NEWS_DELIVERY: 'disabled' }, { WB_STANDALONE_DESKTOP: '1' }]) {
      const offNews = await runNewsQueueTick({ ...base, env });
      assert.equal(offNews.executed, false);
      assert.equal(offNews.skippedReason, 'external_disabled');
      const offLearning = await runDailyLearningTick({ ...base, env });
      assert.equal(offLearning.executed, false);
      assert.equal(offLearning.skippedReason, 'external_disabled');
    }
    assert.equal(calls.length, 0);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 7. Refresh / restart / manual tick paths
// ---------------------------------------------------------------------------

test('WB-040 刷新重启与手动定时路径：新调度器与 runTickNow 均按当前持久化状态复核', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW_IN_WINDOW.getTime() });
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'synth_owner',
    password: 'test-pass-1234',
    role: 'super_admin',
  });
  insertNewsItem(db, 'restart_news_1');
  const { bridge, calls } = createLoopbackRelay();
  const { actionEngine, sseHub } = createApiApp({ db, relayBridge: bridge });
  const schedulerEnv = { WB_DISABLE_PATROL: '1', WB_NEWS_BUILTIN_SOURCES: '0' };

  const makeScheduler = () =>
    createBackgroundScheduler({
      db,
      actionEngine,
      sseHub,
      relayBridge: bridge,
      env: schedulerEnv,
    });

  try {
    // Day 1, flags on: manual learning + news ticks generate 4 + 1 = 5 requests.
    const schedulerA = makeScheduler();
    const learningRun = await schedulerA.runTickNow('learning');
    const learningResult = learningRun.results.learning as Record<string, unknown>;
    assert.equal(learningResult.generated, 4);
    assert.equal(countLearningCalls(calls), 4);

    const newsRun = await schedulerA.runTickNow('news');
    const newsGroup = newsRun.results.news as Record<string, unknown>;
    const newsResult = newsGroup.news as Record<string, unknown>;
    assert.equal(newsResult.summarized, 1);
    assert.equal(countNewsCalls(calls), 1);
    assert.equal(calls.length, 5);
    assert.deepEqual(readLearningSummary(db, owner.id, DAY), { status: 'ready', cards: 4 });
    assert.equal(readNewsCache(db, 'restart_news_1').status, 'ready');

    // Flags off via persisted row (settings save); same scheduler instance re-checks per tick.
    setRawFlags(db, owner.id, '{"calendar":true,"news":false,"learning":false,"apps":true}');
    const newsAfterOff = await schedulerA.runTickNow('news');
    assert.equal(
      ((newsAfterOff.results.news as Record<string, unknown>).news as Record<string, unknown>)
        .skippedReason,
      'module_disabled'
    );
    assert.equal(calls.length, 5);

    // Day 2 after restart: new scheduler instance, flags still off -> zero new requests.
    t.mock.timers.setTime(new Date('2026-12-26T10:05:00+08:00').getTime());
    insertNewsItem(db, 'restart_news_2', {}, '2026-12-26T01:00:00.000Z');
    const schedulerB = makeScheduler();
    const bLearning = await schedulerB.runTickNow('learning');
    assert.equal(
      (bLearning.results.learning as Record<string, unknown>).skippedReason,
      'module_disabled'
    );
    const bAll = await schedulerB.runTickNow('all');
    const bMinute = bAll.results.minute as Record<string, unknown>;
    assert.equal(
      (bMinute.learning as Record<string, unknown>).skippedReason,
      'module_disabled'
    );
    const bNews = bAll.results.news as Record<string, unknown>;
    assert.equal(
      (bNews.news as Record<string, unknown>).skippedReason,
      'module_disabled'
    );
    assert.equal(calls.length, 5);
    assert.equal(readLearningSummary(db, owner.id, '2026-12-26'), null);
    assert.deepEqual(readNewsCache(db, 'restart_news_2'), {});
    // Day 1 history still intact.
    assert.deepEqual(readLearningSummary(db, owner.id, DAY), { status: 'ready', cards: 4 });

    // Flags back on + another restart: manual ticks resume for day 2 (4 + 1 new requests).
    setRawFlags(db, owner.id, '{"calendar":true,"news":true,"learning":true,"apps":true}');
    const schedulerC = makeScheduler();
    const cLearning = await schedulerC.runTickNow('learning');
    assert.equal((cLearning.results.learning as Record<string, unknown>).generated, 4);
    const cNews = await schedulerC.runTickNow('news');
    assert.equal(
      ((cNews.results.news as Record<string, unknown>).news as Record<string, unknown>).summarized,
      1
    );
    assert.equal(calls.length, 10);
    assert.equal(countLearningCalls(calls), 8);
    assert.equal(countNewsCalls(calls), 2);
    assert.deepEqual(readLearningSummary(db, owner.id, '2026-12-26'), {
      status: 'ready',
      cards: 4,
    });
    assert.equal(readNewsCache(db, 'restart_news_2').status, 'ready');
  } finally {
    db.close();
  }
});
