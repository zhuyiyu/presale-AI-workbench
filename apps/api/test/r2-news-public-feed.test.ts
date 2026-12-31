import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiApp } from '../src/app.js';
import { openDatabase } from '../src/db/client.js';
import { runNewsQueueTick } from '../src/jobs/scheduler.js';
import { COMPOSE_EXAMPLE, composeEnv, dockerComposeConfig } from './docker-compose-helper.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('R2 news B: compose and env expose only a read-only public feed with correct sync overrides', (t) => {
  if (dockerComposeConfig() === null) {
    t.skip('docker compose CLI unavailable');
    return;
  }
  const absolute = mkdtempSync(join(tmpdir(), 'wb-news-sync-'));
  const emptyEnvFile = join(absolute, 'empty.env');
  writeFileSync(emptyEnvFile, '');
  const feed = resolve(ROOT, 'news-feed/feed');
  const defaultSync = resolve(ROOT, 'news-feed/wb-sync');
  try {
    for (const override of ['', '../news-feed/wb-sync', absolute]) {
      const expected = override === absolute ? absolute : defaultSync;
      const out = execFileSync(
        'docker',
        ['compose', '--env-file', emptyEnvFile, '-f', COMPOSE_EXAMPLE, 'config', '--format', 'json'],
        {
          cwd: ROOT,
          encoding: 'utf8',
          env: composeEnv({ WB_SYNC_HOST_DIR: override }),
        }
      );
      const services = (
        JSON.parse(out) as {
          services: Record<string, { environment: Record<string, string>; volumes: Array<Record<string, unknown>> }>;
        }
      ).services;
      const svc = Object.values(services).find(
        (entry) => entry.environment.NEWS_DIR === '/news' && entry.environment.WB_SYNC_FILE === '/run/wb-sync/sync.json'
      );
      assert.ok(svc, 'workbench-v3 news/sync environment missing');
      const news = svc.volumes.find((volume) => volume.target === '/news');
      const sync = svc.volumes.find((volume) => volume.target === '/run/wb-sync');
      assert.ok(news && sync, 'news and sync mounts missing');
      assert.equal(news.read_only, true);
      assert.equal(news.source, feed);
      assert.equal(sync.read_only, true);
      assert.equal(sync.source, expected);
    }
  } finally {
    rmSync(absolute, { recursive: true, force: true });
  }
  const compose = readFileSync(join(ROOT, 'deploy/compose.v3.example.yaml'), 'utf8');
  const env = readFileSync(join(ROOT, '.env.example'), 'utf8');
  assert.ok(compose.includes('../news-feed/feed:/news:ro'));
  assert.equal(compose.includes('../news-feed/feed:/news\n'), false);
  assert.ok(compose.includes('collect_local.py'));
  assert.match(env, /lxml/);
  assert.match(env, /Pillow/);
  assert.match(env, /requests/);
  assert.ok(env.includes('WB_NEWS_STATE_DIR=./news-feed python3 plugins/news-reader/collect_local.py --refresh'));
  assert.ok(env.includes('WB_NEWS_PUBLIC_FEED=1'));
  assert.ok(env.includes('--public-feed'));
  assert.match(env, /^NEWS_DIR=\.\/news-feed\/feed$/m);
  assert.ok(env.includes('WB_SYNC_HOST_DIR=../news-feed/wb-sync'));
  assert.equal(env.includes('WB_SYNC_HOST_DIR=./news-feed/wb-sync'), false);
  assert.ok(env.includes('WB_SYNC_FILE=./news-feed/wb-sync/sync.json'));
});

test('R2 news B: public snapshots feed scheduler imports two new batches once', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wb-news-public-'));
  const stateDir = join(tmp, 'news-feed');
  const feedDir = join(stateDir, 'feed');
  const db = openDatabase(':memory:', { initSchema: true });
  let api: ReturnType<typeof createApiApp> | null = null;
  try {
    const script = (n: number, title: string) =>
      [
        'import sys; from pathlib import Path',
        `sys.path.insert(0, ${JSON.stringify(join(ROOT, 'plugins/news-reader'))})`,
        'import collect as c, collect_local as l',
        `c.root = Path(${JSON.stringify(stateDir)}); c.feed = Path(${JSON.stringify(feedDir)})`,
        "c.feeds = [('A', c.A, 15, 'https://a.example/feed')]",
        `row = c.item('A', c.A, ${JSON.stringify(title)}, ${JSON.stringify(`https://example.org/public/${n}`)}, c.stamp(c.now), '摘要', '正文')`,
        "c.pull = lambda spec: (spec[0], [row], '')",
        'l.run_local(refresh=True)',
      ].join('\n');
    const publish = (n: number, title: string) =>
      execFileSync('python3', ['-B', '-c', script(n, title)], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, WB_NEWS_PUBLIC_FEED: '1', WB_SEARCH_URL: '' },
      });
    publish(1, '公开新闻一');
    if (process.platform !== 'win32') {
      assert.equal(statSync(feedDir).mode & 0o777, 0o755);
      assert.equal(statSync(join(feedDir, 'current.json')).mode & 0o777, 0o644);
    }
    api = createApiApp({ db, edition: 'personal' });
    const first = await runNewsQueueTick({
      db,
      relayBridge: api.relayBridge,
      now: new Date('2026-12-28T00:00:00.000Z'),
      env: { NEWS_DIR: feedDir },
    });
    assert.equal(first.ingested, 1);
    publish(2, '公开新闻二');
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(feedDir, 'current.json')).mode & 0o777, 0o644);
    }
    const second = await runNewsQueueTick({
      db,
      relayBridge: api.relayBridge,
      now: new Date('2026-12-28T00:01:00.000Z'),
      env: { NEWS_DIR: feedDir },
    });
    assert.equal(second.ingested, 1);
    const third = await runNewsQueueTick({
      db,
      relayBridge: api.relayBridge,
      now: new Date('2026-12-28T00:02:00.000Z'),
      env: { NEWS_DIR: feedDir },
    });
    assert.equal(third.ingested, 0);
  } finally {
    if (api) await api.relayBridge.close();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
