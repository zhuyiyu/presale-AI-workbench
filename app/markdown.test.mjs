import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './server.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));

function loadMarkdownHelper() {
  const src = readFileSync(join(__dir, 'public/markdown.js'), 'utf8');
  const sandbox = { URL };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox.wbMarkdown;
}

test('wbMarkdown renders headings, tables, blockquotes, checklists, nested lists, code blocks, links, and inline styles', () => {
  const md = loadMarkdownHelper();
  const sample = [
    '## 一句话结论',
    '',
    '先把**核心清单**发给客户，~~旧版报价~~直接作废，详见 [官方说明](https://example.com/docs?a=1&b=2)。',
    '',
    '> 提示：这里用 *大白话* 解释 `SLA`（服务可用性承诺）。',
    '',
    '- [x] 已核对硬件配置',
    '- [ ] 等待厂商回传授权函',
    '  - 重点看盖章页',
    '',
    '| 项目 | 状态 | 截止 |',
    '| :--- | :---: | ---: |',
    '| 智算扩容 | 方案编制 | 12-26 |',
    '| 双活改造 | 等待授权 \\| 催办中 | 12-28 |',
    '',
    '---',
    '',
    '```bash',
    'wb status --human',
    '```',
  ].join('\n');

  const html = md.renderToHtml(sample);
  assert.match(html, /class="md-h md-h2"[^>]*>一句话结论<\/div>/);
  assert.match(html, /<strong>核心清单<\/strong>/);
  assert.match(html, /<del>旧版报价<\/del>/);
  assert.match(html, /<a class="md-link" href="https:\/\/example\.com\/docs\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">官方说明<\/a>/);
  assert.match(html, /<blockquote class="md-quote">/);
  assert.match(html, /<em>大白话<\/em>/);
  assert.match(html, /<code class="md-inline-code">SLA<\/code>/);
  assert.match(html, /class="md-task-item is-done"/);
  assert.match(html, /class="md-task-item"/);
  assert.match(html, /class="md-list md-list-nested"/);
  assert.match(html, /<div class="md-table-wrap"><table class="md-table">/);
  assert.match(html, /class="md-align-center"/);
  assert.match(html, /class="md-align-right"/);
  assert.equal(html.includes('style='), false, 'rendered markdown must not emit inline style attributes under strict CSP');
  assert.match(html, /等待授权 \| 催办中/);
  assert.match(html, /<hr class="md-hr">/);
  assert.match(html, /data-md-copy-code="1"/);
  assert.match(html, /class="language-bash">wb status --human<\/code>/);
});

test('wbMarkdown strictly escapes raw HTML and blocks unsafe link schemes', () => {
  const md = loadMarkdownHelper();
  const hostile = [
    '<script>alert(1)</script><img src=x onerror="alert(2)">',
    '[点我](javascript:alert(3)) 和 [数据](data:text/html,<script>1</script>)',
    '行内代码 `<img onerror=1>` 与 2 * 3 * 4',
  ].join('\n');

  const html = md.renderToHtml(hostile);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('javascript:'), false);
  assert.equal(html.includes('<a '), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /2 \* 3 \* 4/);
});

test('server serves /markdown.js and chat system prompt includes humanizer style rules', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-md-'));
  const passFile = join(dir, 'pass.txt');
  const pass = 'test-login-password-at-least-24-chars-long-md';
  writeFileSync(passFile, pass + '\n');
  const origFetch = globalThis.fetch;
  const captured = [];
  const savedEnv = {
    WB_PASSWORD_FILE: process.env.WB_PASSWORD_FILE,
    WB_MODE: process.env.WB_MODE,
    HERMES_URL: process.env.HERMES_URL,
    HERMES_TOKEN: process.env.HERMES_TOKEN,
  };
  process.env.WB_PASSWORD_FILE = passFile;
  process.env.WB_MODE = 'uat';
  process.env.HERMES_URL = 'http://127.0.0.1:19995';
  process.env.HERMES_TOKEN = 'test-token-for-md';

  const server = createApp(dir);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await origFetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: pass }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    const asset = await origFetch(`${baseUrl}/markdown.js`, { headers: { Cookie: cookie } });
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') || '', /text\/javascript/);

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('http://127.0.0.1:19995')) {
        captured.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ reply: '直接结论', suggestions: [] }) } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, init);
    };

    const res = await origFetch(`${baseUrl}/api/extra/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookie },
      body: JSON.stringify({ projectId: '', message: '帮我看下今天重点' }),
    });
    assert.equal(res.status, 200);
    assert.equal(captured.length, 1);
    const sysPrompt = captured[0].messages[0].content;
    assert.match(sysPrompt, /先说结论/);
    assert.match(sysPrompt, /大白话/);
    assert.match(sysPrompt, /值得注意的是/);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise(r => server.close(r));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
