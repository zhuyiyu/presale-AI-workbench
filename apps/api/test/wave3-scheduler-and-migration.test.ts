import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createApiApp } from '../src/app.js';
import type { RelayAskOptions, RelayBridge } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { computeLearningDayStatus } from '../src/jobs/learning-content.js';
import {
  AUTO_OVERVIEW_BATCH_SIZE,
  AUTO_OVERVIEW_DAILY_LIMIT,
  createBackgroundScheduler,
  getBeijingParts,
  isExternalJobsDisabled,
  isNewsAiWindow,
  runDailyLearningTick,
  runExternalCalendarSyncTick,
  runMeetingReminderTick,
  runNewsQueueTick,
  runSiyuanSyncTick,
  runSnapshotTick,
} from '../src/jobs/scheduler.js';
import {
  createOwnerStateProjection,
  loadLegacyModule,
  recordSiyuanHeartbeat,
  resolveLegacyModulePath,
  type SiyuanHeartbeatReport,
} from '../src/legacy-adapters/state-projection.js';
import { SseHub, type SseCalendarReminderEvent, type SseEvent } from '../src/sse/hub.js';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures', import.meta.url));

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function createMockRelayBridge(options: {
  online?: boolean;
  ask?: (opts: RelayAskOptions, callIndex: number) => string | Promise<string>;
}): { bridge: RelayBridge; calls: RelayAskOptions[] } {
  const calls: RelayAskOptions[] = [];
  const bridge = {
    isOnline: () => options.online ?? true,
    ask: async (opts: RelayAskOptions) => {
      const index = calls.length;
      calls.push(opts);
      if (options.ask) return await options.ask(opts, index);
      return '好的';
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
  data: Record<string, unknown>,
  aiCache: Record<string, unknown> = {},
  ts = '2026-12-25T02:00:00.000Z'
): void {
  db.prepare(
    `INSERT OR IGNORE INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(id, JSON.stringify(data), JSON.stringify(aiCache), ts, ts);
}

// ---------------------------------------------------------------------------
// 1. Beijing time window helpers
// ---------------------------------------------------------------------------

test('Wave3 WP3.1: Beijing news AI window and clock helpers are host-timezone deterministic', () => {
  const cases: Array<[string, boolean]> = [
    ['2026-12-25T09:59:00+08:00', false],
    ['2026-12-25T10:00:00+08:00', true],
    ['2026-12-25T16:59:59+08:00', true],
    ['2026-12-25T17:00:00+08:00', false],
    ['2026-12-25T23:30:00+08:00', false],
    ['2026-12-25T01:59:00Z', false], // 09:59 Beijing
    ['2026-12-25T02:00:00Z', true], // 10:00 Beijing
    ['2026-12-25T08:59:00Z', true], // 16:59 Beijing
    ['2026-12-25T09:00:00Z', false], // 17:00 Beijing
  ];
  for (const [iso, expected] of cases) {
    assert.equal(isNewsAiWindow(new Date(iso)), expected, iso);
  }

  assert.deepEqual(getBeijingParts(new Date('2026-12-25T01:52:00Z')), {
    ymd: '2026-12-25',
    hour: 9,
    minute: 52,
    hhmm: '09:52',
  });
  assert.deepEqual(getBeijingParts(new Date('2026-12-31T16:30:00Z')), {
    ymd: '2027-01-01',
    hour: 0,
    minute: 30,
    hhmm: '00:30',
  });

  assert.equal(AUTO_OVERVIEW_DAILY_LIMIT, 100);
  assert.equal(AUTO_OVERVIEW_BATCH_SIZE, 5);
  assert.equal(isExternalJobsDisabled({ WB_NEWS_DELIVERY: 'disabled' }), true);
  assert.equal(isExternalJobsDisabled({ WB_STANDALONE_DESKTOP: '1' }), true);
  assert.equal(isExternalJobsDisabled({}), false);
});

// ---------------------------------------------------------------------------
// 2. External jobs disabled
// ---------------------------------------------------------------------------

test('Wave3 WP3.1: external jobs disabled short-circuits every external tick with zero relay calls', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'w3-disabled',
    password: 'test-pass-1234',
    role: 'super_admin',
  });
  const sseHub = new SseHub();
  const { bridge, calls } = createMockRelayBridge({
    ask: () => {
      throw new Error('relay should never be called when external jobs are disabled');
    },
  });
  insertNewsItem(db, 'disabled_news_1', { title: '不应被处理', source: '测试源' });

  const tempDir = mkdtempSync(join(tmpdir(), 'wb-w3-disabled-'));
  const syncFile = join(tempDir, 'sync.json');
  writeFileSync(
    syncFile,
    JSON.stringify({
      siyuan: { enabled: true, token: 'secret-token', notebookId: 'nb-1' },
      calendar: { enabled: true, source: 'ical', icalText: 'BEGIN:VCALENDAR\nEND:VCALENDAR' },
    })
  );
  const now = new Date('2026-12-25T10:30:00+08:00');

  try {
    const envs: NodeJS.ProcessEnv[] = [
      { WB_NEWS_DELIVERY: 'disabled' },
      { WB_STANDALONE_DESKTOP: '1' },
    ];
    for (const env of envs) {
      const news = await runNewsQueueTick({ db, relayBridge: bridge, now, env });
      assert.equal(news.executed, false);
      assert.equal(news.skippedReason, 'external_disabled');
      assert.equal(news.summarized, 0);

      const learning = await runDailyLearningTick({ db, relayBridge: bridge, now, env });
      assert.equal(learning.executed, false);
      assert.equal(learning.skippedReason, 'external_disabled');
      assert.equal(learning.generated, 0);

      const siyuan = await runSiyuanSyncTick({
        db,
        sseHub,
        now,
        env,
        syncFile,
        ownerUserId: user.id,
      });
      assert.equal(siyuan.executed, false);
      assert.equal(siyuan.skippedReason, 'external_disabled');

      const calendar = await runExternalCalendarSyncTick({
        db,
        sseHub,
        now,
        env,
        syncFile,
        ownerUserId: user.id,
      });
      assert.equal(calendar.executed, false);
      assert.equal(calendar.skippedReason, 'external_disabled');
    }
    assert.equal(calls.length, 0);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. News queue tick
// ---------------------------------------------------------------------------

test('Wave3 WP3.1: runNewsQueueTick processes max 5 pending items with reasoning none, marks failures, and enforces daily limit 100', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'w3-news',
    password: '{{SECRET_7fx9v3ma}}',
    role: 'super_admin',
  });
  for (let i = 1; i <= 7; i += 1) {
    insertNewsItem(db, `news_${i}`, {
      title: `资讯标题 ${i}`,
      source: '测试源',
      category: '行业动态',
      url: `https://example.com/news/${i}`,
      publishedAt: '2026-12-25T01:00:00.000Z',
      body: `这是第 ${i} 条资讯正文，用于验证自动概述队列。`,
    });
  }

  let failOnIndex = -1;
  const { bridge, calls } = createMockRelayBridge({
    ask: (opts, index) => {
      if (index === failOnIndex) throw new Error('relay timeout');
      const payload = opts.messages[1]?.content;
      const parsed = typeof payload === 'string' ? (JSON.parse(payload) as { id?: string }) : {};
      return `简洁摘要：${parsed.id ?? 'unknown'}`;
    },
  });

  try {
    // Outside Beijing AI window (09:59) -> skip without any relay calls
    const outside = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T09:59:00+08:00'),
      env: {},
      ownerActor: undefined,
    });
    assert.equal(outside.executed, false);
    assert.equal(outside.skippedReason, 'outside_window');
    assert.equal(outside.summarized, 0);
    assert.equal(calls.length, 0);

    // Daytime window (10:05) -> process batch of max 5
    const res = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T10:05:00+08:00'),
      env: {},
    });
    assert.equal(res.executed, true);
    assert.equal(res.ingested, 0);
    assert.equal(res.summarized, 5);
    assert.equal(res.failed, 0);
    assert.equal(res.dailyUsed, 5);
    assert.equal(calls.length, 5);
    for (const call of calls) {
      assert.equal(call.scopeId, 'system:news-overview');
      assert.equal(call.requestedCapability, 'restricted');
      assert.equal(call.reasoning, 'none');
      assert.equal(call.timeoutMs, 45_000);
      assert.equal(call.actor.userId, user.id);
    }

    const rowsAfterBatch = db
      .prepare('SELECT id, ai_cache_json FROM news_items ORDER BY id')
      .all() as Array<{ id: string; ai_cache_json: string }>;
    const readyRows = rowsAfterBatch.filter((r) => {
      const ai = JSON.parse(r.ai_cache_json) as Record<string, unknown>;
      return ai.status === 'ready' && typeof ai.summary === 'string' && ai.summary.includes(r.id);
    });
    const stillPending = rowsAfterBatch.filter((r) => r.ai_cache_json === '{}');
    assert.equal(readyRows.length, 5);
    assert.equal(stillPending.length, 2);

    const quotaRow = db
      .prepare(
        "SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'news_ai_daily_quota'"
      )
      .get(user.id) as { value_json: string };
    assert.deepEqual(JSON.parse(quotaRow.value_json), { date: '2026-12-25', count: 5 });

    // Next tick handles remaining 2: first fails, second succeeds without crashing the loop
    failOnIndex = 5;
    const res2 = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T10:06:00+08:00'),
      env: {},
    });
    assert.equal(res2.executed, true);
    assert.equal(res2.summarized, 1);
    assert.equal(res2.failed, 1);
    assert.equal(res2.dailyUsed, 6);
    assert.equal(calls.length, 7);
    const failedRows = (
      db.prepare('SELECT id, ai_cache_json FROM news_items').all() as Array<{
        id: string;
        ai_cache_json: string;
      }>
    ).filter((r) => (JSON.parse(r.ai_cache_json) as Record<string, unknown>).status === 'failed');
    assert.equal(failedRows.length, 1);
    assert.equal(
      (JSON.parse(failedRows[0]!.ai_cache_json) as Record<string, unknown>).error,
      'relay timeout'
    );

    // Failed items are excluded from pending; nothing left to summarize
    const res3 = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T10:07:00+08:00'),
      env: {},
    });
    assert.equal(res3.executed, true);
    assert.equal(res3.summarized, 0);
    assert.equal(res3.failed, 0);
    assert.equal(calls.length, 7);

    // Relay offline check (quota reset to 0 for the day)
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'news_ai_daily_quota', ?, ?)
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(user.id, JSON.stringify({ date: '2026-12-25', count: 0 }), '2026-12-25T02:07:00.000Z');
    insertNewsItem(db, 'news_offline_probe', { title: '离线探测', source: '测试源' });
    const offlineBridge = createMockRelayBridge({ online: false });
    const offline = await runNewsQueueTick({
      db,
      relayBridge: offlineBridge.bridge,
      now: new Date('2026-12-25T10:08:00+08:00'),
      env: {},
    });
    assert.equal(offline.executed, false);
    assert.equal(offline.skippedReason, 'relay_offline');
    assert.equal(offlineBridge.calls.length, 0);

    // Daily limit reached (100) -> skip without relay calls
    db.prepare(
      `UPDATE user_settings SET value_json = ?, updated_at = ?
       WHERE user_id = ? AND setting_key = 'news_ai_daily_quota'`
    ).run(
      JSON.stringify({ date: '2026-12-25', count: 100 }),
      '2026-12-25T02:08:00.000Z',
      user.id
    );
    const limit = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T10:09:00+08:00'),
      env: {},
    });
    assert.equal(limit.executed, false);
    assert.equal(limit.skippedReason, 'daily_limit_reached');
    assert.equal(limit.dailyUsed, 100);
    assert.equal(limit.summarized, 0);
    assert.equal(calls.length, 7);
  } finally {
    db.close();
  }
});

test('Wave3 WP3.1: runNewsQueueTick ingests unseen items from NEWS_DIR JSON feeds safely', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  createUser(db, {
    username: 'w3-news-dir',
    password: '{{SECRET_m2q8t4zz}}',
    role: 'super_admin',
  });
  const tempDir = mkdtempSync(join(tmpdir(), 'wb-w3-newsdir-'));
  writeFileSync(
    join(tempDir, 'feed.json'),
    JSON.stringify({
      updatedAt: '2026-12-25T02:00:00.000Z',
      items: [
        {
          id: 'feed_item_1',
          title: '外部快讯一',
          source: '快讯源',
          category: '行业动态',
          url: 'https://example.com/feed/1',
          publishedAt: '2026-12-25T01:30:00.000Z',
          body: '外部快讯正文一',
        },
        {
          title: '外部快讯二（无 id 自动派生）',
          source: '快讯源',
          url: 'https://example.com/feed/2',
          body: '外部快讯正文二',
        },
      ],
    })
  );
  writeFileSync(join(tempDir, 'broken.json'), '{not valid json');
  writeFileSync(join(tempDir, 'ignore.txt'), 'not a json feed');

  const { bridge, calls } = createMockRelayBridge({
    ask: () => '外部资讯摘要',
  });

  try {
    const res = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T10:10:00+08:00'),
      env: {},
      newsDir: tempDir,
    });
    assert.equal(res.executed, true);
    assert.equal(res.ingested, 2);
    assert.equal(res.summarized, 2);
    assert.equal(res.failed, 0);
    assert.equal(calls.length, 2);

    const rows = db
      .prepare('SELECT id, data_json, ai_cache_json FROM news_items ORDER BY id')
      .all() as Array<{ id: string; data_json: string; ai_cache_json: string }>;
    assert.equal(rows.length, 2);
    assert.ok(rows.some((r) => r.id === 'feed_item_1'));
    assert.ok(
      rows.some((r) => {
        const data = JSON.parse(r.data_json) as Record<string, unknown>;
        return data.title === '外部快讯二（无 id 自动派生）' && /^news_[a-f0-9]{20}$/.test(r.id);
      })
    );

    // Re-scan is idempotent (INSERT OR IGNORE) and nothing remains pending
    const res2 = await runNewsQueueTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T10:11:00+08:00'),
      env: {},
      newsDir: tempDir,
    });
    assert.equal(res2.ingested, 0);
    assert.equal(res2.summarized, 0);
    assert.equal(calls.length, 2);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Daily learning tick
// ---------------------------------------------------------------------------

function buildStrictQuiz(label: string) {
  return [1, 2, 3].map((n) => ({
    question: `${label} 问题 ${n}`,
    options: ['选项 A', '选项 B', '选项 C'],
    answerIndex: 1,
    explanation: `${label} 解析 ${n}`,
  }));
}

test('Wave3 WP3.1: runDailyLearningTick skips before 10:00, generates 4 cards with learning_generate, and dedupes same day', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'w3-learning',
    password: '{{SECRET_9pk3w7ab}}',
    role: 'super_admin',
  });

  const { bridge, calls } = createMockRelayBridge({
    ask: (_opts, index) => {
      if (index === 2) {
        return JSON.stringify({
          title: `学习卡片 ${index + 1}`,
          summary: `摘要 ${index + 1}`,
          body: '这是一段包含纯文本学习内容标记的结构化学习正文。',
          source: '测试来源',
          quiz: buildStrictQuiz(`卡片${index + 1}`),
        });
      }
      return JSON.stringify({
        title: `学习卡片 ${index + 1}`,
        summary: `摘要 ${index + 1}`,
        body: `## 正文 ${index + 1}\n\n要点说明`,
        source: '测试来源',
        quiz: buildStrictQuiz(`卡片${index + 1}`),
      });
    },
  });

  try {
    const before = await runDailyLearningTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T09:59:00+08:00'),
      env: {},
    });
    assert.equal(before.executed, false);
    assert.equal(before.skippedReason, 'before_10am');
    assert.equal(before.generated, 0);
    assert.equal(calls.length, 0);

    const res = await runDailyLearningTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T10:00:00+08:00'),
      env: {},
    });
    assert.equal(res.executed, true);
    assert.equal(res.generated, 4);
    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.equal(call.scopeId, 'learning:2026-12-25');
      assert.equal(call.requestedCapability, 'learning_generate');
      assert.equal(call.reasoning, 'none');
      assert.equal(call.timeoutMs, 60_000);
      assert.equal(call.actor.userId, user.id);
    }

    const row = db
      .prepare('SELECT article_json, status FROM learning_days WHERE user_id = ? AND day = ?')
      .get(user.id, '2026-12-25') as { article_json: string; status: string };
    assert.equal(row.status, 'ready');
    const article = JSON.parse(row.article_json) as { items?: Array<Record<string, unknown>> };
    assert.ok(Array.isArray(article.items));
    assert.equal(article.items!.length, 4);
    assert.deepEqual(
      article.items!.map((c) => c.explore),
      ['熟悉', '混合', '跨界', '混合']
    );
    for (const card of article.items!) {
      for (const key of ['id', 'title', 'summary', 'body', 'explore', 'source', 'createdAt']) {
        assert.ok(card[key], `card missing ${key}`);
      }
    }
    const fallbackCard = article.items![2]!;
    assert.match(String(fallbackCard.body), /纯文本学习内容/);
    assert.equal(fallbackCard.explore, '跨界');

    const second = await runDailyLearningTick({
      db,
      relayBridge: bridge,
      now: new Date('2026-12-25T11:00:00+08:00'),
      env: {},
    });
    assert.equal(second.executed, false);
    assert.equal(second.skippedReason, 'already_generated');
    assert.equal(second.generated, 0);
    assert.equal(calls.length, 4);

    // 0.4.0 strict contract: plain prose replies without structured JSON/source/quiz are strictly rejected.
    const proseOnly = createMockRelayBridge({
      ask: () => '这是一段没有 JSON 的纯文本学习内容，0.4.0 严格契约必须拒收。',
    });
    const rejected = await runDailyLearningTick({
      db,
      relayBridge: proseOnly.bridge,
      now: new Date('2026-12-26T10:00:00+08:00'),
      env: {},
    });
    assert.equal(rejected.executed, true);
    assert.equal(rejected.generated, 0);
    assert.ok((rejected.failed ?? 0) > 0);
    assert.match(rejected.error ?? '', /校验失败/);
    const rejectedRow = db
      .prepare('SELECT article_json FROM learning_days WHERE user_id = ? AND day = ?')
      .get(user.id, '2026-12-26');
    assert.equal(rejectedRow, undefined);
  } finally {
    db.close();
  }
});

test('Wave3 WP3.1: runDailyLearningTick persists partial cards incrementally when relay fails mid-way', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'w3-learning-partial',
    password: '{{SECRET_h6n2r8qc}}',
    role: 'super_admin',
  });
  const failing = createMockRelayBridge({
    ask: (_opts, index) => {
      if (index >= 2) throw new Error('relay dropped');
      return JSON.stringify({
        title: `部分卡片 ${index + 1}`,
        summary: '部分摘要',
        body: '部分正文',
        source: '测试来源',
        quiz: buildStrictQuiz(`部分${index + 1}`),
      });
    },
  });

  try {
    const first = await runDailyLearningTick({
      db,
      relayBridge: failing.bridge,
      now: new Date('2026-12-25T10:00:00+08:00'),
      env: {},
    });
    assert.equal(first.executed, true);
    assert.equal(first.generated, 2);
    assert.ok(first.error);

    const row = db
      .prepare('SELECT article_json, status FROM learning_days WHERE user_id = ? AND day = ?')
      .get(user.id, '2026-12-25') as { article_json: string; status: string };
    const partial = JSON.parse(row.article_json) as { items?: unknown[] };
    assert.equal(partial.items?.length, 2);
    const partialState = computeLearningDayStatus(partial.items);
    assert.equal(row.status, 'partial');
    assert.equal(partialState.validCount, 2);
    assert.equal(partialState.targetCount, 4);

    const working = createMockRelayBridge({
      ask: (_opts, index) =>
        JSON.stringify({
          title: `补全卡片 ${index + 1}`,
          summary: '补全摘要',
          body: '补全正文',
          source: '测试来源',
          quiz: buildStrictQuiz(`补全${index + 1}`),
        }),
    });
    const second = await runDailyLearningTick({
      db,
      relayBridge: working.bridge,
      now: new Date('2026-12-25T10:05:00+08:00'),
      env: {},
    });
    assert.equal(second.executed, true);
    assert.equal(second.generated, 2);
    assert.equal(working.calls.length, 2);
    const finalRow = db
      .prepare('SELECT article_json, status FROM learning_days WHERE user_id = ? AND day = ?')
      .get(user.id, '2026-12-25') as { article_json: string; status: string };
    const finalArticle = JSON.parse(finalRow.article_json) as { items?: Array<{ explore: string }> };
    assert.equal(finalArticle.items?.length, 4);
    assert.equal(finalRow.status, 'ready');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 5. Meeting reminder tick
// ---------------------------------------------------------------------------

test('Wave3 WP3.1: runMeetingReminderTick broadcasts calendar.reminder SSE, dedupes, and respects 1..10 minute window', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'w3-reminder',
    password: '{{SECRET_b4v7s2kd}}',
    role: 'member',
  });
  const sseHub = new SseHub();
  const received: SseEvent[] = [];
  sseHub.subscribe(user.id, (event) => received.push(event as SseEvent));

  const insertEvent = db.prepare(
    `INSERT INTO events (
       id, owner_id, project_id, title, start_date, end_date, start_time, end_time,
       all_day, category, location, meeting_url, rrule, note, source, external_uid,
       read_only, version, created_at, updated_at
     ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'work', ?, '', '', '', 'manual', '', 0, 1, ?, ?)`
  );
  const ts = '2026-12-25T01:00:00.000Z';
  insertEvent.run('evt-8min', user.id, '8分钟后开始的项目会', '2026-12-25', '2026-12-25', '10:00', '10:30', 0, '3楼会议室', ts, ts);
  insertEvent.run('evt-boundary10', user.id, '正好10分钟后的站会', '2026-12-25', '2026-12-25', '10:02', '10:15', 0, '', ts, ts);
  insertEvent.run('evt-started', user.id, '已经开始的会', '2026-12-25', '2026-12-25', '09:50', '10:10', 0, '', ts, ts);
  insertEvent.run('evt-far', user.id, '还早的会', '2026-12-25', '2026-12-25', '10:05', '10:30', 0, '', ts, ts);
  insertEvent.run('evt-too-far-11', user.id, '11分钟后的会', '2026-12-25', '2026-12-25', '10:03', '10:20', 0, '', ts, ts);
  insertEvent.run('evt-allday', user.id, '全天日程', '2026-12-25', '2026-12-25', '10:00', '', 1, '', ts, ts);

  const insertTask = db.prepare(
    `INSERT INTO tasks (
       id, owner_id, project_id, title, module, status, priority, due_date, follow_up_date,
       waiting_for, scheduled_date, scheduled_start, scheduled_end, pinned_top3_date, note,
       external_ref_json, version, completed_at, created_at, updated_at
     ) VALUES (?, ?, NULL, ?, '', ?, '中', '', '', '', ?, ?, ?, '', '', '{}', 1, '', ?, ?)`
  );
  insertTask.run('task-6min', user.id, '6分钟后的排期任务', 'todo', '2026-12-25', '09:58', '10:10', ts, ts);
  insertTask.run('task-done', user.id, '已完成任务', 'done', '2026-12-25', '09:58', '10:10', ts, ts);

  try {
    const now = new Date('2026-12-25T09:52:00+08:00');
    const sentKeys = new Set<string>();
    const first = runMeetingReminderTick({ db, sseHub, now, sentKeys });
    assert.equal(first.remindedCount, 3);
    const ids = first.reminders.map((r) => r.eventId).sort();
    assert.deepEqual(ids, ['evt-8min', 'evt-boundary10', 'task:task-6min']);
    const eight = first.reminders.find((r) => r.eventId === 'evt-8min')!;
    assert.equal(eight.minutesBefore, 8);
    assert.equal(eight.source, 'event');
    const boundary = first.reminders.find((r) => r.eventId === 'evt-boundary10')!;
    assert.equal(boundary.minutesBefore, 10);
    const taskReminder = first.reminders.find((r) => r.eventId === 'task:task-6min')!;
    assert.equal(taskReminder.minutesBefore, 6);
    assert.equal(taskReminder.source, 'task');

    assert.equal(received.length, 3);
    const reminderEvent = received.find(
      (e): e is SseCalendarReminderEvent => e.type === 'calendar.reminder' && e.eventId === 'evt-8min'
    );
    assert.ok(reminderEvent);
    assert.equal(reminderEvent.title, '8分钟后开始的项目会');
    assert.equal(reminderEvent.startDate, '2026-12-25');
    assert.equal(reminderEvent.startTime, '10:00');
    assert.equal(reminderEvent.minutesBefore, 8);
    assert.equal(reminderEvent.location, '3楼会议室');
    assert.match(reminderEvent.summaryZh, /8 分钟后开始/);
    assert.match(reminderEvent.summaryZh, /3楼会议室/);
    assert.equal(reminderEvent.timestamp, now.toISOString());

    // Duplicate tick with same sentKeys -> zero new reminders
    const second = runMeetingReminderTick({
      db,
      sseHub,
      now: new Date('2026-12-25T09:52:30+08:00'),
      sentKeys,
    });
    assert.equal(second.remindedCount, 0);
    assert.equal(received.length, 3);

    // Default shared sent-key set also dedupes repeated calls without explicit sentKeys
    const defaultFirst = runMeetingReminderTick({
      db,
      sseHub,
      now: new Date('2026-12-25T09:52:00+08:00'),
    });
    assert.equal(defaultFirst.remindedCount, 3);
    assert.equal(received.length, 6);
    const defaultSecond = runMeetingReminderTick({
      db,
      sseHub,
      now: new Date('2026-12-25T09:52:30+08:00'),
    });
    assert.equal(defaultSecond.remindedCount, 0);
    assert.equal(received.length, 6);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 6. Snapshot tick
// ---------------------------------------------------------------------------

test('Wave3 WP3.1: runSnapshotTick creates 0600 SQLite backup atomically and prunes old snapshots', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  createUser(db, {
    username: 'w3-snapshot',
    password: '{{SECRET_p3n6w9xy}}',
    role: 'member',
  });
  const backupDir = mkdtempSync(join(tmpdir(), 'wb-w3-backup-'));
  try {
    for (const stamp of [1000, 2000, 3000]) {
      writeFileSync(join(backupDir, `wb-${stamp}.sqlite`), 'old');
    }
    const now = new Date(4000);
    const res = runSnapshotTick({ db, backupDir, now, retainCount: 2 });
    assert.equal(res.executed, true);
    assert.ok(res.file);
    assert.equal(res.file, join(backupDir, 'wb-4000.sqlite'));
    assert.equal(res.pruned, 2);
    assert.equal(res.retained, 2);
    assert.ok(existsSync(res.file!));
    if (process.platform === 'win32') {
      // Windows enforces access through ACLs; verify only current user + system/admin principals.
      const acl = execFileSync('icacls', [res.file!], { encoding: 'utf8' });
      const currentUser = process.env.USERNAME ?? '';
      assert.ok(currentUser && acl.toLowerCase().includes(currentUser.toLowerCase()));
      assert.equal(/Everyone|BUILTIN\\Users/i.test(acl), false);
      const readable = new DatabaseSync(res.file!, { readOnly: true });
      readable.close();
    } else {
      assert.equal(statSync(res.file!).mode & 0o777, 0o600);
    }
    assert.equal(existsSync(join(backupDir, 'wb-4000.sqlite.partial')), false);

    const remaining = readdirSync(backupDir)
      .filter((name) => /^wb-\d+\.sqlite$/.test(name))
      .sort();
    assert.deepEqual(remaining, ['wb-3000.sqlite', 'wb-4000.sqlite']);

    const backupDb = new DatabaseSync(res.file!, { readOnly: true });
    try {
      const countRow = backupDb.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
      assert.equal(Number(countRow.c), 1);
    } finally {
      backupDb.close();
    }

    const notConfigured = runSnapshotTick({ db });
    assert.equal(notConfigured.executed, false);
    assert.equal(notConfigured.skippedReason, 'not_configured');
  } finally {
    db.close();
    rmSync(backupDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. health-meta + POST /api/siyuan/status + scheduler metadata
// ---------------------------------------------------------------------------

test('Wave3 WP3.1: GET /api/workspace/health-meta and POST /api/siyuan/status expose queue, scheduler and heartbeat', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'w3-health',
    password: '{{SECRET_g8k2m5vt}}',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'w3-health-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const envKeys = [
    'WB_NEWS_DELIVERY',
    'WB_NEWS_BUILTIN_SOURCES',
    'WB_STANDALONE_DESKTOP',
    'WB_SNAPSHOT_DIR',
    'WB_BACKUP_DIR',
    'SIYUAN_TOKEN',
    'SIYUAN_API_TOKEN',
    'SIYUAN_BASE_URL',
    'WB_SYNC_FILE',
    'NEWS_DIR',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.WB_NEWS_BUILTIN_SOURCES = '0';

  insertNewsItem(db, 'h_news_1', { title: '已总结资讯', source: '测试源' }, { summary: '已有摘要' });
  insertNewsItem(db, 'h_news_2', { title: '待总结资讯', source: '测试源' }, {});
  insertNewsItem(db, 'h_news_3', { title: '失败资讯', source: '测试源' }, { status: 'failed' });

  const { bridge } = createMockRelayBridge({ online: true });
  const base = createApiApp({ db, relayBridge: bridge });
  const scheduler = createBackgroundScheduler({
    db,
    actionEngine: base.actionEngine,
    sseHub: base.sseHub,
    relayBridge: bridge,
  });
  const { app } = createApiApp({
    db,
    relayBridge: bridge,
    getSchedulerStatus: () => scheduler.getStatus(),
  });

  try {
    // Auth required
    const unauthMeta = await app.request('http://127.0.0.1/api/workspace/health-meta');
    assert.equal(unauthMeta.status, 401);
    const unauthStatus = await app.request('http://127.0.0.1/api/siyuan/status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phase: 'ok', count: 0, push: 0, pull: 0, revision: 0, issues: 0 }),
    });
    assert.equal(unauthStatus.status, 401);

    // Initial health-meta
    const metaRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    assert.equal(metaRes.status, 200);
    const meta = (await metaRes.json()) as {
      ok: boolean;
      snapshot: { enabled: boolean; count: number; lastAt: string | null; label: string };
      siyuan: { configured: boolean; connected: boolean; lastSyncAt: string | null; label: string };
      queue: {
        total: number;
        summarized: number;
        pending: number;
        processing: number;
        failed: number;
        aiWindowActive: boolean;
        dailyLimit: number;
        batchSize: number;
        externalDisabled: boolean;
      };
      scheduler: {
        running: boolean;
        externalDisabled: boolean;
        intervalsMs: { minute: number; news: number; sync: number; snapshot: number };
        ticks: Record<string, unknown>;
      };
    };
    assert.equal(meta.ok, true);
    assert.equal(meta.snapshot.enabled, false);
    assert.deepEqual(meta.siyuan, {
      configured: false,
      connected: false,
      lastSyncAt: null,
      label: '思源未配置',
    });
    assert.equal(meta.queue.total, 3);
    assert.equal(meta.queue.summarized, 1);
    assert.equal(meta.queue.pending, 1);
    assert.equal(meta.queue.processing, 0);
    assert.equal(meta.queue.failed, 1);
    assert.equal(meta.queue.aiWindowActive, isNewsAiWindow());
    assert.equal(meta.queue.dailyLimit, 100);
    assert.equal(meta.queue.batchSize, 5);
    assert.equal(meta.queue.externalDisabled, false);
    assert.equal(meta.scheduler.running, false);
    assert.equal(meta.scheduler.externalDisabled, false);
    assert.deepEqual(meta.scheduler.intervalsMs, {
      minute: 60_000,
      news: 30_000,
      sync: 300_000,
      snapshot: 21_600_000,
    });
    assert.ok(meta.scheduler.ticks.news);

    // Scheduler start/stop reflected live in health-meta
    scheduler.start();
    const runningRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const runningMeta = (await runningRes.json()) as { scheduler: { running: boolean } };
    assert.equal(runningMeta.scheduler.running, true);
    scheduler.stop();
    const stoppedRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const stoppedMeta = (await stoppedRes.json()) as {
      scheduler: { running: boolean; stoppedAt: string | null };
    };
    assert.equal(stoppedMeta.scheduler.running, false);
    assert.ok(stoppedMeta.scheduler.stoppedAt);

    // POST /siyuan/status validation
    const invalidPhase = await app.request('http://127.0.0.1/api/siyuan/status', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ phase: 'bogus', count: 1, push: 0, pull: 0, revision: 1, issues: 0 }),
    });
    assert.equal(invalidPhase.status, 400);
    const negativeCount = await app.request('http://127.0.0.1/api/siyuan/status', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ phase: 'ok', count: -1, push: 0, pull: 0, revision: 1, issues: 0 }),
    });
    assert.equal(negativeCount.status, 400);
    const missingField = await app.request('http://127.0.0.1/api/siyuan/status', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ phase: 'ok', push: 0, pull: 0, revision: 1, issues: 0 }),
    });
    assert.equal(missingField.status, 400);

    // Valid heartbeat -> persisted and visible in health-meta
    const okStatusRes = await app.request('http://127.0.0.1/api/siyuan/status', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({
        phase: 'ok',
        count: 12,
        push: 3,
        pull: 2,
        revision: 7,
        issues: 0,
        details: ['同步完成'],
      }),
    });
    assert.equal(okStatusRes.status, 200);
    const okStatus = (await okStatusRes.json()) as {
      ok: boolean;
      report: SiyuanHeartbeatReport;
    };
    assert.equal(okStatus.ok, true);
    assert.equal(okStatus.report.phase, 'ok');
    assert.equal(okStatus.report.count, 12);
    assert.equal(okStatus.report.push, 3);
    assert.equal(okStatus.report.pull, 2);
    assert.equal(okStatus.report.revision, 7);
    assert.equal(okStatus.report.issues, 0);
    assert.deepEqual(okStatus.report.details, ['同步完成']);
    assert.ok(okStatus.report.at);

    const afterOkRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const afterOk = (await afterOkRes.json()) as {
      siyuan: { configured: boolean; connected: boolean; lastSyncAt: string | null; label: string };
    };
    assert.equal(afterOk.siyuan.connected, true);
    assert.equal(afterOk.siyuan.lastSyncAt, okStatus.report.at);
    assert.match(afterOk.siyuan.label, /^思源已同步 \d{2}:\d{2}$/);

    // Offline heartbeat -> connected=false
    const offlineStatusRes = await app.request('http://127.0.0.1/api/siyuan/status', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({
        phase: 'offline',
        count: 0,
        push: 0,
        pull: 0,
        revision: 3,
        issues: 2,
        details: ['连接失败'],
      }),
    });
    assert.equal(offlineStatusRes.status, 200);
    const offlineStatus = (await offlineStatusRes.json()) as { report: SiyuanHeartbeatReport };
    const afterOfflineRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const afterOffline = (await afterOfflineRes.json()) as {
      siyuan: { connected: boolean; lastSyncAt: string | null; label: string };
    };
    assert.equal(afterOffline.siyuan.connected, false);
    assert.equal(afterOffline.siyuan.lastSyncAt, offlineStatus.report.at);
    assert.equal(afterOffline.siyuan.label, '思源离线');

    // Details are capped to 30 entries of <= 120 chars
    const longDetails = Array.from({ length: 40 }, (_, i) => `detail-${i}-${'x'.repeat(150)}`);
    const cappedRes = await app.request('http://127.0.0.1/api/siyuan/status', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({
        phase: 'conflict',
        count: 1,
        push: 0,
        pull: 0,
        revision: 1,
        issues: 1,
        details: longDetails,
      }),
    });
    assert.equal(cappedRes.status, 200);
    const capped = (await cappedRes.json()) as { report: SiyuanHeartbeatReport };
    assert.equal(capped.report.details.length, 30);
    assert.ok(capped.report.details.every((d) => d.length <= 120));

    // recordSiyuanHeartbeat sanitizes values directly
    const sanitized = recordSiyuanHeartbeat(db, user.id, {
      at: '2026-12-25T01:00:00.000Z',
      phase: 'conflict',
      count: -5,
      push: 1.9,
      pull: 2,
      revision: 3,
      issues: 4,
      details: longDetails,
    } as SiyuanHeartbeatReport);
    assert.equal(sanitized.phase, 'conflict');
    assert.equal(sanitized.count, 0);
    assert.equal(sanitized.push, 1);
    assert.equal(sanitized.details.length, 30);

    // POST /news/refresh reflects external jobs switch and AI window
    const refreshRes = await app.request('http://127.0.0.1/api/news/refresh', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
    });
    assert.equal(refreshRes.status, 200);
    const refreshBody = (await refreshRes.json()) as {
      ok: boolean;
      queued?: boolean;
      aiWindowActive?: boolean;
      skipped?: boolean;
    };
    assert.equal(refreshBody.ok, true);
    assert.equal(refreshBody.queued, true);
    assert.equal(refreshBody.aiWindowActive, isNewsAiWindow());

    process.env.WB_NEWS_DELIVERY = 'disabled';
    const disabledRefreshRes = await app.request('http://127.0.0.1/api/news/refresh', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
    });
    const disabledRefresh = (await disabledRefreshRes.json()) as {
      ok: boolean;
      skipped?: boolean;
    };
    assert.equal(disabledRefresh.ok, true);
    assert.equal(disabledRefresh.skipped, true);
    const disabledMetaRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const disabledMeta = (await disabledMetaRes.json()) as {
      queue: { externalDisabled: boolean };
      scheduler: { externalDisabled: boolean };
    };
    assert.equal(disabledMeta.queue.externalDisabled, true);
    assert.equal(disabledMeta.scheduler.externalDisabled, true);
  } finally {
    scheduler.stop();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 8. Legacy adapter resilience, SiYuan heartbeat and external calendar sync
// ---------------------------------------------------------------------------

test('Wave3 WP3.1: legacy module path resolution, explicit fixture sync/adapters, and external calendar sync tick', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'w3-legacy',
    password: '{{SECRET_r5t8y2bn}}',
    role: 'super_admin',
  });
  const sseHub = new SseHub();
  const tempDir = mkdtempSync(join(tmpdir(), 'wb-w3-legacy-'));
  const syncFile = join(tempDir, 'sync.json');
  const siyuanFailSyncFile = join(tempDir, 'sync-siyuan-fail.json');
  const siyuanMissingRootSyncFile = join(tempDir, 'sync-siyuan-missing.json');
  const sampleIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:w3-ext-cal-1',
    'SUMMARY:外部同步会议',
    'DTSTART:20261226T100000Z',
    'DTEND:20261226T110000Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  writeFileSync(
    syncFile,
    JSON.stringify({ calendar: { enabled: true, source: 'ical', icalText: sampleIcs } })
  );
  writeFileSync(
    siyuanFailSyncFile,
    JSON.stringify({
      siyuan: {
        enabled: true,
        token: 'SUPER_SECRET_TOKEN_123456',
        rootPath: '/synthetic/root',
        baseUrl: 'https://siyuan.example.com',
        fail: true,
      },
    })
  );
  writeFileSync(
    siyuanMissingRootSyncFile,
    JSON.stringify({ siyuan: { enabled: true, token: 'SUPER_SECRET_TOKEN_123456' } })
  );

  const savedLegacyDir = process.env.WB_LEGACY_APP_DIR;
  try {
    // Explicit legacy dir wins; WB_LEGACY_APP_DIR is the only environment fallback.
    assert.equal(
      resolveLegacyModulePath('connectors.mjs', FIXTURE_DIR),
      join(FIXTURE_DIR, 'connectors.mjs')
    );
    process.env.WB_LEGACY_APP_DIR = FIXTURE_DIR;
    assert.equal(
      resolveLegacyModulePath('connectors.mjs'),
      join(FIXTURE_DIR, 'connectors.mjs')
    );
    delete process.env.WB_LEGACY_APP_DIR;
    const missingDir = join(tempDir, 'missing-legacy');
    assert.equal(
      resolveLegacyModulePath('connectors.mjs', missingDir),
      join(missingDir, 'connectors.mjs')
    );
    await assert.rejects(
      () => loadLegacyModule('connectors.mjs', missingDir),
      (err: unknown) =>
        err instanceof Error &&
        (err as { status?: number; code?: string }).status === 503 &&
        (err as { code?: string }).code === 'legacy_unavailable' &&
        err.message === '旧版适配器未安装' &&
        !err.message.includes(missingDir)
    );

    // Unconfigured ticks report not_configured
    const siyuanUnconfigured = await runSiyuanSyncTick({
      db,
      sseHub,
      env: {},
      syncFile: join(tempDir, 'missing.json'),
      ownerUserId: user.id,
    });
    assert.equal(siyuanUnconfigured.executed, false);
    assert.equal(siyuanUnconfigured.skippedReason, 'not_configured');
    const calUnconfigured = await runExternalCalendarSyncTick({
      db,
      sseHub,
      env: {},
      syncFile: join(tempDir, 'missing.json'),
      ownerUserId: user.id,
    });
    assert.equal(calUnconfigured.executed, false);
    assert.equal(calUnconfigured.skippedReason, 'not_configured');

    // SiYuan env config without explicit root/base must be skipped (no deployment defaults).
    const siyuanEnvMissing = await runSiyuanSyncTick({
      db,
      sseHub,
      env: { SIYUAN_TOKEN: 'SUPER_SECRET_TOKEN_123456', SIYUAN_ROOT_PATH: '', SIYUAN_BASE_URL: '' },
      syncFile: join(tempDir, 'missing.json'),
      legacyAppDir: FIXTURE_DIR,
      ownerUserId: user.id,
    });
    assert.equal(siyuanEnvMissing.executed, false);
    assert.equal(siyuanEnvMissing.skippedReason, 'not_configured');

    // SiYuan syncFile without root/base is explicitly skipped.
    const siyuanNoRoot = await runSiyuanSyncTick({
      db,
      sseHub,
      env: {},
      syncFile: siyuanMissingRootSyncFile,
      legacyAppDir: FIXTURE_DIR,
      ownerUserId: user.id,
    });
    assert.equal(siyuanNoRoot.executed, false);
    assert.equal(siyuanNoRoot.skippedReason, 'not_configured');

    // http-adapters fixture preserves failure switch; offline heartbeat never leaks token or host path.
    const siyuanFailedTick = await runSiyuanSyncTick({
      db,
      sseHub,
      now: new Date('2026-12-25T10:00:00+08:00'),
      env: {},
      syncFile: siyuanFailSyncFile,
      legacyAppDir: FIXTURE_DIR,
      ownerUserId: user.id,
    });
    assert.equal(siyuanFailedTick.executed, true);
    assert.equal(siyuanFailedTick.ok, false);
    assert.equal(siyuanFailedTick.report?.phase, 'offline');
    assert.ok(siyuanFailedTick.error);
    assert.equal(siyuanFailedTick.error!.includes('SUPER_SECRET_TOKEN_123456'), false);
    assert.equal(siyuanFailedTick.error!.includes('/opt/'), false);
    assert.equal(JSON.stringify(siyuanFailedTick.report).includes('SUPER_SECRET_TOKEN_123456'), false);

    const projection = createOwnerStateProjection(db, user.id, sseHub);
    const failed = await projection.syncSiyuanWithLegacy(
      {
        token: 'SUPER_SECRET_TOKEN_123456',
        notebookId: 'nb-test',
        adapter: { fail: true },
      },
      FIXTURE_DIR
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.report.phase, 'offline');
    assert.ok(failed.error);
    assert.equal(failed.error!.includes('SUPER_SECRET_TOKEN_123456'), false);
    assert.equal(failed.error!.includes('/opt/'), false);
    const heartbeatRow = db
      .prepare(
        "SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'siyuan_heartbeat'"
      )
      .get(user.id) as { value_json: string };
    const stored = JSON.parse(heartbeatRow.value_json) as SiyuanHeartbeatReport;
    assert.equal(stored.phase, 'offline');
    assert.equal(stored.issues, 1);
    assert.equal(JSON.stringify(stored).includes('SUPER_SECRET_TOKEN_123456'), false);
    assert.equal(JSON.stringify(stored).includes('/opt/'), false);

    // Calendar adapter failure propagates without inventing a success result.
    await assert.rejects(
      () =>
        projection.syncCalendarWithLegacy(
          {
            source: 'ical',
            icalText: sampleIcs,
            adapter: { fail: true } as unknown as {
              listEvents?: () => Promise<Array<Record<string, unknown>>>;
            },
          },
          FIXTURE_DIR
        ),
      /synthetic calendar adapter failure/
    );

    // External calendar sync tick uses explicit fixture connectors.mjs via syncFile config
    const calTick = await runExternalCalendarSyncTick({
      db,
      sseHub,
      now: new Date('2026-12-25T10:00:00+08:00'),
      env: {},
      syncFile,
      legacyAppDir: FIXTURE_DIR,
      ownerUserId: user.id,
    });
    assert.equal(calTick.executed, true);
    assert.equal(calTick.ok, true);
    assert.equal(calTick.imported, 1);
    assert.equal(calTick.persistedToV3, 1);
    const eventRow = db
      .prepare('SELECT id, title, source, read_only FROM events WHERE owner_id = ?')
      .get(user.id) as { id: string; title: string; source: string; read_only: number };
    assert.equal(eventRow.title, '外部同步会议');
    assert.equal(eventRow.source, 'ical');
    assert.equal(eventRow.read_only, 1);
  } finally {
    if (savedLegacyDir === undefined) delete process.env.WB_LEGACY_APP_DIR;
    else process.env.WB_LEGACY_APP_DIR = savedLegacyDir;
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Scheduler lifecycle & manual tick
// ---------------------------------------------------------------------------

test('Wave3 WP3.1: createBackgroundScheduler start/stop and runTickNow work with unref timers', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  createUser(db, {
    username: 'w3-sched',
    password: '{{SECRET_y7d3f6hj}}',
    role: 'super_admin',
  });
  const { bridge } = createMockRelayBridge({ online: true });
  const { actionEngine, sseHub } = createApiApp({ db, relayBridge: bridge });
  const scheduler = createBackgroundScheduler({
    db,
    actionEngine,
    sseHub,
    relayBridge: bridge,
    env: { WB_DISABLE_PATROL: '1' },
  });
  try {
    assert.equal(scheduler.getStatus().running, false);
    scheduler.start();
    assert.equal(scheduler.getStatus().running, true);
    scheduler.start(); // idempotent
    assert.equal(scheduler.getStatus().running, true);

    const run = await scheduler.runTickNow('minute');
    assert.equal(run.kind, 'minute');
    const minuteResult = run.results.minute as Record<string, unknown>;
    assert.ok(minuteResult);
    assert.deepEqual(minuteResult.patrol, { skipped: true, skippedReason: 'patrol_disabled' });
    assert.ok(minuteResult.reminders);
    assert.ok(minuteResult.learning);

    const after = scheduler.getStatus();
    assert.equal(after.ticks.minute?.runCount, 1);
    assert.equal(after.ticks.minute?.lastStatus, 'ok');
    assert.equal(after.patrolDisabled, true);
    assert.equal(after.externalDisabled, false);

    scheduler.stop();
    assert.equal(scheduler.getStatus().running, false);
    assert.ok(scheduler.getStatus().stoppedAt);
    // stop is idempotent
    scheduler.stop();
  } finally {
    scheduler.stop();
    db.close();
  }
});
