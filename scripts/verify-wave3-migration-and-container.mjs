#!/usr/bin/env node
/**
 * Wave 3 Track 3B (WP3.2) verification script.
 *
 * Run from repository root:
 *   node --import tsx scripts/verify-wave3-migration-and-container.mjs
 *
 * Rehearsals (strictly inside qa-runtime temp workspace):
 *   1. Real read-only V2.5 backup migration (lossless counts, zero emoji project types,
 *      synthetic legacy emoji alias normalization with extra_json.legacyType traceability,
 *      idempotent re-run, source backup bytes untouched).
 *   2. Read-only single-container layout & RSS memory simulation (exact Dockerfile artifacts
 *      copied into a chmod a-w app dir, built server.mjs spawned with the migrated real backup
 *      DB, /health + / static assets + login + /api/workspace/health-meta + startup snapshot +
 *      VmRSS < 250 MB check).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCleanEnv, getFreePort, makeTempDir, removeTempDir } from './lib/qa-runtime.mjs';
import { DatabaseSync } from 'node:sqlite';
import { migrateV2ToV3 } from '../apps/api/src/db/migrate-v2-to-v3.ts';

const SCRIPT_V3_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Optional override for isolated verification against a fresh build outside the repo.
const V3_ROOT = process.env.WB_VERIFY_V3_ROOT
  ? resolve(process.env.WB_VERIFY_V3_ROOT)
  : SCRIPT_V3_ROOT;
const EXPLICIT_SOURCE_PATH = (() => {
  const arg = process.argv.find((item) => item.startsWith('--source-db='));
  const raw = arg
    ? arg.slice('--source-db='.length)
    : (process.env.WB_SYNTHETIC_V25_DB || '').trim();
  return raw ? resolve(raw) : '';
})();
const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ADMIN_USERNAME = 'admin';
const ADMIN_PASSWORD = 'wave3-verify-admin-pass-2026';
const EMOJI_ALIAS_RE = /[💬💅]/u;
const TABLE_KEYS = [
  'projects',
  'tasks',
  'events',
  'notes',
  'inbox',
  'documents',
  'chatMessages',
  'changeBatches',
  'learningDays',
  'newsItems',
  'newsUserStates',
];

function log(step, detail = '') {
  console.log(`[wave3-verify] ${step}${detail ? ` — ${detail}` : ''}`);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function snapshotTree(root) {
  const files = {};
  const walk = (dir, relBase) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files[rel] = sha256File(full);
      }
    }
  };
  walk(root, '');
  return files;
}

function setTreeWritable(root, writable) {
  const st = lstatSync(root);
  if (st.isDirectory()) {
    for (const name of readdirSync(root)) {
      setTreeWritable(join(root, name), writable);
    }
    const nextMode = writable ? st.mode | 0o700 : st.mode & ~0o222;
    chmodSync(root, nextMode);
  } else {
    const nextMode = writable ? st.mode | 0o600 : st.mode & ~0o222;
    chmodSync(root, nextMode);
  }
}

function makeSyntheticLegacyCopy(srcPath, destPath) {
  cpSync(srcPath, destPath);
  chmodSync(destPath, 0o600);
  const db = new DatabaseSync(destPath);
  try {
    const row = db.prepare('SELECT data FROM app_state WHERE id = 1').get();
    assert.ok(row?.data, 'synthetic source copy has app_state payload');
    const state = JSON.parse(String(row.data));
    assert.ok(Array.isArray(state.projects), 'synthetic source copy has projects array');
    state.projects.push(
      {
        id: 'p_wave3_legacy_ai',
        name: '遗留 AI 功能请求项目',
        type: '💬 AI功能请求',
        stage: '需求确认',
        status: 'active',
        priority: '中',
        risk: '低',
        client: '内部',
      },
      {
        id: 'p_wave3_legacy_polish',
        name: '遗留润色项目',
        type: '💅 润色',
        stage: '接收原稿',
        status: 'active',
        priority: '中',
        risk: '低',
        client: '内部',
      }
    );
    db.prepare('UPDATE app_state SET data = ? WHERE id = 1').run(JSON.stringify(state));
  } finally {
    db.close();
  }
}

function checkpointDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
}

async function stopChildProcess(proc) {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((resolvePromise) => proc.once('exit', resolvePromise));
  try {
    proc.kill('SIGTERM');
  } catch {
    // already gone
  }
  const timeout = new Promise((resolvePromise) => setTimeout(resolvePromise, 3000));
  const raced = await Promise.race([exited, timeout]);
  if (raced !== 'timeout' && proc.exitCode !== null) return;
  try {
    proc.kill('SIGKILL');
  } catch {
    // ignore
  }
  await Promise.race([exited, sleep(1000)]);
}

let tmpRoot = '';
let appDir = '';
let serverProc = null;
let serverLogs = '';
let succeeded = false;

try {
  assert.ok(
    EXPLICIT_SOURCE_PATH,
    'explicit synthetic V2.5 input required: pass --source-db=<synthetic-v25.sqlite> or set WB_SYNTHETIC_V25_DB'
  );
  assert.ok(
    existsSync(EXPLICIT_SOURCE_PATH),
    `explicit synthetic V2.5 input missing: ${EXPLICIT_SOURCE_PATH}`
  );
  tmpRoot = makeTempDir('wb-wave3-verify-');
  log('temp workspace', tmpRoot);

  // =========================================================================
  // Part 1: Explicit synthetic V2.5 migration rehearsal (source opened read-only)
  // =========================================================================
  assert.ok(existsSync(EXPLICIT_SOURCE_PATH), `explicit synthetic V2.5 input missing: ${EXPLICIT_SOURCE_PATH}`);
  const realBackupShaBefore = sha256File(EXPLICIT_SOURCE_PATH);
  log('explicit synthetic V2.5 input found', `${EXPLICIT_SOURCE_PATH} (${statSync(EXPLICIT_SOURCE_PATH).size} bytes)`);

  const migratedDir = join(tmpRoot, 'migrated');
  mkdirSync(migratedDir, { recursive: true });
  const realTargetPath = join(migratedDir, 'real-backup-v3.sqlite');

  log('migrating explicit synthetic V2.5 input (source opened read-only)');
  const report1 = migrateV2ToV3({
    sourceDbPath: EXPLICIT_SOURCE_PATH,
    targetDbPath: realTargetPath,
    adminUsername: ADMIN_USERNAME,
    adminPassword: ADMIN_PASSWORD,
    adminDisplayName: 'Wave3 Verify Admin',
  });
  assert.equal(
    report1.ok,
    true,
    `real migration report.ok must be true (mismatches: ${report1.mismatches.join('; ')})`
  );
  assert.deepEqual(report1.mismatches, [], 'real migration must report zero mismatches');
  assert.ok(
    Array.isArray(report1.sampleChecks) && report1.sampleChecks.length > 0,
    'real migration must include sample checks'
  );
  assert.ok(
    report1.sampleChecks.every((check) => check.matched),
    `all real migration sample checks must match: ${JSON.stringify(report1.sampleChecks)}`
  );
  assert.equal(
    typeof report1.legacyTypeAliasesNormalized,
    'number',
    'MigrationReport.legacyTypeAliasesNormalized must be a number'
  );
  for (const key of TABLE_KEYS) {
    assert.equal(
      typeof report1.sourceCounts[key],
      'number',
      `sourceCounts.${key} must be a number`
    );
    assert.equal(
      report1.sourceCounts[key],
      report1.targetCounts[key],
      `count mismatch for ${key}: source=${report1.sourceCounts[key]} target=${report1.targetCounts[key]}`
    );
  }
  log(
    'real migration counts reconciled',
    `projects=${report1.targetCounts.projects} tasks=${report1.targetCounts.tasks} events=${report1.targetCounts.events} notes=${report1.targetCounts.notes} chatMessages=${report1.targetCounts.chatMessages} legacyTypeAliasesNormalized=${report1.legacyTypeAliasesNormalized}`
  );

  const targetDb = new DatabaseSync(realTargetPath, { readOnly: true });
  let migratedTypes;
  let adminRow;
  try {
    migratedTypes = targetDb
      .prepare('SELECT id, type FROM projects ORDER BY id')
      .all()
      .map((row) => ({ id: String(row.id), type: String(row.type) }));
    adminRow = targetDb
      .prepare('SELECT username, role FROM users WHERE username = ?')
      .get(ADMIN_USERNAME);
  } finally {
    targetDb.close();
  }
  assert.equal(
    migratedTypes.length,
    report1.targetCounts.projects,
    'direct migrated projects row count must match report'
  );
  for (const row of migratedTypes) {
    assert.ok(
      !EMOJI_ALIAS_RE.test(row.type),
      `migrated projects.type must contain zero emoji aliases (project ${row.id}: ${row.type})`
    );
    assert.ok(row.type.trim().length > 0, `migrated projects.type must be non-empty (${row.id})`);
  }
  assert.ok(adminRow && adminRow.role === 'super_admin', 'migrated admin super_admin exists');
  log('migrated project types verified emoji-free', migratedTypes.map((r) => r.type).join(', '));

  // Idempotent second run on real migration target
  const report1Rerun = migrateV2ToV3({
    sourceDbPath: EXPLICIT_SOURCE_PATH,
    targetDbPath: realTargetPath,
    adminUsername: ADMIN_USERNAME,
    adminPassword: ADMIN_PASSWORD,
    adminDisplayName: 'Wave3 Verify Admin',
  });
  assert.equal(
    report1Rerun.ok,
    true,
    `real migration re-run must succeed (mismatches: ${report1Rerun.mismatches.join('; ')})`
  );
  assert.deepEqual(
    report1Rerun.targetCounts,
    report1.targetCounts,
    'real migration re-run must preserve identical target counts'
  );
  assert.equal(
    report1Rerun.legacyTypeAliasesNormalized,
    report1.legacyTypeAliasesNormalized,
    'real migration re-run must report identical legacy alias count'
  );
  log('real migration idempotent re-run verified');

  // Synthetic copy of real backup with 2 extra legacy emoji-type projects
  const syntheticSrcPath = join(tmpRoot, 'synthetic-legacy-v25.sqlite');
  const syntheticTargetPath = join(tmpRoot, 'synthetic-legacy-v3.sqlite');
  makeSyntheticLegacyCopy(EXPLICIT_SOURCE_PATH, syntheticSrcPath);
  const syntheticReport = migrateV2ToV3({
    sourceDbPath: syntheticSrcPath,
    targetDbPath: syntheticTargetPath,
    adminUsername: ADMIN_USERNAME,
    adminPassword: ADMIN_PASSWORD,
    adminDisplayName: 'Wave3 Verify Admin',
  });
  assert.equal(
    syntheticReport.ok,
    true,
    `synthetic migration must succeed (mismatches: ${syntheticReport.mismatches.join('; ')})`
  );
  assert.deepEqual(
    syntheticReport.mismatches,
    [],
    'synthetic migration must report zero mismatches'
  );
  assert.equal(
    syntheticReport.sourceCounts.projects,
    report1.sourceCounts.projects + 2,
    'synthetic source must contain exactly 2 extra projects'
  );
  assert.ok(
    syntheticReport.legacyTypeAliasesNormalized >= 2,
    `legacyTypeAliasesNormalized must be >= 2 (got ${syntheticReport.legacyTypeAliasesNormalized})`
  );
  assert.equal(
    syntheticReport.legacyTypeAliasesNormalized,
    2,
    'exactly 2 legacy emoji aliases must be normalized'
  );
  for (const key of TABLE_KEYS) {
    assert.equal(
      syntheticReport.sourceCounts[key],
      syntheticReport.targetCounts[key],
      `synthetic count mismatch for ${key}: source=${syntheticReport.sourceCounts[key]} target=${syntheticReport.targetCounts[key]}`
    );
  }
  assert.ok(
    syntheticReport.sampleChecks.every((check) => check.matched),
    'synthetic migration sample checks must all match'
  );

  const synDb = new DatabaseSync(syntheticTargetPath, { readOnly: true });
  let synAiRow;
  let synPolishRow;
  let synAllTypes;
  try {
    synAiRow = synDb
      .prepare('SELECT id, type, extra_json FROM projects WHERE id = ?')
      .get('p_wave3_legacy_ai');
    synPolishRow = synDb
      .prepare('SELECT id, type, extra_json FROM projects WHERE id = ?')
      .get('p_wave3_legacy_polish');
    synAllTypes = synDb
      .prepare('SELECT id, type FROM projects')
      .all()
      .map((row) => ({ id: String(row.id), type: String(row.type) }));
  } finally {
    synDb.close();
  }
  assert.ok(synAiRow, 'synthetic legacy AI project must exist');
  assert.equal(synAiRow.type, 'AI功能请求', '💬 AI功能请求 must normalize to AI功能请求');
  const synAiExtra = JSON.parse(String(synAiRow.extra_json));
  assert.equal(
    synAiExtra.legacyType,
    '💬 AI功能请求',
    'extra_json.legacyType must preserve raw 💬 AI功能请求'
  );
  assert.ok(synPolishRow, 'synthetic legacy polish project must exist');
  assert.equal(synPolishRow.type, '文档润色', '💅 润色 must normalize to 文档润色');
  const synPolishExtra = JSON.parse(String(synPolishRow.extra_json));
  assert.equal(
    synPolishExtra.legacyType,
    '💅 润色',
    'extra_json.legacyType must preserve raw 💅 润色'
  );
  for (const row of synAllTypes) {
    assert.ok(
      !EMOJI_ALIAS_RE.test(row.type),
      `synthetic migrated projects.type must contain zero emoji aliases (project ${row.id}: ${row.type})`
    );
  }
  log(
    'synthetic legacy type alias normalization verified',
    `count=${syntheticReport.legacyTypeAliasesNormalized}, AI功能请求 + 文档润色 with extra_json.legacyType`
  );

  // Idempotent second run on synthetic target
  const syntheticRerun = migrateV2ToV3({
    sourceDbPath: syntheticSrcPath,
    targetDbPath: syntheticTargetPath,
    adminUsername: ADMIN_USERNAME,
    adminPassword: ADMIN_PASSWORD,
    adminDisplayName: 'Wave3 Verify Admin',
  });
  assert.equal(
    syntheticRerun.ok,
    true,
    `synthetic re-run must succeed (mismatches: ${syntheticRerun.mismatches.join('; ')})`
  );
  assert.deepEqual(
    syntheticRerun.targetCounts,
    syntheticReport.targetCounts,
    'synthetic migration re-run must preserve identical target counts'
  );
  const synDbRerun = new DatabaseSync(syntheticTargetPath, { readOnly: true });
  try {
    const rerunAi = synDbRerun
      .prepare('SELECT type, extra_json FROM projects WHERE id = ?')
      .get('p_wave3_legacy_ai');
    const rerunPolish = synDbRerun
      .prepare('SELECT type, extra_json FROM projects WHERE id = ?')
      .get('p_wave3_legacy_polish');
    assert.equal(rerunAi?.type, 'AI功能请求', 're-run preserves normalized AI功能请求 type');
    assert.equal(
      JSON.parse(String(rerunAi?.extra_json)).legacyType,
      '💬 AI功能请求',
      're-run preserves extra_json.legacyType for AI project'
    );
    assert.equal(rerunPolish?.type, '文档润色', 're-run preserves normalized 文档润色 type');
    assert.equal(
      JSON.parse(String(rerunPolish?.extra_json)).legacyType,
      '💅 润色',
      're-run preserves extra_json.legacyType for polish project'
    );
  } finally {
    synDbRerun.close();
  }
  log('synthetic migration idempotent re-run verified');

  const realBackupShaAfter = sha256File(EXPLICIT_SOURCE_PATH);
  assert.equal(
    realBackupShaAfter,
    realBackupShaBefore,
    'real V2.5 backup bytes must be 100% untouched'
  );
  log('real V2.5 backup read-only integrity verified', realBackupShaAfter.slice(0, 16));

  // =========================================================================
  // Part 2: Read-only single-container layout & RSS memory simulation
  // =========================================================================
  const requiredArtifacts = [
    'apps/api/dist/server.mjs',
    'apps/api/dist/schema.sql',
    'apps/web/dist/index.html',
    'cli/wb.mjs',
  ];
  for (const rel of requiredArtifacts) {
    assert.ok(
      existsSync(join(V3_ROOT, rel)),
      `required build artifact missing: ${rel} (run npm run build first)`
    );
  }

  const containerRoot = join(tmpRoot, 'container');
  appDir = join(containerRoot, 'app');
  const webDir = join(appDir, 'web');
  const cliDir = join(appDir, 'cli');
  const legacyDir = join(appDir, 'legacy');
  const dataDir = join(containerRoot, 'data');
  const snapshotsDir = join(containerRoot, 'snapshots');
  const newsDir = join(containerRoot, 'news');
  const homeDir = join(containerRoot, 'home');
  for (const dir of [cliDir, legacyDir, dataDir, snapshotsDir, newsDir, homeDir]) {
    mkdirSync(dir, { recursive: true });
  }

  // Copy ONLY the exact artifacts specified in the Dockerfile.
  cpSync(join(V3_ROOT, 'apps/api/dist/server.mjs'), join(appDir, 'server.mjs'));
  cpSync(join(V3_ROOT, 'apps/api/dist/schema.sql'), join(appDir, 'schema.sql'));
  cpSync(join(V3_ROOT, 'apps/web/dist'), webDir, { recursive: true });
  cpSync(join(V3_ROOT, 'cli/wb.mjs'), join(cliDir, 'wb.mjs'));

  // Use the migrated real backup DB as the runtime database.
  checkpointDatabase(realTargetPath);
  const runtimeDbPath = join(dataDir, 'workbench-v3.sqlite');
  cpSync(realTargetPath, runtimeDbPath);
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${realTargetPath}${suffix}`)) {
      cpSync(`${realTargetPath}${suffix}`, `${runtimeDbPath}${suffix}`);
    }
  }

  const appTreeBefore = snapshotTree(appDir);
  const expectedTopLevel = ['cli/wb.mjs', 'schema.sql', 'server.mjs'];
  for (const rel of expectedTopLevel) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(appTreeBefore, rel),
      `simulated app layout contains ${rel}`
    );
  }
  assert.ok(
    Object.keys(appTreeBefore).some((rel) => rel.startsWith('web/assets/') && rel.endsWith('.js')),
    'simulated app layout contains built web JS assets'
  );
  assert.ok(
    Object.keys(appTreeBefore).some((rel) => rel.startsWith('web/assets/') && rel.endsWith('.css')),
    'simulated app layout contains built web CSS assets'
  );

  // Make /app strictly read-only (chmod -R a-w)
  setTreeWritable(appDir, false);
  assert.equal(statSync(appDir).mode & 0o222, 0, 'app dir must have no write bits');
  log(
    'simulated read-only container layout ready',
    `${Object.keys(appTreeBefore).length} files, app dir mode ${(statSync(appDir).mode & 0o777).toString(8)}`
  );

  const childEnv = buildCleanEnv({
    NODE_ENV: 'production',
    TZ: 'Asia/Shanghai',
    WB_HOST: '127.0.0.1',
    WB_PORT: String(PORT),
    WB_EDITION: 'personal',
    WB_DB_PATH: runtimeDbPath,
    WB_STATIC_DIR: webDir,
    WB_BACKUP_DIR: snapshotsDir,
    NEWS_DIR: newsDir,
    WB_LEGACY_APP_DIR: legacyDir,
    WB_NEWS_DELIVERY: 'disabled',
    NODE_OPTIONS: '--max-old-space-size=320',
    HOME: homeDir,
  });

  serverProc = spawn(
    process.execPath,
    ['--max-old-space-size=320', join(appDir, 'server.mjs')],
    {
      cwd: appDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  serverProc.stdout.on('data', (chunk) => {
    serverLogs += chunk.toString();
    if (serverLogs.length > 20000) serverLogs = serverLogs.slice(-20000);
  });
  serverProc.stderr.on('data', (chunk) => {
    serverLogs += chunk.toString();
    if (serverLogs.length > 20000) serverLogs = serverLogs.slice(-20000);
  });
  log('spawned read-only simulated container server', `pid=${serverProc.pid} port=${PORT}`);

  // Wait for /health
  let healthRes = null;
  const healthDeadline = Date.now() + 15_000;
  let lastHealthError = '';
  while (Date.now() < healthDeadline) {
    if (serverProc.exitCode !== null) {
      throw new Error(
        `simulated server exited early with code ${serverProc.exitCode}\n${serverLogs}`
      );
    }
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) {
        healthRes = res;
        break;
      }
      lastHealthError = `HTTP ${res.status}`;
    } catch (err) {
      lastHealthError = err instanceof Error ? err.message : String(err);
    }
    await sleep(150);
  }
  assert.ok(
    healthRes,
    `simulated server /health did not become ready (${lastHealthError})\n${serverLogs}`
  );
  assert.equal(healthRes.status, 200, 'GET /health must return 200');
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true, 'GET /health ok must be true');
  assert.equal(healthJson.edition, 'personal', 'GET /health edition must be personal');
  log('GET /health verified', JSON.stringify(healthJson));

  // Verify GET / static HTML + built JS/CSS assets
  const indexRes = await fetch(`${BASE_URL}/`);
  assert.equal(indexRes.status, 200, 'GET / must return 200');
  assert.match(
    indexRes.headers.get('content-type') ?? '',
    /text\/html/i,
    'GET / must return HTML content-type'
  );
  const indexHtml = await indexRes.text();
  const scriptMatch = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(indexHtml);
  const cssMatch = /<link[^>]+href="(\/assets\/[^"]+\.css)"/.exec(indexHtml);
  assert.ok(scriptMatch, 'GET / HTML must contain built JS script asset');
  assert.ok(cssMatch, 'GET / HTML must contain built CSS asset');
  const scriptAssetPath = scriptMatch[1];
  const cssAssetPath = cssMatch[1];
  for (const assetPath of [scriptAssetPath, cssAssetPath]) {
    const assetRes = await fetch(`${BASE_URL}${assetPath}`);
    assert.equal(assetRes.status, 200, `static asset ${assetPath} must be served with 200`);
    await assetRes.arrayBuffer();
  }
  log('GET / static HTML + built JS/CSS assets verified', `${scriptAssetPath}, ${cssAssetPath}`);

  // Login with migrated admin credentials
  const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: ADMIN_USERNAME,
      password: ADMIN_PASSWORD,
    }),
  });
  assert.equal(loginRes.status, 200, `POST /api/auth/login must return 200\n${serverLogs}`);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.ok, true, 'login response ok must be true');
  assert.equal(loginJson.user?.username, ADMIN_USERNAME, 'logged-in user must be migrated admin');
  const setCookies =
    typeof loginRes.headers.getSetCookie === 'function'
      ? loginRes.headers.getSetCookie()
      : [loginRes.headers.get('set-cookie') ?? ''];
  const cookiePair = setCookies
    .map((cookie) => cookie.split(';')[0].trim())
    .find((pair) => pair.includes('='));
  assert.ok(cookiePair, 'POST /api/auth/login must set a session cookie');
  log('POST /api/auth/login verified', `user=${loginJson.user.username} role=${loginJson.user.role}`);

  // GET /api/workspace/health-meta (real snapshot, siyuan, queue, scheduler)
  const metaRes = await fetch(`${BASE_URL}/api/workspace/health-meta`, {
    headers: { cookie: cookiePair },
  });
  assert.equal(metaRes.status, 200, 'GET /api/workspace/health-meta must return 200');
  const metaJson = await metaRes.json();
  assert.equal(metaJson.ok, true, 'health-meta ok must be true');
  assert.ok(
    metaJson.snapshot && typeof metaJson.snapshot === 'object',
    'health-meta.snapshot must be an object'
  );
  assert.equal(typeof metaJson.snapshot.enabled, 'boolean', 'snapshot.enabled must be boolean');
  assert.equal(typeof metaJson.snapshot.count, 'number', 'snapshot.count must be number');
  assert.equal(typeof metaJson.snapshot.label, 'string', 'snapshot.label must be string');
  assert.ok(
    metaJson.siyuan && typeof metaJson.siyuan === 'object',
    'health-meta.siyuan must be an object'
  );
  assert.equal(typeof metaJson.siyuan.configured, 'boolean', 'siyuan.configured must be boolean');
  assert.equal(typeof metaJson.siyuan.connected, 'boolean', 'siyuan.connected must be boolean');
  assert.equal(typeof metaJson.siyuan.label, 'string', 'siyuan.label must be string');
  assert.ok(metaJson.queue && typeof metaJson.queue === 'object', 'health-meta.queue must be object');
  assert.equal(typeof metaJson.queue.total, 'number', 'queue.total must be number');
  assert.equal(
    metaJson.queue.total,
    report1.sourceCounts.newsItems,
    'queue.total must equal migrated news items'
  );
  assert.equal(metaJson.queue.dailyLimit, 100, 'queue.dailyLimit must be 100');
  assert.equal(metaJson.queue.batchSize, 5, 'queue.batchSize must be 5');
  assert.equal(metaJson.queue.externalDisabled, true, 'queue.externalDisabled must be true');
  assert.ok(
    metaJson.scheduler && typeof metaJson.scheduler === 'object',
    'health-meta.scheduler must be object'
  );
  assert.equal(metaJson.scheduler.running, true, 'scheduler.running must be true');
  assert.equal(metaJson.scheduler.externalDisabled, true, 'scheduler.externalDisabled must be true');
  assert.ok(metaJson.scheduler.ticks?.snapshot, 'scheduler.ticks.snapshot must exist');
  assert.ok(
    Number(metaJson.scheduler.ticks.snapshot.runCount) >= 1,
    'startup snapshot tick must have run'
  );
  log(
    'GET /api/workspace/health-meta verified',
    `snapshot=${metaJson.snapshot.label}, siyuan=${metaJson.siyuan.label}, queue.total=${metaJson.queue.total}, scheduler.running=${metaJson.scheduler.running}`
  );

  // Verify startup snapshot file in WB_BACKUP_DIR
  let snapshotFiles = [];
  const snapshotDeadline = Date.now() + 5000;
  while (Date.now() < snapshotDeadline) {
    snapshotFiles = readdirSync(snapshotsDir).filter((name) => /^wb-\d+\.sqlite$/.test(name));
    if (snapshotFiles.length > 0) break;
    await sleep(100);
  }
  assert.equal(
    snapshotFiles.length,
    1,
    `expected 1 startup snapshot in WB_BACKUP_DIR, found: ${snapshotFiles.join(', ') || 'none'}`
  );
  const snapshotFile = snapshotFiles[0];
  const snapshotPath = join(snapshotsDir, snapshotFile);
  assert.ok(statSync(snapshotPath).size > 0, 'startup snapshot file must be non-empty');
  assert.equal(
    statSync(snapshotPath).mode & 0o777,
    0o600,
    'startup snapshot file must be chmod 0600'
  );
  const snapDb = new DatabaseSync(snapshotPath, { readOnly: true });
  let snapshotUsers = 0;
  let snapshotProjects = 0;
  try {
    snapshotUsers = Number(snapDb.prepare('SELECT COUNT(*) AS c FROM users').get().c);
    snapshotProjects = Number(snapDb.prepare('SELECT COUNT(*) AS c FROM projects').get().c);
  } finally {
    snapDb.close();
  }
  assert.ok(snapshotUsers >= 1, 'startup snapshot must contain migrated users');
  assert.equal(
    snapshotProjects,
    report1.sourceCounts.projects,
    'startup snapshot must contain all migrated projects'
  );
  log(
    'startup snapshot verified',
    `${snapshotFile} (${statSync(snapshotPath).size} bytes, users=${snapshotUsers}, projects=${snapshotProjects})`
  );

  // Verify VmRSS < 250 MB from /proc/<pid>/status
  const procStatus = readFileSync(`/proc/${serverProc.pid}/status`, 'utf8');
  const rssMatch = /^VmRSS:\s+(\d+)\s+kB$/m.exec(procStatus);
  const hwmMatch = /^VmHWM:\s+(\d+)\s+kB$/m.exec(procStatus);
  assert.ok(rssMatch, `VmRSS not found in /proc/${serverProc.pid}/status`);
  const rssMb = Number(rssMatch[1]) / 1024;
  const hwmMb = hwmMatch ? Number(hwmMatch[1]) / 1024 : null;
  assert.ok(
    rssMb < 250,
    `VmRSS must be < 250 MB (got ${rssMb.toFixed(2)} MB; container cap is 480 MB)`
  );
  log(
    'memory RSS verified',
    `VmRSS=${rssMb.toFixed(2)} MB` +
      (hwmMb !== null ? `, VmHWM=${hwmMb.toFixed(2)} MB` : '') +
      ' (< 250 MB threshold, 480 MB container cap)'
  );

  // Verify read-only app layout was never modified
  const appTreeAfter = snapshotTree(appDir);
  assert.deepEqual(
    appTreeAfter,
    appTreeBefore,
    'read-only app layout must remain byte-for-byte untouched'
  );
  assert.equal(
    statSync(appDir).mode & 0o222,
    0,
    'app dir must remain without write bits after server run'
  );
  log('read-only app layout integrity verified', `${Object.keys(appTreeAfter).length} files unchanged`);

  // Structured summary
  const summary = {
    ok: true,
    timestamp: new Date().toISOString(),
    migration: {
      realBackupPath: EXPLICIT_SOURCE_PATH,
      realBackupSha256Prefix: realBackupShaAfter.slice(0, 16),
      sourceBackupUntouched: true,
      sourceCounts: report1.sourceCounts,
      targetCounts: report1.targetCounts,
      legacyTypeAliasesNormalized: report1.legacyTypeAliasesNormalized,
      sampleChecksMatched: report1.sampleChecks.length,
      idempotentRerunCountsIdentical: true,
      syntheticLegacyAliasesNormalized: syntheticReport.legacyTypeAliasesNormalized,
      syntheticNormalizedTypes: {
        p_wave3_legacy_ai: synAiRow.type,
        p_wave3_legacy_polish: synPolishRow.type,
      },
      syntheticLegacyTypePreservedInExtraJson: {
        p_wave3_legacy_ai: synAiExtra.legacyType,
        p_wave3_legacy_polish: synPolishExtra.legacyType,
      },
      zeroEmojiInMigratedProjectTypes: true,
    },
    containerSimulation: {
      port: PORT,
      appLayoutFiles: Object.keys(appTreeBefore).sort(),
      appLayoutReadOnly: true,
      appLayoutUnchanged: true,
      health: healthJson,
      staticAssetsServed: [scriptAssetPath, cssAssetPath],
      loginUser: loginJson.user.username,
      healthMeta: {
        snapshot: metaJson.snapshot,
        siyuan: metaJson.siyuan,
        queue: metaJson.queue,
        scheduler: {
          running: metaJson.scheduler.running,
          externalDisabled: metaJson.scheduler.externalDisabled,
          snapshotTickRunCount: metaJson.scheduler.ticks.snapshot.runCount,
        },
      },
      startupSnapshotFile: snapshotFile,
      startupSnapshotUsers: snapshotUsers,
      startupSnapshotProjects: snapshotProjects,
      rssMb: Number(rssMb.toFixed(2)),
      vmHwmMb: hwmMb === null ? null : Number(hwmMb.toFixed(2)),
      rssLimitMb: 250,
      containerMemLimitMb: 480,
    },
  };
  console.log(JSON.stringify(summary, null, 2));
  succeeded = true;
} catch (err) {
  console.error('[wave3-verify] FAILED:', err instanceof Error ? err.stack || err.message : err);
  process.exitCode = 1;
} finally {
  await stopChildProcess(serverProc);
  if (appDir && existsSync(appDir)) {
    try {
      setTreeWritable(appDir, true);
    } catch (err) {
      console.error('[wave3-verify] failed to restore write permissions:', err);
    }
  }
  if (tmpRoot && existsSync(tmpRoot)) {
    if (!succeeded && process.env.WB_VERIFY_KEEP_TMP === '1') {
      console.error(`[wave3-verify] kept temp workspace for debugging: ${tmpRoot}`);
    } else {
      removeTempDir(tmpRoot);
    }
  }
}

if (succeeded) {
  console.log('WAVE3_VERIFY_OK: true');
} else {
  console.error('WAVE3_VERIFY_OK: false');
}
