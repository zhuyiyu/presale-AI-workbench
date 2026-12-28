import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('R3 deploy: Dockerfile worker entry, compose profile isolation, and empty-env expansion', (t) => {
  const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY --chown=1000:1000 channels\/agent-worker \/app\/channels\/agent-worker/);
  assert.match(dockerfile, /chmod 755 \/app\/channels\/agent-worker\/worker\.mjs/);
  const envExample = readFileSync(join(ROOT, '.env.example'), 'utf8');
  for (const key of ['WB_MODEL_BASE_URL', 'WB_MODEL_KEY', 'WB_MODEL=', 'WB_AGENT_KEY', 'WB_AGENT_RELAY_BASE_URL']) {
    assert.ok(envExample.includes(key), `.env.example missing ${key}`);
  }
  const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip('docker compose CLI unavailable');
    return;
  }
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir() };
  const cfg = JSON.parse(
    execFileSync(
      'docker',
      ['compose', '-f', join(ROOT, 'deploy/compose.v3.example.yaml'), '--profile', 'agent-worker', 'config', '--format', 'json'],
      { cwd: ROOT, encoding: 'utf8', env }
    )
  ) as {
    services: Record<
      string,
      {
        profiles?: string[];
        command?: string[] | string;
        environment: Record<string, string>;
        ports?: unknown[];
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
  assert.equal('WB_MODEL_KEY' in server.environment, false);
  for (const key of ['WB_RELAY_BASE_URL', 'WB_AGENT_KEY', 'WB_MODEL_BASE_URL', 'WB_MODEL_KEY', 'WB_MODEL', 'WB_LEARNING_MODEL']) {
    assert.ok(key in worker.environment, `worker environment missing ${key}`);
  }
  assert.equal(worker.environment.WB_RELAY_BASE_URL, 'http://workbench-v3:8080/api/relay');
  assert.equal(server.environment.WB_RELAY_AGENT_TOKEN, '');
  const defaultCfg = JSON.parse(
    execFileSync('docker', ['compose', '-f', join(ROOT, 'deploy/compose.v3.example.yaml'), 'config', '--format', 'json'], {
      cwd: ROOT,
      encoding: 'utf8',
      env,
    })
  ) as { services: Record<string, unknown> };
  assert.ok(defaultCfg.services['workbench-v3']);
  assert.equal('agent-worker' in defaultCfg.services, false);
});
