export interface BoundedIdSet {
  mark(id: string): void;
  has(id: string): boolean;
  readonly size: number;
}

export function createBoundedIdSet(maxSize = 100): BoundedIdSet {
  const set = new Set<string>();
  return {
    mark(id: string) {
      if (!id) return;
      if (set.has(id)) set.delete(id);
      set.add(id);
      while (set.size > maxSize) {
        const oldest = set.values().next().value;
        if (oldest === undefined) break;
        set.delete(oldest);
      }
    },
    has(id: string) {
      return set.has(id);
    },
    get size() {
      return set.size;
    },
  };
}

export interface AssistantRoundSource {
  via?: unknown;
  roundId?: unknown;
  scopeId?: unknown;
  scopeProjectId?: unknown;
  legacyV2?: unknown;
  legacyIndex?: unknown;
  invalidReasonZh?: unknown;
  [key: string]: unknown;
}

export interface AssistantRoundItem {
  id: string;
  createdAt?: string;
  created_at?: string;
  source?: AssistantRoundSource | null;
}

export interface AssistantRoundMessage {
  id: number;
  role: string;
  createdAt?: string;
  scopeId?: string;
}

export interface AssistantFocusRound {
  via: 'top3_fill' | 'smart_schedule';
  roundId?: string | null;
  ids?: string[];
}

export interface AssistantChatRound {
  messageId: number;
  ids: string[];
  roundId?: string;
}

export interface SelectRoundSuggestionsInput<T extends AssistantRoundItem> {
  inbox: T[];
  messages: AssistantRoundMessage[];
  effectiveScopeId: string;
  focus: AssistantFocusRound | null;
  round: AssistantChatRound | null;
  isBusy: boolean;
  isInvalid: (item: T) => boolean;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string' || !raw.trim()) return Number.NaN;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function itemTimestampMs(item: AssistantRoundItem): number {
  return parseTimestampMs(item.createdAt ?? item.created_at);
}

function normalizeRoundId(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function sourceValidForScope<T extends AssistantRoundItem>(
  item: T | undefined,
  effectiveScopeId: string,
  isInvalid: (item: T) => boolean
): AssistantRoundSource | null {
  const src = item?.source;
  if (!item || !src || isInvalid(item) || src.legacyV2 || src.legacyIndex != null) return null;
  if (src.scopeId != null && src.scopeId !== effectiveScopeId) return null;
  if (src.scopeProjectId != null && `project:${src.scopeProjectId}` !== effectiveScopeId) {
    return null;
  }
  return src;
}

function matchesFocusRound(item: AssistantRoundItem, focus: AssistantFocusRound): boolean {
  const src = item.source;
  if (!src) return false;
  if (focus.roundId && typeof src.roundId === 'string' && src.roundId === focus.roundId) {
    return true;
  }
  if (focus.ids && focus.ids.includes(item.id)) return true;
  if (!focus.roundId && src.via === focus.via) return true;
  return false;
}

/**
 * Selects the single suggestion round displayed in the pinned "本轮建议" section.
 * Strictly avoids mixing multiple rounds or resurrecting older top3_fill/smart_schedule
 * rounds while sending or after a newer ai_chat assistant message (even with 0 suggestions).
 */
export function selectRoundSuggestions<T extends AssistantRoundItem>(
  input: SelectRoundSuggestionsInput<T>
): T[] {
  const { inbox, messages, effectiveScopeId, focus, round, isBusy, isInvalid } = input;
  const out: T[] = [];
  const seen = new Set<string>();

  if (focus) {
    for (const item of inbox) {
      const src = sourceValidForScope(item, effectiveScopeId, isInvalid);
      if (!src || !matchesFocusRound(item, focus)) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }

  if (isBusy) {
    return out;
  }

  const activeChatRound =
    round && messages.at(-1)?.id === round.messageId ? round : null;

  if (activeChatRound) {
    for (const id of activeChatRound.ids) {
      const item = inbox.find((i) => i.id === id);
      const src = sourceValidForScope(item, effectiveScopeId, isInvalid);
      if (!item || !src) continue;
      if (
        src.via !== 'ai_chat' ||
        (activeChatRound.roundId && src.roundId !== activeChatRound.roundId)
      ) {
        continue;
      }
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }

  // Reload / idle recovery: compare latest assistant chat message timestamp against
  // the single newest valid ai_chat round and single newest valid standalone round.
  let latestAssistantMs = Number.NaN;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'assistant') {
      latestAssistantMs = parseTimestampMs(m.createdAt);
      break;
    }
  }

  let newestChatItem: { item: T; roundId: string | null; ts: number } | null = null;
  let newestStandaloneItem: {
    item: T;
    via: 'top3_fill' | 'smart_schedule';
    roundId: string | null;
    ts: number;
  } | null = null;

  for (const item of inbox) {
    const src = sourceValidForScope(item, effectiveScopeId, isInvalid);
    if (!src) continue;
    const ts = itemTimestampMs(item);
    if (src.via === 'ai_chat') {
      if (!newestChatItem) {
        newestChatItem = { item, roundId: normalizeRoundId(src.roundId), ts };
      } else if (Number.isFinite(ts) && (!Number.isFinite(newestChatItem.ts) || ts > newestChatItem.ts)) {
        newestChatItem = { item, roundId: normalizeRoundId(src.roundId), ts };
      }
    } else if (
      effectiveScopeId === 'global' &&
      (src.via === 'top3_fill' || src.via === 'smart_schedule')
    ) {
      if (!newestStandaloneItem) {
        newestStandaloneItem = {
          item,
          via: src.via,
          roundId: normalizeRoundId(src.roundId),
          ts,
        };
      } else if (
        Number.isFinite(ts) &&
        (!Number.isFinite(newestStandaloneItem.ts) || ts > newestStandaloneItem.ts)
      ) {
        newestStandaloneItem = {
          item,
          via: src.via,
          roundId: normalizeRoundId(src.roundId),
          ts,
        };
      }
    }
  }

  const standaloneIsNewerThanAssistant = (standaloneTs: number): boolean => {
    if (!Number.isFinite(latestAssistantMs)) return true;
    if (!Number.isFinite(standaloneTs)) return false;
    return standaloneTs > latestAssistantMs;
  };

  const pickChat = (): T[] => {
    if (!newestChatItem) return out;
    const targetRoundId = newestChatItem.roundId;
    for (const item of inbox) {
      const src = sourceValidForScope(item, effectiveScopeId, isInvalid);
      if (!src || src.via !== 'ai_chat') continue;
      const rid = normalizeRoundId(src.roundId);
      if (targetRoundId) {
        if (rid !== targetRoundId) continue;
      } else if (item.id !== newestChatItem.item.id) {
        continue;
      }
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  };

  const pickStandalone = (): T[] => {
    if (!newestStandaloneItem) return out;
    const { via, roundId } = newestStandaloneItem;
    for (const item of inbox) {
      const src = sourceValidForScope(item, effectiveScopeId, isInvalid);
      if (!src || src.via !== via) continue;
      if (normalizeRoundId(src.roundId) !== roundId) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  };

  // If the latest pending event is a standalone top3_fill/smart_schedule round strictly newer
  // than the latest ai_chat assistant message (and newer than any pending ai_chat round), focus it.
  if (
    newestStandaloneItem &&
    standaloneIsNewerThanAssistant(newestStandaloneItem.ts) &&
    (!newestChatItem ||
      (Number.isFinite(newestStandaloneItem.ts) &&
        (!Number.isFinite(newestChatItem.ts) || newestStandaloneItem.ts > newestChatItem.ts)))
  ) {
    return pickStandalone();
  }

  // Otherwise, if a pending ai_chat round exists and is at least as new as the latest assistant message
  // (or there is no assistant message timestamp to contradict it), recover that single ai_chat round.
  if (newestChatItem) {
    const chatMatchesLatestAssistant =
      !Number.isFinite(latestAssistantMs) ||
      !Number.isFinite(newestChatItem.ts) ||
      newestChatItem.ts >= latestAssistantMs - 1000;
    if (chatMatchesLatestAssistant) {
      return pickChat();
    }
  }

  // Latest assistant reply was newer than all pending suggestions (e.g., replied with 0 suggestions):
  // do NOT resurrect older top3_fill / smart_schedule / ai_chat rounds.
  return out;
}

export function resolvePost202JobAction(
  settledJobs: BoundedIdSet,
  jobId: string
): 'already_settled' | 'adopt' {
  return settledJobs.has(jobId) ? 'already_settled' : 'adopt';
}
