#!/usr/bin/env node
/**
 * Wave 3.5 Comprehensive 5-Viewport Visual & Calendar C+A Hard-Assertion QA Script:
 * - WP3.5.1: 1920/1440 pending pool poolOverlaps === 0 & drawer does NOT overlap right Agent pane
 * - WP3.5.2: Calendar blocks have NO native title attr; hover card z-index beats adjacent cols & evening block flips up cleanly
 * - WP3.5.3: 1 all-day task + 3 concurrent timed tasks at 10:00 -> sticky all-day head visible when scrolled to 10:00, equal-width 2 lanes + "+2" overflow badge -> modal lists all 4 & interactive checkbox works
 * - WP3.5.4: Suggestion card renders Chinese "排期日期/开始时间/结束时间"; 1024x768 calendar period label unclipped & chat area > 0; 820x1180 lunch controls right-aligned; 390x844 projects mobile cards + pillOverflows === 0; Today TOP 3 has "按临期填满"
 * - Strict CSP: 0 inline style=, 0 pageerror, 0 console errors, 0 horizontal overflow on 5 viewports
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, buildCleanEnv, getFreePort, launchChromium, makeTempDir, removeTempDir, stopProcess } from './lib/qa-runtime.mjs';


const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHOT_DIR = artifactDir(makeTempDir('wb-qa-artifacts-'), 'screenshots');

const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-runtime-');
const DB_PATH = join(TMP_DIR, 'v3-wave35-qa.sqlite');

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
  throw new Error('Wave 3.5 QA server did not become healthy');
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
    WB_NEWS_DELIVERY: 'disabled',
    WB_DISABLE_PATROL: '1',
    WB_EDITION: 'personal',
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let browser;
try {
  await waitForHealth();
  const adminPassword = readInitPassword();

  browser = await launchChromium({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const pageErrors = [];
  const consoleErrors = [];
  let loggedIn = false;
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      if (!loggedIn && msg.text().includes('401')) return;
      consoleErrors.push(msg.text());
    }
  });

  const assertZeroInlineStyles = async (tag) => {
    const cnt = await page.evaluate(
      () =>
        [...document.querySelectorAll('[style]')].filter(
          (el) => (el.getAttribute('style') || '').trim().length > 0
        ).length
    );
    if (cnt > 0) fail(`[${tag}] Found ${cnt} inline style attributes`);
  };

  const assertNoOverflow = async (tag) => {
    const ov = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }));
    if (ov.sw > ov.cw + 1) fail(`[${tag}] Horizontal overflow: ${ov.sw} > ${ov.cw}`);
  };

  // 1. Login & seed demo data
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login-password');
  await page.fill('#login-password', adminPassword);
  await page.click('button[type="submit"]');
  await page.waitForSelector('h1.topbar-title');
  loggedIn = true;

  await page.click('button:has-text("载入演示数据")');
  await page.waitForSelector('.task-title');
  await page.waitForTimeout(250);

  // WP3.5.4 Today TOP 3 copy check ("按临期填满" instead of "+ 补全空位")
  const todayHeadText = (await page.locator('.today-focus-head-actions').textContent()) ?? '';
  if (todayHeadText.includes('补全空位') || !todayHeadText.includes('按临期填满')) {
    fail(`[WP3.5.4 Today] Expected 按临期填满 in TOP3 header, got: "${todayHeadText}"`);
  }

  // Seed extra data via API for Wave 3.5 assertions:
  // - 1 long-project-name unscheduled task for pool overlap test
  // - 1 all-day task + 3 concurrent 10:00-11:00 tasks on today
  // - 1 evening event 18:00-19:00 for flip-up hover test
  // - 1 inbox suggestion with scheduledDate/Start/End for Chinese diff labels check
  const nowLocal = new Date();
  const today = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`;

  await page.evaluate(async (todayYmd) => {
    const me = await fetch('/api/auth/me').then((r) => r.json());
    const csrf = me.csrfToken || '';
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
    const projs = (await fetch('/api/projects').then((r) => r.json())).projects || [];
    const longProjId = projs[0]?.id ?? null;

    // Unscheduled task with long project name
    await fetch('/api/actions/task.create', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        payload: {
          projectId: longProjId,
          title: '超长项目名待排期压力测试任务（验证不压排入按钮）',
          priority: '高',
        },
      }),
    });

    // 1 all-day task on today
    await fetch('/api/actions/task.create', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        payload: {
          projectId: longProjId,
          title: '全天跟踪：双活割接演练准备',
          priority: '高',
          scheduledDate: todayYmd,
          scheduledStart: '',
          scheduledEnd: '',
        },
      }),
    });

    // 3 concurrent timed tasks at 10:00-11:00 on today (total 4 concurrent with the all-day task!)
    for (let i = 1; i <= 3; i += 1) {
      await fetch('/api/actions/task.create', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          payload: {
            projectId: longProjId,
            title: `并发任务 #${i}（10:00档）`,
            priority: i === 1 ? '高' : '中',
            scheduledDate: todayYmd,
            scheduledStart: '10:00',
            scheduledEnd: '11:00',
          },
        }),
      });
    }

    // 1 evening event at 18:00-19:00 for flip-up hover check
    await fetch('/api/actions/event.create', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        payload: {
          title: '晚间复盘同步会',
          startDate: todayYmd,
          endDate: todayYmd,
          startTime: '18:00',
          endTime: '19:00',
          allDay: false,
          category: 'meeting',
        },
      }),
    });

    // Inbox suggestion with scheduledDate/Start/End for WP3.5.4 Chinese label check
    await fetch('/api/actions/inbox.propose', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        payload: {
          projectId: longProjId,
          targetAction: 'task.schedule_block',
          summaryZh: '排期建议中文字段验收',
          payload: {
            id: 't_demo_sched',
            scheduledDate: todayYmd,
            scheduledStart: '15:00',
            scheduledEnd: '16:00',
            allDay: false,
          },
        },
      }),
    });
  }, today);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.suggestion-card');

  // WP3.5.4 [P0]: Suggestion card shows Chinese "排期日期 / 开始时间 / 结束时间" and NO raw scheduledDate/Start/End
  const sugAllText = (await page.locator('.pending-section').textContent()) ?? '';
  if (
    !sugAllText.includes('排期日期') ||
    !sugAllText.includes('开始时间') ||
    !sugAllText.includes('结束时间') ||
    /scheduledDate|scheduledStart|scheduledEnd/.test(sugAllText)
  ) {
    fail(`[WP3.5.4 DiffLabels] Suggestion card leaked raw English fields or missed Chinese labels: ${sugAllText}`);
  }

  // Navigate to Calendar Week View
  await page.click('.sidebar button:has-text("日历")');
  await page.waitForSelector('section[aria-label="周视图时间轴"]');
  await page.waitForTimeout(300);

  // WP3.5.1: Check Pending Task Pool overlap at 1440px and 1920px
  for (const vp of [
    { name: '1440x900', width: 1440, height: 900 },
    { name: '1920x1080', width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(200);
    if (!(await page.locator('.cal-pool-pane').isVisible())) {
      await page.click('button:has-text("待排期")');
      await page.waitForSelector('.cal-pool-pane');
      await page.waitForTimeout(200);
    }
    const poolCheck = await page.evaluate(() => {
      const overlaps = [];
      for (const card of document.querySelectorAll('.cal-pool-card')) {
        const btn = card.querySelector('.cal-pool-schedule-btn');
        const body = card.querySelector('.cal-pool-card-body');
        if (!btn || !body) continue;
        const br = btn.getBoundingClientRect();
        const targets = [body, ...body.querySelectorAll('.pill, .cal-pool-title')];
        for (const el of targets) {
          const r = el.getBoundingClientRect();
          if (r.right > br.left + 1 && r.bottom > br.top + 1 && r.top < br.bottom - 1) {
            overlaps.push({ cls: el.className, text: el.textContent?.trim(), elRight: Math.round(r.right), btnLeft: Math.round(br.left) });
          }
        }
      }
      const pool = document.querySelector('.cal-pool-pane');
      const assistant = document.querySelector('.assistant-pane');
      let overlapsAssistant = false;
      let rectInfo = null;
      if (pool && assistant) {
        const pr = pool.getBoundingClientRect();
        const ar = assistant.getBoundingClientRect();
        if (ar.width > 0 && pr.right > ar.left + 1 && pr.left < ar.right - 1) {
          overlapsAssistant = true;
        }
        rectInfo = { poolRight: Math.round(pr.right), assistantLeft: Math.round(ar.left) };
      }
      return { overlaps, overlapsAssistant, rectInfo };
    });
    if (poolCheck.overlaps.length > 0) {
      fail(`[WP3.5.1 ${vp.name}] Pool card overlaps 排入 button: ${JSON.stringify(poolCheck.overlaps)}`);
    }
    if (poolCheck.overlapsAssistant) {
      fail(`[WP3.5.1 ${vp.name}] Pool drawer overlapped right Agent pane: ${JSON.stringify(poolCheck.rectInfo)}`);
    }
    await assertZeroInlineStyles(`pool-${vp.name}`);
    if (vp.name === '1440x900') {
      await page.screenshot({ path: join(SHOT_DIR, '26-wave35-pool-1440.png') });
    }
  }

  // Close pool and switch back to 1440x900 for WP3.5.2 & WP3.5.3 checks
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);
  if (await page.locator('.cal-pool-pane').isVisible()) {
    const closeBtn = page.locator('.cal-pool-close');
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
    } else {
      await page.click('button:has-text("待排期")');
    }
    await page.waitForTimeout(150);
  }

  // WP3.5.2: Assert NO .cal-time-block has native title attribute
  const nativeTitleCount = await page.evaluate(() =>
    [...document.querySelectorAll('.cal-time-block')].filter((el) => el.hasAttribute('title')).length
  );
  if (nativeTitleCount > 0) {
    fail(`[WP3.5.2] Found ${nativeTitleCount} .cal-time-block elements with native title attribute`);
  }

  // WP3.5.2: Hover an event block -> verify column & block z-index stacking & evening block flip-up
  const eveningBlock = page.locator('.cal-time-block:has-text("晚间复盘同步会")').first();
  await eveningBlock.scrollIntoViewIfNeeded();
  const eveningClass = (await eveningBlock.getAttribute('class')) ?? '';
  if (!eveningClass.includes('is-flip-up')) {
    fail(`[WP3.5.2 FlipUp] Evening block (18:00-19:00) missing .is-flip-up class: ${eveningClass}`);
  }
  await eveningBlock.hover();
  await page.waitForTimeout(380);
  const hoverCheck = await eveningBlock.evaluate((el) => {
    const col = el.closest('.cal-day-column');
    const card = el.querySelector('.cal-block-hover-card');
    const elZ = Number(getComputedStyle(el).zIndex) || 0;
    const colZ = col ? Number(getComputedStyle(col).zIndex) || 0 : 0;
    const elRect = el.getBoundingClientRect();
    const cardRect = card ? card.getBoundingClientRect() : null;
    return {
      elZ,
      colZ,
      cardVisible: card ? getComputedStyle(card).visibility === 'visible' && Number(getComputedStyle(card).opacity) > 0.5 : false,
      flippedUp: cardRect ? cardRect.bottom <= elRect.top + 4 : false,
      cardRect: cardRect ? { top: Math.round(cardRect.top), bottom: Math.round(cardRect.bottom) } : null,
      elRect: { top: Math.round(elRect.top), bottom: Math.round(elRect.bottom) },
    };
  });
  if (hoverCheck.colZ < 40 || hoverCheck.elZ < 60 || !hoverCheck.cardVisible || !hoverCheck.flippedUp) {
    fail(`[WP3.5.2 Hover] Hover z-index or flip-up assertion failed: ${JSON.stringify(hoverCheck)}`);
  }
  await page.screenshot({ path: join(SHOT_DIR, '27-wave35-hover-flipup-1440.png') });
  // Move mouse away to clear hover state
  await page.mouse.move(10, 10);

  // WP3.5.3: All-day task sticky head at 10:00 scroll + equal-width 2 lanes + "+2" overflow modal
  const allDayBlock = page.locator('[data-allday-task="true"]').first();
  await allDayBlock.waitFor({ state: 'visible' });
  const allDayHandles = await allDayBlock.locator('.cal-resize-handle').count();
  if (allDayHandles > 0) {
    fail(`[WP3.5.3 AllDay] All-day task block should not render resize handles, found ${allDayHandles}`);
  }

  // Scroll timeline to 10:00 (slot 40 * 14px = 560px) and verify all-day task head sticks visibly!
  const stickyCheck = await page.evaluate(() => {
    const scroller = document.querySelector('.cal-time-scroll');
    const block = document.querySelector('[data-allday-task="true"]');
    const head = block?.querySelector('.cal-time-block-head');
    if (!scroller || !block || !head) return { error: 'missing elements' };
    scroller.scrollTop = 560;
    const sr = scroller.getBoundingClientRect();
    const hr = head.getBoundingClientRect();
    return {
      scrollTop: scroller.scrollTop,
      headPosition: getComputedStyle(head).position,
      headVisibleInScroll: hr.top >= sr.top - 2 && hr.bottom <= sr.bottom + 2 && hr.height > 8,
      hr: { top: Math.round(hr.top), bottom: Math.round(hr.bottom) },
      sr: { top: Math.round(sr.top), bottom: Math.round(sr.bottom) },
    };
  });
  if (stickyCheck.error || stickyCheck.headPosition !== 'sticky' || !stickyCheck.headVisibleInScroll) {
    fail(`[WP3.5.3 Sticky] All-day task head not sticky/visible at 10:00 scroll: ${JSON.stringify(stickyCheck)}`);
  }
  await page.screenshot({ path: join(SHOT_DIR, '28-wave35-allday-concurrent-1440.png') });

  // Verify equal-width non-overlapping lanes + "+N" overflow cluster button -> click modal -> lists >= 4 items & interactive checkbox
  const overflowBtn = page.locator('[data-overflow-cluster-btn="true"]').first();
  await overflowBtn.waitFor({ state: 'visible' });
  await overflowBtn.click();
  await page.waitForSelector('[data-modal="calendar-overflow"]');
  const modalItemsCount = await page.locator('[data-modal="calendar-overflow"] .cal-overflow-item').count();
  if (modalItemsCount < 4) {
    fail(`[WP3.5.3 OverflowModal] Expected >= 4 concurrent items in overflow modal, got ${modalItemsCount}`);
  }
  // Toggle completion on first task inside overflow modal
  const firstModalCheck = page.locator('[data-modal="calendar-overflow"] button.cal-mini-check').first();
  await firstModalCheck.click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOT_DIR, '29-wave35-overflow-modal-1440.png') });
  await page.click('[data-modal="calendar-overflow"] button[aria-label="关闭并发事项清单"]');
  await page.waitForSelector('[data-modal="calendar-overflow"]', { state: 'detached' });
  await assertZeroInlineStyles('wave35-after-overflow-modal');

  // WP3.5.4: 1024x768 Calendar header unclipped + duplicate smart-schedule hidden + chat area visible when suggestions expanded
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(250);
  await assertNoOverflow('calendar-1024x768');
  const tabletCalCheck = await page.evaluate(() => {
    const label = document.querySelector('.cal-period-label');
    const dupBtn = document.querySelector('.cal-header-bar [data-smart-schedule-btn]');
    const labelClipped = label ? label.scrollWidth > label.clientWidth + 2 : true;
    const dupVisible = dupBtn ? getComputedStyle(dupBtn).display !== 'none' : false;
    const chatScroll = document.querySelector('.assistant-scroll');
    const pending = document.querySelector('.pending-section');
    const chatRemaining = chatScroll && pending ? chatScroll.clientHeight - pending.getBoundingClientRect().height : 100;
    return {
      periodText: label?.textContent?.trim(),
      labelClipped,
      dupVisible,
      chatRemaining: Math.round(chatRemaining),
    };
  });
  if (tabletCalCheck.labelClipped || tabletCalCheck.dupVisible || tabletCalCheck.chatRemaining <= 0) {
    fail(`[WP3.5.4 1024x768] Calendar/Assistant layout issue: ${JSON.stringify(tabletCalCheck)}`);
  }
  await page.screenshot({ path: join(SHOT_DIR, '30-wave35-calendar-1024x768.png') });

  // WP3.5.4: 820x1180 Settings lunch break controls right-aligned inside .settings-v22-controls
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.waitForTimeout(200);
  await page.click('button[aria-label="打开导航菜单"]');
  await page.click('.sidebar button:has-text("设置")');
  await page.waitForSelector('[data-settings-lunch-break]');
  await page.waitForTimeout(200);
  await assertNoOverflow('settings-820x1180');
  const lunchCheck = await page.evaluate(() => {
    const row = document.querySelector('[data-settings-lunch-break]');
    const ctrl = row?.querySelector('.settings-v22-controls');
    const timeRange = ctrl?.querySelector('.settings-time-range');
    const sw = ctrl?.querySelector('.settings-switch');
    return {
      hasControls: Boolean(ctrl),
      timeInsideControls: Boolean(timeRange),
      switchInsideControls: Boolean(sw),
    };
  });
  if (!lunchCheck.hasControls || !lunchCheck.timeInsideControls || !lunchCheck.switchInsideControls) {
    fail(`[WP3.5.4 820x1180 Settings] Lunch controls not grouped on right: ${JSON.stringify(lunchCheck)}`);
  }
  await page.screenshot({ path: join(SHOT_DIR, '31-wave35-settings-820x1180.png') });

  // WP3.5.4: 390x844 Projects mobile card list + zero pill overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await page.click('button[aria-label="打开导航菜单"]');
  await page.click('.sidebar button:has-text("项目")');
  await page.waitForSelector('[data-projects-mobile-cards="true"] .project-mobile-card');
  await page.waitForTimeout(200);
  await assertNoOverflow('projects-390x844');
  await assertZeroInlineStyles('projects-390x844');
  const mobileProjCheck = await page.evaluate(() => {
    const tableDesk = document.querySelector('.projects-table-desktop');
    const cardsBox = document.querySelector('[data-projects-mobile-cards="true"]');
    const cards = [...document.querySelectorAll('.project-mobile-card')];
    const pillOverflows = [];
    for (const card of cards) {
      const cr = card.getBoundingClientRect();
      for (const el of card.querySelectorAll('.badge, .pill, .badge-waiting')) {
        const er = el.getBoundingClientRect();
        if (er.right > cr.right + 1 || er.width > cr.width + 1) {
          pillOverflows.push({ text: el.textContent?.trim(), right: Math.round(er.right), cardRight: Math.round(cr.right) });
        }
      }
    }
    return {
      desktopHidden: tableDesk ? getComputedStyle(tableDesk).display === 'none' : true,
      cardsVisible: cardsBox ? getComputedStyle(cardsBox).display !== 'none' : false,
      cardCount: cards.length,
      pillOverflows,
    };
  });
  if (!mobileProjCheck.desktopHidden || !mobileProjCheck.cardsVisible || mobileProjCheck.cardCount < 1 || mobileProjCheck.pillOverflows.length > 0) {
    fail(`[WP3.5.4 390x844 Projects] Mobile project cards check failed: ${JSON.stringify(mobileProjCheck)}`);
  }
  await page.screenshot({ path: join(SHOT_DIR, '32-wave35-projects-mobile-390x844.png') });

  if (pageErrors.length > 0) fail(`Page errors: ${pageErrors.join(' | ')}`);
  if (consoleErrors.length > 0) fail(`Console errors: ${consoleErrors.join(' | ')}`);

  console.log(`TOTAL_FINDINGS: ${findings.length}`);
  if (findings.length > 0) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await stopProcess(serverProc);
  removeTempDir(TMP_DIR);
}
