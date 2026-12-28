#!/usr/bin/env node
/**
 * wb-040 事项16 片4a 真实无头 Chromium 交互验收（本地 API 回环 + 打包前端）。
 * 覆盖：切会话延迟响应历史/活动任务恢复、503 切页往返重试仅回填、422 同页草稿保留不重发、
 * Escape 关浮条后切会话清理 DOM 选区、任务标题拖选不误开编辑窗与单击编辑保存。
 * 用法：npm run build:api && npm run build:web && node scripts/wb040-selection-s4a-interactive-check.mjs [--out-dir=...]
 */
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const outArg = process.argv.slice(2).find((a) => a.startsWith('--out-dir='));
const OUT_DIR = resolve(outArg ? outArg.slice('--out-dir='.length) : '/tmp/opencode/wb040-selection-s4a-interactive');
const RUNTIME_DIR = join(OUT_DIR, 'runtime');
const NEUTRAL_NOTICE = '无法确认选文来源，请重新选择。';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localYmd = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDaysYmd = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const hashPwd = (pwd) => {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(pwd, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$16384$8$1$${salt}$${derived}`;
};
const getFreePort = () => new Promise((res, rej) => {
  const srv = createNetServer(); srv.once('error', rej);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close((e) => (e ? rej(e) : res(port))); });
});
function cleanEnv(extra = {}) {
  const home = join(RUNTIME_DIR, 'home'); const tmp = join(RUNTIME_DIR, 'tmp');
  mkdirSync(home, { recursive: true }); mkdirSync(tmp, { recursive: true });
  return { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HOME: home, TMPDIR: tmp, ...extra };
}
async function waitFor(baseUrl, pred, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const res = await fetch(`${baseUrl}/health`); if (res.ok && (await pred(await res.json()))) return true; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error(`timeout waiting health ${baseUrl}`);
}
async function dragRect(page, rect, overshootRight = false) {
  if (!rect || rect.width < 8 || rect.height < 4) throw new Error(`invalid rect: ${JSON.stringify(rect)}`);
  const y = rect.y + rect.height / 2;
  const startX = rect.x + 2;
  const endX = overshootRight ? rect.x + rect.width + 12 : rect.x + Math.max(20, rect.width - 2);
  await page.mouse.move(startX, y); await page.mouse.down();
  await page.mouse.move(endX, y, { steps: 12 }); await page.mouse.up();
  await sleep(300);
  return page.evaluate(() => window.getSelection()?.toString() ?? '');
}
async function findVisibleTextRect(page, needle) {
  return page.evaluate((text) => {
    const visible = (el) => {
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const best = Array.from(document.querySelectorAll('span, div, p, strong, em, li, td, button, h1, h2, h3'))
      .filter((el) => visible(el) && (el.textContent || '').includes(text) && !['INPUT', 'TEXTAREA'].includes(el.tagName))
      .filter((el) => !Array.from(el.children).some((c) => (c.textContent || '').includes(text) && visible(c)))
      .map((el) => { const r = el.getBoundingClientRect(); return { el, area: r.width * r.height }; })
      .sort((a, b) => a.area - b.area)[0];
    if (!best) return null;
    best.el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = best.el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, needle);
}
async function main() {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const port = await getFreePort();
  const relayPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  const relayToken = `wb040_s4a_${randomBytes(8).toString('hex')}`;
  const dbPath = join(RUNTIME_DIR, `wb040-s4a-${Date.now()}.sqlite`);
  const TODAY = localYmd();
  const DAY2 = addDaysYmd(TODAY, 2);
  const MONDAY = addDaysYmd(TODAY, 1 - (new Date(`${TODAY}T00:00:00Z`).getUTCDay() || 7));
  const D_PILL = MONDAY === TODAY ? addDaysYmd(MONDAY, 1) : MONDAY;
  const M = {
    isoProject: 'S4A隔离项目-9001', normProject: 'S4A普通项目-9002',
    isoTask: 'S4A-ISO-TASK-9101', normTask: 'S4A-NORM-TASK-9102',
    histGlobal: 'HIST-GLOBAL-S4A-9201', histProject: 'HIST-PROJECT-S4A-9202',
    calMulti: 'S4C-MULTI-9501', calPool: 'S4C-POOL-9502', calTimed: 'S4C-TIMED-9503', calPill: 'S4C-PILL-9504',
  };
  const account = { username: 'wb040_s4a', password: 'SyntheticPass!040' };
  const serverLogs = [];
  let serverProc = null; let browser = null;
  let relayRunning = false; let relayLoop = null; let nextReplySpec = () => ({ text: 'S4A-DEFAULT-REPLY', hold: false });
  const relayReceived = []; const pendingReleases = [];
  const releaseRelay = () => { while (pendingReleases.length) pendingReleases.shift()(); };
  const startLoopbackWorker = async () => {
    relayRunning = true;
    const instanceId = 'inst_wb040_s4a_r2_0001';
    const headers = { Authorization: `Bearer ${relayToken}`, 'Content-Type': 'application/json', 'X-WB-Instance': instanceId };
    const catBody = JSON.stringify({
      defaultModel: 'mock/wb040-s4a', models: [{ id: 'mock/wb040-s4a', label: 'S4A Loopback', group: '主力' }],
      agent: { name: 's4a回环助手', agentDisplayName: 's4a回环助手', driver: 'loopback-s4a', version: '0.4.0', protocolVersion: '1.1', instanceId, capabilities: { memory: false, hostDocs: false, structuredOutput: false } },
    });
    const loop = async () => {
      let catalogReady = false;
      while (relayRunning) {
        try {
          if (!catalogReady) {
            const catRes = await fetch(`${relayUrl}/catalog`, { method: 'POST', headers, body: catBody });
            if (!catRes.ok) { await sleep(100); continue; }
            catalogReady = true;
          }
          const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 2500);
          const res = await fetch(`${relayUrl}/take?waitMs=1000`, { method: 'POST', headers, signal: ac.signal }).finally(() => clearTimeout(t));
          if (!relayRunning) break;
          if (res.status === 204 || !res.ok) { await sleep(80); continue; }
          const task = await res.json().catch(() => null);
          if (!task?.id) continue;
          relayReceived.push(task);
          const spec = nextReplySpec(task);
          if (spec.hold) await new Promise((r) => pendingReleases.push(r));
          if (!relayRunning) break;
          const body = spec.error ? { id: task.id, session: task.session, error: spec.error } : { id: task.id, session: task.session, text: spec.text };
          await fetch(`${relayUrl}/reply`, { method: 'POST', headers, body: JSON.stringify(body) });
        } catch { if (!relayRunning) break; await sleep(100); }
      }
    };
    relayLoop = loop(); await sleep(300);
  };
  const spawnServer = (extraEnv = {}) => {
    const proc = spawn(process.execPath, [join(ROOT, 'apps/api/dist/server.mjs')], {
      cwd: ROOT,
      env: cleanEnv({
        WB_HOST: '127.0.0.1', WB_PORT: String(port), WB_DB_PATH: dbPath, WB_STATIC_DIR: join(ROOT, 'apps/web/dist'),
        WB_RELAY_HOST: '127.0.0.1', WB_RELAY_PORT: String(relayPort), WB_RELAY_AGENT_TOKEN: relayToken,
        WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1', WB_EDITION: 'personal',
        WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1', WB_OUTBOUND_ALLOWED_HOSTS: '127.0.0.1,localhost', ...extraEnv,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => serverLogs.push(`[stdout] ${d.toString().trim()}`));
    proc.stderr.on('data', (d) => serverLogs.push(`[stderr] ${d.toString().trim()}`));
    return proc;
  };
  const results = { startedAt: new Date().toISOString(), today: TODAY, checks: [], pageErrors: [] };
  try {
    serverProc = spawnServer();
    await waitFor(baseUrl, () => true);
    const db = new DatabaseSync(dbPath);
    const ts = new Date().toISOString();
    const userId = 'usr_wb040_s4a';
    const moduleFlags = JSON.stringify({ calendar: true, news: true, learning: true, apps: true });
    const aiPolicy = JSON.stringify({ chat: true, directWrite: true, hostMemory: false, hostDocs: false, dailyLimit: 200, allowedModels: [] });
    db.prepare(
      `INSERT INTO users (id, tenant_id, username, display_name, password_hash, role, status, module_flags_json, ai_policy_json, created_at, updated_at) VALUES (?, 'default', ?, ?, ?, ?, 'active', ?, ?, ?, ?)`
    ).run(userId, account.username, '合成测试片4a', hashPwd(account.password), 'super_admin', moduleFlags, aiPolicy, ts, ts);
    const seed = (q, ...p) => db.prepare(q).run(...p);
    seed(`INSERT INTO projects (id, owner_id, name, client, progress_summary, next_step, status, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_iso_s4a', ?, ?, '合成隔离客户', 'S4A隔离进展文字', '隔离下一步', 'active', 'private', 'isolated', ?, ?)`, userId, M.isoProject, ts, ts);
    seed(`INSERT INTO projects (id, owner_id, name, client, progress_summary, next_step, status, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_norm_s4a', ?, ?, '合成普通客户', 'S4A普通进展文字', '普通下一步', 'active', 'private', 'normal', ?, ?)`, userId, M.normProject, ts, ts);
    seed(`INSERT INTO tasks (id, owner_id, project_id, title, status, priority, due_date, pinned_top3_date, created_at, updated_at) VALUES ('t_iso_s4a', ?, 'p_iso_s4a', ?, 'todo', '高', ?, ?, ?, ?)`, userId, M.isoTask, TODAY, TODAY, ts, ts);
    seed(`INSERT INTO tasks (id, owner_id, project_id, title, status, priority, due_date, pinned_top3_date, created_at, updated_at) VALUES ('t_norm_s4a', ?, 'p_norm_s4a', ?, 'todo', '中', ?, ?, ?, ?)`, userId, M.normTask, TODAY, TODAY, ts, ts);
    seed(`INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, start_time, end_time, all_day, created_at, updated_at) VALUES ('e_s4c_multi', ?, 'p_iso_s4a', ?, ?, ?, '', '', 1, ?, ?)`, userId, M.calMulti, TODAY, DAY2, ts, ts);
    seed(`INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, start_time, end_time, all_day, created_at, updated_at) VALUES ('e_s4c_pill', ?, 'p_norm_s4a', ?, ?, ?, '', '', 1, ?, ?)`, userId, M.calPill, D_PILL, D_PILL, ts, ts);
    seed(`INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, start_time, end_time, all_day, created_at, updated_at) VALUES ('e_s4c_timed', ?, 'p_norm_s4a', ?, ?, ?, '15:00', '16:00', 0, ?, ?)`, userId, M.calTimed, TODAY, TODAY, ts, ts);
    seed(`INSERT INTO tasks (id, owner_id, project_id, title, status, priority, due_date, scheduled_date, created_at, updated_at) VALUES ('t_s4c_pool', ?, 'p_iso_s4a', ?, 'todo', '高', ?, '', ?, ?)`, userId, M.calPool, TODAY, ts, ts);
    for (const [scope, text] of [['global', M.histGlobal], ['project:p_norm_s4a', M.histProject]]) {
      seed(`INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at) VALUES (?, ?, 'user', ?, '[]', ?)`, userId, scope, `${text}-USER`, ts);
      seed(`INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at) VALUES (?, ?, 'assistant', ?, '[]', ?)`, userId, scope, `${text}-ASSISTANT`, ts);
    }
    db.close();
    const exited = new Promise((r) => serverProc.once('exit', r));
    serverProc.kill('SIGTERM');
    await Promise.race([exited, sleep(3000)]);
    serverProc = spawnServer({ WB_RELAY_OWNER_USER_ID: userId });
    await waitFor(baseUrl, () => true);
    await startLoopbackWorker();
    await waitFor(baseUrl, (h) => Boolean(h.channelOnline) === true);
    browser = await chromium.launch({
      headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/local/bin/chromium',
      args: ['--no-sandbox', '--disable-dev-shm-usage'], env: cleanEnv(),
    });
    results.chromium = browser.version();
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    page.on('pageerror', (err) => results.pageErrors.push(String(err)));
    await page.route('**/*', (route) => {
      const url = route.request().url();
      return url.startsWith(baseUrl) || url.startsWith('data:') || url.startsWith('blob:') ? route.continue() : route.abort();
    });
    let delayedScopes = new Set();
    let delayGate = null;
    const armDelay = (scope) => {
      delayedScopes = new Set([scope]);
      let release = () => {};
      delayGate = new Promise((r) => { release = r; });
      return release;
    };
    const clearDelay = () => { delayedScopes = new Set(); delayGate = null; };
    const waitDelayed = async (scope) => {
      if (!delayedScopes.has(scope)) return;
      if (delayGate) await delayGate;
      await sleep(150);
    };
    let activeMockEnabled = false;
    let mockActiveHits = [];
    const activeJobFor = (scope) => {
      const known = scope === 'global' ? { id: 'job_global_old', detail: '旧会话活动任务' } : scope === 'project:p_norm_s4a' ? { id: 'job_project_new', detail: '新会话活动任务' } : null;
      if (!known) return null;
      return {
        id: known.id, jobId: known.id, scopeId: scope, kind: 'chat', status: 'running', stage: 'running', detail: known.detail,
        round: 1, elapsedMs: 0, startedAt: ts, updatedAt: ts, finishedAt: null, lastHeartbeatAt: 0,
        errorCode: '', errorMessage: '', cancelRequested: false, userMessageId: null, assistantMessageId: null, result: null,
      };
    };
    await page.route(/\/api\/ai\/chat(\?|$)/, async (route) => {
      const scope = new URL(route.request().url()).searchParams.get('scopeId') ?? 'global';
      await waitDelayed(scope);
      await route.continue();
    });
    await page.route(/\/api\/ai\/jobs\/active(\?|$)/, async (route) => {
      const scope = new URL(route.request().url()).searchParams.get('scopeId') ?? 'global';
      if (delayedScopes.has(scope)) mockActiveHits.push(scope);
      await waitDelayed(scope);
      if (activeMockEnabled) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, job: activeJobFor(scope) }) });
      } else {
        await route.continue();
      }
    });
    let failNext503 = false;
    let post202Gate = null;
    let releasePost202Fn = null;
    const armPost202Delay = () => {
      post202Gate = new Promise((r) => { releasePost202Fn = r; });
      return () => { const fn = releasePost202Fn; releasePost202Fn = null; post202Gate = null; fn?.(); };
    };
    const postAttempts = [];
    await page.route(/\/api\/ai\/jobs$/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      postAttempts.push(new Date().toISOString());
      if (failNext503) {
        failNext503 = false;
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, code: 'offline', error: '模拟 503 通道异常' }) });
      }
      if (post202Gate) {
        const gate = post202Gate;
        post202Gate = null;
        const response = await route.fetch();
        await gate;
        return route.fulfill({ response });
      }
      return route.continue();
    });
    const goView = async (label) => {
      await page.locator('.nav-item').filter({ hasText: label }).first().click();
      await sleep(450);
    };
    const reloadHome = async () => {
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      await page.waitForSelector('.sidebar, .nav-item', { timeout: 10000 });
      await sleep(350);
    };
    const selectProject = async () => {
      await goView('项目');
      await page.locator('.project-link').filter({ hasText: M.normProject }).first().click();
      await page.waitForSelector('.assistant-scope-btn:not([disabled])', { timeout: 5000 });
      await sleep(250);
    };
    const switchScopeByDomClick = async () => {
      await page.evaluate(() => { const el = document.querySelector('.assistant-scope-btn'); if (el instanceof HTMLElement) el.click(); });
    };
    const openQuoteFromTask = async () => {
      await goView('全部任务');
      const rect = await findVisibleTextRect(page, M.normTask);
      if (!rect) throw new Error('normal task title rect missing');
      const selected = (await dragRect(page, rect)).trim();
      if (!selected) throw new Error('drag selection empty');
      const btn = page.locator('.quote-toolbar-btn').first();
      await btn.waitFor({ state: 'visible', timeout: 3000 });
      await btn.click();
      await page.locator('.awareness-quote').first().waitFor({ state: 'visible', timeout: 4000 });
      return selected;
    };
    // Login
    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.waitForSelector(`#login-password`, { timeout: 10000 });
    if (!(await page.locator('#login-username').isVisible().catch(() => false))) {
      await page.locator('.login-switch-btn').first().click();
      await page.waitForSelector('#login-username', { timeout: 5000 });
    }
    await page.fill('#login-username', account.username);
    await page.fill(`#login-password`, account.password);
    await page.click('button.login-btn');
    await page.waitForSelector('.sidebar, .nav-item', { timeout: 10000 });
    await sleep(350);
    const checks = [];
    const check = async (name, fn) => {
      clearDelay(); activeMockEnabled = false; failNext503 = false; releasePost202Fn?.(); releasePost202Fn = null; post202Gate = null;
      try { await fn(); checks.push({ name, ok: true }); console.log(`[wb040-s4a] PASS ${name}`); }
      catch (err) { checks.push({ name, ok: false, error: err instanceof Error ? err.message : String(err) }); console.log(`[wb040-s4a] FAIL ${name}: ${err instanceof Error ? err.message : err}`); }
      finally { releasePost202Fn?.(); releasePost202Fn = null; post202Gate = null; releaseRelay(); }
    };
    // 1a. 全局 -> 项目：旧全局历史/活动任务延迟 150ms，新项目立即返回
    await check('scope-switch-history-active-old-global-delayed', async () => {
      activeMockEnabled = true;
      await reloadHome();
      const releaseOld = armDelay('global');
      try {
        await selectProject();
        await page.locator('.assistant-scope-btn').click();
        await page.waitForFunction(() => document.querySelector('.assistant-scope-btn')?.textContent?.includes('项目会话'), null, { timeout: 4000 });
        await page.locator('.chat-bubble').filter({ hasText: `${M.histProject}-ASSISTANT` }).first().waitFor({ state: 'visible', timeout: 4000 });
        await page.locator('.chat-job-progress').filter({ hasText: '新会话活动任务' }).first().waitFor({ state: 'visible', timeout: 4000 });
        releaseOld(); clearDelay(); await sleep(450);
        const paneText = await page.locator('.assistant-pane').innerText();
        if (!paneText.includes(`${M.histProject}-ASSISTANT`)) throw new Error('project history missing after old response released');
        if (paneText.includes(M.histGlobal)) throw new Error('old global history leaked into project session');
        if (!paneText.includes('新会话活动任务')) throw new Error('project active job missing after old response released');
        if (paneText.includes('旧会话活动任务')) throw new Error('old global active job leaked into project session');
      } finally { releaseOld(); clearDelay(); }
    });
    // 1b. 项目 -> 全局：旧项目延迟 150ms，新全局立即返回
    await check('scope-switch-history-active-old-project-delayed', async () => {
      activeMockEnabled = true;
      await reloadHome();
      await selectProject();
      const releaseOld = armDelay('project:p_norm_s4a');
      try {
        await page.locator('.assistant-scope-btn').click(); // global -> project (delayed)
        await page.waitForTimeout(250);
        await page.locator('.assistant-scope-btn').click(); // project -> global (immediate)
        await page.locator('.chat-bubble').filter({ hasText: `${M.histGlobal}-ASSISTANT` }).first().waitFor({ state: 'visible', timeout: 4000 });
        await page.locator('.chat-job-progress').filter({ hasText: '旧会话活动任务' }).first().waitFor({ state: 'visible', timeout: 2000 });
        releaseOld(); clearDelay(); await sleep(450);
        const paneText = await page.locator('.assistant-pane').innerText();
        if (!paneText.includes(`${M.histGlobal}-ASSISTANT`)) throw new Error('global history missing after old project response released');
        if (paneText.includes(M.histProject)) throw new Error('old project history leaked into global session');
        if (paneText.includes('新会话活动任务')) throw new Error('old project active job leaked into global session');
      } finally { releaseOld(); clearDelay(); }
    });
    // 2. 503 切页往返重试仅回填不提交
    await check('503-cross-view-retry-prefills-without-post', async () => {
      await reloadHome();
      await openQuoteFromTask();
      const question = 'S4A-503-切页回填纯问题';
      const composer = page.locator('textarea[aria-label="向助手提问"]').first();
      await composer.fill(question);
      const before = postAttempts.length;
      failNext503 = true;
      await page.locator('.assistant-send').first().click();
      await page.locator('[data-failed-bubble="true"]').filter({ hasText: question }).first().waitFor({ state: 'visible', timeout: 4000 });
      if (postAttempts.length - before !== 1) throw new Error(`expected 1 failed POST, saw ${postAttempts.length - before}`);
      await goView('今日聚焦');
      await goView('全部任务');
      const attemptsBeforeRetry = postAttempts.length;
      await page.locator('[data-retry-failed="true"]').first().click();
      await sleep(450);
      if (postAttempts.length !== attemptsBeforeRetry) throw new Error('retry after cross-view navigation sent a POST');
      const value = await composer.inputValue();
      if (value !== question) throw new Error(`composer prefills wrong text: ${JSON.stringify(value)}`);
      if ((await page.locator('.awareness-quote').count()) !== 0) throw new Error('stale quote chip still present after retry prefill');
      if ((await page.locator('[data-failed-bubble="true"]').count()) !== 0) throw new Error('failed draft bubble not removed after prefill');
    });
    // 3. 422 保留可编辑草稿不自动重发
    await check('422-keeps-draft-without-auto-resend', async () => {
      await reloadHome();
      await openQuoteFromTask();
      const db2 = new DatabaseSync(dbPath);
      db2.prepare('UPDATE tasks SET version = version + 1 WHERE id = ?').run('t_norm_s4a');
      db2.close();
      const question = 'S4A-422-中性提示保留问题';
      const composer = page.locator('textarea[aria-label="向助手提问"]').first();
      await composer.fill(question);
      const before = postAttempts.length;
      await page.locator('.assistant-send').first().click();
      await page.locator('[data-ai-job-notice="true"]').filter({ hasText: NEUTRAL_NOTICE }).first().waitFor({ state: 'visible', timeout: 4000 });
      await sleep(500);
      if (postAttempts.length - before !== 1) throw new Error(`422 issued extra POST: ${postAttempts.length - before}`);
      if ((await composer.inputValue()) !== question) throw new Error('422 did not keep editable question draft');
      if ((await page.locator('.awareness-quote').count()) !== 0) throw new Error('422 did not clear stale quote chip');
      if ((await page.locator('[data-failed-bubble="true"]').count()) !== 0) throw new Error('422 should not create retry failed bubble');
    });
    // 4. Escape 关浮条后切会话清理残留 DOM 选区
    await check('escape-then-session-switch-clears-dom-selection', async () => {
      await reloadHome();
      await selectProject();
      const rect = await findVisibleTextRect(page, '进展与下一步');
      if (!rect) throw new Error('project detail heading missing');
      const selected = (await dragRect(page, rect)).trim();
      if (!selected) throw new Error('selection before Escape empty');
      await page.locator('.quote-toolbar-btn').first().waitFor({ state: 'visible', timeout: 3000 });
      await page.keyboard.press('Escape');
      await page.locator('.quote-toolbar-btn').first().waitFor({ state: 'hidden', timeout: 2000 });
      const beforeSwitch = (await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim();
      if (!beforeSwitch) throw new Error('selection unexpectedly cleared before session switch');
      await switchScopeByDomClick();
      await page.waitForFunction(() => document.querySelector('.assistant-scope-btn')?.textContent?.includes('项目会话'), null, { timeout: 4000 });
      await sleep(250);
      const afterSwitch = (await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim();
      if (afterSwitch) throw new Error(`residual DOM selection remained after session switch: ${JSON.stringify(afterSwitch)}`);
    });
    // 5. 任务标题拖选 vs 单击对照
    await check('task-title-drag-vs-click-edit', async () => {
      await reloadHome();
      await goView('全部任务');
      const rect = await findVisibleTextRect(page, M.normTask);
      if (!rect) throw new Error('task title missing');
      const selected = (await dragRect(page, rect)).trim();
      if (!selected) throw new Error('task title drag selection empty');
      await page.locator('.quote-toolbar-btn').first().waitFor({ state: 'visible', timeout: 3000 });
      await sleep(200);
      if ((await page.locator('.modal-backdrop[role="dialog"]').count()) !== 0) throw new Error('drag-selection opened task edit modal');
      await page.keyboard.press('Escape');
      await page.locator('.task-row .task-title').filter({ hasText: M.normTask }).first().click();
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"]').waitFor({ state: 'visible', timeout: 3000 });
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"] button[type="submit"]').click();
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"]').waitFor({ state: 'hidden', timeout: 4000 });
    });
    // 6. 今日聚焦任务标题同样拖选不误开编辑窗、单击可编辑
    await check('today-focus-title-drag-vs-click-edit', async () => {
      await reloadHome();
      await goView('今日聚焦');
      const rect = await findVisibleTextRect(page, M.normTask);
      if (!rect) throw new Error('focus task title missing');
      const selected = (await dragRect(page, rect)).trim();
      if (!selected) throw new Error('focus task drag selection empty');
      await page.locator('.quote-toolbar-btn').first().waitFor({ state: 'visible', timeout: 3000 });
      if ((await page.locator('.modal-backdrop[role="dialog"]').count()) !== 0) throw new Error('focus drag-selection opened edit modal');
      await page.keyboard.press('Escape');
      await page.locator('.focus-item .focus-title').filter({ hasText: M.normTask }).first().click();
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"]').waitFor({ state: 'visible', timeout: 3000 });
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"] button').filter({ hasText: '取消' }).click();
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"]').waitFor({ state: 'hidden', timeout: 3000 });
    });
    const editNormTaskAndSave = async () => {
      await page.locator('.task-row .task-title').filter({ hasText: M.normTask }).first().click();
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"]').waitFor({ state: 'visible', timeout: 3000 });
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"] button[type="submit"]').click();
      await page.locator('.modal-backdrop[aria-label="编辑任务详情"]').waitFor({ state: 'hidden', timeout: 4000 });
    };
    const waitRelayReceive = async (before, label) => {
      const deadline = Date.now() + 5000;
      while (relayReceived.length <= before && Date.now() < deadline) await sleep(80);
      if (relayReceived.length <= before) throw new Error(`relay did not receive ${label}`);
    };
    // 7. P1-1 回归：引用任务在途时来源更新，前台 visibilitychange / 终态（成功与失败）均不得重新收养或渲染旧结果
    await check('p1-1-stale-quoted-job-not-readopted-on-visibility-or-terminal', async () => {
      for (const mode of ['success', 'failed']) {
        await reloadHome(); await openQuoteFromTask();
        const receivedBefore = relayReceived.length;
        const staleMarker = mode === 'success' ? 'P1-1-STALE-SUCCESS-REPLY' : 'P1-1-STALE-FAIL-ERROR';
        nextReplySpec = () => (mode === 'success' ? { text: staleMarker, hold: true } : { error: staleMarker, hold: true });
        await page.locator('textarea[aria-label="向助手提问"]').first().fill(`P1-1-${mode}-引用提问`);
        await page.locator('.assistant-send').first().click();
        await page.locator('.chat-job-progress').first().waitFor({ state: 'visible', timeout: 4000 });
        await waitRelayReceive(receivedBefore, `quoted job (${mode})`);
        await editNormTaskAndSave();
        await page.locator('.chat-job-progress').first().waitFor({ state: 'hidden', timeout: 4000 });
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await sleep(450);
        if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error(`stale quoted job re-adopted on visibilitychange (${mode})`);
        await page.context().setOffline(true); await sleep(200);
        await page.context().setOffline(false); await sleep(1800);
        if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error(`stale quoted job re-adopted on sse reconnect (${mode})`);
        releaseRelay(); await sleep(800);
        if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error(`stale quoted job progress reappeared after terminal (${mode})`);
        if ((await page.locator('.assistant-pane').innerText()).includes(staleMarker)) throw new Error(`stale ${mode} terminal leaked into pane: ${staleMarker}`);
        if (mode === 'failed' && (await page.locator('[data-failed-bubble="true"]').count()) !== 0) throw new Error('stale failed bubble rendered');
      }
    });
    // 8. P1-2 回归：引用提问完成后，纯聊天在途期间编辑旧引用来源不得清掉纯聊天进度或丢失回复，且仅派发 1 次
    await check('p1-2-completed-quote-does-not-clear-subsequent-plain-chat', async () => {
      await reloadHome(); await openQuoteFromTask();
      nextReplySpec = () => ({ text: 'P1-2-QUOTED-DONE-REPLY', hold: false });
      await page.locator('textarea[aria-label="向助手提问"]').first().fill('P1-2-先完成引用提问');
      await page.locator('.assistant-send').first().click();
      await page.locator('.chat-bubble').filter({ hasText: 'P1-2-QUOTED-DONE-REPLY' }).first().waitFor({ state: 'visible', timeout: 6000 });
      const receivedBefore = relayReceived.length; const postsBefore = postAttempts.length;
      nextReplySpec = () => ({ text: 'P1-2-PLAIN-FINAL-REPLY', hold: true });
      await page.locator('textarea[aria-label="向助手提问"]').first().fill('P1-2-纯聊天在途问题');
      await page.locator('.assistant-send').first().click();
      await page.locator('.chat-job-progress').first().waitFor({ state: 'visible', timeout: 4000 });
      await waitRelayReceive(receivedBefore, 'plain chat job');
      await editNormTaskAndSave(); await sleep(450);
      if ((await page.locator('.chat-job-progress').count()) === 0) throw new Error('plain chat progress cleared when old quoted task updated');
      releaseRelay();
      await page.locator('.chat-bubble').filter({ hasText: 'P1-2-PLAIN-FINAL-REPLY' }).first().waitFor({ state: 'visible', timeout: 6000 });
      if (postAttempts.length - postsBefore !== 1) throw new Error(`expected 1 plain chat POST, saw ${postAttempts.length - postsBefore}`);
    });
    // 9. 片 4b 延迟 202 竞态回归（覆盖「改来源→前台恢复→晚到 202」与「前台恢复→改来源→晚到 202」）
    await check('s4b-delayed-202-race-both-orders', async () => {
      // Order A: 改来源 -> 前台恢复 -> 回环先完成 -> 晚到 202（不得显示过期回复或重绑进度）
      await reloadHome(); await openQuoteFromTask();
      const receivedA = relayReceived.length;
      const markerA = 'S4B-DELAYED-202-ORDER-A';
      nextReplySpec = () => ({ text: markerA, hold: true });
      const release202A = armPost202Delay();
      await page.locator('textarea[aria-label="向助手提问"]').first().fill('S4B-延迟202-顺序A');
      await page.locator('.assistant-send').first().click();
      await waitRelayReceive(receivedA, 'delayed-202 order A');
      await editNormTaskAndSave();
      await sleep(250);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await sleep(350);
      if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error('order A: stale job adopted on visibilitychange before 202');
      releaseRelay();
      await sleep(600);
      release202A();
      await sleep(600);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await sleep(350);
      if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error('order A: progress appeared after late 202');
      if ((await page.locator('.assistant-pane').innerText()).includes(markerA)) throw new Error(`order A: stale reply leaked into pane: ${markerA}`);
      // Order B: 前台恢复 -> 改来源 -> 晚到 202 -> 回环完成（不得卡进行中且不得显示过期回复）
      await reloadHome(); await openQuoteFromTask();
      const receivedB = relayReceived.length;
      const markerB = 'S4B-DELAYED-202-ORDER-B';
      nextReplySpec = () => ({ text: markerB, hold: true });
      const release202B = armPost202Delay();
      await page.locator('textarea[aria-label="向助手提问"]').first().fill('S4B-延迟202-顺序B');
      await page.locator('.assistant-send').first().click();
      await waitRelayReceive(receivedB, 'delayed-202 order B');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await sleep(350);
      await editNormTaskAndSave();
      await sleep(300);
      release202B();
      releaseRelay();
      await sleep(700);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await sleep(350);
      if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error('order B: stuck in progress after late 202');
      if (await page.locator('.assistant-send').first().isDisabled()) throw new Error('order B: send button stuck disabled');
      if ((await page.locator('.assistant-pane').innerText()).includes(markerB)) throw new Error(`order B: stale reply leaked into pane: ${markerB}`);
    });
    // 10. 片 4b r2 P1 反例：延迟 202 期间改来源后纯聊天触发 409 不得收养未知/失效引用任务，草稿与发送态正常
    await check('s4b-r2-delayed-202-409-plain-chat-no-readopt', async () => {
      await reloadHome(); await openQuoteFromTask();
      const receivedBefore = relayReceived.length;
      const staleMarker = 'S4B-R2-STALE-409-REPLY';
      nextReplySpec = () => ({ text: staleMarker, hold: true });
      const release202 = armPost202Delay();
      await page.locator('textarea[aria-label="向助手提问"]').first().fill('S4B-R2-延迟202带引用');
      await page.locator('.assistant-send').first().click();
      await waitRelayReceive(receivedBefore, 'delayed-202 409 quoted job');
      await editNormTaskAndSave(); await sleep(250);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await sleep(350);
      if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error('progress appeared on visibilitychange before 409');
      const plainDraft = 'S4B-R2-后续纯聊天草稿';
      const resp409 = page.waitForResponse((r) => r.url().endsWith('/api/ai/jobs') && r.request().method() === 'POST' && r.status() === 409, { timeout: 6000 });
      await page.locator('textarea[aria-label="向助手提问"]').first().fill(plainDraft);
      await page.locator('.assistant-send').first().click();
      await resp409; await sleep(450);
      if ((await page.locator('textarea[aria-label="向助手提问"]').first().inputValue()) !== plainDraft) throw new Error('plain chat draft lost on 409 with pending quote');
      if (await page.locator('.assistant-send').first().isDisabled()) throw new Error('send button stuck disabled after 409 with pending quote');
      if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error('409 adopted unknown/stale quoted job');
      releaseRelay(); await sleep(600);
      if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error('progress appeared after stale relay finished');
      if ((await page.locator('.assistant-pane').innerText()).includes(staleMarker)) throw new Error(`stale 409 reply leaked before 202: ${staleMarker}`);
      release202(); await sleep(600);
      if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error('progress appeared after delayed 202');
      if ((await page.locator('.assistant-pane').innerText()).includes(staleMarker)) throw new Error(`stale 409 reply leaked after 202: ${staleMarker}`);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await sleep(350);
      if ((await page.locator('.chat-job-progress').count()) !== 0) throw new Error('progress appeared on visibilitychange after 202');
      if ((await page.locator('.assistant-pane').innerText()).includes(staleMarker)) throw new Error(`stale 409 reply leaked after visibilitychange: ${staleMarker}`);
    });
    // 11. 片 4b r2 P1 对照：无未决引用时普通重复提交触发真实 409 须正常恢复进度并显示回复
    await check('s4b-r2-normal-409-recovers-progress-and-reply', async () => {
      await reloadHome();
      const receivedBefore = relayReceived.length;
      const normalMarker = 'S4B-R2-NORMAL-409-REPLY';
      nextReplySpec = () => ({ text: normalMarker, hold: true });
      const bgStatus = await page.evaluate(async () => {
        const res = await fetch('/api/ai/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scopeId: 'global', message: 'S4B-R2-普通任务占位' }) });
        return res.status;
      });
      if (bgStatus !== 202) throw new Error(`expected 202 for background plain job, got ${bgStatus}`);
      await waitRelayReceive(receivedBefore, 'normal 409 baseline job');
      const resp409 = page.waitForResponse((r) => r.url().endsWith('/api/ai/jobs') && r.request().method() === 'POST' && r.status() === 409, { timeout: 6000 });
      await page.locator('textarea[aria-label="向助手提问"]').first().fill('S4B-R2-触发普通409');
      await page.locator('.assistant-send').first().click();
      await resp409;
      await page.locator('.chat-job-progress').first().waitFor({ state: 'visible', timeout: 4000 });
      releaseRelay();
      await page.locator('.chat-bubble').filter({ hasText: normalMarker }).first().waitFor({ state: 'visible', timeout: 6000 });
    });
    // 12. 片 4b r2 P2 回归：桌面项目列表项目名真实鼠标局部拖选可浮出「问 AI」且不误跳详情，清选区后单击正常进详情
    await check('s4b-r2-project-list-name-drag-vs-click', async () => {
      await reloadHome(); await goView('项目');
      const link = page.locator('.project-link').filter({ hasText: M.normProject }).first();
      await link.waitFor({ state: 'visible', timeout: 4000 });
      const rect = await link.locator('[data-quote-body]').first().evaluate((el) => {
        const r = el.getClientRects()[0] ?? el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      if (!rect) throw new Error('project list name quote body rect missing');
      const partialRect = { x: rect.x, y: rect.y, width: Math.min(rect.width, 48), height: rect.height };
      const selected = (await dragRect(page, partialRect)).trim();
      if (!selected) throw new Error('project list name partial drag selection empty');
      await page.locator('.quote-toolbar-btn').first().waitFor({ state: 'visible', timeout: 3000 });
      if ((await link.count()) === 0) throw new Error('project list name drag navigated into detail');
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await page.keyboard.press('Escape'); await sleep(200);
      await link.click();
      await page.waitForSelector('.assistant-scope-btn:not([disabled])', { timeout: 5000 });
    });
    // 13-16. 片 4c 日历划词与编辑/拖拽排期/缩放共存（真实鼠标轨迹 + SQLite 落库核对）
    const queryRow = (sql, ...args) => {
      const d = new DatabaseSync(dbPath, { readOnly: true });
      try { return d.prepare(sql).get(...args); } finally { d.close(); }
    };
    const waitRow = async (sql, pred, args, label) => {
      const deadline = Date.now() + 4500;
      let row = null;
      while (Date.now() < deadline) { row = queryRow(sql, ...args); if (row && pred(row)) return row; await sleep(120); }
      throw new Error(`timeout waiting ${label}: ${JSON.stringify(row)}`);
    };
    const clearSel = async () => {
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await sleep(150);
    };
    const dragQuoteTitle = async (loc, ratio = 0.55) => {
      await loc.scrollIntoViewIfNeeded(); await sleep(80);
      const box = await loc.boundingBox();
      if (!box) throw new Error('calendar title box missing');
      return (await dragRect(page, { ...box, width: Math.max(20, Math.min(box.width * ratio, 64)) })).trim();
    };
    const assertNoDialog = async (label) => {
      const n = await page.locator('.modal-backdrop[role="dialog"]').count();
      if (n !== 0) throw new Error(`${label}: unexpected modal opened (${n})`);
    };
    const closeEventDetail = async () => {
      const dlg = page.locator('.modal-backdrop[aria-label="日程详情"]');
      await dlg.waitFor({ state: 'visible', timeout: 3000 });
      await dlg.locator('.modal-head .icon-btn').first().click();
      await dlg.waitFor({ state: 'hidden', timeout: 3000 });
    };
    await check('s4c-month-multiday-original-reverse-drag-vs-click', async () => {
      await reloadHome(); await goView('日历');
      await page.locator('[aria-label="月视图"]').first().click(); await sleep(500);
      const bar = page.locator('.cal-multiday-bar').filter({ hasText: M.calMulti }).first();
      const title = bar.locator('.cal-multiday-title');
      await title.waitFor({ state: 'visible', timeout: 4000 });
      for (const [k, v] of [['data-quote-entity-type', 'event'], ['data-quote-entity-id', 'e_s4c_multi'], ['data-quote-project-id', 'p_iso_s4a'], ['data-quote-field', 'title']]) {
        if ((await title.getAttribute(k)) !== v) throw new Error(`multiday title ${k} mismatch`);
      }
      if ((await title.getAttribute('data-quote-isolated')) !== null || (await bar.getAttribute('data-quote-isolated')) !== null) throw new Error('client isolated flag present');
      const tb = await title.boundingBox(), bb = await bar.boundingBox();
      const y = tb.y + tb.height / 2;
      await page.mouse.move(tb.x + 10, y); await page.mouse.down();
      await page.mouse.move(bb.x + bb.width + 12, y, { steps: 14 }); await page.mouse.up(); await sleep(300);
      const sel1 = (await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim();
      if (!sel1 || !M.calMulti.includes(sel1)) throw new Error(`original overshoot invalid selection: ${JSON.stringify(sel1)}`);
      await page.locator('.quote-toolbar-btn').first().waitFor({ state: 'visible', timeout: 3000 });
      await assertNoDialog('month multiday original overshoot');
      await clearSel();
      await page.mouse.move(bb.x + bb.width + 12, y); await page.mouse.down();
      await page.mouse.move(tb.x + 3, y, { steps: 14 }); await page.mouse.up(); await sleep(300);
      const sel2 = (await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim();
      if (!sel2 || !M.calMulti.includes(sel2)) throw new Error(`reverse selection invalid: ${JSON.stringify(sel2)}`);
      await assertNoDialog('month multiday reverse');
      await clearSel();
      await title.click();
      await closeEventDetail();
    });
    await check('s4c-pool-card-select-click-and-real-drag-schedule', async () => {
      try {
        await page.setViewportSize({ width: 1680, height: 1000 });
        await reloadHome(); await goView('日历');
        await page.locator('[aria-label="月视图"]').first().click(); await sleep(450);
        if (!(await page.locator('.cal-pool-pane').isVisible().catch(() => false))) {
          await page.locator('.cal-pool-toggle').first().click();
          await page.locator('.cal-pool-pane').waitFor({ state: 'visible', timeout: 4000 });
        }
        await sleep(200);
        const card = page.locator('.cal-pool-card[data-pool-task-id="t_s4c_pool"]').first();
        const title = card.locator('.cal-pool-title');
        const sel = await dragQuoteTitle(title, 0.6);
        if (!sel || !M.calPool.includes(sel)) throw new Error(`pool title drag selection invalid: ${JSON.stringify(sel)}`);
        await assertNoDialog('pool title drag');
        if ((await card.getAttribute('draggable')) !== 'true') throw new Error('pool card draggable not restored after text drag');
        const rowAfterTextDrag = queryRow('SELECT scheduled_date FROM tasks WHERE id = ?', 't_s4c_pool');
        if (!rowAfterTextDrag || rowAfterTextDrag.scheduled_date !== '') throw new Error(`text drag unexpectedly scheduled pool task: ${JSON.stringify(rowAfterTextDrag)}`);
        await clearSel();
        await title.click();
        const schedDlg = page.locator('[role="dialog"][aria-label="排入日程时段"]');
        await schedDlg.waitFor({ state: 'visible', timeout: 3000 });
        await schedDlg.locator('.modal-foot button').filter({ hasText: '取消' }).first().click();
        await schedDlg.waitFor({ state: 'hidden', timeout: 3000 });
        await clearSel();
        const dropDate = addDaysYmd(TODAY, 4);
        const cell = page.locator(`.cal-month-cell[data-date="${dropDate}"]`).first();
        await cell.scrollIntoViewIfNeeded(); await sleep(100);
        const metaBox = await card.locator('.task-meta').first().boundingBox();
        const cb = await cell.boundingBox();
        await page.mouse.move(metaBox.x + 4, metaBox.y + metaBox.height / 2); await page.mouse.down();
        await page.mouse.move(metaBox.x + 18, metaBox.y + 4, { steps: 4 });
        await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2, { steps: 24 });
        await page.mouse.up();
        await waitRow('SELECT scheduled_date FROM tasks WHERE id = ?', (r) => r.scheduled_date === dropDate, ['t_s4c_pool'], `pool drag to ${dropDate}`);
        await assertNoDialog('pool drag-and-drop');
      } finally {
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    });
    await check('s4c-week-timed-select-click-resize-and-real-drag-move', async () => {
      await reloadHome(); await goView('日历');
      await page.locator('[aria-label="周视图"]').first().click(); await sleep(500);
      const block = page.locator('.cal-time-block[data-entity-id="e_s4c_timed"]').first();
      const title = block.locator('.cal-time-block-title');
      const sel = await dragQuoteTitle(title, 0.6);
      if (!sel || !M.calTimed.includes(sel)) throw new Error(`timed title selection invalid: ${JSON.stringify(sel)}`);
      await assertNoDialog('week timed title drag');
      const before = queryRow('SELECT start_date, start_time, end_time FROM events WHERE id = ?', 'e_s4c_timed');
      if (!before || before.start_date !== TODAY || before.start_time !== '15:00' || before.end_time !== '16:00') throw new Error(`text selection mutated event: ${JSON.stringify(before)}`);
      if ((await block.getAttribute('draggable')) !== 'true') throw new Error('timed block draggable not restored');
      await clearSel();
      await title.click();
      await closeEventDetail();
      // 缩放共存：底部手柄下拖 2 个 15min 槽位 -> 16:30
      const handle = block.locator('[data-resize-handle="bottom"]');
      await handle.scrollIntoViewIfNeeded(); await sleep(80);
      const hb = await handle.boundingBox();
      const colBox = await page.locator(`.cal-day-column[data-col-date="${TODAY}"]`).first().boundingBox();
      const slotPx = colBox.height / 96;
      await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2); await page.mouse.down();
      await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2 + slotPx * 2, { steps: 8 });
      await page.mouse.up();
      await waitRow('SELECT end_time FROM events WHERE id = ?', (r) => r.end_time === '16:30', ['e_s4c_timed'], 'resize to 16:30');
      await assertNoDialog('resize handle');
      // 非标题时间元信息手柄拖拽改期到 11:00（标题与落点同时在滚动视口内）
      await page.evaluate(() => { const s = document.querySelector('.cal-time-scroll'); if (s) s.scrollTop = 44 * 14 - 60; });
      await sleep(200);
      const metaBox = await block.locator('.cal-time-block-meta').first().boundingBox();
      const cb2 = await page.locator(`.cal-day-column[data-col-date="${TODAY}"]`).first().boundingBox();
      const scBox = await page.locator('.cal-time-scroll').boundingBox();
      const targetY = cb2.y + 44 * slotPx + slotPx * 0.3;
      if (metaBox.y < scBox.y || metaBox.y > scBox.y + scBox.height || targetY < scBox.y || targetY > scBox.y + scBox.height) throw new Error('drag endpoints outside scroll viewport');
      await page.mouse.move(metaBox.x + 8, metaBox.y + metaBox.height / 2); await page.mouse.down();
      await page.mouse.move(metaBox.x + 20, metaBox.y - 6, { steps: 4 });
      await page.mouse.move(cb2.x + cb2.width / 2, targetY, { steps: 20 });
      await page.mouse.up();
      await waitRow('SELECT start_time FROM events WHERE id = ?', (r) => r.start_time === '11:00', ['e_s4c_timed'], 'timed block move to 11:00');
      await assertNoDialog('timed block drag move');
    });
    await check('s4c-month-pill-and-week-all-day-select-vs-click', async () => {
      await reloadHome(); await goView('日历');
      await page.locator('[aria-label="月视图"]').first().click(); await sleep(500);
      const pillTitle = page.locator(`.cal-month-cell[data-date="${D_PILL}"] .cal-month-pill`).filter({ hasText: M.calPill }).first().locator('.cal-month-pill-title');
      const sel1 = await dragQuoteTitle(pillTitle, 0.7);
      if (!sel1 || !M.calPill.includes(sel1)) throw new Error(`month pill selection invalid: ${JSON.stringify(sel1)}`);
      await assertNoDialog('month single-day pill drag');
      await clearSel();
      await pillTitle.click(); await closeEventDetail();
      await page.locator('[aria-label="周视图"]').first().click(); await sleep(500);
      const adTitle = page.locator('.cal-allday-row .cal-month-pill').filter({ hasText: M.calPill }).first().locator('.cal-month-pill-title');
      const sel2 = await dragQuoteTitle(adTitle, 0.7);
      if (!sel2 || !M.calPill.includes(sel2)) throw new Error(`week all-day selection invalid: ${JSON.stringify(sel2)}`);
      await assertNoDialog('week all-day bar drag');
      await clearSel();
      await adTitle.click(); await closeEventDetail();
    });
    results.checks = checks;
    results.summary = { total: checks.length, passed: checks.filter((c) => c.ok).length, failed: checks.filter((c) => !c.ok).length, pageErrors: results.pageErrors.length };
  } finally {
    relayRunning = false; releaseRelay();
    if (relayLoop) await Promise.race([relayLoop, sleep(2000)]).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill('SIGTERM'); await sleep(300);
      if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    results.finishedAt = new Date().toISOString();
    results.serverLogTail = serverLogs.slice(-20);
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`[wb040-s4a] results -> ${join(OUT_DIR, 'results.json')}`);
    console.log(`[wb040-s4a] summary: ${JSON.stringify(results.summary ?? null)}`);
  }
  const ok = Boolean(results.summary && results.summary.failed === 0 && results.summary.pageErrors === 0 && results.summary.total > 0);
  process.exitCode = ok ? 0 : 1;
}
const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((err) => { console.error('[wb040-s4a] fatal:', err); process.exitCode = 2; });
