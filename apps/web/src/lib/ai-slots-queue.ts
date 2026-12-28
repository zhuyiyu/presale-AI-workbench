export type AiSlotId = 'chat' | 'news';

export interface AiSlotConfig {
  model: string;
  reasoning: string;
}

export type AiSlotsSnapshot = Record<AiSlotId, AiSlotConfig>;

export interface AiSlotsQueueController {
  readonly version: number;
  getLatest(): Partial<Record<AiSlotId, Partial<AiSlotConfig>>>;
  mergeForSave(
    slot: AiSlotId,
    patch: Partial<AiSlotConfig>,
    basePref: Partial<Record<AiSlotId, Partial<AiSlotConfig>>>,
    fallback: (slot: AiSlotId) => AiSlotConfig
  ): { version: number; next: AiSlotConfig; nextSlots: AiSlotsSnapshot };
  markReset(): { version: number; emptySlots: AiSlotsSnapshot };
  enqueue(op: () => Promise<void>): Promise<void>;
  reconcileAfterReset(opVersion: number): boolean;
  reconcileAfterSave(opVersion: number): boolean;
}

/**
 * Coordinates serialized AI slot updates and resetAll operations with a monotonic
 * version counter so an in-flight resetAll NEVER wipes subsequent model/reasoning
 * selections made before the reset request finishes.
 */
export function createAiSlotsQueueController(): AiSlotsQueueController {
  let version = 0;
  let latest: Partial<Record<AiSlotId, Partial<AiSlotConfig>>> = {};
  let queue: Promise<void> = Promise.resolve();

  return {
    get version() {
      return version;
    },
    getLatest() {
      return latest;
    },
    mergeForSave(slot, patch, basePref, fallback) {
      const latestChat = fallback('chat');
      const latestNews = fallback('news');
      const next: AiSlotConfig = {
        ...(slot === 'chat' ? latestChat : latestNews),
        ...patch,
      };
      const nextSlots: AiSlotsSnapshot = {
        chat: slot === 'chat' ? next : latestChat,
        news: slot === 'news' ? next : latestNews,
      };
      version += 1;
      latest = {
        ...basePref,
        ...latest,
        chat: { ...nextSlots.chat },
        news: { ...nextSlots.news },
      };
      return { version, next, nextSlots };
    },
    markReset() {
      const emptySlots: AiSlotsSnapshot = {
        chat: { model: '', reasoning: '' },
        news: { model: '', reasoning: '' },
      };
      version += 1;
      latest = {
        chat: { model: '', reasoning: '' },
        news: { model: '', reasoning: '' },
      };
      return { version, emptySlots };
    },
    enqueue(op) {
      const next = queue.then(op, op);
      queue = next.catch(() => undefined);
      return next;
    },
    reconcileAfterReset(opVersion) {
      if (version !== opVersion) return false;
      latest = {};
      return true;
    },
    reconcileAfterSave(opVersion) {
      if (version !== opVersion) return false;
      latest = {};
      return true;
    },
  };
}
