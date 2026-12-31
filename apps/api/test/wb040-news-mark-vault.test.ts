import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiApp } from '../src/app.js';
import { RelayBridge, type RelayAskOptions } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { ingestNewsBatch } from '../src/jobs/news-cache.js';
import { buildVaultDraftMarkdown, defaultVaultDraftDir, parseKnowledgeValueReply, resolveVaultDraftPath } from '../src/jobs/news-vault.js';
// WB-040 item 16: NEWS-MARK-01 + NEWS-VAULT-01 offline synthetic coverage.
const NOW = new Date('2026-12-28T00:00:00.000Z');
const auth = (t: string) => ({ 'content-type': 'application/json', authorization: `Bearer ${t}` });
const readJson = <T>(res: Response) => res.json() as Promise<T>;
const filesUnder = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]);
async function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'wb040-news-mark-')); const db = openDatabase(':memory:', { initSchema: true });
  const token = (username: string) => createUserApiToken(db, { userId: createUser(db, { username, password: 'BossPassword!1', role: 'super_admin' }).id, name: username, scopes: ['full'], allowDirectWrite: true }).plainToken;
  const owner = token('news-owner'); const member = token('news-member');
  ingestNewsBatch(db, [
    { id: 'news_a', title: '合成新闻 Alpha', source: '合成源', category: '科技与职业', url: 'https://news.example/a', publishedAt: NOW.toISOString(), summary: '摘要 Alpha', overview: '概述 Alpha', analysis: '分析 Alpha', body: '正文 Alpha 包含关键句子与后续内容。' },
    { id: 'news_b', title: '合成新闻 Beta', source: '合成源', category: '兴趣与生活', url: 'https://news.example/b', publishedAt: NOW.toISOString(), summary: '摘要 Beta', overview: '概述 Beta', body: '正文 Beta 用于离线评估。' },
    { id: 'news_c', title: '合成新闻 Gamma', source: '合成源', category: '财经与商业', url: 'https://news.example/c', publishedAt: NOW.toISOString(), summary: '摘要 Gamma', body: '正文 Gamma 用于随手记。' },
  ], { now: NOW });
  const bridge = new RelayBridge(); let online = true; let reply = '```json\n{"level":"high","reason":"覆盖长期知识，值得归档。"}\n```'; const calls: RelayAskOptions[] = [];
  bridge.isOnline = () => online; bridge.ask = async (opts) => { calls.push(opts); return reply; };
  const api = createApiApp({ db, edition: 'personal', relayBridge: bridge });
  return {
    tmp, db, api, owner, member, calls,
    setOnline: (v: boolean) => { online = v; }, setReply: (v: string) => { reply = v; },
    async dispose() { await api.relayBridge.close(); db.close(); rmSync(tmp, { recursive: true, force: true }); },
  };
}
test('NEWS-MARK-01: highlights add/delete persist per user in news_user_states with isolation and validation', async () => {
  const fx = await fixture();
  try {
    const url = 'http://127.0.0.1/api/news/news_a';
    const add = await fx.api.app.request(`${url}/state`, { method: 'POST', headers: auth(fx.owner), body: JSON.stringify({ addHighlight: { text: '关键句子', note: '重点跟进' } }) });
    assert.equal(add.status, 200);
    const st = (await readJson<{ ok: boolean; state: { highlights: Array<{ id: string; text: string; note: string; createdAt?: string }> } }>(add)).state.highlights;
    assert.equal(st.length, 1); assert.match(st[0]!.id, /^hl_/); assert.deepEqual([st[0]!.text, st[0]!.note], ['关键句子', '重点跟进']); assert.ok(st[0]!.createdAt);
    const texts = async (tok: string) => (await readJson<{ item: { highlights: Array<{ text: string }> } }>(await fx.api.app.request(url, { headers: auth(tok) }))).item.highlights.map((h) => h.text);
    const list = await readJson<{ items: Array<{ id: string; highlights?: Array<{ text: string }> }> }>(await fx.api.app.request('http://127.0.0.1/api/news', { headers: auth(fx.owner) }));
    assert.deepEqual(list.items.find((i) => i.id === 'news_a')!.highlights?.map((h) => h.text), ['关键句子']);
    assert.equal(list.items.find((i) => i.id === 'news_b')!.highlights?.length ?? 0, 0);
    assert.equal((await readJson<{ item: { highlights: Array<{ note: string }> } }>(await fx.api.app.request(url, { headers: auth(fx.owner) }))).item.highlights[0]!.note, '重点跟进');
    await fx.api.app.request(`${url}/state`, { method: 'POST', headers: auth(fx.member), body: JSON.stringify({ addHighlight: { text: '成员摘录', note: '' } }) });
    assert.deepEqual(await texts(fx.member), ['成员摘录']); assert.deepEqual(await texts(fx.owner), ['关键句子']);
    const del = await fx.api.app.request(`${url}/state`, { method: 'POST', headers: auth(fx.owner), body: JSON.stringify({ deleteHighlightId: st[0]!.id }) });
    assert.equal((await readJson<{ state: { highlights: unknown[] } }>(del)).state.highlights.length, 0); assert.deepEqual(await texts(fx.owner), []);
    const stored = fx.db.prepare('SELECT state_json FROM news_user_states WHERE item_id = ?').all('news_a') as Array<{ state_json: string }>;
    assert.equal(stored.length, 2); assert.equal((JSON.parse(stored.find((r) => r.state_json.includes('成员摘录'))!.state_json) as { highlights: unknown[] }).highlights.length, 1);
    for (const bad of [{ addHighlight: { text: '', note: '' } }, { addHighlight: { text: 'x'.repeat(2001), note: '' } }, { addHighlight: { text: 'ok', note: 'y'.repeat(2001) } }, { deleteHighlightId: 123 }]) {
      assert.equal((await fx.api.app.request(`${url}/state`, { method: 'POST', headers: auth(fx.owner), body: JSON.stringify(bad) })).status, 400, JSON.stringify(bad));
    }
    assert.deepEqual(await texts(fx.owner), []);
  } finally { await fx.dispose(); }
});
test('NEWS-VAULT-01: draft preview/cancel write nothing, confirm writes atomically, owner readback and traversal protection', async () => {
  const fx = await fixture(); const prevVault = process.env.WB_VAULT_DRAFT_DIR; const vaultDir = join(fx.tmp, 'vault-drafts');
  process.env.WB_VAULT_DRAFT_DIR = vaultDir;
  try {
    const base = 'http://127.0.0.1/api/news/news_a';
    await fx.api.app.request(`${base}/state`, { method: 'POST', headers: auth(fx.owner), body: JSON.stringify({ notes: '我的个人批注 Alpha', addHighlight: { text: '关键句子', note: '摘录批注 Alpha' } }) });
    const draftRes = await fx.api.app.request(`${base}/vault/draft`, { headers: auth(fx.owner) });
    assert.equal(draftRes.status, 200);
    const { draft, notice } = await readJson<{ ok: boolean; draft: string; notice: string }>(draftRes);
    for (const expected of ['合成新闻 Alpha', '合成源', 'https://news.example/a', '摘要 Alpha', '概述 Alpha', '关键句子', '摘录批注 Alpha', '我的个人批注 Alpha', '正文 Alpha']) assert.ok(draft.includes(expected), `draft missing ${expected}`);
    assert.match(notice, /本地.*草稿目录/); assert.match(draft, /Obsidian/); assert.equal(existsSync(vaultDir), false, 'preview must not create draft dir');
    const before = await readJson<{ item: { archived: boolean; vaultDraftPath?: string } }>(await fx.api.app.request(base, { headers: auth(fx.owner) }));
    assert.equal(before.item.archived, false); assert.equal(before.item.vaultDraftPath ?? '', '');
    for (const body of [{}, { confirmed: false, draft }]) assert.equal((await fx.api.app.request(`${base}/vault/confirm`, { method: 'POST', headers: auth(fx.owner), body: JSON.stringify(body) })).status, 400);
    assert.equal(existsSync(vaultDir), false, 'unconfirmed/cancel path must not write');
    const confirmRes = await fx.api.app.request(`${base}/vault/confirm`, { method: 'POST', headers: auth(fx.owner), body: JSON.stringify({ confirmed: true, draft }) });
    assert.equal(confirmRes.status, 200);
    const confirmed = await readJson<{ ok: boolean; path: string; state: { archived: boolean; vaultDraftPath: string; vaultSavedAt: string } }>(confirmRes);
    assert.deepEqual([confirmed.ok, confirmed.state.archived], [true, true]); assert.equal(confirmed.state.vaultDraftPath, confirmed.path); assert.ok(confirmed.state.vaultSavedAt);
    assert.ok(confirmed.path.startsWith(vaultDir)); assert.equal(readFileSync(confirmed.path, 'utf8'), draft); assert.deepEqual(filesUnder(vaultDir), [confirmed.path]);
    const savedRes = await fx.api.app.request(`${base}/vault/saved`, { headers: auth(fx.owner) }); assert.equal(savedRes.status, 200);
    const saved = await readJson<{ path: string; content: string; savedAt: string }>(savedRes);
    assert.deepEqual([saved.path, saved.content, saved.savedAt], [confirmed.path, draft, confirmed.state.vaultSavedAt]);
    assert.equal((await fx.api.app.request(`${base}/vault/saved`, { headers: auth(fx.member) })).status, 404);
    const refreshed = await readJson<{ item: { archived: boolean; vaultDraftPath: string; vaultSavedAt: string } }>(await fx.api.app.request(base, { headers: auth(fx.owner) }));
    assert.deepEqual([refreshed.item.archived, refreshed.item.vaultDraftPath, refreshed.item.vaultSavedAt], [true, confirmed.path, confirmed.state.vaultSavedAt]);
    const list = await readJson<{ items: Array<{ id: string; archived: boolean }> }>(await fx.api.app.request('http://127.0.0.1/api/news', { headers: auth(fx.owner) }));
    assert.deepEqual([list.items.find((i) => i.id === 'news_a')!.archived, list.items.find((i) => i.id === 'news_b')!.archived], [true, false]);
    const secretFile = join(fx.tmp, 'outside-secret.md'); writeFileSync(secretFile, 'OUTSIDE_SECRET');
    for (const bad of ['../outside-secret.md', secretFile, join(vaultDir, '..', 'outside-secret.md')]) assert.equal(resolveVaultDraftPath(bad, vaultDir), null, bad);
    let symlinked = false; try { symlinkSync(secretFile, join(vaultDir, 'escape.md')); symlinked = true; } catch { /* symlink unavailable */ }
    if (symlinked) assert.equal(resolveVaultDraftPath(join(vaultDir, 'escape.md'), vaultDir), null);
    fx.db.prepare('UPDATE news_user_states SET state_json = ? WHERE user_id = (SELECT id FROM users WHERE username = ?) AND item_id = ?').run(JSON.stringify({ archived: true, vaultDraftPath: '../outside-secret.md', vaultSavedAt: confirmed.state.vaultSavedAt }), 'news-owner', 'news_a');
    const blocked = await fx.api.app.request(`${base}/vault/saved`, { headers: auth(fx.owner) });
    assert.ok([400, 403, 404].includes(blocked.status)); assert.equal((await blocked.text()).includes('OUTSIDE_SECRET'), false);
    assert.equal(defaultVaultDraftDir({ WB_DB_PATH: join(fx.tmp, 'data', 'wb.sqlite') }), join(fx.tmp, 'data', 'vault-drafts'));
    assert.equal(defaultVaultDraftDir({ WB_DB_PATH: join(fx.tmp, 'data', 'wb.sqlite'), WB_VAULT_DRAFT_DIR: vaultDir }), vaultDir);
  } finally { if (prevVault === undefined) delete process.env.WB_VAULT_DRAFT_DIR; else process.env.WB_VAULT_DRAFT_DIR = prevVault; await fx.dispose(); }
});
test('NEWS-VAULT-01: AI knowledge value uses unified relay, persists result, offline/failed replies never fabricate', async () => {
  const fx = await fixture();
  try {
    const urlBase = 'http://127.0.0.1/api/news';
    const okRes = await fx.api.app.request(`${urlBase}/news_b/value`, { method: 'POST', headers: auth(fx.owner), body: '{}' });
    assert.equal(okRes.status, 200);
    const okBody = await readJson<{ ok: boolean; value: { level: string; reason: string; evaluatedAt?: string }; state: { archived: boolean; knowledgeValue?: { level: string; reason: string } } }>(okRes);
    assert.deepEqual([okBody.ok, okBody.value.level, okBody.value.reason, okBody.state.archived, okBody.state.knowledgeValue?.level], [true, 'high', '覆盖长期知识，值得归档。', false, 'high']);
    assert.ok(okBody.value.evaluatedAt); assert.equal(fx.calls.length, 1);
    const promptText = fx.calls[0]!.messages.map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
    assert.match(promptText, /合成新闻 Beta/); assert.match(promptText, /不可信/);
    const valueOf = async (tok: string, id: string) => (await readJson<{ item: { knowledgeValue?: { level: string; reason: string } | null } }>(await fx.api.app.request(`${urlBase}/${id}`, { headers: auth(tok) }))).item.knowledgeValue ?? null;
    assert.deepEqual(await valueOf(fx.owner, 'news_b'), { level: 'high', reason: '覆盖长期知识，值得归档。', evaluatedAt: okBody.value.evaluatedAt });
    assert.equal(await valueOf(fx.member, 'news_b'), null);
    fx.setOnline(false);
    const offline = await fx.api.app.request(`${urlBase}/news_c/value`, { method: 'POST', headers: auth(fx.owner), body: '{}' });
    assert.equal(offline.status, 503);
    const offlineBody = await readJson<{ ok: boolean; code: string; error: string }>(offline);
    assert.deepEqual([offlineBody.ok, offlineBody.code], [false, 'relay_offline']); assert.match(offlineBody.error, /不可用|离线/);
    assert.equal(fx.calls.length, 1); assert.equal(await valueOf(fx.owner, 'news_c'), null);
    fx.setOnline(true); fx.setReply('我觉得还行，但这不是 JSON。');
    const bad = await fx.api.app.request(`${urlBase}/news_c/value`, { method: 'POST', headers: auth(fx.owner), body: '{}' });
    assert.equal(bad.status, 502); const badBody = await readJson<{ ok: boolean; code: string }>(bad);
    assert.deepEqual([badBody.ok, badBody.code], [false, 'ai_failed']);
    assert.equal(await valueOf(fx.owner, 'news_c'), null);
    assert.deepEqual(parseKnowledgeValueReply('{"level":"medium","reason":"一般"}'), { level: 'medium', reason: '一般' });
    assert.equal(parseKnowledgeValueReply('not json'), null);
    const md = buildVaultDraftMarkdown({ id: 'news_x', title: '标题', source: '源', category: '类', publishedAt: NOW.toISOString(), url: 'https://news.example/x', summary: '摘要', overview: '', analysis: '', body: '', tags: [], notes: '' }, { notes: '批注', highlights: [{ id: 'h1', text: '摘录', note: '注' }] });
    for (const expected of ['标题', '摘录', '批注']) assert.ok(md.includes(expected));
  } finally { await fx.dispose(); }
});
test('NEWS-VAULT-01: archive-note adds a note and marks archived without writing vault drafts', async () => {
  const fx = await fixture(); const prevVault = process.env.WB_VAULT_DRAFT_DIR; const vaultDir = join(fx.tmp, 'vault-drafts');
  process.env.WB_VAULT_DRAFT_DIR = vaultDir;
  try {
    const res = await fx.api.app.request('http://127.0.0.1/api/news/news_c/archive-note', { method: 'POST', headers: auth(fx.owner), body: '{}' });
    assert.equal(res.status, 200);
    const body = await readJson<{ ok: boolean; note: { id?: string } | null; state: { archived: boolean; vaultDraftPath?: string } }>(res);
    assert.deepEqual([body.ok, Boolean(body.note), body.state.archived, body.state.vaultDraftPath ?? ''], [true, true, true, '']);
    assert.equal(filesUnder(vaultDir).length, 0); assert.equal(existsSync(vaultDir), false);
    const list = await readJson<{ items: Array<{ id: string; archived: boolean }> }>(await fx.api.app.request('http://127.0.0.1/api/news', { headers: auth(fx.owner) }));
    assert.deepEqual([list.items.find((i) => i.id === 'news_c')!.archived, list.items.find((i) => i.id === 'news_a')!.archived], [true, false]);
    assert.ok((await (await fx.api.app.request('http://127.0.0.1/api/notes', { headers: auth(fx.owner) })).text()).includes('合成新闻 Gamma'));
    assert.equal((await fx.api.app.request('http://127.0.0.1/api/news/news_c/vault/saved', { headers: auth(fx.owner) })).status, 404);
  } finally { if (prevVault === undefined) delete process.env.WB_VAULT_DRAFT_DIR; else process.env.WB_VAULT_DRAFT_DIR = prevVault; await fx.dispose(); }
});
test('NEWS-VAULT-01: Windows backslash separators read back safely while traversal stays blocked', async () => {
  const fx = await fixture(); const prevVault = process.env.WB_VAULT_DRAFT_DIR; const vaultDir = join(fx.tmp, 'vault-drafts');
  process.env.WB_VAULT_DRAFT_DIR = vaultDir;
  try {
    const base = 'http://127.0.0.1/api/news/news_a';
    const draft = '# 标题\n\n正文内容';
    const confirmRes = await fx.api.app.request(`${base}/vault/confirm`, { method: 'POST', headers: auth(fx.owner), body: JSON.stringify({ confirmed: true, draft }) });
    assert.equal(confirmRes.status, 200);
    const confirmed = await readJson<{ path: string; relativePath: string; state: { vaultSavedAt: string } }>(confirmRes);
    const absBackslash = confirmed.path.replace(/\//g, '\\');
    const relBackslash = confirmed.relativePath.replace(/\//g, '\\');
    let slashIdx = 0; const mixed = confirmed.path.replace(/\//g, () => (slashIdx++ % 2 === 0 ? '\\' : '/'));
    for (const good of [confirmed.path, absBackslash, mixed, relBackslash]) {
      const resolved = resolveVaultDraftPath(good, vaultDir);
      assert.ok(resolved, `expected safe resolution for ${good}`);
      assert.equal(readFileSync(resolved, 'utf8'), draft);
    }
    fx.db.prepare('UPDATE news_user_states SET state_json = ? WHERE user_id = (SELECT id FROM users WHERE username = ?) AND item_id = ?').run(JSON.stringify({ archived: true, vaultDraftPath: absBackslash, vaultSavedAt: confirmed.state.vaultSavedAt }), 'news-owner', 'news_a');
    const savedRes = await fx.api.app.request(`${base}/vault/saved`, { headers: auth(fx.owner) });
    assert.equal(savedRes.status, 200);
    const saved = await readJson<{ path: string; content: string }>(savedRes);
    assert.deepEqual([saved.path, saved.content], [absBackslash, draft]);
    const secretFile = join(fx.tmp, 'outside-secret.md'); writeFileSync(secretFile, 'OUTSIDE_SECRET');
    const backslashOutside = secretFile.replace(/\//g, '\\');
    const traversal = ['..\\outside-secret.md', '..\\..\\outside-secret.md', 'u-test\\..\\..\\outside-secret.md', backslashOutside, `${vaultDir.replace(/\//g, '\\')}\\..\\outside-secret.md`, `..\\${String.fromCharCode(0)}escape.md`, '', '   '];
    for (const bad of traversal) assert.equal(resolveVaultDraftPath(bad, vaultDir), null, bad);
    let symlinked = false; try { symlinkSync(secretFile, join(vaultDir, 'escape.md')); symlinked = true; } catch { /* symlink unavailable */ }
    if (symlinked) assert.equal(resolveVaultDraftPath(join(vaultDir, 'escape.md').replace(/\//g, '\\'), vaultDir), null);
    for (const badPath of ['..\\outside-secret.md', backslashOutside]) {
      fx.db.prepare('UPDATE news_user_states SET state_json = ? WHERE user_id = (SELECT id FROM users WHERE username = ?) AND item_id = ?').run(JSON.stringify({ archived: true, vaultDraftPath: badPath, vaultSavedAt: confirmed.state.vaultSavedAt }), 'news-owner', 'news_a');
      const blocked = await fx.api.app.request(`${base}/vault/saved`, { headers: auth(fx.owner) });
      assert.ok([400, 403, 404].includes(blocked.status)); assert.equal((await blocked.text()).includes('OUTSIDE_SECRET'), false);
    }
  } finally { if (prevVault === undefined) delete process.env.WB_VAULT_DRAFT_DIR; else process.env.WB_VAULT_DRAFT_DIR = prevVault; await fx.dispose(); }
});
