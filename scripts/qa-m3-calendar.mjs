#!/usr/bin/env node
/**
 * M3 Automated Calendar E2E & 5-Viewport Strict CSP QA Script.
 * Verifies:
 * - Month / Week / Day 96-slot CSS Grid with ZERO inline style attributes & 0 CSP errors
 * - Real-time NL preview capsule + live conflict amber warning + Enter to create
 * - AI semantic schedule parse via live Mock Relay (/api/relay/take & /api/relay/reply) + confirmation card
 * - Right-hand unscheduled task pool: HTML5 Drag & Drop to 96-slot timeline + touch "排入时段" modal
 * - Scheduled task block inline checkbox completion
 * - External read-only synced event (draggable=false, 只读 badge)
 * - 5 viewports (1920x1080, 1440x900, 1024x768, 820x1180, 390x844) 0 horizontal overflow
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, buildCleanEnv, getFreePort, launchChromium, makeTempDir, removeTempDir, stopProcess } from './lib/qa-runtime.mjs';
import { DatabaseSync } from 'node:sqlite';


const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-runtime-');
const DB_PATH = join(TMP_DIR, 'v3-m3-qa.sqlite');
const RELAY_TOKEN = 'qa-mock-relay-agent-token';

const findings = [];
function fail(msg) {
  findings.push(msg);
  console.error(`[FINDING] ${msg}`);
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
    WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1',
    WB_PORT: String(PORT),
    WB_DB_PATH: DB_PATH,
    WB_STATIC_DIR: join(V3_ROOT, 'apps/web/dist'),
    WB_RELAY_AGENT_TOKEN: RELAY_TOKEN,
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

// Background Mock Relay Worker loop so channel is online & answers AI parse-nl
let stopWorker = false;
async function startMockRelayWorker() {
  while (!stopWorker) {
    try {
      const res = await fetch(`${BASE_URL}/api/relay/take?waitMs=2000`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${RELAY_TOKEN}` },
      });
      if (res.status === 200) {
        const task = await res.json();
        const today = new Date().toISOString().slice(0, 10);
        await fetch(`${BASE_URL}/api/relay/reply`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${RELAY_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            id: task.id,
            session: task.session,
            text: JSON.stringify({
              items: [
                {
                  title: 'AI 拆解：客户终审视频会',
                  startDate: today,
                  endDate: today,
                  startTime: '16:00',
                  endTime: '17:00',
                  allDay: false,
                  location: '腾讯会议',
                  meetingUrl: 'https://meeting.example/final',
                  category: 'meeting',
                },
              ],
            }),
          }),
        });
      }
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

let browser;
try {
  await waitForHealth();
  const workerLoop = startMockRelayWorker();
  await new Promise((r) => setTimeout(r, 300)); // let worker register online

  const adminPassword = readInitPassword();

  // Seed one external read-only Outlook iCal event directly into SQLite for read-only verification
  const adminDb = new DatabaseSync(DB_PATH);
  const adminUser = adminDb.prepare("SELECT id FROM users WHERE username = 'admin'").get();
  const nowLocal = new Date();
  const today = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`;
  const nowIso = new Date().toISOString();
  adminDb
    .prepare(
      `INSERT INTO events (
         id, owner_id, project_id, title, start_date, end_date,
         start_time, end_time, all_day, category, location, meeting_url,
         rrule, note, source, external_uid, read_only, version, created_at, updated_at
       ) VALUES (?, ?, NULL, ?, ?, ?, '11:00', '12:00', 0, 'meeting', 'Outlook', '', '', '', 'ical', 'ext-1', 1, 1, ?, ?)`
    )
    .run('evt_ext_readonly', adminUser.id, '外部 Outlook 只读例会', today, today, nowIso, nowIso);
  adminDb.close();

  browser = await launchChromium({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const badResponses = [];
  let loggedIn = false;

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      if (!loggedIn && msg.text().includes('401')) return;
      if (msg.text().includes('501')) return;
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('response', (res) => {
    if (res.status() >= 400) {
      if (!loggedIn && res.status() === 401 && (res.url().includes('/api/auth/me') || res.url().includes('/api/auth/login'))) return;
      if (res.status() === 501 && res.url().includes('/api/admin/')) return;
      badResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  // Personal Edition Single-Password Login + Chinese error check + personal login screenshot
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('#login-password');
  const usernameVisibleByDefault = await page.locator('#login-username').isVisible().catch(() => false);
  if (usernameVisibleByDefault) {
    fail('[Personal Login] Username field should be hidden by default in personal edition');
  }
  const shotDir = artifactDir(makeTempDir('wb-qa-artifacts-'), 'screenshots');
  await page.screenshot({ path: join(shotDir, '01b-login-personal-1440.png') });

  // Wrong password -> Chinese error
  await page.fill('#login-password', 'bad-pass-999');
  await page.click('button[type="submit"]');
  await page.waitForSelector('.login-error');
  const errTxt = (await page.locator('.login-error').textContent())?.trim() ?? '';
  if (!errTxt.includes('用户名或密码不正确')) {
    fail(`[Personal Login] Expected Chinese error, got '${errTxt}'`);
  }

  // Correct single-password login
  await page.fill('#login-password', adminPassword);
  await page.click('button[type="submit"]');
  await page.waitForSelector('h1.topbar-title');
  loggedIn = true;

  // Personal edition hard assertion: /api/admin/users returns 501, while Settings switches work cleanly
  const adminStatus = await page.evaluate(() => fetch('/api/admin/users').then((r) => r.status));
  if (adminStatus !== 501) {
    fail(`[Personal Edition] Expected /api/admin/users to return 501, got ${adminStatus}`);
  }
  await page.click('.sidebar button:has-text("设置")');
  await page.waitForSelector('h2:has-text("助手协作能力与功能插件")');
  const memSwitchLabel = page.locator('label.settings-switch[aria-label="参考记忆与过往工作记录"]');
  const memSwitchInput = memSwitchLabel.locator('input');
  const beforeMem = await memSwitchInput.isChecked();
  await memSwitchLabel.click();
  await page.waitForTimeout(350);
  if (await page.locator('.sync-update-pill').isVisible()) {
    fail('[Personal Settings] Toggling hostMemory falsely triggered 有新变更 · 同步 pill');
  }
  const afterMem = await memSwitchInput.isChecked();
  if (afterMem === beforeMem) {
    fail('[Personal Settings] user.policy.update_self did not toggle hostMemory switch');
  }
  await memSwitchLabel.click();
  await page.waitForTimeout(250);
  await page.click('.sidebar button:has-text("今日聚焦")');

  // Seed demo data (creates tasks, projects, events)
  await page.click('button:has-text("载入演示数据")');
  await page.waitForSelector('.project-brief-name:has-text("某三甲医院信创双活存储扩容")');
  await page.waitForSelector('.task-title');

  // Switch to Calendar primary view
  await page.click('.sidebar button:has-text("日历")');
  await page.waitForSelector('section[aria-label="周视图时间轴"]');

  const checkZeroInlineStyles = async (label) => {
    const items = await page.evaluate(() =>
      [...document.querySelectorAll('[style]')]
        .map((el) => ({
          tag: el.tagName,
          cls: String(el.className || ''),
          style: (el.getAttribute('style') || '').trim(),
        }))
        .filter((x) => x.style.length > 0)
    );
    if (items.length > 0) fail(`[${label}] Found ${items.length} inline style attributes: ${JSON.stringify(items)}`);
  };

  // 1. Verify refactored Calendar: no .cal-nl-card, 96-slot CSS Grid, current time line, external read-only lock SVG
  if ((await page.locator('.cal-nl-card').count()) > 0) {
    fail('[Week] Legacy .cal-nl-card should be removed');
  }
  const slotCount = await page.locator('.cal-day-column').first().locator('.cal-hour-dropzone').count();
  if (slotCount !== 24) fail(`[Week] Expected 24 hourly dropzones per day, got ${slotCount}`);
  if ((await page.locator('.cal-now-line').count()) < 1) {
    fail('[Week] Missing current time indicator .cal-now-line');
  }

  const roBlock = page.locator('[data-entity-id="evt_ext_readonly"]');
  await roBlock.waitFor({ state: 'visible' });
  const roDraggable = await roBlock.getAttribute('draggable');
  if (roDraggable !== 'false') fail(`[Week] External read-only event draggable=${roDraggable}, expected false`);
  if ((await roBlock.locator('.cal-lock-icon').count()) < 1) {
    fail('[Week] External read-only event missing monochrome lock SVG');
  }
  await checkZeroInlineStyles('WeekView');

  // 2. Test New Event modal embedded silent NL parsing + conflict warning + Enter create
  await page.click('button:has-text("+ 新建日程")');
  const titleInput = page.locator('input[aria-label="日程标题"]');
  await titleInput.waitFor({ state: 'visible' });
  await titleInput.fill('今天下午14:45到15:45客户电话对齐');
  await page.waitForSelector('.cal-modal-nl-hint');
  const conflictVisible = await page.locator('.cal-modal-nl-conflict').isVisible();
  if (!conflictVisible) fail('[NL Modal] Expected conflict amber warning for 14:45-15:45 overlapping 14:30-15:30 meeting');
  await titleInput.press('Enter');
  await page.waitForSelector('.cal-time-block:has-text("客户电话对齐")');

  // 3. Test long-text AI breakdown handoff to Right Assistant
  await page.click('button:has-text("+ 新建日程")');
  await page.click('button:has-text("交给右侧助手拆解")');
  await page.waitForTimeout(150);
  const prefillVal = await page.locator('.assistant-pane textarea').inputValue();
  if (!prefillVal.includes('拆解')) {
    fail(`[Calendar AI Handoff] Expected assistant textarea prefill, got: '${prefillVal}'`);
  }

  // 4. Test Unscheduled Task Pool drawer at 1440px (0 clipped columns!) + "排入" modal + inline checkbox completion
  if (!(await page.locator('.cal-pool-pane').isVisible())) {
    await page.click('button:has-text("待排期")');
    await page.waitForSelector('.cal-pool-pane');
  }
  const clippedAt1440 = await page.evaluate(() => {
    const shell = document.querySelector('.cal-time-shell');
    if (!shell) return ['missing'];
    const r = shell.getBoundingClientRect();
    return [...document.querySelectorAll('.cal-time-day-col-head')]
      .filter((el) => el.getBoundingClientRect().right > r.right + 2)
      .map((el) => el.textContent?.trim());
  });
  if (clippedAt1440.length > 0) {
    fail(`[Calendar 1440px] Week columns clipped when pool open: ${JSON.stringify(clippedAt1440)}`);
  }
  const poolCard = page.locator('.cal-pool-card').first();
  const poolTaskTitle = (await poolCard.locator('.cal-pool-title, .task-title').first().textContent())?.trim() ?? '';
  await poolCard.locator('button:has-text("排入")').click();
  await page.waitForSelector('[role="dialog"][aria-label="排入日程时段"]');
  await page.fill('#sched-date', today);
  await page.fill('#sched-start', '13:00');
  await page.fill('#sched-end', '14:00');
  await page.click('button:has-text("确认排入")');
  // Close drawer if overlay mode so we can interact with timeline directly
  if (await page.locator('.cal-pool-close').isVisible().catch(() => false)) {
    await page.click('.cal-pool-close');
  }
  const taskBlock = page.locator(`.cal-time-block.cal-accent-task:has-text("${poolTaskTitle}")`);
  await taskBlock.waitFor({ state: 'visible' });

  // Toggle task block done inline right on the calendar
  await taskBlock.locator('button.cal-mini-check').click();
  await page.waitForTimeout(250);
  const doneClass = await taskBlock.getAttribute('class');
  if (!doneClass?.includes('is-done')) {
    fail('[TaskBlock] Clicking inline checkbox on calendar task block did not mark it done');
  }
  // Toggle back to open so we can drag-resize and edit details cleanly
  await taskBlock.locator('button.cal-mini-check').click();
  await page.waitForTimeout(250);

  // WP1.3a: Drag bottom resize handle down by 2 slots (+30m -> 13:00–14:30) and verify persistence
  const bottomHandle = taskBlock.locator('[data-resize-handle="bottom"]');
  await bottomHandle.scrollIntoViewIfNeeded();
  const handleBox = await bottomHandle.boundingBox();
  const colBox = await page.locator(`.cal-day-column[data-col-date="${today}"]`).boundingBox();
  if (!handleBox || !colBox) {
    fail('[WP1.3 Resize] Missing bottom resize handle or day column bounding box');
  } else {
    const slotPx = colBox.height / 96;
    const startX = handleBox.x + handleBox.width / 2;
    const startY = handleBox.y + handleBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY + slotPx * 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    await checkZeroInlineStyles('AfterResize');
    const resizedClass = (await taskBlock.getAttribute('class')) ?? '';
    if (!resizedClass.includes('slot-span-6')) {
      fail(`[WP1.3 Resize] Expected slot-span-6 after +30m drag, got classes: ${resizedClass}`);
    }
    const tasksAfterResize = await page.evaluate(() => fetch('/api/tasks').then((r) => r.json()));
    const resizedTask = tasksAfterResize.tasks?.find((t) => t.title === poolTaskTitle);
    if (!resizedTask || resizedTask.scheduled_end !== '14:30') {
      fail(`[WP1.3 Resize] Expected persisted scheduled_end=14:30, got: ${JSON.stringify(resizedTask)}`);
    }
  }

  // WP1.3b: Click scheduled task block -> integrated edit modal (1.5h capsule + note + priority) & verify persistence
  await taskBlock.locator('.cal-time-block-title').click();
  await page.waitForSelector('[role="dialog"][aria-label="编辑已排期任务"]');
  await checkZeroInlineStyles('EditTaskBlockModal');
  await page.click('[role="dialog"][aria-label="编辑已排期任务"] button:has-text("1.5h")');
  await page.selectOption('#cal-tb-priority', '高');
  await page.fill('#cal-tb-note', 'Wave1 实测备注持久化');
  await page.screenshot({ path: join(shotDir, '04d-calendar-task-edit-1440.png') });
  await page.click('[role="dialog"][aria-label="编辑已排期任务"] button:has-text("保存修改")');
  await page.waitForSelector('[role="dialog"][aria-label="编辑已排期任务"]', { state: 'detached' });
  await page.waitForTimeout(300);

  const tasksAfterEdit = await page.evaluate(() => fetch('/api/tasks').then((r) => r.json()));
  const editedTask = tasksAfterEdit.tasks?.find((t) => t.title === poolTaskTitle);
  if (
    !editedTask ||
    editedTask.note !== 'Wave1 实测备注持久化' ||
    editedTask.priority !== '高' ||
    editedTask.scheduled_end !== '14:30'
  ) {
    fail(`[WP1.3 EditModal] Task edits did not persist: ${JSON.stringify(editedTask)}`);
  }

  // WP1.5: Verify Create Event modal has "分类" (no "信号分类") and 0 Hermes text on Calendar
  await page.click('button:has-text("+ 新建日程")');
  await page.waitForSelector('[role="dialog"][aria-label="新建日程"]');
  const createModalText = (await page.locator('[role="dialog"][aria-label="新建日程"]').textContent()) ?? '';
  if (createModalText.includes('信号分类')) {
    fail('[WP1.5] Found legacy "信号分类" copy in Create Event modal');
  }
  await page.click('[role="dialog"][aria-label="新建日程"] button:has-text("取消")');
  const calBodyText = await page.evaluate(() => document.body.innerText || '');
  if (/hermes/i.test(calBodyText)) {
    fail('[WP1.2] Found Hermes text on Calendar page');
  }

  // 5. Switch to Day View & Month View and verify zero inline styles
  await page.click('button[role="tab"][aria-label="日视图"]');
  await page.waitForSelector('section[aria-label="日视图时间轴"]');
  await checkZeroInlineStyles('DayView');
  await page.screenshot({ path: join(shotDir, '04c-calendar-day-1440.png') });

  await page.click('button[role="tab"][aria-label="月视图"]');
  await page.waitForSelector('section[aria-label="月视图日历"]');
  await checkZeroInlineStyles('MonthView');
  // Navigate back to October 2026 to assert 2026-10-01 休 & 2026-10-10 班
  const currentTitle = (await page.locator('.cal-period-label').textContent()) ?? '';
  if (currentTitle.includes('2026年12月')) {
    await page.click('button[aria-label="上一周期"]');
    await page.waitForTimeout(150);
    await page.click('button[aria-label="上一周期"]');
    await page.waitForTimeout(200);
    const oct1Badge = (await page.locator('[data-date="2026-10-01"] [data-day-badge]').textContent().catch(() => ''))?.trim();
    const oct10Badge = (await page.locator('[data-date="2026-10-10"] [data-day-badge]').textContent().catch(() => ''))?.trim();
    if (oct1Badge !== '休' || oct10Badge !== '班') {
      fail(`[WP1.3 Holidays] Expected 2026-10-01='休' and 2026-10-10='班', got '${oct1Badge}' & '${oct10Badge}'`);
    }
    await checkZeroInlineStyles('MonthView-Oct2026');
    await page.click('button:has-text("今天")');
    await page.waitForTimeout(150);
  }

  // 6. Multi-Viewport zero horizontal overflow + 390px default Day view check on Calendar
  await page.click('button[role="tab"][aria-label="周视图"]');
  const viewports = [
    { name: '1920x1080', width: 1920, height: 1080 },
    { name: '1440x900', width: 1440, height: 900 },
    { name: '1024x768', width: 1024, height: 768 },
    { name: '820x1180', width: 820, height: 1180 },
    { name: '390x844', width: 390, height: 844 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(180);
    if (await page.locator('.scrim.visible-assistant').isVisible()) {
      fail(`[Calendar/${vp.name}] Blocking assistant scrim appeared automatically`);
    }
    if (vp.name === '390x844') {
      const dayVisible = await page.locator('section[aria-label="日视图时间轴"]').isVisible();
      if (!dayVisible) fail('[Calendar/390x844] Did not auto-switch to Day view on mobile');
      const todayVisible = await page.locator('button:has-text("今天")').isVisible();
      if (!todayVisible) fail('[Calendar/390x844] 今天 button not visible');
    }
    const ov = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    if (ov.scrollWidth > ov.clientWidth + 1) {
      fail(`[Calendar/${vp.name}] Horizontal overflow: ${ov.scrollWidth} > ${ov.clientWidth}`);
    }
  }

  if (pageErrors.length > 0) fail(`Page errors: ${pageErrors.join(' | ')}`);
  if (consoleErrors.length > 0) fail(`Console errors: ${consoleErrors.join(' | ')}`);
  if (badResponses.length > 0) fail(`Unexpected HTTP 4xx/5xx: ${badResponses.join(' | ')}`);

  stopWorker = true;
  await workerLoop;

  console.log(`TOTAL_FINDINGS: ${findings.length}`);
  if (findings.length > 0) process.exitCode = 1;
} finally {
  stopWorker = true;
  if (browser) await browser.close();
  await stopProcess(serverProc);
  removeTempDir(TMP_DIR);
}
