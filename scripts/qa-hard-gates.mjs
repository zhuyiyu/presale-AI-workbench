#!/usr/bin/env node
/**
 * QA Phase 2 Layer 1 deterministic hard gates for Personal Workbench V3.2.
 *
 * Zero model cost, deterministic assertions only. Starts an isolated standalone
 * backend (WB_STANDALONE_DESKTOP=1, loopback random port, temporary SQLite,
 * temporary HOME), drives the real built web app with the repo's existing
 * Playwright 1.65.1 dependency, blocks external network access, and cleans up
 * the browser, server and temp directories on exit.
 *
 * Gates:
 *   G1 Zero-error baseline: consoleErrors=0, pageErrors=0, no HTTP 5xx.
 *   G2 Core pages zero horizontal overflow at 1920x1080 / 1440x900 / 390x844
 *      in both empty and seeded-demo states.
 *   G3 Sidebar icon/text left-alignment <= 1px deviation at 1440x900; default
 *      health row does not expose 思源未配置.
 *   G4 Today empty onboarding primary/secondary button colors & topbar copy.
 *   G5 Calendar (1920x1080): no gap inside + 新建日程; task pool aligns with
 *      the left calendar grid top/bottom within 2px.
 *   G6 All tasks (1440x900 demo): no 跟进 prefix in .task-date-col; waiting
 *      task row has a left .v31-followup-badge.
 *   G7 Widget (384x584 demo): no horizontal overflow; two role=tab switches;
 *      今日日程 timeline shows 10:00 before 14:30 + visible .widget-free-slots.
 *   G8 Quick capture dialog Escape/close behavior with zero errors.
 *
 * Usage:
 *   node scripts/qa-hard-gates.mjs [--out <jsonPath>]
 */
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCleanEnv,
  getFreePort,
  launchChromium,
  makeTempDir,
  removeTempDir,
  stopProcess,
} from './lib/qa-runtime.mjs';

const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||= '/usr/local/bin/chromium';

function parseArgs(argv) {
  const parsed = { out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--out 需要提供输出文件路径');
      parsed.out = value;
      i += 1;
    } else if (key.startsWith('--out=')) {
      const value = key.slice('--out='.length);
      if (!value) throw new Error('--out 需要提供输出文件路径');
      parsed.out = value;
    } else if (key === '--help' || key === '-h') {
      console.log('Usage: node scripts/qa-hard-gates.mjs [--out <jsonPath>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${key}`);
    }
  }
  if (parsed.out) parsed.out = resolve(parsed.out);
  return parsed;
}

const args = parseArgs(process.argv.slice(2));
const API_SERVER = join(V3_ROOT, 'apps/api/dist/server.mjs');
const WEB_INDEX = join(V3_ROOT, 'apps/web/dist/index.html');
const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa2-hard-gates-');
const DB_PATH = join(TMP_DIR, 'wb-v32-hard-gates.sqlite');
const HANDSHAKE_SECRET = randomBytes(32).toString('hex');
const CONTROL_SECRET = randomBytes(32).toString('hex');

const MAIN_VIEWPORTS = [
  { label: '1920x1080', slug: '1920x1080', width: 1920, height: 1080 },
  { label: '1440x900', slug: '1440x900', width: 1440, height: 900 },
  { label: '390x844', slug: '390x844', width: 390, height: 844 },
];
const WIDGET_VIEWPORT = { label: '384x584', slug: '384x584', width: 384, height: 584 };

const CORE_PAGES = [
  { key: 'today', nav: '今日聚焦', selector: '.today-layout' },
  { key: 'calendar', nav: '日历', selector: '.cal-workspace' },
  { key: 'tasks', nav: '全部任务', selector: '.tasks-page' },
  { key: 'projects', nav: '项目', selector: '.section-stack' },
  { key: 'notes', nav: '随手记', selector: '.notes-shell' },
  { key: 'review', nav: '周月复盘', selector: '.review-page' },
  { key: 'settings', nav: '设置', selector: '.settings-page' },
  { key: 'apps', nav: '应用导航', selector: '.apps-bar' },
];

const consoleErrors = [];
const pageErrors = [];
const http5xx = [];
const blockedExternalRequests = [];
const executionErrors = [];
const serverLog = [];

function makeGate(id, title) {
  return { id, title, passed: true, checks: [] };
}

const gates = [
  makeGate('G1', '零错误底线（console/pageerror/HTTP 5xx）'),
  makeGate('G2', '全核心页面多视口零横向溢出（空态 + 演示数据态）'),
  makeGate('G3', '侧边栏垂直对齐基线（1440×900）'),
  makeGate('G4', '今日聚焦起步卡主次按钮色 & 顶栏文案（空态 1440×900）'),
  makeGate('G5', '日历硬闸门（1920×1080）'),
  makeGate('G6', '全部任务硬闸门（1440×900 演示数据态）'),
  makeGate('G7', '悬浮窗硬闸门（384×584 演示数据态）'),
  makeGate('G8', '弹窗键盘逃生（Escape）'),
];
const [g1, g2, g3, g4, g5, g6, g7, g8] = gates;

function addCheck(gate, id, description, passed, details) {
  const check = { id, description, passed: Boolean(passed) };
  if (details !== undefined) check.details = details;
  gate.checks.push(check);
  if (!check.passed) gate.passed = false;
  return check;
}

function gitInfo() {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: V3_ROOT,
      encoding: 'utf8',
    }).trim();
    return { commit };
  } catch {
    return { commit: 'unknown' };
  }
}

let serverProc = null;
let browser = null;
let fatalError = null;

async function waitForHealth() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  const tail = serverLog.join('').slice(-2000);
  throw new Error(`隔离单机后端未就绪（${BASE_URL}/health）${tail ? `\n${tail}` : ''}`);
}

function tauriInit({ url, secret }) {
  window.__TAURI_CALLS__ = [];
  window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        window.__TAURI_CALLS__.push({ cmd, args: args ?? null });
        if (cmd === 'get_desktop_mode') {
          return { mode: 'standalone-sidecar', standaloneUrl: url, handshakeSecret: secret };
        }
        if (cmd === 'check_sidecar_health') {
          return { alive: true, port: null, pid: null, jobBound: null, shuttingDown: false };
        }
        return true;
      },
    },
    event: {
      listen: async () => () => {},
    },
  };
}

function attachErrorListeners(page, tag) {
  page.on('pageerror', (err) => {
    pageErrors.push(`[${tag}] ${String(err)}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(`[${tag}] ${msg.text()}`);
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 500) {
      http5xx.push(`[${tag}] HTTP ${res.status()} ${res.url()}`);
    }
  });
}

async function newDesktopContext(viewport) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
  });
  await context.addInitScript(tauriInit, { url: BASE_URL, secret: HANDSHAKE_SECRET });
  // Hard network cut: only loopback HTTP(S) is allowed; external requests are aborted.
  await context.route(
    (url) =>
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname !== '127.0.0.1' &&
      url.hostname !== 'localhost',
    (route) => {
      blockedExternalRequests.push(route.request().url());
      return route.abort('blockedbyclient');
    }
  );
  return context;
}

async function navTo(page, label) {
  const width = page.viewportSize()?.width ?? 1440;
  if (width <= 1000) {
    const menuBtn = page.locator('button[aria-label="打开导航菜单"]');
    if (await menuBtn.isVisible().catch(() => false)) {
      await menuBtn.click();
      await page.waitForSelector('.sidebar.mobile-open', { timeout: 5000 });
    }
  }
  await page.locator(`.sidebar button.nav-item:has-text("${label}")`).first().click();
  await page.waitForFunction(
    (expected) => {
      const el = document.querySelector('h1.topbar-title');
      return Boolean(el && (el.textContent || '').includes(expected));
    },
    label,
    { timeout: 10000 }
  );
}

async function waitForPageReady(page, spec) {
  await page.waitForSelector(spec.selector, { timeout: 15000 });
  if (spec.key === 'projects') {
    await page
      .locator('.projects-table-desktop:visible, .projects-cards-mobile:visible')
      .first()
      .waitFor({ timeout: 10000 });
  }
  if (spec.key === 'apps') {
    await page.waitForSelector('.apps-bar', { timeout: 10000 });
  }
  await page.waitForTimeout(650);
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
}

async function checkOverflow(page, gate, spec, state, viewport) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  const passed = metrics.scrollWidth <= metrics.clientWidth + 1;
  addCheck(
    gate,
    `overflow:${state}:${viewport.label}:${spec.key}`,
    `${state === 'empty' ? '空态' : '演示数据态'} ${viewport.label}「${spec.nav}」无横向溢出`,
    passed,
    {
      page: spec.key,
      state,
      viewport: viewport.label,
      scrollWidth: metrics.scrollWidth,
      clientWidth: metrics.clientWidth,
    }
  );
}

async function checkOnboardingAndTopbar(page) {
  let onboardingDetails = { found: false };
  try {
    await page.waitForSelector('[aria-label="开局引导"]', { timeout: 8000 });
    onboardingDetails = await page.evaluate(() => {
      const root = document.querySelector('[aria-label="开局引导"]');
      if (!root) return { found: false };
      const findButton = (text) =>
        [...root.querySelectorAll('button')].find((btn) =>
          (btn.textContent || '').includes(text)
        ) || null;
      const normColor = (value) => String(value || '').replace(/\s+/g, '');
      const primaryBtn = findButton('新建首个项目');
      const demoBtn = findButton('载入演示数据');
      return {
        found: true,
        primaryClass: primaryBtn?.className ?? null,
        primaryBg: primaryBtn ? normColor(getComputedStyle(primaryBtn).backgroundColor) : null,
        demoClass: demoBtn?.className ?? null,
        demoBg: demoBtn ? normColor(getComputedStyle(demoBtn).backgroundColor) : null,
      };
    });
  } catch (err) {
    addCheck(g4, 'onboarding:new-first-project-btn', '「新建首个项目」按钮含 btn-signal（博朗橙）', false, {
      error: String(err),
      found: false,
    });
    addCheck(g4, 'onboarding:load-demo-btn', '「载入演示数据」按钮含 btn-primary（墨黑）', false, {
      error: String(err),
      found: false,
    });
  }

  if (onboardingDetails.found) {
    const primaryClasses = String(onboardingDetails.primaryClass || '').split(/\s+/);
    const demoClasses = String(onboardingDetails.demoClass || '').split(/\s+/);
    addCheck(
      g4,
      'onboarding:new-first-project-btn',
      '「新建首个项目」按钮含 btn-signal（博朗橙）',
      primaryClasses.includes('btn-signal') && onboardingDetails.primaryBg === 'rgb(240,90,36)',
      onboardingDetails
    );
    addCheck(
      g4,
      'onboarding:load-demo-btn',
      '「载入演示数据」按钮含 btn-primary（墨黑）',
      demoClasses.includes('btn-primary') && onboardingDetails.demoBg === 'rgb(24,24,27)',
      onboardingDetails
    );
  }

  const topbarText = (await page.locator('.topbar').first().textContent().catch(() => '')) ?? '';
  const hasNewTerms = topbarText.includes('闪念') && topbarText.includes('下班总结');
  const hasLegacyTerms = topbarText.includes('快记') || topbarText.includes('下班收口');
  addCheck(g4, 'topbar:new-terminology', '顶栏含「闪念」与「下班总结」', hasNewTerms, {
    topbarText: topbarText.replace(/\s+/g, ' ').trim(),
  });
  addCheck(g4, 'topbar:no-legacy-terminology', '顶栏不含旧词「快记」「下班收口」', !hasLegacyTerms, {
    topbarText: topbarText.replace(/\s+/g, ' ').trim(),
  });
}

async function checkSidebarAlignment(page) {
  await page
    .waitForFunction(
      () => {
        const el = document.querySelector('.sidebar-foot-sub[data-sidebar-health="true"]');
        return Boolean(el && !(el.textContent || '').includes('状态检测中'));
      },
      null,
      { timeout: 5000 }
    )
    .catch(() => {});

  const data = await page.evaluate(() => {
    const items = [...document.querySelectorAll('.sidebar .nav-item')].filter((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return (
        el.getClientRects().length > 0 &&
        rect.width > 0 &&
        style.display !== 'none' &&
        style.visibility !== 'hidden'
      );
    });
    const rows = items.map((el) => {
      const icon = el.querySelector('.nav-icon');
      const textSpan = [...el.children].find(
        (child) =>
          child.tagName === 'SPAN' &&
          !child.classList.contains('nav-icon') &&
          !child.classList.contains('nav-dot')
      );
      return {
        label: (textSpan?.textContent || el.textContent || '').trim(),
        iconLeft: icon ? Number(icon.getBoundingClientRect().left.toFixed(3)) : null,
        textLeft: textSpan ? Number(textSpan.getBoundingClientRect().left.toFixed(3)) : null,
      };
    });
    const deviations = (key) => {
      const values = rows.map((row) => row[key]).filter((value) => typeof value === 'number');
      if (values.length === 0) return null;
      return Number((Math.max(...values) - Math.min(...values)).toFixed(3));
    };
    const health = document.querySelector('.sidebar-foot-sub[data-sidebar-health="true"]');
    return {
      count: rows.length,
      rows,
      iconDeviation: deviations('iconLeft'),
      textDeviation: deviations('textLeft'),
      healthText: (health?.textContent || '').trim(),
    };
  });

  addCheck(
    g3,
    'sidebar:icon-left-alignment',
    '左侧导航项图标 left 坐标最大偏差 <= 1px',
    data.count > 0 && data.iconDeviation !== null && data.iconDeviation <= 1,
    { count: data.count, iconDeviation: data.iconDeviation, rows: data.rows }
  );
  addCheck(
    g3,
    'sidebar:text-left-alignment',
    '左侧导航项文字 left 坐标最大偏差 <= 1px',
    data.count > 0 && data.textDeviation !== null && data.textDeviation <= 1,
    { count: data.count, textDeviation: data.textDeviation, rows: data.rows }
  );
  addCheck(
    g3,
    'sidebar:health-no-siyuan',
    '默认未开思源插件时底部健康行不含「思源未配置」',
    !data.healthText.includes('思源未配置'),
    { healthText: data.healthText }
  );
}

async function checkCalendarGate(page) {
  await page.waitForSelector('.cal-workspace', { timeout: 15000 });
  await page.waitForSelector('.cal-new-btn', { timeout: 10000 });
  await page.waitForSelector('.cal-time-shell', { timeout: 10000 });
  await page.waitForSelector('.cal-pool-pane', { timeout: 10000 });

  const newBtnInfo = await page.evaluate(() => {
    const btn = document.querySelector('.cal-new-btn');
    if (!btn) return { found: false };
    const suffix = btn.querySelector('.cal-new-suffix');
    if (!suffix) {
      return { found: true, suffixFound: false, text: (btn.textContent || '').trim() };
    }
    const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
    let target = null;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if ((node.textContent || '').includes('新建')) {
        target = node;
        break;
      }
    }
    if (!target) {
      return {
        found: true,
        suffixFound: true,
        textNodeFound: false,
        text: (btn.textContent || '').trim(),
      };
    }
    const range = document.createRange();
    range.selectNodeContents(target);
    const textRect = range.getBoundingClientRect();
    const suffixRect = suffix.getBoundingClientRect();
    return {
      found: true,
      suffixFound: true,
      textNodeFound: true,
      text: (btn.textContent || '').trim(),
      innerText: btn.innerText,
      textRectRight: Number(textRect.right.toFixed(3)),
      suffixRectLeft: Number(suffixRect.left.toFixed(3)),
      gapPx: Number((suffixRect.left - textRect.right).toFixed(3)),
      suffixDisplay: getComputedStyle(suffix).display,
    };
  });

  addCheck(
    g5,
    'calendar:new-event-inner-gap',
    '「+ 新建日程」中「新建」与「日程」视觉间距 <= 1px（无多余空格）',
    Boolean(
      newBtnInfo.found &&
        newBtnInfo.suffixFound &&
        newBtnInfo.textNodeFound &&
        typeof newBtnInfo.gapPx === 'number' &&
        newBtnInfo.gapPx <= 1
    ),
    newBtnInfo
  );

  const alignInfo = await page.evaluate(() => {
    const pool = document.querySelector('.cal-pool-pane');
    const grid = document.querySelector('.cal-time-shell');
    if (!pool || !grid) {
      return { found: Boolean(pool), gridFound: Boolean(grid) };
    }
    const pr = pool.getBoundingClientRect();
    const gr = grid.getBoundingClientRect();
    const round = (value) => Number(value.toFixed(3));
    return {
      found: true,
      gridFound: true,
      pool: { top: round(pr.top), bottom: round(pr.bottom), height: round(pr.height) },
      grid: { top: round(gr.top), bottom: round(gr.bottom), height: round(gr.height) },
      topDeltaPx: round(Math.abs(pr.top - gr.top)),
      bottomDeltaPx: round(Math.abs(pr.bottom - gr.bottom)),
    };
  });

  addCheck(
    g5,
    'calendar:pool-grid-alignment',
    '右侧「待排期任务池」与左侧日历网格顶边、底边偏差均 <= 2px',
    Boolean(
      alignInfo.found &&
        alignInfo.gridFound &&
        alignInfo.topDeltaPx <= 2 &&
        alignInfo.bottomDeltaPx <= 2
    ),
    alignInfo
  );
}

async function checkAllTasksGate(page) {
  await page.waitForSelector('.tasks-page', { timeout: 15000 });
  await page.waitForSelector('.task-row', { timeout: 10000 });

  const info = await page.evaluate(() => {
    const dateCols = [...document.querySelectorAll('.task-date-col')].map((el) =>
      (el.textContent || '').trim()
    );
    const rows = [...document.querySelectorAll('.task-row')];
    const waitingRow = rows.find((row) => (row.textContent || '').includes('客户信息科王工')) || null;
    const badge = waitingRow ? waitingRow.querySelector('.v31-followup-badge') : null;
    const titleLine = waitingRow ? waitingRow.querySelector('.task-title-line') : null;
    return {
      dateColCount: dateCols.length,
      dateCols,
      dateColsWithFollowup: dateCols.filter((text) => text.includes('跟进')),
      waitingRowFound: Boolean(waitingRow),
      waitingBadgeExists: Boolean(badge),
      waitingBadgeText: badge ? (badge.textContent || '').trim() : null,
      waitingBadgeInTitleLine: Boolean(badge && titleLine && titleLine.contains(badge)),
    };
  });

  addCheck(
    g6,
    'tasks:date-col-no-followup-prefix',
    '全部任务所有 .task-date-col 文本不包含「跟进」前缀',
    info.dateColCount > 0 && info.dateColsWithFollowup.length === 0,
    {
      dateColCount: info.dateColCount,
      dateCols: info.dateCols,
      dateColsWithFollowup: info.dateColsWithFollowup,
    }
  );
  addCheck(
    g6,
    'tasks:waiting-row-left-badge',
    '等待态任务行存在左侧 .v31-followup-badge 状态标签',
    Boolean(
      info.waitingRowFound &&
        info.waitingBadgeExists &&
        info.waitingBadgeInTitleLine &&
        info.waitingBadgeText
    ),
    {
      waitingRowFound: info.waitingRowFound,
      waitingBadgeExists: info.waitingBadgeExists,
      waitingBadgeText: info.waitingBadgeText,
      waitingBadgeInTitleLine: info.waitingBadgeInTitleLine,
    }
  );
}

async function checkWidgetGate() {
  const context = await newDesktopContext(WIDGET_VIEWPORT);
  const page = await context.newPage();
  attachErrorListeners(page, 'widget-demo');
  try {
    await page.goto(`${BASE_URL}/widget`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button.widget-orb-btn, .widget-card', { timeout: 15000 });
    if (await page.locator('button.widget-orb-btn').isVisible().catch(() => false)) {
      await page.click('button.widget-orb-btn');
    }
    await page.waitForSelector('.widget-card', { timeout: 10000 });
    await page.waitForSelector('.widget-mode-tabs', { timeout: 10000 });
    await page.waitForSelector('.widget-task-card', { timeout: 15000 });
    await page.waitForTimeout(500);

    const measureOverflow = () =>
      page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
    const tasksOverflow = await measureOverflow();

    const tabInfo = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('.widget-head [role="tab"]')].map((el) => ({
        text: (el.textContent || '').trim(),
        ariaSelected: el.getAttribute('aria-selected'),
      }));
      return { tabs };
    });
    const tasksTab = page.locator('.widget-head [role="tab"]:has-text("今日任务")').first();
    const scheduleTab = page.locator('.widget-head [role="tab"]:has-text("今日日程")').first();
    const tabTexts = tabInfo.tabs.map((t) => t.text);
    const tasksTabSelected =
      tabInfo.tabs.find((t) => t.text === '今日任务')?.ariaSelected === 'true';
    const scheduleTabPresent = tabInfo.tabs.some((t) => t.text === '今日日程');

    addCheck(
      g7,
      'widget:tabs-two-switch',
      '顶部存在 role="tab" 的「今日任务」（默认 aria-selected="true"）与「今日日程」',
      tabTexts.includes('今日任务') && scheduleTabPresent && tasksTabSelected,
      { tabs: tabInfo.tabs }
    );

    await scheduleTab.click();
    await page.waitForSelector('section.widget-section[aria-label="今日任务"]', {
      state: 'detached',
      timeout: 10000,
    });
    await page.waitForSelector('section.widget-section[aria-label="今日日程"]', { timeout: 10000 });
    await page.waitForSelector('section.widget-section[aria-label="今日日程"] .timeline-item', {
      timeout: 10000,
    });
    await page.waitForSelector('.widget-free-slots', { timeout: 10000 });
    await page.waitForTimeout(300);
    const scheduleOverflow = await measureOverflow();

    const scheduleInfo = await page.evaluate(() => {
      const section = document.querySelector('section.widget-section[aria-label="今日日程"]');
      const items = section
        ? [...section.querySelectorAll('.timeline-item')].map((item) => ({
            time: (item.querySelector('.timeline-time')?.textContent || '').trim(),
            title: (item.querySelector('.timeline-title')?.textContent || '').trim(),
          }))
        : [];
      const freeSlots = document.querySelector('.widget-free-slots');
      const freeRect = freeSlots ? freeSlots.getBoundingClientRect() : null;
      const lastItem = section ? section.querySelector('.timeline-item:last-of-type') : null;
      const lastRect = lastItem ? lastItem.getBoundingClientRect() : null;
      const selectedTab = section
        ? document.querySelector('.widget-head [role="tab"][aria-selected="true"]')
        : null;
      return {
        items,
        times: items.map((item) => item.time),
        scheduleTabSelected:
          (selectedTab?.textContent || '').trim() === '今日日程',
        freeSlotsExists: Boolean(freeSlots),
        freeSlotsVisible: Boolean(
          freeSlots && freeRect && freeRect.height > 0 && freeRect.width > 0
        ),
        freeSlotsText: freeSlots ? (freeSlots.textContent || '').replace(/\s+/g, ' ').trim() : null,
        freeSlotsBelowTimeline: Boolean(
          freeRect && lastRect ? freeRect.top >= lastRect.bottom - 2 : false
        ),
      };
    });

    const idx1000 = scheduleInfo.times.indexOf('10:00');
    const idx1430 = scheduleInfo.times.indexOf('14:30');
    addCheck(
      g7,
      'widget:no-horizontal-overflow',
      '384×584 悬浮窗无横向溢出（任务与日程两个标签页均检查）',
      tasksOverflow.scrollWidth <= tasksOverflow.clientWidth + 1 &&
        scheduleOverflow.scrollWidth <= scheduleOverflow.clientWidth + 1,
      {
        tasksTab: tasksOverflow,
        scheduleTab: scheduleOverflow,
      }
    );
    addCheck(
      g7,
      'widget:schedule-timeline-order',
      '点击「今日日程」后渲染 .timeline-item 且 10:00 出现在 14:30 之前',
      Boolean(
        scheduleInfo.scheduleTabSelected &&
          scheduleInfo.items.length > 0 &&
          idx1000 !== -1 &&
          idx1430 !== -1 &&
          idx1000 < idx1430
      ),
      scheduleInfo
    );
    addCheck(
      g7,
      'widget:free-slots-visible',
      '「今日日程」下方可见 .widget-free-slots',
      Boolean(
        scheduleInfo.freeSlotsExists &&
          scheduleInfo.freeSlotsVisible &&
          scheduleInfo.freeSlotsText?.includes('空闲时段')
      ),
      {
        freeSlotsExists: scheduleInfo.freeSlotsExists,
        freeSlotsVisible: scheduleInfo.freeSlotsVisible,
        freeSlotsBelowTimeline: scheduleInfo.freeSlotsBelowTimeline,
        freeSlotsText: scheduleInfo.freeSlotsText,
      }
    );
  } finally {
    await context.close().catch(() => {});
  }
}

async function checkQuickCaptureEscape(page) {
  const openModal = async () => {
    await page.click('.v31-topbar-capture-btn');
    await page.waitForSelector('[role="dialog"][aria-label="闪念"]', { timeout: 10000 });
    await page.waitForSelector('textarea[aria-label="闪念输入框"]', { timeout: 5000 });
  };
  const waitClosed = async () => {
    await page.waitForSelector('[role="dialog"][aria-label="闪念"]', {
      state: 'detached',
      timeout: 5000,
    });
  };

  let escapeClosed = false;
  let escapeError = null;
  let closeButtonClosed = false;
  let closeButtonError = null;
  try {
    await openModal();
    try {
      await page.keyboard.press('Escape');
      await waitClosed();
      escapeClosed = true;
    } catch (err) {
      escapeError = String(err);
    }
    if (!escapeClosed) {
      // Per task contract: if QuickCaptureModal has no Escape binding yet, only test
      // the close button and report the real behavior honestly.
      try {
        await page.click('button[aria-label="关闭闪念"]');
        await waitClosed();
        closeButtonClosed = true;
      } catch (err) {
        closeButtonError = String(err);
      }
    } else {
      // Escape works; additionally verify the close button path works too.
      try {
        await openModal();
        await page.click('button[aria-label="关闭闪念"]');
        await waitClosed();
        closeButtonClosed = true;
      } catch (err) {
        closeButtonError = String(err);
      }
    }
  } catch (err) {
    escapeError = escapeError || String(err);
  }

  addCheck(
    g8,
    'modal:quick-capture-close',
    '点击顶栏「闪念」打开弹窗后按 Escape（或关闭按钮）可正常关闭',
    escapeClosed || closeButtonClosed,
    {
      escapeSupported: escapeClosed,
      closedByEscape: escapeClosed,
      closedByCloseButton: closeButtonClosed,
      note: escapeClosed
        ? 'Escape 已绑定并生效；同时验证关闭按钮可用'
        : 'Escape 未关闭弹窗，按约定仅测试关闭按钮',
      escapeError,
      closeButtonError,
    }
  );
}

async function runChecks() {
  // ============================== EMPTY PHASE ==============================
  for (const viewport of MAIN_VIEWPORTS) {
    const context = await newDesktopContext(viewport);
    const page = await context.newPage();
    attachErrorListeners(page, `empty:${viewport.slug}`);
    try {
      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('h1.topbar-title:has-text("今日聚焦")', { timeout: 15000 });
      await page.waitForSelector('.today-layout', { timeout: 15000 });
      await page.waitForTimeout(700);
      await page.evaluate(() => document.fonts?.ready).catch(() => {});

      if (viewport.width === 1440) {
        await checkOnboardingAndTopbar(page);
        await checkSidebarAlignment(page);
      }

      for (const spec of CORE_PAGES) {
        if (spec.key !== 'today') await navTo(page, spec.nav);
        await waitForPageReady(page, spec);
        await checkOverflow(page, g2, spec, 'empty', viewport);
      }
    } catch (err) {
      executionErrors.push(`[empty:${viewport.slug}] ${err.stack || String(err)}`);
      addCheck(
        g2,
        `overflow:empty:${viewport.slug}:phase`,
        `空态 ${viewport.label} 核心页面遍历执行失败`,
        false,
        { error: String(err) }
      );
    } finally {
      await context.close().catch(() => {});
    }
  }

  // ============================== SEED DEMO DATA ==============================
  {
    const context = await newDesktopContext(MAIN_VIEWPORTS[1]);
    const page = await context.newPage();
    attachErrorListeners(page, 'seed-setup');
    try {
      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.today-layout', { timeout: 15000 });
      await page.waitForSelector('button:has-text("载入演示数据")', { timeout: 10000 });
      await page.click('button:has-text("载入演示数据")');
      await page.waitForFunction(
        () => !document.querySelector('[aria-label="开局引导"]'),
        null,
        { timeout: 15000 }
      );
      await page.waitForTimeout(1200);
    } catch (err) {
      executionErrors.push(`[seed-setup] ${err.stack || String(err)}`);
      addCheck(g2, 'overflow:demo:seed-setup', '载入合成演示数据失败', false, {
        error: String(err),
      });
    } finally {
      await context.close().catch(() => {});
    }
  }

  // ============================== DEMO PHASE ==============================
  for (const viewport of MAIN_VIEWPORTS) {
    const context = await newDesktopContext(viewport);
    const page = await context.newPage();
    attachErrorListeners(page, `demo:${viewport.slug}`);
    try {
      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('h1.topbar-title:has-text("今日聚焦")', { timeout: 15000 });
      await page.waitForSelector('.today-layout', { timeout: 15000 });
      await page.waitForTimeout(700);
      await page.evaluate(() => document.fonts?.ready).catch(() => {});

      for (const spec of CORE_PAGES) {
        if (spec.key !== 'today') await navTo(page, spec.nav);
        await waitForPageReady(page, spec);
        await checkOverflow(page, g2, spec, 'demo', viewport);

        if (viewport.width === 1920 && spec.key === 'calendar') {
          await checkCalendarGate(page);
        }
        if (viewport.width === 1440 && spec.key === 'tasks') {
          await checkAllTasksGate(page);
        }
        if (viewport.width === 1440 && spec.key === 'today') {
          await checkQuickCaptureEscape(page);
        }
      }
    } catch (err) {
      executionErrors.push(`[demo:${viewport.slug}] ${err.stack || String(err)}`);
      addCheck(
        g2,
        `overflow:demo:${viewport.slug}:phase`,
        `演示数据态 ${viewport.label} 核心页面遍历执行失败`,
        false,
        { error: String(err) }
      );
    } finally {
      await context.close().catch(() => {});
    }
  }

  // ============================== WIDGET ==============================
  try {
    await checkWidgetGate();
  } catch (err) {
    executionErrors.push(`[widget-demo] ${err.stack || String(err)}`);
    addCheck(g7, 'widget:phase', '悬浮窗硬闸门执行失败', false, { error: String(err) });
  }
}

function addErrorGateChecks() {
  if (g1.checks.length > 0) return;
  addCheck(g1, 'errors:console', '全程 consoleErrors === 0', consoleErrors.length === 0, {
    count: consoleErrors.length,
    errors: consoleErrors,
  });
  addCheck(g1, 'errors:pageerror', '全程 pageErrors === 0', pageErrors.length === 0, {
    count: pageErrors.length,
    errors: pageErrors,
  });
  addCheck(g1, 'errors:http5xx', '全程无 HTTP 5xx 响应', http5xx.length === 0, {
    count: http5xx.length,
    errors: http5xx,
  });
  addCheck(
    g1,
    'errors:execution',
    '脚本执行无未捕获异常',
    executionErrors.length === 0,
    { count: executionErrors.length, errors: executionErrors }
  );
}

function finalizeResult() {
  addErrorGateChecks();
  for (const gate of gates) {
    if (gate.checks.length === 0) {
      addCheck(gate, `${gate.id}:not-executed`, '硬闸门未执行', false, {
        reason: fatalError ? String(fatalError) : 'no checks recorded',
      });
      gate.passed = false;
    }
  }
  const allChecks = gates.flatMap((gate) => gate.checks);
  const checksPassed = allChecks.filter((check) => check.passed).length;
  const gatesPassed = gates.filter((gate) => gate.passed).length;
  const passed =
    gates.every((gate) => gate.passed) &&
    executionErrors.length === 0 &&
    fatalError === null &&
    consoleErrors.length === 0 &&
    pageErrors.length === 0 &&
    http5xx.length === 0;
  const git = gitInfo();
  const result = {
    generatedAt: new Date().toISOString(),
    mode: 'local-deterministic',
    environment: {
      commit: git.commit,
      server: `isolated standalone (WB_STANDALONE_DESKTOP=1), 127.0.0.1:${PORT} random loopback port`,
      data: 'synthetic only; seeded via POST /api/onboarding/seed-demo',
      isolation: 'temporary SQLite + temporary HOME/TMPDIR via buildCleanEnv + process cleanup',
      desktopMock: 'window.__TAURI__ mocked to standalone-sidecar for desktop-only states',
      network: 'external HTTP(S) blocked (Chromium host-resolver-rules + page route abort)',
      chromium: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      viewports: [...MAIN_VIEWPORTS.map((v) => v.label), `${WIDGET_VIEWPORT.label} (widget)`],
      modelCost: 0,
    },
    summary: {
      passed,
      gatesTotal: gates.length,
      gatesPassed,
      gatesFailed: gates.length - gatesPassed,
      checksTotal: allChecks.length,
      checksPassed,
      checksFailed: allChecks.length - checksPassed,
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
      http5xx: http5xx.length,
      blockedExternalRequests: blockedExternalRequests.length,
      executionErrors: executionErrors.length,
    },
    gates: gates.map((gate) => ({
      ...gate,
      checksPassed: gate.checks.filter((check) => check.passed).length,
      checksTotal: gate.checks.length,
    })),
    errors: {
      consoleErrors,
      pageErrors,
      http5xx,
      blockedExternalRequests,
      executionErrors,
      fatalError: fatalError ? String(fatalError) : null,
    },
  };

  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`);
  }

  console.log('\n=== 个人工作台 V3.2 · QA 阶段 2 第 1 层确定性硬闸门 ===');
  console.log(`commit: ${git.commit}`);
  console.log(
    `隔离环境: standalone 127.0.0.1:${PORT} · 临时 HOME/SQLite · Chromium ${process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH} · 外网已断`
  );
  for (const gate of gates) {
    const passedCount = gate.checks.filter((check) => check.passed).length;
    console.log(
      `[${gate.passed ? 'PASS' : 'FAIL'}] ${gate.id} ${gate.title} (${passedCount}/${gate.checks.length})`
    );
    for (const check of gate.checks) {
      if (check.passed) continue;
      console.log(
        `  - FAIL ${check.id}: ${check.description}${
          check.details !== undefined ? ` :: ${JSON.stringify(check.details)}` : ''
        }`
      );
    }
  }
  console.log(
    `HARD GATES: ${gatesPassed}/${gates.length} gates passed; checks ${checksPassed}/${allChecks.length} passed`
  );
  console.log(
    `consoleErrors=${consoleErrors.length} pageErrors=${pageErrors.length} http5xx=${http5xx.length} blockedExternalRequests=${blockedExternalRequests.length}`
  );
  if (args.out) console.log(`JSON report: ${args.out}`);
  if (!passed) {
    console.error('HARD GATES FAILED');
    process.exitCode = 1;
  } else {
    console.log('ALL HARD GATES PASSED');
    process.exitCode = 0;
  }
  if (!args.out) {
    console.log('\n--- Structured JSON ---');
    console.log(JSON.stringify(result, null, 2));
  }
}

async function main() {
  if (!existsSync(API_SERVER) || !existsSync(WEB_INDEX)) {
    fatalError = new Error(
      '缺少构建产物 apps/api/dist/server.mjs 或 apps/web/dist/index.html，请先运行 npm run build'
    );
    executionErrors.push(String(fatalError));
    finalizeResult();
    return;
  }

  serverProc = spawn(process.execPath, [API_SERVER], {
    cwd: V3_ROOT,
    env: buildCleanEnv({
      WB_HOST: '127.0.0.1',
      WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1',
      WB_PORT: String(PORT),
      WB_DB_PATH: DB_PATH,
      WB_STATIC_DIR: join(V3_ROOT, 'apps/web/dist'),
      WB_STANDALONE_DESKTOP: '1',
      WB_STANDALONE_SECRET: HANDSHAKE_SECRET,
      WB_STANDALONE_CONTROL_SECRET: CONTROL_SECRET,
      WB_NEWS_DELIVERY: 'disabled',
      WB_DISABLE_PATROL: '1',
      WB_EDITION: 'personal',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const captureServerLog = (chunk) => {
    serverLog.push(String(chunk));
    if (serverLog.length > 80) serverLog.shift();
  };
  serverProc.stdout?.on('data', captureServerLog);
  serverProc.stderr?.on('data', captureServerLog);

  try {
    await waitForHealth();
    browser = await launchChromium({
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
    await runChecks();
  } catch (err) {
    fatalError = err;
    executionErrors.push(err instanceof Error ? err.stack || err.message : String(err));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopProcess(serverProc);
    removeTempDir(TMP_DIR);
  }

  finalizeResult();
}

await main();
