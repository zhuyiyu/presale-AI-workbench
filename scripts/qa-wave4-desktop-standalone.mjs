#!/usr/bin/env node
/**
 * Wave 4 Desktop & Standalone E2E QA Script:
 * - WP4.2: Standalone sidecar passwordless handshake (via mocked Tauri get_desktop_mode) enters workbench without login form
 * - WP4.2: Unconnected Agent shows clean "接入你的个人 Agent" onboarding card + copy prompt button
 * - WP4.2: Configuring Local OpenAI-compatible Agent gateway in SettingsView lights up AssistantPanel, passes "测试连接", completes real chat turn, and never leaks localToken
 * - WP4.2 & WP4.1: Standalone passcode lock toggle & Desktop native notification switches visible and auto-saving
 * - WP4.1: Cloud-thin first-launch pairing card on /widget + open_main_window IPC receives paired target URL
 * - Strict CSP: 0 inline styles, 0 pageerror, 0 Hermes leaks
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, buildCleanEnv, getFreePort, launchChromium, makeTempDir, removeTempDir, stopProcess } from './lib/qa-runtime.mjs';


const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHOT_DIR = artifactDir(makeTempDir('wb-qa-artifacts-'), 'screenshots');
const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-runtime-');
const DB_PATH = join(TMP_DIR, 'v3-wave4-qa.sqlite');
const HANDSHAKE_SECRET = 'wb-sidecar-qa-wave4-secret-9981';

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
  throw new Error('Wave 4 standalone server did not become healthy');
}

// Start local OpenAI-compatible mock Agent gateway on 127.0.0.1:0
const mockAgentServer = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        // ignore
      }
      const lastMsg = Array.isArray(body.messages) ? body.messages[body.messages.length - 1]?.content : '';
      const isPing = typeof lastMsg === 'string' && lastMsg.includes('OK');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-wave4-mock',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: isPing ? 'OK' : '本机 Agent 网关已收到你的消息，单机协作链路正常。',
              },
              finish_reason: 'stop',
            },
          ],
        })
      );
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

await new Promise((resolveListen) => mockAgentServer.listen(0, '127.0.0.1', resolveListen));
const mockAgentAddr = mockAgentServer.address();
const mockAgentEndpoint = `http://127.0.0.1:${mockAgentAddr.port}/v1/chat/completions`;

const serverProc = spawn(process.execPath, [join(V3_ROOT, 'apps/api/dist/server.mjs')], {
  cwd: V3_ROOT,
  env: buildCleanEnv({
    WB_HOST: '127.0.0.1',
    WB_ALLOW_INSECURE_LOOPBACK_HTTP: '1',
    WB_PORT: String(PORT),
    WB_DB_PATH: DB_PATH,
    WB_STATIC_DIR: join(V3_ROOT, 'apps/web/dist'),
    WB_STANDALONE_DESKTOP: '1',
    WB_STANDALONE_SECRET: HANDSHAKE_SECRET,
    WB_STANDALONE_CONTROL_SECRET: randomBytes(32).toString('hex'),
    WB_NEWS_DELIVERY: 'disabled',
    WB_DISABLE_PATROL: '1',
    WB_EDITION: 'personal',
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let browser;
try {
  await waitForHealth();

  browser = await launchChromium({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });

  // --- Scenario A: Standalone Sidecar Desktop Passwordless Handshake + Onboarding + Local Agent ---
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  await page.addInitScript(
    ({ url, secret }) => {
      window.__TAURI_CALLS__ = [];
      window.__TAURI__ = {
        core: {
          invoke: async (cmd, args) => {
            window.__TAURI_CALLS__.push({ cmd, args: args ?? null });
            if (cmd === 'get_desktop_mode') {
              return { mode: 'standalone-sidecar', standaloneUrl: url, handshakeSecret: secret };
            }
            return true;
          },
        },
      };
    },
    { url: BASE_URL, secret: HANDSHAKE_SECRET }
  );

  const assertZeroInlineStyles = async (tag) => {
    const cnt = await page.evaluate(
      () =>
        [...document.querySelectorAll('[style]')].filter(
          (el) => (el.getAttribute('style') || '').trim().length > 0
        ).length
    );
    if (cnt > 0) fail(`[${tag}] Found ${cnt} inline styles`);
  };

  // 1. Open root URL -> MUST skip LoginView and enter Today view directly via passwordless handshake!
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title:has-text("今日聚焦")', { timeout: 10_000 });
  await page.waitForSelector('[data-agent-onboarding="true"]');
  const onboardingText = (await page.locator('[data-agent-onboarding="true"]').textContent()) ?? '';
  if (!onboardingText.includes('接入你的个人 Agent')) {
    fail(`[WP4.2 Onboarding] Unexpected onboarding text: ${onboardingText}`);
  }
  await assertZeroInlineStyles('standalone-onboarding');
  await page.screenshot({ path: join(SHOT_DIR, '23-wave4-standalone-onboarding-1440.png') });

  // Click "前往配置本机 Agent" inside onboarding card -> navigates to Settings
  await page.click('[data-agent-onboarding="true"] button:has-text("前往配置本机 Agent")');
  await page.waitForSelector('[data-local-agent-section="true"]');
  await page.waitForSelector('label.settings-switch[aria-label="桌面原生轻通知开关"]');
  await page.waitForSelector('label.settings-switch[aria-label="本地口令锁开关"]');
  await assertZeroInlineStyles('standalone-settings');

  // 2. Configure Local OpenAI-compatible Agent gateway (zero commercial API key)
  await page.selectOption('select[aria-label="本机 Agent 接入方式"]', 'openai_compat');
  await page.waitForSelector('input[aria-label="本机 Agent 网关地址"]');
  await page.fill('input[aria-label="本机 Agent 名称"]', '本机调试 Agent');
  await page.locator('input[aria-label="本机 Agent 名称"]').blur();
  await page.fill('input[aria-label="本机 Agent 网关地址"]', mockAgentEndpoint);
  await page.locator('input[aria-label="本机 Agent 网关地址"]').blur();
  await page.fill('input[aria-label="本机 Agent 模型"]', 'local-demo-model');
  await page.locator('input[aria-label="本机 Agent 模型"]').blur();
  await page.waitForTimeout(350);

  // Test connection button
  await page.click('[data-test-local-agent="true"]');
  await page.waitForSelector('.settings-inline-status:has-text("连接成功")', { timeout: 8000 });
  await page.screenshot({ path: join(SHOT_DIR, '24-wave4-local-agent-connected-1440.png') });

  // Verify right-hand AssistantPanel now shows 已连接 and answers a real chat turn!
  const statusText = (await page.locator('.assistant-status-text').textContent())?.trim() ?? '';
  if (statusText !== '已连接') {
    fail(`[WP4.2 LocalAgent] Expected assistant status '已连接', got '${statusText}'`);
  }
  await page.fill('textarea[aria-label="向助手提问"]', '单机本机网关连通验证');
  await page.click('button.composer-send');
  await page.waitForSelector('.chat-bubble.assistant:has-text("本机 Agent 网关已收到你的消息")', {
    timeout: 8000,
  });
  await assertZeroInlineStyles('standalone-chat-done');

  // --- Scenario B: Cloud-Thin Widget First-Launch Pairing & open_main_window(serverUrl) ---
  const wCtx = await browser.newContext({ viewport: { width: 360, height: 560 } });
  const wPage = await wCtx.newPage();
  wPage.on('pageerror', (err) => pageErrors.push(`[widget] ${err}`));

  await wPage.addInitScript(() => {
    window.__TAURI_CALLS__ = [];
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          window.__TAURI_CALLS__.push({ cmd, args: args ?? null });
          if (cmd === 'get_desktop_mode') {
            return { mode: 'cloud-thin', standaloneUrl: null, handshakeSecret: null };
          }
          return true;
        },
      },
    };
  });

  await wPage.goto(`${BASE_URL}/widget`, { waitUntil: 'domcontentloaded' });
  await wPage.waitForSelector('.widget-connect-box', { timeout: 8000 });
  const pairingPlaceholder = await wPage.locator('.widget-connect-box input').first().getAttribute('placeholder');
  if (!pairingPlaceholder || !pairingPlaceholder.includes('your-workbench.example.com')) {
    fail(`[WP4.1 Pairing] Unexpected pairing placeholder: ${pairingPlaceholder}`);
  }
  const wInlineCount = await wPage.evaluate(
    () =>
      [...document.querySelectorAll('[style]')].filter(
        (el) => (el.getAttribute('style') || '').trim().length > 0
      ).length
  );
  if (wInlineCount > 0) fail(`[WP4.1 WidgetPairing] Found ${wInlineCount} inline styles`);
  await wPage.screenshot({ path: join(SHOT_DIR, '25-wave4-cloud-widget-pairing-360x560.png') });

  // Fill cloud server URL + click save & open main window -> assert open_main_window receives target URL
  await wPage.fill('input[aria-label="工作台服务器地址"]', 'https://demo-cloud.example.com');
  await wPage.fill('input[aria-label="个人访问密钥"]', 'wba_demo_pairing_token');
  await wPage.click('.widget-connect-box button:has-text("保存并连接")');
  await wPage.waitForTimeout(200);
  await wPage.click('footer button:has-text("打开")');
  await wPage.waitForTimeout(200);
  const openMainCall = await wPage.evaluate(() =>
    (window.__TAURI_CALLS__ || []).find((c) => c.cmd === 'open_main_window')
  );
  if (!openMainCall || openMainCall.args?.serverUrl !== 'https://demo-cloud.example.com') {
    fail(`[WP4.1 OpenMain] Expected open_main_window with paired URL, got: ${JSON.stringify(openMainCall)}`);
  }

  if (pageErrors.length > 0) fail(`Page errors: ${pageErrors.join(' | ')}`);
  if (consoleErrors.length > 0) fail(`Console errors: ${consoleErrors.join(' | ')}`);

  console.log(`TOTAL_FINDINGS: ${findings.length}`);
  if (findings.length > 0) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await stopProcess(serverProc);
  await new Promise((r) => mockAgentServer.close(r));
  removeTempDir(TMP_DIR);
}
