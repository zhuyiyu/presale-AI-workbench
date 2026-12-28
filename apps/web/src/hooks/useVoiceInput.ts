import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceSttPublicView } from '@workbench/shared';
import { transcribeAudio } from '../lib/api';

export type VoiceInputState = 'unconfigured' | 'idle' | 'recording' | 'transcribing' | 'error';
export type VoiceInputMode = 'dictation' | 'capture' | 'agent_chat';

export interface UseVoiceInputOptions {
  voiceStatus: VoiceSttPublicView;
  mode?: VoiceInputMode;
  projectId?: string | null;
  /** Optional external server base URL & Bearer token (used by cloud-thin WidgetView) */
  baseUrl?: string;
  bearerToken?: string;
  onTranscript: (text: string, meta: { rawText: string; corrected: boolean; autoSubmit: boolean }) => void;
  onError?: (message: string) => void;
}

export interface UseVoiceInputReturn {
  state: VoiceInputState;
  seconds: number;
  level: 0 | 1 | 2 | 3 | 4;
  errorMessage: string;
  canRetry: boolean;
  startRecording: () => Promise<void>;
  stopAndTranscribe: () => void;
  cancelRecording: () => void;
  retryTranscribe: () => Promise<void>;
  clearError: () => void;
}

const MAX_RECORD_SECONDS = 120;

// Global singleton lock so at most one microphone recorder is active across the entire app
let activeSessionId: string | null = null;
let activeCancelFn: (() => void) | null = null;
let nextSessionSeq = 1;

export function resetVoiceSingletonForTest(): void {
  if (activeCancelFn) {
    try {
      activeCancelFn();
    } catch {
      // ignore
    }
  }
  activeSessionId = null;
  activeCancelFn = null;
}

/**
 * Pure helper: inserts transcribed text into an existing string at cursor selection
 * without overwriting surrounding content, returning the new string and updated caret index.
 */
export function insertTextAtCursor(
  currentValue: string,
  insertedText: string,
  selectionStart?: number | null,
  selectionEnd?: number | null
): { nextValue: string; nextCaret: number } {
  const cleanInsert = insertedText.trim();
  if (!cleanInsert) {
    const pos = typeof selectionEnd === 'number' ? selectionEnd : currentValue.length;
    return { nextValue: currentValue, nextCaret: pos };
  }
  const len = currentValue.length;
  const start =
    typeof selectionStart === 'number' && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(len, selectionStart))
      : len;
  const end =
    typeof selectionEnd === 'number' && Number.isFinite(selectionEnd)
      ? Math.max(start, Math.min(len, selectionEnd))
      : start;

  const before = currentValue.slice(0, start);
  const after = currentValue.slice(end);
  const needsLeadingSpace =
    before.length > 0 && /[A-Za-z0-9]$/.test(before) && /^[A-Za-z0-9]/.test(cleanInsert);
  const glue = needsLeadingSpace ? ' ' : '';
  const nextValue = `${before}${glue}${cleanInsert}${after}`;
  const nextCaret = before.length + glue.length + cleanInsert.length;
  return { nextValue, nextCaret };
}

export function mapVoiceErrorToFriendlyMessage(err: unknown): string {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return '未获得麦克风权限，请在浏览器地址栏或 Windows 设置 → 隐私和安全性 → 麦克风 中允许本应用';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '未检测到可用的麦克风设备，请检查系统音频输入设置';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风正被其他程序占用，请关闭占用后重试';
  }
  if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('无法连接')) {
    return '网络不可用或服务暂时不可达，已保留录音可稍后重试';
  }
  return msg || '语音转写失败，已保留录音可重试';
}

function pickSupportedRecorderMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  for (const mime of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

export function useVoiceInput(options: UseVoiceInputOptions): UseVoiceInputReturn {
  const { voiceStatus, mode = 'dictation', projectId = null, baseUrl, bearerToken, onTranscript, onError } = options;
  const isAvailable = Boolean(voiceStatus.configured && voiceStatus.enabled);

  const [internalState, setInternalState] = useState<'idle' | 'recording' | 'transcribing' | 'error'>('idle');
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState<0 | 1 | 2 | 3 | 4>(0);
  const [errorMessage, setErrorMessage] = useState('');
  const [lastAudioBlob, setLastAudioBlob] = useState<Blob | null>(null);

  const sessionIdRef = useRef<string>(`voice-${nextSessionSeq++}`);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const meterTimerRef = useRef<number | null>(null);
  const tickTimerRef = useRef<number | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const cancelledRef = useRef(false);
  const mountedRef = useRef(true);

  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const captureAutoSubmitRef = useRef(Boolean(voiceStatus.captureAutoSubmit));
  captureAutoSubmitRef.current = Boolean(voiceStatus.captureAutoSubmit);

  const cleanupMediaResources = useCallback(() => {
    if (meterTimerRef.current !== null) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    if (tickTimerRef.current !== null) {
      window.clearInterval(tickTimerRef.current);
      tickTimerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    recorderRef.current = null;
    if (activeSessionId === sessionIdRef.current) {
      activeSessionId = null;
      activeCancelFn = null;
    }
  }, []);

  const uploadAndTranscribe = useCallback(
    async (blob: Blob) => {
      if (!mountedRef.current) return;
      setInternalState('transcribing');
      setErrorMessage('');
      try {
        const res = await transcribeAudio(blob, {
          mode,
          projectId,
          baseUrl,
          bearerToken,
        });
        if (!mountedRef.current) return;
        setLastAudioBlob(null);
        setInternalState('idle');
        setSeconds(0);
        setLevel(0);
        if (res.text) {
          onTranscriptRef.current(res.text, {
            rawText: res.rawText,
            corrected: res.corrected,
            autoSubmit: mode === 'capture' && captureAutoSubmitRef.current,
          });
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = mapVoiceErrorToFriendlyMessage(err);
        setLastAudioBlob(blob);
        setErrorMessage(msg);
        setInternalState('error');
        onErrorRef.current?.(msg);
      }
    },
    [baseUrl, bearerToken, mode, projectId]
  );

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
    cleanupMediaResources();
    if (mountedRef.current) {
      setInternalState('idle');
      setSeconds(0);
      setLevel(0);
      setErrorMessage('');
    }
  }, [cleanupMediaResources]);

  const stopAndTranscribe = useCallback(() => {
    cancelledRef.current = false;
    const rec = recorderRef.current;
    if (rec && rec.state === 'recording') {
      try {
        rec.stop();
      } catch {
        cleanupMediaResources();
      }
    }
  }, [cleanupMediaResources]);

  const startRecording = useCallback(async () => {
    if (!isAvailable) {
      return;
    }
    if (typeof window === 'undefined' || !window.isSecureContext) {
      const msg = '当前非安全上下文（需 HTTPS 或本机地址），浏览器已禁止访问麦克风';
      setErrorMessage(msg);
      setInternalState('error');
      onErrorRef.current?.(msg);
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      const msg = '当前浏览器或内核不支持麦克风录音';
      setErrorMessage(msg);
      setInternalState('error');
      onErrorRef.current?.(msg);
      return;
    }

    // Singleton guard: safely abort any other active recording before starting
    if (activeSessionId && activeSessionId !== sessionIdRef.current && activeCancelFn) {
      activeCancelFn();
    }

    cancelledRef.current = false;
    chunksRef.current = [];
    setErrorMessage('');
    setSeconds(0);
    setLevel(0);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      const msg = mapVoiceErrorToFriendlyMessage(err);
      setErrorMessage(msg);
      setInternalState('error');
      onErrorRef.current?.(msg);
      return;
    }

    if (!mountedRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    streamRef.current = stream;
    const mimeType = pickSupportedRecorderMime();
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    recorderRef.current = recorder;
    activeSessionId = sessionIdRef.current;
    activeCancelFn = cancelRecording;

    recorder.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) {
        chunksRef.current.push(ev.data);
      }
    };

    recorder.onstop = () => {
      const wasCancelled = cancelledRef.current;
      const recordedChunks = [...chunksRef.current];
      const recMime = recorder.mimeType || mimeType || 'audio/webm';
      cleanupMediaResources();
      if (wasCancelled || !mountedRef.current) return;
      const blob = new Blob(recordedChunks, { type: recMime });
      if (blob.size <= 0) {
        setInternalState('idle');
        return;
      }
      setLastAudioBlob(blob);
      void uploadAndTranscribe(blob);
    };

    // Discrete 4-level audio meter (0..4) updated every 120ms (driven by CSS classes, ZERO inline styles)
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const audioCtx = new AudioCtx();
        audioCtxRef.current = audioCtx;
        const src = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        meterTimerRef.current = window.setInterval(() => {
          if (!mountedRef.current) return;
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i += 1) {
            const centered = (data[i]! - 128) / 128;
            sum += centered * centered;
          }
          const rms = Math.sqrt(sum / data.length);
          const quantized: 0 | 1 | 2 | 3 | 4 =
            rms > 0.16 ? 4 : rms > 0.09 ? 3 : rms > 0.04 ? 2 : rms > 0.015 ? 1 : 0;
          setLevel(quantized);
        }, 120);
      }
    } catch {
      // Audio meter is optional visual feedback; recording still works without it
    }

    const startedAt = Date.now();
    tickTimerRef.current = window.setInterval(() => {
      if (!mountedRef.current) return;
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      setSeconds(elapsed);
      if (elapsed >= MAX_RECORD_SECONDS) {
        stopAndTranscribe();
      }
    }, 500);

    recorder.start(250);
    setInternalState('recording');
  }, [cancelRecording, cleanupMediaResources, isAvailable, stopAndTranscribe, uploadAndTranscribe]);

  const retryTranscribe = useCallback(async () => {
    if (!lastAudioBlob || !isAvailable) return;
    await uploadAndTranscribe(lastAudioBlob);
  }, [isAvailable, lastAudioBlob, uploadAndTranscribe]);

  const clearError = useCallback(() => {
    setErrorMessage('');
    setInternalState('idle');
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelledRef.current = true;
      cleanupMediaResources();
    };
  }, [cleanupMediaResources]);

  const state: VoiceInputState = !isAvailable ? 'unconfigured' : internalState;

  return {
    state,
    seconds,
    level,
    errorMessage,
    canRetry: Boolean(lastAudioBlob),
    startRecording,
    stopAndTranscribe,
    cancelRecording,
    retryTranscribe,
    clearError,
  };
}
