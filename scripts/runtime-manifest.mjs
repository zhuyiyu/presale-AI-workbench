#!/usr/bin/env node
/**
 * Unified runtime file manifest & consistency checker for Personal Workbench 0.4.5:
 * standalone (installer + portable), cloud-thin desktop client, Docker/Compose service,
 * and every local script/workflow path referenced by release workflows.
 * Usage: node scripts/runtime-manifest.mjs --check [--root <dir>] | --check-portable-dir <dir>
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const RUNTIME_MANIFEST = {
  version: '0.4.5',
  embeddedNodeVersion: '22.24.0',
  workflows: ['.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/workflows/build-desktop-exe.yml'],
  standalone: {
    config: 'apps/desktop/src-tauri/tauri.standalone.conf.json',
    workflow: '.github/workflows/build-desktop-exe.yml',
    template: 'deploy/github-workflows/build-desktop-exe.yml',
    resources: {
      'resources/node.exe': 'node.exe',
      'resources/server.mjs': 'server.mjs',
      'resources/schema.sql': 'schema.sql',
      'resources/web/index.html': 'web/index.html',
      'resources/web/assets/*': 'web/assets/',
      'resources/cli/wb.mjs': 'cli/wb.mjs',
      'resources/plugins/wb-mcp.mjs': 'plugins/wb-mcp.mjs',
      'resources/skills/agent-workbench/SKILL.md': 'skills/agent-workbench/SKILL.md',
      'resources/skills/agent-workbench/scripts/wb.mjs': 'skills/agent-workbench/scripts/wb.mjs',
      'resources/skills/agent-workbench/references/*': 'skills/agent-workbench/references/',
    },
    inputs: [
      'apps/api/package.json', 'apps/api/src/db/schema.sql', 'apps/web/package.json', 'apps/web/index.html',
      'cli/wb.mjs', 'plugins/mcp-bridge/wb-mcp.mjs', 'skills/agent-workbench/SKILL.md',
      'skills/agent-workbench/README.md', 'skills/agent-workbench/icon.png',
      'skills/agent-workbench/scripts/wb.mjs', 'skills/agent-workbench/references/agent-setup.md',
      'skills/agent-workbench/references/cli-contract.md', 'skills/agent-workbench/references/workflows.md',
    ],
  },
  cloudThin: {
    cargo: 'apps/desktop/src-tauri/Cargo.toml',
    config: 'apps/desktop/src-tauri/tauri.conf.json',
    sidecar: 'apps/desktop/src-tauri/src/sidecar.rs',
    selector: 'scripts/desktop-output.mjs',
  },
  cloudService: {
    dockerfile: 'Dockerfile',
    compose: 'deploy/compose.v3.example.yaml',
    sources: [
      'apps/api/src/index.ts', 'apps/api/src/db/schema.sql', 'apps/api/src/jobs/news-sources.ts',
      'apps/web/index.html', 'cli/wb.mjs', 'skills/agent-workbench/SKILL.md',
      'plugins/mcp-bridge/wb-mcp.mjs', 'app/connectors.mjs', 'app/http-adapters.mjs',
      'channels/agent-worker/worker.mjs',
    ],
  },
};
export const PORTABLE_REQUIRED_FILES = [
  'PersonalWorkbenchStandalone.exe',
  ...Object.values(RUNTIME_MANIFEST.standalone.resources).filter((v) => !v.endsWith('/')).map((v) => `resources/${v}`),
];
export function checkPortableDir(dir) {
  const root = resolve(dir);
  const failures = [];
  let checked = 0;
  const check = (name, ok) => { if (ok) checked += 1; else failures.push(name); };
  check(`portable dir exists (${root})`, existsSync(root) && statSync(root).isDirectory());
  for (const rel of PORTABLE_REQUIRED_FILES) {
    const p = resolve(root, rel);
    check(`missing portable file: ${rel}`, existsSync(p) && statSync(p).isFile());
  }
  for (const rel of Object.values(RUNTIME_MANIFEST.standalone.resources).filter((v) => v.endsWith('/'))) {
    const p = resolve(root, 'resources', rel);
    check(`missing or empty portable dir: resources/${rel}`, existsSync(p) && statSync(p).isDirectory() && readdirSync(p).length > 0);
  }
  return { ok: failures.length === 0, dir: root, failures, checked };
}
const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const defaultDockerRun = (args, opts = {}) => {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 15_000, ...opts });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
};
export function checkRuntimeManifest(root = DEFAULT_ROOT, options = {}) {
  const runDocker = options.run ?? defaultDockerRun;
  const failures = [];
  let checked = 0;
  const check = (name, ok, detail = '') => {
    if (ok) checked += 1;
    else failures.push(`${name}${detail ? `: ${detail}` : ''}`);
  };
  const full = (rel) => resolve(root, rel);
  const isFile = (rel) => existsSync(full(rel)) && statSync(full(rel)).isFile();
  const read = (rel) => {
    if (!isFile(rel)) {
      failures.push(`missing required file: ${rel}`);
      return null;
    }
    return readFileSync(full(rel), 'utf8');
  };
  const json = (rel) => {
    const text = read(rel);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      failures.push(`invalid JSON in ${rel}: ${error.message}`);
      return null;
    }
  };
  const hasAll = (label, text, needles) => needles.forEach((n) => check(`${label} contains ${n}`, text.includes(n)));
  const M = RUNTIME_MANIFEST;
  const pkg = json('package.json');
  check('package.json version', pkg?.version === M.version, `expected ${M.version}, actual ${pkg?.version}`);
  const wfs = {};
  for (const rel of M.workflows) wfs[rel] = read(rel);
  for (const [rel, text] of Object.entries(wfs)) {
    if (text == null) continue;
    for (const m of text.matchAll(/\b((?:scripts|deploy)\/[A-Za-z0-9_.\-/]+\.(?:mjs|cjs|js|py|sh|ps1))\b/g)) {
      check(`workflow ref ${rel} -> ${m[1]}`, isFile(m[1]));
    }
    for (const m of text.matchAll(/uses:\s*\.\/(\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml)/g)) {
      check(`workflow uses ${rel} -> ${m[1]}`, isFile(m[1]));
    }
    for (const m of text.matchAll(/\b(?:file|dockerfile):\s*([A-Za-z0-9_.\-/]+)/g)) {
      check(`workflow path ${rel} -> ${m[1]}`, isFile(m[1]));
    }
  }
  // Standalone installer + portable sidecar runtime manifest
  const sc = json(M.standalone.config);
  const res = sc?.bundle?.resources;
  check('standalone version', sc?.version === M.version, `expected ${M.version}`);
  check('standalone placeholder', sc?.build?.frontendDist === './standalone-placeholder');
  check('standalone resources object', res && typeof res === 'object' && !Array.isArray(res));
  if (res) {
    for (const [k, v] of Object.entries(M.standalone.resources)) {
      check(`standalone resource ${k}`, res[k] === v, `expected ${v}, actual ${res[k]}`);
    }
    for (const [k, v] of Object.entries(res)) {
      const localSrc = k.startsWith('resources/') && !k.includes('..') && !/^[A-Za-z]:/.test(k) && !k.startsWith('/');
      const safeDest = typeof v === 'string' && !v.includes('..') && !v.startsWith('/') && !/^[A-Za-z]:/.test(v);
      check(`standalone resource repo-local ${k}`, localSrc && safeDest, `dest=${v}`);
      check(`standalone resource no stale dir ${k}`, !/siyuan|^app\//i.test(k));
    }
  }
  M.standalone.inputs.forEach((rel) => check(`standalone input ${rel}`, isFile(rel)));
  const dwf = wfs[M.standalone.workflow] ?? null;
  const twf = read(M.standalone.template);
  check('desktop workflow template in sync', dwf !== null && twf !== null && dwf === twf);
  check('desktop workflow_call', Boolean(dwf?.includes('workflow_call:')));
  check('desktop workflow_dispatch', Boolean(dwf?.includes('workflow_dispatch:')));
  const dn = (dwf ?? '').replaceAll('\\', '/');
  check('embedded Node version', new RegExp(`NODE_EMBED_VERSION:\\s*['"]?${esc(M.embeddedNodeVersion)}`).test(dn));
  hasAll('desktop workflow', dn, [
    'check-release-inputs.mjs', 'runtime-manifest.mjs --check',
    'desktop-output.mjs prepare cloud', 'desktop-output.mjs select cloud',
    'desktop-output.mjs prepare standalone', 'desktop-output.mjs select standalone',
    'tauri build --features cloud-thin', 'api/dist/server.mjs', 'api/dist/schema.sql', 'web/dist',
    'web/index.html', 'cli/wb.mjs', 'plugins/mcp-bridge/wb-mcp.mjs', 'plugins/wb-mcp.mjs',
    'skills/agent-workbench', 'skills/agent-workbench/SKILL.md', 'skills/agent-workbench/scripts/wb.mjs',
    'resources/node.exe', 'embedBootstrapper', 'workbench-cloud-win-x64-portable.exe',
    'workbench-cloud-win-x64-setup.exe', 'workbench-standalone-win-x64-portable.zip',
    'workbench-standalone-win-x64-setup.exe', 'agent-workbench-skill-v3.zip',
  ]);
  for (const [label, text] of [['desktop workflow', dwf], ['desktop template', twf]]) {
    const active = (text ?? '').split(/\r?\n/).map((l) => l.trim().replaceAll('\\', '/')).filter((l) => l && !l.startsWith('#'));
    const copyAt = active.findIndex((l) => /^Copy-Item\b/i.test(l) && /-Path\s+["']?src-tauri\/resources\/\*["']?/i.test(l) && /-Destination\s+["']?\$portableDir\/resources\/?["']?/i.test(l) && /-Recurse\b/i.test(l));
    const verifyAt = active.findIndex((l) => /^node\s+\S*scripts\/runtime-manifest\.mjs\s+--check-portable-dir\s+"\$portableDir"$/i.test(l));
    const zipAt = active.findIndex((l) => /^Compress-Archive\b/i.test(l) && l.includes('"$portableDir/*"'));
    check(`${label} portable resources copy`, copyAt >= 0);
    check(`${label} portable dir check before zip`, copyAt >= 0 && verifyAt > copyAt && zipAt > verifyAt);
  }
  check(
    'standalone tauri flags',
    /tauri\s+build\s+--features\s+standalone-sidecar\s+--config\s+src-tauri\/tauri\.standalone\.conf\.json\s+'--'\s+--no-default-features/.test(dn)
  );
  // Cloud-thin desktop client: no bundled local API/SQLite sidecar
  const cargo = read(M.cloudThin.cargo) ?? '';
  const features = /\[features\]([\s\S]*?)(?=\n\[|$)/.exec(cargo)?.[1] ?? '';
  check('Cargo cloud-thin feature', /^\s*cloud-thin\s*=\s*\[\s*\]\s*$/m.test(features));
  check('Cargo default cloud-thin', /^\s*default\s*=\s*\[[^\]]*["']cloud-thin["']/m.test(features));
  check('sidecar gated to standalone-sidecar', /^#!\[cfg\(feature = "standalone-sidecar"\)\]/.test(read(M.cloudThin.sidecar) ?? ''));
  const cc = json(M.cloudThin.config);
  check('cloud-thin version', cc?.version === M.version, `expected ${M.version}`);
  check('cloud-thin frontendDist', cc?.build?.frontendDist === '../../web/dist');
  check('cloud-thin excludes sidecar resources', !/node\.exe|server\.mjs|schema\.sql|agent-workbench/.test(JSON.stringify(cc?.bundle?.resources ?? {})));
  if (cc && sc) check('desktop editions distinct', cc.productName !== sc.productName && cc.identifier !== sc.identifier);
  const selector = read(M.cloudThin.selector) ?? '';
  check('desktop-output edition selection', /'cloud'/.test(selector) && /'standalone'/.test(selector) && selector.includes('tauri.standalone.conf.json'));
  check('cloud-thin build excludes standalone sidecar', /tauri build --features cloud-thin/.test(dn) && !/tauri build [^\n]*cloud-thin[^\n]*standalone-sidecar/.test(dn));
  // Docker / Compose cloud service
  const dockerfile = read(M.cloudService.dockerfile) ?? '';
  const compose = read(M.cloudService.compose) ?? '';
  hasAll('Dockerfile', dockerfile, [
    'apps/api/dist/server.mjs /app/server.mjs', 'apps/api/dist/schema.sql /app/schema.sql', 'apps/web/dist /app/web',
    'cli/wb.mjs /app/cli/wb.mjs', 'skills/agent-workbench /app/skills/agent-workbench',
    'plugins/mcp-bridge/wb-mcp.mjs /app/plugins/mcp-bridge/wb-mcp.mjs',
    'app/connectors.mjs app/http-adapters.mjs /app/legacy/', 'channels/agent-worker /app/channels/agent-worker',
    'chmod 755 /app/channels/agent-worker/worker.mjs',
  ]);
  for (const line of [
    'ENV WB_SKILLS_DIR=/app/skills/agent-workbench', 'ENV WB_LEGACY_APP_DIR=/app/legacy',
    'ENV WB_DB_PATH=/data/workbench-v3.sqlite', 'ENV WB_STATIC_DIR=/app/web',
    'ENV WB_BACKUP_DIR=/snapshots', 'ENV NEWS_DIR=/news',
  ]) {
    check(`Dockerfile env ${line}`, new RegExp(`^${esc(line)}$`, 'm').test(dockerfile));
  }
  check('Dockerfile healthcheck /health', /HEALTHCHECK[\s\S]*\/health/.test(dockerfile));
  check('Dockerfile CMD server.mjs', /CMD\s+\["node",\s*"\/app\/server\.mjs"\]/.test(dockerfile));
  check('Dockerfile no Python/pip requirement', !/pip install|python3/.test(dockerfile));
  M.cloudService.sources.forEach((rel) => check(`cloud image source ${rel}`, isFile(rel)));
  const apiBuild = String(json('apps/api/package.json')?.scripts?.build ?? '');
  check('API build outputs server.mjs + schema.sql', apiBuild.includes('dist/server.mjs') && apiBuild.includes('src/db/schema.sql'));
  check('web build outputs dist', /vite build/.test(String(json('apps/web/package.json')?.scripts?.build ?? '')));
  check(
    'compose no /app source bind mount',
    !/^\s*-\s+.*:\/app(?:\/[A-Za-z0-9._/-]*)?(?::ro|:rw)?\s*$/m.test(compose) &&
      !/(?:^|\s)\.\.?\/app\s*:\s*\/app/.test(compose)
  );
  hasAll('compose', compose, [
    '../news-feed/feed:/news:ro', '${WB_SYNC_HOST_DIR:-../news-feed/wb-sync}:/run/wb-sync:ro',
    'wb_v3_data:/data', 'wb_v3_snapshots:/snapshots', 'WB_DB_PATH: "/data/workbench-v3.sqlite"',
    'WB_STATIC_DIR: "/app/web"', 'WB_BACKUP_DIR: "/snapshots"', 'NEWS_DIR: "/news"',
    'WB_LEGACY_APP_DIR: "/app/legacy"', 'WB_SYNC_FILE: "/run/wb-sync/sync.json"',
    'WB_NEWS_CACHE_DIR: "/data/news-cache"', 'profiles: ["agent-worker"]',
    '/app/channels/agent-worker/worker.mjs',
  ]);
  check('compose healthcheck /health', /healthcheck:[\s\S]*\/health/.test(compose));
  check('compose no host app/legacy mount', !compose.includes(':/app/legacy:ro'));
  check('compose no SiYuan sync env or config', !/siyuan/i.test(compose));
  const skipped = [];
  // Skip ONLY confirmed missing docker (ENOENT) / missing compose plugin / generic Docker CLI
  // usage; probe timeouts (ETIMEDOUT, signal kill) and other anomalies must hard-fail.
  const version = runDocker(['compose', 'version'], { cwd: root, timeout: 15_000 });
  const versionText = `${version.stdout ?? ''}\n${version.stderr ?? ''}`;
  const errorCode = version.error?.code;
  const dockerUsageOnly = /Usage:\s+docker\b/i.test(versionText) && !/Docker Compose version/i.test(versionText);
  const pluginMissingText = /is not a docker command|unknown command/i.test(versionText);
  let probeState;
  if (version.error && errorCode !== 'ENOENT') probeState = 'fail';
  else if (errorCode === 'ENOENT') probeState = 'skip';
  else if (version.status === null) probeState = 'fail';
  else if (pluginMissingText || dockerUsageOnly) probeState = 'skip';
  else if (version.status !== 0) probeState = 'fail';
  else if (/Docker Compose version/i.test(versionText)) probeState = 'ok';
  else probeState = 'fail';
  if (probeState === 'fail') {
    const rawDetail = version.error?.message || `${version.stderr ?? ''} ${version.stdout ?? ''}` || 'no output';
    check('docker compose version probe', false, `status=${String(version.status)}, detail=${rawDetail.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
  } else if (probeState === 'skip') {
    const rawWhy = version.error?.message ?? `${version.stdout ?? ''} ${version.stderr ?? ''}`;
    const why = rawWhy.replace(/\s+/g, ' ').trim().slice(0, 120);
    const note = `SKIP compose config variant 0-2 expansion (docker / compose plugin unavailable, probe status=${String(version.status)}${why ? `: ${why}` : ''}); static compose checks still enforced.`;
    skipped.push(note);
    console.log(note);
  } else {
    const cf = full(M.cloudService.compose);
    // Windows has no /dev/null; use a real empty temp env file to isolate host .env files.
    const envDir = mkdtempSync(join(tmpdir(), 'wb-manifest-env-'));
    const emptyEnvFile = join(envDir, 'empty.env');
    try {
      writeFileSync(emptyEnvFile, '');
      const variants = [
        { args: [], env: {} },
        { args: [], env: { WB_SYNC_HOST_DIR: '/tmp/fake-sync', SIYUAN_TOKEN: 'x' } },
        { args: ['--profile', 'agent-worker'], env: { SIYUAN_BASE_URL: 'http://127.0.0.1:6806' } },
      ];
      variants.forEach((v, i) => {
        const r = runDocker(['compose', '--env-file', emptyEnvFile, '-f', cf, ...v.args, 'config', '--format', 'json'], { cwd: root, env: { ...process.env, ...v.env }, timeout: 15_000 });
        let cfg = null;
        if (!r.error && r.status === 0 && typeof r.stdout === 'string') {
          try { cfg = JSON.parse(r.stdout); } catch { cfg = null; }
        }
        const detail = (r.stderr || r.error?.message || (r.status !== 0 ? r.stdout : '') || 'docker compose config failed or returned invalid JSON').replace(/\s+/g, ' ').trim().slice(0, 200);
        check(`compose config variant ${i} expands`, cfg !== null, detail);
        const keys = Object.values(cfg?.services ?? {}).flatMap((s) => Object.keys(s?.environment ?? {}));
        check(`compose config variant ${i} has no SIYUAN_* env`, !keys.some((k) => /SIYUAN/i.test(k)));
      });
    } finally {
      rmSync(envDir, { recursive: true, force: true });
    }
  }
  // CI / release entry contracts
  const ciText = wfs['.github/workflows/ci.yml'] ?? '';
  hasAll('ci.yml', ciText, [
    'npm run typecheck', 'npm run test', 'npm run build', 'scripts/check-release-inputs.mjs',
    'scripts/runtime-manifest.mjs --check', 'deploy/compose.v3.example.yaml',
  ]);
  const releaseText = wfs['.github/workflows/release.yml'] ?? '';
  check('release.yml has no missing packager', !releaseText.includes('deploy/build-release-packs.mjs'));
  check('release.yml uses root Dockerfile', /\bfile:\s*Dockerfile\b/.test(releaseText) && !/\bfile:\s*deploy\/Dockerfile\b/.test(releaseText));
  hasAll('release.yml', releaseText, [
    'scripts/check-release-inputs.mjs --strict-release', 'scripts/runtime-manifest.mjs --check',
    'uses: ./.github/workflows/build-desktop-exe.yml', 'GITHUB_REF_NAME', 'package.json', 'npm run build',
  ]);
  return { ok: failures.length === 0, version: M.version, forms: ['standalone', 'cloud-thin', 'cloud-service'], failures, checked, skipped };
}
function parseArgs(argv) {
  let check = false;
  let root = DEFAULT_ROOT;
  let portableDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') check = true;
    else if (arg === '--check-portable-dir' || arg.startsWith('--check-portable-dir=')) {
      const value = arg === '--check-portable-dir' ? argv[i + 1] : arg.slice('--check-portable-dir='.length);
      if (!value || value.startsWith('--')) throw new Error('--check-portable-dir requires a directory path');
      if (arg === '--check-portable-dir') i += 1;
      portableDir = resolve(value);
    } else if (arg === '--root') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--root requires a directory path');
      root = resolve(next);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) throw new Error('--root requires a directory path');
      root = resolve(value);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (check && portableDir) throw new Error('Use either --check or --check-portable-dir, not both');
  return { check, root, portableDir };
}
function main() {
  try {
    const { check, root, portableDir } = parseArgs(process.argv.slice(2));
    if (portableDir) {
      const r = checkPortableDir(portableDir);
      if (!r.ok) {
        console.error(`Portable directory check FAILED (dir=${r.dir}):`);
        for (const failure of r.failures) console.error(`  - ${failure}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Portable directory check PASSED (dir=${r.dir}, checks=${r.checked}).`);
      return;
    }
    if (!check) {
      console.log(JSON.stringify(RUNTIME_MANIFEST, null, 2));
      return;
    }
    const result = checkRuntimeManifest(root);
    if (!result.ok) {
      console.error(`Runtime manifest check FAILED (version=${result.version}, forms=${result.forms.join(',')}):`);
      for (const failure of result.failures) console.error(`  - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Runtime manifest check PASSED (version=${result.version}, forms=${result.forms.join(',')}, checks=${result.checked}).`);
  } catch (error) {
    console.error(`ERROR: ${error?.message || String(error)}`);
    process.exitCode = 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
