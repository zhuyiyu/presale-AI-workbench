import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ACTION_CONTRACTS } from '@workbench/shared';
// @ts-expect-error ESM JS module without d.ts
import * as cliEntry from '../../../cli/wb.mjs';
// @ts-expect-error ESM JS module without d.ts
import * as skillCli from '../../../skills/agent-workbench/scripts/wb.mjs';
// @ts-expect-error ESM JS module without d.ts
import { createBridge, resolveBaseUrl as resolveMcpBaseUrl, startServer as startMcpServer } from '../../../plugins/mcp-bridge/wb-mcp.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_ENTRY_PATH = resolve(REPO_ROOT, 'cli/wb.mjs');
const SKILL_CLI_PATH = resolve(REPO_ROOT, 'skills/agent-workbench/scripts/wb.mjs');
const EXPECTED_VERSION = JSON.parse(
  (await import('node:fs')).readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')
).version as string;

async function runNodeCli(scriptPath: string, args: string[], envExtra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  delete env.WB_URL;
  delete env.WB_TOKEN;
  delete env.WB_RUNTIME_FILE;
  Object.assign(env, envExtra);
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      env,
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    };
  }
}

test('V3.1 W1 CLI Parity Gate: every non-admin personal ACTION_CONTRACT has a first-class CLI mapping', () => {
  const excludedEnterpriseOrAdmin = new Set(['project.share_member']);
  const coverage = cliEntry.CLI_ACTION_COVERAGE as Record<string, string>;
  const missing: string[] = [];

  for (const actionName of Object.keys(ACTION_CONTRACTS)) {
    if (actionName.startsWith('admin.') || excludedEnterpriseOrAdmin.has(actionName)) {
      continue;
    }
    const mapped = coverage[actionName];
    if (!mapped || typeof mapped !== 'string' || !mapped.startsWith('wb ')) {
      missing.push(actionName);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `Missing CLI Parity coverage for ACTION_CONTRACTS: ${missing.join(', ')}`
  );

  // Also ensure coverage map has no stale/unknown action names
  const stale = Object.keys(coverage).filter((k) => !(k in ACTION_CONTRACTS));
  assert.deepEqual(stale, [], `Stale CLI_ACTION_COVERAGE entries not in ACTION_CONTRACTS: ${stale.join(', ')}`);
});

test('V3.2 B5 Single-Source CLI: cli/wb.mjs thin wrapper matches skills/agent-workbench/scripts/wb.mjs exports, outputs, exit codes, and standalone copy', async () => {
  // 1. Named exports match identically
  const cliKeys = Object.keys(cliEntry).sort();
  const skillKeys = Object.keys(skillCli).sort();
  assert.deepEqual(cliKeys, skillKeys, 'cli/wb.mjs must re-export every export of skills/agent-workbench/scripts/wb.mjs');
  for (const key of skillKeys) {
    assert.equal(
      (cliEntry as Record<string, unknown>)[key],
      (skillCli as Record<string, unknown>)[key],
      `Export ${key} must reference the single-source implementation`
    );
  }

  // 2. Subprocess --help output & version match
  const helpWrapper = await runNodeCli(CLI_ENTRY_PATH, ['--help']);
  const helpSource = await runNodeCli(SKILL_CLI_PATH, ['--help']);
  assert.equal(helpWrapper.code, 0);
  assert.equal(helpSource.code, 0);
  assert.equal(helpWrapper.stdout, helpSource.stdout);
  const parsedHelp = JSON.parse(helpWrapper.stdout) as { ok: boolean; version: string };
  assert.equal(parsedHelp.ok, true);
  assert.equal(parsedHelp.version, EXPECTED_VERSION);

  // 3. Error exit code & JSON payload match
  const errWrapper = await runNodeCli(CLI_ENTRY_PATH, ['status', '--token', 'plaintext-denied']);
  const errSource = await runNodeCli(SKILL_CLI_PATH, ['status', '--token', 'plaintext-denied']);
  assert.equal(errWrapper.code, 2);
  assert.equal(errSource.code, 2);
  assert.equal(errWrapper.stderr, errSource.stderr);

  // 4. Canonical Skill CLI runs standalone when copied to an isolated empty directory outside repo
  const isoDir = mkdtempSync(join(tmpdir(), 'wb-cli-standalone-'));
  try {
    const standalonePath = join(isoDir, 'wb.mjs');
    copyFileSync(SKILL_CLI_PATH, standalonePath);
    const isoHelp = await runNodeCli(standalonePath, ['--help']);
    assert.equal(isoHelp.code, 0, isoHelp.stderr);
    assert.equal(isoHelp.stdout, helpSource.stdout);
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }
});

test('V3.2 B5 Discovery & Redirect Hardening: wb.mjs and wb-mcp.mjs allow pure loopback origins only and reject redirects', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-discovery-sec-'));
  try {
    const runtimeFile = join(tmpDir, 'runtime.json');
    const env = { WB_RUNTIME_FILE: runtimeFile };

    // Valid pure loopback origins accepted
    for (const validUrl of [
      'http://127.0.0.1:18097',
      'http://localhost:18097',
      'http://[::1]:18097',
      'http://127.0.0.1:18097/',
    ]) {
      writeFileSync(runtimeFile, JSON.stringify({ baseUrl: validUrl }), 'utf8');
      assert.equal(
        new URL(skillCli.resolveBaseUrl({}, env)).origin,
        new URL(validUrl).origin,
        `CLI should accept loopback origin ${validUrl}`
      );
      assert.equal(
        new URL(resolveMcpBaseUrl('', env)).origin,
        new URL(validUrl).origin,
        `MCP should accept loopback origin ${validUrl}`
      );
    }

    // Invalid / non-loopback / userinfo / path / query / fragment rejected explicitly
    for (const badUrl of [
      'https://evil.example.com',
      'http://10.0.1.10:18097',
      'http://user:pass@127.0.0.1:18097',
      'http://127.0.0.1:18097/api',
      'http://127.0.0.1:18097?x=1',
      'http://127.0.0.1:18097#frag',
      'http://127.0.0.1:18097?',
      'http://127.0.0.1:18097#',
      'https://127.0.0.1:18097',
      'http://127.0.0.1',
      'not-a-url',
    ]) {
      writeFileSync(runtimeFile, JSON.stringify({ baseUrl: badUrl }), 'utf8');
      assert.throws(() => skillCli.resolveBaseUrl({}, env), /runtime\.json/, `CLI must reject ${badUrl}`);
      assert.throws(() => resolveMcpBaseUrl('', env), /runtime\.json/, `MCP must reject ${badUrl}`);
    }

    // Malformed runtime.json throws instead of silently falling back
    writeFileSync(runtimeFile, '{broken-json', 'utf8');
    assert.throws(() => skillCli.resolveBaseUrl({}, env), /runtime\.json/);
    assert.throws(() => resolveMcpBaseUrl('', env), /runtime\.json/);

    // P1-3: Non-ENOENT discovery path error (ENOTDIR via regular file parent) must fail loudly with 0 HTTP requests
    const notDirHome = mkdtempSync(join(tmpdir(), 'wb-discovery-enotdir-'));
    try {
      writeFileSync(join(notDirHome, '.workbench'), 'not-a-directory', 'utf8');
      const notDirEnv = { HOME: notDirHome, USERPROFILE: notDirHome };
      let fetchCalls = 0;
      const countingFetch: typeof fetch = async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      };

      assert.throws(() => skillCli.resolveBaseUrl({}, notDirEnv), /runtime\.json.*ENOTDIR/i);
      assert.throws(() => resolveMcpBaseUrl('', notDirEnv), /runtime\.json.*ENOTDIR/i);

      let cliNotDirErr = '';
      const cliNotDirCode = await skillCli.runCli(['status'], {
        env: notDirEnv,
        stdout: { write: () => {} },
        stderr: { write: (s: string) => (cliNotDirErr += s) },
        fetchImpl: countingFetch,
      });
      assert.equal(cliNotDirCode, skillCli.EXIT.USAGE);
      assert.match(cliNotDirErr, /runtime\.json/i);
      assert.equal(fetchCalls, 0);

      let mcpNotDirErr = '';
      const mcpNotDirCode = await startMcpServer({
        argv: [],
        env: notDirEnv,
        stdout: { write: () => {} },
        stderr: { write: (s: string) => (mcpNotDirErr += s) },
        fetchImpl: countingFetch,
      });
      assert.equal(mcpNotDirCode, 2);
      assert.match(mcpNotDirErr, /runtime\.json/i);
      assert.equal(fetchCalls, 0);
    } finally {
      rmSync(notDirHome, { recursive: true, force: true });
    }

    // Explicit WB_URL still works for remote trusted endpoint, and redirects are rejected
    let seenRedirectMode: RequestRedirect | undefined;
    const redirectFetch: typeof fetch = async (_input, init) => {
      seenRedirectMode = init?.redirect;
      return new Response('', {
        status: 302,
        headers: { Location: 'https://evil.example.com/steal' },
      });
    };

    let cliErr = '';
    const cliCode = await skillCli.runCli(['status'], {
      env: { WB_URL: 'https://trusted.example.com', WB_TOKEN: 'wba_dummy' },
      stdout: { write: () => {} },
      stderr: { write: (s: string) => (cliErr += s) },
      fetchImpl: redirectFetch,
    });
    assert.equal(seenRedirectMode, 'error');
    assert.equal(cliCode, skillCli.EXIT.SERVER);
    assert.match(cliErr, /重定向|redirect/i);

    // MCP bridge also sets redirect: 'error' and rejects 3xx responses
    let mcpRedirectMode: RequestRedirect | undefined;
    const bridge = createBridge({
      baseUrl: 'https://trusted.example.com',
      token: 'wba_dummy',
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        mcpRedirectMode = init?.redirect;
        return new Response('', {
          status: 302,
          headers: { Location: 'https://evil.example.com/steal' },
        });
      },
    });
    const mcpCall = await bridge.callTool('wb_status', {});
    assert.equal(mcpRedirectMode, 'error');
    assert.equal(mcpCall.isError, true);
    assert.match(mcpCall.content[0].text, /redirect/i);

    // MCP --help reports aligned root version & preserved protocolVersion
    let mcpHelpOut = '';
    const mcpHelpCode = await startMcpServer({
      argv: ['--help'],
      stdout: { write: (s: string) => (mcpHelpOut += s) },
      stderr: { write: () => {} },
    });
    assert.equal(mcpHelpCode, 0);
    const mcpHelp = JSON.parse(mcpHelpOut) as { version: string; protocolVersion: string };
    assert.equal(mcpHelp.version, EXPECTED_VERSION);
    assert.equal(mcpHelp.protocolVersion, '2024-11-05');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
