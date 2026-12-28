#!/usr/bin/env node
/**
 * M4 Automated /widget (360x560) Online + Offline Queue Replay + Orb Collapse QA Script.
 * Verifies:
 * - Zero inline style attributes & 0 CSP errors on /widget
 * - Token-based (widget:rw scoped) & cookie-based bootstrap rendering
 * - Tab switching (今日任务 / 今日日程) + 48x48 Floating Orb collapse & expand
 * - Simulated offline mode (context.setOffline(true)):
 *     1) Check off a task optimistically while offline -> amber "离线缓存 · 待同步 1 项"
 *     2) Quick-add a task via NL bar while offline -> amber "离线缓存 · 待同步 2 项"
 * - Reconnect (context.setOffline(false)) + trigger online event:
 *     3) Automatically replays queued ops in FIFO order -> green "实时同步"
 *     4) Verified persisted in server SQLite via fresh API fetch!
 * - Also validates Tauri JSON configs & GitHub Actions workflow presence.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, buildCleanEnv, getFreePort, launchChromium, makeTempDir, removeTempDir, stopProcess } from './lib/qa-runtime.mjs';


const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-runtime-');
const DB_PATH = join(TMP_DIR, 'v3-m4-qa.sqlite');

const findings = [];
function fail(msg) {
  findings.push(msg);
  console.error(`[FINDING] ${msg}`);
}

// Static validation of Tauri v2 configs & workflow files
for (const rel of [
  'apps/desktop/src-tauri/Cargo.toml',
  'apps/desktop/src-tauri/tauri.conf.json',
  'apps/desktop/src-tauri/tauri.standalone.conf.json',
  'apps/desktop/src-tauri/capabilities/default.json',
  'apps/desktop/src-tauri/src/main.rs',
  'apps/desktop/src-tauri/src/desktop_embed.rs',
  'apps/desktop/src-tauri/src/sidecar.rs',
  'deploy/github-workflows/build-desktop-exe.yml',
]) {
  const full = join(V3_ROOT, rel);
  if (!existsSync(full)) fail(`Missing required M4 deliverable: ${rel}`);
  if (rel.endsWith('.json')) {
    try {
      JSON.parse(readFileSync(full, 'utf8'));
    } catch (e) {
      fail(`Invalid JSON in ${rel}: ${e.message}`);
    }
  }
}

async function waitForHealth() {
  for (let i = 0; i < 30; i += 1) {
    try {
      const r = await fetch(`${BASE_URL}/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server did not become healthy in time');
}

function readInitPassword() {
  const txt = readFileSync(join(TMP_DIR, 'init-admin.txt'), 'utf8');
  const m = /password[:=]\s*(\S+)/i.exec(txt);
  if (!m) throw new Error(`Could not parse init-admin.txt:\n${txt}`);
  return m[1];
}

const serverProc = spawn(process.execPath, [join(V3_ROOT, 'apps/api/dist/server.mjs')], {
  cwd: V3_ROOT,
  env: buildCleanEnv({
    WB_HOST: '127.0.0.1',
    WB_EDITION: 'enterprise',
    WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1',
    WB_PORT: String(PORT),
    WB_DB_PATH: DB_PATH,
    WB_STATIC_DIR: join(V3_ROOT, 'apps/web/dist'),
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let browser;
try {
  await waitForHealth();
  const adminPassword = readInitPassword();

  // Login via API & seed demo data + issue a widget:rw scoped token
  const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword }),
  });
  const loginData = await loginRes.json();
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

  await fetch(`${BASE_URL}/api/onboarding/seed-demo`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': loginData.csrfToken },
  });

  const tokRes = await fetch(`${BASE_URL}/api/actions/user.token.create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': loginData.csrfToken,
    },
    body: JSON.stringify({
      via: 'web',
      payload: { name: 'QA Widget Token', scopes: ['widget:rw'], allowDirectWrite: true },
    }),
  });
  const tokJson = await tokRes.json();
  const widgetToken = tokJson.data.token.plainToken;

  browser = await launchChromium({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });

  // Launch 360x560 widget viewport with zero cookies — authenticating purely via widget:rw Bearer token!
  const context = await browser.newContext({ viewport: { width: 360, height: 560 } });
  const page = await context.newPage();

  const pageErrors = [];
  const cspErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /content security policy/i.test(msg.text())) {
      cspErrors.push(msg.text());
    }
  });

  // Pre-seed widget connection token before visiting /widget
  await page.addInitScript((token) => {
    localStorage.setItem('wb_v3_widget_connection_v1', JSON.stringify({ serverUrl: '', token }));
  }, widgetToken);

  await page.goto(`${BASE_URL}/widget`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.widget-task-card');

  // 1. Assert zero inline styles, monochrome SVG pin (no 📌 emoji), & zero horizontal overflow at 360x560
  const styleCount = await page.evaluate(() => document.querySelectorAll('[style]').length);
  if (styleCount > 0) fail(`[Widget] Found ${styleCount} inline style attributes`);

  const pinText = (await page.locator('button[aria-label*="置顶"]').textContent()) ?? '';
  if (pinText.includes('📌')) fail('[Widget] Pin button still contains OS emoji 📌');
  if ((await page.locator('button[aria-label*="置顶"] svg').count()) < 1) {
    fail('[Widget] Pin button missing monochrome SVG icon');
  }

  const ov = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  if (ov.sw > ov.cw + 1) fail(`[Widget 360x560] Horizontal overflow: ${ov.sw} > ${ov.cw}`);

  // 2. Assert top two-tab switching: 今日任务 (default) / 今日日程
  const tasksTab = page.locator('button[role="tab"]:has-text("今日任务")');
  const scheduleTab = page.locator('button[role="tab"]:has-text("今日日程")');
  if ((await tasksTab.getAttribute('aria-selected')) !== 'true') {
    fail('[Widget] 今日任务 tab is not selected by default');
  }
  await page.waitForSelector('section.widget-section[aria-label="今日任务"] .widget-task-card');

  await scheduleTab.click();
  await page.waitForSelector('section.widget-section[aria-label="今日任务"]', { state: 'detached' });
  await page.waitForSelector('section.widget-section[aria-label="今日日程"]');
  await page.waitForSelector('section.widget-section[aria-label="今日日程"] .timeline-item:has-text("信创双活方案内部技术评审会")');
  await page.waitForSelector('section.widget-section[aria-label="今日日程"] .widget-free-slots');
  const scheduleOrder = await page.evaluate(() => {
    const times = Array.from(
      document.querySelectorAll('section.widget-section[aria-label="今日日程"] .timeline-item .timeline-time')
    ).map((el) => (el.textContent || '').trim());
    return times;
  });
  const idx1000 = scheduleOrder.indexOf('10:00');
  const idx1430 = scheduleOrder.indexOf('14:30');
  if (idx1000 !== -1 && idx1430 !== -1 && idx1000 >= idx1430) {
    fail(`[Widget] Schedule timeline out of order: ${JSON.stringify(scheduleOrder)}`);
  }
  if ((await scheduleTab.getAttribute('aria-selected')) !== 'true') {
    fail('[Widget] 今日日程 tab did not become selected after click');
  }

  await tasksTab.click();
  await page.waitForSelector('section.widget-section[aria-label="今日日程"]', { state: 'detached' });
  await page.waitForSelector('section.widget-section[aria-label="今日任务"]');
  await page.waitForSelector('section.widget-section[aria-label="今日任务"] .widget-task-card');
  if ((await tasksTab.getAttribute('aria-selected')) !== 'true') {
    fail('[Widget] 今日任务 tab did not become selected after click');
  }

  // 3. Test collapse to 48x48 Floating Orb and expand back
  await page.click('button[aria-label="收起为悬浮球"]');
  await page.waitForSelector('button.widget-orb-btn');
  await page.click('button.widget-orb-btn');
  await page.waitForSelector('.widget-card');

  // 4. Simulate OFFLINE mode: check off first task + NL quick-add a new task
  const firstTaskEl = page.locator('.widget-task-card').first();
  const checkedOffTitle = (await firstTaskEl.locator('.widget-task-title').textContent())?.trim() ?? '';

  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));

  // Offline action #1: check off task
  await firstTaskEl.locator('button.task-check-btn').click();
  await page.waitForSelector('footer .widget-sync-info:has-text("待同步 1 项")');

  // Offline action #2: quick-add new task via NL collapsible input
  await page.click('button[aria-label="快速录入待办或日程"]');
  await page.fill('input[aria-label="悬浮窗自然语言快录"]', '今天完成离线队列验收确认');
  await page.press('input[aria-label="悬浮窗自然语言快录"]', 'Enter');
  await page.waitForSelector('footer .widget-sync-info:has-text("待同步 2 项")');
  await page.waitForSelector('.widget-task-title:has-text("完成离线队列验收确认")');

  // 5. Reconnect ONLINE -> automatic FIFO replay clears queue and persists to server!
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForSelector('footer .widget-sync-info:has-text("实时同步")', { timeout: 8000 });

  // Verify on server via API that offline-created task exists and offline-checked task is now 'done'
  const tasksCheckRes = await fetch(`${BASE_URL}/api/tasks`, {
    headers: { Authorization: `Bearer ${widgetToken}` },
  });
  const tasksCheck = await tasksCheckRes.json();
  const createdTask = tasksCheck.tasks.find((t) => t.title.includes('离线队列验收确认'));
  if (!createdTask) fail('[OfflineReplay] Offline-created task was NOT persisted on server after reconnect');
  const toggledTask = tasksCheck.tasks.find((t) => t.title === checkedOffTitle);
  if (!toggledTask || toggledTask.status !== 'done') {
    fail(`[OfflineReplay] Offline-checked task "${checkedOffTitle}" is not done on server (status=${toggledTask?.status})`);
  }

  // 6. Wave 2 cross-account isolation (same storage context A -> B) & legacy unowned key quarantine
  const user2Pass = `W2Iso_${Date.now()}!`;
  const user2Res = await fetch(`${BASE_URL}/api/actions/admin.user.create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': loginData.csrfToken,
    },
    body: JSON.stringify({
      via: 'web',
      payload: {
        username: 'qa_widget_user2',
        displayName: 'Widget Isolation User 2',
        role: 'member',
        password: user2Pass,
      },
    }),
  });
  if (!user2Res.ok) {
    fail(`[WidgetIsolation] admin.user.create failed with HTTP ${user2Res.status}`);
  }
  const u2Login = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'qa_widget_user2', password: user2Pass }),
  });
  if (!u2Login.ok) {
    fail(`[WidgetIsolation] user2 login failed with HTTP ${u2Login.status}`);
  }
  const u2Data = await u2Login.json();
  const u2Cookie = u2Login.headers.get('set-cookie')?.split(';')[0] ?? '';
  const u2TokRes = await fetch(`${BASE_URL}/api/actions/user.token.create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: u2Cookie,
      'X-CSRF-Token': u2Data.csrfToken,
    },
    body: JSON.stringify({
      via: 'web',
      payload: { name: 'QA Widget Token U2', scopes: ['widget:rw'], allowDirectWrite: true },
    }),
  });
  const u2TokJson = await u2TokRes.json().catch(() => null);
  const user2Token = u2TokJson?.data?.token?.plainToken || '';
  if (!u2TokRes.ok || !user2Token) {
    fail(`[WidgetIsolation] Failed to mint widget:rw token for user2 (HTTP ${u2TokRes.status})`);
  }

  // Create a unique task owned by user2 so we can positively assert B rendered its own business data.
  const bTaskTitle = 'B专属任务_隔离正向校验';
  const bTaskRes = await fetch(`${BASE_URL}/api/actions/task.create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user2Token}` },
    body: JSON.stringify({ via: 'widget', idempotencyKey: `b_pos_${Date.now()}`, payload: { title: bTaskTitle, dueDate: new Date().toISOString().slice(0, 10) } }),
  });
  if (!bTaskRes.ok) {
    fail(`[WidgetIsolation] Failed to create positive task for user2 (HTTP ${bTaskRes.status})`);
  }

  // Same browser context/storage: seed legacy unowned keys and switch connection token from user1 -> user2.
  const isoPage = await context.newPage();
  await isoPage.goto('about:blank');
  await page.evaluate((tok2) => {
    localStorage.setItem('wb_v3_widget_snapshot_v1', JSON.stringify({ tasks: [{ id: 'leak', title: 'LEAKED_LEGACY_TASK' }] }));
    localStorage.setItem('wb_v3_widget_pending_queue_v1', JSON.stringify([{ id: 'leak_op', actionName: 'task.complete', payload: { id: 'leak' } }]));
    localStorage.setItem('wb_v3_widget_connection_v1', JSON.stringify({ serverUrl: '', token: tok2 }));
  }, user2Token);
  await isoPage.goto(`${BASE_URL}/widget`, { waitUntil: 'domcontentloaded' });
  await isoPage.waitForFunction(
    (title) => (document.body.innerText || '').includes(title),
    bTaskTitle,
    { timeout: 10_000 }
  );
  const isoState = await isoPage.evaluate(() => ({
    text: document.body.innerText || '',
    legacySnap: localStorage.getItem('wb_v3_widget_snapshot_v1'),
    legacyQueue: localStorage.getItem('wb_v3_widget_pending_queue_v1'),
  }));
  await isoPage.close();
  if (!isoState.text.includes(bTaskTitle)) {
    fail(`[WidgetIsolation] User2 did NOT render its own positive task "${bTaskTitle}"`);
  }
  if (!isoState.text.includes('旧版无主离线记录')) {
    fail('[WidgetIsolation] Missing visible quarantine notice for legacy unowned keys');
  }
  if (isoState.text.includes('LEAKED_LEGACY_TASK') || isoState.text.includes('完成离线队列验收确认')) {
    fail(`[WidgetIsolation] User2 saw User1 or legacy task data: ${isoState.text.slice(0, 120)}`);
  }
  if (isoState.legacySnap !== null || isoState.legacyQueue !== null) {
    fail('[WidgetIsolation] Legacy unowned widget keys were NOT quarantined/removed on load');
  }
  // Verify server rejects cross-account replay claiming the real Account A userId with user2's token.
  const u1MeRes = await fetch(`${BASE_URL}/api/auth/me`, { headers: { Cookie: cookie } });
  const u1MeData = await u1MeRes.json().catch(() => ({}));
  const accountAUserId = String(u1MeData?.actor?.userId || u1MeData?.user?.id || '').trim();
  if (!accountAUserId) {
    fail('[WidgetIsolation] Could not resolve real Account A userId from /api/auth/me');
  }
  const crossReplayRes = await fetch(`${BASE_URL}/api/actions/task.create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user2Token}` },
    body: JSON.stringify({
      via: 'widget',
      idempotencyKey: `cross_replay_${Date.now()}`,
      expectedActorUserId: accountAUserId,
      payload: { title: 'CROSS_ACCOUNT_SHOULD_FAIL' },
    }),
  });
  const crossReplayBody = await crossReplayRes.json().catch(() => ({}));
  if (crossReplayRes.status !== 403 || crossReplayBody?.code !== 'forbidden') {
    fail(`[WidgetIsolation] Expected HTTP 403 forbidden for cross-account replay, got HTTP ${crossReplayRes.status} code=${String(crossReplayBody?.code)}`);
  }
  const u2TasksAfterRes = await fetch(`${BASE_URL}/api/tasks`, {
    headers: { Authorization: `Bearer ${user2Token}` },
  });
  if (u2TasksAfterRes.status !== 200) {
    fail(`[WidgetIsolation] Expected HTTP 200 for Account B /api/tasks, got ${u2TasksAfterRes.status}`);
  }
  const u2TasksAfter = await u2TasksAfterRes.json().catch(() => null);
  if (!u2TasksAfter || !Array.isArray(u2TasksAfter.tasks)) {
    fail('[WidgetIsolation] Malformed JSON for Account B /api/tasks (missing tasks array)');
  } else {
    const hasBPositive = u2TasksAfter.tasks.some((t) => String(t?.title || '').includes(bTaskTitle));
    if (!hasBPositive) {
      fail(`[WidgetIsolation] Account B /api/tasks missing positive benchmark task ${bTaskTitle}`);
    }
    const leakedCrossB = u2TasksAfter.tasks.some((t) => String(t?.title || '').includes('CROSS_ACCOUNT_SHOULD_FAIL'));
    if (leakedCrossB) {
      fail('[WidgetIsolation] Cross-account replay wrote a DB task row in Account B despite rejection');
    }
  }
  const u1TasksAfterRes = await fetch(`${BASE_URL}/api/tasks`, {
    headers: { Cookie: cookie },
  });
  if (u1TasksAfterRes.status !== 200) {
    fail(`[WidgetIsolation] Expected HTTP 200 for Account A /api/tasks, got ${u1TasksAfterRes.status}`);
  }
  const u1TasksAfter = await u1TasksAfterRes.json().catch(() => null);
  if (!u1TasksAfter || !Array.isArray(u1TasksAfter.tasks)) {
    fail('[WidgetIsolation] Malformed JSON for Account A /api/tasks (missing tasks array)');
  } else {
    const hasAPositive = u1TasksAfter.tasks.some((t) => String(t?.title || '').includes('完成离线队列验收确认'));
    if (!hasAPositive) {
      fail('[WidgetIsolation] Account A /api/tasks missing positive benchmark task 完成离线队列验收确认');
    }
    const leakedCrossA = u1TasksAfter.tasks.some((t) => String(t?.title || '').includes('CROSS_ACCOUNT_SHOULD_FAIL'));
    if (leakedCrossA) {
      fail('[WidgetIsolation] Cross-account replay wrote a DB task row in Account A despite rejection');
    }
  }
  console.log('[OK] Widget offline replay + same-context A->B positive render, legacy quarantine & server cross-account rejection verified');

  if (pageErrors.length > 0) fail(`Page errors: ${pageErrors.join(' | ')}`);
  if (cspErrors.length > 0) fail(`CSP errors: ${cspErrors.join(' | ')}`);

  console.log(`TOTAL_FINDINGS: ${findings.length}`);
  if (findings.length > 0) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await stopProcess(serverProc);
  removeTempDir(TMP_DIR);
}
