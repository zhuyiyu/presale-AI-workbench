import type { AiJobPublicView, ChatToolTraceEntry } from './types';

/** Shared 1.5s -> 3s -> 5s backoff table for SSE reconnect, store SSE, and assistant job recovery. */
export const RECOVERY_DELAYS_MS = [1500, 3000, 5000] as const;
export const INACTIVITY_LOOKUP_MS = 45_000;
export const nextRecoveryDelayMs = (attempt: number): number =>
  RECOVERY_DELAYS_MS[Math.min(attempt, RECOVERY_DELAYS_MS.length - 1)]!;

export type RecoveryConnection = 'connected' | 'connecting' | 'offline';
export type RecoverySource = 'disconnect' | 'foreground' | 'reconnect';
export type RecoveryLookupOutcome = { failed: boolean; reachedTerminal: boolean; hasActiveJob: boolean; stale?: boolean };
export type JobRecoveryController = {
  sync(jobId: string | null, connection: RecoveryConnection): void;
  reconnect(): void; foreground(): void; terminal(): void; touch(): void; reset(): void; dispose(): void;
};
type TimerEntry = { kind: 'retry' | 'inactivity'; handle: unknown; token: object };
type RetryDeadline = { at: number; source: RecoverySource };
type RecoveryTimers = { now: () => number; setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };

export function createJobRecoveryController(options: { lookup: (source: RecoverySource) => Promise<RecoveryLookupOutcome>; timers?: RecoveryTimers }): JobRecoveryController {
  const timers: RecoveryTimers = options.timers ?? {
    now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  let disposed = false, epoch = 0, inFlightEpoch: number | null = null, attempt = 0;
  let jobId: string | null = null, pendingDisconnectSeq: number | null = null;
  let connection: RecoveryConnection = 'connecting';
  let disconnectActive = false, disconnectSeq = 0;
  let inactivityDeadline: number | null = null;
  let retryDeadline: RetryDeadline | null = null;
  let timer: TimerEntry | null = null;
  let runLookup: (source: RecoverySource) => Promise<void>;

  const clearPhysicalTimer = () => {
    if (!timer) return;
    timers.clearTimeout(timer.handle);
    timer = null;
  };
  const scheduleNextTimer = () => {
    clearPhysicalTimer();
    if (disposed || !jobId) return;
    let nextKind: TimerEntry['kind'] | null = null;
    let nextAt = Infinity;
    if (retryDeadline !== null && retryDeadline.at < nextAt) {
      nextKind = 'retry';
      nextAt = retryDeadline.at;
    }
    if (inactivityDeadline !== null && inactivityDeadline < nextAt) {
      nextKind = 'inactivity';
      nextAt = inactivityDeadline;
    }
    if (!nextKind) return;
    const token = {};
    const delay = Math.max(0, nextAt - timers.now());
    const handle = timers.setTimeout(() => {
      if (disposed || timer?.token !== token) return;
      timer = null;
      if (nextKind === 'retry') {
        const source = retryDeadline?.source;
        retryDeadline = null;
        if (inactivityDeadline !== null && inactivityDeadline <= timers.now()) inactivityDeadline = null;
        scheduleNextTimer();
        if (source) void runLookup(source);
      } else {
        inactivityDeadline = null;
        scheduleNextTimer();
        if (jobId) void runLookup('foreground');
      }
    }, delay);
    timer = { kind: nextKind, handle, token };
  };
  const clearDeadlines = (kind?: TimerEntry['kind']) => {
    if (!kind || kind === 'retry') retryDeadline = null;
    if (!kind || kind === 'inactivity') inactivityDeadline = null;
    scheduleNextTimer();
  };
  const resetDisconnect = () => { disconnectActive = false; disconnectSeq += 1; pendingDisconnectSeq = null; };

  runLookup = async (source) => {
    if (disposed) return;
    if (inFlightEpoch === epoch) { if (source === 'disconnect') pendingDisconnectSeq = disconnectSeq; return; }
    const lookupEpoch = epoch;
    inFlightEpoch = lookupEpoch;
    const lookupDisconnectSeq = disconnectSeq;
    let outcome: RecoveryLookupOutcome;
    try { outcome = await options.lookup(source); } catch { outcome = { failed: true, reachedTerminal: false, hasActiveJob: jobId !== null }; }
    if (inFlightEpoch === lookupEpoch) inFlightEpoch = null;
    if (disposed || lookupEpoch !== epoch || outcome.stale) return;
    if (!outcome.failed && (outcome.reachedTerminal || connection === 'connected')) attempt = 0;
    if (outcome.reachedTerminal || !outcome.hasActiveJob) { clearDeadlines(); return; }
    const pendingSeq = pendingDisconnectSeq; pendingDisconnectSeq = null;
    const disconnected = connection === 'offline' || connection === 'connecting';
    if (pendingSeq !== null && pendingSeq === disconnectSeq && disconnected) { attempt = 0; clearDeadlines('retry'); void runLookup('disconnect'); return; }
    const periodStillCurrent = lookupDisconnectSeq === disconnectSeq;
    const shouldContinueBackoff =
      jobId !== null && (disconnected ? periodStillCurrent : source !== 'disconnect' && outcome.failed);
    if (shouldContinueBackoff) {
      retryDeadline = { at: timers.now() + nextRecoveryDelayMs(attempt), source };
      attempt = Math.min(attempt + 1, RECOVERY_DELAYS_MS.length - 1);
    }
    scheduleNextTimer();
  };

  const sync = (nextJobId: string | null, nextConnection: RecoveryConnection) => {
    if (disposed) return;
    if (nextJobId !== jobId) {
      epoch += 1;
      jobId = nextJobId;
      attempt = 0;
      inactivityDeadline = nextJobId ? timers.now() + INACTIVITY_LOOKUP_MS : null;
      retryDeadline = null;
      resetDisconnect();
      scheduleNextTimer();
    }
    connection = nextConnection;
    if (!jobId) { resetDisconnect(); clearDeadlines(); return; }
    if (connection === 'connected') { resetDisconnect(); clearDeadlines('retry'); return; }
    if (!disconnectActive) { disconnectActive = true; disconnectSeq += 1; void runLookup('disconnect'); }
  };

  return {
    sync,
    reconnect() { if (disposed) return; connection = 'connected'; resetDisconnect(); clearDeadlines('retry'); attempt = 0; void runLookup('reconnect'); },
    foreground() { if (disposed) return; attempt = 0; void runLookup('foreground'); },
    terminal() { clearDeadlines(); attempt = 0; },
    touch() { if (disposed || !jobId) return; inactivityDeadline = timers.now() + INACTIVITY_LOOKUP_MS; scheduleNextTimer(); },
    reset() { epoch += 1; jobId = null; attempt = 0; resetDisconnect(); clearDeadlines(); },
    dispose() { disposed = true; epoch += 1; resetDisconnect(); clearDeadlines(); },
  };
}

export const shouldApplyHistoryLoad = (active: boolean, requestSeqAtStart: number, requestSeq: number, historySeqAtStart: number, historySeq: number): boolean =>
  active && requestSeqAtStart === requestSeq && historySeqAtStart === historySeq;
export const shouldBufferEarlyTerminal = (submittingScope: string | null, eventScope: string, currentScope: string): boolean =>
  submittingScope === eventScope && eventScope === currentScope;
export const shouldSubscribeAiJobRecovery = (userId: string | null | undefined, chatEnabled: boolean): boolean =>
  Boolean(userId && chatEnabled);
export type TerminalJobEventKind = 'done' | 'failed' | 'cancelled';
export function classifyTerminalJobEvent(type: string): TerminalJobEventKind | null {
  if (type === 'ai.job_done' || type === 'ai.job.completed') return 'done';
  if (type === 'ai.job_failed' || type === 'ai.job.failed') return 'failed';
  if (type === 'ai.job_cancelled' || type === 'ai.job.cancelled') return 'cancelled';
  return null;
}
export function normalizeJobDoneResult(data: Record<string, unknown>): NonNullable<AiJobPublicView['result']> {
  return {
    reply: typeof data.reply === 'string' ? data.reply : '',
    createdAt: typeof data.createdAt === 'string' ? data.createdAt : undefined,
    roundId: typeof data.roundId === 'string' ? data.roundId : undefined,
    messageId: typeof data.messageId === 'number' ? data.messageId : undefined,
    suggestions: Array.isArray(data.suggestions) ? (data.suggestions as Array<{ id?: string }>) : [],
    appliedReceipts: Array.isArray(data.appliedReceipts) ? (data.appliedReceipts as Array<{ batchId?: string; actionName: string; summaryZh: string }>) : [],
    toolTrace: Array.isArray(data.toolTrace) ? (data.toolTrace as ChatToolTraceEntry[]) : [],
    skippedCount: typeof data.skippedCount === 'number' ? data.skippedCount : 0,
    suggestionNotice: typeof data.suggestionNotice === 'string' ? data.suggestionNotice : undefined,
  };
}
export type CancelFailureAction = 'done' | 'failed' | 'cancelled' | 'keep';
export function resolveCancelFailureAction(status: string, hasResult: boolean): CancelFailureAction {
  return status === 'completed' && hasResult ? 'done' : status === 'failed' || status === 'cancelled' ? status : 'keep';
}
