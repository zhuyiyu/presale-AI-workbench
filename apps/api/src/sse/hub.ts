export interface SseMutationEvent {
  type: 'mutation';
  actionName: string;
  batchId?: string;
  clientMutationId?: string;
  entityType: string;
  entityId: string;
  projectId?: string | null;
  actorId: string;
  timestamp: string;
  settingKey?: string;
  updatedAt?: string;
}

export interface SsePatrolEvent {
  type: 'patrol.eod_ready' | 'patrol.morning_ready';
  date: string;
  summaryZh: string;
  draftDocId?: string;
  suggestionCount?: number;
  timestamp: string;
}

export interface SseCalendarReminderEvent {
  type: 'calendar.reminder';
  eventId: string;
  title: string;
  startDate: string;
  startTime: string;
  minutesBefore: number;
  location?: string;
  summaryZh: string;
  timestamp: string;
}

export interface SseAiJobProgressEvent {
  type: 'ai.job_progress';
  jobId: string;
  scopeId: string;
  status: 'queued' | 'running';
  stage: string;
  detail: string;
  round: number;
  elapsedMs: number;
  timestamp: string;
}

export interface SseAiJobDoneEvent {
  type: 'ai.job_done';
  jobId: string;
  scopeId: string;
  reply: string;
  createdAt: string;
  roundId: string;
  messageId?: number;
  suggestions: unknown[];
  appliedReceipts: unknown[];
  toolTrace: unknown[];
  skippedCount: number;
  suggestionNotice?: string;
  timestamp: string;
}

export interface SseAiJobFailedEvent {
  type: 'ai.job_failed';
  jobId: string;
  scopeId: string;
  errorCode: string;
  errorMessage: string;
  timestamp: string;
}

export interface SseAiJobCancelledEvent {
  type: 'ai.job_cancelled';
  jobId: string;
  scopeId: string;
  timestamp: string;
}

export interface SseAiChannelStatusEvent {
  type: 'ai.channel_status';
  source: 'local' | 'remote';
  online: boolean;
  reason: string;
  timestamp: string;
}

export type SseEvent =
  | SseMutationEvent
  | SsePatrolEvent
  | SseCalendarReminderEvent
  | SseAiJobProgressEvent
  | SseAiJobDoneEvent
  | SseAiJobFailedEvent
  | SseAiJobCancelledEvent
  | SseAiChannelStatusEvent;

export type SseListener = (event: SseEvent) => void;

/**
 * Backward-compatible subscribe callback type: accepts both legacy
 * SseMutationEvent-only listeners and new SseEvent listeners.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SseSubscribeListener = (event: any) => void;

/**
 * Enriches settings mutations with their explicit settingKey (derived from the canonical
 * `${userId}:${settingKey}` entityId) so all SSE clients can classify AI-setting refreshes
 * without leaking or guessing payload contents.
 */
function normalizeSseBroadcastEvent(event: SseEvent): SseEvent {
  if (event.type !== 'mutation' || event.settingKey !== undefined) return event;
  if (event.actionName !== 'user.settings.update') return event;
  const separator = event.entityId.indexOf(':');
  if (separator <= 0 || separator >= event.entityId.length - 1) return event;
  return {
    ...event,
    settingKey: event.entityId.slice(separator + 1),
    updatedAt: event.updatedAt ?? event.timestamp,
  };
}

/**
 * In-memory SSE fan-out hub with strict per-user audience routing.
 * Events are ONLY delivered to explicitly authorized recipient userIds (owner + shared project members).
 */
export class SseHub {
  private readonly listenersByUser = new Map<string, Set<SseListener>>();
  private readonly streamClosers = new Set<() => void>();
  private closed = false;

  registerStreamCloser(closer: () => void): () => void {
    if (this.closed) {
      try {
        closer();
      } catch {
        // ignore close failures during shutdown
      }
      return () => {};
    }
    this.streamClosers.add(closer);
    return () => {
      this.streamClosers.delete(closer);
    };
  }

  close(): void {
    this.closed = true;
    for (const closer of [...this.streamClosers]) {
      try {
        closer();
      } catch {
        // ignore close failures during shutdown
      }
    }
    this.streamClosers.clear();
    this.listenersByUser.clear();
  }

  subscribe(userId: string, listener: SseSubscribeListener): () => void {
    if (this.closed) return () => {};
    const wrapped = listener as SseListener;
    let bucket = this.listenersByUser.get(userId);
    if (!bucket) {
      bucket = new Set<SseListener>();
      this.listenersByUser.set(userId, bucket);
    }
    bucket.add(wrapped);

    return () => {
      const current = this.listenersByUser.get(userId);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) {
        this.listenersByUser.delete(userId);
      }
    };
  }

  broadcastToUsers(recipientUserIds: Iterable<string>, event: SseEvent): number {
    const normalizedEvent = normalizeSseBroadcastEvent(event);
    const uniqueUsers = new Set(recipientUserIds);
    let delivered = 0;
    for (const userId of uniqueUsers) {
      const bucket = this.listenersByUser.get(userId);
      if (!bucket) continue;
      for (const listener of bucket) {
        try {
          listener(normalizedEvent);
          delivered += 1;
        } catch {
          // Isolate broken listener so other subscribers still receive events
        }
      }
    }
    return delivered;
  }

  subscriberCount(userId?: string): number {
    if (userId) {
      return this.listenersByUser.get(userId)?.size ?? 0;
    }
    let total = 0;
    for (const bucket of this.listenersByUser.values()) {
      total += bucket.size;
    }
    return total;
  }
}
