/**
 * Shared QA runtime helpers: isolated temp dirs, loopback ports, clean env,
 * and local Playwright Chromium discovery. No personal paths, host cache scans,
 * or external services.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

export function resolvePlaywright() {
  return require('playwright');
}

export function resolveChromiumExecutable() {
  const explicit = (
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
    ''
  ).trim();
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new Error(
        '显式指定的 Chromium 可执行文件不存在（请检查 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH）'
      );
    }
    return explicit;
  }
  try {
    const { chromium } = resolvePlaywright();
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch {
    // Fall through to the fast explicit error below.
  }
  throw new Error(
    '未找到项目锁定的 Playwright Chromium；请安装对应浏览器或显式设置 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'
  );
}

export async function launchChromium(options = {}) {
  const { chromium } = resolvePlaywright();
  const executablePath = resolveChromiumExecutable();
  return chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    ...options,
    // Always launch the browser with a clean, isolated environment; caller-provided env is
    // still sanitized and can never override HOME/TMPDIR or re-inject NODE_OPTIONS.
    env: buildCleanEnv(options.env ?? {}),
  });
}

export function makeTempDir(prefix = 'wb-qa-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeTempDir(dir) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort cleanup
  }
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('failed to allocate loopback port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

let isolatedRuntimeRoot = null;

function ensureIsolatedRuntimeRoot() {
  if (isolatedRuntimeRoot) return isolatedRuntimeRoot;
  const root = mkdtempSync(join(tmpdir(), 'wb-qa-isolated-'));
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  isolatedRuntimeRoot = { root, home, tmp };
  process.once('exit', () => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  });
  return isolatedRuntimeRoot;
}

// Only non-identifying runtime essentials are inherited from the parent process.
// HOME/USERPROFILE/TMPDIR are redirected to an isolated runtime root below.
// NODE_OPTIONS and other parent-injected behavior flags are deliberately stripped.
const SAFE_ENV_KEYS = [
  'PATH',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'LANG',
  'LC_ALL',
];

const POLLUTED_ENV_KEYS = [
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PLAYWRIGHT_BROWSERS_PATH',
  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD',
];

/**
 * Builds a clean environment for child processes: runtime essentials, isolated HOME/TMPDIR,
 * and explicit overrides only. Isolation variables and pollution stripping are applied in
 * the FINAL step so caller-provided env can never re-expose the host HOME/TMPDIR or
 * NODE_OPTIONS.
 */
export function buildCleanEnv(extra = {}) {
  const isolated = ensureIsolatedRuntimeRoot();
  const env = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || value === null) delete env[key];
    else env[key] = String(value);
  }
  // Forced final step: isolation variables are non-overridable.
  env.HOME = isolated.home;
  env.USERPROFILE = isolated.home;
  env.TMPDIR = isolated.tmp;
  env.TMP = isolated.tmp;
  env.TEMP = isolated.tmp;
  for (const key of POLLUTED_ENV_KEYS) delete env[key];
  return env;
}

export function artifactDir(baseDir, name) {
  const dir = join(baseDir, name);
  if (!existsSync(dir)) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('node:fs').mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export async function stopProcess(proc, timeoutMs = 2500) {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((resolveExit) => proc.once('exit', resolveExit));
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  const timeout = new Promise((resolveTimeout) => setTimeout(resolveTimeout, timeoutMs));
  const raced = await Promise.race([exited, timeout]);
  if (raced !== 'timeout' && proc.exitCode !== null) return;
  try {
    proc.kill('SIGKILL');
  } catch {
    // ignore
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
}
