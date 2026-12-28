import React, { useEffect, useRef, useState } from 'react';
import type { VoiceSttPublicView } from '@workbench/shared';
import {
  insertTextAtCursor,
  useVoiceInput,
  type VoiceInputMode,
} from '../hooks/useVoiceInput';
import { DEFAULT_VOICE_STATUS, useWorkbenchOptional } from '../store/useWorkbenchStore';
import { MicIcon } from './Icons';

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export interface VoiceTriggerProps {
  mode?: VoiceInputMode;
  projectId?: string | null;
  /** Optional explicit voiceStatus override (required in standalone WidgetView outside main store) */
  voiceStatus?: VoiceSttPublicView;
  baseUrl?: string;
  bearerToken?: string;
  onTranscript: (text: string, meta: { rawText: string; corrected: boolean; autoSubmit: boolean }) => void;
  onNavigateSettings?: () => void;
  /** Imperative signal counter: when incremented > 0 and voice is ready, starts recording automatically */
  autoStartSignal?: number;
  /** Called when a recording session actually transitions to recording state (manual click or hotkey auto-start) */
  onRecordingStart?: () => void;
  /** Called when the grey unconfigured voice button is clicked */
  onUnconfiguredClick?: () => void;
  className?: string;
  compact?: boolean;
  ariaLabel?: string;
}

export function VoiceTrigger({
  mode = 'dictation',
  projectId = null,
  voiceStatus: voiceStatusProp,
  baseUrl,
  bearerToken,
  onTranscript,
  onNavigateSettings,
  autoStartSignal = 0,
  onRecordingStart,
  onUnconfiguredClick,
  className = '',
  compact = false,
  ariaLabel = '语音输入',
}: VoiceTriggerProps) {
  const wb = useWorkbenchOptional();
  const effectiveVoiceStatus = voiceStatusProp ?? wb?.voiceStatus ?? DEFAULT_VOICE_STATUS;
  const goToSettings = onNavigateSettings ?? wb?.navigateToVoiceSettings;

  const [showGuide, setShowGuide] = useState(false);
  const lastAutoSignalRef = useRef(autoStartSignal);
  const onRecordingStartRef = useRef(onRecordingStart);
  onRecordingStartRef.current = onRecordingStart;

  const {
    state,
    seconds,
    level,
    errorMessage,
    canRetry,
    startRecording,
    stopAndTranscribe,
    cancelRecording,
    retryTranscribe,
    clearError,
  } = useVoiceInput({
    voiceStatus: effectiveVoiceStatus,
    mode,
    projectId,
    baseUrl,
    bearerToken,
    onTranscript,
  });

  // Keyboard shortcuts while recording: Enter to finish, Esc to cancel
  useEffect(() => {
    if (state !== 'recording') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelRecording();
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        stopAndTranscribe();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cancelRecording, state, stopAndTranscribe]);

  // Notify parent as soon as a real recording session starts (including hotkey auto-start).
  useEffect(() => {
    if (state === 'recording') {
      onRecordingStartRef.current?.();
    }
  }, [state]);

  // Support global hotkey auto-start (e.g. Alt+Shift+V in WidgetView)
  useEffect(() => {
    if (autoStartSignal > 0 && autoStartSignal !== lastAutoSignalRef.current) {
      lastAutoSignalRef.current = autoStartSignal;
      if (state === 'idle') {
        void startRecording();
      }
    }
  }, [autoStartSignal, startRecording, state]);

  if (state === 'recording') {
    return (
      <div className={`voice-recording-pill ${compact ? 'is-compact' : ''} ${className}`} role="status">
        <span className="voice-pulse-dot" aria-hidden="true" />
        <span className="voice-timer">{formatTimer(seconds)}</span>
        <span className={`voice-meter voice-meter-l${level}`} aria-hidden="true">
          <span className="voice-meter-bar b1" />
          <span className="voice-meter-bar b2" />
          <span className="voice-meter-bar b3" />
          <span className="voice-meter-bar b4" />
        </span>
        <button
          type="button"
          className="voice-action-btn is-finish"
          onClick={stopAndTranscribe}
          title="完成录音并转写（Enter）"
        >
          完成
        </button>
        <button
          type="button"
          className="voice-action-btn is-cancel"
          onClick={cancelRecording}
          title="取消录音（Esc）"
        >
          取消
        </button>
      </div>
    );
  }

  if (state === 'transcribing') {
    return (
      <span className={`voice-transcribing-pill ${className}`} role="status" aria-live="polite">
        <span className="voice-spinner" aria-hidden="true" />
        <span>转写中…</span>
      </span>
    );
  }

  const unconfigured = state === 'unconfigured';

  return (
    <span className={`voice-trigger-wrap ${className}`}>
      <button
        type="button"
        className={`voice-btn ${unconfigured ? 'is-unconfigured' : 'is-idle'} ${state === 'error' ? 'is-error' : ''}`}
        aria-label={unconfigured ? '语音输入（需先配置）' : ariaLabel}
        aria-disabled={unconfigured}
        title={
          unconfigured
            ? '未配置语音转写，请前往设置填写地址与密钥'
            : '点击开始语音输入'
        }
        onClick={() => {
          if (unconfigured) {
            setShowGuide((prev) => !prev);
            onUnconfiguredClick?.();
            return;
          }
          setShowGuide(false);
          void startRecording();
        }}
      >
        <MicIcon size={15} />
      </button>

      {unconfigured && showGuide ? (
        <span className="voice-guide-popover" role="dialog" aria-label="语音输入配置引导">
          <span className="voice-guide-text">请先在设置页填写 STT 地址与密钥</span>
          {goToSettings ? (
            <button
              type="button"
              className="voice-guide-link"
              onClick={() => {
                setShowGuide(false);
                goToSettings();
              }}
            >
              去设置
            </button>
          ) : null}
          <button
            type="button"
            className="voice-guide-close"
            aria-label="关闭提示"
            onClick={() => setShowGuide(false)}
          >
            ×
          </button>
        </span>
      ) : null}

      {state === 'error' && errorMessage ? (
        <span className="voice-error-bar" role="alert">
          <span className="voice-error-text">{errorMessage}</span>
          {canRetry ? (
            <button
              type="button"
              className="voice-retry-btn"
              onClick={() => void retryTranscribe()}
            >
              重试转写
            </button>
          ) : null}
          <button
            type="button"
            className="voice-guide-close"
            aria-label="关闭错误"
            onClick={clearError}
          >
            ×
          </button>
        </span>
      ) : null}
    </span>
  );
}

export interface VoiceTextareaProps
  extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> {
  value: string;
  onChange: (nextValue: string) => void;
  voiceMode?: VoiceInputMode;
  projectId?: string | null;
  voiceStatus?: VoiceSttPublicView;
  onAutoSubmit?: (nextValue: string) => void;
  footerLeft?: React.ReactNode;
  footerRight?: React.ReactNode;
  wrapperClassName?: string;
}

export function VoiceTextarea({
  value,
  onChange,
  voiceMode = 'dictation',
  projectId = null,
  voiceStatus,
  onAutoSubmit,
  footerLeft,
  footerRight,
  wrapperClassName = '',
  className = '',
  ...rest
}: VoiceTextareaProps) {
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  const handleTranscript = (
    text: string,
    meta: { rawText: string; corrected: boolean; autoSubmit: boolean }
  ) => {
    const el = taRef.current;
    const { nextValue, nextCaret } = insertTextAtCursor(
      value,
      text,
      el?.selectionStart,
      el?.selectionEnd
    );
    onChange(nextValue);
    window.requestAnimationFrame(() => {
      if (taRef.current) {
        taRef.current.focus();
        taRef.current.setSelectionRange(nextCaret, nextCaret);
      }
    });
    if (meta.autoSubmit && onAutoSubmit) {
      onAutoSubmit(nextValue);
    }
  };

  return (
    <div className={`voice-textarea-wrap ${wrapperClassName}`}>
      <textarea
        ref={taRef}
        className={`textarea ${className}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...rest}
      />
      <div className="voice-textarea-bar">
        <div className="voice-textarea-bar-left">{footerLeft}</div>
        <div className="voice-textarea-bar-right">
          <VoiceTrigger
            mode={voiceMode}
            projectId={projectId}
            voiceStatus={voiceStatus}
            onTranscript={handleTranscript}
          />
          {footerRight}
        </div>
      </div>
    </div>
  );
}

export interface VoiceInputRowProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  value: string;
  onChange: (nextValue: string) => void;
  voiceMode?: VoiceInputMode;
  projectId?: string | null;
  voiceStatus?: VoiceSttPublicView;
  baseUrl?: string;
  bearerToken?: string;
  autoStartSignal?: number;
  onAutoSubmit?: (nextValue: string) => void;
  onNavigateSettings?: () => void;
  /** Called when a recording session actually starts (manual click or hotkey auto-start) */
  onRecordingStart?: () => void;
  /** Called whenever transcription succeeds and text is about to be inserted */
  onTranscriptSuccess?: (text: string) => void;
  /** Called when the grey unconfigured voice button is clicked */
  onUnconfiguredClick?: () => void;
  wrapperClassName?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
}

export function VoiceInputRow({
  value,
  onChange,
  voiceMode = 'capture',
  projectId = null,
  voiceStatus,
  baseUrl,
  bearerToken,
  autoStartSignal = 0,
  onAutoSubmit,
  onNavigateSettings,
  onRecordingStart,
  onTranscriptSuccess,
  onUnconfiguredClick,
  wrapperClassName = '',
  className = '',
  inputRef: externalRef,
  ...rest
}: VoiceInputRowProps) {
  const internalRef = useRef<HTMLInputElement | null>(null);
  const inputRef = externalRef ?? internalRef;

  const handleTranscript = (
    text: string,
    meta: { rawText: string; corrected: boolean; autoSubmit: boolean }
  ) => {
    const el = inputRef.current;
    const { nextValue, nextCaret } = insertTextAtCursor(
      value,
      text,
      el?.selectionStart,
      el?.selectionEnd
    );
    onChange(nextValue);
    onTranscriptSuccess?.(text);
    window.requestAnimationFrame(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.setSelectionRange(nextCaret, nextCaret);
      }
    });
    if (meta.autoSubmit && onAutoSubmit) {
      onAutoSubmit(nextValue);
    }
  };

  return (
    <div className={`voice-input-row ${wrapperClassName}`}>
      <input
        ref={inputRef}
        className={`input voice-input-field ${className}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...rest}
      />
      <div className="voice-input-tail">
        <VoiceTrigger
          mode={voiceMode}
          projectId={projectId}
          voiceStatus={voiceStatus}
          baseUrl={baseUrl}
          bearerToken={bearerToken}
          autoStartSignal={autoStartSignal}
          onRecordingStart={onRecordingStart}
          onUnconfiguredClick={onUnconfiguredClick}
          compact
          onTranscript={handleTranscript}
          onNavigateSettings={onNavigateSettings}
        />
      </div>
    </div>
  );
}
