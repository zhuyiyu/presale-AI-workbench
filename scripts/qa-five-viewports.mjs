#!/usr/bin/env node
/**
 * M5 Task 5.1: Unified 5-Viewport + /widget Visual & Functional Strict-CSP QA Runner.
 * Captures screenshots to private/docs/04-design-previews/v3-qa/ and asserts TOTAL_FINDINGS: 0.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, buildCleanEnv, getFreePort, launchChromium, makeTempDir, removeTempDir, stopProcess } from './lib/qa-runtime.mjs';
import { DatabaseSync } from 'node:sqlite';


const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHOT_DIR = artifactDir(makeTempDir('wb-qa-artifacts-'), 'screenshots');

const PORT = await getFreePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-runtime-');
const DB_PATH = join(TMP_DIR, 'v3-m5-qa.sqlite');
const RELAY_TOKEN = 'm5-qa-mock-relay-token';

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
  throw new Error('V3 QA server did not become healthy');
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
    WB_EDITION: 'enterprise',
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stopWorker = false;
async function runMockRelayWorker() {
  // Push sample model catalog so assistant dropdown looks realistic
  await fetch(`${BASE_URL}/api/relay/catalog`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RELAY_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      defaultModel: 'claude-sonnet-4',
      models: [
        { id: 'claude-sonnet-4', label: 'Claude Sonnet 4（推荐）', group: '主力' },
        { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', group: '深度分析' },
      ],
      agent: {
        name: 'Demo Agent',
        driver: 'openai-compat',
        version: '1.0.0',
      },
    }),
  }).catch(() => {});

  while (!stopWorker) {
    try {
      const res = await fetch(`${BASE_URL}/api/relay/take?waitMs=2000`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${RELAY_TOKEN}` },
      });
      if (res.status === 200) {
        const task = await res.json();
        const nowL = new Date();
        const today = `${nowL.getFullYear()}-${String(nowL.getMonth() + 1).padStart(2, '0')}-${String(nowL.getDate()).padStart(2, '0')}`;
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
                  startTime: '16:30',
                  endTime: '17:30',
                  allDay: false,
                  location: '腾讯会议',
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
  const workerLoop = runMockRelayWorker();
  await new Promise((r) => setTimeout(r, 300));

  const adminPassword = readInitPassword();

  // Seed one external read-only Outlook event
  const nowLocal = new Date();
  const today = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`;
  const nowIso = new Date().toISOString();
  const db = new DatabaseSync(DB_PATH);
  const adminRow = db.prepare("SELECT id FROM users WHERE username = 'admin'").get();
  db.prepare(
    `INSERT INTO events (
       id, owner_id, project_id, title, start_date, end_date,
       start_time, end_time, all_day, category, location, meeting_url,
       rrule, note, source, external_uid, read_only, version, created_at, updated_at
     ) VALUES (?, ?, NULL, ?, ?, ?, '11:00', '12:00', 0, 'meeting', 'Outlook 同步', '', '', '', 'ical', 'm5-ext-1', 1, 1, ?, ?)`
  ).run('evt_ext_m5', adminRow.id, '外部 Outlook 只读例会', today, today, nowIso, nowIso);
  db.close();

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
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('response', (res) => {
    if (res.status() >= 400) {
      if (!loggedIn && res.status() === 401 && (res.url().includes('/api/auth/me') || res.url().includes('/api/auth/login'))) return;
      badResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  const assertNoInlineStyle = async (tag) => {
    const items = await page.evaluate(() =>
      [...document.querySelectorAll('[style]')]
        .map((el) => ({
          tag: el.tagName,
          cls: String(el.className || ''),
          style: (el.getAttribute('style') || '').trim(),
        }))
        .filter((x) => x.style.length > 0)
    );
    if (items.length > 0) {
      fail(`[${tag}] Found ${items.length} elements with inline style: ${JSON.stringify(items)}`);
    }
  };

  const assertNoOverflow = async (tag) => {
    const ov = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }));
    if (ov.sw > ov.cw + 1) fail(`[${tag}] Horizontal overflow: ${ov.sw} > ${ov.cw}`);
  };

  const assertNoHermesOrTemplateEmoji = async (tag) => {
    const leaks = await page.evaluate(() => {
      const hits = [];
      const bodyText = document.body?.innerText || '';
      if (/hermes/i.test(bodyText)) hits.push('bodyText:Hermes');
      if (bodyText.includes('💅') || bodyText.includes('💬')) hits.push('bodyText:template-emoji');
      for (const el of document.querySelectorAll('[title], [aria-label]')) {
        const t = el.getAttribute('title') || '';
        const a = el.getAttribute('aria-label') || '';
        if (/hermes/i.test(t)) hits.push(`title:${t}`);
        if (/hermes/i.test(a)) hits.push(`aria-label:${a}`);
      }
      return hits;
    });
    if (leaks.length > 0) {
      fail(`[${tag}] Found forbidden Hermes/template-emoji leaks: ${JSON.stringify(leaks)}`);
    }
  };

  // 1. Login Page screenshot + Chinese wrong-password error check
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('#login-username');
  await assertNoInlineStyle('login-1440');
  await page.screenshot({ path: join(SHOT_DIR, '01-login-1440.png') });

  await page.fill('#login-username', 'admin');
  await page.fill('#login-password', 'wrong-password-check');
  await page.click('button[type="submit"]');
  await page.waitForSelector('.login-error');
  const loginErrText = (await page.locator('.login-error').textContent())?.trim() ?? '';
  if (!loginErrText.includes('用户名或密码不正确')) {
    fail(`[Login] Expected Chinese error '用户名或密码不正确', got: '${loginErrText}'`);
  }

  await page.fill('#login-password', adminPassword);
  await page.click('button[type="submit"]');
  await page.waitForSelector('h1.topbar-title');
  loggedIn = true;

  // Wave 2 WP2.3: Verify Today view shows 3 dynamic single-line quick pills (今日建议 / 补位 TOP3 / 生成周报)
  const todayPills = await page.evaluate(() =>
    [...document.querySelectorAll('.assistant-quick-row .assistant-quick-btn')].map((el) => ({
      text: el.textContent?.trim(),
      top: Math.round(el.getBoundingClientRect().top),
    }))
  );
  if (todayPills.length !== 3 || new Set(todayPills.map((p) => p.top)).size !== 1) {
    fail(`[WP2.3 TodayPills] Expected 3 single-line quick pills on Today, got: ${JSON.stringify(todayPills)}`);
  }

  // Seed demo data
  await page.click('button:has-text("载入演示数据")');
  await page.waitForSelector('.project-brief-name:has-text("某三甲医院信创双活存储扩容")');
  await page.waitForSelector('.task-title');
  await page.waitForTimeout(250);
  await assertNoInlineStyle('today-1440');
  await assertNoOverflow('today-1440');
  await page.screenshot({ path: join(SHOT_DIR, '02-today-1440.png') });

  // Verify non-today view has no topbar subtitle, and local write does NOT trigger false-positive SSE sync pill
  await page.click('.sidebar button:has-text("日历")');
  await page.waitForSelector('section[aria-label="周视图时间轴"]');
  // WP2.3: Calendar view 3 dynamic pills (智能排期 / 拆解日程 / 查本周空档) must stay on ONE line at 336px width
  const calPills = await page.evaluate(() =>
    [...document.querySelectorAll('.assistant-quick-row .assistant-quick-btn')].map((el) => ({
      text: el.textContent?.trim(),
      top: Math.round(el.getBoundingClientRect().top),
    }))
  );
  if (
    calPills.length !== 3 ||
    new Set(calPills.map((p) => p.top)).size !== 1 ||
    !calPills.some((p) => p.text === '智能排期')
  ) {
    fail(`[WP2.3 CalendarPills] Expected 3 single-line pills including 智能排期, got: ${JSON.stringify(calPills)}`);
  }
  const calTopbarSub = await page.locator('.topbar-sub').count();
  if (calTopbarSub > 0) fail('[Topbar] Non-today view should not render .topbar-sub');
  if ((await page.locator('.cal-nl-card').count()) > 0) {
    fail('[Calendar] Legacy .cal-nl-card should be completely removed');
  }
  await assertNoInlineStyle('cal-week-1440');
  await assertNoOverflow('cal-week-1440');
  await page.screenshot({ path: join(SHOT_DIR, '03-calendar-week-1440.png') });

  // Open Unscheduled Pool at 1440px and assert ALL 7 week columns remain unclipped!
  await page.click('button:has-text("待排期")');
  await page.waitForSelector('.cal-pool-pane');
  await page.waitForTimeout(150);
  const clippedCols = await page.evaluate(() => {
    const shell = document.querySelector('.cal-time-shell');
    if (!shell) return ['missing .cal-time-shell'];
    const shellRect = shell.getBoundingClientRect();
    const heads = [...document.querySelectorAll('.cal-time-day-col-head')];
    if (heads.length !== 7) return [`expected 7 cols, got ${heads.length}`];
    return heads
      .filter((el) => el.getBoundingClientRect().right > shellRect.right + 2)
      .map((el) => el.textContent?.trim() || 'col');
  });
  if (clippedCols.length > 0) {
    fail(`[Calendar 1440px] Clipped week columns when pool open: ${JSON.stringify(clippedCols)}`);
  }
  await page.screenshot({ path: join(SHOT_DIR, '03b-calendar-pool-1440.png') });
  await page.click('button:has-text("待排期")');
  await page.waitForTimeout(120);

  // Open + 新建日程 modal, verify embedded NL detection + conflict hint
  await page.click('button:has-text("+ 新建日程")');
  await page.waitForSelector('input[aria-label="日程标题"]');
  await page.fill('input[aria-label="日程标题"]', '今天下午14:45到15:30客户对齐电话');
  await page.waitForSelector('.cal-modal-nl-hint');
  await page.waitForSelector('.cal-modal-nl-conflict');
  await page.screenshot({ path: join(SHOT_DIR, '04b-calendar-create-modal-1440.png') });
  await page.click('[role="dialog"] button:has-text("取消")');

  await page.click('button[role="tab"][aria-label="月视图"]');
  await page.waitForSelector('section[aria-label="月视图日历"]');
  await page.screenshot({ path: join(SHOT_DIR, '04-calendar-month-1440.png') });
  await assertNoInlineStyle('cal-month-1440');

  // 3. Projects Table, Custom Stage Template CRUD -> New Project, & Board
  await page.click('.sidebar button:has-text("项目")');
  await page.waitForSelector('table');
  await page.waitForTimeout(150);
  // WP2.3: On Projects view in global scope, 项目跟进 pill is present and disabled
  const followUpDisabled = await page.locator('.assistant-quick-btn:has-text("项目跟进")').isDisabled();
  if (!followUpDisabled) {
    fail('[Assistant] 项目跟进 should be disabled in global scope on Projects view');
  }
  await assertNoInlineStyle('projects-table-1440');
  await assertNoOverflow('projects-table-1440');
  await assertNoHermesOrTemplateEmoji('projects-table-1440');
  await page.screenshot({ path: join(SHOT_DIR, '15-projects-table-1440.png') });

  // WP1.4: Open Stage Templates modal, assert 0 emoji, create custom template -> verify usable in New Project
  await page.click('.topbar button:has-text("阶段模板")');
  await page.waitForSelector('[role="dialog"][aria-label="阶段模板"]');
  await assertNoHermesOrTemplateEmoji('stage-templates-modal');
  await page.click('[role="dialog"][aria-label="阶段模板"] button:has-text("+ 新建模板")');
  await page.fill('#stage-tpl-name', '研发交付');
  await page.fill('input[aria-label="新增阶段"]', '需求评审, 开发实现, 联调验收');
  await page.click('button:has-text("添加阶段")');
  await page.click('button:has-text("保存模板")');
  await page.waitForSelector('.stage-tpl-card:has-text("研发交付")');
  await assertNoInlineStyle('stage-templates-crud');
  await page.screenshot({ path: join(SHOT_DIR, '15b-stage-templates-1440.png') });
  await page.click('[role="dialog"][aria-label="阶段模板"] button:has-text("关闭")');

  await page.click('.topbar button:has-text("新建项目")');
  await page.waitForSelector('[role="dialog"][aria-label="新建项目"]');
  const customTplOption = await page.locator('[role="dialog"][aria-label="新建项目"] select option:has-text("研发交付")').count();
  if (customTplOption === 0) {
    fail('[WP1.4] Newly created custom stage template "研发交付" not available in New Project modal');
  } else {
    await page.fill('[role="dialog"][aria-label="新建项目"] input[required]', '自定义模板验收项目');
    const typeSelect = page.locator('[role="dialog"][aria-label="新建项目"] select').first();
    await typeSelect.selectOption('研发交付');
    await page.click('[role="dialog"][aria-label="新建项目"] button[type="submit"]');
    await page.waitForSelector('text=自定义模板验收项目');
    await page.waitForTimeout(150);
  }

  await page.click('.sidebar button:has-text("阶段看板")');
  await page.waitForSelector('.kanban-grid');
  await assertNoInlineStyle('projects-board-1440');
  await page.screenshot({ path: join(SHOT_DIR, '05-projects-board-1440.png') });

  // 4. Tasks continuous typing focus check + screenshot
  await page.click('.sidebar button:has-text("全部任务")');
  const searchInput = page.locator('input[aria-label="搜索任务"]');
  await searchInput.click();
  await searchInput.type('双活', { delay: 30 });
  const stillFocused = await page.evaluate(
    () => document.activeElement?.getAttribute('aria-label') === '搜索任务'
  );
  if (!stillFocused) fail('[Tasks] Search input lost focus during continuous typing');
  await searchInput.fill('');
  await page.waitForTimeout(150);
  await assertNoInlineStyle('tasks-1440');
  await assertNoOverflow('tasks-1440');
  await page.screenshot({ path: join(SHOT_DIR, '14-tasks-1440.png') });

  // 4b. Notes, Learning, News, Apps screenshots + strict CSP/overflow checks
  await page.click('.sidebar button:has-text("随手记")');
  await page.waitForSelector('.note-date-group, .empty-state');
  await page.waitForTimeout(150);
  await assertNoInlineStyle('notes-1440');
  await assertNoOverflow('notes-1440');
  await page.screenshot({ path: join(SHOT_DIR, '16-notes-1440.png') });

  await page.click('.sidebar button:has-text("每日一知")');
  await page.waitForTimeout(250);
  await assertNoInlineStyle('learning-1440');
  await assertNoOverflow('learning-1440');
  await page.screenshot({ path: join(SHOT_DIR, '17-learning-1440.png') });

  await page.click('.sidebar button:has-text("新闻")');
  await page.waitForTimeout(250);
  await assertNoInlineStyle('news-1440');
  await assertNoOverflow('news-1440');
  await page.screenshot({ path: join(SHOT_DIR, '18-news-1440.png') });
  const newsDetailBtn = page.locator('button:has-text("阅读详情")').first();
  if (await newsDetailBtn.isVisible()) {
    await newsDetailBtn.click();
    await page.waitForTimeout(250);
    await assertNoInlineStyle('news-detail-1440');
    await assertNoOverflow('news-detail-1440');
    await page.screenshot({ path: join(SHOT_DIR, '18b-news-detail-1440.png') });
  }

  await page.click('.sidebar button:has-text("应用导航")');
  await page.waitForTimeout(200);
  await assertNoInlineStyle('apps-1440');
  await assertNoOverflow('apps-1440');
  await page.screenshot({ path: join(SHOT_DIR, '19-apps-1440.png') });

  // 5. Review SVG charts & default Markdown preview
  await page.click('.sidebar button:has-text("周月复盘")');
  await page.waitForSelector('svg.chart-svg-bars');
  await assertNoInlineStyle('review-1440');
  await page.screenshot({ path: join(SHOT_DIR, '06-review-svg-1440.png') });

  // 6. Settings + WP1.1 Sticky Frame + WP1.2 Connected Agent & Prompt Copy + issue token + NO false-positive SSE sync pill
  await page.click('.sidebar button:has-text("设置")');
  await page.waitForSelector('h2:has-text("外部助手接入")');
  await page.waitForTimeout(250);
  await assertNoInlineStyle('settings-1440');
  await assertNoHermesOrTemplateEmoji('settings-1440');
  await page.screenshot({ path: join(SHOT_DIR, '07-settings-top-1440.png') });

  // WP1.5: Sidebar footer uses real health meta (not hardcoded legacy placeholder)
  const sidebarFoot = (await page.locator('.sidebar-foot-sub[data-sidebar-health="true"]').textContent())?.trim() ?? '';
  if (!sidebarFoot || sidebarFoot === '未启用快照 · 思源未连接') {
    fail(`[WP1.5] Sidebar footer still shows legacy hardcoded text: "${sidebarFoot}"`);
  }

  // WP1.2: Connected Agent displayed in Running Status
  const connectedAgentRow = (await page.locator('[data-settings-connected-agent]').textContent())?.trim() ?? '';
  if (!connectedAgentRow.includes('Demo Agent（openai-compat）')) {
    fail(`[WP1.2] Connected Agent row expected "Demo Agent（openai-compat）", got: "${connectedAgentRow}"`);
  }

  // WP1.1: Scroll Settings down 1400px and assert .sidebar, .assistant-pane, .topbar all stay locked at top === 0
  const scrollMetrics = await page.evaluate(() => {
    const main = document.querySelector('.main-pane');
    if (!main) return { error: 'missing .main-pane' };
    main.scrollTop = 1400;
    const sidebarTop = Math.round(document.querySelector('.sidebar')?.getBoundingClientRect().top ?? -999);
    const assistantTop = Math.round(document.querySelector('.assistant-pane')?.getBoundingClientRect().top ?? -999);
    const topbarTop = Math.round(document.querySelector('.topbar')?.getBoundingClientRect().top ?? -999);
    return {
      scrollTop: Math.round(main.scrollTop),
      maxScroll: Math.round(main.scrollHeight - main.clientHeight),
      sidebarTop,
      assistantTop,
      topbarTop,
    };
  });
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOT_DIR, '07b-settings-scrolled-1440.png') });
  if (scrollMetrics.error || scrollMetrics.scrollTop < Math.min(1400, scrollMetrics.maxScroll) - 5) {
    fail(`[WP1.1] Settings main-pane failed to scroll: ${JSON.stringify(scrollMetrics)}`);
  }
  if (scrollMetrics.sidebarTop !== 0 || scrollMetrics.assistantTop !== 0 || scrollMetrics.topbarTop !== 0) {
    fail(`[WP1.1] Sticky panes drifted after 1400px scroll: ${JSON.stringify(scrollMetrics)}`);
  }

  // WP1.2: Agent connection prompt contains current origin & /api/agent/schema, copy works
  const promptPreview = (await page.locator('.settings-prompt-preview').textContent()) ?? '';
  if (!promptPreview.includes(BASE_URL) || !promptPreview.includes('/api/agent/schema')) {
    fail(`[WP1.2] Agent prompt missing current origin (${BASE_URL}) or /api/agent/schema`);
  }
  if (!promptPreview.includes('<YOUR_TOKEN>')) {
    fail('[WP1.2] Agent prompt missing fixed <YOUR_TOKEN> placeholder');
  }
  await page.click('[data-copy-agent-prompt="true"]');
  await page.waitForSelector('.toast-item:has-text("已复制")');

  // Scroll back to top of settings for switch toggle
  await page.evaluate(() => {
    const main = document.querySelector('.main-pane');
    if (main) main.scrollTop = 0;
  });
  await page.waitForTimeout(100);

  // Toggle a switch via user.policy.update_self and assert NO false-positive "有新变更 · 同步" pill
  const appsSwitchLabel = page.locator('label.settings-switch[aria-label="应用导航模块"]');
  await appsSwitchLabel.click();
  await page.waitForTimeout(450);
  if (await page.locator('.sync-update-pill').isVisible()) {
    fail('[SSE] Local switch toggle falsely triggered 有新变更 · 同步 pill');
  }
  await appsSwitchLabel.click();
  await page.waitForTimeout(300);

  await page.click('button:has-text("生成密钥")');
  await page.waitForSelector('.settings-token-reveal code');
  const tokenText = (await page.locator('.settings-token-reveal code').textContent())?.trim() ?? '';
  if (!tokenText.startsWith('wba_')) fail('[Settings] Failed to issue wba_* token');
  await page.screenshot({ path: join(SHOT_DIR, '07-settings-1440.png') });

  // 6b. Assistant create suggestion (no "无 →") & document receipt (Chinese "文档") check
  await page.evaluate(async () => {
    const me = await fetch('/api/auth/me').then((r) => r.json());
    const csrf = me.csrfToken || '';
    const projectsRes = await fetch('/api/projects').then((r) => r.json());
    const firstProjId = projectsRes.projects?.[0]?.id ?? null;
    await fetch('/api/actions/inbox.propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({
        payload: {
          projectId: firstProjId,
          targetAction: 'task.create',
          summaryZh: '新增验收跟进任务',
          payload: { title: '复核验收清单', priority: '高', projectId: firstProjId },
        },
      }),
    });
    if (firstProjId) {
      await fetch('/api/actions/doc.save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          payload: { projectId: firstProjId, markdown: '# 验收记录\n\n已核对完成。' },
        }),
      });
    }
  });
  await page.click('.sidebar button:has-text("今日聚焦")');
  await page.waitForSelector('.suggestion-card');
  const sugText = (await page.locator('.suggestion-card').first().textContent()) ?? '';
  if (sugText.includes('无 →') || sugText.includes('无→')) {
    fail(`[Assistant] Create suggestion card still shows '无 →': ${sugText}`);
  }
  await page.screenshot({ path: join(SHOT_DIR, '20-assistant-suggestion-1440.png') });
  await page.click('.assistant-pane button:has-text("变更")');
  await page.waitForSelector('.assistant-receipt-card');
  const receiptText = (await page.locator('.assistant-scroll').textContent()) ?? '';
  if (/\bdocument\b/i.test(receiptText)) {
    fail(`[Assistant] Receipt card leaked raw English 'document': ${receiptText}`);
  }
  if (!receiptText.includes('文档')) {
    fail(`[Assistant] Receipt card missing Chinese '文档' label: ${receiptText}`);
  }
  await page.screenshot({ path: join(SHOT_DIR, '20b-assistant-receipt-1440.png') });
  await page.click('.assistant-pane button:has-text("变更")');

  // 7. Admin console + create member for RBAC assertion
  await page.click('.sidebar button:has-text("管理后台")');
  await page.waitForSelector('button:has-text("+ 新建账号")');
  await page.click('button:has-text("+ 新建账号")');
  await page.fill('#adm-u', 'qa_member');
  await page.fill('#adm-p', 'member-qa-pass-123');
  await page.click('button:has-text("确认创建")');
  await page.waitForSelector('text=@qa_member');
  await page.screenshot({ path: join(SHOT_DIR, '08-admin-1440.png') });

  // 8. Multi-device viewports audit + screenshots (Desktop 1920/1440, Laptop 1366/1280, Tablet 1024, Mobile 390)
  await page.click('.sidebar button:has-text("今日聚焦")');
  const viewports = [
    { name: '1920x1080', width: 1920, height: 1080, shot: '02b-desktop-1920-today.png' },
    { name: '1440x900', width: 1440, height: 900 },
    { name: '1366x768', width: 1366, height: 768, shot: '02c-laptop-1366-today.png' },
    { name: '1280x800', width: 1280, height: 800, shot: '02d-laptop-1280-today.png' },
    { name: '1024x768', width: 1024, height: 768, shot: '09-tablet-1024-today.png' },
    { name: '820x1180', width: 820, height: 1180 },
    { name: '390x844', width: 390, height: 844, shot: '10-mobile-390-today.png' },
  ];

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(200);
    // Hard assertion: resizing down to 1024x768 OR 820x1180 must NEVER lock the screen with .scrim.visible-assistant!
    if (await page.locator('.scrim.visible-assistant').isVisible()) {
      fail(`[${vp.name}] Blocking .scrim.visible-assistant appeared automatically after resize!`);
    }
    await assertNoOverflow(vp.name);
    if (vp.shot) {
      await page.screenshot({ path: join(SHOT_DIR, vp.shot) });
    }
    if (vp.name === '1024x768') {
      // At 1024x768 assistant stays docked & sidebar remains directly clickable without scrim!
      await page.click('.sidebar button:has-text("全部任务")', { timeout: 5000 });
      await page.waitForTimeout(120);
      await page.click('.sidebar button:has-text("今日聚焦")', { timeout: 5000 });
    }
    if (vp.name === '820x1180') {
      // At 820x1180 (<=1000px drawer mode), test opening assistant drawer -> ↗ 定位 auto-collapses!
      await page.click('button[aria-label="打开个人 Agent"]');
      await page.waitForSelector('.assistant-pane');
      await page.click('.assistant-pane button:has-text("变更")');
      const locBtn = page.locator('.assistant-pane button:has-text("↗ 定位")').first();
      if (await locBtn.isVisible()) {
        await locBtn.click();
        await page.waitForTimeout(180);
        if (await page.locator('.assistant-pane').isVisible()) {
          fail('[820x1180] Assistant drawer did not auto-collapse on ↗ 定位');
        }
      }
      await page.click('button[aria-label="打开导航菜单"]');
      await page.click('.sidebar button:has-text("今日聚焦")');
    }
    if (vp.name === '390x844') {
      await page.click('button[aria-label="打开导航菜单"]');
      await page.click('.sidebar button:has-text("设置")');
      await page.waitForTimeout(200);
      await assertNoOverflow('390x844-settings');
      await page.screenshot({ path: join(SHOT_DIR, '11b-mobile-390-settings.png') });
      await page.click('button[aria-label="打开导航菜单"]');
      await page.click('.sidebar button:has-text("日历")');
      await page.waitForTimeout(220);
      // Hard assertion: 390px calendar defaults to Day view & 今天 visible
      const isDayView = await page.locator('section[aria-label="日视图时间轴"]').isVisible();
      if (!isDayView) fail('[390x844-calendar] Expected mobile calendar to default to Day view');
      const todayBtnVisible = await page.locator('button:has-text("今天")').isVisible();
      if (!todayBtnVisible) fail('[390x844-calendar] 今天 button not visible on mobile calendar');
      await assertNoOverflow('390x844-calendar');
      await page.screenshot({ path: join(SHOT_DIR, '11-mobile-390-calendar.png') });
    }
  }

  // 9. /widget (360x560) online + offline check/add + reconnect replay + screenshots
  const wCtx = await browser.newContext({ viewport: { width: 360, height: 560 } });
  const wPage = await wCtx.newPage();
  wPage.on('pageerror', (err) => pageErrors.push(`[widget] ${err}`));
  await wPage.addInitScript((tok) => {
    localStorage.setItem('wb_v3_widget_connection_v1', JSON.stringify({ serverUrl: '', token: tok }));
  }, tokenText);

  await wPage.goto(`${BASE_URL}/widget`, { waitUntil: 'networkidle' });
  await wPage.waitForSelector('.widget-task-card');
  const wStyleCnt = await wPage.evaluate(() => document.querySelectorAll('[style]').length);
  if (wStyleCnt > 0) fail(`[Widget] Found ${wStyleCnt} inline styles`);
  await wPage.screenshot({ path: join(SHOT_DIR, '12-widget-360x560-online.png') });

  await wCtx.setOffline(true);
  await wPage.evaluate(() => window.dispatchEvent(new Event('offline')));
  const firstWidgetTitle =
    (await wPage.locator('.widget-task-card .widget-task-title').first().textContent())?.trim() ?? '';
  await wPage.locator('.widget-task-card button.task-check-btn').first().click();
  await wPage.waitForSelector('footer .widget-sync-info:has-text("待同步 1 项")');
  await wPage.screenshot({ path: join(SHOT_DIR, '13-widget-360x560-offline.png') });

  await wCtx.setOffline(false);
  await wPage.evaluate(() => window.dispatchEvent(new Event('online')));
  await wPage.waitForSelector('footer .widget-sync-info:has-text("实时同步")', { timeout: 8000 });

  const verifyTasks = await (
    await fetch(`${BASE_URL}/api/tasks`, { headers: { Authorization: `Bearer ${tokenText}` } })
  ).json();
  const doneRow = verifyTasks.tasks.find((t) => t.title === firstWidgetTitle);
  if (!doneRow || doneRow.status !== 'done') {
    fail(`[WidgetOffline] Checked task "${firstWidgetTitle}" did not persist after reconnect`);
  }

  // 10. Normal member RBAC isolation assertion
  const mCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const mPage = await mCtx.newPage();
  await mPage.goto(BASE_URL, { waitUntil: 'networkidle' });
  await mPage.fill('#login-username', 'qa_member');
  await mPage.fill('#login-password', 'member-qa-pass-123');
  await mPage.click('button[type="submit"]');
  await mPage.waitForSelector('h1.topbar-title');
  const cap = await mPage.evaluate(() => fetch('/api/agent/capability').then((r) => r.json()));
  if (cap.canHostMemory !== false || cap.capabilityMode !== 'restricted') {
    fail(`[RBAC] Member host_memory not blocked: ${JSON.stringify(cap)}`);
  }

  if (pageErrors.length > 0) fail(`Page errors: ${pageErrors.join(' | ')}`);
  if (consoleErrors.length > 0) fail(`Console errors: ${consoleErrors.join(' | ')}`);
  if (badResponses.length > 0) fail(`Unexpected HTTP 4xx/5xx: ${badResponses.join(' | ')}`);

  stopWorker = true;
  await workerLoop;

  console.log(`SCREENSHOTS_DIR: ${SHOT_DIR}`);
  console.log(`TOTAL_FINDINGS: ${findings.length}`);
  if (findings.length > 0) process.exitCode = 1;
} finally {
  stopWorker = true;
  if (browser) await browser.close();
  await stopProcess(serverProc);
  removeTempDir(TMP_DIR);
}
