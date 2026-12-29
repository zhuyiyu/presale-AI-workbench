import {
  ISOLATED_QUOTE_NOTICE, QUOTE_SOURCE_UNVERIFIED_CODE, QUOTE_SOURCE_UNVERIFIED_NOTICE,
  type QuoteSourceDescriptor, type QuoteSourceEntityType,
} from '@workbench/shared';
export { ISOLATED_QUOTE_NOTICE, QUOTE_SOURCE_UNVERIFIED_CODE, QUOTE_SOURCE_UNVERIFIED_NOTICE };
const QUOTE_BODY_ATTR = 'data-quote-body';
const QUOTE_BOUNDARY_ATTR = 'data-quote-boundary';
const QUOTE_SENSITIVE_ATTR = 'data-quote-sensitive';
const REG_ATTRS = [QUOTE_BODY_ATTR, 'data-quote-entity-type', 'data-quote-entity-id', 'data-quote-project-id', 'data-quote-field', 'data-quote-version'] as const;
const ENTITY_TYPES: readonly QuoteSourceEntityType[] = ['task', 'event', 'note', 'project', 'news'];
/** 校验并规范化来源描述符；缺失/畸形/版本非法返回 null（按未登记处理）。 */
export function parseQuoteRegistration(raw: unknown): QuoteSourceDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!ENTITY_TYPES.includes(o.entityType as QuoteSourceEntityType)) return null;
  const entityId = typeof o.entityId === 'string' ? o.entityId.trim() : '';
  const field = typeof o.field === 'string' ? o.field.trim() : '';
  if (!entityId || entityId.length > 128 || !field || field.length > 64) return null;
  const version = o.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  if (o.projectId !== null && o.projectId !== undefined && typeof o.projectId !== 'string') return null;
  const projectId = typeof o.projectId === 'string' && o.projectId.trim() ? o.projectId.trim() : null;
  if (o.entityType === 'news' && (projectId !== null || (field !== 'body' && field !== 'translation'))) return null;
  return { entityType: o.entityType as QuoteSourceEntityType, entityId, projectId, field, version };
}
export function parseQuoteRegistrationFromAttrs(getAttr: (name: string) => string | null): QuoteSourceDescriptor | null {
  const body = getAttr(QUOTE_BODY_ATTR);
  if (body !== null) { try { return parseQuoteRegistration(JSON.parse(body)); } catch { return null; } }
  const versionRaw = getAttr('data-quote-version');
  return parseQuoteRegistration({
    entityType: getAttr('data-quote-entity-type'), entityId: getAttr('data-quote-entity-id'), projectId: getAttr('data-quote-project-id'),
    field: getAttr('data-quote-field'), version: versionRaw === null || versionRaw.trim() === '' ? NaN : Number(versionRaw),
  });
}
/** 统一正文登记属性助手：最小文本范围显式登记元数据（不得携带客户端隔离标志）。 */
export function quoteBodyAttrs(registration: QuoteSourceDescriptor): Record<string, string> {
  const reg = parseQuoteRegistration(registration);
  if (!reg) throw new Error('invalid quote registration');
  return {
    [QUOTE_BODY_ATTR]: JSON.stringify(reg), 'data-quote-entity-type': reg.entityType, 'data-quote-entity-id': reg.entityId,
    'data-quote-project-id': reg.projectId ?? '', 'data-quote-field': reg.field, 'data-quote-version': String(reg.version),
  };
}
export interface QuoteNodeLike {
  nodeType: number; textContent?: string | null; parentElement?: QuoteNodeLike | null; childNodes?: ArrayLike<QuoteNodeLike>;
  tagName?: string; isContentEditable?: boolean; getAttribute?: (name: string) => string | null;
}
export interface QuoteRangeLike {
  startContainer: QuoteNodeLike; startOffset: number; endContainer: QuoteNodeLike; endOffset: number; commonAncestorContainer: QuoteNodeLike;
  comparePoint(node: QuoteNodeLike, offset: number): number; intersectsNode(node: QuoteNodeLike): boolean;
}
export interface QuoteSelectionLike {
  rangeCount: number; isCollapsed?: boolean; anchorNode?: QuoteNodeLike | null; focusNode?: QuoteNodeLike | null; getRangeAt(index: number): QuoteRangeLike;
}
export interface QuoteFragment { text: string; registration: QuoteSourceDescriptor | null }
export function isSensitiveQuoteNode(node: QuoteNodeLike | null | undefined): boolean {
  let el = node && node.nodeType === 3 ? node.parentElement : node;
  for (; el; el = el.parentElement) {
    const tag = (el.tagName ?? '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    const ce = el.getAttribute ? el.getAttribute('contenteditable') : null;
    if (el.isContentEditable === true || (ce !== null && ce.toLowerCase() !== 'false')) return true;
    if (el.getAttribute && el.getAttribute(QUOTE_SENSITIVE_ATTR) !== null) return true;
  }
  return false;
}
function resolveNodeRegistration(node: QuoteNodeLike): QuoteSourceDescriptor | null {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (el.getAttribute && REG_ATTRS.some((name) => el.getAttribute!(name) !== null)) {
      // 最近登记元素即最小登记范围；畸形登记按未登记处理，绝不向上继承外层来源
      const owner = el;
      return owner.getAttribute ? parseQuoteRegistrationFromAttrs((name) => owner.getAttribute!(name)) : null;
    }
    if (el.getAttribute && el.getAttribute(QUOTE_BOUNDARY_ATTR) !== null) return null;
  }
  return null;
}
/** 逐 Range 逐片段遍历选区实际贡献的可见正文；仅忽略空边界与布局分隔符；敏感区/输入区（目标、活动元素、两端与内部经过节点）返回 suppressed。 */
export function collectQuoteFragments(
  selection: QuoteSelectionLike | null | undefined,
  opts: { eventTarget?: QuoteNodeLike | null; activeElement?: QuoteNodeLike | null } = {}
): { suppressed: boolean; fragments: QuoteFragment[] } {
  const bad = [opts.eventTarget, opts.activeElement, selection?.anchorNode, selection?.focusNode];
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return { suppressed: false, fragments: [] };
  if (bad.some((n) => isSensitiveQuoteNode(n))) return { suppressed: true, fragments: [] };
  const fragments: QuoteFragment[] = [];
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i);
    if (isSensitiveQuoteNode(range.startContainer) || isSensitiveQuoteNode(range.endContainer)) return { suppressed: true, fragments: [] };
    let suppressed = false;
    const walk = (node: QuoteNodeLike): void => {
      if (suppressed) return;
      if (node.nodeType === 1) {
        if (range.intersectsNode(node) && isSensitiveQuoteNode(node)) { suppressed = true; return; }
          const children = node.childNodes;
        if (children) for (let c = 0; c < children.length; c += 1) walk(children[c]!);
        return;
      }
      if (node.nodeType !== 3) return;
      const full = node.textContent ?? '';
      if (!full) return;
      let text = '';
      if (node === range.startContainer && node === range.endContainer) text = full.slice(range.startOffset, range.endOffset);
      else if (node === range.startContainer) text = full.slice(range.startOffset);
      else if (node === range.endContainer) text = full.slice(0, range.endOffset);
      else if (range.comparePoint(node, 0) >= 0 && range.comparePoint(node, full.length) <= 0) text = full;
      if (text) fragments.push({ text, registration: resolveNodeRegistration(node) });
    };
    walk(range.commonAncestorContainer);
    if (suppressed) return { suppressed: true, fragments: [] };
  }
  return { suppressed: false, fragments };
}
export type ProjectPolicyMap = ReadonlyMap<string, 'normal' | 'isolated'> | Readonly<Record<string, 'normal' | 'isolated'>> | null | undefined;
function projectPolicy(projects: ProjectPolicyMap, projectId: string | null): 'normal' | 'isolated' | null {
  if (!projects || !projectId) return null;
  if (projects instanceof Map) return projects.get(projectId) ?? null;
  const rec = projects as Readonly<Record<string, 'normal' | 'isolated'>>;
  return Object.prototype.hasOwnProperty.call(rec, projectId) ? rec[projectId] ?? null : null;
}
const descriptorKey = (reg: QuoteSourceDescriptor): string =>
  `${reg.entityType}|${reg.entityId}|${reg.projectId ?? ''}|${reg.field}|${reg.version}`;
export type SelectionQuoteVerdict =
  | { kind: 'empty' } | { kind: 'suppressed' }
  | { kind: 'verified'; text: string; source: QuoteSourceDescriptor }
  | { kind: 'blocked_mixed_isolated' } | { kind: 'unverified' };
/** 双入口共用仲裁：仅忽略不贡献正文的空白片段；未登记/畸形/跨对象不得截取或归给首尾；混合仅以实际命中的已登记对象 + 授权项目映射确认隔离。 */
export function arbitrateSelectionQuote(fragments: readonly QuoteFragment[], projects: ProjectPolicyMap): SelectionQuoteVerdict {
  const contributing = fragments.filter((f) => f.text.trim().length > 0);
  if (contributing.length === 0) return { kind: 'empty' };
  const fullText = fragments.map((f) => f.text).join('').trim();
  if (!fullText) return { kind: 'empty' };
  const first = contributing[0]!.registration;
  if (first && contributing.every((f) => f.registration !== null && descriptorKey(f.registration) === descriptorKey(first))) {
    return { kind: 'verified', text: fullText, source: first };
  }
  const isolatedHit = contributing.some((f) => {
    const reg = f.registration;
    if (!reg) return false;
    return projectPolicy(projects, reg.projectId ?? (reg.entityType === 'project' ? reg.entityId : null)) === 'isolated';
  });
  return isolatedHit ? { kind: 'blocked_mixed_isolated' } : { kind: 'unverified' };
}
export function resolveSelectionQuote(selection: QuoteSelectionLike | null | undefined, projects: ProjectPolicyMap, opts: { eventTarget?: QuoteNodeLike | null; activeElement?: QuoteNodeLike | null } = {}): SelectionQuoteVerdict {
  const collected = collectQuoteFragments(selection, opts);
  return collected.suppressed ? { kind: 'suppressed' } : arbitrateSelectionQuote(collected.fragments, projects);
}
export interface SelectionRect { left: number; top: number; right: number; bottom: number; width: number; height: number }
export interface SelectionSnapshot { rect: SelectionRect; viewport: { width: number; height: number }; toolbarSize: { width: number; height: number }; gap?: number }
export interface ToolbarPosition { left: number; top: number; placement: 'above' | 'below' }
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
/** 浮条靠近选区并自动防裁切：默认下方，贴近底部翻上方，水平钳制在视口内。 */
export function computeToolbarRect(snapshot: SelectionSnapshot): ToolbarPosition {
  const gap = snapshot.gap ?? 8;
  const { rect, viewport, toolbarSize } = snapshot;
  const left = clamp(rect.left + rect.width / 2 - toolbarSize.width / 2, 0, Math.max(0, viewport.width - toolbarSize.width));
  const placement: ToolbarPosition['placement'] = viewport.height - rect.bottom >= toolbarSize.height + gap + 4 ? 'below' : 'above';
  return { left, top: placement === 'below' ? rect.bottom + gap : Math.max(0, rect.top - gap - toolbarSize.height), placement };
}
export type DismissReason = 'scroll' | 'collapse' | 'escape' | 'view-change' | 'outside-press' | 'stale-generation' | 'quote-applied';
export function shouldDismissQuoteToolbar(input: { reason: DismissReason; generation?: number; current?: number; insideToolbar?: boolean }): boolean {
  if (input.reason === 'outside-press') return input.insideToolbar !== true;
  if (input.reason === 'stale-generation') return input.generation !== input.current;
  return true;
}
export interface QuoteChipBinding { userId: string | null; accountGeneration: number; view: string; projectId: string | null; focusedEntityKey: string | null }
export interface QuoteChipState {
  kind: 'verified' | 'blocked_mixed_isolated' | 'unverified'; /** 仅 verified 携带实选正文；受保护态不保留可外发正文。 */
  text: string; source: QuoteSourceDescriptor | null; binding: QuoteChipBinding; generation: number; applySeq: number;
}
export interface QuoteSendContext extends QuoteChipBinding { generation: number }
export type QuoteSendDecision = 'blocked_isolated' | 'blocked_unverified' | 'send_with_quote' | 'send_plain';
export function quoteChipMatchesContext(chip: QuoteChipState | null, ctx: QuoteSendContext): boolean {
  const b = chip?.binding;
  return Boolean(b && b.userId === ctx.userId && b.accountGeneration === ctx.accountGeneration && b.view === ctx.view &&
    b.projectId === ctx.projectId && b.focusedEntityKey === ctx.focusedEntityKey && chip!.generation === ctx.generation);
}
/** 发送决策：受保护芯片本地短路；代次/上下文不匹配的旧芯片绝不外发，按中性保护处理。 */
export function decideQuoteSend(chip: QuoteChipState | null, ctx: QuoteSendContext): QuoteSendDecision {
  if (!chip) return 'send_plain';
  if (!quoteChipMatchesContext(chip, ctx) || chip.kind === 'unverified') return 'blocked_unverified';
  if (chip.kind === 'blocked_mixed_isolated') return 'blocked_isolated';
  return chip.source && chip.text.trim() ? 'send_with_quote' : 'blocked_unverified';
}
export interface QuoteVersionSlices {
  tasks?: ReadonlyArray<{ id: string; version: number }>; notes?: ReadonlyArray<{ id: string; version: number }>;
  events?: ReadonlyArray<{ id: string; masterId?: string; version: number }>; projects?: ReadonlyArray<{ id: string; version: number }>;
  newsItems?: ReadonlyArray<{ id: string; version: number }>;
}
/** 已加载数据切片中对象版本变化即失效（切片未加载不误判，由服务端复核兜底）。 */
export function quoteEntityVersionChanged(chip: QuoteChipState | null, slices: QuoteVersionSlices): boolean {
  const source = chip?.source;
  if (!chip || chip.kind !== 'verified' || !source) return false;
  if (source.entityType === 'event') {
    const hit = (slices.events ?? []).find((e) => (e.masterId ?? e.id) === source.entityId);
    return Boolean(hit && hit.version !== source.version);
  }
  const list: ReadonlyArray<{ id: string; version: number }> =
    source.entityType === 'task'
      ? slices.tasks ?? []
      : source.entityType === 'note'
        ? slices.notes ?? []
        : source.entityType === 'news'
          ? slices.newsItems ?? []
          : slices.projects ?? [];
  const hit = list.find((x) => x.id === source.entityId);
  return Boolean(hit && hit.version !== source.version);
}
