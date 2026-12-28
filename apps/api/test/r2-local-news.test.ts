import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiApp } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { runNewsQueueTick } from '../src/jobs/scheduler.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('R2 item 3: local news collection feeds scheduler import and /api/news page data', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wb-r2-news-'));
  const stateDir = join(tmp, 'news-feed');
  const feedDir = join(stateDir, 'feed');
  const py = [
    'import sys; from pathlib import Path',
    `sys.path.insert(0, ${JSON.stringify(join(ROOT, 'plugins/news-reader'))})`,
    'import collect as c, collect_local as l',
    `c.root = Path(${JSON.stringify(stateDir)}); c.feed = Path(${JSON.stringify(feedDir)})`,
    "c.feeds = [('本地源', c.A, 15, 'https://example.org/feed')]",
    "row = c.item('本地源', c.A, '本地采集标题', 'https://example.org/news/1', c.stamp(c.now), '本地摘要', '本地正文')",
    "c.pull = lambda spec: (spec[0], [row], '')",
    'l.run_local(refresh=True)',
  ].join('\n');
  const db = openDatabase(':memory:', { initSchema: true });
  let api: ReturnType<typeof createApiApp> | null = null;
  try {
    execFileSync('python3', ['-B', '-c', py], { cwd: ROOT, encoding: 'utf8' });
    const generated = JSON.parse(readFileSync(join(feedDir, 'current.json'), 'utf8')) as { items: Array<{ title: string }> };
    assert.equal(generated.items[0]?.title, '本地采集标题');
    const owner = createUser(db, { username: 'r2-news', password: 'r2-test-password', role: 'super_admin' });
    const token = createUserApiToken(db, { userId: owner.id, name: 'r2-news', scopes: ['full'] });
    api = createApiApp({ db, edition: 'personal' });
    const tick = await runNewsQueueTick({ db, relayBridge: api.relayBridge, now: new Date('2026-12-28T00:00:00.000Z'), env: { NEWS_DIR: feedDir } });
    assert.equal(tick.ingested, 1);
    const res = await api.app.request('http://127.0.0.1/api/news', { headers: { authorization: `Bearer ${token.plainToken}` } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; items: Array<Record<string, unknown>> };
    assert.equal(body.ok, true);
    const item = body.items.find((entry) => entry.title === '本地采集标题');
    assert.ok(item, 'news item must be visible through /api/news');
    assert.deepEqual([item.url, item.source, item.category, item.body], ['https://example.org/news/1', '本地源', '科技与职业', '本地正文']);
  } finally {
    if (api) await api.relayBridge.close();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
