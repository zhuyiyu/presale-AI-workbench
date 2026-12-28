import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { selectRoundSuggestions } from '../src/lib/assistant-round';

const WEB_SRC_DIR = resolve(import.meta.dirname, '../src');

function readSrc(relPath: string): string {
  return readFileSync(resolve(WEB_SRC_DIR, relPath), 'utf8');
}

test('P2-1: logout/account switch resets activeView to today and App.tsx falls back for disallowed views', () => {
  const storeSrc = readSrc('store/useWorkbenchStore.tsx');
  const clearStart = storeSrc.indexOf('const clearPrivateState = useCallback(() => {');
  assert.ok(clearStart !== -1, 'clearPrivateState should exist');
  const clearEnd = storeSrc.indexOf('}, [setActiveView]);', clearStart);
  assert.ok(clearEnd !== -1, 'clearPrivateState should depend on setActiveView');
  const clearBody = storeSrc.slice(clearStart, clearEnd);
  assert.ok(
    clearBody.includes("setActiveView('today')"),
    'clearPrivateState must reset activeView to today'
  );

  const appSrc = readSrc('App.tsx');
  assert.ok(appSrc.includes('const isViewAllowed ='), 'App.tsx should guard activeView access');
  assert.ok(
    appSrc.includes("const effectiveView: ViewId = activeViewAllowed ? activeView : 'today';"),
    'App.tsx must compute effectiveView falling back to today'
  );
  assert.ok(
    appSrc.includes('VIEW_META[effectiveView]'),
    'App.tsx header meta must use effectiveView'
  );
  assert.ok(
    appSrc.includes("setActiveView('today');"),
    'App.tsx effect must reset disallowed activeView back to today'
  );
});

test('P2-2: QuickCaptureModal focuses the triaged suggestion round in AssistantPanel', () => {
  const src = readSrc('components/QuickCaptureModal.tsx');
  assert.ok(src.includes('setAssistantFocusRound'), 'QuickCaptureModal must use setAssistantFocusRound');
  assert.ok(
    src.includes('setAssistantFocusRound({'),
    'QuickCaptureModal must focus newly triaged suggestions after triage'
  );

  // Verify round selection semantics: capture triage suggestions match their focus round,
  // and do NOT pull in unrelated earlier smart_schedule or capture_triage suggestions.
  const inbox = [
    {
      id: 'cap_new_1',
      status: 'pending',
      source: { via: 'capture_triage', roundId: 'triage_r2', scopeId: 'global' },
    },
    {
      id: 'cap_new_2',
      status: 'pending',
      source: { via: 'capture_triage', roundId: 'triage_r2', scopeId: 'global' },
    },
    {
      id: 'cap_old_1',
      status: 'pending',
      source: { via: 'capture_triage', roundId: 'triage_r1', scopeId: 'global' },
    },
    {
      id: 'sched_old_1',
      status: 'pending',
      source: { via: 'smart_schedule', roundId: 'sched_r1', scopeId: 'global' },
    },
  ];
  const selected = selectRoundSuggestions({
    inbox,
    messages: [],
    effectiveScopeId: 'global',
    focus: { via: 'smart_schedule', roundId: 'triage_r2', ids: ['cap_new_1', 'cap_new_2'] },
    round: null,
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(
    selected.map((s) => s.id),
    ['cap_new_1', 'cap_new_2']
  );

  // When roundId is missing on server response, synthetic non-empty roundId prevents matching old smart_schedule rows.
  const selectedFallback = selectRoundSuggestions({
    inbox,
    messages: [],
    effectiveScopeId: 'global',
    focus: {
      via: 'smart_schedule',
      roundId: 'capture_triage:cap_new_1',
      ids: ['cap_new_1', 'cap_new_2'],
    },
    round: null,
    isBusy: false,
    isInvalid: () => false,
  });
  assert.deepEqual(
    selectedFallback.map((s) => s.id),
    ['cap_new_1', 'cap_new_2']
  );
});

test('P2-3: AssistantPanel skips chat/jobs fetches and renders friendly disabled state when aiPolicy.chat is false', () => {
  const src = readSrc('components/AssistantPanel.tsx');
  assert.ok(
    src.includes('const chatEnabled = actor?.aiPolicy?.chat !== false;'),
    'AssistantPanel must derive chatEnabled from actor?.aiPolicy?.chat'
  );
  assert.ok(
    src.includes('if (!chatEnabled) {'),
    'AssistantPanel must skip chat history / job requests when chatEnabled is false'
  );
  assert.ok(
    src.includes('data-ai-chat-disabled="true"'),
    'AssistantPanel must render friendly disabled state marker'
  );
  assert.ok(
    src.includes('当前账号未开启对话，仍可确认或撤销建议。'),
    'AssistantPanel must show plain-language Chinese notice when chat is disabled'
  );
  assert.ok(
    src.includes('chatEnabled ? ('),
    'AssistantPanel must hide quick prompts / composer controls when chat is disabled'
  );
});

test('P2-4: main business modals close on Escape while ignoring IME composition and busy states', () => {
  const quickCapture = readSrc('components/QuickCaptureModal.tsx');
  assert.ok(quickCapture.includes("e.key !== 'Escape'"), 'QuickCaptureModal must handle Escape');
  assert.ok(quickCapture.includes('e.isComposing'), 'QuickCaptureModal must ignore IME composition');
  assert.ok(quickCapture.includes('saving || triaging'), 'QuickCaptureModal must respect busy state');
  assert.ok(
    quickCapture.includes("removeEventListener('keydown'"),
    'QuickCaptureModal must clean up keydown listener'
  );

  const shutdown = readSrc('components/DailyShutdownModal.tsx');
  assert.ok(shutdown.includes("e.key !== 'Escape'"), 'DailyShutdownModal must handle Escape');
  assert.ok(shutdown.includes('e.isComposing'), 'DailyShutdownModal must ignore IME composition');
  assert.ok(shutdown.includes('committing'), 'DailyShutdownModal must respect committing state');
  assert.ok(
    shutdown.includes("removeEventListener('keydown'"),
    'DailyShutdownModal must clean up keydown listener'
  );

  const today = readSrc('views/TodayView.tsx');
  const escapeMatches = today.match(/e\.key !== 'Escape'/g) ?? [];
  assert.ok(
    escapeMatches.length >= 4,
    `TodayView should handle Escape for all 4 modals (found ${escapeMatches.length})`
  );
  assert.ok(today.includes('e.isComposing'), 'TodayView modals must ignore IME composition');
  assert.ok(
    today.includes("removeEventListener('keydown'"),
    'TodayView modals must clean up keydown listeners'
  );

  const taskEdit = readSrc('components/TaskEditModal.tsx');
  assert.ok(taskEdit.includes("e.key !== 'Escape'"), 'TaskEditModal must handle Escape');
  assert.ok(taskEdit.includes('e.isComposing'), 'TaskEditModal must ignore IME composition');
  assert.ok(
    taskEdit.includes('if (e.key !== \'Escape\' || e.isComposing || saving) return;'),
    'TaskEditModal must guard Escape, IME composition, and saving state'
  );
  assert.ok(
    taskEdit.includes("removeEventListener('keydown'"),
    'TaskEditModal must clean up keydown listener'
  );
});

test('P2-5: .empty-state uses vertical flex column with gap so title and subtitle never stick together', () => {
  const css = readSrc('styles/primitives.css');
  const match = css.match(/\.empty-state\s*\{([^}]*)\}/s);
  assert.ok(match, '.empty-state rule should exist');
  const body = match[1];
  assert.match(body, /display:\s*flex\s*;/);
  assert.match(body, /flex-direction:\s*column\s*;/);
  assert.match(body, /align-items:\s*center\s*;/);
  assert.match(body, /gap:\s*6px\s*;/);
});

test('P2-9: AssistantPanel deduplicates screen awareness label when viewLabel equals viewSubLabel', () => {
  const src = readSrc('components/AssistantPanel.tsx');
  assert.ok(
    src.includes('normalizedSubLabel && normalizedSubLabel !== viewLabel'),
    'AssistantPanel must deduplicate identical viewLabel and viewSubLabel'
  );
  assert.ok(
    src.includes('{screenAwarenessLabel}'),
    'AssistantPanel composer awareness must render deduplicated label'
  );
});
