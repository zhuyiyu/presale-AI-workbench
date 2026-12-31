import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPOSE_EXAMPLE, composeEnv, dockerComposeConfig, type ComposeRunner } from './docker-compose-helper.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('docker compose config probe returns null instead of false-positive when docker is unavailable', () => {
  const env = composeEnv({ PATH: join(tmpdir(), 'wb-missing-docker-bin') });
  assert.equal(dockerComposeConfig([], env), null);
});

test('docker compose probe skips only when docker binary or compose plugin is unavailable', () => {
  const calls: string[][] = [];
  const pluginMissing: ComposeRunner = (args) => {
    calls.push(args);
    if (args[1] === 'version') {
      return { status: 1, stdout: '', stderr: "docker: 'compose' is not a docker command." };
    }
    throw new Error('config must not run when compose plugin is missing');
  };
  assert.equal(dockerComposeConfig([], composeEnv(), pluginMissing), null);
  assert.deepEqual(calls, [['compose', 'version']]);

  const binaryMissing: ComposeRunner = () => ({
    status: null,
    stdout: '',
    stderr: '',
    error: new Error('spawnSync docker ENOENT'),
  });
  assert.equal(dockerComposeConfig([], composeEnv(), binaryMissing), null);

  const nonComposeShim: ComposeRunner = () => ({
    status: 0,
    stdout: 'Usage:  docker [OPTIONS] COMMAND [ARG...]',
    stderr: '',
  });
  assert.equal(dockerComposeConfig([], composeEnv(), nonComposeShim), null);
});

test('docker compose probe hard-fails on config errors once compose plugin is available', () => {
  const calls: string[][] = [];
  const configBroken: ComposeRunner = (args) => {
    calls.push(args);
    if (args[1] === 'version') {
      return { status: 0, stdout: 'Docker Compose version v2.40.3', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: "unknown shorthand flag: 'f' in -f" };
  };
  assert.throws(
    () => dockerComposeConfig([], composeEnv(), configBroken),
    /docker compose config failed.*unknown shorthand flag/s
  );
  assert.equal(calls.length, 2);
});

test('R3 deploy: Dockerfile worker entry, compose profile isolation, and empty-env expansion', (t) => {
  const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY --chown=1000:1000 channels\/agent-worker \/app\/channels\/agent-worker/);
  assert.match(dockerfile, /chmod 755 \/app\/channels\/agent-worker\/worker\.mjs/);
  const envExample = readFileSync(join(ROOT, '.env.example'), 'utf8');
  for (const key of ['WB_MODEL_BASE_URL', 'WB_MODEL_KEY', 'WB_MODEL=', 'WB_AGENT_KEY', 'WB_AGENT_RELAY_BASE_URL']) {
    assert.ok(envExample.includes(key), `.env.example missing ${key}`);
  }
  if (dockerComposeConfig(['--profile', 'agent-worker']) === null || dockerComposeConfig() === null) {
    t.skip('docker compose CLI unavailable');
    return;
  }
  const env = composeEnv();
  const cfg = JSON.parse(
    execFileSync(
      'docker',
      ['compose', '-f', COMPOSE_EXAMPLE, '--profile', 'agent-worker', 'config', '--format', 'json'],
      { cwd: ROOT, encoding: 'utf8', env }
    )
  ) as {
    services: Record<
      string,
      {
        profiles?: string[];
        command?: string[] | string;
        environment: Record<string, string>;
        ports?: Array<{
          mode?: string;
          host_ip?: string;
          target?: number;
          published?: string;
          protocol?: string;
        }>;
        depends_on?: Record<string, { condition?: string; required?: boolean }>;
        healthcheck?: {
          test?: string[];
          interval?: string;
          timeout?: string;
          retries?: number;
          start_period?: string;
        };
      }
    >;
  };
  const server = cfg.services['workbench-v3'];
  const worker = cfg.services['agent-worker'];
  assert.ok(server && worker);
  assert.deepEqual(worker.profiles, ['agent-worker']);
  const cmd = Array.isArray(worker.command) ? worker.command.join(' ') : String(worker.command ?? '');
  assert.ok(cmd.includes('/app/channels/agent-worker/worker.mjs'));
  assert.equal(worker.ports?.length ?? 0, 0);
  assert.equal(worker.depends_on?.['workbench-v3']?.condition, 'service_healthy');
  assert.equal('WB_MODEL_KEY' in server.environment, false);
  for (const key of [
    'WB_RELAY_BASE_URL',
    'WB_AGENT_KEY',
    'WB_MODEL_BASE_URL',
    'WB_MODEL_KEY',
    'WB_MODEL',
    'WB_LEARNING_MODEL',
    'WB_AGENT_RELAY_TIMEOUT_MS',
    'WB_AGENT_BACKOFF_BASE_MS',
    'WB_AGENT_BACKOFF_MAX_MS',
    'WB_AGENT_HEALTH_FILE',
  ]) {
    assert.ok(key in worker.environment, `worker environment missing ${key}`);
  }
  assert.equal(worker.environment.WB_RELAY_BASE_URL, 'http://workbench-v3:8080/api/relay');
  assert.match(worker.environment.WB_AGENT_HEALTH_FILE ?? '', /^\/tmp\//);
  assert.equal(server.environment.WB_RELAY_AGENT_TOKEN, '');
  const serverHealth = server.healthcheck?.test ?? [];
  assert.ok(serverHealth.join(' ').includes('/health'), 'server healthcheck must remain /health');
  const workerHealth = worker.healthcheck?.test ?? [];
  assert.equal(workerHealth[0], 'CMD');
  assert.equal(workerHealth[1], 'node');
  assert.equal(workerHealth[2], '-e');
  const healthScript = workerHealth[3] ?? '';
  assert.ok(healthScript.includes('WB_AGENT_HEALTH_FILE'));
  assert.ok(healthScript.includes('WB_AGENT_CATALOG_INTERVAL_MS'));
  assert.ok(healthScript.includes('WB_AGENT_RELAY_TIMEOUT_MS'));
  assert.ok(healthScript.includes('WB_AGENT_BACKOFF_MAX_MS'));
  assert.equal(healthScript.includes('/health'), false);
  assert.equal(healthScript.includes('WB_MODEL_KEY'), false);
  assert.equal(healthScript.includes('WB_AGENT_KEY'), false);
  assert.ok(worker.healthcheck?.interval);
  assert.ok(worker.healthcheck?.timeout);
  assert.ok(worker.healthcheck?.start_period);
  assert.ok((worker.healthcheck?.retries ?? 0) >= 1);
  assert.ok(
    (server.ports ?? []).some(
      (port) => port.host_ip === '127.0.0.1' && port.target === 8080 && port.published === '18088'
    ),
    'default server host mapping 18088:8080 must remain'
  );
  const defaultCfg = JSON.parse(
    execFileSync('docker', ['compose', '-f', COMPOSE_EXAMPLE, 'config', '--format', 'json'], {
      cwd: ROOT,
      encoding: 'utf8',
      env,
    })
  ) as {
    services: Record<
      string,
      {
        healthcheck?: { test?: string[] };
        ports?: Array<{ host_ip?: string; target?: number; published?: string }>;
      }
    >;
  };
  assert.deepEqual(Object.keys(defaultCfg.services), ['workbench-v3']);
  assert.ok((defaultCfg.services['workbench-v3']?.healthcheck?.test ?? []).join(' ').includes('/health'));
  assert.ok(
    (defaultCfg.services['workbench-v3']?.ports ?? []).some(
      (port) => port.host_ip === '127.0.0.1' && port.target === 8080 && port.published === '18088'
    )
  );

  const independentCfg = JSON.parse(
    execFileSync(
      'docker',
      ['compose', '-f', COMPOSE_EXAMPLE, '--profile', 'agent-worker', 'config', '--format', 'json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...env,
          WB_RELAY_PORT: '8081',
          WB_AGENT_RELAY_BASE_URL: 'http://workbench-v3:8081',
          WB_AGENT_CATALOG_INTERVAL_MS: '1000',
          WB_AGENT_RELAY_TIMEOUT_MS: '1000',
          WB_AGENT_BACKOFF_MAX_MS: '1000',
        },
      }
    )
  ) as {
    services: Record<
      string,
      {
        environment: Record<string, string>;
        ports?: Array<{ host_ip?: string; target?: number; published?: string }>;
      }
    >;
  };
  const independentServer = independentCfg.services['workbench-v3'];
  const independentWorker = independentCfg.services['agent-worker'];
  assert.ok(independentServer && independentWorker);
  assert.equal(independentServer.environment.WB_RELAY_PORT, '8081');
  assert.equal(independentWorker.environment.WB_RELAY_BASE_URL, 'http://workbench-v3:8081');
  assert.ok(
    (independentServer.ports ?? []).some(
      (port) => port.host_ip === '127.0.0.1' && port.target === 8080 && port.published === '18088'
    ),
    'independent relay listener must preserve 18088:8080 host mapping'
  );

  const healthDir = mkdtempSync(join(tmpdir(), 'wb-agent-healthcheck-'));
  try {
    const healthFile = join(healthDir, 'health');
    const healthEnv = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? tmpdir(),
      WB_AGENT_HEALTH_FILE: healthFile,
      WB_AGENT_CATALOG_INTERVAL_MS: '1000',
      WB_AGENT_RELAY_TIMEOUT_MS: '1000',
      WB_AGENT_BACKOFF_MAX_MS: '1000',
    };
    const runHealth = () => spawnSync(process.execPath, ['-e', healthScript], {
      cwd: ROOT,
      encoding: 'utf8',
      env: healthEnv,
    });
    assert.equal(runHealth().status, 1, 'missing health file must fail');
    writeFileSync(healthFile, String(Date.now()));
    assert.equal(runHealth().status, 0, 'fresh health timestamp must pass');
    writeFileSync(healthFile, String(Date.now() - 4000));
    assert.equal(runHealth().status, 0, 'timestamp within interval/request/backoff tolerance must pass');
    writeFileSync(healthFile, String(Date.now() - 20_000));
    assert.equal(runHealth().status, 1, 'stale health timestamp must fail');
    writeFileSync(healthFile, 'not-a-number');
    assert.equal(runHealth().status, 1, 'invalid health timestamp must fail');
  } finally {
    rmSync(healthDir, { recursive: true, force: true });
  }

  const readme = readFileSync(join(ROOT, 'channels/agent-worker/README.md'), 'utf8');
  assert.match(readme, /WB_LEARNING_MODEL/);
  assert.match(readme, /npm run build/);
  assert.match(readme, /health/i);
});
