import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { createApiApp } from '../src/app.js';
import {
  LocalAgentBridge,
  buildSpawnArgsForInvocation,
  normalizeLocalAgentConfig,
  resolveCliInvocation,
} from '../src/ai/local-agent-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

type SseParsedEvent = { event: string; data: string; id?: string };
type SseClientStatus = 'connecting' | 'connected' | 'offline';
interface SseClientModule {
  parseSseBuffer: (buffer: string, onEvent: (ev: SseParsedEvent) => void) => string;
  createAuthSseClient: (options: {
    url: string;
    getHeaders?: () => Record<string, string>;
    credentials?: RequestCredentials;
    onEvent: (ev: SseParsedEvent) => void;
    onStatusChange?: (status: SseClientStatus) => void;
    baseDelayMs?: number;
    maxDelayMs?: number;
    fetchImpl?: typeof fetch;
  }) => { close: () => void };
}

const execFileAsync = promisify(execFile);

const V3_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI_PATH = join(V3_ROOT, 'cli/wb.mjs');
const SKILL_CLI_PATH = join(V3_ROOT, 'skills/agent-workbench/scripts/wb.mjs');
const SKILL_MD_PATH = join(V3_ROOT, 'skills/agent-workbench/SKILL.md');
const MCP_PATH = join(V3_ROOT, 'plugins/mcp-bridge/wb-mcp.mjs');
const CLI_FIXTURE = fileURLToPath(new URL('./fixtures/cli-fixture.mjs', import.meta.url));

async function startTempApiServer(options: { allowDirectWrite?: boolean } = {}) {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, {
    username: 'admin',
    password: 'test-password-123',
    role: 'super_admin',
  });
  const token = createUserApiToken(db, {
    userId: sa.id,
    name: 'agent-plugin-test',
    scopes: ['full'],
    allowDirectWrite: Boolean(options.allowDirectWrite),
  });
  const { app, actionEngine, relayBridge } = createApiApp({ db, edition: 'personal' });

  const server = await new Promise<ReturnType<typeof serve>>((resolveServer) => {
    const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => {
      resolveServer(s);
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    db,
    sa,
    token,
    app,
    actionEngine,
    relayBridge,
    baseUrl,
    async close() {
      relayBridge.close();
      await new Promise<void>((res) => server.close(() => res()));
      db.close();
    },
  };
}

async function runCli(
  args: string[],
  envExtra: Record<string, string | undefined> = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  delete env.WB_URL;
  delete env.WB_TOKEN;
  delete env.WB_RUNTIME_FILE;
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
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

test('Offline Agent Plugins: single-source wb.mjs wrapper parity, runtime.json auto-discovery, schema/events/inbox/undo commands', async () => {
  const cliMod = (await import(pathToFileURL(CLI_PATH).href)) as Record<string, unknown>;
  const skillMod = (await import(pathToFileURL(SKILL_CLI_PATH).href)) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(cliMod).sort(),
    Object.keys(skillMod).sort(),
    'cli/wb.mjs must re-export every named export from skills/agent-workbench/scripts/wb.mjs'
  );
  assert.equal(cliMod.runCli, skillMod.runCli);

  // Plaintext --token flag must be rejected with exit code 2
  const badFlag = await runCli(['status', '--token', 'wba_should_fail']);
  assert.equal(badFlag.code, 2);

  const srv = await startTempApiServer({ allowDirectWrite: true });
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-cli-runtime-'));
  const runtimePath = join(tmpDir, 'runtime.json');
  writeFileSync(
    runtimePath,
    JSON.stringify({
      baseUrl: srv.baseUrl,
      port: Number(new URL(srv.baseUrl).port),
      pid: process.pid,
      edition: 'personal',
      startedAt: new Date().toISOString(),
    }),
    'utf8'
  );

  try {
    const env = {
      WB_TOKEN: srv.token.plainToken,
      WB_RUNTIME_FILE: runtimePath,
    };

    // 1. schema via runtime.json auto-discovery (NO WB_URL or --url!)
    const schemaRes = await runCli(['schema'], env);
    assert.equal(schemaRes.code, 0, schemaRes.stderr);
    const schemaJson = JSON.parse(schemaRes.stdout) as { ok: boolean; actions: unknown[] };
    assert.equal(schemaJson.ok, true);
    assert.ok(Array.isArray(schemaJson.actions) && schemaJson.actions.length >= 20);

    // 2. propose -> inbox -> events
    const proposeRes = await runCli(
      ['propose', '--action', 'task.create', '--summary', 'CLI 建议测试', '--file', '-'],
      env
    );
    // Use apply/propose with temp payload file for deterministic non-interactive test
    assert.ok(proposeRes.code === 0 || proposeRes.code === 2);

    const payloadPath = join(tmpDir, 'task-payload.json');
    writeFileSync(
      payloadPath,
      JSON.stringify({ title: '通过 runtime.json 创建的 CLI 任务', priority: '高' }),
      'utf8'
    );
    const proposeFileRes = await runCli(
      [
        'propose',
        '--action',
        'task.create',
        '--summary',
        'CLI 建议测试',
        '--file',
        payloadPath,
      ],
      env
    );
    assert.equal(proposeFileRes.code, 0, proposeFileRes.stderr);

    const inboxRes = await runCli(['inbox'], env);
    assert.equal(inboxRes.code, 0, inboxRes.stderr);
    const inboxJson = JSON.parse(inboxRes.stdout) as {
      ok: boolean;
      items: Array<{ summary_zh?: string; summaryZh?: string }>;
    };
    assert.equal(inboxJson.ok, true);
    assert.ok(inboxJson.items.some((i) => (i.summary_zh ?? i.summaryZh) === 'CLI 建议测试'));

    const eventsRes = await runCli(['events', '--from', '2026-01-01', '--to', '2026-12-31'], env);
    assert.equal(eventsRes.code, 0, eventsRes.stderr);
    const eventsJson = JSON.parse(eventsRes.stdout) as { ok: boolean; events: unknown[] };
    assert.equal(eventsJson.ok, true);
    assert.ok(Array.isArray(eventsJson.events));

    // 3. apply (direct write enabled on token) -> verify batchId -> undo -> task reverted!
    const applyRes = await runCli(
      ['apply', '--action', 'task.create', '--file', payloadPath],
      env
    );
    assert.equal(applyRes.code, 0, applyRes.stderr);
    const applyJson = JSON.parse(applyRes.stdout) as {
      ok: boolean;
      batchId?: string;
      data?: { task?: { id: string } };
    };
    assert.equal(applyJson.ok, true);
    assert.ok(applyJson.batchId);
    const createdTaskId = applyJson.data?.task?.id;
    assert.ok(createdTaskId);

    const undoRes = await runCli(['undo', '--batch-id', applyJson.batchId!], env);
    assert.equal(undoRes.code, 0, undoRes.stderr);
    const undoJson = JSON.parse(undoRes.stdout) as { ok: boolean };
    assert.equal(undoJson.ok, true);

    const tasksAfterUndo = await runCli(['tasks', '--status', 'open'], env);
    assert.equal(tasksAfterUndo.code, 0);
    const tasksJson = JSON.parse(tasksAfterUndo.stdout) as { tasks: Array<{ id: string }> };
    assert.equal(
      tasksJson.tasks.some((t) => t.id === createdTaskId),
      false,
      'undo command must revert created task'
    );

    // Repeating undo on already-undone batch must return exit code 4 (conflict)
    const undoAgain = await runCli(['undo', '--batch-id', applyJson.batchId!], env);
    assert.equal(undoAgain.code, 4);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await srv.close();
  }
});

test('Offline Agent Plugins: wb-mcp.mjs stdio JSON-RPC initialize, tools/list, tools/call (B1 403 block & wb_propose)', async () => {
  // Start server with allowDirectWrite = false so B1 write gate MUST reject wb_apply!
  const srv = await startTempApiServer({ allowDirectWrite: false });
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-mcp-runtime-'));
  const runtimePath = join(tmpDir, 'runtime.json');
  writeFileSync(
    runtimePath,
    JSON.stringify({
      baseUrl: srv.baseUrl,
      port: Number(new URL(srv.baseUrl).port),
      pid: process.pid,
      edition: 'personal',
      startedAt: new Date().toISOString(),
    }),
    'utf8'
  );

  const child = spawn(process.execPath, [MCP_PATH], {
    env: {
      ...process.env,
      WB_TOKEN: srv.token.plainToken,
      WB_RUNTIME_FILE: runtimePath,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8');
    let nl = stdoutBuf.indexOf('\n');
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const id = parsed.id as number | undefined;
        if (id !== undefined && pending.has(id)) {
          const resolver = pending.get(id)!;
          pending.delete(id);
          resolver(parsed);
        }
      }
      nl = stdoutBuf.indexOf('\n');
    }
  });

  const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectRpc(new Error(`MCP RPC ${method} timed out`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveRpc(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const initRes = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    const initResult = initRes.result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(initResult.protocolVersion, '2024-11-05');
    assert.equal(initResult.serverInfo.name, 'personal-workbench-mcp');

    const listRes = await rpc(2, 'tools/list');
    const tools = (listRes.result as { tools: Array<{ name: string }> }).tools;
    const names = tools.map((t) => t.name);
    for (const reqTool of [
      'wb_status',
      'wb_today',
      'wb_projects',
      'wb_tasks',
      'wb_events',
      'wb_inbox',
      'wb_propose',
      'wb_apply',
      'wb_undo',
      'wb_schema',
    ]) {
      assert.ok(names.includes(reqTool), `missing MCP tool ${reqTool}`);
    }

    // Read-only status via runtime.json auto-discovery
    const statusRes = await rpc(3, 'tools/call', { name: 'wb_status', arguments: {} });
    const statusBody = statusRes.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(statusBody.isError, false);
    const statusPayload = JSON.parse(statusBody.content[0]!.text) as { ok: boolean; directWriteEnabled: boolean };
    assert.equal(statusPayload.ok, true);
    assert.equal(statusPayload.directWriteEnabled, false);

    // B1 gate: wb_apply MUST fail with 403 direct_write_disabled when direct write is OFF
    const applyRes = await rpc(4, 'tools/call', {
      name: 'wb_apply',
      arguments: {
        action: 'task.create',
        payload: { title: 'MCP 直写拦截测试' },
      },
    });
    const applyBody = applyRes.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(applyBody.isError, true);
    const applyErr = JSON.parse(applyBody.content[0]!.text) as { status: number; code: string };
    assert.equal(applyErr.status, 403);
    assert.equal(applyErr.code, 'direct_write_disabled');

    // wb_propose MUST succeed even when direct write is OFF
    const proposeRes = await rpc(5, 'tools/call', {
      name: 'wb_propose',
      arguments: {
        action: 'task.create',
        summary: 'MCP 提交的建议任务',
        payload: { title: 'MCP 建议待办', priority: '高' },
      },
    });
    const proposeBody = proposeRes.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(proposeBody.isError, false);
    const proposePayload = JSON.parse(proposeBody.content[0]!.text) as { ok: boolean };
    assert.equal(proposePayload.ok, true);
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    rmSync(tmpDir, { recursive: true, force: true });
    await srv.close();
  }
});

test('Offline Agent Plugins: local-agent-bridge cli_opencode (--model, stdin, zero shell injection) & Windows .cmd resolution', async () => {
  // 1. Unit test Windows .cmd/.bat resolution (simulated win32 on Linux host!)
  const winCmdResolved = resolveCliInvocation({
    mode: 'cli_opencode',
    cliBin: 'opencode',
    model: 'acme/chat-pro',
    prompt: '请分析 & calc.exe | whoami',
    platform: 'win32',
    pathEnv: 'C:\\Users\\demo\\AppData\\Roaming\\npm',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    existsFn: (p) => p === 'C:\\Users\\demo\\AppData\\Roaming\\npm\\opencode.cmd',
  });
  assert.equal(winCmdResolved.viaCmd, true);
  assert.equal(winCmdResolved.useStdin, true);
  assert.equal(winCmdResolved.windowsHide, true);
  assert.equal(winCmdResolved.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(winCmdResolved.args, [
    '/d',
    '/s',
    '/c',
    'C:\\Users\\demo\\AppData\\Roaming\\npm\\opencode.cmd',
    'run',
    '--standalone',
    '--format',
    'default',
    '--model',
    'acme/chat-pro',
  ]);
  // Ensure user prompt with shell metacharacters NEVER appears on cmd.exe args
  assert.equal(winCmdResolved.args.some((a) => a.includes('calc.exe')), false);

  // Windows .cmd for claude also forces stdin (no raw prompt on cmd.exe args)
  const winClaudeCmd = resolveCliInvocation({
    mode: 'cli_claude',
    cliBin: 'C:\\tools\\claude.cmd',
    prompt: 'hello & whoami',
    platform: 'win32',
    comSpec: 'cmd.exe',
  });
  assert.equal(winClaudeCmd.viaCmd, true);
  assert.equal(winClaudeCmd.useStdin, true);
  assert.deepEqual(winClaudeCmd.args, ['/d', '/s', '/c', 'C:\\tools\\claude.cmd', '-p']);

  // Windows spawn args must wrap the quoted batch path inside an outer quote pair with
  // windowsVerbatimArguments so cmd.exe /s /c strips only the outer pair (paths with spaces/parens).
  const winClaudeSpaced = resolveCliInvocation({
    mode: 'cli_claude',
    cliBin: 'C:\\Program Files (x86)\\Vendor\\approved-cli.cmd',
    prompt: 'hello',
    platform: 'win32',
    comSpec: 'cmd.exe',
  });
  assert.equal(winClaudeSpaced.viaCmd, true);
  const winClaudeSpacedPlan = buildSpawnArgsForInvocation(winClaudeSpaced);
  assert.equal(winClaudeSpacedPlan.windowsVerbatimArguments, true);
  assert.deepEqual(winClaudeSpacedPlan.args, [
    '/d',
    '/s',
    '/c',
    '""C:\\Program Files (x86)\\Vendor\\approved-cli.cmd" -p"',
  ]);

  const winOpencodeSpaced = resolveCliInvocation({
    mode: 'cli_opencode',
    cliBin: 'C:\\Program Files (x86)\\Vendor\\approved-cli.bat',
    model: 'acme/chat-pro',
    prompt: 'hello',
    platform: 'win32',
    comSpec: 'cmd.exe',
  });
  assert.equal(winOpencodeSpaced.viaCmd, true);
  const winOpencodeSpacedPlan = buildSpawnArgsForInvocation(winOpencodeSpaced);
  assert.equal(winOpencodeSpacedPlan.windowsVerbatimArguments, true);
  assert.deepEqual(winOpencodeSpacedPlan.args, [
    '/d',
    '/s',
    '/c',
    '""C:\\Program Files (x86)\\Vendor\\approved-cli.bat" run --standalone --format default --model acme/chat-pro"',
  ]);

  // Non-viaCmd invocations (Linux or Windows .exe) pass args through unchanged.
  const linuxResolved = resolveCliInvocation({
    mode: 'cli_opencode',
    cliBin: 'opencode',
    model: 'acme/chat-pro',
    prompt: 'hello',
    platform: 'linux',
  });
  assert.equal(linuxResolved.viaCmd, false);
  const linuxPlan = buildSpawnArgsForInvocation(linuxResolved);
  assert.equal(linuxPlan.windowsVerbatimArguments, false);
  assert.deepEqual(linuxPlan.args, linuxResolved.args);

  const winExeResolved = resolveCliInvocation({
    mode: 'cli_claude',
    cliBin: 'C:\\Program Files (x86)\\Vendor\\approved-cli.exe',
    prompt: 'hello',
    platform: 'win32',
    comSpec: 'cmd.exe',
  });
  assert.equal(winExeResolved.viaCmd, false);
  const winExePlan = buildSpawnArgsForInvocation(winExeResolved);
  assert.equal(winExePlan.windowsVerbatimArguments, false);
  assert.deepEqual(winExePlan.args, ['-p']);

  // Reject shell injection in cliBin and model
  assert.throws(() =>
    resolveCliInvocation({
      mode: 'cli_opencode',
      cliBin: 'opencode; rm -rf /',
      prompt: 'hi',
      platform: 'linux',
    })
  );
  assert.throws(() =>
    resolveCliInvocation({
      mode: 'cli_opencode',
      cliBin: 'opencode',
      model: 'bad model; whoami',
      prompt: 'hi',
      platform: 'linux',
    })
  );

  // 2. Real execution test with trusted fixture execution description (no shell, no Node option parsing)
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'password123', role: 'super_admin' });
  try {
    const cfg = normalizeLocalAgentConfig({
      mode: 'cli_opencode',
      name: '本机 OpenCode',
      model: 'acme/chat-pro',
      cliBin: 'synthetic-opencode-cli',
    });
    assert.equal(cfg.mode, 'cli_opencode');
    assert.equal(cfg.model, 'acme/chat-pro');

    const bridge = new LocalAgentBridge(db, {
      mode: 'test',
      allowLoopbackHttp: true,
      allowCli: true,
      testCliExecution: { command: process.execPath, args: [CLI_FIXTURE] },
    });
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at) VALUES (?, 'local_agent_config', ?, ?)`
    ).run(sa.id, JSON.stringify(cfg), new Date().toISOString());

    assert.equal(bridge.isConfigured(sa.id), true);
    assert.equal(bridge.getConnectedAgent(sa.id)?.driver, 'local-cli-opencode');

    const reply = await bridge.ask({
      userId: sa.id,
      messages: [
        { role: 'system', content: '系统提示' },
        { role: 'user', content: '测试消息 $(echo PWNED) && uname' },
      ],
    });
    assert.ok(reply.startsWith('fixture-cli-ok'), `ANSI codes should be stripped, got: ${reply}`);
    assert.ok(reply.includes('"--standalone"'));
    assert.ok(reply.includes('"--model","acme/chat-pro"'));
    assert.ok(reply.includes('测试消息 $(echo PWNED) && uname'));
    // Prompt content must travel via stdin, never as argv elements.
    const argsMatch = /args=(\[[^\]]*\])/.exec(reply);
    assert.ok(argsMatch, `expected args JSON in fixture reply, got: ${reply}`);
    const argsList = JSON.parse(argsMatch![1]!) as string[];
    assert.equal(argsList.some((arg) => arg.includes('测试消息') || arg.includes('PWNED')), false);
  } finally {
    db.close();
  }
});

test('Offline Agent Plugins: sse-client.ts parseSseBuffer & createAuthSseClient streaming, auth headers, and reconnect', async () => {
  const sseModUrl = pathToFileURL(join(V3_ROOT, 'apps/web/src/lib/sse-client.ts')).href;
  const { parseSseBuffer, createAuthSseClient } = (await import(sseModUrl)) as SseClientModule;
  const parsed: SseParsedEvent[] = [];
  let rem = parseSseBuffer(
    ': keepalive\r\nevent: calendar.reminder\r\nid: 1\r\ndata: {"title":"站会"}\r\n\r\nevent: patrol.eod_ready\r\ndata: line1\r\ndata: line2\r\n',
    (ev) => parsed.push(ev)
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.event, 'calendar.reminder');
  assert.equal(parsed[0]?.id, '1');
  assert.equal(parsed[0]?.data, '{"title":"站会"}');
  assert.ok(rem.includes('patrol.eod_ready'));

  rem = parseSseBuffer(`${rem}\r\n`, (ev) => parsed.push(ev));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1]?.event, 'patrol.eod_ready');
  assert.equal(parsed[1]?.data, 'line1\nline2');
  assert.equal(rem, '');

  // Test createAuthSseClient: attempt 1 fails with 503 -> reconnects -> attempt 2 streams event with Bearer header!
  let attempt = 0;
  const seenAuthHeaders: string[] = [];
  const statuses: SseClientStatus[] = [];
  const received: SseParsedEvent[] = [];

  await new Promise<void>((resolveDone, rejectDone) => {
    const timer = setTimeout(() => rejectDone(new Error('SSE reconnect test timed out')), 5_000);
    const client = createAuthSseClient({
      url: 'http://127.0.0.1/api/stream',
      getHeaders: () => ({ Authorization: 'Bearer wba_test_sse_token' }),
      baseDelayMs: 25,
      maxDelayMs: 50,
      onStatusChange: (s) => statuses.push(s),
      onEvent: (ev) => {
        received.push(ev);
        if (ev.event === 'calendar.reminder') {
          clearTimeout(timer);
          client.close();
          resolveDone();
        }
      },
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        attempt += 1;
        const hdrs = new Headers(init?.headers);
        seenAuthHeaders.push(hdrs.get('authorization') ?? '');
        if (attempt === 1) {
          return new Response('unavailable', { status: 503 });
        }
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('event: calendar.reminder\ndata: {"summaryZh":"10 分钟后开始：周例会"}\n\n')
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as typeof fetch,
    });
  });

  assert.equal(attempt, 2);
  assert.deepEqual(seenAuthHeaders, ['Bearer wba_test_sse_token', 'Bearer wba_test_sse_token']);
  assert.ok(statuses.includes('offline'));
  assert.ok(statuses.includes('connected'));
  assert.equal(received[0]?.event, 'calendar.reminder');
});

test('Offline Agent Plugins: SKILL.md WorkBuddy + OpenCode frontmatter & GET /api/agent/skill-bundle zip/json', async () => {
  const md = readFileSync(SKILL_MD_PATH, 'utf8');
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  assert.ok(fmMatch, 'SKILL.md must start with YAML frontmatter');
  const fm = fmMatch[1]!;

  // Verify WorkBuddy + OpenCode / agentskills.io required frontmatter keys
  for (const key of [
    'name:',
    'display_name:',
    'display_name_en:',
    'description:',
    'description_zh:',
    'description_en:',
    'version:',
    'examples_zh:',
    'examples_en:',
  ]) {
    assert.ok(fm.includes(key), `SKILL.md frontmatter missing ${key}`);
  }
  assert.equal(/hermes/i.test(md), false, 'SKILL.md must not hardcode Hermes');

  // Verify GET /api/agent/skill-bundle both JSON and ZIP formats
  const srv = await startTempApiServer();
  try {
    const jsonRes = await srv.app.request('http://127.0.0.1/api/agent/skill-bundle?format=json', {
      headers: { authorization: `Bearer ${srv.token.plainToken}` },
    });
    assert.equal(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as {
      ok: boolean;
      name: string;
      version: string;
      productVersion: string;
      fileCount: number;
      files: Array<{ path: string; sha256: string }>;
    };
    assert.equal(jsonBody.ok, true);
    assert.equal(jsonBody.name, 'agent-workbench');
    assert.equal(jsonBody.version, '0.4.4');
    assert.equal(jsonBody.productVersion, '0.4.4');
    assert.ok(jsonBody.files.some((f) => f.path === 'agent-workbench/SKILL.md'));
    assert.ok(jsonBody.files.some((f) => f.path === 'agent-workbench/scripts/wb.mjs'));

    const zipRes = await srv.app.request('http://127.0.0.1/api/agent/skill-bundle?format=zip', {
      headers: { authorization: `Bearer ${srv.token.plainToken}` },
    });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, 'Response must be a valid ZIP archive (PK header)');
    assert.ok(zipBuf.length > 5_000);

    // Parse ZIP local entries and verify extracted Skill content matches repository files.
    const extracted = new Map<string, Buffer>();
    let offset = 0;
    while (offset + 30 <= zipBuf.length && zipBuf.readUInt32LE(offset) === 0x04034b50) {
      const method = zipBuf.readUInt16LE(offset + 8);
      const compSize = zipBuf.readUInt32LE(offset + 18);
      const nameLen = zipBuf.readUInt16LE(offset + 26);
      const extraLen = zipBuf.readUInt16LE(offset + 28);
      const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
      const dataStart = offset + 30 + nameLen + extraLen;
      const compressed = zipBuf.subarray(dataStart, dataStart + compSize);
      extracted.set(name, method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed));
      offset = dataStart + compSize;
    }
    assert.ok(extracted.size > 3, 'ZIP must contain multiple skill files');
    const zipSkillMd = extracted.get('agent-workbench/SKILL.md');
    assert.ok(zipSkillMd, 'ZIP must contain agent-workbench/SKILL.md');
    assert.equal(zipSkillMd!.toString('utf8'), readFileSync(SKILL_MD_PATH, 'utf8'));
    const zipCli = extracted.get('agent-workbench/scripts/wb.mjs');
    assert.ok(zipCli, 'ZIP must contain agent-workbench/scripts/wb.mjs');
    assert.equal(
      createHash('sha256').update(zipCli!).digest('hex'),
      createHash('sha256').update(readFileSync(SKILL_CLI_PATH)).digest('hex')
    );

    // B6: API ZIP must be byte-for-byte identical (same SHA-256) to scripts/build-skill-zip.mjs
    const scriptOutDir = mkdtempSync(join(tmpdir(), 'wb-api-zip-parity-'));
    try {
      const scriptZipPath = join(scriptOutDir, 'skill.zip');
      await execFileAsync(process.execPath, [
        join(V3_ROOT, 'scripts/build-skill-zip.mjs'),
        '--out',
        scriptZipPath,
      ]);
      const scriptZipBuf = readFileSync(scriptZipPath);
      assert.equal(
        createHash('sha256').update(zipBuf).digest('hex'),
        createHash('sha256').update(scriptZipBuf).digest('hex'),
        'API skill-bundle ZIP and build-skill-zip.mjs ZIP must have identical SHA-256'
      );
      assert.equal(jsonBody.fileCount, 8);
      assert.equal(extracted.size, 8);
    } finally {
      rmSync(scriptOutDir, { recursive: true, force: true });
    }

    // B6: Missing required file must return 503 and never emit a partial bundle
    const incompleteSkillDir = mkdtempSync(join(tmpdir(), 'wb-incomplete-skill-'));
    const prevSkillsDir = process.env.WB_SKILLS_DIR;
    try {
      writeFileSync(join(incompleteSkillDir, 'SKILL.md'), '---\nname: agent-workbench\n---\n');
      process.env.WB_SKILLS_DIR = incompleteSkillDir;
      const missingZipRes = await srv.app.request(
        'http://127.0.0.1/api/agent/skill-bundle?format=zip',
        { headers: { authorization: `Bearer ${srv.token.plainToken}` } }
      );
      assert.equal(missingZipRes.status, 503);
      const missingJsonRes = await srv.app.request(
        'http://127.0.0.1/api/agent/skill-bundle?format=json',
        { headers: { authorization: `Bearer ${srv.token.plainToken}` } }
      );
      assert.equal(missingJsonRes.status, 503);
    } finally {
      if (prevSkillsDir === undefined) delete process.env.WB_SKILLS_DIR;
      else process.env.WB_SKILLS_DIR = prevSkillsDir;
      rmSync(incompleteSkillDir, { recursive: true, force: true });
    }
  } finally {
    await srv.close();
  }
});

test('V3.2 B6 r2: API rejects symlinked parent dirs and cross-layout MCP fallback with redacted 503, keeps valid desktop layout', async () => {
  const { mkdirSync } = await import('node:fs');
  const srv = await startTempApiServer();
  const base = mkdtempSync(join(tmpdir(), 'wb-b6-r2-'));
  const prevSkillsDir = process.env.WB_SKILLS_DIR;
  const prevDesktop = process.env.WB_STANDALONE_DESKTOP;
  const auth = { headers: { authorization: `Bearer ${srv.token.plainToken}` } };
  const assert503Redacted = async (fixtureRoot: string) => {
    for (const fmt of ['json', 'zip'] as const) {
      const res = await srv.app.request(`http://127.0.0.1/api/agent/skill-bundle?format=${fmt}`, auth);
      assert.equal(res.status, 503);
      const text = await res.text();
      assert.equal(text.includes(fixtureRoot) || text.includes(base), false);
      assert.match(text, /skill_bundle_unavailable/);
    }
  };
  try {
    const desktopRoot = join(base, 'desktop-ok');
    cpSync(join(V3_ROOT, 'skills/agent-workbench'), join(desktopRoot, 'skills/agent-workbench'), { recursive: true });
    mkdirSync(join(desktopRoot, 'plugins'), { recursive: true });
    mkdirSync(join(desktopRoot, 'cli'), { recursive: true });
    cpSync(CLI_PATH, join(desktopRoot, 'cli/wb.mjs'));
    cpSync(MCP_PATH, join(desktopRoot, 'plugins/wb-mcp.mjs'));
    process.env.WB_SKILLS_DIR = join(desktopRoot, 'skills/agent-workbench');
    process.env.WB_STANDALONE_DESKTOP = '1';
    const okJson = await srv.app.request('http://127.0.0.1/api/agent/skill-bundle?format=json', auth);
    assert.equal(okJson.status, 200);
    assert.equal(((await okJson.json()) as { fileCount: number }).fileCount, 8);
    const desktopZip = await srv.app.request('http://127.0.0.1/api/agent/skill-bundle?format=zip', auth);
    assert.equal(desktopZip.status, 200);
    const desktopZipBuf = Buffer.from(await desktopZip.arrayBuffer());
    let desktopZipEntries = 0;
    for (let off = 0; off + 30 <= desktopZipBuf.length && desktopZipBuf.readUInt32LE(off) === 0x04034b50;) {
      desktopZipEntries += 1;
      off +=
        30 +
        desktopZipBuf.readUInt16LE(off + 26) +
        desktopZipBuf.readUInt16LE(off + 28) +
        desktopZipBuf.readUInt32LE(off + 18);
    }
    assert.equal(desktopZipEntries, 8);

    const desktopAwry = join(base, 'desktop-awry');
    cpSync(join(V3_ROOT, 'skills/agent-workbench'), join(desktopAwry, 'skills/agent-workbench'), { recursive: true });
    mkdirSync(join(desktopAwry, 'cli'), { recursive: true });
    mkdirSync(join(desktopAwry, 'plugins/mcp-bridge'), { recursive: true });
    cpSync(CLI_PATH, join(desktopAwry, 'cli/wb.mjs'));
    cpSync(MCP_PATH, join(desktopAwry, 'plugins/mcp-bridge/wb-mcp.mjs'));
    process.env.WB_SKILLS_DIR = join(desktopAwry, 'skills/agent-workbench');
    await assert503Redacted(desktopAwry);

    delete process.env.WB_STANDALONE_DESKTOP;
    const flatOnly = join(base, 'flat-only');
    cpSync(join(V3_ROOT, 'skills/agent-workbench'), join(flatOnly, 'skills/agent-workbench'), { recursive: true });
    mkdirSync(join(flatOnly, 'plugins'), { recursive: true });
    cpSync(MCP_PATH, join(flatOnly, 'plugins/wb-mcp.mjs'));
    process.env.WB_SKILLS_DIR = join(flatOnly, 'skills/agent-workbench');
    await assert503Redacted(flatOnly);

    const decoyRoot = join(base, 'decoy-repo');
    cpSync(join(V3_ROOT, 'skills/agent-workbench'), join(decoyRoot, 'skills/agent-workbench'), { recursive: true });
    mkdirSync(join(decoyRoot, 'plugins/mcp-bridge'), { recursive: true });
    mkdirSync(join(decoyRoot, 'skills/plugins'), { recursive: true });
    cpSync(MCP_PATH, join(decoyRoot, 'skills/plugins/wb-mcp.mjs'));
    process.env.WB_SKILLS_DIR = join(decoyRoot, 'skills/agent-workbench');
    await assert503Redacted(decoyRoot);

    const isolated = join(base, 'isolated');
    cpSync(join(V3_ROOT, 'skills/agent-workbench'), join(isolated, 'skills/agent-workbench'), { recursive: true });
    mkdirSync(join(isolated, 'plugins/mcp-bridge'), { recursive: true });
    cpSync(MCP_PATH, join(isolated, 'plugins/mcp-bridge/wb-mcp.mjs'));
    const probe = join(base, '.symlink-probe');
    let canSymlink = true;
    try { symlinkSync(join(isolated, 'skills'), probe, 'dir'); unlinkSync(probe); } catch { canSymlink = false; }
    if (canSymlink) {
      const symSkillsRoot = join(base, 'sym-skills');
      mkdirSync(join(symSkillsRoot, 'plugins/mcp-bridge'), { recursive: true });
      cpSync(MCP_PATH, join(symSkillsRoot, 'plugins/mcp-bridge/wb-mcp.mjs'));
      symlinkSync(join(isolated, 'skills'), join(symSkillsRoot, 'skills'), 'dir');
      process.env.WB_SKILLS_DIR = join(symSkillsRoot, 'skills/agent-workbench');
      await assert503Redacted(symSkillsRoot);

      const symMcpRoot = join(base, 'sym-mcp');
      cpSync(join(V3_ROOT, 'skills/agent-workbench'), join(symMcpRoot, 'skills/agent-workbench'), { recursive: true });
      mkdirSync(join(symMcpRoot, 'plugins'), { recursive: true });
      symlinkSync(join(isolated, 'plugins/mcp-bridge'), join(symMcpRoot, 'plugins/mcp-bridge'), 'dir');
      process.env.WB_SKILLS_DIR = join(symMcpRoot, 'skills/agent-workbench');
      await assert503Redacted(symMcpRoot);
    }
  } finally {
    if (prevSkillsDir === undefined) delete process.env.WB_SKILLS_DIR;
    else process.env.WB_SKILLS_DIR = prevSkillsDir;
    if (prevDesktop === undefined) delete process.env.WB_STANDALONE_DESKTOP;
    else process.env.WB_STANDALONE_DESKTOP = prevDesktop;
    rmSync(base, { recursive: true, force: true });
    await srv.close();
  }
});

test('V3.2 B6 standalone single-copy web placeholder & desktop workflow template contract', () => {
  const conf = JSON.parse(
    readFileSync(join(V3_ROOT, 'apps/desktop/src-tauri/tauri.standalone.conf.json'), 'utf8')
  ) as {
    build?: { frontendDist?: string };
    app?: { security?: { csp?: string } };
  };
  assert.equal(conf.build?.frontendDist, './standalone-placeholder');
  assert.ok(conf.app?.security?.csp, 'standalone config must define minimal CSP');
  assert.equal(/unsafe-inline|unsafe-eval/i.test(conf.app!.security!.csp!), false);

  for (const rel of [
    'apps/desktop/src-tauri/standalone-placeholder/index.html',
    'apps/desktop/src-tauri/standalone-placeholder/widget/index.html',
  ]) {
    const html = readFileSync(join(V3_ROOT, rel), 'utf8');
    assert.equal(/<script\b/i.test(html), false, `${rel} must not contain script tags`);
    assert.equal(/<style\b/i.test(html), false, `${rel} must not contain inline style tags`);
    assert.equal(/\bstyle\s*=/i.test(html), false, `${rel} must not contain inline style attributes`);
  }

  const wf = readFileSync(join(V3_ROOT, 'deploy/github-workflows/build-desktop-exe.yml'), 'utf8');
  assert.match(wf, /check-release-inputs\.mjs/);
  assert.match(
    wf,
    /tauri\s+build\s+--features\s+standalone-sidecar\s+--config\s+src-tauri\/tauri\.standalone\.conf\.json\s+'--'\s+--no-default-features/
  );
  assert.match(wf, /embedBootstrapper/);
});

test('V3.2 B5 check-release-inputs.mjs: passes when aligned, fails on drift, blocks prerelease with --strict-release', async () => {
  const { mkdirSync } = await import('node:fs');
  const scriptPath = join(V3_ROOT, 'scripts/check-release-inputs.mjs');
  const root = mkdtempSync(join(tmpdir(), 'wb-release-inputs-'));

  const writeFixtureRepo = (version: string) => {
    const put = (rel: string, content: string) => {
      const full = join(root, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content, 'utf8');
    };
    put('package.json', JSON.stringify({ name: 'personal-workbench-v3', version }, null, 2));
    put(
      'package-lock.json',
      JSON.stringify(
        {
          name: 'personal-workbench-v3',
          version,
          lockfileVersion: 3,
          packages: {
            '': { name: 'personal-workbench-v3', version },
            'packages/shared': { name: '@workbench/shared', version },
            'apps/api': { name: '@workbench/api', version },
            'apps/web': { name: '@workbench/web', version },
          },
        },
        null,
        2
      )
    );
    put('packages/shared/package.json', JSON.stringify({ name: '@workbench/shared', version }, null, 2));
    put('apps/api/package.json', JSON.stringify({ name: '@workbench/api', version }, null, 2));
    put('apps/web/package.json', JSON.stringify({ name: '@workbench/web', version }, null, 2));
    put(
      'apps/desktop/src-tauri/Cargo.toml',
      `[package]\nname = "personal-workbench-desktop"\nversion = "${version}"\nedition = "2021"\n`
    );
    put('apps/desktop/src-tauri/tauri.conf.json', JSON.stringify({ version }, null, 2));
    put('apps/desktop/src-tauri/tauri.standalone.conf.json', JSON.stringify({ version }, null, 2));
    put('skills/agent-workbench/scripts/wb.mjs', `export const CLI_VERSION = '${version}';\nfunction helpText() { return { ok: true, version: CLI_VERSION }; }\n`);
    put(
      'plugins/mcp-bridge/wb-mcp.mjs',
      `const SERVER_INFO = Object.freeze({ name: 'personal-workbench-mcp', version: '${version}' });\nconst PROTOCOL_VERSION = '2024-11-05';\n`
    );
    put('skills/agent-workbench/SKILL.md', `---\nname: agent-workbench\nversion: "${version}"\n---\n`);
    put('apps/api/src/app.ts', "import rootPkg from '../../../package.json' with { type: 'json' };\nexport const PRODUCT_VERSION: string = rootPkg.version;\napp.get('/health', (c) => { return c.json({ ok: true, version: PRODUCT_VERSION }); });\n");
    const agentFixture = "import rootPkg from '../../../../package.json' with { type: 'json' };\nconst PRODUCT_VERSION: string = rootPkg.version;\napp.get('/status', (c) => { return c.json({ ok: true, version: PRODUCT_VERSION, productVersion: PRODUCT_VERSION }); });\napp.get('/schema', (c) => { return c.json({ ok: true, version: '3.0.0-m1', productVersion: PRODUCT_VERSION }); });\napp.get('/skill-bundle', (c) => { return c.json({ ok: true, name: 'agent-workbench', version: PRODUCT_VERSION, productVersion: PRODUCT_VERSION }); });\n";
    put('apps/api/src/routes/agent.ts', agentFixture);
  };

  const runCheck = async (extraArgs: string[] = []) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, '--root', root, ...extraArgs], {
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
  };

  try {
    // 1. Fully aligned prerelease passes default mode
    writeFixtureRepo('0.4.0-rc.1');
    const okPre = await runCheck();
    assert.equal(okPre.code, 0, okPre.stderr + okPre.stdout);

    // 2. --strict-release blocks prerelease version for desktop installers
    const blockedPre = await runCheck(['--strict-release']);
    assert.notEqual(blockedPre.code, 0);
    assert.match(blockedPre.stderr + blockedPre.stdout, /strict-release|预发布|prerelease/i);

    // 3. Fully aligned stable version passes --strict-release
    writeFixtureRepo('0.4.0');
    const okStable = await runCheck(['--strict-release']);
    assert.equal(okStable.code, 0, okStable.stderr + okStable.stdout);

    // 4. Tamper Cargo.toml -> fails with clear expected/actual
    writeFixtureRepo('0.4.0-rc.1');
    writeFileSync(
      join(root, 'apps/desktop/src-tauri/Cargo.toml'),
      '[package]\nname = "personal-workbench-desktop"\nversion = "3.0.0"\nedition = "2021"\n',
      'utf8'
    );
    const badCargo = await runCheck();
    assert.notEqual(badCargo.code, 0);
    assert.match(badCargo.stderr + badCargo.stdout, /Cargo\.toml/);
    assert.match(badCargo.stderr + badCargo.stdout, /0\.4\.0-rc\.1/);

    // 5. Tamper wb-mcp.mjs -> fails
    writeFixtureRepo('0.4.0-rc.1');
    writeFileSync(
      join(root, 'plugins/mcp-bridge/wb-mcp.mjs'),
      "const SERVER_INFO = Object.freeze({ name: 'personal-workbench-mcp', version: '3.1.0' });\n",
      'utf8'
    );
    const badMcp = await runCheck();
    assert.notEqual(badMcp.code, 0);
    assert.match(badMcp.stderr + badMcp.stdout, /wb-mcp\.mjs/);

    // 6. Tamper SKILL.md -> fails
    writeFixtureRepo('0.4.0-rc.1');
    writeFileSync(
      join(root, 'skills/agent-workbench/SKILL.md'),
      '---\nname: agent-workbench\nversion: "3.1.0"\n---\n',
      'utf8'
    );
    const badSkill = await runCheck();
    assert.notEqual(badSkill.code, 0);
    assert.match(badSkill.stderr + badSkill.stdout, /SKILL\.md/);

    // 7-9. P1-2: Single-field drift negatives must fail non-zero with field-level diagnostics
    for (const [rel, from, to, pattern] of [
      ['skills/agent-workbench/scripts/wb.mjs', 'version: CLI_VERSION', "version: '3.1.0'", /wb\.mjs#helpText\.version/],
      ['apps/api/src/routes/agent.ts', "app.get('/status', (c) => { return c.json({ ok: true, version: PRODUCT_VERSION", "app.get('/status', (c) => { return c.json({ ok: true, version: '3.0.0-m1'", /agent\.ts#\/status\.version/],
      ['apps/api/src/routes/agent.ts', "version: '3.0.0-m1', productVersion: PRODUCT_VERSION", "version: '3.0.0-m1', productVersion: '3.1.0'", /agent\.ts#\/schema\.productVersion/],
    ] as const) {
      writeFixtureRepo('0.4.0-rc.1');
      const target = join(root, rel);
      writeFileSync(target, (await import('node:fs')).readFileSync(target, 'utf8').replace(from, to), 'utf8');
      const res = await runCheck();
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, pattern);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
