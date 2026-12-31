import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const COMPOSE_EXAMPLE = join(REPO_ROOT, 'deploy/compose.v3.example.yaml');

export function composeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? tmpdir(),
    ...extra,
  };
}

/**
 * Probes Docker Compose by running the exact config command the tests need.
 * `docker compose version` can exit 0 on runners where the compose plugin is
 * missing or unusable (e.g. Windows), which made tests fail later with
 * "unknown shorthand flag: 'f' in -f" instead of skipping.
 */
export function dockerComposeConfig(
  args: string[] = [],
  env: NodeJS.ProcessEnv = composeEnv()
): string | null {
  const result = spawnSync(
    'docker',
    ['compose', '-f', COMPOSE_EXAMPLE, ...args, 'config', '--format', 'json'],
    { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 15_000 }
  );
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}
