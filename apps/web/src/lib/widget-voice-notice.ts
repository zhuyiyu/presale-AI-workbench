import type { VoiceSttPublicView } from './types';

export const VOICE_UNCONFIGURED_NOTICE = '语音未配置，可直接键入或在设置页启用 STT';
export const WIDGET_AUTH_EXPIRED_NOTICE = '登录已失效，请重新连接';
export const WIDGET_FORBIDDEN_NOTICE = '当前令牌无此写入权限，请在设置页更新密钥';
export const WIDGET_SAVE_FAILED_NOTICE = '保存失败，请重试';

export type VoiceStatusLike = Pick<VoiceSttPublicView, 'configured' | 'enabled'>;

export type WidgetVoiceNoticeEvent =
  | { type: 'quick_voice_hotkey'; voiceStatus: VoiceStatusLike }
  | { type: 'gray_voice_click' }
  | { type: 'voice_status'; voiceStatus: VoiceStatusLike }
  | { type: 'recording_start' }
  | { type: 'transcript_success' };

export function isVoiceReady(status: VoiceStatusLike | null | undefined): boolean {
  return Boolean(status && status.configured && status.enabled);
}

/**
 * High-priority widget notices (save failure / 401 / 403 and related error copy) must never be
 * displaced by the low-priority voice-unconfigured hint.
 */
export function isHighPriorityWidgetNotice(notice: string): boolean {
  const trimmed = notice.trim();
  if (!trimmed || trimmed === VOICE_UNCONFIGURED_NOTICE) return false;
  if (
    trimmed === WIDGET_SAVE_FAILED_NOTICE ||
    trimmed === WIDGET_AUTH_EXPIRED_NOTICE ||
    trimmed === WIDGET_FORBIDDEN_NOTICE
  ) {
    return true;
  }
  return /失败|失效|无权|权限|错误/.test(trimmed);
}

function showVoiceUnconfiguredNotice(notice: string): string {
  return isHighPriorityWidgetNotice(notice) ? notice : VOICE_UNCONFIGURED_NOTICE;
}

/**
 * Clears only the voice-unconfigured notice; every other status notice is preserved untouched.
 */
export function clearVoiceUnconfiguredNotice(notice: string): string {
  return notice === VOICE_UNCONFIGURED_NOTICE ? '' : notice;
}

/**
 * Pure state transition for WidgetView's top status notice around voice interactions:
 * - unconfigured quick-voice hotkey / grey voice button -> show voice-unconfigured notice unless
 *   a high-priority error notice (save failed / 401 / 403 / ...) is already displayed
 * - voiceStatus.enabled becomes true / recording starts / transcript succeeds -> clear only the voice notice
 * - unrelated notices (sync conflicts, save failures, capture saved, ...) are never cleared.
 */
export function transitionVoiceUnconfiguredNotice(
  notice: string,
  event: WidgetVoiceNoticeEvent
): string {
  switch (event.type) {
    case 'quick_voice_hotkey':
      return isVoiceReady(event.voiceStatus)
        ? clearVoiceUnconfiguredNotice(notice)
        : showVoiceUnconfiguredNotice(notice);
    case 'gray_voice_click':
      return showVoiceUnconfiguredNotice(notice);
    case 'voice_status':
      return event.voiceStatus.enabled ? clearVoiceUnconfiguredNotice(notice) : notice;
    case 'recording_start':
    case 'transcript_success':
      return clearVoiceUnconfiguredNotice(notice);
  }
}
