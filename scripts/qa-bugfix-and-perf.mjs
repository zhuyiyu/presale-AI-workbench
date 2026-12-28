#!/usr/bin/env node
/**
 * Calendar Dual-Bug Fix + Size/Performance/Architecture Hard-Assertion QA Script:
 * 1. Windows 15px classic scrollbar simulation -> .cal-time-head, .cal-allday-row, .cal-time-body 7 cols 0px offset
 * 2. 1440px Topbar & AssistantHeader bottom coordinate delta === 0px (both Today & Calendar views)
 * 3. Overlap drag-and-drop: drag Event B directly onto occupied Event A (10:00–11:00) -> persists, 0 errors, side-by-side laneCount >= 2
 * 4. Performance: initial logged-in reload fires <= 5 /api/* requests; /assets/*.js with Accept-Encoding: gzip returns Content-Encoding: gzip
 * 5. Five-viewport regression + 0 inline styles + 0 page/console errors -> TOTAL_FINDINGS: 0
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, buildCleanEnv, getFreePort, launchChromium, makeTempDir, removeTempDir, stopProcess } from './lib/qa-runtime.mjs';
import { spawnFixtureWorker } from './lib/fixture-worker.mjs';
import { gunzipSync } from 'node:zlib';


// Pure P1-10 assertion evaluators (also exercised via `--self-test`).
const REQUIRED_CONFIRM_REFRESH_PATHS = [
  '/api/inbox',
  '/api/projects',
  '/api/tasks',
  '/api/calendar/range',
  '/api/changes',
  '/api/notes',
];

function evaluateActiveJobProbe(input) {
  const errs = [];
  if (!input.preCal?.installed || input.preCal.renderers < 1 || input.preCal.totalRootCommits < 1 || !input.preCal.parentFound || input.preCal.parentCommits < 1) {
    errs.push(`preCal invalid: ${JSON.stringify(input.preCal)}`);
  }
  if ((input.calibrationParentDelta ?? 0) < 1) {
    errs.push(`calibration interaction did not record parent commit (delta=${input.calibrationParentDelta ?? 0})`);
  }
  if (!input.activeJobId) {
    errs.push('missing activeJobId');
  }
  if ((input.missingJobIdSamples ?? 0) > 0) {
    errs.push(`missing data-job-id on ${input.missingJobIdSamples} sample(s) during active window`);
  }
  if (!Array.isArray(input.observedJobIds) || input.observedJobIds.length === 0 || !input.observedJobIds.every((id) => id === input.activeJobId)) {
    errs.push(`jobId mismatch or missing during window: expected ${input.activeJobId}, got ${JSON.stringify(input.observedJobIds)}`);
  }
  if (!input.progressFound) errs.push('AssistantJobProgress fiber not observed');
  if ((input.windowHeartbeats ?? 0) < 4) errs.push(`windowHeartbeats=${input.windowHeartbeats} (<4)`);
  if ((input.timerDistinct ?? 0) < 20) errs.push(`timerDistinct=${input.timerDistinct} (<20)`);
  if ((input.detailDistinct ?? 0) < 2) errs.push(`client did not consume progress updates: detailDistinct=${input.detailDistinct} (<2)`);
  if ((input.progressClockCommits ?? 0) < 8) errs.push(`progressClockCommits=${input.progressClockCommits} (<8)`);
  if ((input.parentClockOnlyCommits ?? 0) > 0) errs.push(`parentClockOnlyCommits=${input.parentClockOnlyCommits} (>0)`);
  if ((input.periodicGets ?? 0) > 0) errs.push(`periodicGets=${input.periodicGets} (>0)`);
  return errs;
}

function evaluateBulkResult(spec, actual) {
  const errs = [];
  if (actual.posts.length !== spec.expectedCount) {
    errs.push(`postCount=${actual.posts.length} (expected ${spec.expectedCount})`);
  }
  if (!actual.posts.every((p) => p === spec.expectedPath)) {
    errs.push(`unexpected action paths: ${JSON.stringify(actual.posts)} (expected ${spec.expectedPath})`);
  }
  if (actual.postStatuses.length !== spec.expectedCount || !actual.postStatuses.every((x) => x.path === spec.expectedPath && x.status === spec.expectedStatus)) {
    errs.push(`unexpected postStatuses: ${JSON.stringify(actual.postStatuses)} (expected ${spec.expectedCount}x ${spec.expectedPath} ${spec.expectedStatus})`);
  }
  if (Array.isArray(spec.expectedSuggestionIds)) {
    const expectedSet = new Set(spec.expectedSuggestionIds);
    const gotIds = actual.postSuggestionIds || [];
    if (gotIds.length !== expectedSet.size || !gotIds.every((id) => expectedSet.has(id)) || new Set(gotIds).size !== expectedSet.size) {
      errs.push(`suggestionId mismatch: got ${JSON.stringify(gotIds)} expected ${JSON.stringify(spec.expectedSuggestionIds)}`);
    }
  }
  if (actual.gets.length > spec.maxTotalGets) {
    errs.push(`totalGets=${actual.gets.length} (>${spec.maxTotalGets})`);
  }
  const maxPerPath = Math.max(0, ...Object.values(actual.getsByPath || {}));
  if (maxPerPath > spec.maxPerPath) {
    errs.push(`maxPerPath=${maxPerPath} (>${spec.maxPerPath}) ${JSON.stringify(actual.getsByPath)}`);
  }
  for (const rp of spec.requiredRefreshPaths || []) {
    if (!actual.getsByPath?.[rp] || actual.getsByPath[rp] < 1) {
      errs.push(`missing required refresh GET ${rp} in ${JSON.stringify(actual.getsByPath)}`);
    }
  }
  return errs;
}

if (process.argv.includes('--self-test')) {
  const cases = [
    {
      name: 'constant-zero parent probe must fail',
      errs: evaluateActiveJobProbe({
        preCal: { installed: true, renderers: 1, totalRootCommits: 5, parentFound: true, parentCommits: 1 },
        calibrationParentDelta: 0,
        activeJobId: 'j1',
        observedJobIds: ['j1'],
        progressFound: true,
        windowHeartbeats: 6,
        timerDistinct: 25,
        detailDistinct: 4,
        progressClockCommits: 12,
        parentClockOnlyCommits: 0,
        periodicGets: 0,
      }),
    },
    {
      name: 'unconsumed progress (detailDistinct=1) must fail',
      errs: evaluateActiveJobProbe({
        preCal: { installed: true, renderers: 1, totalRootCommits: 5, parentFound: true, parentCommits: 2 },
        calibrationParentDelta: 1,
        activeJobId: 'j1',
        observedJobIds: ['j1'],
        progressFound: true,
        windowHeartbeats: 6,
        timerDistinct: 25,
        detailDistinct: 1,
        progressClockCommits: 12,
        parentClockOnlyCommits: 0,
        periodicGets: 0,
      }),
    },
    {
      name: 'missing data-job-id sample during window must fail',
      errs: evaluateActiveJobProbe({
        preCal: { installed: true, renderers: 1, totalRootCommits: 5, parentFound: true, parentCommits: 2 },
        calibrationParentDelta: 1,
        activeJobId: 'j1',
        observedJobIds: ['j1'],
        missingJobIdSamples: 1,
        progressFound: true,
        windowHeartbeats: 6,
        timerDistinct: 25,
        detailDistinct: 4,
        progressClockCommits: 12,
        parentClockOnlyCommits: 0,
        periodicGets: 0,
      }),
    },
    ...REQUIRED_CONFIRM_REFRESH_PATHS.map((missingPath) => {
      const gets = REQUIRED_CONFIRM_REFRESH_PATHS.filter((r) => r !== missingPath);
      const getsByPath = Object.fromEntries(gets.map((r) => [r, 1]));
      return {
        name: `missing required refresh GET ${missingPath} on 10-confirm must fail`,
        errs: evaluateBulkResult(
          { expectedCount: 1, expectedPath: '/api/actions/inbox.confirm', expectedStatus: 200, expectedSuggestionIds: ['s1'], maxTotalGets: 6, maxPerPath: 1, requiredRefreshPaths: REQUIRED_CONFIRM_REFRESH_PATHS },
          { posts: ['/api/actions/inbox.confirm'], postStatuses: [{ path: '/api/actions/inbox.confirm', status: 200 }], postSuggestionIds: ['s1'], gets, getsByPath }
        ),
      };
    }),
    {
      name: 'wrong action or 200 status on 0-success reject must fail',
      errs: evaluateBulkResult(
        { expectedCount: 1, expectedPath: '/api/actions/inbox.confirm', expectedStatus: 409, expectedSuggestionIds: ['r1'], maxTotalGets: 0, maxPerPath: 0, requiredRefreshPaths: [] },
        { posts: ['/api/actions/task.create'], postStatuses: [{ path: '/api/actions/task.create', status: 200 }], postSuggestionIds: ['other'], gets: [], getsByPath: {} }
      ),
    },
  ];
  let bad = 0;
  for (const c of cases) {
    if (c.errs.length === 0) {
      console.error(`[SELF-TEST FAIL] ${c.name}: unexpectedly passed`);
      bad += 1;
    } else {
      console.log(`[SELF-TEST OK] ${c.name} -> rejected (${c.errs[0]})`);
    }
  }
  const validConfirmPass = evaluateBulkResult(
    { expectedCount: 1, expectedPath: '/api/actions/inbox.confirm', expectedStatus: 200, expectedSuggestionIds: ['s1'], maxTotalGets: 6, maxPerPath: 1, requiredRefreshPaths: REQUIRED_CONFIRM_REFRESH_PATHS },
    {
      posts: ['/api/actions/inbox.confirm'],
      postStatuses: [{ path: '/api/actions/inbox.confirm', status: 200 }],
      postSuggestionIds: ['s1'],
      gets: REQUIRED_CONFIRM_REFRESH_PATHS,
      getsByPath: Object.fromEntries(REQUIRED_CONFIRM_REFRESH_PATHS.map((r) => [r, 1])),
    }
  );
  if (validConfirmPass.length !== 0) {
    console.error(`[SELF-TEST FAIL] full 6-slice 10-confirm unexpectedly failed: ${validConfirmPass.join('; ')}`);
    bad += 1;
  } else {
    console.log('[SELF-TEST OK] full 6-slice 10-confirm -> accepted');
  }
  const passCheck = evaluateBulkResult(
    { expectedCount: 1, expectedPath: '/api/actions/inbox.confirm', expectedStatus: 409, expectedSuggestionIds: ['r1'], maxTotalGets: 0, maxPerPath: 0, requiredRefreshPaths: [] },
    { posts: ['/api/actions/inbox.confirm'], postStatuses: [{ path: '/api/actions/inbox.confirm', status: 409 }], postSuggestionIds: ['r1'], gets: [], getsByPath: {} }
  );
  if (passCheck.length !== 0) {
    console.error(`[SELF-TEST FAIL] valid 409 reject unexpectedly failed: ${passCheck.join('; ')}`);
    bad += 1;
  } else {
    console.log('[SELF-TEST OK] valid 409 reject -> accepted');
  }
  process.exit(bad === 0 ? 0 : 1);
}

const V3_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHOT_DIR = artifactDir(makeTempDir('wb-qa-artifacts-'), 'screenshots');

const PORT = await getFreePort();
const RELAY_PORT = await getFreePort();
const RELAY_TOKEN = randomBytes(24).toString('hex');
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_DIR = makeTempDir('wb-qa-runtime-');
const DB_PATH = join(TMP_DIR, 'v3-perf-qa.sqlite');
const FIXTURE_DOC_DIR = join(TMP_DIR, 'fixture-docs');
const SHOT_MANIFEST = [];
function saveShot(name, filePath, meta = {}) {
  SHOT_MANIFEST.push({ name, path: filePath, ...meta });
  console.log(`[SHOT] ${name}: ${filePath}`);
}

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
  throw new Error('QA server did not become healthy');
}

function readInitPassword() {
  const txt = readFileSync(join(TMP_DIR, 'init-admin.txt'), 'utf8');
  const m = /password[:=]\s*(\S+)/i.exec(txt);
  if (!m) throw new Error(`Could not parse init-admin.txt:\n${txt}`);
  return m[1];
}

function rawHttpGet(path, headers = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: PORT, path, method: 'GET', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', rejectReq);
    req.end();
  });
}

function startQaServer(ownerUserId = '') {
  return spawn(process.execPath, [join(V3_ROOT, 'apps/api/dist/server.mjs')], {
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
      WB_RELAY_HOST: '127.0.0.1',
      WB_RELAY_PORT: String(RELAY_PORT),
      WB_RELAY_AGENT_TOKEN: RELAY_TOKEN,
      ...(ownerUserId ? { WB_RELAY_OWNER_USER_ID: ownerUserId } : {}),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

let serverProc = startQaServer();
let worker = null;
let browser;
try {
  await waitForHealth();
  const adminPassword = readInitPassword();
  let adminUserId = '';
  let adminUsername = '';
  {
    const db = new DatabaseSync(DB_PATH);
    const row = db.prepare("SELECT id, username FROM users ORDER BY created_at ASC LIMIT 1").get();
    adminUserId = String(row?.id || '');
    adminUsername = String(row?.username || '');
    db.close();
  }
  if (!adminUserId) throw new Error('Could not resolve admin userId from temp DB');
  await stopProcess(serverProc);
  serverProc = startQaServer(adminUserId);
  await waitForHealth();

  browser = await launchChromium({ ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });

  // 0. Capture settings-cap-disconnected BEFORE any fixture worker connects.
  {
    const disCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const disPage = await disCtx.newPage();
    await disPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    await disPage.waitForSelector('#login-password');
    await disPage.fill('#login-password', adminPassword);
    await disPage.click('button[type="submit"]');
    await disPage.waitForSelector('h1.topbar-title');
    await disPage.click('.sidebar button:has-text("设置")');
    await disPage.waitForSelector('#assistant-capabilities-card', { timeout: 10_000 });
    await disPage.waitForTimeout(600);
    const disState = await disPage.evaluate(() => {
      const mem = document.querySelector('[data-cap-row="memory"]');
      const doc = document.querySelector('[data-cap-row="hostDocs"]');
      const memInput = mem?.querySelector('input[type="checkbox"]');
      const docInput = doc?.querySelector('input[type="checkbox"]');
      return {
        memState: mem?.getAttribute('data-cap-state') || '',
        docState: doc?.getAttribute('data-cap-state') || '',
        memDisabled: Boolean(memInput?.disabled),
        docDisabled: Boolean(docInput?.disabled),
        memChecked: Boolean(memInput?.checked),
        docChecked: Boolean(docInput?.checked),
        memText: (mem?.textContent || '').trim().slice(0, 120),
        docText: (doc?.textContent || '').trim().slice(0, 120),
      };
    });
    console.log(`[METRIC] Cap disconnected: ${JSON.stringify(disState)}`);
    if (
      disState.memState !== 'unconnected' ||
      disState.docState !== 'unconnected' ||
      !disState.memDisabled ||
      !disState.docDisabled ||
      disState.memChecked ||
      disState.docChecked
    ) {
      fail(`[Cap State: disconnected] Expected unconnected+disabled+unchecked on both rows, got ${JSON.stringify(disState)}`);
    }
    await disPage.locator('#assistant-capabilities-card').scrollIntoViewIfNeeded();
    await disPage.waitForTimeout(150);
    const disShot = join(SHOT_DIR, 'settings-cap-disconnected.png');
    await disPage.locator('#assistant-capabilities-card').screenshot({ path: disShot });
    saveShot('settings-cap-disconnected', disShot, { viewport: '1440x900', ...disState });
    await disCtx.close();
  }

  worker = spawnFixtureWorker({ relayUrl: RELAY_URL, agentToken: RELAY_TOKEN, docDir: FIXTURE_DOC_DIR });
  worker.start();
  await worker.waitReady();
  let workerOnline = false;
  for (let i = 0; i < 40; i += 1) {
    const st = await fetch(`${RELAY_URL}/status`, { headers: { Authorization: `Bearer ${RELAY_TOKEN}` } }).catch(() => null);
    if (st && st.ok) {
      const j = await st.json().catch(() => null);
      if (j?.online) { workerOnline = true; break; }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!workerOnline) throw new Error('fixture worker did not come online');

  // 1. Verify gzip static asset serving on /assets/index-*.js
  const indexHtml = await (await fetch(`${BASE_URL}/`)).text();
  const jsMatch = /\/assets\/index-[^"']+\.js/.exec(indexHtml);
  if (!jsMatch) {
    fail('[Perf/Gzip] Could not find /assets/index-*.js in index.html');
  } else {
    const gzRes = await rawHttpGet(jsMatch[0], { 'Accept-Encoding': 'gzip' });
    if (gzRes.status !== 200 || gzRes.headers['content-encoding'] !== 'gzip') {
      fail(
        `[Perf/Gzip] Expected 200 + Content-Encoding: gzip for ${jsMatch[0]}, got status=${gzRes.status} ce=${gzRes.headers['content-encoding']}`
      );
    } else {
      const unzipped = gunzipSync(gzRes.body);
      if (unzipped.length <= gzRes.body.length) {
        fail(`[Perf/Gzip] Gzip payload not smaller than raw (${gzRes.body.length} vs ${unzipped.length})`);
      }
      console.log(
        `[OK] Gzip verified on ${jsMatch[0]}: gzip=${gzRes.body.length}B, raw=${unzipped.length}B`
      );
    }
  }

  // Reuse the single browser instance across all contexts (guaranteed cleanup in finally).
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // Install read-only React DevTools commit probe BEFORE React loads.
  await page.addInitScript(() => {
    const probe = {
      installed: true,
      renderers: 0,
      totalRootCommits: 0,
      parentFound: false,
      progressFound: false,
      parentCommits: 0,
      progressCommits: 0,
      events: [],
      recording: false,
    };
    window.__wbReactProbe = probe;

    function findFiberForDom(rootFiber, domEl) {
      if (!rootFiber || !domEl) return null;
      const stack = [rootFiber];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        if (node.stateNode === domEl) return node;
        if (node.sibling) stack.push(node.sibling);
        if (node.child) stack.push(node.child);
      }
      return null;
    }

    function nearestComponentFiber(hostFiber) {
      let cur = hostFiber ? hostFiber.return : null;
      while (cur) {
        // FunctionComponent=0, ClassComponent=1, ForwardRef=11, SimpleMemoComponent=15, MemoComponent=14
        if (cur.tag === 0 || cur.tag === 1 || cur.tag === 11 || cur.tag === 14 || cur.tag === 15) {
          return cur;
        }
        cur = cur.return;
      }
      return null;
    }

    function fiberDidWork(fiber) {
      if (!fiber) return false;
      // PerformedWork = 1 in React 18/19 fiber flags
      if ((fiber.flags & 1) !== 0) return true;
      const alt = fiber.alternate;
      if (!alt) return true;
      return fiber.memoizedState !== alt.memoizedState || fiber.memoizedProps !== alt.memoizedProps;
    }

    const existing = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    const renderers = existing?.renderers || new Map();
    const origOnCommit = existing?.onCommitFiberRoot?.bind(existing);
    const hook = existing || {
      supportsFiber: true,
      renderers,
      inject(renderer) {
        const id = renderers.size + 1;
        renderers.set(id, renderer);
        probe.renderers = renderers.size;
        return id;
      },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
    };
    hook.onCommitFiberRoot = (rendererID, root, priorityLevel) => {
      probe.totalRootCommits += 1;
      probe.renderers = renderers.size;
      try {
        const rootFiber = root && root.current;
        const asideEl = document.querySelector('aside.assistant-pane');
        const progEl = document.querySelector('[data-ai-job-progress="true"]');
        const parentHost = asideEl ? findFiberForDom(rootFiber, asideEl) : null;
        const progHost = progEl ? findFiberForDom(rootFiber, progEl) : null;
        const parentComp = nearestComponentFiber(parentHost);
        const progComp = nearestComponentFiber(progHost);
        if (parentComp) probe.parentFound = true;
        if (progComp) probe.progressFound = true;
        const parentCommitted = fiberDidWork(parentComp);
        const progCommitted = fiberDidWork(progComp);
        if (parentCommitted) probe.parentCommits += 1;
        if (progCommitted) probe.progressCommits += 1;
        if (probe.recording && (parentCommitted || progCommitted)) {
          probe.events.push({
            ts: Date.now(),
            parentCommitted,
            progressCommitted: progCommitted,
            timerText: progEl?.querySelector('.chat-job-progress-meta')?.textContent?.trim() || '',
            detailText: progEl?.querySelector('.chat-job-progress-detail')?.textContent?.trim() || '',
          });
          if (probe.events.length > 500) probe.events.shift();
        }
      } catch {
        // read-only observer must never break app
      }
      if (origOnCommit) {
        try { origOnCommit(rendererID, root, priorityLevel); } catch { /* ignore */ }
      }
    };
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  });

  const pageErrors = [];
  const consoleErrors = [];
  let loggedIn = false;
  let expectIntentional409 = false;
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      if (!loggedIn && msg.text().includes('401')) return;
      if (expectIntentional409 && msg.text().includes('409')) return;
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

  // 2. Login & seed demo data
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login-password');
  await page.fill('#login-password', adminPassword);
  await page.click('button[type="submit"]');
  await page.waitForSelector('h1.topbar-title');
  loggedIn = true;

  await page.click('button:has-text("载入演示数据")');
  await page.waitForSelector('.task-title');
  await page.waitForTimeout(250);

  // 3. Performance assertion: Reload home page and count initial /api/* requests (MUST be <= 5!)
  const apiRequests = [];
  const trackApi = (req) => {
    const u = new URL(req.url());
    if (u.pathname.startsWith('/api/')) {
      apiRequests.push(u.pathname);
    }
  };
  page.on('request', trackApi);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title:has-text("今日聚焦")');
  await page.waitForSelector('.task-title');
  await page.waitForTimeout(500);
  page.off('request', trackApi);

  console.log(`[OK] Initial logged-in /api/* requests (${apiRequests.length}): ${apiRequests.join(', ')}`);
  if (apiRequests.length > 5) {
    fail(`[Perf/Requests] Expected <= 5 initial /api/* requests, got ${apiRequests.length}: ${apiRequests.join(', ')}`);
  }

  // 4. Topbar & AssistantHeader alignment at 1440px (Today view WITH .topbar-sub)
  const todayTopbarAlign = await page.evaluate(() => {
    const tb = document.querySelector('.topbar')?.getBoundingClientRect();
    const ah = document.querySelector('.assistant-header')?.getBoundingClientRect();
    return tb && ah
      ? {
          topbarBottom: Math.round(tb.bottom),
          assistantBottom: Math.round(ah.bottom),
          delta: Math.round(Math.abs(tb.bottom - ah.bottom)),
        }
      : { error: 'missing elements' };
  });
  if (todayTopbarAlign.error || todayTopbarAlign.delta !== 0) {
    fail(`[WP A1 Topbar Today] Topbar & AssistantHeader misaligned: ${JSON.stringify(todayTopbarAlign)}`);
  }
  console.log(`[OK] 1440px Today topbar/assistant-header bottom delta = ${todayTopbarAlign.delta}px`);

  // Seed Event A (16:00–17:00, empty slot) and Event B (17:30–18:30) on today for overlap drag test
  const nowLocal = new Date();
  const today = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`;
  await page.evaluate(async (todayYmd) => {
    const me = await fetch('/api/auth/me').then((r) => r.json());
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrfToken || '' };
    await fetch('/api/actions/event.create', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        payload: {
          title: '重叠基准日程A',
          startDate: todayYmd,
          endDate: todayYmd,
          startTime: '16:00',
          endTime: '17:00',
          allDay: false,
          category: 'meeting',
        },
      }),
    });
    await fetch('/api/actions/event.create', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        payload: {
          title: '待拖拽重叠日程B',
          startDate: todayYmd,
          endDate: todayYmd,
          startTime: '17:30',
          endTime: '18:30',
          allDay: false,
          category: 'work',
        },
      }),
    });
  }, today);

  // Simulate Windows 15px classic scrollbar cleanly via 'self' CSS route interception (zero CSP violation)
  await page.route('**/assets/*.css', async (route) => {
    const resp = await route.fetch();
    const body = await resp.text();
    await route.fulfill({
      response: resp,
      body: `${body}\n.cal-time-scroll::-webkit-scrollbar { width: 15px; height: 15px; }\n.cal-time-scroll::-webkit-scrollbar-track { background: #f1f1ef; }\n.cal-time-scroll::-webkit-scrollbar-thumb { background: #c5c5c0; }\n`,
    });
  });

  // Reload to load the 15px Windows scrollbar CSS cleanly from initial paint, then navigate to Calendar
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title');
  await page.click('.sidebar button:has-text("日历")');
  await page.waitForSelector('section[aria-label="周视图时间轴"]');
  await page.waitForSelector('.cal-time-block:has-text("重叠基准日程A")');
  await page.waitForSelector('.cal-time-block:has-text("待拖拽重叠日程B")');
  await page.waitForTimeout(200);

  // Topbar & AssistantHeader alignment on Calendar view too
  const calTopbarAlign = await page.evaluate(() => {
    const tb = document.querySelector('.topbar')?.getBoundingClientRect();
    const ah = document.querySelector('.assistant-header')?.getBoundingClientRect();
    return tb && ah
      ? {
          topbarBottom: Math.round(tb.bottom),
          assistantBottom: Math.round(ah.bottom),
          delta: Math.round(Math.abs(tb.bottom - ah.bottom)),
        }
      : { error: 'missing elements' };
  });
  if (calTopbarAlign.error || calTopbarAlign.delta !== 0) {
    fail(`[WP A1 Topbar Calendar] Topbar & AssistantHeader misaligned: ${JSON.stringify(calTopbarAlign)}`);
  }

  // 5. Windows 15px Classic Scrollbar Simulation -> 0px column vertical line offset!
  const scrollbarAlign = await page.evaluate(() => {
    const scroller = document.querySelector('.cal-time-scroll');
    if (!scroller) return { error: 'missing .cal-time-scroll' };
    scroller.scrollTop = 400;
    const scrollbarWidth = scroller.offsetWidth - scroller.clientWidth;
    const heads = [...document.querySelectorAll('.cal-time-head .cal-time-day-col-head')];
    const alldays = [...document.querySelectorAll('.cal-allday-row .cal-allday-cell')];
    const cols = [...document.querySelectorAll('.cal-time-body .cal-day-column')];
    if (heads.length !== 7 || alldays.length !== 7 || cols.length !== 7) {
      return { error: `expected 7 cols, got ${heads.length}/${alldays.length}/${cols.length}` };
    }
    let maxDelta = 0;
    const details = [];
    for (let i = 0; i < 7; i += 1) {
      const hr = heads[i].getBoundingClientRect();
      const ar = alldays[i].getBoundingClientRect();
      const cr = cols[i].getBoundingClientRect();
      const dlHead = Math.abs(hr.left - cr.left);
      const drHead = Math.abs(hr.right - cr.right);
      const dlAll = Math.abs(ar.left - cr.left);
      const drAll = Math.abs(ar.right - cr.right);
      const colMax = Math.max(dlHead, drHead, dlAll, drAll);
      if (colMax > maxDelta) maxDelta = colMax;
      details.push({ col: i, dlHead, drHead, dlAll, drAll });
    }
    return { scrollbarWidth, maxDelta, details };
  });
  if (scrollbarAlign.error || scrollbarAlign.scrollbarWidth < 14 || scrollbarAlign.maxDelta > 0.5) {
    fail(`[WP A1 Win15pxScrollbar] Column alignment drifted under 15px scrollbar: ${JSON.stringify(scrollbarAlign)}`);
  }
  console.log(
    `[OK] Windows 15px scrollbar simulation: scrollbarWidth=${scrollbarAlign.scrollbarWidth}px, maxColDelta=${scrollbarAlign.maxDelta}px`
  );
  await page.screenshot({ path: join(SHOT_DIR, '33-bugfix-win15px-aligned-1440.png') });

  // 6. WP A2: Real Drag-and-Drop of Event B directly onto occupied Event A (16:00–17:00)!
  const blockA = page.locator('.cal-time-block:has-text("重叠基准日程A")').first();
  const blockB = page.locator('.cal-time-block:has-text("待拖拽重叠日程B")').first();
  await blockA.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);

  // Use Playwright's real dragTo directly from Event B to Event A's bounding box!
  await blockB.dragTo(blockA, {
    targetPosition: { x: 12, y: 8 },
  });
  await page.waitForTimeout(450);

  // Verify persistence in API
  const rangeRes = await page.evaluate(
    (ymd) => fetch(`/api/calendar/range?from=${ymd}&to=${ymd}`).then((r) => r.json()),
    today
  );
  const evB = rangeRes.events?.find((e) => e.title === '待拖拽重叠日程B');
  if (!evB || evB.startTime !== '16:00' || evB.endTime !== '17:00') {
    fail(`[WP A2 OverlapDnD] Event B did not persist at 16:00–17:00 after drop onto Event A: ${JSON.stringify(evB)}`);
  }

  // Verify BOTH Event A and Event B render side-by-side in the same column with laneCount >= 2!
  const sideBySide = await page.evaluate(() => {
    const a = [...document.querySelectorAll('.cal-time-block')].find((el) =>
      el.textContent?.includes('重叠基准日程A')
    );
    const b = [...document.querySelectorAll('.cal-time-block')].find((el) =>
      el.textContent?.includes('待拖拽重叠日程B')
    );
    if (!a || !b) return { error: 'missing A or B after drop' };
    const ar = a.getBoundingClientRect();
    const br = b.getBoundingClientRect();
    return {
      aClass: a.className,
      bClass: b.className,
      aRect: { left: Math.round(ar.left), right: Math.round(ar.right), top: Math.round(ar.top) },
      bRect: { left: Math.round(br.left), right: Math.round(br.right), top: Math.round(br.top) },
      sideBySideNonOverlapping: ar.right <= br.left + 2 || br.right <= ar.left + 2,
    };
  });
  const hasMultiLane =
    !sideBySide.error &&
    /lane-\d-of-[234]/.test(sideBySide.aClass) &&
    /lane-\d-of-[234]/.test(sideBySide.bClass) &&
    sideBySide.sideBySideNonOverlapping;
  if (!hasMultiLane) {
    fail(`[WP A2 OverlapDnD] Events A & B did not render side-by-side cleanly: ${JSON.stringify(sideBySide)}`);
  } else {
    console.log(
      `[OK] Overlap DnD verified: A & B side-by-side (${sideBySide.aRect.left}..${sideBySide.aRect.right} & ${sideBySide.bRect.left}..${sideBySide.bRect.right})`
    );
  }
  await assertZeroInlineStyles('after-overlap-dnd');
  await page.screenshot({ path: join(SHOT_DIR, '34-bugfix-overlap-dnd-1440.png') });

  // 7. Month view header right-border alignment check
  await page.click('button[role="tab"][aria-label="月视图"]');
  await page.waitForSelector('section[aria-label="月视图日历"]');
  const monthBorderCheck = await page.evaluate(() => {
    const w0 = document.querySelector('.cal-weekday-cell');
    const wLast = document.querySelector('.cal-weekday-cell:last-child');
    return {
      firstRight: w0 ? getComputedStyle(w0).borderRightWidth : '',
      lastRight: wLast ? getComputedStyle(wLast).borderRightWidth : '',
    };
  });
  if (monthBorderCheck.firstRight !== '1px' || monthBorderCheck.lastRight !== '0px') {
    fail(`[WP A1 MonthBorder] Unexpected weekday right borders: ${JSON.stringify(monthBorderCheck)}`);
  }

  // 8. 5-viewport zero overflow check across Calendar & Today
  for (const vp of [
    { name: '1920x1080', width: 1920, height: 1080 },
    { name: '1440x900', width: 1440, height: 900 },
    { name: '1024x768', width: 1024, height: 768 },
    { name: '820x1180', width: 820, height: 1180 },
    { name: '390x844', width: 390, height: 844 },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(150);
    const ov = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }));
    if (ov.sw > ov.cw + 1) fail(`[5VP ${vp.name}] Horizontal overflow: ${ov.sw} > ${ov.cw}`);
  }

  // 9. Wave 2 ACTIVE 30s job + real SSE progress + calibrated React Fiber commit probe
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click('.sidebar button:has-text("今日聚焦")');
  await page.waitForSelector('h1.topbar-title:has-text("今日聚焦")');
  // Reload cleanly so the initScript React DevTools hook has observed renderer injection from boot.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title:has-text("今日聚焦")');
  const openAgentBtn = await page.$('button.topbar-agent-btn');
  if (openAgentBtn) {
    await openAgentBtn.click();
  }
  await page.waitForSelector('aside.assistant-pane', { timeout: 8_000 });
  await page.waitForTimeout(600);

  // Ensure fixture worker is in qa_progress_35s mode (sends heartbeats every ~6s for 36s).
  await worker.setMode('qa_progress_35s');
  const hbStartLen = worker.heartbeatLog.length;

  const preCal = await page.evaluate(() => ({
    installed: Boolean(window.__wbReactProbe?.installed),
    renderers: Number(window.__wbReactProbe?.renderers || 0),
    totalRootCommits: Number(window.__wbReactProbe?.totalRootCommits || 0),
    parentFound: Boolean(window.__wbReactProbe?.parentFound),
    parentCommits: Number(window.__wbReactProbe?.parentCommits || 0),
  }));
  if (!preCal.installed || preCal.renderers < 1 || preCal.totalRootCommits < 1 || !preCal.parentFound) {
    fail(`[Wave2 Probe Calibration] React Fiber probe failed pre-calibration: ${JSON.stringify(preCal)}`);
  } else {
    console.log(`[OK] React Fiber probe pre-calibrated: renderers=${preCal.renderers} rootCommits=${preCal.totalRootCommits} parentFound=${preCal.parentFound} parentCommits=${preCal.parentCommits}`);
  }

  // Positive calibration with a real parent AssistantPanel interaction (input change must advance parentCommits).
  const textarea = page.locator('aside.assistant-pane textarea').first();
  const calBefore = await page.evaluate(() => Number(window.__wbReactProbe?.parentCommits || 0));
  await textarea.fill('QA30秒真实进度测试：请报告阶段进度');
  await page.waitForTimeout(150);
  const calAfter = await page.evaluate(() => Number(window.__wbReactProbe?.parentCommits || 0));
  const calibrationParentDelta = calAfter - calBefore;
  if (calibrationParentDelta < 1) {
    fail(`[Wave2 Probe Calibration] Expected parentCommits to advance on textarea input (before=${calBefore}, after=${calAfter})`);
  } else {
    console.log(`[OK] React Fiber probe interaction calibrated: parentCommits ${calBefore} -> ${calAfter} (delta=${calibrationParentDelta})`);
  }

  const sendStartTs = Date.now();
  await page.locator('aside.assistant-pane button:has-text("发送")').first().click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-ai-job-progress="true"]');
    const id = el?.getAttribute('data-job-id') || '';
    return Boolean(id && id !== 'pending');
  }, { timeout: 10_000 });
  const activeJobId = await page.getAttribute('[data-ai-job-progress="true"]', 'data-job-id');
  if (!activeJobId) fail('[Wave2 Active 30s] Missing data-job-id on active job progress element');

  // Wait for first progress heartbeat so measurement starts strictly while job is running.
  await page.waitForTimeout(1_000);
  const measureStartTs = Date.now();
  const sseWindowGets = [];
  const trackSseGets = (req) => {
    if (req.method() !== 'GET') return;
    const u = new URL(req.url());
    if (u.pathname.startsWith('/api/') && u.pathname !== '/api/stream') {
      sseWindowGets.push(u.pathname);
    }
  };
  page.on('request', trackSseGets);
  await page.evaluate(() => {
    window.__wbReactProbe.events = [];
    window.__wbReactProbe.recording = true;
  });

  const timerSamples = new Set();
  const detailSamples = new Set();
  const observedJobIds = [];
  let missingJobIdSamples = 0;
  let progressShotTaken = false;
  const deadline = measureStartTs + 30_500;
  while (Date.now() < deadline) {
    const snap = await page.evaluate(() => {
      const el = document.querySelector('[data-ai-job-progress="true"]');
      return {
        present: Boolean(el),
        jobId: el?.getAttribute('data-job-id') || '',
        timer: el?.querySelector('.chat-job-progress-meta')?.textContent?.trim() || '',
        detail: el?.querySelector('.chat-job-progress-detail')?.textContent?.trim() || '',
      };
    });
    if (snap.jobId) observedJobIds.push(snap.jobId);
    else missingJobIdSamples += 1;
    if (snap.timer) timerSamples.add(snap.timer);
    if (snap.detail) detailSamples.add(snap.detail);
    if (!progressShotTaken && snap.present && Date.now() - measureStartTs >= 7_000) {
      const pShot = join(SHOT_DIR, 'assistant-active-progress-1440x900.png');
      await page.screenshot({ path: pShot, fullPage: false });
      saveShot('assistant-active-progress-1440x900', pShot, { viewport: '1440x900', jobId: activeJobId });
      progressShotTaken = true;
    }
    await page.waitForTimeout(500);
  }
  const measureEndTs = Date.now();
  page.off('request', trackSseGets);

  const probeResult = await page.evaluate(() => {
    window.__wbReactProbe.recording = false;
    return {
      progressFound: Boolean(window.__wbReactProbe.progressFound),
      events: window.__wbReactProbe.events.slice(),
    };
  });

  // Correlate React commits with real worker heartbeats (distinguish progress events from 1s clock ticks).
  const windowHeartbeats = worker.heartbeatLog.slice(hbStartLen);
  const hbTimes = windowHeartbeats.map((h) => h.at);
  const isNearHeartbeat = (ts) => hbTimes.some((ht) => ts >= ht - 300 && ts <= ht + 2_000);
  const parentEvents = probeResult.events.filter((e) => e.parentCommitted);
  const parentProgressEvents = parentEvents.filter((e) => isNearHeartbeat(e.ts));
  const parentClockOnlyEvents = parentEvents.filter((e) => !isNearHeartbeat(e.ts));
  const progressClockEvents = probeResult.events.filter((e) => e.progressCommitted && !isNearHeartbeat(e.ts));

  console.log(`[METRIC] Active jobId=${activeJobId} start=${new Date(sendStartTs).toISOString()} window=${Math.round((measureEndTs - measureStartTs) / 1000)}s heartbeats=${windowHeartbeats.length} timerDistinct=${timerSamples.size} detailDistinct=${detailSamples.size} progressClockCommits=${progressClockEvents.length} parentProgressCommits=${parentProgressEvents.length} parentClockOnlyCommits=${parentClockOnlyEvents.length} periodicGets=${sseWindowGets.length}`);
  const activeErrs = evaluateActiveJobProbe({
    preCal,
    calibrationParentDelta,
    activeJobId,
    observedJobIds,
    missingJobIdSamples,
    progressFound: probeResult.progressFound,
    windowHeartbeats: windowHeartbeats.length,
    timerDistinct: timerSamples.size,
    detailDistinct: detailSamples.size,
    progressClockCommits: progressClockEvents.length,
    parentClockOnlyCommits: parentClockOnlyEvents.length,
    periodicGets: sseWindowGets.length,
  });
  for (const e of activeErrs) fail(`[Wave2 Active 30s] ${e}`);
  if (activeErrs.length === 0) {
    console.log('[OK] Wave 2: 0 clock-only React commits on parent AssistantPanel during 30s active job');
    console.log('[OK] Wave 2: 0 periodic /api/* GETs during 30s active job');
  }

  // Wait for active job to complete cleanly.
  await page.waitForSelector('text=QA 35秒真实进度测试完成', { timeout: 25_000 });
  await worker.setMode('fast');
  console.log('[OK] Wave 2: 30s active job completed cleanly');

  // 10. Wave 2 REAL UI BULK MUTATION BUDGETS (10 confirm, 10 ignore, 0 success explicit reject)
  const seedSuggestions = (items) => {
    const db = new DatabaseSync(DB_PATH);
    const ts = new Date().toISOString();
    const stmt = db.prepare(
      'INSERT INTO inbox_suggestions (id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)'
    );
    for (const it of items) {
      stmt.run(it.id, adminUserId, it.actionName, 'pending', JSON.stringify(it.source || {}), JSON.stringify(it.payload || {}), it.summaryZh, ts, ts);
    }
    db.close();
  };
  const readSuggestionCounts = (ids) => {
    const db = new DatabaseSync(DB_PATH);
    const rows = db.prepare(`SELECT id, status FROM inbox_suggestions WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    db.close();
    const counts = {};
    for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
    return counts;
  };

  async function measureBulkAction(label, clickFn) {
    const posts = [];
    const postSuggestionIds = [];
    const postStatuses = [];
    const gets = [];
    const onReq = (req) => {
      const u = new URL(req.url());
      if (!u.pathname.startsWith('/api/') || u.pathname === '/api/stream') return;
      if (req.method() === 'POST' && u.pathname.startsWith('/api/actions/')) {
        posts.push(u.pathname);
        try {
          const parsed = req.postDataJSON();
          const sid = parsed?.payload?.id || parsed?.payload?.suggestionId || parsed?.id || '';
          if (sid) postSuggestionIds.push(String(sid));
        } catch {
          // non-JSON body
        }
      }
      if (req.method() === 'GET') gets.push(u.pathname);
    };
    const onRes = (res) => {
      const u = new URL(res.url());
      if (res.request().method() === 'POST' && u.pathname.startsWith('/api/actions/')) {
        postStatuses.push({ path: u.pathname, status: res.status() });
      }
    };
    page.on('request', onReq);
    page.on('response', onRes);
    await clickFn();
    // Wait for writes, SSE echoes, and trailing coalesced refresh to settle.
    await page.waitForTimeout(2_500);
    page.off('request', onReq);
    page.off('response', onRes);
    const getsByPath = {};
    for (const g of gets) getsByPath[g] = (getsByPath[g] || 0) + 1;
    const feedback = await page.evaluate(() => document.querySelector('.inbox-bulk-feedback')?.textContent?.trim() || '');
    console.log(`[METRIC] Bulk ${label}: posts=${posts.length} ids=${postSuggestionIds.length} statuses=${JSON.stringify(postStatuses.map((x) => x.status))} gets=${gets.length} getsByPath=${JSON.stringify(getsByPath)}${feedback ? ` feedback="${feedback}"` : ''}`);
    return { posts, postSuggestionIds, postStatuses, gets, getsByPath, feedback };
  }

  // 10a. 10 confirms through real UI button
  const confirmIds = Array.from({ length: 10 }, (_, i) => `qa_c_${i + 1}_${Date.now()}`);
  seedSuggestions(confirmIds.map((id, i) => ({
    id,
    actionName: 'task.create',
    summaryZh: `QA批量确认任务 ${i + 1}`,
    source: { via: 'ai_chat', roundId: 'qa_round_confirm_10', order: i },
    payload: { title: `QA批量确认任务 ${i + 1}` },
  })));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title');
  // Warm up the lazy notes slice so all 6 confirm-refresh slices (inbox, projects, tasks, calendar, changes, notes) are loaded.
  const notesWait = page.waitForResponse((res) => {
    try { return new URL(res.url()).pathname === '/api/notes' && res.status() === 200; } catch { return false; }
  }, { timeout: 10_000 });
  await page.click('.sidebar button:has-text("随手记")');
  await notesWait;
  await page.click('.sidebar button:has-text("今日")');
  await page.waitForSelector('h1.topbar-title');
  const openBtn2 = await page.$('button.topbar-agent-btn');
  if (openBtn2) await openBtn2.click();
  await page.waitForSelector('aside.assistant-pane button:has-text("确认本轮 (10)")', { timeout: 10_000 });
  const sugShot = join(SHOT_DIR, 'assistant-suggestions-1440x900.png');
  await page.screenshot({ path: sugShot, fullPage: false });
  saveShot('assistant-suggestions-1440x900', sugShot, { viewport: '1440x900' });

  const confirmRes = await measureBulkAction('10-confirm', async () => {
    await page.click('aside.assistant-pane button:has-text("确认本轮 (10)")');
  });
  const confirmDb = readSuggestionCounts(confirmIds);
  const confirmErrs = evaluateBulkResult(
    {
      expectedCount: 10,
      expectedPath: '/api/actions/inbox.confirm',
      expectedStatus: 200,
      expectedSuggestionIds: confirmIds,
      maxTotalGets: 6,
      maxPerPath: 1,
      requiredRefreshPaths: REQUIRED_CONFIRM_REFRESH_PATHS,
    },
    confirmRes
  );
  for (const e of confirmErrs) fail(`[Wave2 Bulk Confirm] ${e}`);
  if (confirmDb.confirmed !== 10) {
    fail(`[Wave2 Bulk Confirm] Expected 10 confirmed rows in DB, got ${JSON.stringify(confirmDb)}`);
  }

  // 10b. 10 ignores through real UI button
  const ignoreIds = Array.from({ length: 10 }, (_, i) => `qa_ig_${i + 1}_${Date.now()}`);
  seedSuggestions(ignoreIds.map((id, i) => ({
    id,
    actionName: 'task.create',
    summaryZh: `QA批量忽略任务 ${i + 1}`,
    source: { via: 'ai_chat', roundId: 'qa_round_ignore_10', order: i },
    payload: { title: `QA批量忽略任务 ${i + 1}` },
  })));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title');
  const openBtn3 = await page.$('button.topbar-agent-btn');
  if (openBtn3) await openBtn3.click();
  await page.waitForSelector('aside.assistant-pane button:has-text("确认本轮 (10)")', { timeout: 10_000 });
  const expandAllBtn = await page.$('aside.assistant-pane button[data-toggle-pending-more="true"]');
  if (expandAllBtn) {
    await expandAllBtn.click();
    await page.waitForTimeout(200);
  }
  await page.click('aside.assistant-pane .inbox-bulk-all input[type="checkbox"]');
  const checkedDiag = await page.evaluate(() => {
    const allBox = document.querySelector('aside.assistant-pane .inbox-bulk-all input[type="checkbox"]');
    const itemBoxes = [...document.querySelectorAll('aside.assistant-pane .suggestion-check:checked')];
    return {
      selectAllChecked: Boolean(allBox && allBox.checked),
      itemCheckedCount: itemBoxes.length,
      itemLabels: itemBoxes.map((el) => el.getAttribute('aria-label') || ''),
    };
  });
  console.log(`[DIAG] Bulk 10-ignore: selectAll=${checkedDiag.selectAllChecked} itemChecked=${checkedDiag.itemCheckedCount} (total checkboxes=${checkedDiag.itemCheckedCount + (checkedDiag.selectAllChecked ? 1 : 0)})`);
  if (!checkedDiag.selectAllChecked || checkedDiag.itemCheckedCount !== 10) {
    fail(`[Wave2 Bulk Ignore] Expected selectAll=true and exactly 10 suggestion items checked, got ${JSON.stringify(checkedDiag)}`);
  }
  const ignoreRes = await measureBulkAction('10-ignore', async () => {
    await page.click('aside.assistant-pane button:has-text("批量忽略")');
  });
  const ignoreDb = readSuggestionCounts(ignoreIds);
  const ignoreErrs = evaluateBulkResult(
    {
      expectedCount: 10,
      expectedPath: '/api/actions/inbox.ignore',
      expectedStatus: 200,
      expectedSuggestionIds: ignoreIds,
      maxTotalGets: 1,
      maxPerPath: 1,
      requiredRefreshPaths: ['/api/inbox'],
    },
    ignoreRes
  );
  for (const e of ignoreErrs) fail(`[Wave2 Bulk Ignore] ${e}`);
  if (ignoreDb.ignored !== 10) {
    fail(`[Wave2 Bulk Ignore] Expected 10 ignored rows in DB, got ${JSON.stringify(ignoreDb)}`);
  }

  // 10c. 0-success explicit reject through real UI button (real task + stale baseVersion -> HTTP 409 definite failure)
  const rejectTaskId = `task_qa_rej_target_${Date.now()}`;
  const rejectId = `qa_rej_${Date.now()}`;
  {
    const db = new DatabaseSync(DB_PATH);
    const nowTs = new Date().toISOString();
    db.prepare(
      `INSERT INTO tasks (id, owner_id, project_id, title, status, priority, version, created_at, updated_at)
       VALUES (?, ?, NULL, 'QA冲突测试目标任务', 'todo', 'medium', 2, ?, ?)`
    ).run(rejectTaskId, adminUserId, nowTs, nowTs);
    const futureTs = new Date(Date.now() + 60_000).toISOString();
    db.prepare(
      'INSERT INTO inbox_suggestions (id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      rejectId,
      adminUserId,
      'task.update',
      'pending',
      JSON.stringify({ via: 'ai_chat', roundId: 'qa_round_reject_1', order: 0 }),
      JSON.stringify({ id: rejectTaskId, title: 'ShouldFailConflict', baseVersion: 1 }),
      'QA必败版本冲突任务修改',
      futureTs,
      futureTs
    );
    db.close();
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title');
  const openBtn4 = await page.$('button.topbar-agent-btn');
  if (openBtn4) await openBtn4.click();
  await page.waitForSelector('aside.assistant-pane', { timeout: 10_000 });
  const moreBtn4 = await page.$('aside.assistant-pane button[data-toggle-pending-more="true"]');
  if (moreBtn4) {
    await moreBtn4.click();
    await page.waitForTimeout(200);
  }
  const earlierBtn = await page.$('aside.assistant-pane button[data-toggle-earlier="true"]');
  if (earlierBtn) {
    await earlierBtn.click();
    await page.waitForTimeout(200);
  }
  const rejectCard = page.locator('aside.assistant-pane .suggestion-card', { hasText: 'QA必败版本冲突任务修改' }).first();
  if (!(await rejectCard.isVisible().catch(() => false))) {
    const dbg = await page.evaluate(() => document.querySelector('aside.assistant-pane')?.textContent?.slice(0, 400) || '');
    console.log(`[DIAG] Reject card not visible yet; panel text: ${dbg}`);
  }
  await rejectCard.waitFor({ state: 'visible', timeout: 10_000 });
  expectIntentional409 = true;
  const rejectRes = await measureBulkAction('0-success-reject', async () => {
    const confirmRoundBtn = await page.$('aside.assistant-pane button:has-text("确认本轮 (1)")');
    if (confirmRoundBtn) {
      await confirmRoundBtn.click();
    } else {
      await rejectCard.locator('button:has-text("确认")').first().click();
    }
  });
  expectIntentional409 = false;
  const rejectDb = readSuggestionCounts([rejectId]);
  const rejectErrs = evaluateBulkResult(
    {
      expectedCount: 1,
      expectedPath: '/api/actions/inbox.confirm',
      expectedStatus: 409,
      expectedSuggestionIds: [rejectId],
      maxTotalGets: 0,
      maxPerPath: 0,
      requiredRefreshPaths: [],
    },
    rejectRes
  );
  for (const e of rejectErrs) fail(`[Wave2 Bulk Reject] ${e}`);
  if (rejectDb.pending !== 1) {
    fail(`[Wave2 Bulk Reject] Expected rejected suggestion to stay pending in DB, got ${JSON.stringify(rejectDb)}`);
  }

  // 11. Screenshot & layout verification across Settings (scroll viewports, B2 drawer bounds, 390px wrapping, prompt collapsed/open, 5-state caps) and Widget (360x560)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click('.sidebar button:has-text("设置")');
  await page.waitForTimeout(800);
  // Capture desktop & tablet viewports by scrolling the real container + verify B2 right drawer bounds.
  for (const vp of [
    { name: '1440x900', width: 1440, height: 900 },
    { name: '1024x768', width: 1024, height: 768 },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(250);
    const openBtnVp = await page.$('button.topbar-agent-btn');
    if (openBtnVp) {
      await openBtnVp.click();
      await page.waitForSelector('aside.assistant-pane', { timeout: 5_000 }).catch(() => null);
      await page.waitForTimeout(200);
    }
    const scrollInfo = await page.evaluate(() => {
      const candidates = [...document.querySelectorAll('.main-pane, .view-container, main')];
      const scroller = candidates.find((el) => el.scrollHeight > el.clientHeight + 20) || document.scrollingElement;
      if (scroller) scroller.scrollTop = 0;
      const aside = document.querySelector('aside.assistant-pane');
      const asideRect = aside ? aside.getBoundingClientRect() : null;
      return {
        tag: scroller ? (scroller.className || scroller.tagName) : 'none',
        scrollHeight: scroller ? scroller.scrollHeight : 0,
        clientHeight: scroller ? scroller.clientHeight : 0,
        clientWidth: scroller ? scroller.clientWidth : 0,
        scrollWidth: scroller ? scroller.scrollWidth : 0,
        docScrollWidth: document.documentElement.scrollWidth,
        docClientWidth: document.documentElement.clientWidth,
        innerWidth: window.innerWidth,
        asideMounted: Boolean(asideRect),
        asideLeft: asideRect ? Math.round(asideRect.left * 10) / 10 : null,
        asideRight: asideRect ? Math.round(asideRect.right * 10) / 10 : null,
        asideWidth: asideRect ? Math.round(asideRect.width * 10) / 10 : null,
      };
    });
    console.log(`[METRIC] B2 ${vp.name}: ${JSON.stringify(scrollInfo)}`);
    if (scrollInfo.docScrollWidth > scrollInfo.innerWidth + 1) {
      fail(`[B2 ${vp.name}] Document horizontal overflow: scrollWidth=${scrollInfo.docScrollWidth} > innerWidth=${scrollInfo.innerWidth}`);
    }
    if (scrollInfo.asideMounted && scrollInfo.asideRight > scrollInfo.innerWidth + 1) {
      fail(`[B2 ${vp.name}] Right drawer clipped/overflowed: aside.right=${scrollInfo.asideRight} > innerWidth=${scrollInfo.innerWidth}`);
    }
    const spTop = join(SHOT_DIR, `settings-${vp.name}-top.png`);
    await page.screenshot({ path: spTop, fullPage: false });
    saveShot(`settings-${vp.name}-top`, spTop, { viewport: vp.name, scroll: 'top', ...scrollInfo });

    await page.evaluate(() => {
      const candidates = [...document.querySelectorAll('.main-pane, .view-container, main')];
      const scroller = candidates.find((el) => el.scrollHeight > el.clientHeight + 20) || document.scrollingElement;
      if (scroller) scroller.scrollTop = Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.5);
    });
    await page.waitForTimeout(200);
    const spMid = join(SHOT_DIR, `settings-${vp.name}-mid.png`);
    await page.screenshot({ path: spMid, fullPage: false });
    saveShot(`settings-${vp.name}-mid`, spMid, { viewport: vp.name, scroll: 'mid' });

    await page.evaluate(() => {
      const candidates = [...document.querySelectorAll('.main-pane, .view-container, main')];
      const scroller = candidates.find((el) => el.scrollHeight > el.clientHeight + 20) || document.scrollingElement;
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
    await page.waitForTimeout(200);
    const spBot = join(SHOT_DIR, `settings-${vp.name}-bottom.png`);
    await page.screenshot({ path: spBot, fullPage: false });
    saveShot(`settings-${vp.name}-bottom`, spBot, { viewport: vp.name, scroll: 'bottom' });
  }

  // 11b. Capture remaining 4 capability states (effective, user-off + re-enable, undeclared 1.0, restricted member)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForSelector('#assistant-capabilities-card', { timeout: 10_000 });
  const readCapState = async (p) =>
    p.evaluate(() => {
      const mem = document.querySelector('[data-cap-row="memory"]');
      const doc = document.querySelector('[data-cap-row="hostDocs"]');
      const memInput = mem?.querySelector('input[type="checkbox"]');
      const docInput = doc?.querySelector('input[type="checkbox"]');
      return {
        memState: mem?.getAttribute('data-cap-state') || '',
        docState: doc?.getAttribute('data-cap-state') || '',
        memDisabled: Boolean(memInput?.disabled),
        docDisabled: Boolean(docInput?.disabled),
        memChecked: Boolean(memInput?.checked),
        docChecked: Boolean(docInput?.checked),
        memText: (mem?.textContent || '').trim().slice(0, 120),
        docText: (doc?.textContent || '').trim().slice(0, 120),
      };
    });

  // Ensure both toggles are ON for settings-cap-effective.
  await page.locator('#assistant-capabilities-card').scrollIntoViewIfNeeded();
  for (const label of ['参考记忆与过往工作记录', '项目文档协作与草稿续写']) {
    const inp = page.locator(`label.settings-switch[aria-label="${label}"] input`);
    if (!(await inp.isDisabled()) && !(await inp.isChecked())) {
      await page.locator(`label.settings-switch[aria-label="${label}"]`).click();
      await page.waitForTimeout(450);
    }
  }
  await page.waitForTimeout(300);
  const effState = await readCapState(page);
  console.log(`[METRIC] Cap effective: ${JSON.stringify(effState)}`);
  if (
    effState.memState !== 'effective' ||
    effState.docState !== 'effective' ||
    !effState.memChecked ||
    !effState.docChecked ||
    effState.memDisabled ||
    effState.docDisabled
  ) {
    fail(`[Cap State: effective] Expected effective+checked+enabled on both rows, got ${JSON.stringify(effState)}`);
  }
  const effShot = join(SHOT_DIR, 'settings-cap-effective.png');
  await page.locator('#assistant-capabilities-card').screenshot({ path: effShot });
  saveShot('settings-cap-effective', effShot, { viewport: '1440x900', ...effState });

  // Toggle memory OFF -> verify disabled_by_user -> screenshot -> toggle ON -> verify returns to effective.
  await page.locator('label.settings-switch[aria-label="参考记忆与过往工作记录"]').click();
  await page.waitForTimeout(500);
  const offState = await readCapState(page);
  console.log(`[METRIC] Cap user-off: ${JSON.stringify(offState)}`);
  if (offState.memState !== 'disabled_by_user' || offState.memChecked || offState.memDisabled) {
    fail(`[Cap State: user-off] Expected memory disabled_by_user+unchecked+enabled, got ${JSON.stringify(offState)}`);
  }
  const offShot = join(SHOT_DIR, 'settings-cap-user-off.png');
  await page.locator('#assistant-capabilities-card').screenshot({ path: offShot });
  saveShot('settings-cap-user-off', offShot, { viewport: '1440x900', ...offState });

  await page.locator('label.settings-switch[aria-label="参考记忆与过往工作记录"]').click();
  await page.waitForTimeout(500);
  const reOnState = await readCapState(page);
  console.log(`[METRIC] Cap re-enabled: ${JSON.stringify(reOnState)}`);
  if (reOnState.memState !== 'effective' || !reOnState.memChecked) {
    fail(`[Cap State: re-enable] Expected memory to return to effective+checked, got ${JSON.stringify(reOnState)}`);
  }

  // Capture restricted member state BEFORE restarting/switching worker protocol (member is restricted regardless of 1.0/1.1).
  {
    const memberUsername = 'qa_member_cap';
    const memberPassword = `Mem_${randomBytes(6).toString('hex')}!`;
    const salt = randomBytes(16).toString('hex');
    const derived = scryptSync(memberPassword, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
    const pwdHash = `scrypt$16384$8$1$${salt}$${derived}`;
    const db = new DatabaseSync(DB_PATH);
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (
         id, tenant_id, username, display_name, password_hash, role, status,
         module_flags_json, ai_policy_json, created_at, updated_at
       ) VALUES (?, 'default', ?, ?, ?, 'member', 'active', ?, ?, ?, ?)`
    ).run(
      `usr_mem_cap_${Date.now()}`,
      memberUsername,
      '普通成员测试',
      pwdHash,
      JSON.stringify({ calendar: true, news: true, learning: true, apps: true }),
      JSON.stringify({ chat: true, directWrite: false, hostMemory: false, hostDocs: false, dailyLimit: 50, allowedModels: [] }),
      ts,
      ts
    );
    db.close();

    const memCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const memPage = await memCtx.newPage();
    await memPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    await memPage.waitForSelector('#login-password');
    const switchBtn = await memPage.$('button:has-text("切换账号"), button:has-text("其他账号")');
    if (switchBtn) await switchBtn.click();
    const userInput = await memPage.$('#login-username');
    if (userInput) {
      await userInput.fill(memberUsername);
      await memPage.fill('#login-password', memberPassword);
      await memPage.click('button[type="submit"]');
    } else {
      await memPage.evaluate(async ({ u, p }) => {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: u, password: p }),
        });
        if (!res.ok) throw new Error(`member login failed: ${res.status}`);
      }, { u: memberUsername, p: memberPassword });
      await memPage.reload({ waitUntil: 'domcontentloaded' });
    }
    await memPage.waitForSelector('h1.topbar-title', { timeout: 10_000 });
    await memPage.click('.sidebar button:has-text("设置")');
    await memPage.waitForSelector('#assistant-capabilities-card', { timeout: 10_000 });
    await memPage.waitForTimeout(600);
    await memPage.locator('#assistant-capabilities-card').scrollIntoViewIfNeeded();
    const resState = await readCapState(memPage);
    console.log(`[METRIC] Cap restricted: ${JSON.stringify(resState)}`);
    if (
      resState.memState !== 'restricted' ||
      resState.docState !== 'restricted' ||
      !resState.memDisabled ||
      !resState.docDisabled ||
      resState.memChecked ||
      resState.docChecked
    ) {
      fail(`[Cap State: restricted] Expected restricted+disabled+unchecked on both rows, got ${JSON.stringify(resState)}`);
    }
    const resShot = join(SHOT_DIR, 'settings-cap-restricted.png');
    await memPage.locator('#assistant-capabilities-card').screenshot({ path: resShot });
    saveShot('settings-cap-restricted', resShot, { viewport: '1440x900', ...resState });
    await memCtx.close();
  }

  // Downgrade worker to protocol 1.0 (undeclared capabilities) -> reload Settings -> verify unsupported.
  await worker.pushCatalog(
    undefined,
    { name: 'Legacy 1.0 Agent', agentDisplayName: 'Legacy 1.0 Agent', driver: 'fixture', version: '1.0.0' },
    { protocolVersion: '1.0' }
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1.topbar-title');
  await page.click('.sidebar button:has-text("设置")');
  await page.waitForSelector('#assistant-capabilities-card', { timeout: 10_000 });
  await page.waitForTimeout(600);
  await page.locator('#assistant-capabilities-card').scrollIntoViewIfNeeded();
  const undState = await readCapState(page);
  console.log(`[METRIC] Cap undeclared (1.0): ${JSON.stringify(undState)}`);
  if (
    undState.memState !== 'unsupported' ||
    undState.docState !== 'unsupported' ||
    !undState.memDisabled ||
    !undState.docDisabled ||
    undState.memChecked ||
    undState.docChecked
  ) {
    fail(`[Cap State: undeclared] Expected unsupported+disabled+unchecked on both rows, got ${JSON.stringify(undState)}`);
  }
  const undShot = join(SHOT_DIR, 'settings-cap-undeclared.png');
  await page.locator('#assistant-capabilities-card').screenshot({ path: undShot });
  saveShot('settings-cap-undeclared', undShot, { viewport: '1440x900', ...undState });

  // Verify 390x844 mobile layout: rows wrap cleanly without horizontal overflow or clipped controls.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const mobileChecks = await page.evaluate(() => {
    const sw = document.documentElement.scrollWidth;
    const cw = document.documentElement.clientWidth;
    const promptDetails = document.querySelector('[data-settings-card="agent"] .settings-prompt-details');
    const promptOpenDefault = Boolean(promptDetails && promptDetails.hasAttribute('open'));
    const workRow = [...document.querySelectorAll('.settings-v22-row')].find((r) =>
      (r.textContent || '').includes('工作时段')
    );
    const lunchRow = document.querySelector('.settings-v22-row[data-settings-lunch-break]');
    const rectInfo = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
    };
    return {
      overflow: sw > cw + 1,
      sw,
      cw,
      promptOpenDefault,
      workRow: rectInfo(workRow),
      lunchRow: rectInfo(lunchRow),
    };
  });
  console.log(`[METRIC] Settings 390x844: ${JSON.stringify(mobileChecks)}`);
  if (mobileChecks.overflow) {
    fail(`[Settings 390x844] Horizontal overflow: ${mobileChecks.sw} > ${mobileChecks.cw}`);
  }
  if (mobileChecks.promptOpenDefault) {
    fail('[Settings Prompt] Expected agent prompt details collapsed by default when no token is generated');
  }
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('.settings-v22-row')].find((r) =>
      (r.textContent || '').includes('工作时段')
    );
    row?.scrollIntoView({ block: 'center' });
  });
  await page.waitForTimeout(200);
  const spMob = join(SHOT_DIR, 'settings-390x844.png');
  await page.screenshot({ path: spMob, fullPage: false });
  saveShot('settings-390x844', spMob, { viewport: '390x844', ...mobileChecks });

  await page.setViewportSize({ width: 360, height: 560 });
  await page.goto(`${BASE_URL}/widget`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  const wp = join(SHOT_DIR, 'widget-360x560.png');
  await page.screenshot({ path: wp, fullPage: false });
  saveShot('widget-360x560', wp, { viewport: '360x560' });

  // 12. Wave 2 r6 P0-2: real-browser global modal isolation across account switch (QuickCaptureModal + DailyShutdownModal).
  {
    const modalBUser = 'qa_modal_b';
    const modalBPwd = `ModalB_${randomBytes(6).toString('hex')}!`;
    const salt = randomBytes(16).toString('hex');
    const derived = scryptSync(modalBPwd, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
    const pwdHash = `scrypt$16384$8$1$${salt}$${derived}`;
    const shutdownSecretTask = `QA_MODAL_A_SHUTDOWN_${Date.now()}`;
    const shutdownTaskB = `QA_MODAL_B_SHUTDOWN_${Date.now()}`;
    const captureSecretDraft = `QA_MODAL_A_CAPTURE_${Date.now()}`;
    const modalBUserId = `usr_modal_b_${Date.now()}`;
    const todayStr = (() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    {
      const db = new DatabaseSync(DB_PATH);
      const ts = new Date().toISOString();
      db.prepare(
        `INSERT INTO users (
           id, tenant_id, username, display_name, password_hash, role, status,
           module_flags_json, ai_policy_json, created_at, updated_at
         ) VALUES (?, 'default', ?, ?, ?, 'member', 'active', ?, ?, ?, ?)`
      ).run(
        modalBUserId,
        modalBUser,
        '弹窗隔离账号B',
        pwdHash,
        JSON.stringify({ calendar: true, news: true, learning: true, apps: true }),
        JSON.stringify({ chat: true, directWrite: false, hostMemory: false, hostDocs: false, dailyLimit: 50, allowedModels: [] }),
        ts,
        ts
      );
      db.prepare(
        `INSERT INTO tasks (id, owner_id, project_id, title, status, priority, due_date, scheduled_date, version, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 'todo', 'medium', ?, ?, 1, ?, ?)`
      ).run(`task_modal_a_${Date.now()}`, adminUserId, shutdownSecretTask, todayStr, todayStr, ts, ts);
      db.prepare(
        `INSERT INTO tasks (id, owner_id, project_id, title, status, priority, due_date, scheduled_date, version, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 'todo', 'medium', ?, ?, 1, ?, ?)`
      ).run(`task_modal_b_${Date.now()}`, modalBUserId, shutdownTaskB, todayStr, todayStr, ts, ts);
      db.close();
    }

    const mCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const mPage = await mCtx.newPage();
    const loginViaApi = async (username, pwd) => {
      await mPage.evaluate(async ({ u, p }) => {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: u, password: p }),
        });
        if (!res.ok) throw new Error(`login failed for ${u}: ${res.status}`);
      }, { u: username, p: pwd });
    };
    const logoutViaApi = async () => {
      await mPage.evaluate(async () => {
        await fetch('/api/auth/logout', { method: 'POST' }).catch(() => null);
      });
    };

    try {
      // 12a. QuickCaptureModal: fill draft as A -> logout & login B -> modal closed & reopened empty without A draft.
      await mPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await mPage.waitForSelector('#login-password');
      await mPage.fill('#login-password', adminPassword);
      await mPage.click('button[type="submit"]');
      await mPage.waitForSelector('h1.topbar-title', { timeout: 10_000 });
      await mPage.click('.v31-topbar-capture-btn');
      await mPage.waitForSelector('textarea[aria-label="闪念输入框"]', { timeout: 8_000 });
      await mPage.fill('textarea[aria-label="闪念输入框"]', captureSecretDraft);

      // Logout A and reload -> verify QuickCaptureModal is closed.
      await logoutViaApi();
      await mPage.reload({ waitUntil: 'domcontentloaded' });
      await mPage.waitForSelector('#login-password', { timeout: 10_000 });
      const qcVisibleAfterLogout = await mPage.locator('[aria-label="闪念"]').isVisible().catch(() => false);
      if (qcVisibleAfterLogout) {
        fail('[Wave2 P0-2 Modal Isolation] QuickCaptureModal remained visible after logout');
      }

      // Login as B -> reopen QuickCaptureModal -> must be empty and contain no A draft.
      await loginViaApi(modalBUser, modalBPwd);
      await mPage.reload({ waitUntil: 'domcontentloaded' });
      await mPage.waitForSelector('h1.topbar-title', { timeout: 10_000 });
      await mPage.click('.v31-topbar-capture-btn');
      await mPage.waitForSelector('textarea[aria-label="闪念输入框"]', { timeout: 8_000 });
      const qcValB = await mPage.inputValue('textarea[aria-label="闪念输入框"]');
      const qcTextB = await mPage.locator('[aria-label="闪念"]').textContent() || '';
      if (qcValB.includes(captureSecretDraft) || qcTextB.includes(captureSecretDraft)) {
        fail(`[Wave2 P0-2 Modal Isolation] QuickCaptureModal leaked account A draft into account B: "${qcValB}"`);
      } else {
        console.log('[OK] Wave 2 P0-2: QuickCaptureModal closed on switch and isolated for account B');
      }

      // 12b. DailyShutdownModal: open as A showing A task -> logout & login B -> modal closed & reopened without A task.
      await logoutViaApi();
      await mPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await mPage.waitForSelector('#login-password', { timeout: 10_000 });
      await mPage.fill('#login-password', adminPassword);
      await mPage.click('button[type="submit"]');
      await mPage.waitForSelector('h1.topbar-title', { timeout: 10_000 });
      const shutdownBtnA = mPage.locator('button:has-text("下班总结")').first();
      await shutdownBtnA.click();
      await mPage.waitForSelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]', { timeout: 8_000 });
      await mPage.waitForTimeout(400);
      await mPage.waitForFunction((t) => (document.querySelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]')?.textContent || '').includes(t), shutdownSecretTask, { timeout: 8_000 }).catch(() => null);
      const sdTextA = await mPage.locator('[role="dialog"][aria-label="下班 2 分钟收口仪式"]').textContent() || '';
      if (!sdTextA.includes(shutdownSecretTask)) {
        fail(`[Wave2 P0-2 Modal Isolation] DailyShutdownModal A missing positive baseline task ${shutdownSecretTask}`);
      }

      await logoutViaApi();
      await mPage.reload({ waitUntil: 'domcontentloaded' });
      await mPage.waitForSelector('#login-password', { timeout: 10_000 });
      const sdVisibleAfterLogout = await mPage.locator('[role="dialog"][aria-label="下班 2 分钟收口仪式"]').isVisible().catch(() => false);
      if (sdVisibleAfterLogout) {
        fail('[Wave2 P0-2 Modal Isolation] DailyShutdownModal remained visible after logout');
      }

      await loginViaApi(modalBUser, modalBPwd);
      await mPage.reload({ waitUntil: 'domcontentloaded' });
      await mPage.waitForSelector('h1.topbar-title', { timeout: 10_000 });
      const shutdownBtnB = mPage.locator('button:has-text("下班总结")').first();
      await shutdownBtnB.click();
      await mPage.waitForSelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]', { timeout: 8_000 });
      await mPage.waitForFunction((t) => (document.querySelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]')?.textContent || '').includes(t), shutdownTaskB, { timeout: 8_000 }).catch(() => null);
      const sdTextB = await mPage.locator('[role="dialog"][aria-label="下班 2 分钟收口仪式"]').textContent() || '';
      if (!sdTextB.includes(shutdownTaskB)) {
        fail(`[Wave2 P0-2 Modal Isolation] DailyShutdownModal B missing positive baseline task ${shutdownTaskB}`);
      }
      if (sdTextB.includes(shutdownSecretTask)) {
        fail('[Wave2 P0-2 Modal Isolation] DailyShutdownModal leaked account A task into account B');
      } else {
        console.log('[OK] Wave 2 P0-2: DailyShutdownModal closed on logout/reload and isolated for account B');
      }

      // 12c. IN-PLACE (NO page.reload) A -> B switch via cookie change + window focus refreshActor.
      await mPage.evaluate(() => { window.__wbDocToken = 'doc_inplace_' + Date.now(); });
      const docTokenBefore = await mPage.evaluate(() => window.__wbDocToken);
      await logoutViaApi();
      await mPage.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await mPage.waitForSelector('#login-password', { timeout: 10_000 });
      await mPage.fill('#login-password', adminPassword);
      await mPage.click('button[type="submit"]');
      await mPage.waitForSelector('h1.topbar-title', { timeout: 10_000 });
      await mPage.evaluate((tok) => { window.__wbDocToken = tok; }, docTokenBefore);

      // In-place QuickCaptureModal A -> B (no reload)
      await mPage.click('.v31-topbar-capture-btn');
      await mPage.waitForSelector('textarea[aria-label="闪念输入框"]', { timeout: 8_000 });
      await mPage.fill('textarea[aria-label="闪念输入框"]', captureSecretDraft);
      await loginViaApi(modalBUser, modalBPwd);
      await mPage.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await mPage.waitForFunction(() => !document.querySelector('[aria-label="闪念"]'), { timeout: 8_000 });
      const docAfterQc = await mPage.evaluate(() => window.__wbDocToken);
      if (docAfterQc !== docTokenBefore) fail('[Wave2 P0-2 In-Place] Document unexpectedly reloaded during QuickCaptureModal A->B');
      await mPage.click('.v31-topbar-capture-btn');
      await mPage.waitForSelector('textarea[aria-label="闪念输入框"]', { timeout: 8_000 });
      const qcInPlaceB = await mPage.inputValue('textarea[aria-label="闪念输入框"]');
      if (qcInPlaceB.includes(captureSecretDraft)) {
        fail('[Wave2 P0-2 In-Place] QuickCaptureModal leaked A draft on in-place A->B switch');
      } else {
        console.log('[OK] Wave 2 P0-2 In-Place: QuickCaptureModal auto-closed without reload and cleared for B');
      }
      await mPage.locator('button[aria-label="关闭闪念"]').click();

      // Switch back to A in-place, open DailyShutdownModal showing A task, switch to B without reload.
      await loginViaApi(adminUsername, adminPassword);
      await mPage.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await mPage.waitForTimeout(500);
      await mPage.locator('button:has-text("下班总结")').first().click();
      await mPage.waitForSelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]', { timeout: 8_000 });
      await mPage.waitForFunction((t) => (document.querySelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]')?.textContent || '').includes(t), shutdownSecretTask, { timeout: 8_000 }).catch(() => null);
      const sdInPlaceA = await mPage.locator('[role="dialog"][aria-label="下班 2 分钟收口仪式"]').textContent() || '';
      if (!sdInPlaceA.includes(shutdownSecretTask)) {
        fail(`[Wave2 P0-2 In-Place] DailyShutdownModal A missing positive baseline task ${shutdownSecretTask}`);
      }
      await loginViaApi(modalBUser, modalBPwd);
      await mPage.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await mPage.waitForFunction(() => !document.querySelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]'), { timeout: 8_000 });
      const docAfterSd = await mPage.evaluate(() => window.__wbDocToken);
      if (docAfterSd !== docTokenBefore) fail('[Wave2 P0-2 In-Place] Document unexpectedly reloaded during DailyShutdownModal A->B');
      await mPage.locator('button:has-text("下班总结")').first().click();
      await mPage.waitForSelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]', { timeout: 8_000 });
      await mPage.waitForFunction((t) => (document.querySelector('[role="dialog"][aria-label="下班 2 分钟收口仪式"]')?.textContent || '').includes(t), shutdownTaskB, { timeout: 8_000 }).catch(() => null);
      const sdInPlaceB = await mPage.locator('[role="dialog"][aria-label="下班 2 分钟收口仪式"]').textContent() || '';
      if (!sdInPlaceB.includes(shutdownTaskB) || sdInPlaceB.includes(shutdownSecretTask)) {
        fail(`[Wave2 P0-2 In-Place] DailyShutdownModal B check failed (hasB=${sdInPlaceB.includes(shutdownTaskB)}, hasA=${sdInPlaceB.includes(shutdownSecretTask)})`);
      } else {
        console.log('[OK] Wave 2 P0-2 In-Place: DailyShutdownModal auto-closed without reload and isolated for B');
      }
    } finally {
      await mCtx.close();
    }
  }
  const manifestPath = join(SHOT_DIR, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ generatedAt: new Date().toISOString(), shots: SHOT_MANIFEST }, null, 2));
  console.log(`[SHOTS] Manifest written: ${manifestPath}`);

  if (pageErrors.length > 0) fail(`Page errors: ${pageErrors.join(' | ')}`);
  if (consoleErrors.length > 0) fail(`Console errors: ${consoleErrors.join(' | ')}`);

  console.log(`TOTAL_FINDINGS: ${findings.length}`);
  if (findings.length > 0) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (worker) await worker.stop().catch(() => {});
  await stopProcess(serverProc);
  removeTempDir(TMP_DIR);
}
