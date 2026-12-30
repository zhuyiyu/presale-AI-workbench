import {
  isTauriDesktop,
  listenTauriEvent,
  openDesktopMainWindow,
  type DesktopVoidOutcome,
  type TauriInvokeFn,
} from './desktop';

export type DesktopCloseBehavior = 'ask' | 'exit' | 'tray';
export type DesktopCloseChoice = 'exit' | 'tray';
export interface DesktopCloseRequestPayload {
  reason?: string;
  source?: string;
  forceAsk?: boolean;
}

export const DESKTOP_WIDGET_VISIBLE_KEY = 'wb_desktop_widget_visible';
export const DESKTOP_CLOSE_BEHAVIOR_KEY = 'wb_desktop_close_behavior';
export const DESKTOP_CLOSE_REQUEST_EVENT = 'desktop-close-requested';
export const DESKTOP_CLOSE_REQUEST_DOM_EVENT = 'wb:desktop-close-requested';
export const DESKTOP_SHUTDOWN_REMINDER_EVENT = 'desktop-shutdown-reminder';
export const DESKTOP_SHUTDOWN_REMINDER_DOM_EVENT = 'wb:desktop-shutdown-reminder';
export const DESKTOP_PAIRING_CHANGED_EVENT = 'wb://pairing-changed';

const resolveInvoke = (fn?: TauriInvokeFn) =>
  fn ?? (isTauriDesktop() ? window.__TAURI__?.core?.invoke : undefined);

function readStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage?.getItem(key) ?? null : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined') window.localStorage?.setItem(key, value);
  } catch {
    /* ignore storage errors */
  }
}

async function invokeIfDesktop(
  cmd: string,
  args: Record<string, unknown>,
  fallbackErr: string,
  invokeFn?: TauriInvokeFn
): Promise<DesktopVoidOutcome> {
  const inv = resolveInvoke(invokeFn);
  if (typeof inv !== 'function') return { ok: true };
  try {
    await inv(cmd, args);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
    return { ok: false, error: msg.trim() || fallbackErr };
  }
}

export const normalizeDesktopCloseBehavior = (raw: unknown): DesktopCloseBehavior =>
  raw === 'exit' || raw === 'tray' || raw === 'ask' ? raw : 'ask';

export function loadDesktopWidgetVisible(): boolean {
  const raw = readStorage(DESKTOP_WIDGET_VISIBLE_KEY);
  return raw === '0' || raw === 'false' ? false : true;
}

export function saveDesktopWidgetVisible(visible: boolean, invokeFn?: TauriInvokeFn): Promise<DesktopVoidOutcome> {
  writeStorage(DESKTOP_WIDGET_VISIBLE_KEY, visible ? '1' : '0');
  return invokeIfDesktop('set_widget_visible', { visible }, '同步悬浮窗显示状态失败', invokeFn);
}

export const loadDesktopCloseBehavior = (): DesktopCloseBehavior =>
  normalizeDesktopCloseBehavior(readStorage(DESKTOP_CLOSE_BEHAVIOR_KEY));

export function saveDesktopCloseBehavior(behavior: DesktopCloseBehavior, invokeFn?: TauriInvokeFn): Promise<DesktopVoidOutcome> {
  const normalized = normalizeDesktopCloseBehavior(behavior);
  writeStorage(DESKTOP_CLOSE_BEHAVIOR_KEY, normalized);
  return invokeIfDesktop('set_close_behavior', { behavior: normalized }, '同步关闭窗口偏好失败', invokeFn);
}

export async function confirmDesktopCloseAction(
  choice: DesktopCloseChoice,
  remember: boolean,
  invokeFn?: TauriInvokeFn
): Promise<DesktopVoidOutcome> {
  if (remember) await saveDesktopCloseBehavior(choice, invokeFn);
  const action = choice === 'tray' ? 'minimize_to_tray' : 'exit';
  return invokeIfDesktop('confirm_desktop_close', { action, remember }, '通知桌面端执行关闭操作失败', invokeFn);
}

export function subscribeDesktopCloseRequested(handler: (payload: DesktopCloseRequestPayload) => void): () => void {
  let cancelled = false;
  let unlistenTauri: (() => void) | null = null;
  void listenTauriEvent<DesktopCloseRequestPayload | undefined>(DESKTOP_CLOSE_REQUEST_EVENT, (p) => {
    if (!cancelled) handler(p ?? {});
  }).then((fn) => (cancelled ? fn() : (unlistenTauri = fn)));
  const onDom = (ev: Event) => {
    if (!cancelled) handler((ev as CustomEvent<DesktopCloseRequestPayload | undefined>).detail ?? {});
  };
  if (typeof window !== 'undefined') window.addEventListener(DESKTOP_CLOSE_REQUEST_DOM_EVENT, onDom);
  return () => {
    cancelled = true;
    unlistenTauri?.();
    if (typeof window !== 'undefined') window.removeEventListener(DESKTOP_CLOSE_REQUEST_DOM_EVENT, onDom);
  };
}

export function triggerDesktopCloseRequest(payload: DesktopCloseRequestPayload = {}): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(DESKTOP_CLOSE_REQUEST_DOM_EVENT, { detail: payload }));
  }
}

export interface DesktopShutdownReminderPayload {
  reason?: string;
  source?: string;
}

export function subscribeDesktopShutdownReminder(
  handler: (payload: DesktopShutdownReminderPayload) => void
): () => void {
  let cancelled = false;
  let unlistenTauri: (() => void) | null = null;
  void listenTauriEvent<DesktopShutdownReminderPayload | undefined>(
    DESKTOP_SHUTDOWN_REMINDER_EVENT,
    (p) => {
      if (!cancelled) handler(p ?? {});
    }
  ).then((fn) => (cancelled ? fn() : (unlistenTauri = fn)));
  const onDom = (ev: Event) => {
    if (!cancelled) {
      handler((ev as CustomEvent<DesktopShutdownReminderPayload | undefined>).detail ?? {});
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener(DESKTOP_SHUTDOWN_REMINDER_DOM_EVENT, onDom);
  }
  return () => {
    cancelled = true;
    unlistenTauri?.();
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener(DESKTOP_SHUTDOWN_REMINDER_DOM_EVENT, onDom);
    }
  };
}

export function triggerDesktopShutdownReminder(
  payload: DesktopShutdownReminderPayload = {}
): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(DESKTOP_SHUTDOWN_REMINDER_DOM_EVENT, { detail: payload })
    );
  }
}

export async function openMainWorkbenchTarget(serverUrl?: string): Promise<boolean> {
  if (await openDesktopMainWindow(serverUrl)) return true;
  if (typeof window !== 'undefined') window.location.assign(serverUrl?.trim() || '/');
  return false;
}
