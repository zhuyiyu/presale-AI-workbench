import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const COMPOSE_EXAMPLE = join(REPO_ROOT, 'deploy/compose.v3.example.yaml');

export interface ComposeRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error | undefined;
}

export interface ComposeRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
}

export type ComposeRunner = (args: string[], options: ComposeRunOptions) => ComposeRunResult;

const spawnDockerRunner: ComposeRunner = (args, options) => {
  const result = spawnSync('docker', args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout,
    encoding: 'utf8',
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
};

export function composeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? tmpdir(),
    ...extra,
  };
}

/**
 * Returns compose config JSON, or null only when docker / the compose plugin is
 * unavailable. Once `docker compose version` confirms Compose is usable, any
 * `config` failure throws so real configuration regressions cannot be skipped.
 */
export function dockerComposeConfig(
  args: string[] = [],
  env: NodeJS.ProcessEnv = composeEnv(),
  run: ComposeRunner = spawnDockerRunner
): string | null {
  const version = run(['compose', 'version'], { cwd: REPO_ROOT, env, timeout: 15_000 });
  const versionText = `${version.stdout}\n${version.stderr}`;
  if (version.error || version.status !== 0) return null;
  // Some runners ship a Docker CLI shim where `docker compose version` exits 0
  // with generic Docker usage instead of actually running the Compose plugin.
  if (
    !/Docker Compose version/i.test(versionText) ||
    /is not a docker command|unknown command/i.test(versionText)
  ) {
    return null;
  }

  const config = run(
    ['compose', '-f', COMPOSE_EXAMPLE, ...args, 'config', '--format', 'json'],
    { cwd: REPO_ROOT, env, timeout: 15_000 }
  );
  if (config.error || config.status !== 0) {
    const detail = (config.stderr || config.stdout || config.error?.message || '').slice(0, 500);
    throw new Error(
      `docker compose config failed (status=${String(config.status)}): ${detail}`
    );
  }
  return config.stdout;
}
