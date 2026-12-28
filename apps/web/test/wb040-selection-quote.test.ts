import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DatabaseSync } from 'node:sqlite';
import { ISOLATED_QUOTE_NOTICE, QUOTE_SOURCE_UNVERIFIED_CODE, QUOTE_SOURCE_UNVERIFIED_NOTICE, type QuoteSourceDescriptor } from '@workbench/shared';
import {
  arbitrateSelectionQuote, collectQuoteFragments, computeToolbarRect, decideQuoteSend, parseQuoteRegistration,
  parseQuoteRegistrationFromAttrs, quoteBodyAttrs, quoteChipMatchesContext, quoteEntityVersionChanged,
  resolveSelectionQuote, shouldDismissQuoteToolbar, type QuoteChipState, type QuoteFragment, type QuoteSendContext,
} from '../src/lib/selection-quote';
import { ApiError } from '../src/lib/api';
import { QuotableText } from '../src/components/QuotableText';
import { pendingQuoteValid, SelectionQuoteToolbar, type PendingQuote } from '../src/components/SelectionQuoteToolbar';
import { isQuoteContextCurrent, resolveFailedDraftRetry, resolveQuoteSourceUnverified, type FailedDraft, type PanelQuoteContext } from '../src/components/AssistantPanel';
import { quoteContextKeyOf, quoteSourceVersionMatches } from '../src/store/useWorkbenchStore';
import { ATTACHMENT_MARKER_MIN_LENGTH, attachmentMarkerFor, dbLeakScan, evaluateIsolatedCell, evaluateNormalCell } from '../../../scripts/wb040-selection-acceptance-browser.mjs';
const readSrc = (rel: string) => readFileSync(resolve(import.meta.dirname, '../src', rel), 'utf8');
const reg = (over: Partial<QuoteSourceDescriptor> = {}): QuoteSourceDescriptor => ({ entityType: 'task', entityId: 't1', projectId: 'p_norm', field: 'title', version: 3, ...over });
const policies = (entries: Record<string, 'normal' | 'isolated'>) => new Map(Object.entries(entries));
const frag = (text: string, registration: QuoteSourceDescriptor | null): QuoteFragment => ({ text, registration });
const kindOf = (fragments: QuoteFragment[], projects: any) => arbitrateSelectionQuote(fragments, projects).kind;
test('wb040-s3: 未登记正文/未登记子段/跨对象/畸形登记一律 unverified；同对象合并 verified', () => {
  const p = policies({ p_norm: 'normal', p_iso: 'isolated' });
  assert.equal(kindOf([frag('未登记业务正文', null)], p), 'unverified');
  assert.equal(kindOf([frag('合法', reg()), frag('未登记子段', null)], p), 'unverified');
  assert.equal(kindOf([frag('x', null), frag('合法', reg())], p), 'unverified'); // 不归首尾
  assert.equal(kindOf([frag('', null), frag('   ', null)], p), 'empty');
  const v = arbitrateSelectionQuote([frag('任务', reg()), frag(' ', null), frag('标题', reg()), frag('\n', null)], p);
  assert.equal(v.kind, 'verified');
  if (v.kind === 'verified') { assert.equal(v.text, '任务 标题'); assert.deepEqual(v.source, reg()); }
  const nv = arbitrateSelectionQuote([frag('随手记正文', reg({ entityType: 'note', entityId: 'n1', projectId: null, field: 'content' }))], policies({}));
  assert.equal(nv.kind, 'verified');
  if (nv.kind === 'verified') assert.equal(nv.source.projectId, null);
  assert.equal(kindOf([frag('任务A', reg({ entityId: 't1' })), frag('任务B', reg({ entityId: 't2' }))], p), 'unverified'); // 同项目不同对象
  assert.equal(kindOf([frag('任务', reg()), frag('他项', reg({ projectId: 'p_other' }))], p), 'unverified');
  assert.equal(kindOf([frag('旧版', reg({ version: 1 })), frag('新版', reg({ version: 2 }))], p), 'unverified');
  for (const bad of [{ version: 0 }, { version: 1.5 }, { field: '' }, { entityType: 'news' }, { entityId: '' }, { projectId: 7 }]) assert.equal(parseQuoteRegistration({ ...reg(), ...bad }), null);
  assert.equal(parseQuoteRegistrationFromAttrs((n) => (n === 'data-quote-entity-type' ? 'task' : n === 'data-quote-version' ? 'abc' : null)), null);
});
test('wb040-s3: 普通首尾夹隔离中段与普通/隔离跨行（正反方向）→ blocked_mixed_isolated；未知归属不冒称隔离', () => {
  const p = policies({ p_norm: 'normal', p_iso: 'isolated' });
  const norm = reg({ entityId: 't1', projectId: 'p_norm' });
  const iso = reg({ entityId: 't2', projectId: 'p_iso' });
  assert.deepEqual(arbitrateSelectionQuote([frag('普A', norm), frag('隔离中段', iso), frag('普B', norm)], p), { kind: 'blocked_mixed_isolated' });
  assert.equal(kindOf([frag('普', norm), frag('隔', iso)], p), 'blocked_mixed_isolated');
  assert.equal(kindOf([frag('隔', iso), frag('普', norm)], p), 'blocked_mixed_isolated');
  assert.equal(kindOf([frag('隔', iso), frag('未登记', null)], p), 'blocked_mixed_isolated');
  const isoProj = reg({ entityType: 'project', entityId: 'p_iso', projectId: 'p_iso', field: 'name' });
  assert.equal(kindOf([frag('隔离项目', isoProj), frag('普通', norm)], p), 'blocked_mixed_isolated');
  assert.equal(kindOf([frag('普', norm), frag('隔', iso)], policies({ p_norm: 'normal' })), 'unverified');
  assert.equal(kindOf([frag('隔', iso), frag('普', norm)], null), 'unverified');
});
// ---------- 伪 DOM（与真实 Range 同构：规范化 start/end + comparePoint/intersectsNode） ----------
function mel(tag: string, attrs: Record<string, string> = {}, children: any[] = []): any {
  const node: any = { nodeType: 1, tagName: tag.toUpperCase(), attrs, parentElement: null, childNodes: [], isContentEditable: false,
    getAttribute: (n: string) => (Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null) };
  for (const c of children) {
    if (typeof c === 'string') node.childNodes.push({ nodeType: 3, textContent: c, parentElement: node, childNodes: [] });
    else { c.parentElement = node; node.childNodes.push(c); }
  }
  node.isContentEditable = attrs.contenteditable !== undefined && attrs.contenteditable !== 'false';
  return node;
}
function textsOf(node: any): any[] {
  const out: any[] = [];
  const collect = (n: any): void => { if (n.nodeType === 3) out.push(n); else n.childNodes.forEach(collect); };
  collect(node);
  return out;
}
function domTree(root: any): any[] {
  let cursor = 0, order = 0;
  const walk = (n: any): void => {
    n._order = order++;
    if (n.nodeType === 3) { n._start = cursor; cursor += n.textContent.length; n._end = cursor; return; }
    n._start = cursor; n.childNodes.forEach(walk); n._end = cursor;
  };
  walk(root);
  return textsOf(root);
}
function mrange(a: any, ao: number, b: any, bo: number): any {
  let sn = a, so = ao, en = b, eo = bo;
  if (sn._start + so > en._start + eo) { [sn, en] = [en, sn]; [so, eo] = [eo, so]; }
  const rs = sn._start + so, re = en._start + eo;
  const anc = (n: any, t: any): boolean => { for (let c = t; c; c = c.parentElement) if (c === n) return true; return false; };
  let common = sn; while (common && !anc(common, en)) common = common.parentElement;
  return {
    startContainer: sn, startOffset: so, endContainer: en, endOffset: eo, commonAncestorContainer: common,
    comparePoint: (node: any, offset: number) => (node._start + offset < rs ? -1 : node._start + offset > re ? 1 : 0),
    intersectsNode: (node: any) => anc(node, sn) || anc(node, en) || (node._order > sn._order && node._order < en._order),
  };
}
const msel = (ranges: any[], extra: Record<string, unknown> = {}): any => ({
  rangeCount: ranges.length, anchorNode: ranges[0]?.startContainer ?? null,
  focusNode: ranges[ranges.length - 1]?.endContainer ?? null, getRangeAt: (i: number) => ranges[i], ...extra,
});
test('wb040-s3: 逐 Range 逐片段遍历——同对象合并、末端拖出条外按实选文字认定、多 Range 合并、边界不继承', () => {
  const title = mel('span', quoteBodyAttrs(reg({ field: 'title' })), ['隔离任务标题ABC']);
  const tail = mel('span', {}, ['  ']);
  domTree(mel('div', {}, [title, tail]));
  const [titleText] = domTree(title);
  const [tailText] = domTree(tail);
  const verdict = resolveSelectionQuote(msel([mrange(titleText, 2, tailText, 2)]), policies({ p_norm: 'normal' }), { activeElement: mel('body') });
  assert.equal(verdict.kind, 'verified');
  if (verdict.kind === 'verified') { assert.equal(verdict.text, '任务标题ABC'); assert.equal(verdict.source.entityId, 't1'); }
  const split = mel('div', {}, [mel('span', quoteBodyAttrs(reg()), ['任务']), mel('span', quoteBodyAttrs(reg()), ['标题全文'])]);
  const st = domTree(split);
  const merged = resolveSelectionQuote(msel([mrange(st[0], 0, st[1], 4)]), policies({ p_norm: 'normal' }));
  assert.equal(merged.kind, 'verified');
  if (merged.kind === 'verified') assert.equal(merged.text, '任务标题全文');
  assert.equal(resolveSelectionQuote(msel([mrange(st[0], 0, st[0], 2), mrange(st[1], 0, st[1], 2)]), policies({ p_norm: 'normal' })).kind, 'verified');
  // 未登记子段边界不继承外层登记；普通夹隔离中段与跨行由真实片段判定
  const p = policies({ p_norm: 'normal', p_iso: 'isolated' });
  const t = domTree(mel('div', {}, [
    mel('div', quoteBodyAttrs(reg({ entityId: 't1' })), ['普通甲']),
    mel('div', quoteBodyAttrs(reg({ entityId: 't2', projectId: 'p_iso' })), ['隔离乙']),
    mel('div', quoteBodyAttrs(reg({ entityId: 't3' })), ['普通丙']),
  ]));
  assert.equal(resolveSelectionQuote(msel([mrange(t[0], 0, t[2], 3)]), p).kind, 'blocked_mixed_isolated');
  assert.equal(resolveSelectionQuote(msel([mrange(t[0], 0, t[2], 3)], { anchorNode: t[2], focusNode: t[0] }), p).kind, 'blocked_mixed_isolated');
  const nt = domTree(mel('div', quoteBodyAttrs(reg()), ['父正文', mel('span', { 'data-quote-boundary': 'true' }, ['子对象未登记正文'])]));
  assert.equal(resolveSelectionQuote(msel([mrange(nt[0], 1, nt[1], 3)]), p).kind, 'unverified');
  const it = domTree(mel('div', quoteBodyAttrs(reg()), ['父正文', mel('strong', {}, ['加粗'])]));
  assert.equal(resolveSelectionQuote(msel([mrange(it[0], 0, it[1], 2)]), p).kind, 'verified');
});
test('wb040-s3: 输入区/文本域/可编辑/密码/敏感区双入口抑制（目标、活动元素、端点与内部经过节点）', () => {
  const p = policies({ p_norm: 'normal' });
  for (const attrs of [{ 'data-quote-sensitive': 'true' }, { contenteditable: 'true' }, { contenteditable: '' }]) {
    const [t] = domTree(mel('div', attrs, [mel('span', quoteBodyAttrs(reg()), ['敏感内容文本'])]));
    assert.equal(resolveSelectionQuote(msel([mrange(t, 0, t, 6)]), p).kind, 'suppressed');
  }
  const pt = domTree(mel('div', {}, [mel('p', quoteBodyAttrs(reg()), ['前段正文']), mel('input', { type: 'password' }), mel('p', quoteBodyAttrs(reg()), ['后段正文'])]));
  assert.equal(resolveSelectionQuote(msel([mrange(pt[0], 0, pt[1], 4)]), p).kind, 'suppressed');
  const [t] = domTree(mel('div', {}, [mel('span', quoteBodyAttrs(reg()), ['普通正文内容'])]));
  const sel = msel([mrange(t, 0, t, 4)]);
  assert.equal(resolveSelectionQuote(sel, p, { eventTarget: mel('textarea') }).kind, 'suppressed');
  assert.equal(resolveSelectionQuote(sel, p, { activeElement: mel('input') }).kind, 'suppressed');
  assert.equal(resolveSelectionQuote(msel([]), p).kind, 'empty');
  assert.equal(collectQuoteFragments(null).suppressed, false);
});
test('wb040-s3: 浮条定位视口防裁切与关闭条件', () => {
  const base = { rect: { left: 300, top: 400, right: 520, bottom: 420, width: 220, height: 20 }, viewport: { width: 1440, height: 900 }, toolbarSize: { width: 96, height: 34 }, gap: 8 };
  assert.deepEqual(computeToolbarRect(base), { left: 362, top: 428, placement: 'below' });
  const nearBottom = computeToolbarRect({ ...base, rect: { left: 300, top: 880, right: 520, bottom: 898, width: 220, height: 18 } });
  assert.equal(nearBottom.placement, 'above');
  assert.equal(nearBottom.top, 880 - 8 - 34);
  assert.equal(computeToolbarRect({ ...base, rect: { left: 2, top: 100, right: 30, bottom: 118, width: 28, height: 18 } }).left, 0);
  assert.ok(computeToolbarRect({ ...base, rect: { left: 1420, top: 100, right: 1438, bottom: 118, width: 18, height: 18 } }).left + 96 <= 1440);
  for (const reason of ['scroll', 'collapse', 'escape', 'view-change', 'outside-press'] as const) assert.equal(shouldDismissQuoteToolbar({ reason }), true);
  assert.equal(shouldDismissQuoteToolbar({ reason: 'outside-press', insideToolbar: true }), false);
  assert.equal(shouldDismissQuoteToolbar({ reason: 'stale-generation', generation: 2, current: 1 }), true);
  assert.equal(shouldDismissQuoteToolbar({ reason: 'stale-generation', generation: 2, current: 2 }), false);
});
const chip = (over: Partial<QuoteChipState> = {}): QuoteChipState => ({ kind: 'verified', text: '合法选文', source: reg(),
  binding: { userId: 'u1', accountGeneration: 1, view: 'tasks', projectId: null, focusedEntityKey: null }, generation: 4, applySeq: 1, ...over });
const ctx = (over: Partial<QuoteSendContext> = {}): QuoteSendContext => ({ userId: 'u1', accountGeneration: 1, view: 'tasks', projectId: null, focusedEntityKey: null, generation: 4, ...over });
test('wb040-s3: 引用绑定账号/视图/项目/对象/代次——离开再返回旧引用失效；保护芯片本地短路；版本变化失效', () => {
  const c = chip();
  assert.equal(quoteChipMatchesContext(c, ctx()), true);
  assert.equal(quoteChipMatchesContext(c, ctx({ generation: 5 })), false); // 离开再返回代次递增
  assert.equal(decideQuoteSend(c, ctx({ generation: 5 })), 'blocked_unverified');
  for (const bad of [{ view: 'notes' }, { projectId: 'p_other' }, { focusedEntityKey: 'task:t2' }, { userId: 'u2' }, { accountGeneration: 2 }]) {
    assert.equal(quoteChipMatchesContext(c, ctx(bad)), false);
  }
  assert.equal(decideQuoteSend(null, ctx()), 'send_plain');
  assert.equal(decideQuoteSend(c, ctx()), 'send_with_quote');
  assert.equal(decideQuoteSend(chip({ kind: 'blocked_mixed_isolated', text: '', source: null }), ctx()), 'blocked_isolated');
  assert.equal(decideQuoteSend(chip({ kind: 'unverified', text: '', source: null }), ctx()), 'blocked_unverified');
  assert.equal(decideQuoteSend(chip({ kind: 'verified', text: '', source: null }), ctx()), 'blocked_unverified');
  const vc = chip({ source: reg({ entityType: 'task', entityId: 't1', version: 3 }) });
  const base = { tasks: [{ id: 't1', version: 3 }], events: [], notes: [], projects: [] };
  assert.equal(quoteEntityVersionChanged(vc, base), false);
  assert.equal(quoteEntityVersionChanged(vc, { ...base, tasks: [{ id: 't1', version: 4 }] }), true);
  assert.equal(quoteEntityVersionChanged(vc, { tasks: [], events: [], notes: [], projects: [] }), false);
  assert.equal(quoteEntityVersionChanged(chip({ kind: 'unverified', text: '', source: null }), { ...base, tasks: [{ id: 't1', version: 9 }] }), false);
  assert.equal(quoteEntityVersionChanged(chip({ source: reg({ entityType: 'event', entityId: 'e1', version: 2 }) }), { tasks: [], events: [{ id: 'inst1', masterId: 'e1', version: 3 }], notes: [], projects: [] }), true);
});
test('wb040-s3: 登记组件/浮条/App 挂载/旧旁路移除/面板载荷与错误处理接入', () => {
  const html = renderToStaticMarkup(React.createElement(QuotableText, { ...reg({ entityType: 'note', entityId: 'n9', projectId: null, field: 'content', version: 7 }) }, '随手记正文'));
  for (const s of ['data-quote-entity-type="note"', 'data-quote-entity-id="n9"', 'data-quote-field="content"', 'data-quote-version="7"', 'data-quote-project-id=""']) assert.ok(html.includes(s), s);
  assert.ok(!html.includes('data-quote-isolated'));
  const attrs = quoteBodyAttrs(reg({ entityType: 'project', entityId: 'p1', projectId: 'p1', field: 'name' }));
  assert.deepEqual(parseQuoteRegistrationFromAttrs((n) => (Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null)), {
    entityType: 'project', entityId: 'p1', projectId: 'p1', field: 'name', version: 3,
  });
  assert.throws(() => quoteBodyAttrs(reg({ version: 0 })));
  assert.equal(renderToStaticMarkup(React.createElement(SelectionQuoteToolbar)), '');
  assert.ok(readSrc('App.tsx').includes('<SelectionQuoteToolbar'));
  const toolbarSrc = readSrc('components/SelectionQuoteToolbar.tsx');
  assert.ok(toolbarSrc.includes('preventDefault') && toolbarSrc.includes('resolveSelectionQuote') && toolbarSrc.includes("'i'"));
  const store = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(!store.includes('setQuotedSelection(sel.slice'), '旧 Ctrl+I 裸文本引用旁路必须移除');
  assert.ok(!store.includes("e.key.toLowerCase() === 'i'"), '快捷键入口须收敛到浮条组件共用解析');
  assert.ok(store.includes('applyQuoteChip') && store.includes('clearQuoteChip'));
  const panel = readSrc('components/AssistantPanel.tsx');
  assert.ok(panel.includes('selectedQuoteSource') && panel.includes('QUOTE_SOURCE_UNVERIFIED_CODE'));
  assert.ok(panel.includes('ISOLATED_QUOTE_NOTICE') && panel.includes('QUOTE_SOURCE_UNVERIFIED_NOTICE'));
  assert.ok(panel.includes('decideQuoteSend'));
  assert.ok(!panel.includes('setQuotedSelection'), '面板不得再直接写入无来源选文');
});
const CLEAN_LEAK = { chatHasMarker: false, jobsHasMarker: false, chatHasQuestion: false, jobsHasQuestion: false, chatHasSelected: false, jobsHasSelected: false, chatHasAttachment: false, jobsHasAttachment: false };
test('wb040-s3: 附件零留存判据（缺失标记/注入命中/真实 SQLite 逐表扫描）与普通对照附件证据', () => {
  const base = { receiptDelta: 0, fixedNoticeDelta: 1, neutralNoticeDelta: 0, request: null, leak: CLEAN_LEAK, pageRegistered: true, attachmentMarker: 'wb040-att-month-cross-day', attachmentLoaded: true };
  for (const marker of ['', 'wb', 'wb040-att']) {
    assert.ok(marker.length < ATTACHMENT_MARKER_MIN_LENGTH);
    assert.equal(evaluateIsolatedCell({ ...base, attachmentMarker: marker }), 'fail-missing-attachment-evidence');
  }
  assert.equal(evaluateIsolatedCell({ ...base, attachmentLoaded: false }), 'fail-missing-attachment-evidence');
  assert.equal(evaluateIsolatedCell(base), 'pass');
  assert.equal(evaluateIsolatedCell({ ...base, leak: { ...CLEAN_LEAK, chatHasAttachment: true } }), 'fail-leak');
  assert.equal(evaluateIsolatedCell({ ...base, leak: { ...CLEAN_LEAK, jobsHasAttachment: true } }), 'fail-leak');
  assert.equal(evaluateIsolatedCell({ ...base, leak: { ...CLEAN_LEAK, chatHasSelected: true } }), 'fail-leak');
  assert.equal(evaluateIsolatedCell({ ...base, leak: { ...CLEAN_LEAK, jobsHasQuestion: true } }), 'fail-leak');
  const pending = { ...base, fixedNoticeDelta: 0, neutralNoticeDelta: 1, pageRegistered: false, attachmentMarker: 'wb040-att-tasks-list' };
  assert.equal(evaluateIsolatedCell(pending), 'pending-page-registration');
  assert.equal(evaluateIsolatedCell({ ...pending, attachmentMarker: '' }), 'fail-missing-attachment-evidence');
  const dir = mkdtempSync(join(tmpdir(), 'wb040-s3-'));
  try {
    const dbPath = join(dir, 'leak.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE chat_messages (content TEXT, attachments_json TEXT)');
    db.exec('CREATE TABLE ai_jobs (detail TEXT, result_json TEXT)');
    db.prepare('INSERT INTO chat_messages (content, attachments_json) VALUES (?, ?)').run('q', JSON.stringify([{ label: 'att.txt', text: 'wb040-att-chat' }]));
    db.prepare('INSERT INTO ai_jobs (detail, result_json) VALUES (?, ?)').run('done', JSON.stringify({ reply: 'wb040-att-job' }));
    db.close();
    const leak = dbLeakScan(dbPath, 'ISO-MARKER-777', 'question-text', 'selected-text', 'wb040-att');
    assert.equal(leak.chatHasAttachment, true);
    assert.equal(leak.jobsHasAttachment, true);
    const cleanScan = dbLeakScan(dbPath, 'ISO-MARKER-777', 'question-text', 'selected-text', 'wb040-att-none');
    assert.equal(cleanScan.chatHasAttachment, false);
    assert.equal(cleanScan.jobsHasAttachment, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // 普通对照要求发送路径实际包含合成附件标记，未参与即 fail-missing-attachment-evidence
  const marker = 'wb040-att-control-normal-task';
  const okCell = {
    attachmentMarker: marker, attachmentLoaded: true, pageRegistered: true, neutralNoticeDelta: 0, receiptDelta: 1,
    receiptHasSelected: true, receiptHasVerifiedSource: true,
    request: { url: 'http://127.0.0.1/api/ai/jobs', textAttachments: [{ label: 'att.txt', text: `${marker} body` }] },
  };
  assert.equal(evaluateNormalCell(okCell), 'pass-normal');
  assert.equal(evaluateNormalCell({ ...okCell, request: { ...okCell.request, textAttachments: [] } }), 'fail-missing-attachment-evidence');
  assert.equal(evaluateNormalCell({ ...okCell, attachmentMarker: '' }), 'fail-missing-attachment-evidence');
  assert.equal(evaluateNormalCell({ ...okCell, receiptHasSelected: false }), 'fail-normal');
  const pendingCell = { attachmentMarker: marker, attachmentLoaded: true, pageRegistered: false, neutralNoticeDelta: 1, fixedNoticeDelta: 0, receiptDelta: 0, request: null, leak: CLEAN_LEAK };
  assert.equal(evaluateNormalCell(pendingCell), 'pending-page-registration');
  assert.equal(evaluateNormalCell({ ...pendingCell, attachmentMarker: '' }), 'fail-missing-attachment-evidence');
  assert.equal(evaluateNormalCell({ ...pendingCell, leak: { ...CLEAN_LEAK, jobsHasAttachment: true } }), 'fail-leak');
  assert.equal(ISOLATED_QUOTE_NOTICE, '这是隔离项目，暂不支持对选中的内容提问。');
  assert.equal(QUOTE_SOURCE_UNVERIFIED_NOTICE, '无法确认选文来源，请重新选择。');
});
const panelSrc = readSrc('components/AssistantPanel.tsx');
const panelCtx = (over: Partial<PanelQuoteContext> = {}): PanelQuoteContext => ({ userId: 'u1', accountGeneration: 1, scopeId: 'global', view: 'tasks', projectId: null, focusedEntityKey: null, generation: 4, ...over });
const failedDraft = (over: Partial<FailedDraft> = {}): FailedDraft => ({ tempId: 'failed-1', content: '为什么失败', images: [], texts: [], refProjectIds: [], errorText: '发送失败（通道异常）', createdAt: '2026-12-28T00:00:00.000Z', userId: 'u1', accountGeneration: 1, scopeId: 'global', view: 'tasks', projectId: null, focusedEntityKey: null, quoteContextGeneration: 4, quoteRef: null, ...over });
const retryInput = (draft: FailedDraft, over: Partial<PanelQuoteContext & { quoteChip: QuoteChipState | null; isSourceCurrent: (s: QuoteSourceDescriptor) => boolean }> = {}) => ({ draft, current: { ...panelCtx({ generation: draft.quoteContextGeneration }), quoteChip: null as QuoteChipState | null, isSourceCurrent: () => true, ...over } });
test('wb040-s3 r2: 503 失败后切页再切回原页点重试仅回填纯问题（零发送、不复活旧引用）；同上下文才可重试', () => {
  const quoteRef = { applySeq: 7, sourceKey: 'task|t1|p_norm|title|3' };
  const draft = failedDraft({ quoteRef });
  // 离开 tasks 到 notes 再回到 tasks：视图字段恢复但统一代次已递增，不得直接 submitMessage
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { generation: 5, quoteChip: null })), { kind: 'prefill', content: '为什么失败' });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { generation: 5, quoteChip: chip({ applySeq: 7, generation: 4, source: reg() }) })), { kind: 'prefill', content: '为什么失败' });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(failedDraft())), { kind: 'retry', withQuote: false });
  const validChip = chip({ applySeq: 7, generation: 4, source: reg() });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { quoteChip: validChip })), { kind: 'retry', withQuote: true });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { quoteChip: null })), { kind: 'prefill', content: '为什么失败' });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { quoteChip: chip({ applySeq: 8, generation: 4, source: reg() }) })), { kind: 'prefill', content: '为什么失败' });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { quoteChip: validChip, isSourceCurrent: () => false })), { kind: 'prefill', content: '为什么失败' });
  const retryStart = panelSrc.indexOf('const retryFailedDraft =');
  const retryBody = panelSrc.slice(retryStart, panelSrc.indexOf('const handleQuickPrompt =', retryStart));
  assert.ok(retryBody.includes('resolveFailedDraftRetry') && retryBody.includes('setInput(action.content)') && retryBody.includes('clearQuoteChip()'));
  assert.ok(retryBody.indexOf('return;') < retryBody.indexOf('submitMessage('), 'prefill/drop branch must return before submit');
  assert.ok(!retryBody.slice(0, retryBody.indexOf('resolveFailedDraftRetry')).includes('setFailedDrafts'), '不得在判定前移除失败气泡');
  assert.ok(panelSrc.includes('if (override?.failedTempId) setFailedDrafts'), '失败气泡仅在服务端接受后移除');
});
test('wb040-s3 r2: 切号/注销丢弃原账号失败草稿，不可回填或重试；同账号切页保留为可恢复问题', () => {
  const draft = failedDraft();
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { userId: 'u2', accountGeneration: 2 })), { kind: 'drop' });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { userId: null, accountGeneration: 2 })), { kind: 'drop' });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { accountGeneration: 2 })), { kind: 'drop' });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { scopeId: 'project:p_norm', generation: 5 })), { kind: 'prefill', content: '为什么失败' });
  assert.deepEqual(resolveFailedDraftRetry(retryInput(draft, { view: 'notes', generation: 5 })), { kind: 'prefill', content: '为什么失败' });
  assert.ok(panelSrc.includes('if (accountChanged) setFailedDrafts([])'), '切号/注销必须立即丢弃失败草稿，同账号切页保留');
});
test('wb040-s3 r2: 422 quote_source_unverified（首发送/重试 override）中性提示且问题保留在可编辑输入框，不静默去引用重发', () => {
  const err = new ApiError(422, QUOTE_SOURCE_UNVERIFIED_CODE, 'quote_source_unverified');
  assert.deepEqual(resolveQuoteSourceUnverified(err, '原问题文本'), { notice: QUOTE_SOURCE_UNVERIFIED_NOTICE, prefill: '原问题文本' });
  assert.equal(resolveQuoteSourceUnverified(new ApiError(503, 'offline', 'x'), '原问题文本'), null);
  assert.equal(resolveQuoteSourceUnverified(new Error('x'), '原问题文本'), null);
  assert.ok(panelSrc.includes('resolveQuoteSourceUnverified') && panelSrc.includes('setInput(unverified.prefill)') && panelSrc.includes('clearQuoteChip()'));
});
test('wb040-s3 r2: 会话 effectiveScopeId/来源版本/账号切换统一递增代次并撤销浮条/芯片/提示、丢弃晚到回调', () => {
  const base = { userId: 'u1', accountGeneration: 1, effectiveScopeId: 'global', view: 'tasks', projectId: null, focusedEntityKey: null };
  const key0 = quoteContextKeyOf(base);
  for (const change of [{ effectiveScopeId: 'project:p1' }, { view: 'notes' }, { projectId: 'p1' }, { focusedEntityKey: 'task:t1' }, { userId: 'u2' }, { accountGeneration: 2 }]) {
    assert.notEqual(quoteContextKeyOf({ ...base, ...change }), key0, JSON.stringify(change));
  }
  assert.equal(quoteSourceVersionMatches(reg({ version: 3 }), { tasks: [{ id: 't1', version: 3 }], events: [], notes: [], projects: [] }), true);
  assert.equal(quoteSourceVersionMatches(reg({ version: 3 }), { tasks: [{ id: 't1', version: 4 }], events: [], notes: [], projects: [] }), false);
  const pending: PendingQuote = { verdict: { kind: 'verified', text: '合法选文', source: reg() }, rect: { left: 1, top: 2, right: 3, bottom: 4, width: 2, height: 2 }, generation: 4, source: reg() };
  assert.equal(pendingQuoteValid(pending, 4, () => true), true); assert.equal(pendingQuoteValid(pending, 5, () => true), false);
  assert.equal(pendingQuoteValid(pending, 4, () => false), false); assert.equal(pendingQuoteValid({ ...pending, source: null }, 5, () => true), false);
  const captured = panelCtx({ generation: 4 }); const applied = { count: 0 };
  const late = (current: PanelQuoteContext) => { if (isQuoteContextCurrent(captured, current)) applied.count += 1; };
  late(panelCtx({ generation: 4 })); late(panelCtx({ generation: 5 })); late(panelCtx({ scopeId: 'project:p_norm', generation: 5 })); late(panelCtx({ userId: 'u2', accountGeneration: 2, generation: 5 }));
  assert.equal(applied.count, 1);
  assert.ok(panelSrc.includes('}, [quoteContextGeneration]);') && panelSrc.includes('isQuoteContextCurrent(submitContext, quoteSendContextRef.current)'));
  const toolbar = readSrc('components/SelectionQuoteToolbar.tsx');
  assert.ok(toolbar.includes('pendingQuoteValid') && toolbar.includes('invalidateQuoteContext') && toolbar.includes('removeAllRanges'));
  const store = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(store.includes('quoteContextKeyOf') && store.includes('effectiveScopeId') && store.includes('invalidateQuoteContext'));
  const markers = ['month-cross-day', 'week-all-day', 'calendar-list', 'today-focus', 'notes', 'projects-list'].flatMap((id) => ['mouse-toolbar', 'ctrl-i'].map((entry) => attachmentMarkerFor(id, entry)));
  assert.equal(new Set(markers).size, 12); assert.ok(markers.every((m) => m.length >= ATTACHMENT_MARKER_MIN_LENGTH));
  const script = readFileSync(resolve(import.meta.dirname, '../../../scripts/wb040-selection-acceptance-browser.mjs'), 'utf8');
  assert.ok(script.includes('--commit='), '归档无 .git 时支持显式传入 commit hash');
});
test('wb040-s4a: 会话历史/活动任务序号与引用代次彻底解耦，引用代次变化不递增加载序号', () => {
  const panel = readSrc('components/AssistantPanel.tsx');
  assert.ok(panel.includes('historyRequestRef') && panel.includes('activeRequestRef'), '会话历史与活动任务须使用独立请求序号 ref');
  const quoteEffectEnd = panel.indexOf('}, [quoteContextGeneration]);');
  assert.ok(quoteEffectEnd > 0, '须保留引用代次失效 effect');
  const quoteEffectStart = panel.lastIndexOf('useEffect(() => {', quoteEffectEnd);
  const quoteEffect = panel.slice(quoteEffectStart, quoteEffectEnd + '}, [quoteContextGeneration]);'.length);
  for (const forbidden of ['request.current', 'historyRequestRef', 'activeRequestRef']) {
    assert.ok(!quoteEffect.includes(forbidden), `引用代次 effect 不得触碰 ${forbidden}`);
  }
  const historyStart = panel.indexOf('// Load chat history for current scope');
  const historyBlock = panel.slice(historyStart, panel.indexOf('const adoptJobFromView', historyStart));
  assert.ok(historyBlock.includes('historyRequestRef') && !historyBlock.includes('quoteContextGeneration'));
  const activeStart = panel.indexOf('// Restore any in-flight async job after refresh / scope switch.');
  const activeBlock = panel.slice(activeStart, panel.indexOf('// Subscribe to live AI job SSE events', activeStart));
  assert.ok(activeBlock.includes('activeRequestRef') && !activeBlock.includes('quoteContextGeneration'));
});
test('wb040-s4a: 上下文切换独立撤销残留 DOM 选区（Escape 关浮条后 pending=null 亦清理）', async () => {
  const mod = await import('../src/components/SelectionQuoteToolbar');
  const fn = (mod as Record<string, unknown>).shouldClearResidualSelection as
    | ((active: { tagName?: string; isContentEditable?: boolean } | null, hasRange: boolean) => boolean)
    | undefined;
  assert.equal(typeof fn, 'function', '须导出残留选区清理判据');
  assert.equal(fn!(null, false), false);
  assert.equal(fn!({ tagName: 'BODY' }, true), true);
  assert.equal(fn!({ tagName: 'INPUT' }, true), false);
  assert.equal(fn!({ tagName: 'TEXTAREA' }, true), false);
  assert.equal(fn!({ tagName: 'DIV', isContentEditable: true }, true), false);
  const toolbar = readSrc('components/SelectionQuoteToolbar.tsx');
  assert.ok(toolbar.includes('shouldClearResidualSelection') && toolbar.includes('removeAllRanges'));
  assert.ok(toolbar.includes('prevQuoteGenerationRef') || toolbar.includes('generationChanged'), '上下文代次切换须独立触发清理');
});
test('wb040-s4a: 422 提示与已接受在途任务记录来源版本，同页同焦点版本刷新即失效旧代次', async () => {
  const storeMod = await import('../src/store/useWorkbenchStore');
  const fn = (storeMod as Record<string, unknown>).quoteSourceMetaVersionChanged as
    | ((meta: { source: QuoteSourceDescriptor; contextKey: string; generation: number } | null, contextKey: string, slices: { tasks: Array<{ id: string; version: number }>; events: never[]; notes: never[]; projects: never[] }) => boolean)
    | undefined;
  assert.equal(typeof fn, 'function', '须导出同页同焦点来源版本失效判据');
  const meta = { source: reg({ version: 3 }), contextKey: 'u1|1|global|tasks||', generation: 4 };
  const base = { tasks: [{ id: 't1', version: 3 }], events: [], notes: [], projects: [] };
  assert.equal(fn!(meta, meta.contextKey, base), false);
  assert.equal(fn!(meta, meta.contextKey, { ...base, tasks: [{ id: 't1', version: 4 }] }), true);
  assert.equal(fn!(meta, 'u1|1|global|today||', { ...base, tasks: [{ id: 't1', version: 4 }] }), false);
  assert.equal(fn!(null, meta.contextKey, base), false);
  const panel = readSrc('components/AssistantPanel.tsx');
  assert.ok(panel.split('recordQuoteSourceMeta(').length - 1 >= 2, '422 与已接受在途任务均须记录来源元数据');
  const store = readSrc('store/useWorkbenchStore.tsx');
  assert.ok(store.includes('lastQuoteSourceMeta') && store.includes('quoteSourceMetaVersionChanged'));
  assert.ok(store.includes('invalidateQuoteContext'));
});
test('wb040-s4a: 全部任务与今日聚焦显式登记正文并加边界，拖选保护与单击编辑分离，无隔离标志', () => {
  const tasks = readSrc('views/TasksView.tsx');
  const today = readSrc('views/TodayView.tsx');
  for (const [name, src] of [['TasksView', tasks], ['TodayView', today]] as const) {
    assert.ok(src.includes('data-quote-boundary'), `${name} 行/卡片须加 data-quote-boundary`);
    assert.ok(!src.includes('data-quote-isolated'), `${name} 不得写 data-quote-isolated`);
    assert.ok(src.includes('quoteBodyAttrs') || src.includes('QuotableText'), `${name} 须显式登记正文`);
    assert.ok(src.includes('getSelection'), `${name} 拖选点击保护须读取选区`);
  }
  assert.ok(/entityType:\s*['"]task['"]|entityType="task"/.test(tasks));
  assert.ok(/field[=:]\s*['"]title['"]/.test(tasks) && tasks.includes('projectId: t.project_id ?? null'));
  for (const field of ['title', 'name', 'location', 'note']) {
    assert.ok(new RegExp(`field[=:]\\s*['"]${field}['"]`).test(today), `TodayView 缺少 field=${field}`);
  }
  assert.ok(/entityType:\s*['"]project['"]|entityType="project"/.test(today));
  assert.ok(/entityType:\s*['"]event['"]|entityType="event"/.test(today));
});
test('wb040-s4a r2 (P1-1): 失效的带引用任务在账号/会话作用域内禁止重新收养、覆盖代次或渲染终态，且保留其他正常任务恢复', async () => {
  const mod = await import('../src/components/AssistantPanel');
  const createTracker = mod.createQuoteJobTracker;
  assert.equal(typeof createTracker, 'function', '须导出 createQuoteJobTracker');
  const tracker = createTracker();
  tracker.register('job_q1', 'u1|1|global', 2);
  tracker.register('job_q_other_scope', 'u1|1|project:p1', 2);
  assert.equal(tracker.isQuoted('job_q1'), true); assert.equal(tracker.isInvalidated('job_q1'), false); assert.equal(tracker.isInvalidated('job_plain'), false);
  tracker.invalidateForScope('u1|1|global', 'job_q1');
  assert.equal(tracker.isInvalidated('job_q1'), true, '同作用域带引用任务失效后须拒绝重绑');
  assert.equal(tracker.isInvalidated('job_q_other_scope'), false, '其他会话任务不得受牵连');
  assert.equal(tracker.isInvalidated('job_plain'), false, '正常无引用任务仍允许恢复');
  tracker.invalidateJob('job_pre202'); assert.equal(tracker.isInvalidated('job_pre202'), true, '202 晚到失效的引用任务亦须拒绝重绑');
  tracker.clearAll(); assert.equal(tracker.isInvalidated('job_q1'), false, '切号须隔离清理失效集合');
  const panel = readSrc('components/AssistantPanel.tsx');
  assert.ok(panel.includes('quoteJobTrackerRef') && panel.includes('isInvalidated('), '恢复与终态入口须统一拦截已失效的带引用 jobId');
});
test('wb040-s4a r2 (P1-2): 来源版本监听按持有者同寿命释放，且引用失效不误清同会话纯聊天在途任务', async () => {
  const storeMod = await import('../src/store/useWorkbenchStore');
  const anyChanged = storeMod.anyTrackedQuoteSourceChanged;
  assert.equal(typeof anyChanged, 'function', '须导出 anyTrackedQuoteSourceChanged');
  const ctxKey = 'u1|1|global|tasks||';
  const slicesV2 = { tasks: [{ id: 't1', version: 2 }], events: [], notes: [], projects: [] };
  assert.equal(anyChanged({ 'job:j1': { source: reg({ version: 1 }), contextKey: ctxKey, generation: 1 } }, ctxKey, slicesV2), true);
  assert.equal(anyChanged({}, ctxKey, slicesV2), false, '任务结束释放持有者后版本更新不得触发失效');
  assert.ok(readSrc('store/useWorkbenchStore.tsx').includes('releaseQuoteSourceMeta'), 'store 须导出按身份释放来源跟踪的能力');
  assert.ok(readSrc('components/AssistantPanel.tsx').includes('releaseQuoteSourceMeta(') && readSrc('components/AssistantPanel.tsx').includes('hasQuote'), '终态/取消/替换须释放来源且引用失效须区分 hasQuote');
});
test('wb040-s4b: 延迟 202 窗口内跟踪未决带引用提交，暂缓无 ID /jobs/active 误收养并在晚到 202 失效时清理 activeJob', async () => {
  const mod = await import('../src/components/AssistantPanel');
  const tracker = mod.createQuoteJobTracker();
  assert.equal(typeof tracker.beginPendingSubmit, 'function', 'tracker 须导出 beginPendingSubmit');
  assert.equal(typeof tracker.hasPendingSubmit, 'function', 'tracker 须导出 hasPendingSubmit');
  assert.equal(tracker.hasPendingSubmit('u1|1|global'), false);
  const release1 = tracker.beginPendingSubmit('u1|1|global');
  assert.equal(tracker.hasPendingSubmit('u1|1|global'), true, '未决带引用提交期间同作用域须标记 pending');
  assert.equal(tracker.hasPendingSubmit('u1|1|project:p1'), false, '其他作用域不得受牵连');
  tracker.invalidateForScope('u1|1|global', null);
  assert.equal(tracker.hasPendingSubmit('u1|1|global'), true, '202 返回前发生来源失效时，pending 占位须保持至 202 结束');
  const release2 = tracker.beginPendingSubmit('u1|1|global');
  release1();
  assert.equal(tracker.hasPendingSubmit('u1|1|global'), true, '存在另一笔未决提交时仍须保持 pending');
  release1();
  assert.equal(tracker.hasPendingSubmit('u1|1|global'), true, '重复释放须幂等');
  release2();
  assert.equal(tracker.hasPendingSubmit('u1|1|global'), false, '全部未决提交结束后解除暂缓');
  const release3 = tracker.beginPendingSubmit('u1|1|global');
  tracker.clearAll();
  assert.equal(tracker.hasPendingSubmit('u1|1|global'), false, '切号 clearAll 须清空未决提交');
  release3();
  assert.equal(tracker.hasPendingSubmit('u1|1|global'), false);
  const panel = readSrc('components/AssistantPanel.tsx');
  assert.ok(panel.includes('beginPendingSubmit('), 'submitMessage 须登记未决带引用提交');
  assert.ok(panel.split('hasPendingSubmit(').length - 1 >= 2, '初始恢复与前台/重连无 ID /jobs/active 均须检查 hasPendingSubmit');
  assert.ok(panel.includes('activeJobRef.current?.jobId === res.jobId'), '晚到 202 判定失效时若 activeJob 指向该 jobId 须一并清理');
});
test('wb040-s4b: 随手记、项目列表、项目详情与阶段看板显式登记正文并加边界，拖选保护、子对象隔离且无隔离标志', () => {
  const notes = readSrc('views/NotesView.tsx');
  const projects = readSrc('views/ProjectsView.tsx');
  for (const [name, src] of [['NotesView', notes], ['ProjectsView', projects]] as const) {
    assert.ok(src.includes('data-quote-boundary'), `${name} 卡片/行须加 data-quote-boundary`);
    assert.ok(!src.includes('data-quote-isolated'), `${name} 不得写 data-quote-isolated`);
    assert.ok(src.includes('quoteBodyAttrs') || src.includes('QuotableText'), `${name} 须显式登记正文`);
    assert.ok(src.includes('getSelection'), `${name} 拖选点击保护须读取选区`);
  }
  assert.ok(/entityType[=:]\s*['"]note['"]/.test(notes) && /field[=:]\s*['"]content['"]/.test(notes), 'NotesView 须登记 note.content');
  assert.ok(notes.includes('projectId={n.project_id ?? null}') || notes.includes('projectId: n.project_id ?? null'), 'NotesView 须支持无项目普通随手记');
  assert.ok(/entityType[=:]\s*['"]project['"]/.test(notes) && /field[=:]\s*['"]name['"]/.test(notes), 'NotesView 关联项目名须按 project.name 单独登记');
  for (const field of ['name', 'client', 'progress_summary', 'next_step']) {
    assert.ok(new RegExp(`field[=:]\\s*['"]${field}['"]`).test(projects), `ProjectsView 缺少 project.${field}`);
  }
  assert.ok(/entityType[=:]\s*['"]task['"]/.test(projects) && /field[=:]\s*['"]title['"]/.test(projects), 'ProjectsView 详情内子任务须显式按 task.title 登记');
});
test('wb040-s4b r2: 409 恢复路径双点检查未决引用提交，原生项目名按钮启用文本选择并保留拖选防误触', () => {
  const panel = readSrc('components/AssistantPanel.tsx');
  const idx409 = panel.indexOf("err.status === 409 && err.code === 'job_already_running'");
  assert.ok(idx409 > 0, 'AssistantPanel 缺少 409 恢复分支');
  const branch409 = panel.slice(idx409, idx409 + 1800);
  const activePos = branch409.indexOf('/api/ai/jobs/active');
  const adoptPos = branch409.indexOf('adoptJobFromView(');
  const firstPending = branch409.indexOf('hasPendingSubmit(');
  const secondPending = branch409.indexOf('hasPendingSubmit(', activePos);
  assert.ok(firstPending > 0 && firstPending < activePos, '409 查询 /jobs/active 前须检查同作用域未决带引用提交');
  assert.ok(secondPending > activePos && secondPending < adoptPos, '409 收到 /jobs/active 响应准备收养前须再次检查未决带引用提交');
  const projects = readSrc('views/ProjectsView.tsx');
  const notes = readSrc('views/NotesView.tsx');
  const coreCss = readSrc('styles/views-core.css');
  assert.match(coreCss, /\.select-text\s*\{[^}]*user-select:\s*text\s*;/s, 'views-core.css 须定义 .select-text { user-select: text; }');
  assert.ok(projects.split('className="select-text"').length - 1 >= 2, 'ProjectsView 桌面列表与移动卡片项目名按钮内须启用 select-text');
  assert.ok(notes.includes('className="select-text"'), 'NotesView 关联项目按钮内须启用 select-text');
});

test('wb040-s4c: 日历全部渲染形态显式登记 title 正文与边界、真实 masterId、零 inline style 与隔离标志', () => {
  const calView = readSrc('views/CalendarView.tsx');
  const month = readSrc('components/calendar/CalendarMonthGrid.tsx');
  const pool = readSrc('components/calendar/CalendarPoolDrawer.tsx');
  const modals = readSrc('components/calendar/CalendarModals.tsx');
  for (const [name, src] of [['CalendarView', calView], ['CalendarMonthGrid', month], ['CalendarPoolDrawer', pool]] as const) {
    assert.ok(src.includes('data-quote-boundary'), `${name} 日历条目/卡片须加 data-quote-boundary`);
    assert.ok(src.includes('quoteBodyAttrs') || src.includes('QuotableText'), `${name} 标题须显式登记正文`);
    assert.ok(src.includes('select-text'), `${name} 标题须启用 select-text`);
    assert.ok(!src.includes('data-quote-isolated'), `${name} 严禁写客户端隔离标志`);
    assert.ok(!/style\s*=\s*\{/.test(src), `${name} 严禁 inline style=`);
    assert.match(src, /field:\s*['"]title['"]/, `${name} 须登记 field: 'title'`);
  }
  for (const src of [calView, month, pool, modals]) assert.ok(!src.includes('data-quote-isolated'));
  assert.match(calView, /it\.kind === 'task_block' \? 'task' : 'event'/, 'CalendarView 须区分 task_block(task) 与 event');
  assert.match(month, /it\.kind === 'task_block' \? 'task' : 'event'/, '月单日条须区分 task_block(task) 与 event');
  assert.ok(calView.includes('entityId: it.masterId') && month.includes('entityId: it.masterId'), 'CalendarItem 须用 masterId 作为实体 ID');
  assert.ok(calView.includes('entityId: it.masterId') && calView.split('data-quote-boundary').length >= 3, '周/日全天条与定时块均须登记边界');
  assert.match(pool, /entityType:\s*'task'/, '待排期卡真实实体类型为 task');
  assert.ok(pool.includes('entityId: t.id') && pool.includes('version: t.version') && pool.includes('t.project_id ?? null'), '待排期卡须登记 task.id/版本/项目归属');
  assert.ok(!pool.includes('task_block:'), '待排期卡不得把 task_block: 前缀当 task.id');
  assert.ok(modals.includes('getSelection') && modals.includes('[data-quote-body]'), '共用守卫须同时读选区并识别正文区');
});

test('wb040-s4c: HTML5 拖拽让位标题选文守卫——正文按下临时关闭外层 draggable、非正文保持可拖', async () => {
  const mod = await import('../src/components/calendar/CalendarModals');
  const fn = (mod as Record<string, unknown>).handleQuoteDraggableMouseDown as
    | ((e: { currentTarget: { draggable: boolean }; target: { closest: (s: string) => unknown } }, canDrag: boolean) => void)
    | undefined;
  assert.equal(typeof fn, 'function', 'CalendarModals 须导出 handleQuoteDraggableMouseDown');
  const mk = (inQuote: boolean, initial = true) => {
    const currentTarget = { draggable: initial };
    const target = { closest: (s: string) => (inQuote && s === '[data-quote-body]' ? currentTarget : null) };
    fn!({ currentTarget, target }, true);
    return currentTarget.draggable;
  };
  assert.equal(mk(true), false, '按在标题正文上须临时关闭外层 HTML5 draggable');
  assert.equal(mk(false), true, '按在正文外手柄区须保持 HTML5 draggable=true');
  const readOnlyEl = { draggable: true };
  fn!({ currentTarget: readOnlyEl, target: { closest: () => null } }, false);
  assert.equal(readOnlyEl.draggable, false, '只读对象 canDrag=false 不得被改为可拖');
});

test('wb040-s4c: 月跨天原轨迹/反向/条内/跨周分段仲裁与跨实体中性/隔离保护', () => {
  const isoEvent = reg({ entityType: 'event', entityId: 'e_iso_allday', projectId: 'p_iso', field: 'title', version: 1 });
  const p = policies({ p_norm: 'normal', p_iso: 'isolated' });
  const title = mel('span', quoteBodyAttrs(isoEvent), ['ISOMULTI777777']);
  const bar = mel('div', { 'data-quote-boundary': 'true' }, [title]);
  const band = mel('div', { class: 'cal-multiday-band' }, [bar, mel('span', {}, ['   '])]);
  domTree(band);
  const titleText = domTree(title)[0];
  const tailText = domTree(band)[1];
  const mkRange = (sn: any, so: number, en: any, eo: number, common: any, rs: number, re: number) => ({
    startContainer: sn, startOffset: so, endContainer: en, endOffset: eo, commonAncestorContainer: common,
    comparePoint: (n: any, off: number) => (n._start + off < rs ? -1 : n._start + off > re ? 1 : 0),
    intersectsNode: (n: any) => (n._end ?? n._start) >= rs && (n._start ?? 0) <= re,
  });
  // 原轨迹：标题内按下 -> 拖到条右界外（endContainer 为 band 元素、offset 落在 bar 之后 tail 之前）
  const orig = mkRange(titleText, 1, band, 1, band, titleText._start + 1, bar._end);
  const vOrig = resolveSelectionQuote(msel([orig], { anchorNode: titleText, focusNode: band }), p);
  assert.equal(vOrig.kind, 'verified');
  if (vOrig.kind === 'verified') { assert.equal(vOrig.text, 'SOMULTI777777'); assert.deepEqual(vOrig.source, isoEvent); }
  // 反向：从条右界外拖回标题内（anchorNode 在条外 band，focusNode 在标题文本）
  const rev = mkRange(titleText, 1, band, 1, band, titleText._start + 1, bar._end);
  const vRev = resolveSelectionQuote(msel([rev], { anchorNode: band, focusNode: titleText }), p);
  assert.deepEqual(vRev, vOrig);
  // 条内结束
  const vInside = resolveSelectionQuote(msel([mrange(titleText, 0, titleText, 12)]), p);
  assert.equal(vInside.kind, 'verified');
  if (vInside.kind === 'verified') assert.equal(vInside.text, 'ISOMULTI7777');
  // 边界落到外层空白文本（仅空白）仍按实选标题认定；未登记非空白日期数字混入普通选区则不得归首尾
  const normSpan = mel('span', quoteBodyAttrs(reg({ entityType: 'event', entityId: 'e_norm_day', projectId: 'p_norm' })), ['NORM-DAY881102']);
  const dateText = mel('span', {}, ['28']);
  const cell = mel('div', { 'data-quote-boundary': 'true' }, [normSpan, dateText]);
  domTree(cell);
  const nt = domTree(normSpan)[0]; const dt = domTree(dateText)[0];
  assert.equal(resolveSelectionQuote(msel([mrange(nt, 0, dt, 2)]), p).kind, 'unverified');
  const cleanToTail = mkRange(titleText, 2, tailText, 2, band, titleText._start + 2, tailText._start + 2);
  assert.equal(resolveSelectionQuote(msel([cleanToTail]), p).kind, 'verified');
  // 跨周分段：同一 event/version 两分段中间仅空白布局分隔可合并为同一来源
  const xReg = reg({ entityType: 'event', entityId: 'e_iso_xweek', projectId: 'p_iso', field: 'title', version: 2 });
  const s1 = mel('span', quoteBodyAttrs(xReg), ['ISOWK']);
  const s2 = mel('span', quoteBodyAttrs(xReg), ['881109']);
  const w1 = mel('div', { 'data-quote-boundary': 'true' }, [s1]);
  const w2 = mel('div', { 'data-quote-boundary': 'true' }, [s2]);
  const wrap = mel('div', {}, [w1, mel('span', {}, [' ']), w2]);
  domTree(wrap);
  const xt = textsOf(wrap);
  const vX = resolveSelectionQuote(msel([mrange(xt[0], 0, xt[2], xt[2].textContent.length)]), p);
  assert.equal(vX.kind, 'verified');
  if (vX.kind === 'verified') { assert.equal(vX.text, 'ISOWK 881109'); assert.equal(vX.source.entityId, 'e_iso_xweek'); assert.equal(vX.source.version, 2); }
  // 跨周真实跨两个不同实体正文绝不合并：两普通实体 -> unverified；隔离夹其他正文 -> 受保护且不外发整段
  const otherNorm = reg({ entityType: 'event', entityId: 'e_norm_other', projectId: 'p_norm', field: 'title', version: 1 });
  assert.equal(arbitrateSelectionQuote([frag('跨天A', isoEvent), frag('日期28', null)], p).kind, 'blocked_mixed_isolated');
  assert.equal(arbitrateSelectionQuote([frag('普通甲', reg({ entityId: 'n1', projectId: 'p_norm' })), frag('普通乙', otherNorm)], p).kind, 'unverified');
  const oSpan = mel('span', quoteBodyAttrs(otherNorm), ['OTHER']);
  const twoWrap = mel('div', {}, [cell, oSpan]);
  domTree(twoWrap);
  const crossTwo = resolveSelectionQuote(msel([mrange(nt, 0, domTree(oSpan)[0], 5)]), p);
  assert.equal(crossTwo.kind, 'unverified', '两个不同普通 event 正文跨选必须中性拦截而非归首尾');
});
