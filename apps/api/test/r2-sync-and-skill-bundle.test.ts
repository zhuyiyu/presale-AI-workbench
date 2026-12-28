import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { createApiApp } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { runSiyuanSyncTick } from '../src/jobs/scheduler.js';
import { SseHub } from '../src/sse/hub.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

async function startMockSiyuan() {
  const docs = new Map<string, { id: string; box: string; path: string; markdown: string }>();
  const calls: Array<{ path: string; auth: string; body: Record<string, unknown> }> = [];
  let seq = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      calls.push({ path: req.url ?? '', auth: String(req.headers.authorization ?? ''), body });
      let payload: Record<string, unknown> = { code: 0, data: null };
      if (req.url === '/api/filetree/createDocWithMd') {
        const id = `mockdoc${++seq}abcdef`;
        docs.set(id, { id, box: String(body.notebook ?? ''), path: String(body.path ?? ''), markdown: String(body.markdown ?? '') });
        payload = { code: 0, data: id };
      } else if (req.url === '/api/filetree/getDoc') {
        const d = docs.get(String(body.id ?? ''));
        payload = d ? { code: 0, data: { id: d.id, box: d.box, hPath: d.path } } : { code: -1, msg: 'not found' };
      } else if (req.url === '/api/export/exportMdContent') {
        const d = docs.get(String(body.id ?? ''));
        payload = d ? { code: 0, data: { content: d.markdown } } : { code: -1, msg: 'not found' };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    docs,
    calls,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

test('R2 item 1: real legacy SiYuan modules sync non-empty data and keep missing config disabled', async () => {
  const mock = await startMockSiyuan();
  const db = openDatabase(':memory:', { initSchema: true });
  const tmp = mkdtempSync(join(tmpdir(), 'wb-r2-sync-'));
  const syncFile = join(tmp, 'sync.json');
  const owner = createUser(db, { username: 'r2-sync', password: 'r2-test-password', role: 'super_admin' });
  const ts = '2026-12-28T02:00:00.000Z';
  db.prepare(`INSERT INTO projects (id, owner_id, name, version, created_at, updated_at) VALUES ('p_r2', ?, '同步项目', 1, ?, ?)`).run(owner.id, ts, ts);
  db.prepare(`INSERT INTO tasks (id, owner_id, project_id, title, status, version, created_at, updated_at) VALUES ('t_r2', ?, 'p_r2', '同步任务', 'todo', 1, ?, ?)`).run(owner.id, ts, ts);
  db.prepare(`INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at) VALUES ('n_r2', ?, 'p_r2', '其他', '同步笔记内容', 0, 1, ?, ?)`).run(owner.id, ts, ts);
  writeFileSync(syncFile, JSON.stringify({ siyuan: { enabled: true, token: 'r2-token', notebookId: 'nb-r2', baseUrl: mock.url, rootPath: '/Notes' } }));
  const legacyAppDir = join(ROOT, 'app');
  try {
    const missing = await runSiyuanSyncTick({
      db, sseHub: new SseHub(), ownerUserId: owner.id, legacyAppDir,
      syncFile: join(tmp, 'missing.json'),
      env: { SIYUAN_TOKEN: 'r2-token', SIYUAN_NOTEBOOK_ID: 'nb-r2', SIYUAN_BASE_URL: '', SIYUAN_ROOT_PATH: '' },
    });
    assert.deepEqual(missing, { executed: false, skippedReason: 'not_configured' });
    const tick = await runSiyuanSyncTick({ db, sseHub: new SseHub(), ownerUserId: owner.id, legacyAppDir, syncFile, env: {} });
    assert.equal(tick.executed, true);
    assert.equal(tick.ok, true);
    assert.equal(tick.report?.phase, 'ok');
    assert.equal(tick.report?.push, 1);
    assert.equal(tick.report?.count, 3);
    const create = mock.calls.find((call) => call.path === '/api/filetree/createDocWithMd');
    assert.ok(create, 'mock SiYuan must receive createDocWithMd');
    assert.equal(create.auth, 'Token r2-token');
    assert.equal(create.body.notebook, 'nb-r2');
    assert.equal(create.body.path, '/Notes/notes/n_r2.md');
    assert.equal(create.body.markdown, '同步笔记内容');
    assert.equal(mock.docs.size, 1);
  } finally {
    db.close();
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('R2 item 2: compose expands paired WB_SYNC_FILE, omits frozen SiYuan env, and keeps read-only sync mount with empty env', (t) => {
  if (spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status !== 0) {
    t.skip('docker compose CLI unavailable');
    return;
  }
  const out = execFileSync('docker', ['compose', '-f', join(ROOT, 'deploy/compose.v3.example.yaml'), 'config', '--format', 'json'], {
    cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir() },
  });
  const svc = (JSON.parse(out) as { services: Record<string, { environment: Record<string, string>; volumes: Array<Record<string, unknown>> }> }).services['workbench-v3'];
  assert.ok(svc, 'workbench-v3 service missing');
  assert.equal(svc.environment.WB_SYNC_FILE, '/run/wb-sync/sync.json');
  for (const key of ['SIYUAN_BASE_URL', 'SIYUAN_TOKEN', 'SIYUAN_API_TOKEN', 'SIYUAN_NOTEBOOK_ID', 'SIYUAN_ROOT_PATH']) {
    assert.equal(key in svc.environment, false, `compose environment must not pass frozen ${key}`);
  }
  const mount = svc.volumes.find((volume) => volume.target === '/run/wb-sync');
  assert.ok(mount, 'compose must mount the read-only sync config directory');
  assert.equal(mount.read_only, true);
  assert.equal(mount.type, 'bind');
  assert.match(String(mount.source), /news-feed[\\/]wb-sync$/);
  const envExample = readFileSync(join(ROOT, '.env.example'), 'utf8');
  assert.match(envExample, /WB_SYNC_HOST_DIR=/);
  assert.match(envExample, /WB_SYNC_FILE=/);
  assert.ok(envExample.includes('/run/wb-sync/sync.json'));
});

test('R2 item 5: Dockerfile skill/MCP layout serves authenticated 8-file ZIP', async () => {
  const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^ENV WB_SKILLS_DIR=\/app\/skills\/agent-workbench$/m);
  assert.match(dockerfile, /skills\/agent-workbench \/app\/skills\/agent-workbench/);
  assert.match(dockerfile, /plugins\/mcp-bridge\/wb-mcp\.mjs \/app\/plugins\/mcp-bridge\/wb-mcp\.mjs/);
  const tmp = mkdtempSync(join(tmpdir(), 'wb-r2-image-'));
  const db = openDatabase(':memory:', { initSchema: true });
  const prevSkills = process.env.WB_SKILLS_DIR;
  const prevDesktop = process.env.WB_STANDALONE_DESKTOP;
  let relayBridge: { close: () => Promise<void> } | null = null;
  try {
    const appRoot = join(tmp, 'app');
    cpSync(join(ROOT, 'skills/agent-workbench'), join(appRoot, 'skills/agent-workbench'), { recursive: true });
    mkdirSync(join(appRoot, 'plugins/mcp-bridge'), { recursive: true });
    cpSync(join(ROOT, 'plugins/mcp-bridge/wb-mcp.mjs'), join(appRoot, 'plugins/mcp-bridge/wb-mcp.mjs'));
    const admin = createUser(db, { username: 'r2-zip', password: 'r2-test-password', role: 'super_admin' });
    const token = createUserApiToken(db, { userId: admin.id, name: 'r2-zip', scopes: ['full'] });
    process.env.WB_SKILLS_DIR = join(appRoot, 'skills/agent-workbench');
    delete process.env.WB_STANDALONE_DESKTOP;
    const api = createApiApp({ db, edition: 'personal' });
    relayBridge = api.relayBridge;
    assert.equal((await api.app.request('http://127.0.0.1/api/agent/skill-bundle?format=zip')).status, 401);
    const res = await api.app.request('http://127.0.0.1/api/agent/skill-bundle?format=zip', {
      headers: { authorization: `Bearer ${token.plainToken}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    const zip = Buffer.from(await res.arrayBuffer());
    const names: string[] = [];
    let offset = 0;
    while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
      const method = zip.readUInt16LE(offset + 8);
      const size = zip.readUInt32LE(offset + 18);
      const nameLen = zip.readUInt16LE(offset + 26);
      const extraLen = zip.readUInt16LE(offset + 28);
      const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
      const dataStart = offset + 30 + nameLen + extraLen;
      const data = zip.subarray(dataStart, dataStart + size);
      names.push(name);
      if (name === 'agent-workbench/plugins/wb-mcp.mjs') {
        const content = method === 8 ? inflateRawSync(data) : data;
        assert.equal(
          createHash('sha256').update(content).digest('hex'),
          createHash('sha256').update(readFileSync(join(ROOT, 'plugins/mcp-bridge/wb-mcp.mjs'))).digest('hex')
        );
      }
      offset = dataStart + size;
    }
    assert.equal(names.length, 8);
    assert.ok(names.includes('agent-workbench/plugins/wb-mcp.mjs'));
  } finally {
    if (relayBridge) await relayBridge.close();
    if (prevSkills === undefined) delete process.env.WB_SKILLS_DIR; else process.env.WB_SKILLS_DIR = prevSkills;
    if (prevDesktop === undefined) delete process.env.WB_STANDALONE_DESKTOP; else process.env.WB_STANDALONE_DESKTOP = prevDesktop;
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
