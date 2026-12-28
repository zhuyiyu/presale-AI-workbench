import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkbench, useWorkbenchOptional } from '../store/useWorkbenchStore';
import {
  computeToolbarRect, resolveSelectionQuote, shouldDismissQuoteToolbar,
  type DismissReason, type QuoteSelectionLike, type SelectionQuoteVerdict, type SelectionRect,
} from '../lib/selection-quote';
interface PendingQuote { verdict: SelectionQuoteVerdict; rect: SelectionRect }
function selectionBoundingRect(sel: Selection): SelectionRect | null {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (let i = 0; i < sel.rangeCount; i += 1) {
    const r = sel.getRangeAt(i).getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) continue;
    left = Math.min(left, r.left); top = Math.min(top, r.top); right = Math.max(right, r.right); bottom = Math.max(bottom, r.bottom);
  }
  return Number.isFinite(left) ? { left, top, right, bottom, width: right - left, height: bottom - top } : null;
}
const bind = (target: EventTarget, type: string, fn: EventListener, capture = false): () => void => {
  target.addEventListener(type, fn, capture);
  return () => target.removeEventListener(type, fn, capture);
};
function SelectionQuoteToolbarInner({ ctx }: { ctx: ReturnType<typeof useWorkbench> }): React.ReactElement | null {
  const { actor, projects, activeView, selectedProjectId, focusedEntity, accountGeneration, applyQuoteChip, setAssistantOpen, showToast } = ctx;
  const [pending, setPending] = useState<PendingQuote | null>(null);
  const pendingRef = useRef<PendingQuote | null>(null);
  pendingRef.current = pending;
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const pressOnToolbarRef = useRef(false);
  const policyMap = useMemo(() => new Map(projects.map((p) => [p.id, p.ai_scope_policy] as const)), [projects]);
  const policyMapRef = useRef(policyMap);
  policyMapRef.current = policyMap;
  const dismiss = useCallback((reason: DismissReason, insideToolbar?: boolean) => {
    if (pendingRef.current && shouldDismissQuoteToolbar({ reason, insideToolbar })) setPending(null);
  }, []);
  // 双入口（鼠标浮条与 Ctrl/⌘+I）共用同一应用逻辑：打开/保持助手并聚焦输入框、保留草稿、绝不自动提交。
  const applyVerdict = useCallback((verdict: SelectionQuoteVerdict): boolean => {
    if (verdict.kind === 'empty' || verdict.kind === 'suppressed') return false;
    if (verdict.kind === 'verified') {
      applyQuoteChip({ kind: 'verified', text: verdict.text, source: verdict.source });
      showToast('已引用选中文本到右侧助手');
    } else applyQuoteChip({ kind: verdict.kind });
    setAssistantOpen(true);
    setPending(null);
    window.getSelection()?.removeAllRanges();
    return true;
  }, [applyQuoteChip, setAssistantOpen, showToast]);
  const resolveLive = useCallback((eventTarget: EventTarget | null): SelectionQuoteVerdict =>
    resolveSelectionQuote(window.getSelection() as unknown as QuoteSelectionLike | null, policyMapRef.current, {
      eventTarget: eventTarget instanceof Node ? (eventTarget as never) : null, activeElement: (document.activeElement as never) ?? null,
    }), []);
  useEffect(() => {
    if (!actor) return;
    const onMouseDown = (e: MouseEvent) => {
      const inside = Boolean(toolbarRef.current && e.target instanceof Node && toolbarRef.current.contains(e.target));
      pressOnToolbarRef.current = inside;
      if (!inside) dismiss('outside-press');
    };
    const onMouseUp = (e: MouseEvent) => {
      if (pressOnToolbarRef.current) { pressOnToolbarRef.current = false; return; }
      if (e.button !== 0) return;
      window.setTimeout(() => { // 等选区落定后再读取实际贡献正文
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return dismiss('collapse');
        const verdict = resolveLive(e.target);
        if (verdict.kind === 'empty' || verdict.kind === 'suppressed') return dismiss('collapse');
        const rect = selectionBoundingRect(sel);
        if (rect) setPending({ verdict, rect }); else dismiss('collapse');
      }, 0);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i') {
        const verdict = resolveLive(e.target);
        if (verdict.kind === 'empty' || verdict.kind === 'suppressed') return;
        e.preventDefault();
        applyVerdict(verdict);
      } else if (e.key === 'Escape') dismiss('escape');
    };
    const onScroll = () => dismiss('scroll');
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (pendingRef.current && (!sel || sel.rangeCount === 0 || sel.isCollapsed || !sel.toString().trim())) dismiss('collapse');
    };
    const offs = [
      bind(document, 'mousedown', onMouseDown as EventListener, true),
      bind(document, 'mouseup', onMouseUp as EventListener, true),
      bind(document, 'keydown', onKeyDown as EventListener, true),
      bind(document, 'selectionchange', onSelectionChange),
      bind(window, 'scroll', onScroll, true),
      bind(window, 'resize', onScroll),
    ];
    return () => offs.forEach((off) => off());
  }, [actor, resolveLive, applyVerdict, dismiss]);
  // 视图/项目/业务对象/账号变化使待应用浮条立即失效；pending 时按视口防裁切定位
  useEffect(() => { dismiss('view-change'); }, [activeView, selectedProjectId, focusedEntity, actor?.userId, accountGeneration, dismiss]);
  useEffect(() => {
    const el = toolbarRef.current;
    if (!pending || !el) return;
    const size = el.getBoundingClientRect();
    const position = computeToolbarRect({ rect: pending.rect, viewport: { width: window.innerWidth, height: window.innerHeight }, toolbarSize: { width: size.width || 96, height: size.height || 34 } });
    el.style.left = `${Math.round(position.left)}px`;
    el.style.top = `${Math.round(position.top)}px`;
  }, [pending]);
  if (!pending) return null;
  // 按下浮条时保持当前选区不被清空（mousedown preventDefault）
  return (
    <div ref={toolbarRef} className="quote-toolbar" role="toolbar" aria-label="划词问 AI"
      onMouseDown={(e) => { e.preventDefault(); pressOnToolbarRef.current = true; }}>
      <button type="button" className="quote-toolbar-btn" onMouseDown={(e) => e.preventDefault()}
        onClick={() => applyVerdict(pendingRef.current?.verdict ?? { kind: 'empty' })}>
        问 AI
      </button>
    </div>
  );
}
/** 全局鼠标划词「问 AI」浮条（e798）与 Ctrl/⌘+I 共用入口。 */
export function SelectionQuoteToolbar(): React.ReactElement | null {
  const ctx = useWorkbenchOptional();
  return ctx ? <SelectionQuoteToolbarInner ctx={ctx} /> : null;
}
