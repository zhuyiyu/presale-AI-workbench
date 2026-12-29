import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { shouldAutoOpenShutdown } from '../src/components/DailyShutdownModal';
import { isEnglishNewsBody, shouldShowTranslateBodyButton } from '../src/views/NewsView';

const readWeb = (rel: string) =>
  readFileSync(resolve(import.meta.dirname, '..', 'src', rel), 'utf8');

test('F2-1: DailyShutdownModal renders one-page checklist with AI/rule status, inline to_waiting, batch commit & undo', () => {
  const src = readWeb('components/DailyShutdownModal.tsx');

  // Clean human title, no 3-step wizard / stiff copy
  assert.ok(src.includes('<h2>下班总结</h2>'), 'Title must be 下班总结');
  assert.ok(!src.includes('两分钟下班收口仪式'), 'Must remove stiff copy 两分钟下班收口仪式');
  assert.ok(!src.includes('v31-stepper'), 'Must remove 3-step tab bar');

  // Status banner for agent vs rule
  assert.ok(src.includes('AI 助手已为你选好方案'), 'Must show agent plan banner');
  assert.ok(src.includes('助手离线，已按规则预选方案'), 'Must show rule fallback banner');
  assert.ok(src.includes('data-plan-source={planSource}'), 'Must expose planSource attribute');

  // Five real-data groups on one page
  for (const heading of ['今日完成', '到期及逾期未完成', '等待与到期跟进', '今日随手记', '明日安排']) {
    assert.ok(src.includes(heading), `Must render ${heading} group`);
  }
  assert.ok(src.includes('data-shutdown-section="done"'), 'Must render completed-today section');
  assert.ok(src.includes('data-shutdown-section="due"'), 'Must render due/overdue section');
  assert.ok(src.includes('data-shutdown-section="waiting"'), 'Must render waiting/follow-up section');
  assert.ok(src.includes('data-shutdown-section="notes"'), 'Must render today-notes section');
  assert.ok(src.includes('data-shutdown-section="tomorrow"'), 'Must render tomorrow-plan section');
  assert.ok(src.includes('tomorrowTasks'), 'Must render full tomorrow plan rather than top3-only');
  assert.ok(!src.includes('明日重点预览'), 'Must not keep a separate top3-only section');

  // All 5 recommended actions + inline waiting fields submitted via shutdown.commit decisions
  for (const act of ['defer_tomorrow', 'to_waiting', 'keep_today', 'complete', 'drop']) {
    assert.ok(src.includes(`<option value="${act}">`), `Missing action option ${act}`);
  }
  assert.ok(src.includes('data-form="eod-wait-form"'), 'Inline waiting fields must render for to_waiting');
  assert.ok(src.includes('decisions: decisionItems'), 'Must submit decisions array to shutdown.commit');
  assert.ok(src.includes('一键确认并结束今天'), 'Must render single primary commit button');
  assert.ok(src.includes('撤销本次总结'), 'Receipt must expose undo button');
  assert.ok(src.includes("'inbox.undo'"), 'Undo must invoke inbox.undo');

  // Concurrency guards, zero inline styles
  assert.ok(src.includes('const committingRef = useRef(false);'), 'Must guard commit with ref');
  assert.ok(src.includes('const undoingRef = useRef(false);'), 'Must guard undo with ref');
  assert.ok(!/\bstyle\s*=/.test(src), 'DailyShutdownModal must have zero inline styles');
});

test('F2-2: shouldAutoOpenShutdown enforces login, eodTime threshold, once-per-day commit & session dismiss', () => {
  // Before default 17:30 -> do not open
  const before = shouldAutoOpenShutdown({
    loggedIn: true,
    booting: false,
    patrolPrefsRaw: {},
    nowMinutes: 17 * 60 + 29,
    committedToday: false,
    dismissedThisSession: false,
    modalOpen: false,
  });
  assert.equal(before.pastEodTime, false);
  assert.equal(before.shouldOpen, false);
  assert.equal(before.eodTime, '17:30');

  // At 17:30 -> auto-open
  const atTime = shouldAutoOpenShutdown({
    loggedIn: true,
    booting: false,
    patrolPrefsRaw: {},
    nowMinutes: 17 * 60 + 30,
    committedToday: false,
    dismissedThisSession: false,
    modalOpen: false,
  });
  assert.equal(atTime.pastEodTime, true);
  assert.equal(atTime.shouldOpen, true);

  // Custom eodTime 18:15 respected
  const customBefore = shouldAutoOpenShutdown({
    loggedIn: true,
    booting: false,
    patrolPrefsRaw: { eodTime: '18:15', eodEnabled: true },
    nowMinutes: 18 * 60 + 10,
    committedToday: false,
    dismissedThisSession: false,
    modalOpen: false,
  });
  assert.equal(customBefore.shouldOpen, false);

  // Already committed today -> do not open
  const committed = shouldAutoOpenShutdown({
    loggedIn: true,
    booting: false,
    patrolPrefsRaw: {},
    nowMinutes: 19 * 60,
    committedToday: true,
    dismissedThisSession: false,
    modalOpen: false,
  });
  assert.equal(committed.shouldOpen, false);

  // Dismissed in this session -> do not spam
  const dismissed = shouldAutoOpenShutdown({
    loggedIn: true,
    booting: false,
    patrolPrefsRaw: {},
    nowMinutes: 19 * 60,
    committedToday: false,
    dismissedThisSession: true,
    modalOpen: false,
  });
  assert.equal(dismissed.shouldOpen, false);

  // Not logged in -> never open
  const loggedOut = shouldAutoOpenShutdown({
    loggedIn: false,
    booting: false,
    patrolPrefsRaw: {},
    nowMinutes: 19 * 60,
    committedToday: false,
    dismissedThisSession: false,
    modalOpen: false,
  });
  assert.equal(loggedOut.shouldOpen, false);

  // App.tsx wires auto-open, session dismiss, and desktop notification
  const appSrc = readWeb('App.tsx');
  assert.ok(appSrc.includes('shouldAutoOpenShutdown'), 'App.tsx must call shouldAutoOpenShutdown');
  assert.ok(appSrc.includes('markShutdownDismissed'), 'App.tsx must mark session dismiss on close');
  assert.ok(appSrc.includes('sendDesktopNotification'), 'App.tsx must trigger desktop reminder on time');
});

test('F2-3: NewsView on-demand body translation detects English body, updates translation/titleZh/version, and handles offline', () => {
  const enBody =
    'OpenAI announced a new reasoning model with lower latency and improved structured tool execution across production workloads.';
  const zhBody =
    '本文介绍了新一代本地工作台架构设计，重点讨论离线优先策略、数据安全边界以及跨端同步实践。';

  assert.equal(isEnglishNewsBody(enBody), true);
  assert.equal(isEnglishNewsBody(zhBody), false);
  assert.equal(shouldShowTranslateBodyButton(enBody, ''), true);
  assert.equal(shouldShowTranslateBodyButton(enBody, '已有中文译文'), false);
  assert.equal(shouldShowTranslateBodyButton(zhBody, ''), false);

  const newsSrc = readWeb('views/NewsView.tsx');
  assert.ok(newsSrc.includes('data-action="news-translate-body"'), 'Must render translate button');
  assert.ok(newsSrc.includes('/translate'), 'Must call POST /api/news/:id/translate');
  assert.ok(newsSrc.includes('patchNewsItem(item.id, nextPatch)'), 'Must patch translation/titleZh/version in store');
  assert.ok(newsSrc.includes('invalidateQuoteContext()'), 'Must invalidate stale quote context after version change');
  assert.ok(newsSrc.includes('助手当前离线，暂时无法翻译正文'), 'Must surface gentle offline message');
  assert.ok(!/\bstyle\s*=/.test(newsSrc), 'NewsView must keep zero inline styles');
});
