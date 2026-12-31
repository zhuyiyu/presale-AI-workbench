import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRuntimeManifest } from './runtime-manifest.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE_VERSION_OK = { status: 0, stdout: 'Docker Compose version v2.40.3\n', stderr: '' };
const configJson = (environment = { WB_DB_PATH: '/data/workbench-v3.sqlite' }) => ({
  status: 0,
  stdout: JSON.stringify({ services: { 'workbench-v3': { environment } } }),
  stderr: '',
});

function captureLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    return { result: fn(), lines };
  } finally {
    console.log = original;
  }
}

test('manifest compose check skips only when docker binary or compose plugin is missing and prints skip reason', () => {
  const cases = [
    { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync docker ENOENT'), { code: 'ENOENT' }) },
    { status: 1, stdout: '', stderr: "docker: 'compose' is not a docker command.\n\nUsage: docker [OPTIONS] COMMAND [ARG...]" },
    { status: 1, stdout: 'docker: unknown command: docker compose', stderr: '' },
  ];
  for (const versionResult of cases) {
    const calls = [];
    const { result, lines } = captureLogs(() => checkRuntimeManifest(ROOT, {
      run: (args) => {
        calls.push(args);
        assert.deepEqual(args, ['compose', 'version'], 'config must not run when compose plugin is missing');
        return versionResult;
      },
    }));
    assert.equal(result.ok, true, result.failures.join('; '));
    assert.deepEqual(result.failures, []);
    assert.equal(result.skipped.length, 1);
    assert.equal(calls.length, 1);
    assert.match(lines.join('\n'), /SKIP compose config variant 0-2 expansion \(docker \/ compose plugin unavailable/);
    assert.match(lines.join('\n'), /static compose checks still enforced/);
  }
});

test('manifest compose check skips exit-0 Docker CLI shims that do not report Compose (windows-latest regression)', () => {
  const calls = [];
  const { result, lines } = captureLogs(() => checkRuntimeManifest(ROOT, {
    run: (args) => {
      calls.push(args);
      return { status: 0, stdout: 'Usage:  docker [OPTIONS] COMMAND [ARG...]\n\nRun \'docker --help\' for more information\n', stderr: '' };
    },
  }));
  assert.equal(result.ok, true, result.failures.join('; '));
  assert.equal(result.skipped.length, 1);
  assert.deepEqual(calls, [['compose', 'version']]);
  assert.match(lines.join('\n'), /SKIP compose config variant 0-2 expansion/);
});

test('manifest compose check hard-fails on config errors once Compose is available and uses a portable empty --env-file', () => {
  const calls = [];
  const envFiles = [];
  const { result } = captureLogs(() => checkRuntimeManifest(ROOT, {
    run: (args, opts) => {
      calls.push(args);
      if (args[1] === 'version') return COMPOSE_VERSION_OK;
      const envIdx = args.indexOf('--env-file');
      assert.ok(envIdx > 0, '--env-file flag must be passed');
      const envFile = args[envIdx + 1];
      envFiles.push(envFile);
      assert.notEqual(envFile, '/dev/null', 'must not pass POSIX /dev/null on Windows');
      assert.equal(existsSync(envFile), true, 'empty env file must exist during config expansion');
      assert.equal(statSync(envFile).size, 0, 'isolation env file must be empty');
      assert.equal(opts.cwd, ROOT);
      assert.equal(typeof opts.env, 'object');
      return { status: 1, stdout: '', stderr: 'unknown flag: --env-file\nUsage: docker compose' };
    },
  }));
  assert.equal(result.ok, false, 'config failure after successful compose probe must fail manifest check');
  for (let i = 0; i < 3; i += 1) {
    assert.ok(result.failures.some((f) => f.includes(`compose config variant ${i} expands`) && f.includes('unknown flag: --env-file')), `missing hard failure for variant ${i}: ${result.failures.join('; ')}`);
  }
  assert.equal(result.skipped.length, 0, 'config errors must never be reported as skipped');
  assert.equal(calls.length, 4, 'probe + all 3 variants must run');
  assert.ok(calls.slice(1).every((args) => args.includes('-f')));
  assert.equal(calls[1].includes('--profile'), false);
  assert.ok(calls[3].includes('--profile') && calls[3].includes('agent-worker'));
  for (const envFile of new Set(envFiles)) {
    assert.equal(existsSync(dirname(envFile)), false, 'temp env dir must be cleaned up afterwards');
  }
});

test('manifest compose check hard-fails on invalid JSON or SIYUAN_* leakage when Compose is available', () => {
  const badJson = captureLogs(() => checkRuntimeManifest(ROOT, {
    run: (args) => (args[1] === 'version' ? COMPOSE_VERSION_OK : { status: 0, stdout: 'not json', stderr: '' }),
  })).result;
  assert.equal(badJson.ok, false);
  assert.equal(badJson.skipped.length, 0);
  assert.ok(badJson.failures.some((f) => f.includes('compose config variant 0 expands')));

  const leaked = captureLogs(() => checkRuntimeManifest(ROOT, {
    run: (args, opts) => {
      if (args[1] === 'version') return COMPOSE_VERSION_OK;
      const extra = opts.env.SIYUAN_TOKEN ? { SIYUAN_TOKEN: opts.env.SIYUAN_TOKEN } : {};
      return configJson({ WB_DB_PATH: '/data/workbench-v3.sqlite', ...extra });
    },
  })).result;
  assert.equal(leaked.ok, false);
  assert.ok(leaked.failures.some((f) => f.includes('compose config variant 1 has no SIYUAN_* env')));
});

test('manifest compose check passes when Compose expands all three variants cleanly', () => {
  const skippedRun = captureLogs(() => checkRuntimeManifest(ROOT, {
    run: () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT') }),
  })).result;
  const seen = [];
  const available = captureLogs(() => checkRuntimeManifest(ROOT, {
    run: (args, opts) => {
      if (args[1] === 'version') return COMPOSE_VERSION_OK;
      seen.push({ args, syncDir: opts.env.WB_SYNC_HOST_DIR });
      return configJson();
    },
  })).result;
  assert.equal(available.ok, true, available.failures.join('; '));
  assert.deepEqual(available.failures, []);
  assert.equal(available.skipped.length, 0);
  assert.equal(available.checked - skippedRun.checked, 6, '6 compose expansion/env checks must run when compose is present');
  assert.equal(seen.length, 3);
  assert.equal(seen[1].syncDir, '/tmp/fake-sync');
  assert.ok(seen[2].args.includes('agent-worker'));
});

test('manifest --check CLI exits 0 and prints skip explanation when docker is absent from PATH', () => {
  const emptyPathDir = mkdtempSync(join(tmpdir(), 'wb-no-docker-path-'));
  try {
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/runtime-manifest.mjs'), '--check'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, PATH: emptyPathDir },
      timeout: 30_000,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /SKIP compose config variant 0-2 expansion/);
    assert.match(r.stdout, /Runtime manifest check PASSED/);
  } finally {
    rmSync(emptyPathDir, { recursive: true, force: true });
  }
});

test('manifest --check CLI passes against real repository with host docker environment', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/runtime-manifest.mjs'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /Runtime manifest check PASSED \(version=0\.4\.5/);
});

test('manifest compose version probe hard-fails on timeout, signal kill, or other anomalies instead of skipping', () => {
  const anomalies = [
    { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' }) },
    { status: null, stdout: 'Usage:  docker [OPTIONS] COMMAND [ARG...]', stderr: '', error: Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' }) },
    { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: undefined },
    { status: 2, stdout: '', stderr: 'panic: compose plugin crashed' },
    { status: 1, stdout: '', stderr: 'permission denied while executing compose plugin' },
    { status: 0, stdout: '', stderr: '' },
  ];
  for (const versionResult of anomalies) {
    const calls = [];
    const { result, lines } = captureLogs(() => checkRuntimeManifest(ROOT, {
      run: (args) => {
        calls.push(args);
        assert.deepEqual(args, ['compose', 'version'], 'config must not run when probe fails abnormally');
        return versionResult;
      },
    }));
    assert.equal(result.ok, false, `probe anomaly must fail manifest check: ${JSON.stringify(versionResult)}`);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.failures.length, 1, result.failures.join('; '));
    assert.match(result.failures[0], /^docker compose version probe: status=/);
    assert.equal(calls.length, 1);
    assert.ok(!lines.some((l) => l.includes('SKIP compose')), 'timeout/anomaly must not print SKIP');
  }
});
