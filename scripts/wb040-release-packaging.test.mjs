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

function copyManifestFixture(t) {
  const dir = copyFixture(t);
  for (const rel of ['scripts/runtime-manifest.mjs', 'scripts/wb040-release-packaging.test.mjs', 'deploy/sync-gitee-release.py', 'apps/api/src/index.ts']) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(join(ROOT, rel), join(dir, rel), { recursive: true });
  }
  const base = run(['scripts/runtime-manifest.mjs', '--check', '--root', dir]);
  assert.equal(base.status, 0, `fixture baseline --check failed: ${base.stderr}`);
  return dir;
}

function extractSanitizationRules() {
  const lines = read('.github/workflows/ci.yml').split(/\r?\n/);
  const nameIdx = lines.findIndex((l) => l.includes('name: Check tracked paths and private credentials'));
  const runIdx = lines.findIndex((l, i) => i > nameIdx && l.trim() === 'run: |');
  assert.ok(nameIdx >= 0 && runIdx > nameIdx, 'sanitization step run block missing');
  const rules = [];
  for (let i = runIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trim() && !lines[i].startsWith('          ')) break;
    if (lines[i].trim()) rules.push(lines[i].trim());
  }
  assert.equal(rules.length, 2, 'expected exactly two sanitization rules');
  return rules;
}

test('R1 sanitization CI rules pass current tracked files and block injected secrets/keys (index-isolated)', (t) => {
  const rules = extractSanitizationRules();
  const runRule = (rule, env) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', rule], { cwd: ROOT, encoding: 'utf8', env });
  for (const rule of rules) assert.equal(runRule(rule, cleanEnv()).status, 0, `rule false positive on repo: ${rule}`);
  const dir = mkdtempSync(join(tmpdir(), 'wb040-ci-idx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...cleanEnv(), GIT_INDEX_FILE: join(dir, 'index') };
  const git = (args, input) => spawnSync('git', args, { cwd: ROOT, env, encoding: 'utf8', input });
  const reset = () => assert.equal(git(['read-tree', 'HEAD']).status, 0);
  const inject = (rel, content) => {
    const sha = git(['hash-object', '-w', '--stdin'], content);
    assert.equal(sha.status, 0, sha.stderr);
    assert.equal(git(['update-index', '--add', '--cacheinfo', '100644', sha.stdout.trim(), rel]).status, 0);
  };
  reset();
  for (const rule of rules) assert.equal(runRule(rule, env).status, 0, `rule false positive on commit index: ${rule}`);
  for (const bad of ['.env', 'secrets/deploy.pem', 'credentials/signing.key', 'state/local.sqlite', 'apps/api/src/auth/stolen.key', 'other/auth/token.txt']) {
    reset();
    inject(bad, 'placeholder\n');
    assert.notEqual(runRule(rules[0], env).status, 0, `path rule failed to block ${bad}`);
  }
  reset();
  inject('apps/api/src/auth/crypto.ts', 'export const ok = true;\n');
  assert.equal(runRule(rules[0], env).status, 0, 'confirmed auth source file must remain allowed');
  for (const body of [['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ') + '\nfake\n', ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') + '\nfake\n', `'sk-${'z'.repeat(24)}'`]) {
    reset();
    inject('notes/leak.txt', body);
    assert.notEqual(runRule(rules[1], env).status, 0, 'content rule failed to block leaked secret material');
  }
  reset();
  inject('notes/assertion.mjs', "reply.includes('BEGIN OPENSSH PRIVATE KEY')\n");
  assert.equal(runRule(rules[1], env).status, 0, 'bare assertion string without PEM armor must not trip header rule');
});

test('R2 manifest checks portable copy in both workflows and validates portable dir before zipping', (t) => {
  const wfRels = ['.github/workflows/build-desktop-exe.yml', 'deploy/github-workflows/build-desktop-exe.yml'];
  const dropLines = (dir, rel, pred) => {
    const p = join(dir, rel);
    const kept = readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => !pred(l));
    writeFileSync(p, kept.join('\n'));
  };
  const isCopy = (l) => l.includes('Copy-Item') && l.includes('src-tauri\\resources\\*') && l.includes('$portableDir\\resources');
  const noCopyDir = copyManifestFixture(t);
  for (const rel of wfRels) {
    assert.ok(readFileSync(join(noCopyDir, rel), 'utf8').split(/\r?\n/).some(isCopy), `fixture missing copy in ${rel}`);
    dropLines(noCopyDir, rel, isCopy);
  }
  assert.notEqual(run(['scripts/runtime-manifest.mjs', '--check', '--root', noCopyDir]).status, 0, 'sync deletion of portable resource copy must fail --check');
  const oneCopyDir = copyManifestFixture(t);
  dropLines(oneCopyDir, wfRels[1], isCopy);
  assert.notEqual(run(['scripts/runtime-manifest.mjs', '--check', '--root', oneCopyDir]).status, 0, 'template copy drift must fail');
  const noVerifyDir = copyManifestFixture(t);
  for (const rel of wfRels) dropLines(noVerifyDir, rel, (l) => l.includes('--check-portable-dir'));
  assert.notEqual(run(['scripts/runtime-manifest.mjs', '--check', '--root', noVerifyDir]).status, 0, 'missing pre-zip portable check must fail');
  const pdir = mkdtempSync(join(tmpdir(), 'wb040-portable-'));
  t.after(() => rmSync(pdir, { recursive: true, force: true }));
  mkdirSync(join(pdir, 'resources'), { recursive: true });
  writeFileSync(join(pdir, 'resources/node.exe'), 'stub');
  assert.notEqual(run(['scripts/runtime-manifest.mjs', '--check-portable-dir', pdir]).status, 0, 'portable dir missing service/web/schema must fail');
  const files = [
    'PersonalWorkbenchStandalone.exe', 'resources/node.exe', 'resources/server.mjs', 'resources/schema.sql',
    'resources/web/index.html', 'resources/cli/wb.mjs', 'resources/plugins/wb-mcp.mjs',
    'resources/skills/agent-workbench/SKILL.md', 'resources/skills/agent-workbench/scripts/wb.mjs',
    'resources/web/assets/app.js', 'resources/skills/agent-workbench/references/agent-setup.md',
  ];
  for (const rel of files) { mkdirSync(dirname(join(pdir, rel)), { recursive: true }); writeFileSync(join(pdir, rel), 'stub'); }
  const full = run(['scripts/runtime-manifest.mjs', '--check-portable-dir', pdir]);
  assert.equal(full.status, 0, full.stderr || full.stdout);
  rmSync(join(pdir, 'resources/server.mjs'));
  assert.notEqual(run(['scripts/runtime-manifest.mjs', '--check-portable-dir', pdir]).status, 0, 'removing server.mjs must fail');
});

test('R3 Compose drops SiYuan passthrough across all expansions and manifest rejects SiYuan env', (t) => {
  assert.doesNotMatch(read('deploy/compose.v3.example.yaml'), /siyuan/i);
  const dir = copyManifestFixture(t);
  const cp = join(dir, 'deploy/compose.v3.example.yaml');
  writeFileSync(cp, readFileSync(cp, 'utf8').replace('      WB_SYNC_FILE: "/run/wb-sync/sync.json"',
    '      WB_SYNC_FILE: "/run/wb-sync/sync.json"\n      SIYUAN_TOKEN: "${SIYUAN_TOKEN:-}"'));
  assert.notEqual(run(['scripts/runtime-manifest.mjs', '--check', '--root', dir]).status, 0, 'manifest must reject SIYUAN_* env');
  const empty = mkdtempSync(join(tmpdir(), 'wb040-siyuan-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  cpSync(join(ROOT, 'deploy/compose.v3.example.yaml'), join(empty, 'compose.v3.example.yaml'));
  assert.equal(runCompose(['version'], empty).status, 0, 'docker compose CLI required');
  const base = ['--env-file', '/dev/null', '-f', 'compose.v3.example.yaml'];
  const hostile = { WB_SYNC_HOST_DIR: '/tmp/fake-sync', SIYUAN_TOKEN: 'x', SIYUAN_BASE_URL: 'http://127.0.0.1:6806', SIYUAN_API_TOKEN: 'y' };
  const variants = [
    runCompose([...base, 'config', '--format', 'json'], empty), runCompose([...base, 'config', '--format', 'json'], empty, hostile),
    runCompose([...base, '--profile', 'agent-worker', 'config', '--format', 'json'], empty, hostile),
  ];
  variants.forEach((r, i) => {
    assert.equal(r.status, 0, `variant ${i}: ${r.stderr}`);
    const cfg = JSON.parse(r.stdout);
    for (const svc of Object.values(cfg.services)) {
      for (const key of Object.keys(svc.environment ?? {})) assert.doesNotMatch(key, /SIYUAN/i, `variant ${i} leaks ${key}`);
      assert.ok(!(svc.volumes ?? []).some((v) => String(v.target).startsWith('/app')), 'no /app mount');
    }
    const svc = cfg.services['workbench-v3'];
    assert.equal(svc.environment.WB_SYNC_FILE, '/run/wb-sync/sync.json', 'calendar sync config retained');
    const vols = Object.fromEntries(svc.volumes.map((v) => [v.target, v]));
    assert.ok(vols['/news'].read_only && vols['/run/wb-sync'].read_only, '/news and /run/wb-sync stay read-only');
    if (i < 2) assert.deepEqual(Object.keys(cfg.services), ['workbench-v3']);
    else assert.deepEqual(cfg.services['agent-worker'].profiles, ['agent-worker']);
  });
});
