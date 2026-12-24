import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createNewsService } from './news.mjs';

function parseArgs(argv) {
  const args = {
    once: false,
    cleanup: false,
    dryRun: false,
    limit: null,
    manual: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index] || '');
    if (arg === '--once') args.once = true;
    else if (arg === '--cleanup') args.cleanup = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--manual') args.manual = true;
    else if (arg === '--limit') {
      const value = argv[index + 1];
      if (value === undefined) throw new Error('--limit requires a value');
      args.limit = Number(value);
      index += 1;
    } else if (arg.startsWith('--limit=')) {
      args.limit = Number(arg.slice('--limit='.length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (args.limit !== null && (!Number.isFinite(args.limit) || args.limit < 0)) {
    throw new Error('--limit must be a non-negative number');
  }
  if (args.limit !== null) args.limit = Math.floor(args.limit);
  return args;
}

export async function runNewsWorker(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const dataDir = resolve(env.DATA_DIR || '/data');
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'workdashboard.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const service = createNewsService({ db, dataDir, env, now: env.NEWS_NOW || undefined });

  if (args.cleanup) {
    try {
      const stats = service.runRetentionCleanup({ dryRun: args.dryRun });
      console.log(JSON.stringify(stats));
      return stats;
    } finally {
      db.close();
    }
  }

  if (args.once) {
    try {
      const stats = await service.processOverviewJobs({
        limit: args.limit === null ? 100 : args.limit,
        mode: args.manual ? 'manual' : 'auto',
      });
      console.log(JSON.stringify(stats));
      return stats;
    } finally {
      db.close();
    }
  }

  const intervalRaw = Number(env.NEWS_WORKER_INTERVAL_MS);
  const intervalMs = Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.floor(intervalRaw) : 15000;
  const batchLimit = args.limit === null ? 100 : Math.max(1, args.limit);
  const stats = service.startWorker({ intervalMs, batchLimit });
  console.log(JSON.stringify(stats));
  const keepAlive = setInterval(() => {}, 60_000);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(keepAlive);
    try {
      await service.stopWorker();
    } catch {
      /* best effort */
    }
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  };
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });
  return stats;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runNewsWorker().catch(error => {
    console.error(error && error.message ? error.message : String(error));
    process.exitCode = 1;
  });
}
