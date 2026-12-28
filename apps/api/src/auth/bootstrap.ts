import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  BootstrapAssistPreviewRequestSchema,
  BootstrapOwnerRequestSchema,
  type BootstrapMode,
  type BootstrapStatusResponse,
  type ModuleFlags,
  type User,
} from '@workbench/shared';
import { nowIso } from '../db/client.js';
import { DomainError } from '../db/repositories.js';
import { randomTokenHex, sha256Hex, timingSafeStringEqual } from './crypto.js';
import type { WorkbenchEdition } from './middleware.js';
import {
  createSession,
  createUser,
  persistStandaloneOwnerBinding,
  resolveStandaloneOwner,
  STANDALONE_LOCK_SETTING_KEY,
} from './service.js';

const DEFAULT_CODE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_TICKET_TTL_MS = 10 * 60 * 1000;
const FORBIDDEN_ASSIST_KEYS = new Set([
  'password', 'confirmpassword', 'newpassword', 'currentpassword', 'passcode', 'secret', 'apikey', 'pwd',
]);

export interface BootstrapOptions {
  instanceId?: string;
  deployerCode?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  codeTtlMs?: number;
  ticketTtlMs?: number;
  now?: () => number;
}

interface TicketState {
  ticketHash: string;
  expiresAtMs: number;
  cancelled: boolean;
  consumed: boolean;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function maskUsername(username: string): string {
  const trimmed = username.trim();
  return trimmed.length <= 2 ? `${trimmed[0] ?? '*'}*` : `${trimmed[0]}***${trimmed[trimmed.length - 1]}`;
}

function hasUsers(db: DatabaseSync): boolean {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number } | undefined)?.n ?? 0) > 0;
}

function normalizeModuleSwitches(input?: Partial<ModuleFlags>): ModuleFlags {
  return {
    calendar: input?.calendar ?? true,
    news: input?.news === true,
    learning: input?.learning === true,
    apps: input?.apps ?? true,
  };
}

function containsForbiddenSecretKey(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 5) return false;
  if (Array.isArray(value)) return value.some((item) => containsForbiddenSecretKey(item, depth + 1));
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_ASSIST_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''))) return true;
    if (containsForbiddenSecretKey(nested, depth + 1)) return true;
  }
  return false;
}

export class BootstrapDeployerGate {
  readonly instanceId: string;
  private readonly now: () => number;
  private readonly ticketTtlMs: number;
  private readonly codeHash: string;
  private readonly codeExpiresAtMs: number;
  private readonly generatedCodePath: string | null = null;
  private codeConsumed = false;
  private activeTicket: TicketState | null = null;

  constructor(options: BootstrapOptions = {}) {
    const env = options.env ?? process.env;
    this.now = options.now ?? (() => Date.now());
    this.instanceId = (options.instanceId ?? env.WB_INSTANCE_ID ?? `inst_${randomTokenHex(8)}`).trim();
    const codeTtlMs = options.codeTtlMs ?? parsePositiveInt(env.WB_DEPLOYER_CODE_TTL_MS, DEFAULT_CODE_TTL_MS);
    this.ticketTtlMs = options.ticketTtlMs ?? parsePositiveInt(env.WB_BOOTSTRAP_TICKET_TTL_MS, DEFAULT_TICKET_TTL_MS);

    let plainCode = options.deployerCode?.trim() || env.WB_DEPLOYER_CODE?.trim() || '';
    const codeFile = env.WB_DEPLOYER_CODE_FILE?.trim();
    if (!plainCode && codeFile && existsSync(codeFile)) plainCode = readFileSync(codeFile, 'utf8').trim();
    const generated = !plainCode;
    if (!plainCode) plainCode = `wbdep_${randomTokenHex(12)}`;
    this.codeHash = sha256Hex(plainCode);
    this.codeExpiresAtMs = this.now() + codeTtlMs;

    if (generated && options.dataDir) {
      mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
      const outPath = join(options.dataDir, 'bootstrap-deployer-code.txt');
      this.generatedCodePath = outPath;
      writeFileSync(
        outPath,
        `instance_id=${this.instanceId}\ncode=${plainCode}\nexpires_at=${new Date(this.codeExpiresAtMs).toISOString()}\n`,
        { encoding: 'utf8', mode: 0o600 }
      );
      chmodSync(outPath, 0o600);
    }
  }

  verifyCode(db: DatabaseSync, code: string, providedInstanceId?: string) {
    if (hasUsers(db)) throw new DomainError(409, 'already_initialized', '实例已完成初始化，已有账号，请直接登录');
    if (providedInstanceId && providedInstanceId.trim() !== this.instanceId) {
      throw new DomainError(403, 'cross_instance_rejected', '该验证请求不属于当前实例');
    }
    if (this.codeConsumed) throw new DomainError(409, 'deployer_code_used', '部署者验证码已被使用，无法重复领取');
    const currentMs = this.now();
    if (currentMs >= this.codeExpiresAtMs) {
      throw new DomainError(410, 'deployer_code_expired', '部署者验证码已过期，请重新生成');
    }
    if (!timingSafeStringEqual(sha256Hex(code.trim()), this.codeHash)) {
      throw new DomainError(403, 'deployer_code_invalid', '部署者验证码无效，请重新验证');
    }
    const bootstrapTicket = `bkt_${this.instanceId}.${randomTokenHex(24)}`;
    const expiresAtMs = currentMs + this.ticketTtlMs;
    this.activeTicket = { ticketHash: sha256Hex(bootstrapTicket), expiresAtMs, cancelled: false, consumed: false };
    return { bootstrapTicket, instanceId: this.instanceId, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  validateTicket(ticket: string | undefined, providedInstanceId?: string): void {
    if (!ticket || !ticket.trim()) {
      throw new DomainError(403, 'deployer_verification_required', '云端实例首次建号前必须先完成部署者验证');
    }
    const trimmed = ticket.trim();
    const prefixMatch = /^bkt_([^.]+)\.[a-f0-9]+$/i.exec(trimmed);
    if (!prefixMatch) throw new DomainError(403, 'bootstrap_ticket_invalid', '部署者验证票据无效，请重新验证');
    if (prefixMatch[1] !== this.instanceId || (providedInstanceId && providedInstanceId.trim() !== this.instanceId)) {
      throw new DomainError(403, 'cross_instance_rejected', '该验证票据属于其他实例，无法用于当前实例');
    }
    if (!this.activeTicket || !timingSafeStringEqual(sha256Hex(trimmed), this.activeTicket.ticketHash)) {
      throw new DomainError(403, 'bootstrap_ticket_invalid', '部署者验证票据无效，请重新验证');
    }
    if (this.activeTicket.consumed || this.codeConsumed) {
      throw new DomainError(409, 'bootstrap_ticket_used', '该部署者验证已完成使用，不可重复领取');
    }
    if (this.activeTicket.cancelled) throw new DomainError(401, 'bootstrap_ticket_cancelled', '部署者验证已取消，请重新验证');
    if (this.now() >= this.activeTicket.expiresAtMs) {
      throw new DomainError(410, 'bootstrap_ticket_expired', '部署者验证已过期，请重新验证');
    }
  }

  cancelTicket(ticket?: string): boolean {
    if (!this.activeTicket) return false;
    if (ticket && !timingSafeStringEqual(sha256Hex(ticket.trim()), this.activeTicket.ticketHash)) return false;
    this.activeTicket.cancelled = true;
    return true;
  }

  markCompleted(): void {
    this.codeConsumed = true;
    if (this.activeTicket) this.activeTicket.consumed = true;
    if (this.generatedCodePath) {
      try { unlinkSync(this.generatedCodePath); } catch { /* already removed */ }
    }
  }
}

export function inspectBootstrapStatus(
  db: DatabaseSync,
  options: { mode: BootstrapMode; edition: WorkbenchEdition; deployerGate?: BootstrapDeployerGate }
): BootstrapStatusResponse {
  if (!hasUsers(db)) {
    return {
      ok: true,
      needsBootstrap: true,
      state: 'needs_bootstrap',
      mode: options.mode,
      deployerVerificationRequired: options.mode === 'cloud',
      canAssistNonSecretSteps: true,
      ...(options.mode === 'cloud' && options.deployerGate ? { instanceId: options.deployerGate.instanceId } : {}),
    };
  }
  const base: BootstrapStatusResponse = {
    ok: true,
    needsBootstrap: false,
    state: 'initialized',
    mode: options.mode,
    deployerVerificationRequired: false,
    canAssistNonSecretSteps: false,
  };
  if (options.mode === 'standalone') {
    const owner = resolveStandaloneOwner(db, { autoBindUnique: false, edition: options.edition });
    if (owner.status === 'ambiguous') {
      return { ...base, state: 'ambiguous_owner', recoveryHint: '检测到多个活跃管理员，请在本地使用密码登录以确认机主身份' };
    }
    if (owner.status === 'disabled' || owner.status === 'none') {
      return { ...base, state: 'owner_disabled', recoveryHint: '本地机主账号已停用或不可用，请按本地恢复指引重新启用机主，切勿覆盖原数据' };
    }
    if (owner.status === 'error') {
      return { ...base, state: 'owner_error', recoveryHint: '本地机主绑定状态异常，请使用本地恢复流程修复' };
    }
  }
  return base;
}

export function previewAssistBootstrapDraft(
  db: DatabaseSync,
  raw: unknown,
  options: { mode: BootstrapMode; deployerGate?: BootstrapDeployerGate }
) {
  if (hasUsers(db)) throw new DomainError(409, 'already_initialized', '实例已完成初始化，已有账号，请直接登录');
  if (containsForbiddenSecretKey(raw)) {
    throw new DomainError(400, 'password_not_allowed_in_assist', '助手协助步骤严禁传入密码或敏感凭据，请在本地安全表单中由本人直接输入');
  }
  const parsed = BootstrapAssistPreviewRequestSchema.safeParse(raw);
  if (!parsed.success) throw new DomainError(400, 'validation_error', '请填写有效的账号名等非秘密引导选项');
  if (options.mode === 'cloud') options.deployerGate?.validateTicket(parsed.data.bootstrapTicket, parsed.data.instanceId);
  const username = parsed.data.username.trim();
  if (!username) throw new DomainError(400, 'validation_error', '请输入用户名');
  return {
    draft: {
      username,
      displayName: (parsed.data.displayName ?? '').trim() || username,
      enablePasscodeLock: Boolean(parsed.data.enablePasscodeLock),
      moduleSwitches: normalizeModuleSwitches(parsed.data.moduleSwitches),
    },
    passwordHandledLocally: true as const,
  };
}

export interface BootstrapOwnerResult {
  user: User;
  sessionId: string;
  csrfToken: string;
  expiresAt: string;
  mode: BootstrapMode;
  moduleSwitches: ModuleFlags;
  assistSummary: { completed: true; mode: BootstrapMode; maskedUsername: string };
}

export function bootstrapOwnerAccount(
  db: DatabaseSync,
  raw: unknown,
  options: { mode: BootstrapMode; edition: WorkbenchEdition; userAgent?: string; deployerGate?: BootstrapDeployerGate }
): BootstrapOwnerResult {
  if (hasUsers(db)) throw new DomainError(409, 'already_initialized', '实例已完成初始化，已有账号，请直接登录');
  const parsed = BootstrapOwnerRequestSchema.safeParse(raw);
  if (!parsed.success) throw new DomainError(400, 'validation_error', '请填写完整的首次建号信息');
  const data = parsed.data;
  const username = data.username.trim();
  if (!username) throw new DomainError(400, 'validation_error', '请输入用户名');
  const displayName = (data.displayName ?? '').trim() || username;
  if (options.mode === 'cloud') options.deployerGate?.validateTicket(data.bootstrapTicket, data.instanceId);

  const hasPassword = typeof data.password === 'string' && data.password.length > 0;
  const hasConfirm = typeof data.confirmPassword === 'string' && data.confirmPassword.length > 0;
  let finalPassword: string;
  let passcodeConfigured = false;
  let passcodeEnabled = false;

  if (options.mode === 'cloud') {
    if (!hasPassword || (data.password as string).length < 8) {
      throw new DomainError(400, 'validation_error', '云端机主密码至少需要 8 位');
    }
    if (data.password !== data.confirmPassword) throw new DomainError(400, 'validation_error', '两次输入的密码不一致，请重新确认');
    finalPassword = data.password as string;
    passcodeConfigured = true;
  } else if (hasPassword || hasConfirm || data.enablePasscodeLock === true) {
    if (!hasPassword || (data.password as string).length < 6) throw new DomainError(400, 'validation_error', '密码至少需要 6 位');
    if (data.password !== data.confirmPassword) throw new DomainError(400, 'validation_error', '两次输入的密码不一致，请重新确认');
    finalPassword = data.password as string;
    passcodeConfigured = true;
    passcodeEnabled = data.enablePasscodeLock === true;
  } else {
    finalPassword = randomTokenHex(18);
  }

  const moduleSwitches = normalizeModuleSwitches(data.moduleSwitches);
  const via = data.via ?? 'manual';
  const maskedUsername = maskUsername(username);
  let createdUser: User;
  let session: { sessionId: string; csrfToken: string; expiresAt: string };

  db.exec('BEGIN IMMEDIATE');
  try {
    const superAdmins = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'super_admin'").get() as { n: number } | undefined)?.n ?? 0
    );
    if (hasUsers(db) || superAdmins > 0) {
      throw new DomainError(409, 'already_initialized', '实例已完成初始化，已有账号，请直接登录');
    }
    createdUser = createUser(db, { username, displayName, password: finalPassword, role: 'super_admin', moduleFlags: moduleSwitches });
    if (options.mode === 'standalone') {
      persistStandaloneOwnerBinding(db, createdUser.id);
      db.prepare(
        `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      ).run(createdUser.id, STANDALONE_LOCK_SETTING_KEY, JSON.stringify({ enabled: passcodeEnabled, configured: passcodeConfigured }), nowIso());
    }
    session = createSession(db, createdUser.id, options.userAgent ?? '', undefined, options.mode === 'standalone');
    db.prepare(
      `INSERT INTO audit_logs (tenant_id, actor_id, via, action_name, target_type, target_id, ok, summary_zh, detail_json, created_at)
       VALUES ('default', ?, ?, 'auth.bootstrap', 'user', ?, 1, '完成首次机主账号初始化', ?, ?)`
    ).run(
      createdUser.id,
      via === 'assisted' ? 'bootstrap_assisted' : 'bootstrap_manual',
      createdUser.id,
      JSON.stringify({ mode: options.mode, via, maskedUsername, passcodeEnabled, moduleSwitches }),
      nowIso()
    );
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }

  options.deployerGate?.markCompleted();
  return {
    user: createdUser,
    sessionId: session.sessionId,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt,
    mode: options.mode,
    moduleSwitches,
    assistSummary: { completed: true, mode: options.mode, maskedUsername },
  };
}
