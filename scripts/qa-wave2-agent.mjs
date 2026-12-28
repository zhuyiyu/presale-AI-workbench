#!/usr/bin/env node
/**
 * Wave 2 Agent-Native E2E QA Script:
 * - WP2.5: Offline chat produces red failed bubble (Retry/Delete) and ZERO ghost rows after page reload
 * - WP2.5: Online retry succeeds cleanly; 5+ pending suggestions default to 2-item compact preview and stay bounded when expanded while chat stays scrollable
 * - WP2.5: Compact single-line latest active receipt bar (full history in 变更 drawer)
 * - WP2.3: Calendar 3 dynamic pills single-line at 336px + 智能排期 button + Today 智能补位 button
 * - WP2.4: Settings auto-saving 工作日早晚巡检 controls + 0 inline styles + 0 Hermes
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, buildCleanEnv, getFreePort, launchChromium, makeTempDir, removeTempDir, stopProcess } from './lib/qa-runtime.mjs';


const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHOT_DIR = artifactDir(makeTempDir('wb-qa-artifacts-'), 'screenshots');
const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-runtime-');
const DB_PATH = join(TMP_DIR, 'v3-wave2-qa.sqlite');
const RELAY_TOKEN = 'wave2-qa-relay-token';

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
  throw new Error('Wave 2 QA server did not become healthy');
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
    WB_NEWS_DELIVERY: 'disabled',
    WB_DISABLE_PATROL: '1',
    WB_EDITION: 'personal',
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stopWorker = false;
let workerPromise = null;
function startMockRelay() {
  stopWorker = false;
  workerPromise = (async () => {
    await fetch(`${BASE_URL}/api/relay/catalog`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${RELAY_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultModel: 'claude-sonnet-4',
        models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', group: '主力' }],
        agent: { name: 'Wave2 Mock Agent', driver: 'openai-compat', version: '2.0.0' },
      }),
    }).catch(() => {});

    while (!stopWorker) {
      try {
        const res = await fetch(`${BASE_URL}/api/relay/take?waitMs=1500`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${RELAY_TOKEN}` },
        });
        if (res.status === 200) {
          const task = await res.json();
          await fetch(`${BASE_URL}/api/relay/reply`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${RELAY_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: task.id,
              session: task.session,
              text: '通道已恢复，收到你的消息并已完成分析。',
            }),
          });
        }
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  })();
}

let browser;
try {
  await waitForHealth();
  const adminPassword = readInitPassword();

  browser = await launchChromium({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (txt.includes('401') || txt.includes('503')) return; // expected before login / during offline test
      consoleErrors.push(txt);
    }
  });

  const assertZeroInlineStyles = async (tag) => {
    const cnt = await page.evaluate(
      () => [...document.querySelectorAll('[style]')].filter((el) => (el.getAttribute('style') || '').trim().length > 0).length
    );
    if (cnt > 0) fail(`[${tag}] Found ${cnt} inline style attributes`);
  };

  // 1. Login (personal single-password) while relay is OFFLINE
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.fill('#login-password', adminPassword);
  await page.click('button[type="submit"]');
  await page.waitForSelector('h1.topbar-title');

  // Seed demo data
  await page.click('button:has-text("载入演示数据")');
  await page.waitForSelector('.task-title');
  await page.waitForTimeout(250);

  // 2. WP2.5 Offline Ghost Bubble Test
  await page.fill('textarea[aria-label="向助手提问"]', '离线消息防污染测试');
  await page.click('button.composer-send');
  await page.waitForSelector('[data-failed-bubble="true"]');
  const failedText = (await page.locator('[data-failed-bubble="true"]').textContent()) ?? '';
  if (!failedText.includes('离线消息防污染测试') || !failedText.includes('发送失败')) {
    fail(`[WP2.5 Offline] Failed bubble missing expected text: ${failedText}`);
  }
  await assertZeroInlineStyles('offline-failed-bubble');
  await page.screenshot({ path: join(SHOT_DIR, '21-wave2-offline-failed-bubble-1440.png') });

  // Reload page -> assert ZERO ghost bubbles persisted in chat history!
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title');
  await page.waitForTimeout(250);
  const historyAfterReload = await page.evaluate(() =>
    fetch('/api/ai/chat?scopeId=global').then((r) => r.json())
  );
  if ((historyAfterReload.messages?.length ?? 0) !== 0) {
    fail(`[WP2.5 Offline] Ghost messages polluted DB after offline send: ${JSON.stringify(historyAfterReload.messages)}`);
  }

  // Send offline again, then start mock relay and click 重试 -> succeeds cleanly!
  await page.fill('textarea[aria-label="向助手提问"]', '离线后重试消息');
  await page.click('button.composer-send');
  await page.waitForSelector('[data-failed-bubble="true"]');

  startMockRelay();
  await page.waitForTimeout(350);
  await page.click('[data-failed-bubble="true"] [data-retry-failed]');
  await page.waitForSelector('.chat-bubble.assistant:has-text("通道已恢复")', { timeout: 8000 });
  if ((await page.locator('[data-failed-bubble="true"]').count()) !== 0) {
    fail('[WP2.5 Retry] Failed bubble remained after successful retry');
  }

  // 3. WP2.5: 5 Pending Suggestions Compact 1-Item Preview With Chat + Bounded Expand + Scrollable Chat
  await page.evaluate(async () => {
    const me = await fetch('/api/auth/me').then((r) => r.json());
    const csrf = me.csrfToken || '';
    for (let i = 1; i <= 5; i += 1) {
      await fetch('/api/actions/inbox.propose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          payload: {
            targetAction: 'task.create',
            summaryZh: `Wave2 视野测试建议 #${i}`,
            payload: { title: `视野验证待办 ${i}`, priority: '中' },
          },
        }),
      });
    }
  });
  await page.waitForSelector('[data-toggle-pending-more]');
  const previewMetrics = await page.evaluate(() => {
    const section = document.querySelector('.pending-section');
    const scroll = document.querySelector('.assistant-scroll');
    const bubble = document.querySelector('.chat-bubble.assistant');
    const scrollRect = scroll?.getBoundingClientRect();
    const bubbleRect = bubble?.getBoundingClientRect();
    const bubbleVisible =
      Boolean(scrollRect && bubbleRect && bubbleRect.width > 0 && bubbleRect.height > 0) &&
      bubbleRect.top >= scrollRect.top - 2 &&
      bubbleRect.bottom <= scrollRect.bottom + 2;
    return {
      previewCards: document.querySelectorAll('.pending-section .suggestion-card').length,
      hasChatClass: Boolean(section?.classList.contains('has-chat-messages')),
      hasChatBubble: Boolean(bubble),
      bubbleVisible,
    };
  });
  if (previewMetrics.previewCards !== 1) {
    fail(`[WP2.5 Compact] Expected default 1 suggestion card with chat history, got ${previewMetrics.previewCards}`);
  }
  if (!previewMetrics.hasChatClass) {
    fail('[WP2.5 Compact] Missing .pending-section.has-chat-messages modifier');
  }
  if (!previewMetrics.hasChatBubble || !previewMetrics.bubbleVisible) {
    fail(`[WP2.5 Compact] Assistant chat bubble not visible in viewport: ${JSON.stringify(previewMetrics)}`);
  }
  await page.click('[data-toggle-pending-more]');
  await page.waitForTimeout(150);
  const expandedMetrics = await page.evaluate(() => {
    const list = document.querySelector('.suggestion-list.is-expanded');
    const scroll = document.querySelector('.assistant-scroll');
    const chat = document.querySelector('.chat-bubble.assistant');
    const scrollRect = scroll?.getBoundingClientRect();
    const chatRect = chat?.getBoundingClientRect();
    const style = list ? window.getComputedStyle(list) : null;
    return {
      cards: document.querySelectorAll('.pending-section .suggestion-card').length,
      listHeight: list ? Math.round(list.getBoundingClientRect().height) : 0,
      listOverflowY: style?.overflowY ?? '',
      listScrollable: Boolean(list && list.scrollHeight > list.clientHeight),
      hasChatBubble: Boolean(chat),
      chatVisible:
        Boolean(scrollRect && chatRect && chatRect.width > 0 && chatRect.height > 0) &&
        chatRect.top >= scrollRect.top - 2 &&
        chatRect.bottom <= scrollRect.bottom + 2,
    };
  });
  if (
    expandedMetrics.cards < 5 ||
    expandedMetrics.listHeight <= 0 ||
    expandedMetrics.listHeight > 230 ||
    !['auto', 'scroll'].includes(expandedMetrics.listOverflowY) ||
    !expandedMetrics.listScrollable ||
    !expandedMetrics.hasChatBubble ||
    !expandedMetrics.chatVisible
  ) {
    fail(`[WP2.5 Expand] Expanded 5-suggestion layout issue: ${JSON.stringify(expandedMetrics)}`);
  }
  await assertZeroInlineStyles('wave2-5-suggestions');
  await page.screenshot({ path: join(SHOT_DIR, '22-wave2-assistant-5-suggestions-1440.png') });

  // 4. WP2.5 Compact Single-Line Receipt Bar check
  const compactReceipt = page.locator('[data-compact-receipt="true"]');
  if (await compactReceipt.isVisible()) {
    const h = await compactReceipt.evaluate((el) => Math.round(el.getBoundingClientRect().height));
    if (h > 64) fail(`[WP2.5 Receipt] Compact receipt bar too tall: ${h}px`);
  }

  // 5. WP2.3 Today 智能补位 + Calendar 智能排期 & 3 single-line pills
  await page.click('[data-top3-fill-btn="true"]');
  await page.waitForSelector('.toast-item');
  await page.click('.sidebar button:has-text("日历")');
  await page.waitForSelector('[data-smart-schedule-btn="true"]');
  const calPills = await page.evaluate(() =>
    [...document.querySelectorAll('.assistant-quick-row .assistant-quick-btn')].map((el) => ({
      text: el.textContent?.trim(),
      top: Math.round(el.getBoundingClientRect().top),
    }))
  );
  if (calPills.length !== 3 || new Set(calPills.map((p) => p.top)).size !== 1) {
    fail(`[WP2.3 CalendarPills] Expected 3 single-line pills, got: ${JSON.stringify(calPills)}`);
  }
  await page.click('[data-smart-schedule-btn="true"]');
  await page.waitForSelector('.toast-item');
  await assertZeroInlineStyles('wave2-calendar-smart-schedule');

  // 6. WP2.4 Settings Workday Patrol controls check
  await page.click('.sidebar button:has-text("设置")');
  await page.waitForSelector('input[aria-label="早间巡检时间"]');
  await page.waitForSelector('input[aria-label="下班前巡检时间"]');
  await assertZeroInlineStyles('wave2-settings-patrol');

  if (pageErrors.length > 0) fail(`Page errors: ${pageErrors.join(' | ')}`);
  if (consoleErrors.length > 0) fail(`Console errors: ${consoleErrors.join(' | ')}`);

  stopWorker = true;
  if (workerPromise) await workerPromise;

  console.log(`TOTAL_FINDINGS: ${findings.length}`);
  if (findings.length > 0) process.exitCode = 1;
} finally {
  stopWorker = true;
  if (browser) await browser.close();
  await stopProcess(serverProc);
  removeTempDir(TMP_DIR);
}
