import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  arbitrateSelectionQuote,
  decideQuoteSend,
  parseQuoteRegistration,
  quoteBodyAttrs,
  quoteEntityVersionChanged,
  type QuoteChipState,
  type QuoteFragment,
} from '../src/lib/selection-quote';
import { quoteContextKeyOf, quoteSourceVersionMatches } from '../src/store/useWorkbenchStore';

const readSrc = (rel: string): string =>
  fs.readFileSync(path.resolve(process.cwd(), 'src', rel), 'utf8');

test('wb040-news-ui: selection-quote accepts news body/translation, rejects cross-field to unverified, and tracks newsItems version', () => {
  const bodyReg = parseQuoteRegistration({
    entityType: 'news',
    entityId: 'news-1',
    projectId: null,
    field: 'body',
    version: 7,
  });
  const transReg = parseQuoteRegistration({
    entityType: 'news',
    entityId: 'news-1',
    projectId: null,
    field: 'translation',
    version: 7,
  });
  assert.ok(bodyReg && transReg);
  const attrs = quoteBodyAttrs(bodyReg);
  assert.equal(attrs['data-quote-entity-type'], 'news');
  assert.equal(attrs['data-quote-entity-id'], 'news-1');
  assert.equal(attrs['data-quote-project-id'], '');
  assert.equal(attrs['data-quote-field'], 'body');
  assert.equal(attrs['data-quote-version'], '7');

  const sameField = arbitrateSelectionQuote([{ text: '原文选段', registration: bodyReg }], new Map());
  assert.equal(sameField.kind, 'verified');

  // Cross-column selection (body + translation) must become unverified, never isolated.
  const crossCol: QuoteFragment[] = [
    { text: 'Original snippet', registration: bodyReg },
    { text: '中文译文片段', registration: transReg },
  ];
  const crossVerdict = arbitrateSelectionQuote(crossCol, new Map());
  assert.deepEqual(crossVerdict, { kind: 'unverified' });

  const chip: QuoteChipState = {
    kind: 'verified',
    text: '原文选段',
    source: bodyReg,
    binding: { userId: 'u1', accountGeneration: 1, view: 'news', projectId: null, focusedEntityKey: 'news:news-1' },
    generation: 3,
    applySeq: 1,
  };
  assert.equal(quoteEntityVersionChanged(chip, { newsItems: [{ id: 'news-1', version: 7 }] }), false);
  assert.equal(quoteEntityVersionChanged(chip, { newsItems: [{ id: 'news-1', version: 8 }] }), true);
  assert.equal(quoteSourceVersionMatches(bodyReg, { newsItems: [{ id: 'news-1', version: 7 }] }), true);
  assert.equal(quoteSourceVersionMatches(bodyReg, { newsItems: [{ id: 'news-1', version: 8 }] }), false);

  // Switching article changes focusedEntityKey -> quoteContextKey changes -> old chip cannot send.
  const key1 = quoteContextKeyOf({ userId: 'u1', accountGeneration: 1, effectiveScopeId: 'global', view: 'news', projectId: null, focusedEntityKey: 'news:news-1' });
  const key2 = quoteContextKeyOf({ userId: 'u1', accountGeneration: 1, effectiveScopeId: 'global', view: 'news', projectId: null, focusedEntityKey: 'news:news-2' });
  assert.notEqual(key1, key2);
  assert.equal(
    decideQuoteSend(chip, { userId: 'u1', accountGeneration: 1, view: 'news', projectId: null, focusedEntityKey: 'news:news-2', generation: 4 }),
    'blocked_unverified'
  );
});

test('wb040-news-ui: NewsView, store, and SelectionQuoteToolbar wire body/translation only and invalidate on switch/language/module-off', () => {
  const newsSrc = readSrc('views/NewsView.tsx');
  assert.ok(newsSrc.includes("quoteBodyAttrs({ entityType: 'news', entityId: item.id, projectId: null, field, version: item.version })"));
  assert.ok(newsSrc.includes("newsQuoteAttrs('body')"));
  assert.ok(newsSrc.includes("newsQuoteAttrs('translation')"));
  assert.ok(newsSrc.includes("newsQuoteAttrs(body ? 'body' : 'translation')"));
  assert.ok(newsSrc.includes("setFocusedEntity(selectedId ? { type: 'news', id: selectedId } : null)"));
  assert.ok(newsSrc.includes('invalidateQuoteContext()'));
  assert.ok(newsSrc.includes('data-news-capture-scope'));
  // Ensure overview/title/notes are not registered with quoteBodyAttrs
  assert.ok(!newsSrc.includes("newsQuoteAttrs('overview')"));
  assert.ok(!newsSrc.includes("newsQuoteAttrs('title')"));
  assert.ok(!newsSrc.includes("newsQuoteAttrs('notes')"));

  const storeSrc = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(storeSrc.includes("source.entityType === 'news'"));
  assert.ok(storeSrc.includes('newsItems'));
  assert.ok(storeSrc.includes("resolveModuleEnabled(actor, 'news')"));

  const toolbarSrc = readSrc('components/SelectionQuoteToolbar.tsx');
  assert.ok(toolbarSrc.includes('newsItems'));
});
