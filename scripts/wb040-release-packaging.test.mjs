import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const run = (args, opts = {}) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', ...opts });
const cleanEnv = (extra = {}) => ({ PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir(), ...extra });
const runCompose = (args, cwd, env = {}) => spawnSync('docker', ['compose', ...args], { cwd, encoding: 'utf8', env: cleanEnv(env) });
const FIXTURE_PATHS = [
  'package.json', '.github/workflows/ci.yml', '.github/workflows/release.yml',
  '.github/workflows/build-desktop-exe.yml', 'deploy/compose.v3.example.yaml',
  'deploy/github-workflows/build-desktop-exe.yml', 'Dockerfile', 'apps/desktop/src-tauri/Cargo.toml',
  'apps/desktop/src-tauri/tauri.conf.json', 'apps/desktop/src-tauri/tauri.standalone.conf.json',
  'apps/desktop/src-tauri/src/sidecar.rs', 'scripts/desktop-output.mjs', 'scripts/check-release-inputs.mjs',
  'apps/api/package.json', 'apps/api/src/db/schema.sql', 'apps/api/src/jobs/news-sources.ts',
  'apps/web/package.json', 'apps/web/index.html', 'cli/wb.mjs', 'plugins/mcp-bridge/wb-mcp.mjs',
  'skills/agent-workbench', 'app/connectors.mjs', 'app/http-adapters.mjs', 'channels/agent-worker/worker.mjs',
];
function copyFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-packaging-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const rel of FIXTURE_PATHS) {
    const src = join(ROOT, rel);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(src, join(dir, rel), { recursive: true });
  }
  return dir;
}
test('R1 release workflow uses real checks, root Dockerfile, and one callable desktop workflow', () => {
  const release = read('.github/workflows/release.yml');
  assert.doesNotMatch(release, /deploy\/build-release-packs\.mjs/);
  assert.doesNotMatch(release, /file:\s*deploy\/Dockerfile/);
  assert.match(release, /file:\s*Dockerfile\b/);
  assert.match(release, /scripts\/check-release-inputs\.mjs\s+--strict-release/);
  assert.match(release, /scripts\/runtime-manifest\.mjs\s+--check/);
  assert.match(release, /uses:\s*\.\/\.github\/workflows\/build-desktop-exe\.yml/);
  assert.match(release, /GITHUB_REF_NAME/);
  assert.match(release, /package\.json/);
  assert.match(release, /npm run build/);
  assert.ok(existsSync(join(ROOT, '.github/workflows/build-desktop-exe.yml')));
  const desktop = read('.github/workflows/build-desktop-exe.yml');
  assert.equal(desktop, read('deploy/github-workflows/build-desktop-exe.yml'), 'template must not drift');
  assert.match(desktop, /workflow_call:/);
  assert.match(desktop, /workflow_dispatch:/);
  assert.match(desktop, /runtime-manifest\.mjs\s+--check/);
  for (const edition of ['cloud', 'standalone']) {
    assert.match(desktop, new RegExp(`desktop-output\\.mjs\\s+prepare\\s+${edition}`));
    assert.match(desktop, new RegExp(`desktop-output\\.mjs\\s+select\\s+${edition}`));
  }
  assert.match(desktop, /tauri build --features cloud-thin/);
  assert.match(
    desktop,
    /tauri\s+build\s+--features\s+standalone-sidecar\s+--config\s+src-tauri\/tauri\.standalone\.conf\.json\s+'--'\s+--no-default-features/
  );
  for (const required of [
    'api\\dist\\server.mjs', 'web\\dist', 'cli\\wb.mjs', 'plugins\\mcp-bridge\\wb-mcp.mjs',
    'skills\\agent-workbench', 'resources\\node.exe', 'workbench-standalone-win-x64-portable.zip',
    'workbench-standalone-win-x64-setup.exe', 'workbench-cloud-win-x64-portable.exe',
    'workbench-cloud-win-x64-setup.exe', 'agent-workbench-skill-v3.zip',
  ]) {
    assert.ok(desktop.includes(required), `desktop workflow missing ${required}`);
  }
});
test('R1 CI runs real typecheck, tests, builds, release checks, manifest check and compose validation', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /deploy\/build-release-packs\.mjs|Copy-Item deploy\/\*\.bat|\.\/\*\.test\.mjs|wb\.test\.mjs/);
  for (const needle of [
    'npm run typecheck', 'npm run test', 'npm run build', 'scripts/check-release-inputs.mjs',
    'scripts/runtime-manifest.mjs --check', 'deploy/compose.v3.example.yaml', 'docker compose', 'init-admin.txt',
  ]) {
    assert.ok(ci.includes(needle), `ci.yml missing ${needle}`);
  }
  assert.doesNotMatch(ci, /\.wb-login/);
});
test('runtime manifest --check validates all three 0.4.0 delivery forms and rejects broken workflow refs', (t) => {
  assert.ok(existsSync(join(ROOT, 'scripts/runtime-manifest.mjs')));
  const ok = run(['scripts/runtime-manifest.mjs', '--check']);
  assert.equal(ok.status, 0, ok.stderr || ok.stdout);
  assert.match(ok.stdout, /0\.4\.0/);
  for (const form of ['standalone', 'cloud-thin', 'cloud-service']) assert.ok(ok.stdout.includes(form));
  assert.equal(JSON.parse(read('package.json')).version, '0.4.0');
  assert.equal(run(['scripts/check-release-inputs.mjs', '--strict-release']).status, 0);
  const dir = copyFixture(t);
  const ciPath = join(dir, '.github/workflows/ci.yml');
  writeFileSync(ciPath, `${readFileSync(ciPath, 'utf8')}\n# node deploy/build-release-packs.mjs\n`);
  const broken = run(['scripts/runtime-manifest.mjs', '--check', '--root', dir]);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /build-release-packs\.mjs/);
});
test('R3 Dockerfile and Compose bake runtime artifacts and never mount host source over /app', () => {
  const compose = read('deploy/compose.v3.example.yaml');
  assert.doesNotMatch(compose, /\.\.?\/app\s*:\s*\/app/);
  assert.doesNotMatch(compose, /^\s*-\s+.*:\/app(?:\/[A-Za-z0-9._/-]*)?(?::ro|:rw)?\s*$/m);
  for (const needle of [
    '../news-feed/feed:/news:ro', '/run/wb-sync:ro', 'collect_local.py',
    'WB_LEGACY_APP_DIR: "/app/legacy"', 'profiles: ["agent-worker"]',
  ]) {
    assert.ok(compose.includes(needle), `compose missing ${needle}`);
  }
  const dockerfile = read('Dockerfile');
  for (const snippet of [
    'apps/api/dist/server.mjs /app/server.mjs', 'apps/api/dist/schema.sql /app/schema.sql',
    'apps/web/dist /app/web', 'cli/wb.mjs /app/cli/wb.mjs',
    'skills/agent-workbench /app/skills/agent-workbench',
    'plugins/mcp-bridge/wb-mcp.mjs /app/plugins/mcp-bridge/wb-mcp.mjs',
    'app/connectors.mjs app/http-adapters.mjs /app/legacy/',
    'channels/agent-worker /app/channels/agent-worker',
    'chmod 755 /app/channels/agent-worker/worker.mjs', 'HEALTHCHECK', 'CMD ["node", "/app/server.mjs"]',
  ]) {
    assert.ok(dockerfile.includes(snippet), `Dockerfile missing ${snippet}`);
  }
  assert.doesNotMatch(dockerfile, /pip install|python3/);
});
test('R3 docker compose config works from an empty directory and keeps external mounts read-only', (t) => {
  if (spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status !== 0) {
    t.skip('docker compose CLI unavailable');
    return;
  }
  const repoConfig = runCompose(['-f', join(ROOT, 'deploy/compose.v3.example.yaml'), 'config', '--quiet'], ROOT);
  assert.equal(repoConfig.status, 0, repoConfig.stderr);
  const dir = mkdtempSync(join(tmpdir(), 'wb040-compose-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(ROOT, 'deploy/compose.v3.example.yaml'), join(dir, 'compose.v3.example.yaml'));
  const expanded = runCompose(['--env-file', '/dev/null', '-f', 'compose.v3.example.yaml', 'config', '--format', 'json'], dir);
  assert.equal(expanded.status, 0, expanded.stderr);
  const cfg = JSON.parse(expanded.stdout);
  assert.deepEqual(Object.keys(cfg.services), ['workbench-v3']);
  const svc = cfg.services['workbench-v3'];
  assert.equal(svc.environment.NEWS_DIR, '/news');
  assert.equal(svc.environment.WB_SYNC_FILE, '/run/wb-sync/sync.json');
  assert.equal(svc.environment.WB_LEGACY_APP_DIR, '/app/legacy');
  assert.ok(!svc.volumes.some((v) => String(v.target).startsWith('/app')), 'no host bind may shadow /app');
  const byTarget = Object.fromEntries(svc.volumes.map((v) => [v.target, v]));
  assert.equal(byTarget['/data'].type, 'volume');
  assert.equal(byTarget['/snapshots'].type, 'volume');
  assert.equal(byTarget['/news'].read_only, true);
  assert.equal(byTarget['/run/wb-sync'].read_only, true);
  const withSync = runCompose(
    ['--env-file', '/dev/null', '-f', 'compose.v3.example.yaml', 'config', '--format', 'json'],
    dir,
    { WB_SYNC_HOST_DIR: '/tmp/fake-sync' }
  );
  assert.equal(withSync.status, 0, withSync.stderr);
  const syncVols = Object.fromEntries(JSON.parse(withSync.stdout).services['workbench-v3'].volumes.map((v) => [v.target, v]));
  assert.equal(syncVols['/news'].read_only, true);
  assert.equal(syncVols['/run/wb-sync'].read_only, true);
  assert.equal(syncVols['/run/wb-sync'].source, '/tmp/fake-sync');
  const profiled = runCompose(['-f', 'compose.v3.example.yaml', '--profile', 'agent-worker', 'config', '--format', 'json'], dir);
  assert.equal(profiled.status, 0, profiled.stderr);
  const worker = JSON.parse(profiled.stdout).services['agent-worker'];
  assert.deepEqual(worker.profiles, ['agent-worker']);
  assert.ok(String(worker.command).includes('/app/channels/agent-worker/worker.mjs'));
  assert.equal(worker.ports?.length ?? 0, 0);
});
