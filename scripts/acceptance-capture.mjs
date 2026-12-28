#!/usr/bin/env node
/**
 * QA1 UI baseline capture for the local LobeHub Acceptance round.
 *
 * Starts an isolated standalone Workbench backend (127.0.0.1, random port,
 * temporary DB/HOME, synthetic data only), drives the real built web app with
 * the repository's existing Playwright dependency, and captures:
 *   - core pages in empty + seeded-demo states at 1920x1080 / 1440x900 / 390x844
 *   - right assistant panel in unconnected + active-session states
 *   - login page
 *   - 384x584 widget in empty + seeded-demo states (今日任务 / 今日日程 tabs)
 *   - short recordings for widget expand/collapse and passcode-lock form expand
 *
 * Pass --only <id,id,...> to capture just the selected pages (same isolated
 * standalone backend and synthetic fixtures; no videos unless their ids are
 * selected). Without --only the full baseline set is captured.
 *
 * No project dependencies are installed, no external network is used, and no
 * login/publish command is invoked. Output goes to --out and --manifest.
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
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
  const args = { out: '', manifest: '', only: null };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--out') args.out = argv[++i] || '';
    else if (key === '--manifest') args.manifest = argv[++i] || '';
    else if (key === '--only') args.only = argv[++i] ?? '';
    else if (key === '--help' || key === '-h') {
      console.log(
        'Usage: node scripts/acceptance-capture.mjs --out <assetsDir> [--manifest <file>] [--only <id,id,...>]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${key}`);
    }
  }
  if (!args.out) throw new Error('--out <assetsDir> is required');
  args.out = resolve(args.out);
  args.manifest = resolve(args.manifest || join(dirname(args.out), 'capture-manifest.json'));
  return args;
}

const ONLY_IDS = [
  'today',
  'calendar',
  'all-tasks',
  'projects-table',
  'projects-board',
  'notes',
  'review',
  'settings',
  'assistant-unconnected',
  'assistant-session',
  'login',
  'widget',
  'widget-video',
  'lock-form-video',
];
const ONLY_ALIASES = {
  tasks: 'all-tasks',
  'settings-lock': 'lock-form-video',
};

function parseOnly(raw) {
  if (raw === null) return null;
  const tokens = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (tokens.length === 0) throw new Error('--only requires at least one page id');
  const selected = new Set();
  for (const token of tokens) {
    const canonical = ONLY_ALIASES[token] ?? token;
    if (!ONLY_IDS.includes(canonical)) {
      throw new Error(`Unknown --only id "${token}". Valid ids: ${ONLY_IDS.join(', ')}`);
    }
    selected.add(canonical);
  }
  return selected;
}

const args = parseArgs(process.argv.slice(2));
const selectedOnly = parseOnly(args.only);
const wants = (id) => !selectedOnly || selectedOnly.has(id);
mkdirSync(args.out, { recursive: true });
mkdirSync(dirname(args.manifest), { recursive: true });

const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa1-runtime-');
const DB_PATH = join(TMP_DIR, 'wb-v32-qa1.sqlite');
const HANDSHAKE_SECRET = randomBytes(32).toString('hex');
const CONTROL_SECRET = randomBytes(32).toString('hex');
const VIDEO_TMP_DIR = makeTempDir('wb-qa1-video-');

const VIEWPORTS = [
  { label: '1920x1080', width: 1920, height: 1080, slug: '1920' },
  { label: '1440x900', width: 1440, height: 900, slug: '1440' },
  { label: '390x844', width: 390, height: 844, slug: '390' },
];
const WIDGET_VIEWPORT = { label: '384x584', width: 384, height: 584, slug: '384' };

const shots = [];
const videos = [];
const consoleErrors = [];
const pageErrors = [];

function recordError(kind, text) {
  if (kind === 'console') consoleErrors.push(text);
  else pageErrors.push(text);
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
  throw new Error('Isolated standalone server did not become healthy');
}

// Mock local OpenAI-compatible agent gateway (loopback only, synthetic reply).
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
        // ignore malformed JSON
      }
      const last = Array.isArray(body.messages) ? body.messages[body.messages.length - 1] : null;
      const content = typeof last?.content === 'string' ? last.content : '';
      const isPing = content.includes('OK') || content.includes('连接测试');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-wb-qa1-mock',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: isPing
                  ? 'OK'
                  : '已收到。今天先核对星号技术条款，再跟进 POC 验收签字。',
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
const mockAgentPort = mockAgentServer.address().port;
const mockAgentEndpoint = `http://127.0.0.1:${mockAgentPort}/v1/chat/completions`;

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
    WB_STANDALONE_CONTROL_SECRET: CONTROL_SECRET,
    WB_NEWS_DELIVERY: 'disabled',
    WB_DISABLE_PATROL: '1',
    WB_EDITION: 'personal',
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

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

function attachErrorListeners(page, tag, { ignore401 = false } = {}) {
  page.on('pageerror', (err) => recordError('page', `[${tag}] ${String(err)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (ignore401 && /401 \(Unauthorized\)/.test(text)) return;
      recordError('console', `[${tag}] ${text}`);
    }
  });
}

async function newDesktopContext(browser, viewport, options = {}) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
    ...options,
  });
  await context.addInitScript(tauriInit, { url: BASE_URL, secret: HANDSHAKE_SECRET });
  return context;
}

async function newPlainContext(browser, viewport, options = {}) {
  return browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
    ...options,
  });
}

const VIEW_SELECTORS = {
  今日聚焦: '.today-layout',
  日历: '.cal-workspace',
  全部任务: '.tasks-page',
  项目: '.section-stack',
  阶段看板: '.kanban-board',
  随手记: '.notes-shell',
  周月复盘: '.review-page',
  设置: '.settings-page',
};

const PAGE_SPECS = [
  { key: 'today', nav: '今日聚焦', file: 'today', title: '今日聚焦' },
  { key: 'calendar', nav: '日历', file: 'calendar', title: '日历' },
  { key: 'tasks', nav: '全部任务', file: 'all-tasks', title: '全部任务' },
  { key: 'projects-table', nav: '项目', file: 'projects-table', title: '项目（表格）' },
  { key: 'projects-board', nav: '阶段看板', file: 'projects-board', title: '项目（看板）' },
  { key: 'notes', nav: '随手记', file: 'notes', title: '随手记' },
  { key: 'review', nav: '周月复盘', file: 'review', title: '周月复盘' },
  { key: 'settings', nav: '设置', file: 'settings', title: '设置' },
];

async function navTo(page, label) {
  const width = page.viewportSize()?.width ?? 1440;
  if (width <= 1000) {
    const menuBtn = page.locator('button[aria-label="打开导航菜单"]');
    if (await menuBtn.isVisible().catch(() => false)) {
      await menuBtn.click();
      await page.waitForSelector('.sidebar.mobile-open', { timeout: 5000 });
    }
  }
  await page.locator(`button.nav-item:has-text("${label}")`).first().click();
  await page.waitForFunction(
    (expected) => {
      const el = document.querySelector('h1.topbar-title');
      return Boolean(el && (el.textContent || '').includes(expected));
    },
    label,
    { timeout: 10000 }
  );
  const selector = VIEW_SELECTORS[label];
  if (selector) await page.waitForSelector(selector, { timeout: 15000 });
  await page.waitForTimeout(650);
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
}

async function ensureAssistantOpen(page) {
  const width = page.viewportSize()?.width ?? 1440;
  const pane = page.locator('aside.assistant-pane');
  if (await pane.isVisible().catch(() => false)) return;
  const openBtn = page.locator('button[aria-label="打开个人 Agent"]');
  if (width <= 1000 && (await openBtn.isVisible().catch(() => false))) {
    await openBtn.click();
  } else {
    await page.waitForSelector('aside.assistant-pane', { timeout: 5000 });
  }
  await page.waitForSelector('aside.assistant-pane', { timeout: 5000 });
}

async function closeAssistantIfMobile(page) {
  const width = page.viewportSize()?.width ?? 1440;
  if (width > 1000) return;
  const closeBtn = page.locator('button[aria-label="收起助手栏"]');
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
    await page.waitForTimeout(250);
  }
}

async function snap(page, meta) {
  const file = `${meta.file}.png`;
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(args.out, file), animations: 'disabled' });
  shots.push({ ...meta, file });
  return file;
}

function nowSec() {
  return Date.now() / 1000;
}

async function recordVideoClip(browser, viewport, name, description, drive, meta = {}) {
  const context = await newDesktopContext(browser, viewport);
  const page = await context.newPage();
  attachErrorListeners(page, `video:${name}`);
  const frameDir = join(VIDEO_TMP_DIR, name);
  mkdirSync(frameDir, { recursive: true });
  const frames = [];
  let recording = true;
  let frameIndex = 0;
  const frameLoop = (async () => {
    while (recording) {
      const t = nowSec();
      const framePath = join(frameDir, `frame_${String(frameIndex).padStart(6, '0')}.png`);
      try {
        await page.screenshot({ path: framePath });
        frames.push({ path: framePath, t });
        frameIndex += 1;
      } catch {
        // page may be navigating/closing; skip frame
      }
      await new Promise((r) => setTimeout(r, 140));
    }
  })();
  const marks = [];
  const mark = (kind, text) => {
    marks.push({ wall: nowSec(), kind, text });
  };
  try {
    // Wait until the first frame exists so t=0 is a real captured frame.
    for (let i = 0; i < 80 && frames.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await drive(page, mark);
    await page.waitForTimeout(500);
  } finally {
    recording = false;
    await frameLoop;
    await context.close();
  }
  if (frames.length < 2) throw new Error(`No frames captured for ${name}`);
  const startWall = frames[0].t;
  const mp4File = `${name}.mp4`;
  const mp4Path = join(args.out, mp4File);
  const concatPath = join(frameDir, 'concat.txt');
  const lines = [];
  for (let i = 0; i < frames.length; i += 1) {
    const nextT = i + 1 < frames.length ? frames[i + 1].t : frames[i].t + 0.3;
    const duration = Math.max(nextT - frames[i].t, 0.03);
    lines.push(`file '${frames[i].path}'`);
    lines.push(`duration ${duration.toFixed(3)}`);
  }
  lines.push(`file '${frames[frames.length - 1].path}'`);
  writeFileSync(concatPath, `${lines.join('\n')}\n`);
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatPath,
      '-vf',
      'fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v',
      'libx264',
      '-crf',
      '23',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      mp4Path,
    ],
    { stdio: 'ignore' }
  );
  const probeRaw = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=width,height,nb_frames',
      '-of',
      'json',
      mp4Path,
    ],
    { encoding: 'utf8' }
  );
  const probe = JSON.parse(probeRaw);
  const chapters = marks.map((m) => {
    const t = Math.round(Math.max(m.wall - startWall, 0) * 100) / 100;
    return m.kind === 'step'
      ? { kind: 'step', t, label: m.text }
      : { kind: m.kind, t, note: m.text };
  });
  videos.push({
    file: mp4File,
    description,
    chapters,
    durationSec: Number(probe.format?.duration ?? 0),
    width: probe.streams?.[0]?.width ?? viewport.width,
    height: probe.streams?.[0]?.height ?? viewport.height,
    ...meta,
  });
}

let browser;
try {
  await waitForHealth();

  browser = await launchChromium({
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });

  // ============================== EMPTY PHASE ==============================
  const wantsEmptyMain = PAGE_SPECS.some((spec) => wants(spec.file));
  const wantsAssistantUnconnected = wants('assistant-unconnected');
  const wantsLogin = wants('login');
  for (const viewport of VIEWPORTS) {
    if (wantsEmptyMain || wantsAssistantUnconnected) {
      const context = await newDesktopContext(browser, viewport);
      const page = await context.newPage();
      attachErrorListeners(page, `empty:${viewport.slug}`);

      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('h1.topbar-title:has-text("今日聚焦")', { timeout: 15000 });
      await page.waitForSelector('.today-layout', { timeout: 15000 });
      await page.waitForTimeout(700);

      for (const spec of PAGE_SPECS) {
        if (!wants(spec.file)) continue;
        if (spec.nav !== '今日聚焦') await navTo(page, spec.nav);
        if (spec.key === 'projects-table') {
          await page
            .locator('.projects-table-desktop:visible, .projects-cards-mobile:visible')
            .first()
            .waitFor({ timeout: 10000 });
        }
        if (spec.key === 'projects-board') {
          await page.waitForSelector('.kanban-board', { timeout: 10000 });
        }
        await snap(page, {
          page: spec.key,
          title: spec.title,
          state: 'empty',
          stateLabel: '空态',
          viewport: viewport.label,
          viewportSlug: viewport.slug,
          file: `${spec.file}-empty-${viewport.slug}`,
          description: `${spec.title}页面在空工作区（未载入演示数据）时的${viewport.label}视口截图。`,
        });
      }

      if (wantsAssistantUnconnected) {
        // Assistant unconnected state (empty workspace, local agent not configured)
        await navTo(page, '今日聚焦');
        await ensureAssistantOpen(page);
        await page.waitForSelector('[data-agent-onboarding="true"]', { timeout: 10000 });
        await page.waitForTimeout(300);
        await snap(page, {
          page: 'assistant-unconnected',
          title: '右侧助手（未接入态）',
          state: 'empty',
          stateLabel: '空态/未接入',
          viewport: viewport.label,
          viewportSlug: viewport.slug,
          file: `assistant-unconnected-${viewport.slug}`,
          description: `右侧个人 Agent 栏在未接入本机 Agent 时的${viewport.label}视口截图，展示“接入你的个人 Agent”引导卡。`,
        });
        await closeAssistantIfMobile(page);
      }

      await context.close();
    }

    if (wantsLogin) {
      // Login page (plain browser context, no Tauri mock, no cookie)
      const loginCtx = await newPlainContext(browser, viewport);
      const loginPage = await loginCtx.newPage();
      attachErrorListeners(loginPage, `login-empty:${viewport.slug}`, { ignore401: true });
      await loginPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await loginPage.waitForSelector('.login-card', { timeout: 10000 });
      await loginPage.waitForTimeout(300);
      await snap(loginPage, {
        page: 'login',
        title: '登录',
        state: 'empty',
        stateLabel: '空态/登录页',
        viewport: viewport.label,
        viewportSlug: viewport.slug,
        file: `login-empty-${viewport.slug}`,
        description: `登录页面在空数据库时的${viewport.label}视口截图。`,
      });
      await loginCtx.close();
    }
  }

  // Widget empty state at 384x584 (standalone desktop shell mock; expanded)
  if (wants('widget')) {
    const context = await newDesktopContext(browser, WIDGET_VIEWPORT);
    const page = await context.newPage();
    attachErrorListeners(page, 'widget-empty');
    await page.goto(`${BASE_URL}/widget`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button.widget-orb-btn, .widget-card', { timeout: 15000 });
    if (await page.locator('button.widget-orb-btn').isVisible().catch(() => false)) {
      await page.click('button.widget-orb-btn');
    }
    await page.waitForSelector('.widget-card', { timeout: 10000 });
    await page.waitForSelector('.widget-mode-tabs', { timeout: 10000 });
    await page.waitForTimeout(800);
    await snap(page, {
      page: 'widget',
      title: '悬浮窗',
      state: 'empty',
      stateLabel: '空态',
      viewport: WIDGET_VIEWPORT.label,
      viewportSlug: WIDGET_VIEWPORT.slug,
      file: `widget-empty-${WIDGET_VIEWPORT.slug}`,
      description: `384×584 悬浮窗在空工作区、展开状态下的截图，顶部提供「今日任务 / 今日日程」双标签切换，当前为默认「今日任务」标签页并展示空态。`,
    });
    await context.close();
  }

  // ============================== SEED DEMO + LOCAL AGENT ==============================
  {
    const viewport = VIEWPORTS[1];
    const context = await newDesktopContext(browser, viewport);
    const page = await context.newPage();
    attachErrorListeners(page, 'seed-setup');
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

    if (wants('settings') || wants('assistant-session')) {
      // Configure local agent through the real Settings UI
      await navTo(page, '设置');
      await page.waitForSelector('[data-local-agent-section="true"]', { timeout: 10000 });
      await page.selectOption('select[aria-label="本机 Agent 接入方式"]', 'openai_compat');
      await page.waitForSelector('input[aria-label="本机 Agent 网关地址"]', { timeout: 5000 });
      await page.fill('input[aria-label="本机 Agent 名称"]', '本机调试 Agent');
      await page.locator('input[aria-label="本机 Agent 名称"]').blur();
      await page.fill('input[aria-label="本机 Agent 网关地址"]', mockAgentEndpoint);
      await page.locator('input[aria-label="本机 Agent 网关地址"]').blur();
      await page.fill('input[aria-label="本机 Agent 模型"]', 'local-demo-model');
      await page.locator('input[aria-label="本机 Agent 模型"]').blur();
      await page.waitForTimeout(400);
      await page.click('[data-test-local-agent="true"]');
      await page.waitForSelector('.settings-inline-status:has-text("连接成功")', { timeout: 10000 });
      await page.waitForTimeout(700);

      // Create one persisted assistant chat turn for the session-state screenshots
      await navTo(page, '今日聚焦');
      await ensureAssistantOpen(page);
      await page.waitForSelector('textarea[aria-label="向助手提问"]', { timeout: 10000 });
      await page.fill('textarea[aria-label="向助手提问"]', '请用一句话说明今天最该先做什么。');
      await page.click('button.composer-send');
      await page.waitForSelector('.chat-bubble.assistant', { timeout: 15000 });
      await page.waitForFunction(
        () => {
          const send = document.querySelector('button.composer-send');
          return send && !send.disabled;
        },
        null,
        { timeout: 15000 }
      ).catch(() => {});
      await page.waitForTimeout(800);
    }
    await context.close();
  }

  // ============================== DEMO PHASE ==============================
  const wantsDemoMain = PAGE_SPECS.some((spec) => wants(spec.file));
  const wantsAssistantSession = wants('assistant-session');
  for (const viewport of VIEWPORTS) {
    if (wantsDemoMain || wantsAssistantSession) {
      const context = await newDesktopContext(browser, viewport);
      const page = await context.newPage();
      attachErrorListeners(page, `demo:${viewport.slug}`);

      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('h1.topbar-title:has-text("今日聚焦")', { timeout: 15000 });
      await page.waitForSelector('.today-layout', { timeout: 15000 });
      await page.waitForTimeout(900);

      for (const spec of PAGE_SPECS) {
        if (!wants(spec.file)) continue;
        if (spec.nav !== '今日聚焦') await navTo(page, spec.nav);
        if (spec.key === 'projects-table') {
          await page
            .locator('.projects-table-desktop:visible, .projects-cards-mobile:visible')
            .first()
            .waitFor({ timeout: 10000 });
        }
        if (spec.key === 'projects-board') {
          await page.waitForSelector('.kanban-board', { timeout: 10000 });
        }
        if (spec.key === 'notes') {
          await page.waitForTimeout(500);
        }
        if (spec.key === 'review') {
          await page.waitForTimeout(500);
        }
        await snap(page, {
          page: spec.key,
          title: spec.title,
          state: 'demo',
          stateLabel: '演示数据',
          viewport: viewport.label,
          viewportSlug: viewport.slug,
          file: `${spec.file}-demo-${viewport.slug}`,
          description: `${spec.title}页面在载入脱敏演示数据后的${viewport.label}视口截图。`,
        });
        if (spec.key === 'today' && viewport.slug === '1440') {
          await page.click('button.v31-topbar-capture-btn');
          await page.waitForSelector('[role="dialog"][aria-label="闪念"]', { timeout: 10000 });
          await page.waitForSelector('textarea[aria-label="闪念输入框"]', { timeout: 5000 });
          await page.waitForTimeout(400);
          await snap(page, {
            page: 'notes',
            title: '闪念弹窗（原“快记”改名）',
            state: 'demo',
            stateLabel: '演示数据',
            viewport: viewport.label,
            viewportSlug: viewport.slug,
            file: 'shannian-modal-1440',
            description: `在今日聚焦页打开顶栏“闪念”弹窗后的${viewport.label}视口截图，用于验收“快记”改名为“闪念”后的弹窗界面。`,
          });
          await page.click('button[aria-label="关闭闪念"]');
          await page
            .waitForSelector('[role="dialog"][aria-label="闪念"]', { state: 'detached', timeout: 5000 });
          await page.waitForTimeout(250);
        }
      }

      if (wantsAssistantSession) {
        // Assistant active session state
        await navTo(page, '今日聚焦');
        await ensureAssistantOpen(page);
        await page.waitForSelector('.chat-bubble.assistant', { timeout: 10000 });
        await page.waitForTimeout(400);
        await snap(page, {
          page: 'assistant-session',
          title: '右侧助手（有会话态）',
          state: 'demo',
          stateLabel: '演示数据/有会话',
          viewport: viewport.label,
          viewportSlug: viewport.slug,
          file: `assistant-session-${viewport.slug}`,
          description: `右侧个人 Agent 栏在已连接本机 Agent 并完成一轮对话后的${viewport.label}视口截图。`,
        });
        await closeAssistantIfMobile(page);
      }

      await context.close();
    }

    if (wantsLogin) {
      // Login page after demo data exists
      const loginCtx = await newPlainContext(browser, viewport);
      const loginPage = await loginCtx.newPage();
      attachErrorListeners(loginPage, `login-demo:${viewport.slug}`, { ignore401: true });
      await loginPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await loginPage.waitForSelector('.login-card', { timeout: 10000 });
      await loginPage.waitForTimeout(300);
      await snap(loginPage, {
        page: 'login',
        title: '登录',
        state: 'demo',
        stateLabel: '演示数据后',
        viewport: viewport.label,
        viewportSlug: viewport.slug,
        file: `login-demo-${viewport.slug}`,
        description: `登录页面在载入演示数据后的${viewport.label}视口截图。`,
      });
      await loginCtx.close();
    }
  }

  // Widget demo state at 384x584 (expanded)
  if (wants('widget')) {
    const context = await newDesktopContext(browser, WIDGET_VIEWPORT);
    const page = await context.newPage();
    attachErrorListeners(page, 'widget-demo');
    await page.goto(`${BASE_URL}/widget`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button.widget-orb-btn, .widget-card', { timeout: 15000 });
    if (await page.locator('button.widget-orb-btn').isVisible().catch(() => false)) {
      await page.click('button.widget-orb-btn');
    }
    await page.waitForSelector('.widget-card', { timeout: 10000 });
    await page.waitForSelector('.widget-mode-tabs', { timeout: 10000 });
    await page.waitForSelector('.widget-task-card', { timeout: 10000 });
    await page.waitForTimeout(500);
    await snap(page, {
      page: 'widget',
      title: '悬浮窗',
      state: 'demo',
      stateLabel: '演示数据',
      viewport: WIDGET_VIEWPORT.label,
      viewportSlug: WIDGET_VIEWPORT.slug,
      file: `widget-demo-${WIDGET_VIEWPORT.slug}`,
      description: `384×584 悬浮窗在载入演示数据后、展开状态下的截图，顶部为「今日任务 / 今日日程」双标签切换；当前为默认「今日任务」标签页，展示今日重点 TOP 3 与到期与逾期任务。`,
    });
    await page.click('button[role="tab"]:has-text("今日日程")');
    await page.waitForSelector('section.widget-section[aria-label="今日日程"]', { timeout: 10000 });
    await page.waitForSelector('section.widget-section[aria-label="今日日程"] .timeline-item', {
      timeout: 10000,
    });
    await page.waitForTimeout(400);
    await snap(page, {
      page: 'widget',
      title: '悬浮窗（今日日程标签页）',
      state: 'demo',
      stateLabel: '演示数据',
      viewport: WIDGET_VIEWPORT.label,
      viewportSlug: WIDGET_VIEWPORT.slug,
      file: `widget-schedule-demo-${WIDGET_VIEWPORT.slug}`,
      description: `384×584 悬浮窗在载入演示数据后、点击顶部「今日任务 / 今日日程」双标签中的「今日日程」后的截图，按首页同款时间线顺序排列并附空闲时段。`,
    });
    await context.close();
  }

  // ============================== VIDEOS ==============================
  if (wants('widget-video')) {
    await recordVideoClip(
      browser,
      WIDGET_VIEWPORT,
      'widget-expand-collapse',
      '384×584 悬浮窗展开与收起操作录屏：从悬浮球点击展开卡片（顶部为「今日任务 / 今日日程」双标签切换，默认今日任务），再点击收起回到悬浮球。',
      async (page, mark) => {
        await page.goto(`${BASE_URL}/widget`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('button.widget-orb-btn', { timeout: 15000 });
        await page.waitForTimeout(900);
        mark('step', '悬浮窗初始为收起悬浮球');
        await page.click('button.widget-orb-btn');
        await page.waitForSelector('.widget-card', { timeout: 10000 });
        await page.waitForSelector('.widget-task-card', { timeout: 10000 });
        await page.waitForTimeout(900);
        mark('check', '点击悬浮球后展开卡片，顶部显示「今日任务 / 今日日程」双标签切换，默认展示今日任务');
        await page.waitForTimeout(900);
        mark('step', '点击右上角收起按钮');
        await page.click('button[aria-label="收起为悬浮球"]');
        await page.waitForSelector('button.widget-orb-btn', { timeout: 10000 });
        await page.waitForTimeout(900);
        mark('check', '收起后回到悬浮球，角标显示未完成数量');
        await page.waitForTimeout(500);
      },
      { page: 'widget', viewport: WIDGET_VIEWPORT.label }
    );
  }

  if (wants('lock-form-video')) {
    await recordVideoClip(
      browser,
      VIEWPORTS[1],
      'lock-form-expand',
      '1440×900 设置页本地口令锁表单展开操作录屏：打开设置页，定位本地口令锁并点击“开启口令锁”展开表单。',
      async (page, mark) => {
        await page.goto(`${BASE_URL}/settings`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.settings-page', { timeout: 15000 });
        await page.waitForSelector('[data-standalone-lock="true"]', { timeout: 15000 });
        await page.locator('[data-standalone-lock="true"]').scrollIntoViewIfNeeded();
        await page.waitForTimeout(900);
        mark('step', '打开设置页并滚动到本地口令锁区域');
        await page.waitForTimeout(700);
        mark('step', '点击“开启口令锁”按钮');
        await page.locator('[data-standalone-lock="true"] button:has-text("开启口令锁")').click();
        await page.waitForSelector('.settings-local-lock-form', { timeout: 10000 });
        await page.waitForSelector('input[aria-label="新口令"]', { timeout: 5000 });
        await page.waitForTimeout(900);
        mark('check', '口令锁表单展开，显示新口令、确认新口令输入框与确认开启/取消按钮');
        await page.waitForTimeout(900);
      },
      { page: 'settings-lock', viewport: VIEWPORTS[1].label }
    );
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    mode: 'local',
    environment: {
      server: 'isolated standalone (WB_STANDALONE_DESKTOP=1), 127.0.0.1 random port',
      data: 'synthetic only; seeded via POST /api/onboarding/seed-demo',
      desktopMock: 'window.__TAURI__ mocked to standalone-sidecar for desktop-only states',
      viewports: [...VIEWPORTS.map((v) => v.label), WIDGET_VIEWPORT.label],
      chromium: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    },
    shots,
    videos,
    consoleErrors,
    pageErrors,
  };
  writeFileSync(args.manifest, JSON.stringify(manifest, null, 2));

  console.log(
    `CAPTURED ${shots.length} screenshots, ${videos.length} videos; consoleErrors=${consoleErrors.length}, pageErrors=${pageErrors.length}`
  );
  if (consoleErrors.length || pageErrors.length) {
    console.error('Errors:', JSON.stringify({ consoleErrors, pageErrors }, null, 2));
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  await stopProcess(serverProc);
  await new Promise((r) => mockAgentServer.close(r));
  removeTempDir(TMP_DIR);
  removeTempDir(VIDEO_TMP_DIR);
}
