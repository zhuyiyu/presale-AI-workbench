import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT, runCli } from './wb.mjs';
import { createApp } from '../app/server.mjs';
import { makeGuard } from '../app/operations.mjs';

function makeStream() {
  let buf = '';
  return {
    write(chunk) { buf += String(chunk); },
    text() { return buf; },
  };
}

test('A1 dynamic auth: loopback is passwordless, non-loopback or WB_REQUIRE_AUTH requires password', () => {
  const localGuard = makeGuard({ HOST: '127.0.0.1' });
  assert.equal(localGuard.enabled, false);
  assert.throws(() => makeGuard({ HOST: '0.0.0.0' }), /WB_PASSWORD_FILE required/);
  assert.throws(() => makeGuard({ HOST: '127.0.0.1', WB_REQUIRE_AUTH: 'true' }), /WB_PASSWORD_FILE required/);
  const inlineGuard = makeGuard({ HOST: '0.0.0.0', WB_PASSWORD: 'a'.repeat(32) });
  assert.equal(inlineGuard.enabled, true);
  assert.equal(inlineGuard.verifyPassword('a'.repeat(32)), true);
});

test('wb CLI end-to-end: status, demo-data, propose, B1 guard, token guardrail, markdown export, news disabled by default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'presale-wb-cli-'));
  const savedEnv = {
    WB_PASSWORD_FILE: process.env.WB_PASSWORD_FILE,
    WB_MODE: process.env.WB_MODE,
    WB_ENABLE_NEWS: process.env.WB_ENABLE_NEWS,
    NEWS_DIR: process.env.NEWS_DIR,
    HOST: process.env.HOST,
  };
  delete process.env.WB_PASSWORD_FILE;
  delete process.env.WB_MODE;
  delete process.env.WB_ENABLE_NEWS;
  delete process.env.NEWS_DIR;
  process.env.HOST = '127.0.0.1';

  const server = createApp(dir);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. News plugin is disabled by default
    const newsRes = await fetch(`${baseUrl}/api/news/articles`);
    assert.equal(newsRes.status, 404);
    const opsRes = await fetch(`${baseUrl}/api/operations`);
    const opsJson = await opsRes.json();
    assert.equal(opsJson.features.news, false);
    assert.equal(opsJson.features.authEnabled, false);

    // 2. Demo data load & clear
    const loadRes = await fetch(`${baseUrl}/api/demo-data`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'load' }),
    });
    assert.equal(loadRes.status, 200);

    assert.equal((await fetch(`${baseUrl}/api/agent/status`)).status,401);
    assert.equal((await fetch(`${baseUrl}/api/demo-data`, {method:'POST',headers:{'Content-Type':'application/json'},body:'{"action":"load"}'})).status,409);
    // 3. Issue agent token via settings API
    const tokRes = await fetch(`${baseUrl}/api/settings/agent/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const tokData = await tokRes.json();
    assert.ok(tokData.token && tokData.token.length >= 24);
    const env = { WB_URL: baseUrl, WB_TOKEN: tokData.token };

    // 4. Reject --token flag on command line
    const errOut = makeStream();
    const tokCode = await runCli(['status', '--token', 'secret'], { env, stdout: makeStream(), stderr: errOut });
    assert.equal(tokCode, EXIT.USAGE);

    // 5. wb status returns valid JSON with demo counts
    const out1 = makeStream();
    const code1 = await runCli(['status'], { env, stdout: out1, stderr: makeStream() });
    assert.equal(code1, EXIT.OK);
    const statusObj = JSON.parse(out1.text());
    assert.equal(statusObj.counts.projects, 2);
    assert.equal(statusObj.directWriteEnabled, false);

    // 6. B1 guard: wb apply rejected with EXIT.AUTH (3) when directWriteEnabled=false
    const applyFile = join(dir, 'apply.json');
    writeFileSync(applyFile, JSON.stringify({ operations: [{ op: 'add_note', content: 'test' }] }));
    const codeApply = await runCli(['apply', '--file', applyFile], { env, stdout: makeStream(), stderr: makeStream() });
    assert.equal(codeApply, EXIT.AUTH);

    // 7. wb export --format markdown writes readable markdown files
    const exportDir = join(dir, 'md-export');
    const outExp = makeStream();
    const codeExp = await runCli(['export', '--format', 'markdown', '--out', exportDir], { env, stdout: outExp, stderr: makeStream() });
    assert.equal(codeExp, EXIT.OK);
    const expObj = JSON.parse(outExp.text());
    assert.ok(expObj.fileCount >= 2);
    assert.equal(existsSync(join(exportDir, 'README.md')), true);

    // 8. Clear demo data
    const clearRes = await fetch(`${baseUrl}/api/demo-data`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'clear' }),
    });
    assert.equal(clearRes.status, 200);
    const out2 = makeStream();
    assert.equal(await runCli(['status'], { env, stdout: out2, stderr: makeStream() }), EXIT.OK);
    assert.equal(JSON.parse(out2.text()).counts.projects, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
