import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { shouldAutoCloseAssistantOnViewportChange } from '../src/store/useWorkbenchStore';
import { shouldClearResidualSelection } from '../src/components/SelectionQuoteToolbar';

const SRC = resolve(import.meta.dirname, '../src');
const readSrc = (rel: string): string => readFileSync(resolve(SRC, rel), 'utf8');

test('mobile assistant drawer stays open on height-only resize and closes only when crossing <= 1000px', () => {
  // Desktop (>1000px) crossing into compact drawer (<=1000px) auto-closes
  assert.equal(shouldAutoCloseAssistantOnViewportChange(false, true), true);
  // Already mobile (<=1000px): soft keyboard resize (844 -> 460) keeps drawer open
  assert.equal(shouldAutoCloseAssistantOnViewportChange(true, true), false);
  // Desktop-to-desktop resize never closes
  assert.equal(shouldAutoCloseAssistantOnViewportChange(false, false), false);
  // Compact-to-desktop widening never force-closes
  assert.equal(shouldAutoCloseAssistantOnViewportChange(true, false), false);

  const storeSrc = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(
    storeSrc.includes('shouldAutoCloseAssistantOnViewportChange(wasCompact, isCompact)'),
    'useWorkbenchStore must gate auto-close on breakpoint crossing rather than every resize'
  );
  assert.ok(
    !storeSrc.includes('if (mql.matches) setAssistantOpen(false)'),
    'must not unconditionally close assistant on every resize while mql.matches is true'
  );
});

test('assistant composer textarea is never disabled or dynamically keyed, and SSE/selection do not steal focus', () => {
  const panelSrc = readSrc('components/AssistantPanel.tsx');
  const taStart = panelSrc.indexOf('<textarea');
  assert.ok(taStart >= 0, 'AssistantPanel must render composer textarea');
  const taEnd = panelSrc.indexOf('/>', taStart);
  const taTag = panelSrc.slice(taStart, taEnd + 2);
  assert.ok(taTag.includes('className="composer-textarea"'), 'expected composer-textarea');
  assert.ok(!/\bdisabled\b/.test(taTag), 'composer textarea must not be disabled during typing');
  assert.ok(!/\bkey\s*=/.test(taTag), 'composer textarea must not have a dynamic React key');

  // SelectionQuoteToolbar must never clear selection when typing in textarea
  assert.equal(shouldClearResidualSelection({ tagName: 'TEXTAREA' }, true), false);
  assert.equal(shouldClearResidualSelection({ tagName: 'INPUT' }, true), false);

  // App mounts AssistantPanel keyed only by accountGeneration (account switch), not SSE updates
  const appSrc = readSrc('App.tsx');
  assert.ok(appSrc.includes('{assistantOpen ? <AssistantPanel key={accountGeneration} /> : null}'));

  // SSE event handler must not increment accountGeneration or close assistantOpen
  const storeSrc = readSrc('store/useWorkbenchStore.tsx');
  const sseIdx = storeSrc.indexOf('const sseRefreshGen = accountGenerationRef.current;');
  assert.ok(sseIdx >= 0);
  const sseBlock = storeSrc.slice(sseIdx - 400, sseIdx + 500);
  assert.ok(!sseBlock.includes('setAccountGeneration'), 'SSE refresh must not bump accountGeneration');
  assert.ok(!sseBlock.includes('setAssistantOpen'), 'SSE refresh must not close assistant drawer');
});

test('mobile assistant drawer uses dynamic viewport height so composer remains visible above soft keyboard', () => {
  const layoutCss = readSrc('styles/layout.css');
  assert.match(
    layoutCss,
    /@media\s*\(max-width:\s*1000px\)[\s\S]*?\.assistant-pane\s*\{[^}]*bottom:\s*0;[^}]*height:\s*100dvh;[^}]*max-height:\s*100%;/s,
    'mobile .assistant-pane must use 100dvh with bottom: 0 and max-height: 100%'
  );

  const assistantCss = readSrc('styles/assistant.css');
  assert.match(assistantCss, /\.assistant-scroll\s*\{[^}]*min-height:\s*0;/s);
  assert.match(assistantCss, /\.assistant-composer\s*\{[^}]*flex-shrink:\s*0;/s);
});
