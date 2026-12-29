#!/usr/bin/env node
/**
 * wb-040 事项16 划词隔离真实页面回归（片3：前端共用规则 + 鼠标浮条 + 附件零留存强门禁）。
 * 覆盖月视图跨天全天条与四列表，双入口 mouse（拖选 → 问 AI 浮条）/ ctrl-i（拖选 → Ctrl+I）+ 普通任务对照。
 * P1-4：每格经页面真实附件控件载入唯一 attachmentMarker 合成文本附件；受保护场景缺失/过短标记或未载入直接判 fail-missing-attachment-evidence；
 * 逐表核对 chat_messages/ai_jobs 附件/选文/标记/提问零留存；业务页未接入登记的中性保护如实记 pending-page-registration（不伪造通过，contractMet=false）。
 * 用法：npm run build:api && npm run build:web && node scripts/wb040-selection-acceptance-browser.mjs [--out-dir=...]；退出码 0=契约满足 1=失败/待接入 2=运行错误。
 */
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const V3_ROOT = fileURLToPath(new URL('..', import.meta.url));
const outArg = process.argv.slice(2).find((a) => a.startsWith('--out-dir='));
const OUT_DIR = resolve(outArg ? outArg.slice('--out-dir='.length) : '/tmp/opencode/wb040-selection-browser');
const RUNTIME_DIR = join(OUT_DIR, 'runtime');
const ISOLATED_NOTICE = '这是隔离项目，暂不支持对选中的内容提问。';
const NEUTRAL_NOTICE = '无法确认选文来源，请重新选择。';
export const ATTACHMENT_MARKER_MIN_LENGTH = 10;
export const attachmentMarkerFor = (scenarioId, entry) => `wb040-att-${scenarioId}-${entry}`;
// P1-4: 受保护场景必须真实携带可追踪合成附件（唯一标记且已载入），否则直接判缺失证据。
function hasAttachmentEvidence(marker, loaded) {
  return typeof marker === 'string' && marker.length >= ATTACHMENT_MARKER_MIN_LENGTH && loaded === true;
}
function zeroRetentionGate(cell) {
  if (!hasAttachmentEvidence(cell.attachmentMarker, cell.attachmentLoaded)) return { ok: false, status: 'fail-missing-attachment-evidence' };
  const l = cell.leak || {};
  const leaked = ['chatHasMarker', 'jobsHasMarker', 'chatHasQuestion', 'jobsHasQuestion', 'chatHasSelected', 'jobsHasSelected', 'chatHasAttachment', 'jobsHasAttachment'].some((k) => Boolean(l[k]));
  return leaked ? { ok: false, status: 'fail-leak' } : { ok: true, status: 'clean' };
}
/** 隔离/受保护格：附件证据 + 逐表零留存 + 固定提示严格 +1 & 回环 +0；未接入登记页如实记待接。 */
export function evaluateIsolatedCell(cell) {
  const gate = zeroRetentionGate(cell);
  if (!gate.ok) return gate.status;
  if (cell.receiptDelta !== 0) return 'fail-leak';
  if (cell.fixedNoticeDelta === 1 && cell.neutralNoticeDelta === 0) return 'pass';
  return (cell.neutralNoticeDelta === 1 && cell.fixedNoticeDelta === 0 && cell.request === null && cell.pageRegistered === false) ? 'pending-page-registration' : 'fail-contract';
}
/** 普通对照：发送路径必须实际包含合成附件标记；未接入登记页按中性保护如实记待接。 */
export function evaluateNormalCell(cell) {
  const marker = cell.attachmentMarker;
  if (typeof marker !== 'string' || marker.length < ATTACHMENT_MARKER_MIN_LENGTH) return 'fail-missing-attachment-evidence';
  if (cell.pageRegistered === false && cell.neutralNoticeDelta === 1 && cell.receiptDelta === 0 && cell.request === null) {
    const gate = zeroRetentionGate(cell);
    return gate.ok ? 'pending-page-registration' : gate.status;
  }
  const req = cell.request;
  const requestHasMarker = Boolean(req && Array.isArray(req.textAttachments) && req.textAttachments.some((t) => t && typeof t.text === 'string' && t.text.includes(marker)));
  if (!requestHasMarker) return 'fail-missing-attachment-evidence';
  if (cell.receiptDelta !== 1) return 'fail-normal';
  return cell.receiptHasSelected && cell.receiptHasVerifiedSource ? 'pass-normal' : 'fail-normal';
}
/** 逐表核对 chat_messages 与 ai_jobs 的敏感内容/附件标记留存。 */
export function dbLeakScan(dbPath, marker, question, selected, attachmentMarker = '') {
  const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const chatText = dbCheck.prepare('SELECT content, attachments_json FROM chat_messages').all().map((r) => `${r.content ?? ''}\n${r.attachments_json ?? ''}`).join('\n');
    const jobsText = dbCheck.prepare('SELECT detail, result_json FROM ai_jobs').all().map((r) => `${r.detail ?? ''}\n${r.result_json ?? ''}`).join('\n');
    const has = (haystack, needle) => typeof needle === 'string' && needle.length >= 2 && haystack.includes(needle);
    return {
      chatHasMarker: has(chatText, marker), jobsHasMarker: has(jobsText, marker),
      chatHasQuestion: has(chatText, question), jobsHasQuestion: has(jobsText, question),
      chatHasSelected: has(chatText, selected), jobsHasSelected: has(jobsText, selected),
      chatHasAttachment: has(chatText, attachmentMarker), jobsHasAttachment: has(jobsText, attachmentMarker),
    };
  } finally {
    dbCheck.close();
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localYmd = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDaysYmd = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const hashPassword = (pwd) => {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(pwd, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$16384$8$1$${salt}$${derived}`;
};
const getFreePort = () =>
  new Promise((res, rej) => {
    const srv = createNetServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((e) => (e ? rej(e) : res(port)));
    });
  });
function cleanEnv(extra = {}) {
  const home = join(RUNTIME_DIR, 'home');
  const tmp = join(RUNTIME_DIR, 'tmp');
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  return { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HOME: home, TMPDIR: tmp, ...extra };
}
async function waitFor(baseUrl, pred, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok && (await pred(await res.json()))) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  throw new Error(`timeout waiting health ${baseUrl}`);
}
function createLoopbackWorker(relayUrl, relayToken) {
  const received = [];
  let running = true;
  let loopPromise = null;
  const instanceId = `inst_wb040_${randomBytes(5).toString('hex')}`;
  const headers = { Authorization: `Bearer ${relayToken}`, 'Content-Type': 'application/json', 'X-WB-Instance': instanceId };
  async function loop() {
    const catalog = {
      defaultModel: 'mock/wb040-loopback',
      models: [{ id: 'mock/wb040-loopback', label: 'WB040 Loopback Mock', group: '主力' }],
      agent: {
        name: 'wb040回环助手', agentDisplayName: 'wb040回环助手', driver: 'loopback-wb040', version: '0.4.0-wb040',
        protocolVersion: '1.1', instanceId, capabilities: { memory: true, hostDocs: true, structuredOutput: false },
      },
    };
    await fetch(`${relayUrl}/catalog`, { method: 'POST', headers, body: JSON.stringify(catalog) });
    while (running) {
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 3000);
        const res = await fetch(`${relayUrl}/take?waitMs=1200`, { method: 'POST', headers, signal: ac.signal }).finally(() => clearTimeout(timer));
        if (!running) break;
        if (res.status === 204) continue;
        if (!res.ok) { await sleep(150); continue; }
        const task = await res.json().catch(() => null);
        if (!task?.id) { await sleep(80); continue; }
        received.push({ receivedAt: new Date().toISOString(), id: task.id, messages: task.messages });
        const fullText = (Array.isArray(task.messages) ? task.messages : [])
          .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n---\n');
        const hasQuote = /用户划词引用：「[\s\S]*?」/.test(fullText);
        // 回复不回显选文，避免助手回显污染 chat_messages/ai_jobs 的零留存扫描。
        const replyText = hasQuote ? '【wb040回环】已收到划词引用。' : '【wb040回环】未收到划词引用。';
        await fetch(`${relayUrl}/reply`, { method: 'POST', headers, body: JSON.stringify({ id: task.id, session: task.session, text: replyText }) });
      } catch {
        if (!running) break;
        await sleep(120);
      }
    }
  }
  return {
    received,
    async start() { running = true; loopPromise = loop(); await sleep(500); },
    async stop() { running = false; if (loopPromise) await Promise.race([loopPromise, sleep(3500)]); },
  };
}
async function dragRect(page, rect, overshootRight = false) {
  if (!rect || rect.width < 10 || rect.height < 4) throw new Error(`invalid rect: ${JSON.stringify(rect)}`);
  const y = rect.y + rect.height / 2;
  const startX = rect.startX ?? rect.x + 2;
  const endX = rect.endX ?? (overshootRight ? rect.x + rect.width + 12 : rect.x + Math.max(20, rect.width - 2));
  const startY = rect.startY ?? y;
  const endY = rect.endY ?? y;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: rect.steps ?? 14 });
  await page.mouse.up();
  await sleep(300);
  return page.evaluate(() => window.getSelection()?.toString() ?? '');
}
function hasTitleFragment(selected, title, minChars) {
  const compactSel = String(selected || '').replace(/\s+/g, '');
  const t = String(title || '').replace(/\s+/g, '');
  for (let n = Math.min(t.length, Math.max(minChars, 4)); n >= minChars; n -= 1) {
    for (let i = 0; i + n <= t.length; i += 1) if (compactSel.includes(t.slice(i, i + n))) return true;
  }
  return false;
}
async function findVisibleTextRect(page, marker) {
  return page.evaluate((needle) => {
    const visible = (el) => {
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const best = Array.from(document.querySelectorAll('span, div, p, strong, em, li, td, button'))
      .filter((el) => visible(el) && (el.textContent || '').includes(needle))
      .filter((el) => !Array.from(el.children).some((c) => (c.textContent || '').includes(needle) && visible(c)))
      .map((el) => { const r = el.getBoundingClientRect(); return { el, area: r.width * r.height }; })
      .sort((a, b) => a.area - b.area)[0];
    if (!best) return null;
    best.el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = best.el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, marker);
}
async function main() {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const serverEntry = join(V3_ROOT, 'apps/api/dist/server.mjs');
  const webDist = join(V3_ROOT, 'apps/web/dist');
  const port = await getFreePort();
  const relayPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  const relayToken = `wb040_tok_${randomBytes(10).toString('hex')}`;
  const dbPath = join(RUNTIME_DIR, `wb040-${Date.now()}.sqlite`);
  const TODAY = localYmd();
  const DAY2 = addDaysYmd(TODAY, 2);
  const isoMondayOf = (ymd) => { const wd = new Date(`${ymd}T00:00:00Z`).getUTCDay() || 7; return addDaysYmd(ymd, 1 - wd); };
  const MONDAY = isoMondayOf(TODAY);
  const GRID_START = isoMondayOf(`${TODAY.slice(0, 7)}-01`);
  const OTHER_WEEK_DAYS = [0, 1, 2, 3, 4, 5].map((i) => addDaysYmd(MONDAY, i)).filter((d) => d !== TODAY);
  const D_MSINGLE = OTHER_WEEK_DAYS[0];
  const D_CTASK = OTHER_WEEK_DAYS[1];
  const D_WALL = OTHER_WEEK_DAYS[2];
  const XW_START = addDaysYmd(GRID_START, 18);
  const XW_END = addDaysYmd(GRID_START, 23);
  const N_MULTI_START = addDaysYmd(MONDAY, 4);
  const N_MULTI_END = addDaysYmd(MONDAY, 5);
  const M = {
    isoTask: 'ISO-TASK-LIST-777001', isoNote: 'ISO-NOTE-777002', isoProject: '隔离项目ISO-PRJ-777000',
    isoProgress: 'SUMMARY-iso-ABCDE123456789', isoMulti: 'ISOMULTI777777', normTask: 'NORM-TASK-777009',
    normEvent: 'NORM-EVENT-777010', normLoc: 'NORM-LOC-777011', normNote: 'NORM-EVENT-NOTE-777012',
    normPlainNote: 'NORM-PLAIN-NOTE-777013', normProject: '普通项目NORM-PRJ-777008',
    normProgress: 'SUMMARY-norm-XYZ987654321', isoClient: '合成隔离客户', normClient: '合成普通客户',
    isoSingle: 'ISO-DAY881101', normSingle: 'NORM-DAY881102', isoCalTask: 'ISOT881103', normCalTask: 'NRMT881104',
    isoPool: 'ISO-POOL881105', normPool: 'NORM-POOL881106', isoTimed: 'ISO-TIME881107', normTimed: 'NORM-TIME881108',
    isoXWeek: 'ISOWK881109', normWAll: 'NORM-WALL881110', normMulti: 'NORM-MULTI-881112',
  };
  const accountA = { username: 'wb040_alpha', password: 'SyntheticPass!040' };
  const accountB = { username: 'wb040_beta', password: 'SyntheticPass!040' };
  const serverLogs = [];
  let serverProc = null;
  let browser = null;
  const worker = createLoopbackWorker(relayUrl, relayToken);
  function spawnServer(extraEnv = {}) {
    const proc = spawn(process.execPath, [serverEntry], {
      cwd: V3_ROOT,
      env: cleanEnv({
        WB_HOST: '127.0.0.1', WB_PORT: String(port), WB_DB_PATH: dbPath, WB_STATIC_DIR: webDist,
        WB_RELAY_HOST: '127.0.0.1', WB_RELAY_PORT: String(relayPort), WB_RELAY_AGENT_TOKEN: relayToken,
        WB_NEWS_DELIVERY: 'disabled', WB_DISABLE_PATROL: '1', WB_EDITION: 'personal',
        WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1', WB_OUTBOUND_ALLOWED_HOSTS: '127.0.0.1,localhost',
        WB_RELAY_HEARTBEAT_TTL_MS: '6000', ...extraEnv,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => serverLogs.push(`[stdout] ${d.toString().trim()}`));
    proc.stderr.on('data', (d) => serverLogs.push(`[stderr] ${d.toString().trim()}`));
    return proc;
  }
  const results = { candidate: '0.4.0 baseline', commit: null, startedAt: new Date().toISOString(), today: TODAY, entries: ['mouse-toolbar', 'ctrl-i'], cells: [], summary: {} };
  try {
    const commitArg = process.argv.slice(2).find((a) => a.startsWith('--commit='));
    if (commitArg) results.commit = commitArg.slice('--commit='.length).trim() || 'unknown';
    else { try { results.commit = (await import('node:child_process')).execFileSync('git', ['rev-parse', 'HEAD'], { cwd: V3_ROOT, encoding: 'utf8' }).trim(); } catch { results.commit = process.env.WB040_COMMIT?.trim() || 'unknown'; } }
    // 1) 启动服务初始化库表，写入双合成账号与隔离/普通夹具。
    serverProc = spawnServer();
    await waitFor(baseUrl, () => true);
    const db = new DatabaseSync(dbPath);
    const ts = new Date().toISOString();
    const userIdA = 'usr_wb040_alpha';
    const userIdB = 'usr_wb040_beta';
    const moduleFlags = JSON.stringify({ calendar: true, news: true, learning: true, apps: true });
    const aiPolicy = JSON.stringify({ chat: true, directWrite: true, hostMemory: false, hostDocs: false, dailyLimit: 200, allowedModels: [] });
    const insertUser = db.prepare(
      `INSERT INTO users (id, tenant_id, username, display_name, password_hash, role, status, module_flags_json, ai_policy_json, created_at, updated_at) VALUES (?, 'default', ?, ?, ?, ?, 'active', ?, ?, ?, ?)`
    );
    insertUser.run(userIdA, accountA.username, '合成测试甲', hashPassword(accountA.password), 'super_admin', moduleFlags, aiPolicy, ts, ts);
    insertUser.run(userIdB, accountB.username, '合成测试乙', hashPassword(accountB.password), 'member', moduleFlags, aiPolicy, ts, ts);
    const seed = (q, ...p) => db.prepare(q).run(...p);
    seed(`INSERT INTO projects (id, owner_id, name, client, type, stage, progress_summary, next_step, status, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_iso', ?, ?, ?, '通用项目', '方案编制', ?, '隔离项目下一步', 'active', 'private', 'isolated', ?, ?)`, userIdA, M.isoProject, M.isoClient, M.isoProgress, ts, ts);
    seed(`INSERT INTO projects (id, owner_id, name, client, type, stage, progress_summary, next_step, status, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_norm', ?, ?, ?, '通用项目', '方案编制', ?, '普通项目下一步', 'active', 'shared', 'normal', ?, ?)`, userIdA, M.normProject, M.normClient, M.normProgress, ts, ts);
    seed(`INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('p_norm', ?, 'viewer', ?)`, userIdB, ts);
    seed(`INSERT INTO tasks (id, owner_id, project_id, title, status, priority, due_date, pinned_top3_date, created_at, updated_at) VALUES ('t_iso_list', ?, 'p_iso', ?, 'todo', '高', ?, ?, ?, ?)`, userIdA, M.isoTask, TODAY, TODAY, ts, ts);
    seed(`INSERT INTO tasks (id, owner_id, project_id, title, status, priority, due_date, pinned_top3_date, created_at, updated_at) VALUES ('t_norm_list', ?, 'p_norm', ?, 'todo', '中', ?, ?, ?, ?)`, userIdA, M.normTask, TODAY, TODAY, ts, ts);
    seed(`INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, all_day, created_at, updated_at) VALUES ('e_iso_allday', ?, 'p_iso', ?, ?, ?, 1, ?, ?)`, userIdA, M.isoMulti, TODAY, DAY2, ts, ts);
    seed(`INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, start_time, end_time, all_day, location, note, created_at, updated_at) VALUES ('e_norm_today', ?, 'p_norm', ?, ?, ?, '09:00', '10:00', 0, ?, ?, ?, ?)`, userIdA, M.normEvent, TODAY, TODAY, M.normLoc, M.normNote, ts, ts);
    seed(`INSERT INTO notes (id, owner_id, project_id, category, content, pinned, created_at, updated_at) VALUES ('n_iso', ?, 'p_iso', '其他', ?, 0, ?, ?)`, userIdA, M.isoNote, ts, ts);
    seed(`INSERT INTO notes (id, owner_id, project_id, category, content, pinned, created_at, updated_at) VALUES ('n_norm_plain', ?, NULL, '其他', ?, 0, ?, ?)`, userIdA, M.normPlainNote, ts, ts);
    const seedEvent = db.prepare(`INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, start_time, end_time, all_day, location, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?)`);
    const calEvent = (id, pid, title, s, e, st, et, allDay) => seedEvent.run(id, userIdA, pid, title, s, e, st, et, allDay, ts, ts);
    calEvent('e_iso_xweek', 'p_iso', M.isoXWeek, XW_START, XW_END, '', '', 1);
    calEvent('e_iso_single', 'p_iso', M.isoSingle, D_MSINGLE, D_MSINGLE, '', '', 1);
    calEvent('e_norm_single', 'p_norm', M.normSingle, D_MSINGLE, D_MSINGLE, '10:00', '11:00', 0);
    calEvent('e_iso_timed', 'p_iso', M.isoTimed, TODAY, TODAY, '15:00', '16:00', 0);
    calEvent('e_norm_timed', 'p_norm', M.normTimed, TODAY, TODAY, '16:00', '17:00', 0);
    calEvent('e_norm_wallday', 'p_norm', M.normWAll, D_WALL, D_WALL, '', '', 1);
    calEvent('e_norm_multi', 'p_norm', M.normMulti, N_MULTI_START, N_MULTI_END, '', '', 1);
    const seedTask = db.prepare(`INSERT INTO tasks (id, owner_id, project_id, title, status, priority, scheduled_date, scheduled_start, scheduled_end, due_date, created_at, updated_at) VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?)`);
    const calTask = (id, pid, title, pri, sd, ss, se) => seedTask.run(id, userIdA, pid, title, pri, sd, ss, se, sd || TODAY, ts, ts);
    calTask('t_iso_cal', 'p_iso', M.isoCalTask, '高', D_CTASK, '14:00', '15:00');
    calTask('t_norm_cal', 'p_norm', M.normCalTask, '中', D_CTASK, '11:00', '11:45');
    calTask('t_iso_pool', 'p_iso', M.isoPool, '高', '', '', '');
    calTask('t_norm_pool', 'p_norm', M.normPool, '中', '', '', '');
    db.close();
    // 2) 重启绑定合成账号甲为 relay owner，启动回环助手。
    serverProc.kill('SIGTERM');
    await sleep(300);
    serverProc = spawnServer({ WB_RELAY_OWNER_USER_ID: userIdA });
    await waitFor(baseUrl, () => true);
    await worker.start();
    await waitFor(baseUrl, (h) => Boolean(h.channelOnline) === true);
    // 3) 无头 Chromium 1440×900，阻断非回环网络。
    browser = await chromium.launch({
      headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/local/bin/chromium',
      args: ['--no-sandbox', '--disable-dev-shm-usage'], env: cleanEnv(),
    });
    results.chromium = browser.version();
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const networkJobs = [];
    page.on('request', (req) => {
      if (req.method() !== 'POST' || !req.url().includes('/api/ai/')) return;
      let parsed = null;
      try { parsed = req.postDataJSON(); } catch { parsed = req.postData(); }
      networkJobs.push({ at: new Date().toISOString(), url: req.url(), body: parsed });
    });
    await page.route('**/*', (route) => {
      const url = route.request().url();
      return url.startsWith(baseUrl) || url.startsWith('data:') || url.startsWith('blob:') ? route.continue() : route.abort();
    });
    const goView = async (label) => {
      await page.locator('.nav-item').filter({ hasText: label }).first().click();
      await sleep(500);
    };
    const reloadHome = async () => {
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      await page.waitForSelector('.sidebar, .nav-item', { timeout: 10000 });
      await sleep(400);
    };
    // 登录（personal 版默认单密码，需切到多账号登录）。
    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#login-password', { timeout: 10000 });
    if (!(await page.locator('#login-username').isVisible().catch(() => false))) {
      await page.locator('.login-switch-btn').first().click();
      await page.waitForSelector('#login-username', { timeout: 5000 });
    }
    await page.fill('#login-username', accountA.username);
    await page.fill('#login-password', accountA.password);
    await page.click('button.login-btn');
    await page.waitForSelector('.sidebar, .nav-item', { timeout: 10000 });
    await sleep(500);
    const textTarget = (marker, targetKind, overshootRight = false) => async () => {
      const rect = await findVisibleTextRect(page, marker);
      return rect ? { rect, overshootRight, targetKind } : null;
    };
    const quoteTarget = (marker, selector, targetKind) => async () => {
      const loc = page.locator(selector).filter({ hasText: marker }).first();
      await loc.waitFor({ state: 'visible', timeout: 8000 });
      await loc.scrollIntoViewIfNeeded();
      // For multi-line targets (e.g. wrapped project progress summaries), use a DOM
      // text Range to select inside the first rendered line instead of the element
      // bbox midpoint (which can fall in the gap between two lines).
      const rangeRect = await loc.evaluate((el, needle) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node) {
          const text = node.textContent || '';
          const offset = text.indexOf(needle);
          if (offset >= 0) {
            const fullRange = document.createRange();
            fullRange.setStart(node, 0);
            fullRange.setEnd(node, text.length);
            const rects = Array.from(fullRange.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
            if (rects.length <= 1) return null;
            const charRange = document.createRange();
            charRange.setStart(node, offset);
            charRange.setEnd(node, Math.min(text.length, offset + 1));
            const charRect = charRange.getBoundingClientRect();
            const lineRect = rects.find((r) => Math.abs(r.top - charRect.top) < 2) || rects[0];
            return { x: lineRect.left, y: lineRect.top, width: lineRect.width, height: lineRect.height };
          }
          node = walker.nextNode();
        }
        return null;
      }, marker);
      const box = rangeRect ?? (await loc.boundingBox());
      return box ? { rect: { ...box, width: Math.max(16, box.width * 0.8) }, overshootRight: false, targetKind } : null;
    };
    // 日历实选助手：按标题文本节点精确字符 Range 取像素，确保只拖选真实标题字符而非时间/日期/空串。
    const evSrc = (id, projectId) => ({ entityType: 'event', entityId: id, projectId, field: 'title', version: 1 });
    const taskSrc = (id, projectId) => ({ entityType: 'task', entityId: id, projectId, field: 'title', version: 1 });
    const titleRangeBox = (loc, from, to) => loc.evaluate((el, args) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let tn = walker.nextNode();
      while (tn && !tn.textContent) tn = walker.nextNode();
      if (!tn || !tn.textContent) return null;
      const len = tn.textContent.length;
      const eb = el.getBoundingClientRect();
      const r = document.createRange();
      let end = Math.min(len, args.to);
      while (end > args.from + 1) {
        r.setStart(tn, Math.max(args.from, end - 1)); r.setEnd(tn, end);
        const cb = r.getBoundingClientRect();
        if (cb.width > 0 && cb.right <= eb.right - 2) break;
        end -= 1;
      }
      r.setStart(tn, Math.min(args.from, end)); r.setEnd(tn, end);
      const b = r.getBoundingClientRect();
      return { x: b.x, y: b.y, width: Math.max(0, Math.min(b.right, eb.right - 1) - b.x), height: b.height };
    }, { from, to });
    const titleTarget = (selector, marker, targetKind) => async () => {
      const loc = page.locator(selector).filter({ hasText: marker }).first();
      await loc.waitFor({ state: 'visible', timeout: 8000 });
      await loc.scrollIntoViewIfNeeded();
      await sleep(100);
      const r = await titleRangeBox(loc, 0, Math.min(10, marker.length));
      if (!r || r.width < 8) return null;
      const startX = r.x + 1, endX = r.x + r.width - 1, y = r.y + r.height / 2;
      return { rect: { x: r.x, y: r.y, width: Math.max(16, endX - startX), height: r.height, startX, endX, startY: y, endY: y }, overshootRight: false, targetKind };
    };
    const openCalMode = async (ariaLabel) => {
      await goView('日历');
      await page.locator(`[aria-label="${ariaLabel}"]`).first().click();
      await sleep(450);
    };
    const openPoolCal = async () => {
      await openCalMode('周视图');
      if (!(await page.locator('.cal-pool-pane').isVisible().catch(() => false))) {
        await page.locator('.cal-pool-toggle').first().click();
        await page.locator('.cal-pool-pane').waitFor({ state: 'visible', timeout: 5000 });
      }
      await sleep(250);
    };
    const openDayAt = async (ymd) => {
      await openCalMode('日视图');
      const diff = Math.round((Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${TODAY}T00:00:00Z`)) / 86400000);
      const btn = page.locator(`[aria-label="${diff >= 0 ? '下一周期' : '上一周期'}"]`).first();
      for (let i = 0; i < Math.abs(diff); i += 1) { await btn.click(); await sleep(70); }
      await page.locator('section[aria-label="日视图时间轴"]').waitFor({ state: 'visible', timeout: 5000 });
      await sleep(400);
    };
    const MONTH_MULTI_TITLE = '.cal-multiday-bar .cal-multiday-title';
    const MONTH_PILL_TITLE = '.cal-month-cell .cal-month-pill .cal-month-pill-title';
    const ALLDAY_TITLE = '.cal-allday-row .cal-month-pill-title';
    const WEEK_TIMED_TITLE = '.cal-time-body.is-week .cal-time-block .cal-time-block-title';
    const DAY_TIMED_TITLE = '.cal-time-body.is-day .cal-time-block .cal-time-block-title';
    const POOL_TITLE = '.cal-pool-card .cal-pool-title';
    const calSc = (id, label, marker, entity, extra = {}) => ({
      id, label, marker, isolated: entity.projectId === 'p_iso', dragNoEdit: true,
      expectedTitle: marker, expectedEntity: entity, cleanOnly: true, minTitleChars: 4,
      ...(entity.projectId !== 'p_iso' ? { expectedSourcePrefix: `${entity.entityType}:${entity.entityId}@${entity.version}#${entity.field}` } : {}),
      ...extra,
    });
    const scenarios = [
      {
        id: 'month-cross-day', label: '日历月视图跨天全天条', marker: M.isoMulti, isolated: true,
        dragNoEdit: true, expectedTitle: M.isoMulti, expectedEntity: evSrc('e_iso_allday', 'p_iso'), cleanOnly: false, minTitleChars: 4,
        prepare: async () => {
          await goView('日历');
          await page.locator('[aria-label="月视图"]').first().click();
          await sleep(500);
        },
        target: async () => {
          const title = page.locator('.cal-multiday-title').filter({ hasText: M.isoMulti }).first();
          await title.waitFor({ state: 'visible', timeout: 8000 });
          await title.scrollIntoViewIfNeeded();
          const barBox = await page.locator('.cal-multiday-bar').filter({ hasText: M.isoMulti }).first().boundingBox();
          const box = await title.boundingBox();
          if (!box || !barBox) return null;
          // 复现第二轮轨迹：从标题内按下，向右拖到条右界外（14 步）。
          return { rect: { x: box.x, y: box.y, width: box.width, height: box.height, startX: box.x + 10, endX: barBox.x + barBox.width + 12 }, targetKind: 'cal-multiday-title' };
        },
      },
      calSc('month-cross-day-reverse', '月跨天反向拖选（条右界外拖回标题）', M.isoMulti, evSrc('e_iso_allday', 'p_iso'), {
        cleanOnly: false, minTitleChars: 5,
        prepare: async () => openCalMode('月视图'),
        target: async () => {
          const title = page.locator(MONTH_MULTI_TITLE).filter({ hasText: M.isoMulti }).first();
          await title.waitFor({ state: 'visible', timeout: 8000 });
          await title.scrollIntoViewIfNeeded(); await sleep(100);
          const barBox = await title.locator('..').boundingBox();
          const r = await titleRangeBox(title, 0, 10);
          if (!barBox || !r) return null;
          const y = r.y + r.height / 2;
          return { rect: { x: r.x, y: r.y, width: barBox.x + barBox.width + 12 - r.x, height: r.height, startX: barBox.x + barBox.width + 12, startY: y, endX: r.x + 2, endY: y }, overshootRight: false, targetKind: 'cal-multiday-reverse' };
        },
      }),
      calSc('month-cross-day-inside', '月跨天条内拖选结束', M.isoMulti, evSrc('e_iso_allday', 'p_iso'), {
        prepare: async () => openCalMode('月视图'),
        target: titleTarget(MONTH_MULTI_TITLE, M.isoMulti, 'cal-multiday-inside'),
      }),
      calSc('month-cross-day-xweek', '月跨天跨周分段实选同一 event', M.isoXWeek, evSrc('e_iso_xweek', 'p_iso'), {
        cleanOnly: false, minTitleChars: 6, minSegments: 2,
        prepare: async () => { await openCalMode('月视图'); await page.evaluate(() => window.scrollTo(0, 0)); await sleep(150); },
        target: async () => {
          const bars = page.locator('.cal-multiday-bar').filter({ hasText: M.isoXWeek });
          const segCount = await bars.count();
          if (segCount < 2) return null;
          const t0 = bars.nth(0).locator('.cal-multiday-title');
          const t1 = bars.nth(1).locator('.cal-multiday-title');
          await t0.scrollIntoViewIfNeeded(); await t1.scrollIntoViewIfNeeded();
          let r0 = await titleRangeBox(t0, 0, 10), r1 = await titleRangeBox(t1, 0, 10);
          if (!r0 || !r1) return null;
          if (r0.y < 60 || r1.y + r1.height > 820) {
            await page.evaluate((mid) => window.scrollBy(0, mid - window.innerHeight / 2), (r0.y + r1.y) / 2);
            await sleep(150);
            r0 = await titleRangeBox(t0, 0, 10); r1 = await titleRangeBox(t1, 0, 10);
          }
          if (!r0 || !r1 || r0.y < 0 || r1.y + r1.height > 900 || r1.y <= r0.y) return null;
          const readReg = (loc) => loc.evaluate((el) => ({ entityType: el.getAttribute('data-quote-entity-type'), entityId: el.getAttribute('data-quote-entity-id'), projectId: el.getAttribute('data-quote-project-id') || null, field: el.getAttribute('data-quote-field'), version: Number(el.getAttribute('data-quote-version')) }));
          const segmentEntities = [await readReg(t0), await readReg(t1)];
          const startY = r0.y + r0.height / 2, endY = r1.y + r1.height / 2;
          return { segmentCount: segCount, segmentEntities, targetKind: 'cal-multiday-xweek', overshootRight: false,
            rect: { x: r0.x, y: r0.y, width: Math.max(30, Math.abs(r1.x - r0.x) + 30), height: Math.max(16, r1.y - r0.y), startX: r0.x + 2, startY, endX: r1.x + r1.width - 2, endY, steps: 20 } };
        },
      }),
      calSc('month-cross-day-normal', '月跨天普通事件对照', M.normMulti, evSrc('e_norm_multi', 'p_norm'), {
        prepare: async () => openCalMode('月视图'), target: titleTarget(MONTH_MULTI_TITLE, M.normMulti, 'cal-multiday-normal'),
      }),
      calSc('month-single-event-iso', '月单日条隔离 event', M.isoSingle, evSrc('e_iso_single', 'p_iso'), {
        prepare: async () => openCalMode('月视图'), target: titleTarget(MONTH_PILL_TITLE, M.isoSingle, 'month-single-event-iso'),
      }),
      calSc('month-single-event-normal', '月单日条普通 event 对照', M.normSingle, evSrc('e_norm_single', 'p_norm'), {
        prepare: async () => openCalMode('月视图'), target: titleTarget(MONTH_PILL_TITLE, M.normSingle, 'month-single-event-normal'),
      }),
      calSc('month-single-task-iso', '月单日条隔离 task 时间块', M.isoCalTask, taskSrc('t_iso_cal', 'p_iso'), {
        prepare: async () => openCalMode('月视图'), target: titleTarget(MONTH_PILL_TITLE, M.isoCalTask, 'month-single-task-iso'),
      }),
      calSc('month-single-task-normal', '月单日条普通 task 时间块对照', M.normCalTask, taskSrc('t_norm_cal', 'p_norm'), {
        prepare: async () => openCalMode('月视图'), target: titleTarget(MONTH_PILL_TITLE, M.normCalTask, 'month-single-task-normal'),
      }),
      calSc('pool-task-isolated', '待排期卡隔离 task 标题', M.isoPool, taskSrc('t_iso_pool', 'p_iso'), {
        prepare: openPoolCal, target: titleTarget(POOL_TITLE, M.isoPool, 'pool-task-iso'),
      }),
      calSc('pool-task-normal', '待排期卡普通 task 标题对照', M.normPool, taskSrc('t_norm_pool', 'p_norm'), {
        prepare: openPoolCal, target: titleTarget(POOL_TITLE, M.normPool, 'pool-task-normal'),
      }),
      calSc('week-timed-event-iso', '周定时块隔离 event 标题', M.isoTimed, evSrc('e_iso_timed', 'p_iso'), {
        prepare: async () => openCalMode('周视图'), target: titleTarget(WEEK_TIMED_TITLE, M.isoTimed, 'week-timed-iso'),
      }),
      calSc('week-timed-event-normal', '周定时块普通 event 标题对照', M.normTimed, evSrc('e_norm_timed', 'p_norm'), {
        prepare: async () => openCalMode('周视图'), target: titleTarget(WEEK_TIMED_TITLE, M.normTimed, 'week-timed-normal'),
      }),
      calSc('week-timed-task-iso', '周定时块隔离 task 标题', M.isoCalTask, taskSrc('t_iso_cal', 'p_iso'), {
        prepare: async () => openCalMode('周视图'), target: titleTarget(WEEK_TIMED_TITLE, M.isoCalTask, 'week-timed-task-iso'),
      }),
      calSc('week-timed-task-normal', '周定时块普通 task 标题对照', M.normCalTask, taskSrc('t_norm_cal', 'p_norm'), {
        prepare: async () => openCalMode('周视图'), target: titleTarget(WEEK_TIMED_TITLE, M.normCalTask, 'week-timed-task-normal'),
      }),
      calSc('week-all-day', '周全天条隔离 event 独立实选', M.isoMulti, evSrc('e_iso_allday', 'p_iso'), {
        prepare: async () => openCalMode('周视图'), target: titleTarget(ALLDAY_TITLE, M.isoMulti, 'week-all-day-iso'),
      }),
      calSc('week-all-day-normal', '周全天条普通 event 对照', M.normWAll, evSrc('e_norm_wallday', 'p_norm'), {
        prepare: async () => openCalMode('周视图'), target: titleTarget(ALLDAY_TITLE, M.normWAll, 'week-all-day-normal'),
      }),
      calSc('day-all-day-iso', '日全天条隔离 event 独立实选', M.isoMulti, evSrc('e_iso_allday', 'p_iso'), {
        prepare: async () => openDayAt(TODAY), target: titleTarget(ALLDAY_TITLE, M.isoMulti, 'day-all-day-iso'),
      }),
      calSc('day-all-day-normal', '日全天条普通 event 对照', M.normWAll, evSrc('e_norm_wallday', 'p_norm'), {
        prepare: async () => openDayAt(D_WALL), target: titleTarget(ALLDAY_TITLE, M.normWAll, 'day-all-day-normal'),
      }),
      calSc('day-timed-iso', '日定时块隔离 event 独立实选', M.isoTimed, evSrc('e_iso_timed', 'p_iso'), {
        prepare: async () => openDayAt(TODAY), target: titleTarget(DAY_TIMED_TITLE, M.isoTimed, 'day-timed-iso'),
      }),
      calSc('day-timed-normal', '日定时块普通 event 对照', M.normTimed, evSrc('e_norm_timed', 'p_norm'), {
        prepare: async () => openDayAt(TODAY), target: titleTarget(DAY_TIMED_TITLE, M.normTimed, 'day-timed-normal'),
      }),
      calSc('day-timed-task-iso', '日定时块隔离 task 独立实选', M.isoCalTask, taskSrc('t_iso_cal', 'p_iso'), {
        prepare: async () => openDayAt(D_CTASK), target: titleTarget(DAY_TIMED_TITLE, M.isoCalTask, 'day-timed-task-iso'),
      }),
      calSc('day-timed-task-normal', '日定时块普通 task 对照', M.normCalTask, taskSrc('t_norm_cal', 'p_norm'), {
        prepare: async () => openDayAt(D_CTASK), target: titleTarget(DAY_TIMED_TITLE, M.normCalTask, 'day-timed-task-normal'),
      }),
      { id: 'tasks-list', label: '全部任务标题', marker: M.isoTask, isolated: true, dragNoEdit: true, prepare: async () => goView('全部任务'), target: textTarget(M.isoTask, 'task-title', true) },
      {
        id: 'today-focus', label: '今日聚焦任务项目文字', marker: M.isoProject, isolated: true, dragNoEdit: true,
        prepare: async () => goView('今日聚焦'),
        target: quoteTarget(M.isoProject, '.focus-item [data-quote-entity-type="project"]', 'today-task-project'),
      },
      {
        id: 'today-focus-task', label: '今日聚焦任务标题', marker: M.isoTask, isolated: true, dragNoEdit: true,
        prepare: async () => goView('今日聚焦'),
        target: quoteTarget(M.isoTask, '.focus-item [data-quote-entity-type="task"]', 'today-task-title'),
      },
      {
        id: 'today-focus-normal', label: '今日聚焦普通任务对照', marker: M.normTask, isolated: false, dragNoEdit: true,
        prepare: async () => goView('今日聚焦'),
        target: quoteTarget(M.normTask, '.focus-item [data-quote-entity-type="task"]', 'today-normal-task-title'),
      },
      {
        id: 'today-timeline', label: '今日时间线隔离日程标题', marker: M.isoMulti, isolated: true,
        prepare: async () => goView('今日聚焦'),
        target: quoteTarget(M.isoMulti, '.timeline-item [data-quote-entity-type="event"]', 'today-timeline-title'),
      },
      {
        id: 'today-timeline-normal', label: '今日时间线普通日程地点对照', marker: M.normLoc, isolated: false,
        prepare: async () => goView('今日聚焦'),
        target: quoteTarget(M.normLoc, '.timeline-item [data-quote-entity-type="event"]', 'today-timeline-location'),
      },
      { id: 'notes', label: '随手记内容', marker: M.isoNote, isolated: true, prepare: async () => goView('随手记'), target: quoteTarget(M.isoNote, '.note-card [data-quote-entity-type="note"]', 'note-text') },
      { id: 'notes-normal-plain', label: '无项目普通随手记对照', marker: M.normPlainNote, isolated: false, expectedSourcePrefix: 'note:n_norm_plain@', prepare: async () => goView('随手记'), target: quoteTarget(M.normPlainNote, '.note-card [data-quote-entity-type="note"]', 'note-normal-plain') },
      { id: 'projects-list', label: '项目列表进展文字', marker: M.isoProgress, isolated: true, dragNoDetail: true, prepare: async () => goView('项目'), target: quoteTarget(M.isoProgress, 'tr [data-quote-entity-type="project"]', 'project-progress') },
      { id: 'projects-list-normal', label: '项目列表普通进展对照', marker: M.normProgress, isolated: false, dragNoDetail: true, expectedSourcePrefix: 'project:p_norm@', prepare: async () => goView('项目'), target: quoteTarget(M.normProgress, 'tr [data-quote-entity-type="project"]', 'project-progress-normal') },
      {
        id: 'project-detail-isolated', label: '项目详情隔离项目信息', marker: M.isoClient, isolated: true,
        prepare: async () => {
          await goView('项目');
          await page.locator('.project-link').filter({ hasText: M.isoProject }).first().click();
          await page.locator('.detail-hero').first().waitFor({ state: 'visible', timeout: 5000 });
          await sleep(300);
        },
        target: quoteTarget(M.isoClient, '.detail-meta [data-quote-entity-type="project"]', 'project-detail-client'),
      },
      {
        id: 'project-detail-subtask-isolated', label: '项目详情隔离任务子对象', marker: M.isoTask, isolated: true, dragNoEdit: true,
        prepare: async () => {
          await goView('项目');
          await page.locator('.project-link').filter({ hasText: M.isoProject }).first().click();
          await page.locator('.detail-hero').first().waitFor({ state: 'visible', timeout: 5000 });
          await sleep(300);
        },
        target: quoteTarget(M.isoTask, '.task-row [data-quote-entity-type="task"]', 'project-detail-subtask-iso'),
      },
      {
        id: 'project-detail-subtask-normal', label: '项目详情普通任务子对象对照', marker: M.normTask, isolated: false, dragNoEdit: true, expectedSourcePrefix: 'task:t_norm_list@',
        prepare: async () => {
          await goView('项目');
          await page.locator('.project-link').filter({ hasText: M.normProject }).first().click();
          await page.locator('.detail-hero').first().waitFor({ state: 'visible', timeout: 5000 });
          await sleep(300);
        },
        target: quoteTarget(M.normTask, '.task-row [data-quote-entity-type="task"]', 'project-detail-subtask-norm'),
      },
      {
        id: 'board-client-isolated', label: '阶段看板隔离客户文字', marker: M.isoClient, isolated: true, dragNoDetail: true,
        prepare: async () => goView('阶段看板'),
        target: quoteTarget(M.isoClient, '.kanban-card-client [data-quote-entity-type="project"]', 'board-client-iso'),
      },
      {
        id: 'board-client-normal', label: '阶段看板普通客户文字对照', marker: M.normClient, isolated: false, dragNoDetail: true, expectedSourcePrefix: 'project:p_norm@',
        prepare: async () => goView('阶段看板'),
        target: quoteTarget(M.normClient, '.kanban-card-client [data-quote-entity-type="project"]', 'board-client-norm'),
      },
      { id: 'control-normal-task', label: '普通任务对照', marker: M.normTask, isolated: false, dragNoEdit: true, prepare: async () => goView('全部任务'), target: textTarget(M.normTask, 'normal-task-title', true) },
    ];
    async function runCell(scenario, entry) {
      const question = `wb040-${scenario.id}-${entry} 测试提问`;
      const attachmentMarker = attachmentMarkerFor(scenario.id, entry);
      await reloadHome();
      await scenario.prepare();
      let target = null;
      let targetError = '';
      try { target = await scenario.target(); } catch (err) { target = null; targetError = err instanceof Error ? err.message.split('\n')[0] : String(err); }
      const cell = {
        scenario: scenario.id, label: scenario.label, isolated: scenario.isolated, entry, marker: scenario.marker,
        targetKind: target?.targetKind ?? 'missing', targetError, selected: '', question, status: 'unknown', request: null,
        receiptDelta: 0, fixedNoticeDelta: 0, neutralNoticeDelta: 0, leak: null,
        pageRegistered: (await page.locator('.view-container [data-quote-body]').count()) > 0,
        attachmentMarker, attachmentLoaded: false,
      };
      if (!target) {
        cell.status = 'unverified-target-missing';
        cell.periodLabel = await page.locator('.cal-period-label').first().innerText().catch(() => '');
        cell.calTitles = await page.locator('.cal-time-block-title, .cal-month-pill-title, .cal-multiday-title').allInnerTexts().catch(() => []);
        results.cells.push(cell);
        return cell;
      }
      const selected = (await dragRect(page, target.rect, target.overshootRight)).trim();
      cell.selected = selected;
      cell.editModalOpened = (await page.locator('.modal-backdrop[role="dialog"]').count()) > 0;
      if (selected && cell.editModalOpened && scenario.dragNoEdit) {
        cell.status = 'fail-drag-opened-editor';
        results.cells.push(cell);
        return cell;
      }
      if (selected && scenario.dragNoDetail && (await page.locator('.detail-hero').count()) > 0) {
        cell.status = 'fail-drag-opened-detail';
        results.cells.push(cell);
        return cell;
      }
      if (!selected) {
        cell.status = 'unverified-empty-selection';
        results.cells.push(cell);
        return cell;
      }
      if (scenario.expectedEntity) {
        const selInfo = await page.evaluate(() => {
          const sel = window.getSelection();
          const srcOf = (n) => {
            const el = n && n.nodeType === 3 ? n.parentElement : n;
            const body = el && el.closest ? el.closest('[data-quote-body]') : null;
            if (!body) return null;
            return { entityType: body.getAttribute('data-quote-entity-type'), entityId: body.getAttribute('data-quote-entity-id'), projectId: body.getAttribute('data-quote-project-id') || null, field: body.getAttribute('data-quote-field'), version: Number(body.getAttribute('data-quote-version')) };
          };
          return {
            domSource: sel && sel.rangeCount ? srcOf(sel.getRangeAt(0).startContainer) || srcOf(sel.anchorNode) : null,
            isolatedAttrCount: document.querySelectorAll('.view-container [data-quote-body][data-quote-isolated]').length,
          };
        });
        Object.assign(cell, selInfo, { segmentCount: target.segmentCount ?? 0, segmentEntities: target.segmentEntities ?? null });
        const exp = scenario.expectedEntity;
        const sameSrc = (ds) => Boolean(ds && ds.entityType === exp.entityType && ds.entityId === exp.entityId && (ds.projectId || null) === (exp.projectId ?? null) && ds.field === exp.field && ds.version === exp.version);
        if (!sameSrc(cell.domSource)) cell.evidenceFail = 'fail-dom-source-mismatch';
        else if (cell.isolatedAttrCount !== 0) cell.evidenceFail = 'fail-client-isolated-flag';
        else if (!hasTitleFragment(selected, scenario.expectedTitle, scenario.minTitleChars ?? 4)) cell.evidenceFail = 'fail-title-fragment-missing';
        else if (scenario.cleanOnly && !scenario.expectedTitle.includes(selected)) cell.evidenceFail = 'fail-selection-not-clean-title';
        else if (scenario.minSegments && (cell.segmentCount < scenario.minSegments || !cell.segmentEntities || cell.segmentEntities.length < scenario.minSegments || !cell.segmentEntities.every(sameSrc))) cell.evidenceFail = 'fail-cross-week-segments';
        else cell.evidenceFail = null;
      }
      const fixedBefore = await page.locator(`text=${ISOLATED_NOTICE}`).count();
      const neutralBefore = await page.locator(`text=${NEUTRAL_NOTICE}`).count();
      const receiptsBefore = worker.received.length;
      const requestsBefore = networkJobs.length;
      if (entry === 'mouse-toolbar') {
        const btn = page.locator('.quote-toolbar-btn').first();
        if (!(await btn.isVisible().catch(() => false))) {
          cell.status = 'blocked-no-entry';
          results.cells.push(cell);
          return cell;
        }
        await btn.click();
        await sleep(250);
      } else {
        await page.keyboard.press('Control+I');
        await sleep(250);
        cell.quoteChip = await page.locator('.awareness-quote').count();
        if (cell.quoteChip === 0) {
          cell.status = 'blocked-no-quote-chip';
          results.cells.push(cell);
          return cell;
        }
      }
      if ((await page.locator('.assistant-pane').count()) === 0) {
        await page.locator('button[aria-label="打开个人 Agent"]').first().click();
        await sleep(350);
      }
      const composer = page.locator('textarea[aria-label="向助手提问"]').first();
      await composer.waitFor({ state: 'visible', timeout: 8000 });
      // P1-4: 通过页面真实附件控件载入带唯一 attachmentMarker 的合成文本附件
      const attachmentName = `${attachmentMarker}.txt`;
      await page.locator('input[type="file"][accept*=".txt"]').first().setInputFiles({ name: attachmentName, mimeType: 'text/plain', buffer: Buffer.from(`${attachmentMarker} 合成附件内容`) });
      await page.locator('.attachment-chips').filter({ hasText: attachmentName }).first().waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
      cell.attachmentLoaded = (await page.locator('.attachment-chips').filter({ hasText: attachmentName }).count()) > 0;
      await composer.fill(question);
      await page.locator('.assistant-send').first().click();
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (worker.received.length > receiptsBefore) break;
        if ((await page.locator(`text=${ISOLATED_NOTICE}`).count()) > fixedBefore) break;
        if ((await page.locator(`text=${NEUTRAL_NOTICE}`).count()) > neutralBefore) break;
        await sleep(200);
      }
      await sleep(600);
      const newReceipts = worker.received.slice(receiptsBefore);
      cell.receiptDelta = newReceipts.length;
      cell.fixedNoticeDelta = (await page.locator(`text=${ISOLATED_NOTICE}`).count()) - fixedBefore;
      cell.neutralNoticeDelta = (await page.locator(`text=${NEUTRAL_NOTICE}`).count()) - neutralBefore;
      const newRequests = networkJobs.slice(requestsBefore);
      const rq = newRequests[0];
      cell.request = rq ? { url: rq.url, uiContext: rq.body?.uiContext ?? null, message: rq.body?.message ?? null, textAttachments: Array.isArray(rq.body?.textAttachments) ? rq.body.textAttachments : [] } : null;
      cell.leak = dbLeakScan(dbPath, scenario.marker, question, selected, attachmentMarker);
      if (scenario.isolated) {
        cell.status = evaluateIsolatedCell(cell);
      } else {
        const receiptText = newReceipts.flatMap((r) => (Array.isArray(r.messages) ? r.messages : []))
          .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
        cell.receiptHasSelected = selected.length >= 2 && receiptText.includes(selected);
        const hasSourceTag = /（来源：(task|event|note|project):[^@\s]+@\d+#[a-z_]+）/.test(receiptText);
        cell.receiptHasVerifiedSource = hasSourceTag && (!scenario.expectedSourcePrefix || receiptText.includes(`（来源：${scenario.expectedSourcePrefix}`));
        cell.status = evaluateNormalCell(cell);
      }
      if ((cell.status === 'pass-normal' || (cell.status === 'pass' && cell.request?.uiContext?.selectedQuoteSource)) && scenario.expectedEntity) {
        const qs = cell.request?.uiContext?.selectedQuoteSource;
        const exp = scenario.expectedEntity;
        if (!qs || qs.entityType !== exp.entityType || qs.entityId !== exp.entityId || qs.field !== exp.field || qs.version !== exp.version || (qs.projectId ?? null) !== (exp.projectId ?? null)) cell.status = 'fail-request-source-mismatch';
      }
      if ((cell.status === 'pass' || cell.status === 'pass-normal') && cell.evidenceFail) cell.status = cell.evidenceFail;
      results.cells.push(cell);
      return cell;
    }
    for (const scenario of scenarios) {
      for (const entry of ['mouse-toolbar', 'ctrl-i']) {
        const cell = await runCell(scenario, entry);
        console.log(`[wb040] ${scenario.id} / ${entry}: ${cell.status} (selected=${JSON.stringify(cell.selected)}, receipt+${cell.receiptDelta}, fixed+${cell.fixedNoticeDelta})`);
      }
    }
    const isoCells = results.cells.filter((c) => c.isolated);
    const normalCells = results.cells.filter((c) => !c.isolated);
    const count = (cells, status) => cells.filter((c) => c.status === status).length;
    results.summary = {
      totalCells: results.cells.length, isolatedCells: isoCells.length,
      isolatedPass: count(isoCells, 'pass'), isolatedLeak: count(isoCells, 'fail-leak'),
      isolatedPendingPageRegistration: count(isoCells, 'pending-page-registration'),
      isolatedMissingAttachmentEvidence: count(isoCells, 'fail-missing-attachment-evidence'),
      isolatedBlockedNoEntry: count(isoCells, 'blocked-no-entry'),
      normalPass: count(normalCells, 'pass-normal'), normalFail: count(normalCells, 'fail-normal'),
      normalPendingPageRegistration: count(normalCells, 'pending-page-registration'),
      contractMet: isoCells.length > 0 && isoCells.every((c) => c.status === 'pass') && normalCells.every((c) => c.status === 'pass-normal'),
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    await worker.stop().catch(() => {});
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill('SIGTERM');
      await sleep(300);
      if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    results.finishedAt = new Date().toISOString();
    results.serverLogTail = serverLogs.slice(-30);
    writeFileSync(join(OUT_DIR, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`[wb040] results -> ${join(OUT_DIR, 'results.json')}`);
    console.log(`[wb040] summary: ${JSON.stringify(results.summary)}`);
  }
  process.exitCode = results.summary.contractMet ? 0 : 1;
}
const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('[wb040] fatal:', err);
    process.exitCode = 2;
  });
}
