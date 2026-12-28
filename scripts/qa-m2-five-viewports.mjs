#!/usr/bin/env node
/**
 * M2 Automated 5-Viewport Playwright QA Script.
 * Verifies strict CSP (style-src 'self'), 0 pageerror, 0 console.error, 0 unexpected 4xx/5xx,
 * 0 horizontal overflow, focus stability, Iron Rule 25 switch scroll safety,
 * SVG review charts, narrow drawer auto-collapse on locate, and member RBAC boundary.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, buildCleanEnv, getFreePort, launchChromium, makeTempDir, removeTempDir, stopProcess } from './lib/qa-runtime.mjs';


const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-runtime-');
const DB_PATH = join(TMP_DIR, 'v3-qa.sqlite');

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
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let browser;
try {
  await waitForHealth();
  const adminPassword = readInitPassword();

  browser = await launchChromium({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });

  // --- Phase 1: Super Admin full functional + 5-viewport audit ---
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const badResponses = [];
  let loggedIn = false;

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (!loggedIn && text.includes('401')) return;
      consoleErrors.push(text);
    }
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('response', (res) => {
    const status = res.status();
    const url = res.url();
    if (status >= 400) {
      if (!loggedIn && status === 401 && url.includes('/api/auth/me')) return;
      badResponses.push(`${status} ${url}`);
    }
  });

  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', adminPassword);
  await page.click('button[type="submit"]');
  await page.waitForSelector('h1.topbar-title');
  loggedIn = true;

  // Verify 3-choice onboarding card & seed demo data
  await page.waitForSelector('button:has-text("载入演示数据")');
  await page.click('button:has-text("载入演示数据")');
  await page.waitForSelector('.task-title:has-text("某三甲医院信创双活存储扩容")');

  // Assert zero inline style attributes anywhere in DOM (Iron Rule 14)
  const checkZeroInlineStyles = async (label) => {
    const count = await page.evaluate(() => document.querySelectorAll('[style]').length);
    if (count > 0) fail(`[${label}] Found ${count} elements with inline style attribute (violates strict CSP)`);
  };

  // Check all 9 views + calendar + admin + settings on 1440x900
  const navViews = ['每日一知', '全部任务', '项目', '阶段看板', '随手记', '周月复盘', '应用导航', '新闻', '日历', '设置', '管理后台', '今日聚焦'];
  for (const label of navViews) {
    await page.click(`.sidebar button:has-text("${label}")`);
    await page.waitForTimeout(180);
    await checkZeroInlineStyles(`1440/${label}`);

    if (label === '全部任务') {
      // Focus stability test while typing continuously in search input
      const searchInput = page.locator('input[aria-label="搜索任务"]');
      await searchInput.click();
      await searchInput.type('双活存储', { delay: 30 });
      const stillFocused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === '搜索任务');
      if (!stillFocused) fail('[全部任务] Search input lost focus during continuous typing');
      await searchInput.fill('');
    }

    if (label === '周月复盘') {
      // Default Markdown preview (no raw ## visible), pure SVG path donut present
      const hasMdH2 = await page.locator('.md-body .md-h2').count();
      const hasSvgPath = await page.locator('svg.chart-svg-donut path').count();
      if (hasMdH2 < 1) fail('[周月复盘] Default Markdown preview missing .md-h2');
      if (hasSvgPath < 1) fail('[周月复盘] Pure SVG <path> donut chart missing');
    }

    if (label === '设置') {
      // Scroll switch into mid-viewport, then toggle iOS switch -> verify scrollY does NOT jump (Iron Rule 25)
      await page.evaluate(() => window.scrollTo(0, 120));
      await page.waitForTimeout(80);
      const sw = page.locator('label[aria-label="外部日历定时同步"]');
      const beforeY = await page.evaluate(() => window.scrollY);
      await sw.click();
      await page.waitForTimeout(250);
      const afterY = await page.evaluate(() => window.scrollY);
      if (Math.abs(afterY - beforeY) > 12) {
        fail(`[设置] iOS switch caused page scroll jump: before=${beforeY}, after=${afterY}`);
      }
      // Verify zero "保存" button exists in settings (Iron Rule 24)
      const saveBtnCount = await page.locator('.view-container button:has-text("保存设置")').count();
      if (saveBtnCount > 0) fail('[设置] Found forbidden manual Save button');
    }

    if (label === '管理后台') {
      // Create a normal member for RBAC check
      await page.click('button:has-text("+ 新建账号")');
      await page.fill('#adm-u', 'qa_member');
      await page.fill('#adm-p', 'member-qa-pass-123');
      await page.click('button:has-text("确认创建")');
      await page.waitForSelector('text=@qa_member');
    }
  }

  // --- Phase 2: 5 Viewports overflow + 1180px drawer breakpoint + Locate auto-collapse ---
  const viewports = [
    { name: '1920x1080', width: 1920, height: 1080 },
    { name: '1440x900', width: 1440, height: 900 },
    { name: '1024x768', width: 1024, height: 768 },
    { name: '820x1180', width: 820, height: 1180 },
    { name: '390x844', width: 390, height: 844 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(150);

    // Ensure assistant drawer is closed first on narrow viewports so we test clean main layout
    if (vp.width <= 1180) {
      const closeBtn = page.locator('button[aria-label="收起助手栏"]');
      if (await closeBtn.isVisible()) await closeBtn.click();
    }

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    if (overflow.scrollWidth > overflow.clientWidth + 1) {
      fail(`[${vp.name}] Horizontal overflow: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`);
    }

    if (vp.name === '1024x768') {
      const mainWidth = await page.evaluate(() => document.querySelector('.main-pane')?.getBoundingClientRect().width ?? 0);
      if (mainWidth < 760) {
        fail(`[1024x768] Main pane too narrow (${mainWidth}px), expected >=760px`);
      }
      // Open assistant drawer -> click 变更 -> click ↗ 定位 -> drawer MUST auto-collapse
      await page.click('button:has-text("协作助手")');
      await page.waitForSelector('.assistant-pane');
      await page.click('.assistant-pane button:has-text("变更")');
      const locateBtn = page.locator('.assistant-pane button:has-text("↗ 定位")').first();
      if (await locateBtn.isVisible()) {
        await locateBtn.click();
        await page.waitForTimeout(180);
        const stillVisible = await page.locator('.assistant-pane').isVisible();
        if (stillVisible) {
          fail('[1024x768] Assistant drawer did NOT auto-collapse after clicking ↗ 定位');
        }
      }
    }
  }

  // --- Phase 3: Normal member RBAC UI & API check ---
  const memberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const memberPage = await memberCtx.newPage();
  await memberPage.goto(BASE_URL, { waitUntil: 'networkidle' });
  await memberPage.fill('#login-username', 'qa_member');
  await memberPage.fill('#login-password', 'member-qa-pass-123');
  await memberPage.click('button[type="submit"]');
  await memberPage.waitForSelector('h1.topbar-title');

  const adminNavVisible = await memberPage.locator('.sidebar button:has-text("管理后台")').count();
  if (adminNavVisible > 0) fail('[RBAC] Member sees Admin navigation item');

  const memberAdminStatus = await memberPage.evaluate(async () => {
    const r = await fetch('/api/admin/users', { credentials: 'same-origin' });
    return r.status;
  });
  if (memberAdminStatus !== 403) fail(`[RBAC] Member /api/admin/users returned ${memberAdminStatus}, expected 403`);

  const memberCap = await memberPage.evaluate(async () => {
    const r = await fetch('/api/agent/capability', { credentials: 'same-origin' });
    return r.json();
  });
  if (memberCap.canHostMemory !== false || memberCap.capabilityMode !== 'restricted') {
    fail(`[RBAC] Member capability leaked: ${JSON.stringify(memberCap)}`);
  }

  if (pageErrors.length > 0) fail(`Page errors: ${pageErrors.join(' | ')}`);
  if (consoleErrors.length > 0) fail(`Console errors: ${consoleErrors.join(' | ')}`);
  if (badResponses.length > 0) fail(`Unexpected HTTP 4xx/5xx: ${badResponses.join(' | ')}`);

  console.log(`TOTAL_FINDINGS: ${findings.length}`);
  if (findings.length > 0) {
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  await stopProcess(serverProc);
  removeTempDir(TMP_DIR);
}
