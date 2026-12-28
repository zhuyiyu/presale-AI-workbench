export type ReviewHandoffMode = 'week' | 'month';

export type ReviewHandoffSource = 'live-editor' | 'draft-cache' | 'saved' | 'generated';

export const REVIEW_HANDOFF_EXCERPT_LIMIT = 2500;

export const REVIEW_HANDOFF_SOURCE_LABELS: Record<ReviewHandoffSource, string> = {
  'live-editor': '编辑区未保存实时稿',
  'draft-cache': '当前周期未保存草稿缓存',
  saved: '已保存复盘稿',
  generated: '实时生成摘要稿',
};

export interface ReviewHandoffContentInput {
  /** Live editor value while edit mode is active. Presence wins over every cached/saved copy. */
  liveEditorText?: string | null;
  /** Cached unsaved draft for the current period (null/undefined means no cache). */
  draftCache?: string | null;
  savedMarkdown?: string | null;
  generatedMarkdown?: string | null;
}

export type ReviewHandoffContentResult =
  | {
      ok: true;
      source: ReviewHandoffSource;
      text: string;
      excerpt: string;
      truncated: boolean;
    }
  | {
      ok: false;
      reason: 'empty';
      message: string;
    };

export interface ReviewAiHandoffInput extends ReviewHandoffContentInput {
  mode: ReviewHandoffMode;
  periodKey: string;
  periodLabel?: string;
  startYmd: string;
  endYmd: string;
}

export interface ReviewHandoffPayload {
  kind: 'review';
  periodKey: string;
  periodTitle: string;
  periodLabel: string;
  startYmd: string;
  endYmd: string;
  source: ReviewHandoffSource;
  excerpt: string;
  truncated: boolean;
}

export type ReviewAiHandoffResult =
  | {
      ok: true;
      source: ReviewHandoffSource;
      excerpt: string;
      truncated: boolean;
      payload: ReviewHandoffPayload;
      prompt: string;
    }
  | {
      ok: false;
      reason: 'empty';
      message: string;
    };

export interface ReviewAiAvailabilityInput {
  chatAllowed?: boolean;
  channelOnline?: boolean;
}

export interface ReviewAiAvailabilityResult {
  available: boolean;
  reason: 'chat-disabled' | 'offline' | null;
  message: string;
}

const EMPTY_REVIEW_MESSAGE =
  '当前复盘没有可交给 AI 的正文，请先编辑内容或点击「刷新复盘」后再试；草稿未发送。';

function hasOwnText(value: string | null | undefined): value is string {
  return value !== null && value !== undefined;
}

function pickNonEmpty(value: string | null | undefined): string {
  return typeof value === 'string' ? value : '';
}

/**
 * REVIEW-AI-01.002 priority:
 * live editor text > current-period draft cache > saved review > freshly generated template.
 *
 * A present-but-empty live editor value stays empty (intentional clear never sends an older
 * saved draft); a blank preview draft cache is skipped in favor of saved/generated content.
 */
export function resolveReviewHandoffContent(
  input: ReviewHandoffContentInput
): ReviewHandoffContentResult {
  let source: ReviewHandoffSource | null = null;
  let text = '';

  if (hasOwnText(input.liveEditorText)) {
    source = 'live-editor';
    text = input.liveEditorText;
  } else if (pickNonEmpty(input.draftCache).trim()) {
    source = 'draft-cache';
    text = pickNonEmpty(input.draftCache);
  } else if (pickNonEmpty(input.savedMarkdown).trim()) {
    source = 'saved';
    text = pickNonEmpty(input.savedMarkdown);
  } else if (pickNonEmpty(input.generatedMarkdown).trim()) {
    source = 'generated';
    text = pickNonEmpty(input.generatedMarkdown);
  }

  if (!source || !text.trim()) {
    return { ok: false, reason: 'empty', message: EMPTY_REVIEW_MESSAGE };
  }

  const excerpt = text.slice(0, REVIEW_HANDOFF_EXCERPT_LIMIT);
  return {
    ok: true,
    source,
    text,
    excerpt,
    truncated: text.length > REVIEW_HANDOFF_EXCERPT_LIMIT,
  };
}

export function buildReviewAiHandoff(input: ReviewAiHandoffInput): ReviewAiHandoffResult {
  const content = resolveReviewHandoffContent(input);
  if (!content.ok) return content;

  const periodTitle = input.mode === 'week' ? '每周复盘' : '每月分析';
  const periodLabel =
    input.periodLabel?.trim() || `${input.startYmd} ~ ${input.endYmd}`;
  const payload: ReviewHandoffPayload = {
    kind: 'review',
    periodKey: input.periodKey,
    periodTitle,
    periodLabel,
    startYmd: input.startYmd,
    endYmd: input.endYmd,
    source: content.source,
    excerpt: content.excerpt,
    truncated: content.truncated,
  };
  const prompt = [
    '请基于下面这份复盘草稿，帮我提炼本周期重点、风险与下一步行动；如需改动工作台数据，请先给出建议并征得我确认。',
    '',
    `复盘周期：${periodTitle}（${periodLabel}）`,
    `起止日期：${input.startYmd} 至 ${input.endYmd}`,
    `内容来源：${REVIEW_HANDOFF_SOURCE_LABELS[content.source]}`,
    `复盘正文摘录（最多 ${REVIEW_HANDOFF_EXCERPT_LIMIT} 字）：`,
    content.excerpt,
  ].join('\n');

  return {
    ok: true,
    source: content.source,
    excerpt: content.excerpt,
    truncated: content.truncated,
    payload,
    prompt,
  };
}

export function resolveReviewAiAvailability(
  input: ReviewAiAvailabilityInput
): ReviewAiAvailabilityResult {
  if (input.chatAllowed === false) {
    return {
      available: false,
      reason: 'chat-disabled',
      message: '当前账号未开启助手对话权限，无法交给 AI；复盘草稿已保留，未发送。',
    };
  }
  if (!input.channelOnline) {
    return {
      available: false,
      reason: 'offline',
      message: '助手离线或暂不可用，未能交给 AI；复盘草稿已保留，未发送。',
    };
  }
  return { available: true, reason: null, message: '' };
}

export interface ReviewAiModelsStatus { online?: boolean; canChat?: boolean }

export function resolveReviewModelsAvailability(models: ReviewAiModelsStatus | null, chatAllowed = true): ReviewAiAvailabilityResult {
  if (!models) return { available: false, reason: 'offline', message: '助手离线、状态查询失败或超时，未能交给 AI；复盘草稿已保留，未发送。' };
  return resolveReviewAiAvailability({ chatAllowed: chatAllowed && models.canChat !== false, channelOnline: Boolean(models.online) });
}

export async function probeReviewAiAvailability(
  fetchModels: (signal: AbortSignal) => Promise<ReviewAiModelsStatus>,
  opts?: { chatAllowed?: boolean; timeoutMs?: number; isCurrent?: () => boolean }
): Promise<{ stale: true } | ({ stale: false } & ReviewAiAvailabilityResult)> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(null); }, opts?.timeoutMs ?? 3500); });
  const isCurrent = () => !opts?.isCurrent || opts.isCurrent();
  try {
    const models = await Promise.race([fetchModels(controller.signal), timeout]);
    if (!isCurrent()) return { stale: true };
    return { stale: false, ...resolveReviewModelsAvailability(models, opts?.chatAllowed !== false) };
  } catch {
    if (!isCurrent()) return { stale: true };
    return { stale: false, ...resolveReviewModelsAvailability(null, opts?.chatAllowed !== false) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
