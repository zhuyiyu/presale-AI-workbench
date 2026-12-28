export interface NewsHighlight { id: string; text: string; note: string; createdAt?: string; }
export interface NewsKnowledgeValue { level: 'high' | 'medium' | 'low'; reason: string; evaluatedAt?: string; }
export interface HighlightSegment { text: string; highlighted: boolean; }
export interface SelectionSnapshot { text: string; anchorInside: boolean; focusInside?: boolean; }
export const SELECTION_SCOPE_HINT = '请先在概述或正文中选中文字';
export type SelectionValidation = { ok: true; text: string } | { ok: false; message: string };
export function validateBodySelection(snapshot: SelectionSnapshot | null | undefined): SelectionValidation {
  const text = typeof snapshot?.text === 'string' ? snapshot.text.trim() : '';
  if (!snapshot || !text || !snapshot.anchorInside || snapshot.focusInside === false) {
    return { ok: false, message: SELECTION_SCOPE_HINT };
  }
  return { ok: true, text: text.slice(0, 2000) };
}
export function addNewsHighlight(highlights: readonly NewsHighlight[], input: { text: string; note?: string; id?: string; createdAt?: string }): NewsHighlight[] {
  const text = String(input.text ?? '').trim().slice(0, 2000);
  if (!text) return [...highlights];
  const id = input.id?.trim() || `hl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return [...highlights, {
    id, text, note: String(input.note ?? '').trim().slice(0, 2000),
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  }];
}
export function deleteNewsHighlight(highlights: readonly NewsHighlight[], id: string): NewsHighlight[] {
  return highlights.filter((item) => item.id !== id);
}
export function splitHighlightSegments(text: string, highlights: readonly NewsHighlight[]): HighlightSegment[] {
  const source = String(text ?? '');
  if (!source) return [];
  const terms = [...new Set(highlights.map((item) => String(item.text ?? '').trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (terms.length === 0) return [{ text: source, highlighted: false }];
  const segments: HighlightSegment[] = [];
  let rest = source;
  let guard = 0;
  while (rest.length && guard < 2000) {
    guard += 1;
    let bestIndex = -1;
    let bestTerm = '';
    for (const term of terms) {
      const index = rest.indexOf(term);
      if (index === -1) continue;
      if (bestIndex === -1 || index < bestIndex || (index === bestIndex && term.length > bestTerm.length)) {
        bestIndex = index; bestTerm = term;
      }
    }
    if (bestIndex === -1) { segments.push({ text: rest, highlighted: false }); break; }
    if (bestIndex > 0) segments.push({ text: rest.slice(0, bestIndex), highlighted: false });
    segments.push({ text: bestTerm, highlighted: true });
    rest = rest.slice(bestIndex + bestTerm.length);
  }
  if (rest.length && guard >= 2000) segments.push({ text: rest, highlighted: false });
  return segments;
}
