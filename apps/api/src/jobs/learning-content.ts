import { randomUUID } from 'node:crypto';

// Pure learning-content validation/merge helpers for Daily Learning generation.
// No database, timer or model client lives here; scheduler wiring is owned by Q4.

export interface StrictLearningQuizQuestion {
  question: string; prompt: string; options: string[]; answerIndex: number; answer: number; explanation: string; hint?: string;
}
export interface StrictLearningCard {
  id: string; title: string; summary: string; body: string; content: string;
  explore: string; source: string; createdAt: string; quiz: StrictLearningQuizQuestion[];
  [key: string]: unknown;
}
export interface ParseStrictLearningCardOptions {
  ymd?: string; explore?: string; index?: number; createdAt?: string; id?: string;
}
export type ParseStrictLearningCardResult =
  | { ok: true; card: StrictLearningCard }
  | { ok: false; reason: string; details: string[] };
export type LearningDayStatusKind = 'ready' | 'generating' | 'partial';
export interface LearningDayStatus {
  status: LearningDayStatusKind; ready: boolean; validCount: number; totalCount: number;
  targetCount: number; missing: number; missingCount: number; remaining: number;
  remainingCount: number; invalidCount: number;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function cleanText(value: unknown, max = 12000): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, Math.max(0, max - 1))}…`;
}
function readableBodyOf(card: Record<string, unknown>): string {
  for (const key of ['body', 'content', 'text', 'markdown']) {
    const value = card[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (Array.isArray(card.paragraphs)) {
    const paragraphs = card.paragraphs
      .map((p) => (typeof p === 'string' ? p.trim() : isRecord(p) && typeof p.text === 'string' ? p.text.trim() : ''))
      .filter(Boolean);
    if (paragraphs.length > 0) return paragraphs.join('\n\n');
  }
  return '';
}
function questionStemOf(question: Record<string, unknown>): string {
  for (const key of ['question', 'prompt', 'q', 'stem']) {
    const value = cleanText(question[key], 2000);
    if (value) return value;
  }
  return '';
}
type QuizValidation = { ok: true; quiz: StrictLearningQuizQuestion[] } | { ok: false; details: string[] };
function validateStrictQuiz(rawQuiz: unknown): QuizValidation {
  if (!Array.isArray(rawQuiz)) return { ok: false, details: ['quiz 必须是数组'] };
  if (rawQuiz.length !== 3) {
    return { ok: false, details: [`quiz 必须恰好 3 道题（当前 ${rawQuiz.length} 道）`] };
  }
  const quiz: StrictLearningQuizQuestion[] = [];
  for (let idx = 0; idx < rawQuiz.length; idx += 1) {
    const raw = rawQuiz[idx];
    if (!isRecord(raw)) return { ok: false, details: [`第 ${idx + 1} 题不是对象`] };
    const question = questionStemOf(raw);
    if (!question) return { ok: false, details: [`第 ${idx + 1} 题缺少非空题干`] };
    if (!Array.isArray(raw.options) || raw.options.length < 2) {
      return { ok: false, details: [`第 ${idx + 1} 题至少需要 2 个选项`] };
    }
    const options: string[] = [];
    for (let optIdx = 0; optIdx < raw.options.length; optIdx += 1) {
      const option = typeof raw.options[optIdx] === 'string' ? raw.options[optIdx].trim() : '';
      if (!option) return { ok: false, details: [`第 ${idx + 1} 题第 ${optIdx + 1} 个选项为空`] };
      options.push(option);
    }
    if (new Set(options.map((opt) => opt.trim().toLowerCase())).size !== options.length) {
      return { ok: false, details: [`第 ${idx + 1} 题选项去空白后存在重复`] };
    }
    const hasAnswerIndex = Object.prototype.hasOwnProperty.call(raw, 'answerIndex');
    const answerIndex = hasAnswerIndex ? raw.answerIndex : raw.answer;
    if (typeof answerIndex !== 'number' || !Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= options.length) {
      return { ok: false, details: [`第 ${idx + 1} 题 answerIndex 必须是 0..${options.length - 1} 的整数`] };
    }
    const explanation = cleanText(raw.explanation, 4000);
    if (!explanation) return { ok: false, details: [`第 ${idx + 1} 题缺少非空解析 explanation`] };
    const hint = cleanText(raw.hint, 2000);
    quiz.push({
      question,
      prompt: question,
      options,
      answerIndex,
      answer: answerIndex,
      explanation,
      ...(hint ? { hint } : {}),
    });
  }
  return { ok: true, quiz };
}

function parseFailure(reason: string, details: string[]): ParseStrictLearningCardResult {
  return { ok: false, reason, details };
}
export function parseStrictLearningCardReply(
  rawReply: unknown,
  options: ParseStrictLearningCardOptions = {}
): ParseStrictLearningCardResult {
  if (typeof rawReply !== 'string' || !rawReply.trim()) {
    return parseFailure('empty_reply', ['模型回复为空']);
  }
  const trimmed = rawReply.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const payloadText = (fenced ? fenced[1]! : trimmed).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText) as unknown;
  } catch {
    return parseFailure('invalid_json', ['回复不是有效的纯 JSON 或 fenced JSON 对象']);
  }

  let obj: Record<string, unknown> | null = null;
  if (Array.isArray(parsed)) {
    obj = parsed.find(isRecord) ?? null;
  } else if (isRecord(parsed)) {
    obj = parsed;
    for (const key of ['article', 'card', 'data', 'result']) {
      if (isRecord(parsed[key])) {
        obj = parsed[key];
        break;
      }
    }
    if (obj === parsed) {
      for (const key of ['articles', 'items', 'cards']) {
        const list = parsed[key];
        if (Array.isArray(list)) {
          const first = list.find(isRecord);
          if (first) {
            obj = first;
            break;
          }
        }
      }
    }
  }
  if (!obj) return parseFailure('invalid_card_shape', ['回复不是学习卡片 JSON 对象']);
  const title = cleanText(obj.title ?? obj.name ?? obj.headline, 120);
  if (!title) return parseFailure('missing_title', ['缺少非空可读标题 title']);
  const rawBody = readableBodyOf(obj);
  if (!rawBody) return parseFailure('missing_body', ['缺少非空正文 body 或 paragraphs']);
  const body = cleanText(rawBody, 8000);
  const source = cleanText(obj.source ?? obj.origin, 120);
  if (!source) return parseFailure('missing_source', ['缺少非空明确来源 source']);
  const rawQuiz = obj.quiz !== undefined ? obj.quiz : obj.questions;
  const quizResult = validateStrictQuiz(rawQuiz);
  if (!quizResult.ok) return parseFailure('invalid_quiz', quizResult.details);
  const summary =
    cleanText(obj.summary ?? obj.excerpt ?? obj.abstract, 400) ||
    cleanText(body.replace(/\s+/g, ' ').trim(), 140);
  const explore = cleanText(obj.explore ?? obj.mode, 40) || cleanText(options.explore, 40);
  const ymd = cleanText(options.ymd, 20) || cleanText(obj.day, 20) || 'day';
  const index = typeof options.index === 'number' && Number.isInteger(options.index) ? options.index : 0;
  const id =
    cleanText(obj.id, 120) ||
    cleanText(options.id, 120) ||
    `card_${ymd}_${index}_${randomUUID().slice(0, 8)}`;
  const createdAt =
    cleanText(obj.createdAt, 40) || cleanText(options.createdAt, 40) || new Date().toISOString();
  const rest: Record<string, unknown> = { ...obj };
  delete rest.questions;
  return {
    ok: true,
    card: {
      ...rest,
      id,
      title,
      summary,
      body,
      content: body,
      explore,
      source,
      createdAt,
      quiz: quizResult.quiz,
    },
  };
}
export function isStrictCardValid(card: unknown): card is StrictLearningCard {
  if (!isRecord(card)) return false;
  if (!cleanText(card.title ?? card.name ?? card.headline, 120)) return false;
  if (!readableBodyOf(card)) return false;
  if (!cleanText(card.source ?? card.origin, 120)) return false;
  const rawQuiz = card.quiz !== undefined ? card.quiz : card.questions;
  return validateStrictQuiz(rawQuiz).ok;
}
export function isLegacyReadableCard(card: unknown): card is Record<string, unknown> {
  if (!isRecord(card)) return false;
  return Boolean(
    cleanText(card.title ?? card.name ?? card.headline, 120) ||
      readableBodyOf(card) ||
      cleanText(card.summary, 400)
  );
}
export function computeLearningDayStatus(
  cards: readonly unknown[] | null | undefined,
  targetCount = 4
): LearningDayStatus {
  const list = Array.isArray(cards) ? cards : [];
  const target = Number.isInteger(targetCount) && targetCount > 0 ? targetCount : 4;
  const validCount = list.filter((card) => isStrictCardValid(card)).length;
  const totalCount = list.length;
  const missingCount = Math.max(0, target - validCount);
  const status: LearningDayStatusKind =
    validCount >= target ? 'ready' : validCount === 0 ? 'generating' : 'partial';
  return {
    status,
    ready: status === 'ready',
    validCount,
    totalCount,
    targetCount: target,
    missing: missingCount,
    missingCount,
    remaining: missingCount,
    remainingCount: missingCount,
    invalidCount: Math.max(0, totalCount - validCount),
  };
}
export function mergeGeneratedCards(
  existingCards: readonly unknown[] | null | undefined = [],
  newCards: readonly unknown[] | null | undefined = [],
  targetCount = 4
): Array<Record<string, unknown>> {
  const target = Number.isInteger(targetCount) && targetCount > 0 ? targetCount : 4;
  const kept: Array<Record<string, unknown>> = [];
  const seenIds = new Set<string>();
  const pushUnique = (raw: unknown, strictOnly = false): boolean => {
    if (!isRecord(raw)) return false;
    const strict = isStrictCardValid(raw);
    if (strictOnly ? !strict : !strict && !isLegacyReadableCard(raw)) return false;
    const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (rawId) {
      if (seenIds.has(rawId)) return false;
      seenIds.add(rawId);
      kept.push(rawId === raw.id ? raw : { ...raw, id: rawId });
      return true;
    }
    let suffix = kept.length + 1;
    let generatedId = `card_${suffix}`;
    while (seenIds.has(generatedId)) {
      suffix += 1;
      generatedId = `card_${suffix}`;
    }
    seenIds.add(generatedId);
    kept.push({ ...raw, id: generatedId });
    return true;
  };
  for (const card of Array.isArray(existingCards) ? existingCards : []) pushUnique(card);
  let validCount = kept.filter((card) => isStrictCardValid(card)).length;
  if (validCount < target) {
    for (const card of Array.isArray(newCards) ? newCards : []) {
      if (validCount >= target) break;
      if (pushUnique(card, true)) validCount += 1;
    }
  }
  return kept;
}
const HARD_RATINGS = new Set(['偏难', '吃力']);
const MEDIUM_RATINGS = new Set(['适中', '合适']);
const EASY_RATINGS = new Set(['轻松']);
export function buildDifficultyFeedbackPrompt(
  recentRatings: readonly (string | { rating?: unknown } | null | undefined)[] | null | undefined = []
): string {
  const counts = { hard: 0, medium: 0, easy: 0 };
  for (const entry of Array.isArray(recentRatings) ? recentRatings : []) {
    const raw =
      typeof entry === 'string' ? entry : isRecord(entry) && typeof entry.rating === 'string' ? entry.rating : '';
    const rating = raw.trim();
    if (HARD_RATINGS.has(rating)) counts.hard += 1;
    else if (MEDIUM_RATINGS.has(rating)) counts.medium += 1;
    else if (EASY_RATINGS.has(rating)) counts.easy += 1;
  }
  const total = counts.hard + counts.medium + counts.easy;
  if (total === 0) return '近期暂无学习难度评级，默认保持当前难度稳定，兼顾概念解释与实际应用。';
  const summary = `近期学习难度反馈（共 ${total} 次）：偏难 ${counts.hard} 次、适中 ${counts.medium} 次、轻松 ${counts.easy} 次。`;
  if (counts.hard > counts.easy && counts.hard > counts.medium) {
    return `${summary}整体偏难，下一轮请适当降低难度：多用基础概念、分步解释和贴近工作的例子，避免堆砌术语与过快推进。`;
  }
  if (counts.easy > counts.hard && counts.easy > counts.medium) {
    return `${summary}整体偏轻松（偏易），下一轮请适当提高难度：增加进阶原理、边界条件和综合应用，减少重复性基础说明。`;
  }
  if (counts.medium === total) {
    return `${summary}难度反馈为适中，下一轮请保持当前难度与篇幅，继续提供清晰的概念解释和可执行要点。`;
  }
  return `${summary}难度反馈混合、存在差异，下一轮请保持核心难度稳定，同时为偏难内容补充基础解释，为轻松内容增加进阶思考。`;
}
