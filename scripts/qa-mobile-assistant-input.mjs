#!/usr/bin/env node
/**
 * Real headless Chromium mobile (390x844) regression test for Assistant drawer & composer input.
 * Verifies:
 * 1. Opening mobile assistant drawer and focusing textarea survives soft-keyboard viewport shrink (844 -> 460 -> 440 -> 460).
 * 2. Continuous multi-character typing + background SSE state refresh never unmounts/remounts textarea,
 *    never disables it, and keeps document.activeElement on the exact same textarea node.
 * 3. Composer stays visible inside the shortened 460px viewport with 0 horizontal overflow and 0 errors.
 * 4. Desktop (>1000px) crossing into compact (<=1000px) still auto-closes the docked assistant drawer.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCleanEnv,
  getFreePort,
  launchChromium,
  makeTempDir,
  removeTempDir,
  stopProcess,
} from './lib/qa-runtime.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-mobile-input-');
const DB_PATH = join(TMP_DIR, 'mobile-input.sqlite');

const screenshotArgIdx = process.argv.indexOf('--screenshot');
const SCREENSHOT_PATH =
  screenshotArgIdx >= 0 && process.argv[screenshotArgIdx + 1]
    ? resolve(process.argv[screenshotArgIdx + 1])
    : null;

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function waitForHealth() {
  for (let i = 0; i < 40; i += 1) {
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

const serverProc = spawn(process.execPath, [join(ROOT, 'apps/api/dist/server.mjs')], {
  cwd: ROOT,
  env: buildCleanEnv({
    WB_HOST: '127.0.0.1',
    WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1',
    WB_PORT: String(PORT),
    WB_INIT_ADMIN_USER: 'admin',
    WB_DB_PATH: DB_PATH,
    WB_STATIC_DIR: join(ROOT, 'apps/web/dist'),
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let browser;
try {
  await waitForHealth();
  const adminPassword = readInitPassword();

  browser = await launchChromium({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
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
  await page.waitForSelector('#login-password');
  if (await page.locator('#login-username').isVisible()) {
    await page.fill('#login-username', 'admin');
  }
  await page.fill('#login-password', adminPassword);
  await page.click('button[type="submit"]');
  await page.waitForSelector('h1.topbar-title');
  loggedIn = true;

  // Dismiss auto-opened DailyShutdownModal (e.g. evening hours) if present
  await page.waitForTimeout(250);
  if (await page.locator('[role="dialog"]').isVisible()) {
    await page.keyboard.press('Escape');
    await page.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 3000 }).catch(() => null);
  }

  // Mobile starts with assistant drawer closed
  assert((await page.locator('aside.assistant-pane').count()) === 0, 'mobile initial load should start with drawer closed');

  // Open assistant drawer and focus composer textarea
  await page.click('button.topbar-agent-btn');
  const pane = page.locator('aside.assistant-pane');
  await pane.waitFor({ state: 'visible', timeout: 5000 });
  const textarea = pane.locator('textarea.composer-textarea');
  await textarea.waitFor({ state: 'visible', timeout: 5000 });
  await textarea.tap();

  // Record exact DOM node identity before keyboard resize
  const initialFocusOk = await page.evaluate(() => {
    const ta = document.querySelector('aside.assistant-pane textarea.composer-textarea');
    if (!ta) return false;
    window.__mobileInputTaRef = ta;
    return document.activeElement === ta;
  });
  assert(initialFocusOk, 'textarea should be focused after tap');

  // Simulate soft keyboard opening: viewport height drops 844 -> 460
  await page.setViewportSize({ width: 390, height: 460 });
  await page.waitForTimeout(120);

  // Continuously type multiple characters across another height jitter + background SSE refresh
  const samplePart1 = '帮我整理今天优先级最高的三个任务，';
  const samplePart2 = '并在下午三点预留评审时间。';
  await textarea.type(samplePart1, { delay: 15 });

  // Trigger background state mutation via API (triggers SSE broadcast + store refresh)
  const bgMutateStatus = await page.evaluate(async () => {
    const me = await fetch('/api/auth/me', { credentials: 'include' }).then((r) => r.json());
    const csrf = me.csrfToken || '';
    const r = await fetch('/api/actions/task.create', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({
        payload: { title: '后台同步测试任务', priority: 'p2' },
      }),
    });
    return r.status;
  });
  assert(bgMutateStatus >= 200 && bgMutateStatus < 300, `background mutation failed: HTTP ${bgMutateStatus}`);

  // Simulate keyboard height jitter (e.g. suggestion bar / toolbar height change)
  await page.setViewportSize({ width: 390, height: 440 });
  await page.waitForTimeout(100);
  await page.setViewportSize({ width: 390, height: 460 });
  await page.waitForTimeout(100);

  await textarea.type(samplePart2, { delay: 15 });
  await page.waitForTimeout(200);

  const stateAfterTyping = await page.evaluate(() => {
    const paneEl = document.querySelector('aside.assistant-pane');
    const ta = document.querySelector('aside.assistant-pane textarea.composer-textarea');
    const composer = document.querySelector('aside.assistant-pane .assistant-composer');
    const paneRect = paneEl ? paneEl.getBoundingClientRect() : null;
    const composerRect = composer ? composer.getBoundingClientRect() : null;
    const taRect = ta ? ta.getBoundingClientRect() : null;
    return {
      paneVisible: Boolean(paneEl && paneRect && paneRect.width > 0 && paneRect.height > 0),
      sameDomNode: Boolean(ta && ta === window.__mobileInputTaRef),
      activeIsTextarea: Boolean(ta && document.activeElement === ta),
      disabled: ta ? ta.disabled : true,
      value: ta ? ta.value : '',
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      composerTop: composerRect ? Math.round(composerRect.top) : -1,
      composerBottom: composerRect ? Math.round(composerRect.bottom) : 9999,
      taBottom: taRect ? Math.round(taRect.bottom) : 9999,
    };
  });

  assert(stateAfterTyping.paneVisible, 'assistant drawer must remain open after keyboard resize & typing');
  assert(stateAfterTyping.sameDomNode, 'textarea DOM node must not remount');
  assert(stateAfterTyping.activeIsTextarea, 'document.activeElement must stay on composer textarea');
  assert(!stateAfterTyping.disabled, 'composer textarea must not be disabled');
  assert(
    stateAfterTyping.value === `${samplePart1}${samplePart2}`,
    `typed text mismatch: got ${JSON.stringify(stateAfterTyping.value)}`
  );
  assert(
    stateAfterTyping.scrollWidth <= stateAfterTyping.innerWidth,
    `horizontal overflow: scrollWidth=${stateAfterTyping.scrollWidth} > innerWidth=${stateAfterTyping.innerWidth}`
  );
  assert(
    stateAfterTyping.composerTop >= 0 && stateAfterTyping.composerBottom <= stateAfterTyping.innerHeight + 1,
    `composer out of 460px viewport: top=${stateAfterTyping.composerTop}, bottom=${stateAfterTyping.composerBottom}, vh=${stateAfterTyping.innerHeight}`
  );

  if (SCREENSHOT_PATH) {
    await page.screenshot({ path: SCREENSHOT_PATH, fullPage: false });
  }

  // Verify desktop -> mobile crossing still auto-closes docked assistant drawer
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(100);
  if ((await page.locator('aside.assistant-pane').count()) === 0) {
    await page.click('button.topbar-agent-btn');
    await pane.waitFor({ state: 'visible', timeout: 5000 });
  }
  await page.setViewportSize({ width: 900, height: 900 });
  await page.waitForTimeout(150);
  assert(
    (await page.locator('aside.assistant-pane').count()) === 0,
    'crossing desktop (>1000px) -> compact (<=1000px) must still auto-close drawer'
  );

  assert(pageErrors.length === 0, `pageErrors: ${pageErrors.join('; ')}`);
  assert(consoleErrors.length === 0, `consoleErrors: ${consoleErrors.join('; ')}`);
  assert(badResponses.length === 0, `badResponses: ${badResponses.join('; ')}`);

  console.log(
    JSON.stringify({
      ok: true,
      mobileViewport: '390x844->390x460->390x440->390x460',
      stateAfterTyping,
      desktopToCompactAutoClose: true,
      screenshot: SCREENSHOT_PATH,
    })
  );
} finally {
  if (browser) await browser.close();
  await stopProcess(serverProc);
  removeTempDir(TMP_DIR);
}
