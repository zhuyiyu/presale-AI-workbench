/**
 * Zero-dependency authenticated streaming SSE client.
 *
 * - Single-flight recursive reconnect backoff: 1.5s -> 3s -> 5s (capped at 5s)
 * - Silence watchdog: server sends 25s ping; >55s without any byte/chunk triggers rebuild
 * - Clears all timers cleanly on reconnect, terminal close, or unmount
 */

import { nextRecoveryDelayMs, RECOVERY_DELAYS_MS } from './assistant-job-recovery';

export type SseParsedEvent = {
  event: string;
  data: string;
  id?: string;
};

export const SSE_RECONNECT_DELAYS_MS = RECOVERY_DELAYS_MS;
export const SSE_SILENCE_TIMEOUT_MS = 55_000;

/**
 * Normalizes CRLF/CR line endings, splits complete SSE blocks separated by a
 * blank line (`\n\n`), parses `event:` / `data:` / `id:` fields, ignores `:`
 * comment lines, and returns any incomplete tail for the next chunk.
 */
export function parseSseBuffer(
  buffer: string,
  onEvent: (ev: SseParsedEvent) => void
): string {
  const normalized = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let start = 0;
  let blockEnd = normalized.indexOf('\n\n');
  while (blockEnd !== -1) {
    const block = normalized.slice(start, blockEnd);
    start = blockEnd + 2;
    blockEnd = normalized.indexOf('\n\n', start);
    if (!block.trim()) continue;

    let eventName = 'message';
    let id: string | undefined;
    const dataLines: string[] = [];
    let hasData = false;

    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'event') {
        if (value) eventName = value;
      } else if (field === 'data') {
        hasData = true;
        dataLines.push(value);
      } else if (field === 'id') {
        id = value;
      }
    }

    if (hasData) {
      const parsed: SseParsedEvent = {
        event: eventName,
        data: dataLines.join('\n'),
      };
      if (id !== undefined) parsed.id = id;
      onEvent(parsed);
    }
  }
  return normalized.slice(start);
}

export type SseClientStatus = 'connecting' | 'connected' | 'offline';

export interface AuthSseClientOptions {
  url: string;
  getHeaders?: () => Record<string, string>;
  credentials?: RequestCredentials;
  onEvent: (ev: SseParsedEvent) => void;
  onStatusChange?: (status: SseClientStatus) => void;
  onReconnect?: () => void;
  onAuthError?: (status: 401 | 403) => void;
  baseDelayMs?: number;
  maxDelayMs?: number;
  silenceTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function createAuthSseClient(options: AuthSseClientOptions): { close: () => void } {
  const fetchImpl = options.fetchImpl ?? fetch;
  const silenceTimeoutMs = options.silenceTimeoutMs ?? SSE_SILENCE_TIMEOUT_MS;

  let closed = false;
  let attempt = 0;
  let hasConnectedOnce = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;

  const setStatus = (status: SseClientStatus) => {
    if (!closed) options.onStatusChange?.(status);
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearSilenceTimer = () => {
    if (silenceTimer !== null) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  };

  const nextDelayMs = (): number => {
    if (options.baseDelayMs !== undefined) {
      const maxDelay = options.maxDelayMs ?? 5000;
      return Math.min(maxDelay, options.baseDelayMs * 2 ** attempt);
    }
    return nextRecoveryDelayMs(attempt);
  };

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null) return;
    const delay = nextDelayMs();
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
  };

  const armSilenceWatchdog = (currentController: AbortController) => {
    clearSilenceTimer();
    silenceTimer = setTimeout(() => {
      silenceTimer = null;
      if (closed || controller !== currentController) return;
      try {
        currentController.abort();
      } catch {
        // ignore abort race
      }
    }, silenceTimeoutMs);
  };

  const connect = async (): Promise<void> => {
    if (closed) return;
    clearRetryTimer();
    clearSilenceTimer();
    const currentController = new AbortController();
    controller = currentController;
    setStatus('connecting');

    try {
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        ...(options.getHeaders?.() ?? {}),
      };
      const res = await fetchImpl(options.url, {
        method: 'GET',
        headers,
        credentials: options.credentials ?? 'same-origin',
        signal: currentController.signal,
        cache: 'no-store',
      });

      if (closed || controller !== currentController) return;
      if (res.status === 401 || res.status === 403) {
        closed = true;
        clearRetryTimer();
        clearSilenceTimer();
        setStatus('offline');
        options.onAuthError?.(res.status);
        return;
      }
      if (!res.ok || !res.body) {
        setStatus('offline');
        scheduleReconnect();
        return;
      }

      const isReconnect = hasConnectedOnce;
      hasConnectedOnce = true;
      attempt = 0;
      clearRetryTimer();
      setStatus('connected');
      if (isReconnect) {
        options.onReconnect?.();
      }
      armSilenceWatchdog(currentController);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!closed && controller === currentController) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          armSilenceWatchdog(currentController);
          buffer += decoder.decode(value, { stream: true });
          buffer = parseSseBuffer(buffer, options.onEvent);
        }
      }

      clearSilenceTimer();
      if (!closed && controller === currentController) {
        const tail = decoder.decode();
        if (tail) buffer += tail;
        try {
          await reader.cancel();
        } catch {
          // stream already closed
        }
        setStatus('offline');
        scheduleReconnect();
      }
    } catch {
      clearSilenceTimer();
      if (closed || controller !== currentController) return;
      setStatus('offline');
      scheduleReconnect();
    } finally {
      clearSilenceTimer();
      if (controller === currentController) controller = null;
    }
  };

  void connect();

  return {
    close() {
      if (closed) return;
      closed = true;
      clearRetryTimer();
      clearSilenceTimer();
      try {
        controller?.abort();
      } catch {
        // ignore abort race
      }
      controller = null;
    },
  };
}
