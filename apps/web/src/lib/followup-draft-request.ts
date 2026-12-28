export interface FollowupDraftPayload {
  ok: boolean;
  draft: string;
  source: 'ai' | 'template';
}

export type FollowupDraftFetcher = (
  taskId: string,
  signal: AbortSignal
) => Promise<FollowupDraftPayload>;

export interface FollowupDraftLoadOptions {
  taskId: string;
  fetchDraft: FollowupDraftFetcher;
  onLoadingChange?: (loading: boolean) => void;
  onSuccess?: (payload: FollowupDraftPayload) => void;
  onError?: (error: unknown) => void;
}

export function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Sequential request controller for FollowupDraftModal.
 *
 * - Each load() aborts the previous in-flight request and supersedes it by sequence number.
 * - Only the newest, non-aborted request may report loading/success/error.
 * - invalidate() (close / unmount / task switch) aborts immediately and blocks late callbacks,
 *   so late responses or failures never call setState or show an error toast.
 */
export class FollowupDraftRequestController {
  private seq = 0;
  private activeAbort: AbortController | null = null;

  async load(options: FollowupDraftLoadOptions): Promise<void> {
    this.abortActiveRequest();
    const seq = ++this.seq;
    const abortController = new AbortController();
    this.activeAbort = abortController;
    const { signal } = abortController;
    const isCurrent = (): boolean => seq === this.seq && !signal.aborted;

    options.onLoadingChange?.(true);

    try {
      const payload = await options.fetchDraft(options.taskId, signal);
      if (!isCurrent()) return;
      options.onSuccess?.(payload);
    } catch (error) {
      if (!isCurrent() || isAbortError(error)) return;
      options.onError?.(error);
    } finally {
      if (isCurrent()) {
        if (this.activeAbort === abortController) {
          this.activeAbort = null;
        }
        options.onLoadingChange?.(false);
      }
    }
  }

  /** Abort & invalidate any in-flight request (used on close, unmount, task switch or regenerate). */
  invalidate(): void {
    this.seq += 1;
    this.abortActiveRequest();
  }

  private abortActiveRequest(): void {
    const current = this.activeAbort;
    this.activeAbort = null;
    if (current && !current.signal.aborted) {
      current.abort();
    }
  }
}
