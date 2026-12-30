import type { CalendarItem, TaskItem } from '../types';
import {
  clearPairingToken as defaultClearPairingToken,
  loadPairingToken as defaultLoadPairingToken,
  restartPairingSession as defaultRestartPairingSession,
  savePairingToken as defaultSavePairingToken,
  type PairingRestartOptions,
} from '../desktop';

export interface WidgetIdentityKey {
  origin: string;
  tenantId: string;
  userId: string;
  verifiedAt?: string;
  pairingVersion?: string;
}

export const WIDGET_PAIRING_VERSION_KEY = 'wb_widget_pairing_version';

export function readWidgetPairingVersion(): { ok: boolean; version: string; error?: string } {
  try {
    return { ok: true, version: (localStorage.getItem(WIDGET_PAIRING_VERSION_KEY) || '').trim() };
  } catch (err) {
    return {
      ok: false,
      version: '',
      error: err instanceof Error ? err.message : '配对版本读取失败',
    };
  }
}

export function getWidgetPairingVersion(): string {
  const res = readWidgetPairingVersion();
  return res.ok ? res.version : '';
}

export function bumpWidgetPairingVersion(): { version: string; ok: boolean; error?: string } {
  const next = makeIdempotencyKey('pv');
  try {
    localStorage.setItem(WIDGET_PAIRING_VERSION_KEY, next);
    return { version: next, ok: true };
  } catch (err) {
    return {
      version: '',
      ok: false,
      error: err instanceof Error ? err.message : '配对版本写入失败',
    };
  }
}

export interface WidgetBootstrapSnapshot {
  today: string;
  weekStart?: string;
  weekEnd: string;
  syncedAt: string;
  stats: {
    doneCount: number;
    openWeekCount: number;
    totalWeekCount: number;
  };
  projectNameMap: Record<string, string>;
  weekTasks: TaskItem[];
  doneTasks: TaskItem[];
  todayEvents: CalendarItem[];
  todayTaskBlocks: CalendarItem[];
  workSchedule?: unknown;
}

export type OfflineOpStatus = 'pending' | 'needs_attention';

export interface OfflineQueuedOp {
  idempotencyKey: string;
  actionName: 'task.toggle_done' | 'task.create' | 'event.create' | 'capture.create';
  payload: Record<string, unknown>;
  baseVersion?: number;
  queuedAt: string;
  tempId?: string;
  expectedActorUserId?: string;
  status?: OfflineOpStatus;
  lastError?: string;
  attempts?: number;
}

export interface WidgetConnectionConfig {
  serverUrl: string; // empty string => same-origin
  token: string; // wba_* scoped token (optional when using web cookie)
}

export interface StorageWriteResult {
  ok: boolean;
  error?: string;
}

const LEGACY_SNAPSHOT_KEY = 'wb_v3_widget_snapshot_v1';
const LEGACY_QUEUE_KEY = 'wb_v3_widget_pending_queue_v1';
const CONN_KEY = 'wb_v3_widget_connection_v1';
const LAST_IDENTITY_KEY = 'wb_v3_widget_last_identity';
const QUARANTINE_SNAPSHOT_KEY = 'wb_v3_widget_legacy_snapshot_quarantine';
const QUARANTINE_QUEUE_KEY = 'wb_v3_widget_legacy_queue_quarantine';

export function normalizePartitionKey(identity: WidgetIdentityKey): string {
  const origin = (identity.origin || '').trim().replace(/\/+$/, '');
  const tenantId = (identity.tenantId || 'default').trim();
  const userId = (identity.userId || '').trim();
  return `${encodeURIComponent(origin)}::${encodeURIComponent(tenantId)}::${encodeURIComponent(userId)}`;
}

function snapshotStorageKey(identity?: WidgetIdentityKey | null): string | null {
  if (!identity || !identity.userId.trim()) return null;
  return `wb_v3_widget_snapshot::${normalizePartitionKey(identity)}`;
}

function queueStorageKey(identity?: WidgetIdentityKey | null): string | null {
  if (!identity || !identity.userId.trim()) return null;
  return `wb_v3_widget_queue::${normalizePartitionKey(identity)}`;
}

function lockNameForIdentity(identity?: WidgetIdentityKey | null): string {
  return identity ? `wb-offline-queue::${normalizePartitionKey(identity)}` : 'wb-offline-queue::default';
}

export function makeIdempotencyKey(prefix = 'wop'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

export function saveVerifiedIdentity(identity: WidgetIdentityKey | null): StorageWriteResult {
  try {
    if (!identity || !identity.userId.trim()) {
      localStorage.removeItem(LAST_IDENTITY_KEY);
      return { ok: true };
    }
    let pv = identity.pairingVersion;
    if (pv === undefined) {
      const pvRes = readWidgetPairingVersion();
      if (!pvRes.ok) {
        return { ok: false, error: pvRes.error || '配对版本读取失败，未保存身份' };
      }
      pv = pvRes.version;
    }
    localStorage.setItem(
      LAST_IDENTITY_KEY,
      JSON.stringify({ ...identity, verifiedAt: identity.verifiedAt || new Date().toISOString(), pairingVersion: pv })
    );
    return { ok: true };
  } catch {
    return { ok: false, error: '存储空间不可用，未能保存身份状态' };
  }
}

async function withWebLock<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: { request: <R>(name: string, cb: () => Promise<R>) => Promise<R> } } }).navigator?.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request(name, async () => fn());
  }
  return fn();
}

const VERIFIED_IDENTITY_LOCK = 'wb_widget_verified_identity_lock';
const withVerifiedIdentityLock = <T>(fn: () => T | Promise<T>): Promise<T> =>
  withWebLock(VERIFIED_IDENTITY_LOCK, fn);

export async function loadVerifiedIdentityLocked(): Promise<{
  identity: WidgetIdentityKey | null;
  pairingVersionRes: { ok: boolean; version: string; error?: string };
}> {
  return withVerifiedIdentityLock(() => ({
    identity: loadVerifiedIdentity(),
    pairingVersionRes: readWidgetPairingVersion(),
  }));
}

export async function saveVerifiedIdentityLocked(
  identity: WidgetIdentityKey | null,
  expectedPairingVersion?: string
): Promise<StorageWriteResult> {
  return withVerifiedIdentityLock(() => {
    if (expectedPairingVersion !== undefined) {
      const pvRes = readWidgetPairingVersion();
      if (!pvRes.ok) {
        return { ok: false, error: pvRes.error || '配对版本读取失败' };
      }
      if (!pvRes.version || pvRes.version !== expectedPairingVersion.trim()) {
        return { ok: false, error: '配对版本已变更，已放弃保存旧身份' };
      }
    }
    return saveVerifiedIdentity(identity);
  });
}

async function clearVerifiedIdentityWhenMatchesLocked(expected: {
  origin: string;
  tenantId?: string;
  userId?: string;
  pairingVersion: string;
}): Promise<{ cleared: boolean; writeResult: StorageWriteResult }> {
  const expectedOrigin = expected.origin.trim().replace(/\/+$/, '');
  const expectedPv = expected.pairingVersion.trim();
  const expectedUid = (expected.userId ?? '').trim();
  if (!expectedOrigin || !expectedPv) {
    return { cleared: false, writeResult: { ok: true } };
  }
  return withVerifiedIdentityLock(() => {
    const current = loadVerifiedIdentity();
    const pvRes = readWidgetPairingVersion();
    if (!pvRes.ok) {
      return { cleared: false, writeResult: { ok: false, error: pvRes.error } };
    }
    const curPv = pvRes.version;
    if (
      !current ||
      !current.origin ||
      current.origin !== expectedOrigin ||
      (expected.tenantId && current.tenantId !== expected.tenantId) ||
      (expectedUid && current.userId !== expectedUid) ||
      !current.pairingVersion ||
      current.pairingVersion !== expectedPv ||
      !curPv ||
      curPv !== expectedPv
    ) {
      return { cleared: false, writeResult: { ok: true } };
    }
    const writeResult = saveVerifiedIdentity(null);
    return { cleared: writeResult.ok, writeResult };
  });
}

export async function clearVerifiedIdentityIfMatchesLocked(expected: {
  origin: string;
  tenantId: string;
  userId?: string;
  pairingVersion: string;
}): Promise<{ cleared: boolean; writeResult: StorageWriteResult }> {
  return clearVerifiedIdentityWhenMatchesLocked(expected);
}

export async function clearVerifiedIdentityForOriginAndVersionLocked(
  origin: string,
  pairingVersion: string
): Promise<{ cleared: boolean; writeResult: StorageWriteResult }> {
  return clearVerifiedIdentityWhenMatchesLocked({ origin, pairingVersion });
}

export function loadVerifiedIdentity(): WidgetIdentityKey | null {
  try {
    const raw = localStorage.getItem(LAST_IDENTITY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WidgetIdentityKey>;
    if (typeof parsed.userId !== 'string' || !parsed.userId.trim()) return null;
    return {
      origin: typeof parsed.origin === 'string' ? parsed.origin.trim().replace(/\/+$/, '') : '',
      tenantId: typeof parsed.tenantId === 'string' && parsed.tenantId.trim() ? parsed.tenantId.trim() : 'default',
      userId: parsed.userId.trim(),
      ...(typeof parsed.verifiedAt === 'string' && parsed.verifiedAt.trim()
        ? { verifiedAt: parsed.verifiedAt.trim() }
        : {}),
      ...(typeof parsed.pairingVersion === 'string'
        ? { pairingVersion: parsed.pairingVersion.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Isolates legacy unowned snapshot/queue records so they are never silently attached
 * to the next account that logs in.
 */
export function quarantineLegacyUnownedRecords(): {
  quarantinedSnapshot: boolean;
  quarantinedQueue: boolean;
} {
  let quarantinedSnapshot = false;
  let quarantinedQueue = false;
  try {
    const legacySnap = localStorage.getItem(LEGACY_SNAPSHOT_KEY);
    if (legacySnap !== null) {
      localStorage.setItem(QUARANTINE_SNAPSHOT_KEY, legacySnap);
      localStorage.removeItem(LEGACY_SNAPSHOT_KEY);
      quarantinedSnapshot = true;
    }
    const legacyQueue = localStorage.getItem(LEGACY_QUEUE_KEY);
    if (legacyQueue !== null) {
      localStorage.setItem(QUARANTINE_QUEUE_KEY, legacyQueue);
      localStorage.removeItem(LEGACY_QUEUE_KEY);
      quarantinedQueue = true;
    }
  } catch {
    // ignore storage errors during quarantine
  }
  return { quarantinedSnapshot, quarantinedQueue };
}

export interface PairingCredentialBackend {
  savePairingToken: (serverUrl: string, token: string) => Promise<{ ok: true; restartRequired?: boolean } | { ok: false; error: string }>;
  loadPairingToken: () => Promise<{ ok: true; token: string | null } | { ok: false; error: string }>;
  clearPairingToken: () => Promise<{ ok: true } | { ok: false; error: string }>;
  restartPairingSession?: (options?: PairingRestartOptions) => Promise<{ ok: true } | { ok: false; error: string }>;
}
export interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void; }
export interface WidgetConnectionStorageOptions { useCredentialStore?: boolean; credentialStore?: PairingCredentialBackend; storage?: StorageLike; shouldCommit?: () => boolean; }

const DEFAULT_CRED_BACKEND: PairingCredentialBackend = {
  savePairingToken: (u, t) => defaultSavePairingToken(u, t),
  loadPairingToken: () => defaultLoadPairingToken(),
  clearPairingToken: () => defaultClearPairingToken(),
  restartPairingSession: (options) => defaultRestartPairingSession(undefined, options),
};

const normalizeUrl = (u: string) => u.trim().replace(/\/+$/, '');
const encodeBoundToken = (serverUrl: string, token: string) =>
  JSON.stringify({ v: 1, serverUrl: normalizeUrl(serverUrl), token: token.trim() });
function parseBoundToken(raw: string): { serverUrl: string; token: string } | null {
  try {
    const p = JSON.parse(raw) as Record<string, unknown> | null;
    if (!p || typeof p !== 'object' || Array.isArray(p) || p.v !== 1) return null;
    if (typeof p.serverUrl !== 'string' || typeof p.token !== 'string' || !p.token.trim()) return null;
    return { serverUrl: normalizeUrl(p.serverUrl), token: p.token.trim() };
  } catch { return null; }
}

function readStoredConnectionStrict(storage: StorageLike): { ok: true; config: WidgetConnectionConfig } | { ok: false; error: string } {
  try {
    const raw = storage.getItem(CONN_KEY);
    if (raw === null) return { ok: true, config: { serverUrl: '', token: '' } };
    if (!raw.trim()) return { ok: false, error: '本地配对配置格式异常，请重新配对' };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: '本地配对配置格式异常，请重新配对' };
    const rec = parsed as Partial<WidgetConnectionConfig>;
    return {
      ok: true,
      config: {
        serverUrl: typeof rec.serverUrl === 'string' ? rec.serverUrl.trim().replace(/\/+$/, '') : '',
        token: typeof rec.token === 'string' ? rec.token.trim() : '',
      },
    };
  } catch { return { ok: false, error: '本地配对配置读取失败，请重试' }; }
}

function readStoredConnectionFrom(storage: StorageLike): WidgetConnectionConfig {
  const res = readStoredConnectionStrict(storage);
  return res.ok ? res.config : { serverUrl: '', token: '' };
}

function saveWidgetConnectionTo(cfg: WidgetConnectionConfig, storage: StorageLike, omitToken = false): { ok: boolean; version: string; error?: string; localRolledBack?: boolean } {
  let prev: string | null = null;
  try { prev = storage.getItem(CONN_KEY); } catch { return { ok: false, version: '', error: '连接配置读取失败', localRolledBack: true }; }
  const nextUrl = cfg.serverUrl.trim().replace(/\/+$/, '');
  try { storage.setItem(CONN_KEY, JSON.stringify(omitToken ? { serverUrl: nextUrl } : { serverUrl: nextUrl, token: cfg.token.trim() })); }
  catch { return { ok: false, version: '', error: '连接配置写入失败', localRolledBack: true }; }
  const bumped = (() => {
    if (typeof localStorage !== 'undefined' && storage === localStorage) return bumpWidgetPairingVersion();
    const next = makeIdempotencyKey('pv');
    try { storage.setItem(WIDGET_PAIRING_VERSION_KEY, next); return { version: next, ok: true }; }
    catch { return { version: '', ok: false, error: '配对版本写入失败' }; }
  })();
  if (!bumped.ok || !bumped.version) {
    let localRolledBack = true;
    try { if (prev === null) storage.removeItem(CONN_KEY); else storage.setItem(CONN_KEY, prev); } catch { localRolledBack = false; }
    return { ok: false, version: '', error: bumped.error || '配对版本写入失败，未完成连接切换', localRolledBack };
  }
  try { storage.removeItem(LAST_IDENTITY_KEY); } catch { /* ignore */ }
  return { ok: true, version: bumped.version };
}

function restoreLocalConnectionSnapshot(storage: StorageLike, prevRaw: string | null, prevVersion: string | null): boolean {
  let ok = true;
  try { if (prevRaw === null) storage.removeItem(CONN_KEY); else storage.setItem(CONN_KEY, prevRaw); } catch { ok = false; }
  try { if (prevVersion === null) storage.removeItem(WIDGET_PAIRING_VERSION_KEY); else storage.setItem(WIDGET_PAIRING_VERSION_KEY, prevVersion); } catch { ok = false; }
  return ok;
}

export function loadWidgetConnection(): WidgetConnectionConfig { return readStoredConnectionFrom(localStorage); }

function cleanupLegacyToken(
  storage: StorageLike,
  serverUrl: string,
  token: string
): WidgetConnectionConfig & { migrated?: boolean; error?: string } {
  try {
    storage.setItem(CONN_KEY, JSON.stringify({ serverUrl }));
    return { serverUrl, token, migrated: true };
  } catch {
    return { serverUrl, token, error: '旧版凭据清理失败，请重试' };
  }
}

export async function loadWidgetConnectionAsync(
  options?: WidgetConnectionStorageOptions
): Promise<WidgetConnectionConfig & { migrated?: boolean; conflict?: boolean; error?: string }> {
  const storage = options?.storage ?? localStorage;
  if (!options?.useCredentialStore) return readStoredConnectionFrom(storage);
  const storedRes = readStoredConnectionStrict(storage);
  if (!storedRes.ok) return { serverUrl: '', token: '', error: storedRes.error };
  const stored = storedRes.config;
  const backend = options.credentialStore ?? DEFAULT_CRED_BACKEND;
  const loaded = await backend.loadPairingToken();
  if (!loaded.ok) return { serverUrl: stored.serverUrl, token: '', error: loaded.error };
  if (loaded.token) {
    const bound = parseBoundToken(loaded.token);
    if (!bound || bound.serverUrl !== normalizeUrl(stored.serverUrl)) {
      return { serverUrl: '', token: '', conflict: true, error: '配对信息不一致，请重新配对' };
    }
    if (stored.token && bound.token !== stored.token) {
      return { serverUrl: '', token: '', conflict: true, error: '配对凭据存在冲突，请重新配对' };
    }
    return stored.token ? cleanupLegacyToken(storage, stored.serverUrl, bound.token) : { serverUrl: stored.serverUrl, token: bound.token };
  }
  if (stored.token) {
    const saved = await backend.savePairingToken(stored.serverUrl, encodeBoundToken(stored.serverUrl, stored.token));
    if (!saved.ok) return { serverUrl: stored.serverUrl, token: stored.token, error: saved.error };
    return cleanupLegacyToken(storage, stored.serverUrl, stored.token);
  }
  return { serverUrl: stored.serverUrl, token: '' };
}

export function saveWidgetConnection(cfg: WidgetConnectionConfig): { ok: boolean; version: string; error?: string } {
  return saveWidgetConnectionTo(cfg, localStorage);
}

export async function saveWidgetConnectionAsync(
  cfg: WidgetConnectionConfig,
  options?: WidgetConnectionStorageOptions
): Promise<{ ok: boolean; version: string; error?: string; pairingUnavailable?: boolean; skipped?: boolean }> {
  const storage = options?.storage ?? localStorage;
  if (!options?.useCredentialStore) return saveWidgetConnectionTo(cfg, storage);
  const backend = options.credentialStore ?? DEFAULT_CRED_BACKEND;
  let prevRaw: string | null = null;
  let prevVersionRaw: string | null = null;
  try {
    prevRaw = storage.getItem(CONN_KEY);
    prevVersionRaw = storage.getItem(WIDGET_PAIRING_VERSION_KEY);
  } catch {
    return { ok: false, version: '', error: '连接配置读取失败' };
  }
  const prevUrl = prevRaw ? readStoredConnectionFrom(storage).serverUrl : '';
  const prevCred = await backend.loadPairingToken();
  if (!prevCred.ok) return { ok: false, version: '', error: prevCred.error };
  if (options.shouldCommit && !options.shouldCommit()) return { ok: false, version: '', skipped: true };
  const serverUrl = cfg.serverUrl.trim().replace(/\/+$/, '');
  const token = cfg.token.trim();
  const credRes = token ? await backend.savePairingToken(serverUrl, encodeBoundToken(serverUrl, token)) : await backend.clearPairingToken();
  if (!credRes.ok) return { ok: false, version: '', error: credRes.error };
  const rollbackToPrevious = async (primaryError: string, localAlreadyRolledBack: boolean) => {
    const localRestored = localAlreadyRolledBack || restoreLocalConnectionSnapshot(storage, prevRaw, prevVersionRaw);
    const prevBound = prevCred.token ? parseBoundToken(prevCred.token) : null;
    const restoreUrl = prevBound ? prevBound.serverUrl : prevUrl;
    const restoreRes = prevCred.token
      ? await backend.savePairingToken(restoreUrl, encodeBoundToken(restoreUrl, prevBound ? prevBound.token : prevCred.token))
      : await backend.clearPairingToken();
    if (!restoreRes.ok || !localRestored) {
      return { ok: false, version: '', pairingUnavailable: true, error: '配对不可用，请重新配对' };
    }
    if ('restartRequired' in restoreRes && restoreRes.restartRequired === true) {
      // Old local state and credentials/prefs are restored, but the old origin stays denied in
      // this process. Revoke the current runtime origin, clear runtime trust, return to shell
      // and restart so only the fresh process restores the old origin; never re-grant it here.
      const recoveryRes = backend.restartPairingSession
        ? await backend.restartPairingSession({ recovery: true })
        : { ok: false as const, error: '重启通道不可用' };
      if (!recoveryRes.ok) {
        const detail = recoveryRes.error && recoveryRes.error.includes('重新配对')
          ? recoveryRes.error
          : `${recoveryRes.error || '安全恢复失败'}（配对不可用，请重新配对）`;
        return { ok: false, version: '', pairingUnavailable: true, error: detail };
      }
      return { ok: false, version: '', error: `${primaryError}（已恢复原配对并重启）` };
    }
    return { ok: false, version: '', error: primaryError };
  };
  const localRes = saveWidgetConnectionTo({ serverUrl, token: '' }, storage, true);
  if (!localRes.ok) {
    return rollbackToPrevious(localRes.error || '连接配置保存失败，请重试', Boolean(localRes.localRolledBack));
  }
  if ('restartRequired' in credRes && credRes.restartRequired === true) {
    // Deferred restart: localStorage address and pairing version are already persisted above.
    const restartRes = backend.restartPairingSession
      ? await backend.restartPairingSession()
      : { ok: false as const, error: '重启通道不可用' };
    if (restartRes.ok) return { ok: true, version: localRes.version };
    return rollbackToPrevious(`${restartRes.error || '重启失败'}（已恢复原配对）`, false);
  }
  return { ok: true, version: localRes.version };
}

export async function saveWidgetConnectionLocked(
  cfg: WidgetConnectionConfig,
  options?: WidgetConnectionStorageOptions
): Promise<{ ok: boolean; version: string; error?: string; pairingUnavailable?: boolean; skipped?: boolean }> {
  return withVerifiedIdentityLock(() => {
    if (options?.shouldCommit && !options.shouldCommit()) return { ok: false, version: '', skipped: true };
    return options?.useCredentialStore
      ? saveWidgetConnectionAsync(cfg, options)
      : saveWidgetConnectionTo(cfg, options?.storage ?? localStorage);
  });
}

function loadStoredJson<T>(getKey: () => string | null): { ok: boolean; value?: T } {
  try {
    const key = getKey();
    if (!key) return { ok: false };
    const raw = localStorage.getItem(key);
    if (!raw) return { ok: false };
    return { ok: true, value: JSON.parse(raw) as T };
  } catch {
    return { ok: false };
  }
}

function saveStoredJson(
  key: string | null,
  value: unknown,
  missingError: string,
  writeError: string
): StorageWriteResult {
  if (!key) return { ok: false, error: missingError };
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return { ok: true };
  } catch {
    return { ok: false, error: writeError };
  }
}

export function loadWidgetSnapshot(identity?: WidgetIdentityKey | null): WidgetBootstrapSnapshot | null {
  const stored = loadStoredJson<WidgetBootstrapSnapshot>(() => snapshotStorageKey(identity));
  return stored.ok ? (stored.value ?? null) : null;
}

export function saveWidgetSnapshot(snapshot: WidgetBootstrapSnapshot, identity?: WidgetIdentityKey | null): StorageWriteResult {
  return saveStoredJson(snapshotStorageKey(identity), snapshot, '未验证身份，无法保存快照', '本地存储写入失败，当前快照未保存');
}

export function loadPendingQueue(identity?: WidgetIdentityKey | null): OfflineQueuedOp[] {
  const stored = loadStoredJson<unknown>(() => queueStorageKey(identity));
  return stored.ok && Array.isArray(stored.value) ? (stored.value as OfflineQueuedOp[]) : [];
}

export function savePendingQueue(queue: OfflineQueuedOp[], identity?: WidgetIdentityKey | null): StorageWriteResult {
  return saveStoredJson(queueStorageKey(identity), queue, '未验证身份，无法保存离线队列', '本地存储写入失败，离线操作未保存');
}

async function withQueueWriteLock<T>(
  identity: WidgetIdentityKey | null | undefined,
  fn: () => T | Promise<T>
): Promise<T> {
  return withWebLock(lockNameForIdentity(identity), fn);
}

function normalizeQueuedOp(
  op: OfflineQueuedOp,
  identity?: WidgetIdentityKey | null
): OfflineQueuedOp {
  return {
    ...op,
    expectedActorUserId: op.expectedActorUserId ?? identity?.userId,
    status: op.status ?? 'pending',
    attempts: op.attempts ?? 0,
  };
}

export function enqueueOfflineOp(
  op: OfflineQueuedOp,
  identity?: WidgetIdentityKey | null
): OfflineQueuedOp[] {
  const record = normalizeQueuedOp(op, identity);
  const next = [...loadPendingQueue(identity), record];
  savePendingQueue(next, identity);
  return next;
}

export async function enqueueOfflineOpLocked(
  op: OfflineQueuedOp,
  identity?: WidgetIdentityKey | null,
  fallbackSnapshot?: WidgetBootstrapSnapshot | null
): Promise<{
  queue: OfflineQueuedOp[];
  writeResult: StorageWriteResult;
  snapshot: WidgetBootstrapSnapshot | null;
  snapshotWriteResult?: StorageWriteResult;
}> {
  return withQueueWriteLock(identity, () => {
    const record = normalizeQueuedOp(op, identity);
    const next = [...loadPendingQueue(identity), record];
    const writeResult = savePendingQueue(next, identity);
    if (!writeResult.ok) {
      return { queue: next, writeResult, snapshot: null };
    }
    const baseSnap = loadWidgetSnapshot(identity) ?? fallbackSnapshot ?? null;
    if (!baseSnap) {
      return { queue: next, writeResult, snapshot: null };
    }
    const nextSnap = projectSnapshotWithOps(baseSnap, [record]);
    const snapshotWriteResult = saveWidgetSnapshot(nextSnap, identity);
    return { queue: next, writeResult, snapshot: nextSnap, snapshotWriteResult };
  });
}

export function projectSnapshotWithOps(
  snapshot: WidgetBootstrapSnapshot,
  ops: Iterable<OfflineQueuedOp>,
  seenKeys: Set<string> = new Set()
): WidgetBootstrapSnapshot {
  let next = snapshot;
  for (const op of ops) {
    if (op.idempotencyKey && seenKeys.has(op.idempotencyKey)) continue;
    if (op.idempotencyKey) seenKeys.add(op.idempotencyKey);
    next = applyOptimisticOpToSnapshot(next, op);
  }
  return next;
}

export async function reconcileSnapshotWithQueueLocked(
  serverSnapshot: WidgetBootstrapSnapshot,
  identity?: WidgetIdentityKey | null,
  inFlightOps: OfflineQueuedOp[] = []
): Promise<{
  persistedSnapshot: WidgetBootstrapSnapshot;
  displaySnapshot: WidgetBootstrapSnapshot;
  queue: OfflineQueuedOp[];
  writeResult: StorageWriteResult;
}> {
  return withQueueWriteLock(identity, () => {
    const queue = loadPendingQueue(identity);
    const seenKeys = new Set<string>();
    const persistedSnapshot = projectSnapshotWithOps(serverSnapshot, queue, seenKeys);
    const writeResult = saveWidgetSnapshot(persistedSnapshot, identity);
    const displaySnapshot = projectSnapshotWithOps(persistedSnapshot, inFlightOps, seenKeys);
    return { persistedSnapshot, displaySnapshot, queue, writeResult };
  });
}

/**
 * Optimistically applies an offline operation onto the cached widget snapshot
 * so checking off tasks or quick-adding works instantaneously even with zero network.
 */
export function applyOptimisticOpToSnapshot(
  snapshot: WidgetBootstrapSnapshot,
  op: OfflineQueuedOp
): WidgetBootstrapSnapshot {
  const next: WidgetBootstrapSnapshot = {
    ...snapshot,
    stats: { ...snapshot.stats },
    weekTasks: [...snapshot.weekTasks],
    doneTasks: [...snapshot.doneTasks],
    todayEvents: [...snapshot.todayEvents],
    todayTaskBlocks: [...snapshot.todayTaskBlocks],
    ...(snapshot.workSchedule !== undefined ? { workSchedule: snapshot.workSchedule } : {}),
  };

  if (op.actionName === 'task.toggle_done') {
    const id = String(op.payload.id ?? '');
    const openIdx = next.weekTasks.findIndex((t) => t.id === id);
    if (openIdx !== -1) {
      const [moved] = next.weekTasks.splice(openIdx, 1);
      if (moved) {
        const doneTask: TaskItem = {
          ...moved,
          status: 'done',
          completed_at: op.queuedAt,
          version: moved.version + 1,
        };
        next.doneTasks = [doneTask, ...next.doneTasks];
        next.stats.doneCount += 1;
        next.stats.openWeekCount = Math.max(0, next.stats.openWeekCount - 1);
      }
    } else {
      const doneIdx = next.doneTasks.findIndex((t) => t.id === id);
      if (doneIdx !== -1) {
        const [moved] = next.doneTasks.splice(doneIdx, 1);
        if (moved) {
          const reopened: TaskItem = {
            ...moved,
            status: 'todo',
            completed_at: '',
            version: moved.version + 1,
          };
          next.weekTasks = [reopened, ...next.weekTasks];
          next.stats.doneCount = Math.max(0, next.stats.doneCount - 1);
          next.stats.openWeekCount += 1;
        }
      }
    }
  } else if (op.actionName === 'task.create') {
    const tempId = op.tempId ?? `offline_tsk_${op.idempotencyKey}`;
    if (
      next.weekTasks.some((t) => t.id === tempId) ||
      next.doneTasks.some((t) => t.id === tempId)
    ) {
      return next;
    }
    const created: TaskItem = {
      id: tempId,
      owner_id: op.expectedActorUserId ?? 'local',
      project_id: (op.payload.projectId as string | null) ?? null,
      title: String(op.payload.title ?? '新建待办'),
      module: '',
      status: 'todo',
      priority: String(op.payload.priority ?? '中'),
      due_date: String(op.payload.dueDate ?? snapshot.today),
      follow_up_date: '',
      waiting_for: '',
      scheduled_date: String(op.payload.scheduledDate ?? ''),
      scheduled_start: String(op.payload.scheduledStart ?? ''),
      scheduled_end: String(op.payload.scheduledEnd ?? ''),
      pinned_top3_date: '',
      note: '',
      version: 1,
      completed_at: '',
      created_at: op.queuedAt,
      updated_at: op.queuedAt,
    };
    next.weekTasks = [created, ...next.weekTasks];
    next.stats.openWeekCount += 1;
    next.stats.totalWeekCount += 1;
  } else if (op.actionName === 'event.create') {
    const tempId = op.tempId ?? `offline_evt_${op.idempotencyKey}`;
    const startDate = String(op.payload.startDate ?? snapshot.today);
    if (startDate === snapshot.today) {
      if (next.todayEvents.some((e) => e.id === tempId)) {
        return next;
      }
      next.todayEvents = [
        ...next.todayEvents,
        {
          id: tempId,
          kind: 'event',
          masterId: tempId,
          projectId: null,
          title: String(op.payload.title ?? '新建日程'),
          startDate,
          endDate: String(op.payload.endDate ?? startDate),
          startTime: String(op.payload.startTime ?? ''),
          endTime: String(op.payload.endTime ?? ''),
          allDay: Boolean(op.payload.allDay),
          category: 'work',
          location: '',
          meetingUrl: '',
          rrule: String(op.payload.rrule ?? ''),
          note: '',
          source: 'manual',
          readOnly: false,
          isRecurringInstance: false,
          version: 1,
        },
      ];
    }
  }

  return next;
}

export interface ReplayResult {
  replayed: number;
  conflicts: number;
  needsAttention: number;
  authPaused: boolean;
  remaining: number;
  networkError: boolean;
  storageError?: string;
  backoffUntil?: number;
}

const activeReplays = new Map<string, Promise<ReplayResult>>();
const replayStateKey = (identity?: WidgetIdentityKey | null) =>
  identity ? `wb_widget_replay_state:${normalizePartitionKey(identity)}` : '';

export interface PersistedReplayState {
  authPaused?: boolean;
  backoffUntil?: number;
  failures?: number;
  stateVersion?: number;
}

function readJsonRecord<T>(key: string): T {
  if (!key) return {} as T;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {} as T;
    const parsed = JSON.parse(raw) as T;
    return parsed && typeof parsed === 'object' ? parsed : ({} as T);
  } catch {
    return {} as T;
  }
}

function writeJsonOrRemove(
  key: string,
  value: unknown,
  remove: boolean,
  fallbackError: string
): StorageWriteResult {
  try {
    if (remove) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : fallbackError };
  }
}

export function loadReplayState(identity?: WidgetIdentityKey | null): PersistedReplayState {
  return readJsonRecord<PersistedReplayState>(replayStateKey(identity));
}

export function saveReplayState(
  identity: WidgetIdentityKey | null | undefined,
  state: PersistedReplayState
): StorageWriteResult {
  const key = replayStateKey(identity);
  if (!key) return { ok: true };
  if (!state.authPaused && !state.backoffUntil && !state.failures) {
    return writeJsonOrRemove(key, state, true, '本地重试状态写入失败');
  }
  const nextVersion = typeof state.stateVersion === 'number' && Number.isFinite(state.stateVersion)
    ? state.stateVersion
    : Date.now();
  return writeJsonOrRemove(
    key,
    { ...state, stateVersion: nextVersion },
    false,
    '本地重试状态写入失败'
  );
}

export function clearReplayState(identity?: WidgetIdentityKey | null): void {
  saveReplayState(identity, {});
}

/**
 * Replays queued offline operations sequentially in FIFO order using idempotency keys.
 * - Single-flight per identity partition.
 * - Web Locks guard queue read-modify-write only; NEVER held during network awaits.
 * - Completion re-reads the queue and removes ONLY confirmed idempotencyKeys, preserving concurrent enqueues.
 * - 401/403 pauses replay for re-authentication without dropping queued ops.
 * - 429/5xx/network stops replay and preserves remaining ops for backoff retry.
 * - 409 / unfixable 4xx stays in queue marked `needs_attention` (never lied about as merged).
 */
const CLAIM_LEASE_MS = 30_000;
const claimKey = (identity?: WidgetIdentityKey | null) =>
  identity ? `wb_widget_replay_claims:${normalizePartitionKey(identity)}` : '';

type ReplayClaims = Record<string, { owner: string; leaseUntil: number }>;

function readClaims(identity?: WidgetIdentityKey | null): ReplayClaims {
  return readJsonRecord<ReplayClaims>(claimKey(identity));
}

function writeClaims(
  identity: WidgetIdentityKey | null | undefined,
  claims: ReplayClaims
): StorageWriteResult {
  const key = claimKey(identity);
  if (!key) return { ok: true };
  return writeJsonOrRemove(key, claims, Object.keys(claims).length === 0, '认领状态写入失败');
}

export async function replayPendingQueue(options: {
  identity?: WidgetIdentityKey | null;
  executeOp: (op: OfflineQueuedOp) => Promise<{ ok: boolean; status: number; error?: string }>;
  allowAfterAuth?: boolean;
  forceRetry?: boolean;
  signal?: AbortSignal;
}): Promise<ReplayResult> {
  const identity = options.identity ?? null;
  const flightKey = lockNameForIdentity(identity);
  const existing = activeReplays.get(flightKey);
  if (existing) return existing;

  const run = (async (): Promise<ReplayResult> => {
    const claimOwner = makeIdempotencyKey('claim');
    const persisted = loadReplayState(identity);
    const initialQueue = await withQueueWriteLock(identity, () => loadPendingQueue(identity));
    const needsAttention = initialQueue.filter((op) => op.status === 'needs_attention').length;
    const runnableKeys = initialQueue
      .filter((op) => op.status !== 'needs_attention')
      .map((op) => op.idempotencyKey);
    const emptyBatch = {
      replayed: 0,
      needsAttention,
      remaining: initialQueue.length,
    };
    if (runnableKeys.length === 0) {
      // Strictly read-only when no runnable item exists and no claim was acquired.
      return {
        ...emptyBatch,
        conflicts: initialQueue.length,
        authPaused: Boolean(persisted.authPaused),
        networkError: false,
      };
    }
    if (persisted.authPaused && !options.allowAfterAuth) {
      return { ...emptyBatch, conflicts: 0, authPaused: true, networkError: false };
    }
    if (!options.forceRetry && persisted.backoffUntil && persisted.backoffUntil > Date.now()) {
      return {
        ...emptyBatch,
        conflicts: 0,
        authPaused: false,
        networkError: true,
        backoffUntil: persisted.backoffUntil,
      };
    }

    let replayed = 0;
    let conflicts = 0;
    let authPaused = false;
    let networkError = false;
    let backoffUntil: number | undefined;
    let stateStorageError: string | undefined;
    let stateVersionSeq = Math.max(Date.now(), (persisted.stateVersion ?? 0) + 1);
    const nextStateVersion = () => {
      stateVersionSeq = Math.max(Date.now(), stateVersionSeq + 1);
      return stateVersionSeq;
    };
    const persistBackoffLocked = () => {
      const latestState = loadReplayState(identity);
      const failures = (latestState.failures ?? 0) + 1;
      backoffUntil = Date.now() + Math.min(30_000, 1500 * 2 ** (failures - 1));
      const savedState = saveReplayState(identity, {
        failures,
        backoffUntil,
        stateVersion: nextStateVersion(),
      });
      if (!savedState.ok) stateStorageError = savedState.error;
    };
    // Only clear pause/backoff observed when this claim began; never overwrite newer window state.
    const clearObservedReplayState = (observedStateVersion?: number) => {
      const latestState = loadReplayState(identity);
      if (
        latestState.stateVersion === observedStateVersion &&
        (latestState.authPaused || latestState.backoffUntil || latestState.failures)
      ) {
        const cleared = saveReplayState(identity, {});
        if (!cleared.ok && !stateStorageError) stateStorageError = cleared.error;
      }
    };
    const saveQueueOrRecordError = (next: OfflineQueuedOp[]): boolean => {
      const saved = savePendingQueue(next, identity);
      if (!saved.ok) stateStorageError = saved.error || '本地离线队列写回失败';
      return saved.ok;
    };

    for (const idempotencyKey of runnableKeys) {
      if (options.signal?.aborted) {
        networkError = true;
        break;
      }
      // Cross-window claim inside Web Lock; preserve strict FIFO (never skip a claimed head);
      // recheck persisted pause/backoff inside the lock; release lock before network await.
      const claimStep = await withQueueWriteLock(identity, () => {
        if (options.signal?.aborted) return { kind: 'aborted' as const };
        const latestState = loadReplayState(identity);
        if (latestState.authPaused && !options.allowAfterAuth) return { kind: 'auth_paused' as const };
        if (latestState.backoffUntil && latestState.backoffUntil > Date.now() && !options.forceRetry && !options.allowAfterAuth) {
          return { kind: 'backoff' as const, backoffUntil: latestState.backoffUntil };
        }
        const latest = loadPendingQueue(identity);
        const head = latest.find((o) => o.status !== 'needs_attention');
        if (!head) return { kind: 'empty' as const };
        if (head.idempotencyKey !== idempotencyKey) {
          // Queue head changed or an earlier item is still ahead; stop to preserve FIFO.
          return { kind: 'head_blocked' as const };
        }
        const now = Date.now();
        const claims = readClaims(identity);
        for (const [k, v] of Object.entries(claims)) {
          if (!v || v.leaseUntil <= now) delete claims[k];
        }
        if (claims[idempotencyKey] && claims[idempotencyKey].owner !== claimOwner) {
          return { kind: 'head_blocked' as const };
        }
        claims[idempotencyKey] = { owner: claimOwner, leaseUntil: now + CLAIM_LEASE_MS };
        const claimSaved = writeClaims(identity, claims);
        if (!claimSaved.ok) {
          stateStorageError = claimSaved.error || '认领状态写入失败';
          return { kind: 'storage_error' as const };
        }
        return {
          kind: 'claimed' as const,
          op: head,
          observedStateVersion: latestState.stateVersion,
        };
      });
      if (claimStep.kind === 'aborted') { networkError = true; break; }
      if (claimStep.kind === 'auth_paused') { authPaused = true; break; }
      if (claimStep.kind === 'backoff') { backoffUntil = claimStep.backoffUntil; networkError = true; break; }
      if (claimStep.kind !== 'claimed') break;
      const claimedOp = claimStep.op;
      const observedStateVersion = claimStep.observedStateVersion;
      const renewMs = Math.max(1_000, Math.floor(CLAIM_LEASE_MS / 3));
      let renewStopped = false;
      const renewTimer = setInterval(() => {
        if (renewStopped) return;
        void withQueueWriteLock(identity, () => {
          if (renewStopped) return;
          const claims = readClaims(identity);
          if (claims[claimedOp.idempotencyKey]?.owner === claimOwner) {
            claims[claimedOp.idempotencyKey] = { owner: claimOwner, leaseUntil: Date.now() + CLAIM_LEASE_MS };
            const saved = writeClaims(identity, claims);
            if (!saved.ok) stateStorageError = saved.error || '认领续租写入失败';
          }
        });
      }, renewMs);
      const withOwnedClaimLocked = (
        fn: () => void,
        requireUnexpired = true
      ): Promise<{ owned: true } | { owned: false }> =>
        withQueueWriteLock(identity, () => {
          const nowCheck = Date.now();
          const claims = readClaims(identity);
          const entry = claims[claimedOp.idempotencyKey];
          const stillOwned = Boolean(
            entry && entry.owner === claimOwner && (!requireUnexpired || entry.leaseUntil > nowCheck)
          );
          if (!stillOwned) {
            return { owned: false as const };
          }
          delete claims[claimedOp.idempotencyKey];
          const released = writeClaims(identity, claims);
          if (!released.ok && !stateStorageError) {
            stateStorageError = released.error || '释放认领写入失败';
          }
          fn();
          return { owned: true as const };
        });
      try {
        if (options.signal?.aborted) {
          await withOwnedClaimLocked(() => undefined, false);
          networkError = true;
          break;
        }
        const res = await options.executeOp(claimedOp);
        if (options.signal?.aborted) {
          await withOwnedClaimLocked(() => undefined);
          networkError = true;
          break;
        }
        if (res.ok) {
          let savedOk = true;
          const lockRes = await withOwnedClaimLocked(() => {
            const next = loadPendingQueue(identity).filter(
              (op) => op.idempotencyKey !== claimedOp.idempotencyKey
            );
            savedOk = saveQueueOrRecordError(next);
            if (savedOk) clearObservedReplayState(observedStateVersion);
          });
          if (!lockRes.owned || !savedOk) {
            // Lost claim or lease expired: preserve latest persisted state untouched.
            break;
          }
          replayed += 1;
        } else if (res.status === 401 || res.status === 403) {
          const lockRes = await withOwnedClaimLocked(() => {
            const savedState = saveReplayState(identity, { authPaused: true, stateVersion: nextStateVersion() });
            if (!savedState.ok) stateStorageError = savedState.error;
          });
          if (!lockRes.owned) break;
          authPaused = true;
          break;
        } else if (res.status === 409 || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
          let savedOk = true;
          const update = {
            lastError: res.error || (res.status === 409 ? '服务端版本冲突，请人工核对' : `请求被拒绝 (${res.status})，请人工处理`),
            attempts: (claimedOp.attempts ?? 0) + 1,
          };
          const lockRes = await withOwnedClaimLocked(() => {
            const next = loadPendingQueue(identity).map((op) =>
              op.idempotencyKey === claimedOp.idempotencyKey
                ? { ...op, status: 'needs_attention' as const, lastError: update.lastError, attempts: update.attempts }
                : op
            );
            savedOk = saveQueueOrRecordError(next);
            // Re-auth succeeded and server answered with a non-auth business 409/4xx:
            // clear the observed old authPaused while preserving any newer window state.
            if (savedOk && options.allowAfterAuth) clearObservedReplayState(observedStateVersion);
          });
          if (!lockRes.owned || !savedOk) break;
          conflicts += 1;
        } else {
          const lockRes = await withOwnedClaimLocked(persistBackoffLocked);
          if (!lockRes.owned) break;
          networkError = true;
          break;
        }
      } catch {
        const lockRes = await withOwnedClaimLocked(persistBackoffLocked);
        if (!lockRes.owned) break;
        networkError = true;
        break;
      } finally {
        renewStopped = true;
        clearInterval(renewTimer);
      }
    }

    // End-of-batch is strictly read-only: never overwrite queue or replayState outside claim ownership.
    const updatedQueue = await withQueueWriteLock(identity, () => {
      const latestState = loadReplayState(identity);
      if (latestState.authPaused && !authPaused) {
        authPaused = true;
      }
      return { queue: loadPendingQueue(identity) };
    });

    const storageError = stateStorageError;
    return {
      replayed,
      conflicts,
      needsAttention: updatedQueue.queue.filter((op) => op.status === 'needs_attention').length,
      authPaused,
      remaining: updatedQueue.queue.length,
      networkError,
      storageError,
      backoffUntil,
    };
  })();

  activeReplays.set(flightKey, run);
  try {
    return await run;
  } finally {
    activeReplays.delete(flightKey);
  }
}
