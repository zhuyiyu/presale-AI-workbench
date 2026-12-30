import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  defaultAiLimitsForRole,
  defaultAiPolicyForRole,
  defaultModuleFlagsForRole,
  type Actor,
  type AiLimits,
  type AiPolicy,
  type ModuleFlags,
  type SystemRole,
  type TokenScope,
  type User,
} from '@workbench/shared';
import { nowIso } from '../db/client.js';
import type { WorkbenchEdition } from './middleware.js';
import {
  DomainError,
  getUserById,
  getUserByUsername,
  mapUserRow,
  mapUserRowForEdition,
  safeJsonParse,
  serializeStoredUserAiPolicy,
  type DbUserRow,
} from '../db/repositories.js';
import {
  generateApiToken,
  generateId,
  hashPassword,
  randomTokenHex,
  sha256Hex,
  verifyPassword,
} from './crypto.js';

export const SESSION_COOKIE_NAME = 'wb_session';
export const DEFAULT_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const STANDALONE_OWNER_BINDING_KEY = '__standalone_owner_binding';
export const STANDALONE_LOCK_SETTING_KEY = 'standalone_lock';

export type StandaloneOwnerResolution =
  | { status: 'bound'; user: User }
  | { status: 'ambiguous' }
  | { status: 'disabled'; ownerUserId: string }
  | { status: 'none' }
  | { status: 'error' };

export interface CreateUserInput {
  id?: string;
  username: string;
  displayName?: string;
  password: string;
  role: SystemRole;
  moduleFlags?: Partial<ModuleFlags>;
  aiPolicy?: Partial<AiPolicy>;
}

export interface BootstrapAdminOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  standaloneDesktop?: boolean;
  edition?: WorkbenchEdition;
}

export interface BootstrapAdminResult {
  created: boolean;
  user: User;
  initPasswordFile?: string;
}

export function createUser(db: DatabaseSync, input: CreateUserInput): User {
  const username = input.username.trim();
  if (!username) throw new DomainError(400, 'validation_error', '请输入用户名');
  if (!input.password || input.password.length < 6) {
    throw new DomainError(400, 'validation_error', '密码至少需要 6 位');
  }
  const existing = getUserByUsername(db, username);
  if (existing) {
    throw new DomainError(409, 'validation_error', `用户名「${username}」已存在`);
  }

  const id = input.id ?? generateId('usr');
  const ts = nowIso();
  const moduleFlags: ModuleFlags = {
    ...defaultModuleFlagsForRole(input.role),
    ...(input.moduleFlags ?? {}),
  };
  const aiPolicy: AiPolicy = {
    ...defaultAiPolicyForRole(input.role),
    ...(input.aiPolicy ?? {}),
  };
  // Secure default: newly created super_admin accounts start with host enhancements off;
  // aiLimits remain true so an administrator can explicitly opt in later.
  if (input.role === 'super_admin') {
    if (typeof input.aiPolicy?.hostMemory !== 'boolean') aiPolicy.hostMemory = false;
    if (typeof input.aiPolicy?.hostDocs !== 'boolean') aiPolicy.hostDocs = false;
  }
  const aiLimits: AiLimits = defaultAiLimitsForRole(input.role);
  // Admin-provided creation policy is also the admin ceiling: an explicit boolean passed at
  // account creation must not be re-openable through user self-service preferences.
  if (input.aiPolicy) {
    if (typeof input.aiPolicy.chat === 'boolean') {
      aiPolicy.chat = input.aiPolicy.chat;
      aiLimits.chat = input.aiPolicy.chat;
    }
    if (typeof input.aiPolicy.directWrite === 'boolean') {
      aiPolicy.directWrite = input.aiPolicy.directWrite;
      aiLimits.directWrite = input.aiPolicy.directWrite;
    }
    if (typeof input.aiPolicy.hostMemory === 'boolean') {
      aiPolicy.hostMemory = input.aiPolicy.hostMemory;
      aiLimits.hostMemory = input.aiPolicy.hostMemory;
    }
    if (typeof input.aiPolicy.hostDocs === 'boolean') {
      aiPolicy.hostDocs = input.aiPolicy.hostDocs;
      aiLimits.hostDocs = input.aiPolicy.hostDocs;
    }
  }
  // Hardcode safety: non-super_admin cannot persist hostMemory / hostDocs = true
  if (input.role !== 'super_admin') {
    aiPolicy.hostMemory = false;
    aiPolicy.hostDocs = false;
    aiLimits.hostMemory = false;
    aiLimits.hostDocs = false;
  }

  db.prepare(
    `INSERT INTO users (
       id, username, display_name, password_hash, role, status,
       module_flags_json, ai_policy_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`
  ).run(
    id,
    username,
    input.displayName ?? username,
    hashPassword(input.password),
    input.role,
    JSON.stringify(moduleFlags),
    serializeStoredUserAiPolicy(aiPolicy, aiLimits),
    ts,
    ts
  );

  const row = getUserById(db, id);
  if (!row) throw new DomainError(500, 'internal_error', 'Failed to load created user');
  return mapUserRow(row);
}

export function persistStandaloneOwnerBinding(db: DatabaseSync, userId: string): void {
  const ts = nowIso();
  db.prepare('DELETE FROM user_settings WHERE setting_key = ?').run(STANDALONE_OWNER_BINDING_KEY);
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, ?, ?, ?)`
  ).run(userId, STANDALONE_OWNER_BINDING_KEY, JSON.stringify({ ownerUserId: userId, boundAt: ts }), ts);
}

/**
 * Inserts the initial owner binding only when no binding row exists, preserving any existing
 * binding (including its boundAt/updated_at). With requireUniqueActiveSuperAdmin, the insert is
 * additionally gated atomically on there being exactly one active super_admin matching userId.
 */
export function insertStandaloneOwnerBindingIfAbsent(
  db: DatabaseSync,
  userId: string,
  options: { requireUniqueActiveSuperAdmin?: boolean } = {}
): boolean {
  const ts = nowIso();
  const requireUnique = options.requireUniqueActiveSuperAdmin === true;
  const uniqueGuardSql = requireUnique
    ? `
       AND (SELECT COUNT(*) FROM users WHERE role = 'super_admin' AND status = 'active') = 1
       AND EXISTS (
         SELECT 1 FROM users WHERE id = ? AND role = 'super_admin' AND status = 'active'
       )`
    : '';
  const params: string[] = [
    userId,
    STANDALONE_OWNER_BINDING_KEY,
    JSON.stringify({ ownerUserId: userId, boundAt: ts }),
    ts,
    STANDALONE_OWNER_BINDING_KEY,
  ];
  if (requireUnique) params.push(userId);
  const res = db
    .prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM user_settings WHERE setting_key = ?
       )${uniqueGuardSql}`
    )
    .run(...params);
  return Number(res.changes ?? 0) > 0;
}

/**
 * Resolves the fixed standalone owner super_admin without drifting to another admin.
 * - If bound: returns bound active super_admin, or 'disabled' if missing/inactive/demoted.
 * - If unbound: auto-binds only when there is a single active super_admin; refuses to guess
 *   among multiple active super_admins ('ambiguous').
 */
export function resolveStandaloneOwner(
  db: DatabaseSync,
  options: { autoBindUnique?: boolean; edition?: WorkbenchEdition } = {}
): StandaloneOwnerResolution {
  const edition = options.edition ?? 'personal';
  let bindingRows: Array<{ user_id: string; value_json: string }>;
  try {
    bindingRows = db
      .prepare('SELECT user_id, value_json FROM user_settings WHERE setting_key = ?')
      .all(STANDALONE_OWNER_BINDING_KEY) as Array<{ user_id: string; value_json: string }>;
  } catch {
    return { status: 'error' };
  }
  if (bindingRows.length > 1) return { status: 'error' };
  if (bindingRows.length === 1) {
    const raw = bindingRows[0]!;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.value_json);
    } catch {
      return { status: 'error' };
    }
    const ownerUserId =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).ownerUserId
        : null;
    if (typeof ownerUserId !== 'string' || !ownerUserId.trim()) {
      return { status: 'error' };
    }
    const row = getUserById(db, ownerUserId.trim());
    if (!row || row.status !== 'active' || row.role !== 'super_admin') {
      return { status: 'disabled', ownerUserId: ownerUserId.trim() };
    }
    return { status: 'bound', user: mapUserRowForEdition(row, edition) };
  }

  let activeAdmins: DbUserRow[];
  try {
    activeAdmins = db
      .prepare(
        "SELECT * FROM users WHERE role = 'super_admin' AND status = 'active' ORDER BY created_at ASC"
      )
      .all() as unknown as DbUserRow[];
  } catch {
    return { status: 'error' };
  }
  if (activeAdmins.length === 0) return { status: 'none' };
  if (activeAdmins.length > 1) return { status: 'ambiguous' };

  const unique = activeAdmins[0]!;
  if (options.autoBindUnique !== false) {
    insertStandaloneOwnerBindingIfAbsent(db, unique.id, { requireUniqueActiveSuperAdmin: true });
  }
  return { status: 'bound', user: mapUserRowForEdition(unique, edition) };
}

export function clearAllSessions(db: DatabaseSync): number {
  const res = db.prepare('DELETE FROM sessions').run();
  return Number(res.changes ?? 0);
}

/**
 * Ensures at least one super_admin exists on startup:
 * - Standalone Desktop mode (WB_STANDALONE_DESKTOP=1): empty databases must be initialized through
 *   the first-use endpoints (manual or agent-setup); this helper only backfills a legacy non-empty
 *   database that already has users but no active super_admin, and pins the local owner binding.
 * - Cloud/Docker mode: reads WB_INIT_ADMIN_USER / WB_INIT_ADMIN_PASSWORD_FILE,
 *   or generates a strong random password and writes dataDir/init-admin.txt (chmod 0600).
 */
export function ensureInitialSuperAdmin(
  db: DatabaseSync,
  options: BootstrapAdminOptions = {}
): BootstrapAdminResult {
  if (options.standaloneDesktop) {
    const edition = options.edition ?? 'personal';
    const resolved = resolveStandaloneOwner(db, { autoBindUnique: true, edition });
    if (resolved.status === 'bound') {
      return { created: false, user: resolved.user };
    }
    if (resolved.status === 'disabled') {
      throw new DomainError(403, 'standalone_owner_disabled', '本地机主账号已停用或不可用，请使用本地恢复流程重新启用或恢复机主账号');
    }
    if (resolved.status === 'ambiguous') {
      throw new DomainError(401, 'standalone_owner_ambiguous', '检测到多个活跃管理员，请先使用密码登录确认机主');
    }
    if (resolved.status === 'error') {
      throw new DomainError(500, 'standalone_owner_error', '本地机主绑定状态异常，请使用本地恢复流程修复');
    }
    const existingUsers = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number } | undefined)?.n ?? 0
    );
    if (existingUsers === 0) {
      throw new DomainError(409, 'standalone_owner_uninitialized', '尚未创建本地机主，请先完成首次初始化');
    }
    const anyAdmin = db
      .prepare("SELECT id FROM users WHERE role = 'super_admin' LIMIT 1")
      .get() as { id: string } | undefined;
    if (anyAdmin) {
      throw new DomainError(403, 'standalone_owner_disabled', '本地机主账号已停用或不可用，请使用本地恢复流程重新启用或恢复机主账号');
    }
    const env = options.env ?? process.env;
    const username = (env.WB_INIT_ADMIN_USER || 'admin').trim();
    const localPassword = randomTokenHex(18);
    const user = createUser(db, {
      username,
      displayName: '本地管理员',
      password: localPassword,
      role: 'super_admin',
    });
    persistStandaloneOwnerBinding(db, user.id);
    return { created: true, user };
  }

  const existing = db
    .prepare("SELECT * FROM users WHERE role = 'super_admin' ORDER BY created_at ASC LIMIT 1")
    .get() as DbUserRow | undefined;
  if (existing) {
    // Backfill the durable owner binding for legacy/migrated databases that predate owner
    // binding persistence. resolveStandaloneOwner only binds when there is exactly one active
    // super_admin and no binding row, and never guesses among multiple admins.
    resolveStandaloneOwner(db, {
      autoBindUnique: true,
      edition: options.edition ?? 'enterprise',
    });
    return {
      created: false,
      user: mapUserRowForEdition(existing, options.edition ?? 'enterprise'),
    };
  }

  const env = options.env ?? process.env;
  const username = (env.WB_INIT_ADMIN_USER || 'admin').trim();

  let password = '';
  const pwFile = env.WB_INIT_ADMIN_PASSWORD_FILE;
  if (pwFile && existsSync(pwFile)) {
    password = readFileSync(pwFile, 'utf8').trim();
  }

  let initPasswordFile: string | undefined;
  if (!password) {
    password = randomTokenHex(16);
    if (options.dataDir) {
      mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
      initPasswordFile = join(options.dataDir, 'init-admin.txt');
      writeFileSync(
        initPasswordFile,
        `username=${username}\npassword=${password}\ncreated_at=${nowIso()}\n`,
        { encoding: 'utf8', mode: 0o600 }
      );
      chmodSync(initPasswordFile, 0o600);
    }
  }

  const user = createUser(db, {
    username,
    displayName: '超级管理员',
    password,
    role: 'super_admin',
  });
  return { created: true, user, initPasswordFile };
}

export function createSession(
  db: DatabaseSync,
  userId: string,
  userAgent = '',
  ttlMs = DEFAULT_SESSION_TTL_MS,
  desktopAuth = false
): { sessionId: string; csrfToken: string; expiresAt: string } {
  const sessionId = randomTokenHex(32);
  const csrfToken = randomTokenHex(24);
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();

  db.prepare(
    `INSERT INTO sessions (id, user_id, csrf_token, expires_at, created_at, user_agent, desktop_auth)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sessionId,
    userId,
    csrfToken,
    expiresAt,
    createdAt,
    userAgent.slice(0, 256),
    desktopAuth ? 1 : 0
  );

  return { sessionId, csrfToken, expiresAt };
}

export function revokeSession(db: DatabaseSync, sessionId: string): void {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function authenticatePasswordLogin(
  db: DatabaseSync,
  username: string,
  password: string,
  userAgent = '',
  edition: WorkbenchEdition = 'enterprise',
  options?: { confirmStandaloneOwnerBinding?: boolean; desktopHandshakeVerified?: boolean }
): { user: User; sessionId: string; csrfToken: string; expiresAt: string } {
  const row = getUserByUsername(db, username.trim());
  if (!row || row.status !== 'active' || !verifyPassword(password, row.password_hash)) {
    throw new DomainError(401, 'unauthorized', '用户名或密码不正确');
  }
  if (options?.confirmStandaloneOwnerBinding && row.role === 'super_admin') {
    insertStandaloneOwnerBindingIfAbsent(db, row.id);
  }
  // desktop_auth is granted only when a verified standalone desktop handshake, valid password,
  // and bound standalone owner identity all hold (never derived from UA or cloud mode).
  let desktopAuth = false;
  if (options?.desktopHandshakeVerified) {
    const resolvedOwner = resolveStandaloneOwner(db, { autoBindUnique: false, edition });
    desktopAuth = resolvedOwner.status === 'bound' && resolvedOwner.user.id === row.id;
  }
  const session = createSession(db, row.id, userAgent, DEFAULT_SESSION_TTL_MS, desktopAuth);
  return {
    user: mapUserRowForEdition(row, edition),
    ...session,
  };
}

export function createUserApiToken(
  db: DatabaseSync,
  input: {
    userId: string;
    name: string;
    scopes: TokenScope[];
    allowDirectWrite?: boolean;
  }
): { id: string; plainToken: string; prefix: string; scopes: TokenScope[]; allowDirectWrite: boolean } {
  const user = getUserById(db, input.userId);
  if (!user || user.status !== 'active') {
    throw new DomainError(404, 'not_found', '账号不存在或已停用');
  }

  const id = generateId('tok');
  const { plainToken, prefix, tokenHash } = generateApiToken();
  const scopes: TokenScope[] = input.scopes.length > 0 ? input.scopes : ['agent:read'];
  const allowDirectWrite = Boolean(input.allowDirectWrite);
  const ts = nowIso();

  db.prepare(
    `INSERT INTO api_tokens (
       id, user_id, name, prefix, token_hash, scopes_json, allow_direct_write, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.userId,
    input.name.trim() || 'API Token',
    prefix,
    tokenHash,
    JSON.stringify(scopes),
    allowDirectWrite ? 1 : 0,
    ts
  );

  return { id, plainToken, prefix, scopes, allowDirectWrite };
}

export function revokeUserApiToken(db: DatabaseSync, userId: string, tokenId: string): boolean {
  const res = db
    .prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .run(nowIso(), tokenId, userId);
  return Number(res.changes) > 0;
}

export function resolveDefaultOwnerUsername(
  db: DatabaseSync,
  options?: { standaloneDesktop?: boolean }
): string | null {
  if (options?.standaloneDesktop) {
    const owner = resolveStandaloneOwner(db, { autoBindUnique: false });
    return owner.status === 'bound' ? owner.user.username : null;
  }
  const row = db
    .prepare(
      "SELECT username FROM users WHERE role = 'super_admin' AND status = 'active' ORDER BY created_at ASC LIMIT 1"
    )
    .get() as { username: string } | undefined;
  return row?.username ?? null;
}

export function resolveSessionActor(
  db: DatabaseSync,
  sessionId: string,
  edition: WorkbenchEdition = 'enterprise'
): { actor: Actor; csrfToken: string; sessionId: string } | null {
  const row = db
    .prepare(
      `SELECT s.id AS sid, s.csrf_token, s.expires_at, s.user_agent, s.desktop_auth, u.*
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`
    )
    .get(sessionId) as
    | (DbUserRow & {
        sid: string;
        csrf_token: string;
        expires_at: string;
        user_agent: string | null;
        desktop_auth: number | null;
      })
    | undefined;

  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    return null;
  }
  if (row.status !== 'active') return null;

  const user = mapUserRowForEdition(row, edition);
  const actor: Actor = {
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    moduleFlags: user.moduleFlags,
    aiPolicy: user.aiPolicy,
    aiLimits: user.aiLimits,
    authType: 'session',
    desktopAuth: Boolean(row.desktop_auth),
    allowDirectWrite: user.aiPolicy.directWrite,
    tenantId: row.tenant_id ?? 'default',
  };
  return { actor, csrfToken: row.csrf_token, sessionId: row.sid };
}

/**
 * Re-resolves the actor from the database for long-lived transports (SSE).
 * Returns null when the session expired, token was revoked, user disabled, or credential
 * scopes/flag changed; otherwise returns the fresh actor with current policy/limits.
 */
export function refreshActorFromDb(
  db: DatabaseSync,
  actor: Actor,
  sessionId?: string,
  edition: WorkbenchEdition = 'enterprise'
): Actor | null {
  try {
    if (actor.authType === 'token') {
      if (!actor.tokenId) return null;
      const row = db
        .prepare(
          `SELECT t.id AS tok_id, t.scopes_json, t.allow_direct_write, t.revoked_at, u.*
           FROM api_tokens t
           JOIN users u ON u.id = t.user_id
           WHERE t.id = ?`
        )
        .get(actor.tokenId) as
        | (DbUserRow & {
            tok_id: string;
            scopes_json: string;
            allow_direct_write: number;
            revoked_at: string | null;
          })
        | undefined;
      if (!row || row.revoked_at || row.status !== 'active' || row.id !== actor.userId) {
        return null;
      }
      const currentScopes = [...new Set(safeJsonParse<TokenScope[]>(row.scopes_json, []))].sort();
      const previousScopes = [...new Set(actor.tokenScopes ?? [])].sort();
      if (
        currentScopes.length !== previousScopes.length ||
        currentScopes.some((scope, idx) => scope !== previousScopes[idx])
      ) {
        return null;
      }
      if (Boolean(row.allow_direct_write) !== Boolean(actor.allowDirectWrite)) return null;
      const user = mapUserRowForEdition(row, edition);
      return {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        status: user.status,
        moduleFlags: user.moduleFlags,
        aiPolicy: user.aiPolicy,
        aiLimits: user.aiLimits,
        authType: 'token',
        tokenId: row.tok_id ?? actor.tokenId,
        tokenScopes: currentScopes,
        allowDirectWrite: Boolean(row.allow_direct_write),
        tenantId: row.tenant_id ?? 'default',
      };
    }
    if (actor.authType === 'session') {
      if (!sessionId) return null;
      const row = db
        .prepare(
          `SELECT s.expires_at, s.user_agent, s.desktop_auth, u.*
           FROM sessions s
           JOIN users u ON u.id = s.user_id
           WHERE s.id = ?`
        )
        .get(sessionId) as
        | (DbUserRow & { expires_at: string; user_agent: string | null; desktop_auth: number | null })
        | undefined;
      if (!row) return null;
      if (Date.parse(row.expires_at) <= Date.now()) return null;
      if (row.id !== actor.userId || row.status !== 'active' || row.role !== actor.role) {
        return null;
      }
      const user = mapUserRowForEdition(row, edition);
      return {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        status: user.status,
        moduleFlags: user.moduleFlags,
        aiPolicy: user.aiPolicy,
        aiLimits: user.aiLimits,
        authType: 'session',
        desktopAuth: Boolean(row.desktop_auth),
        allowDirectWrite: user.aiPolicy.directWrite,
        tenantId: row.tenant_id ?? 'default',
      };
    }
    const userRow = getUserById(db, actor.userId);
    if (!userRow || userRow.status !== 'active' || userRow.role !== actor.role) return null;
    const user = mapUserRowForEdition(userRow, edition);
    return {
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      status: user.status,
      moduleFlags: user.moduleFlags,
      aiPolicy: user.aiPolicy,
      aiLimits: user.aiLimits,
      authType: actor.authType,
      desktopAuth: actor.desktopAuth,
      allowDirectWrite: user.aiPolicy.directWrite,
      tenantId: userRow.tenant_id ?? 'default',
    };
  } catch {
    return null;
  }
}

export function validateActorSession(
  db: DatabaseSync,
  actor: Actor,
  sessionId?: string,
  edition: WorkbenchEdition = 'enterprise'
): boolean {
  if (!actor || actor.status !== 'active') return false;
  try {
    if (actor.authType === 'token') {
      if (!actor.tokenId) return false;
      const row = db
        .prepare(
          `SELECT t.scopes_json, t.allow_direct_write, t.revoked_at, u.*
           FROM api_tokens t
           JOIN users u ON u.id = t.user_id
           WHERE t.id = ?`
        )
        .get(actor.tokenId) as
        | (DbUserRow & {
            scopes_json: string;
            allow_direct_write: number;
            revoked_at: string | null;
          })
        | undefined;
      if (!row || row.revoked_at || row.status !== 'active') return false;
      if (row.id !== actor.userId) return false;
      const currentScopes = [...new Set(safeJsonParse<TokenScope[]>(row.scopes_json, []))].sort();
      const previousScopes = [...new Set(actor.tokenScopes ?? [])].sort();
      if (currentScopes.length !== previousScopes.length) return false;
      if (currentScopes.some((scope, idx) => scope !== previousScopes[idx])) return false;
      if (Boolean(row.allow_direct_write) !== Boolean(actor.allowDirectWrite)) return false;
      const fresh = mapUserRowForEdition(row, edition);
      if (fresh.role !== actor.role || fresh.status !== 'active') return false;
      return true;
    }
    if (actor.authType === 'session') {
      if (!sessionId) return false;
      const row = db
        .prepare(
          `SELECT s.expires_at, u.id AS user_id, u.status AS user_status, u.role AS user_role
           FROM sessions s
           JOIN users u ON u.id = s.user_id
           WHERE s.id = ?`
        )
        .get(sessionId) as
        | { expires_at: string; user_id: string; user_status: string; user_role: string }
        | undefined;
      if (!row) return false;
      if (Date.parse(row.expires_at) <= Date.now()) return false;
      if (row.user_id !== actor.userId || row.user_status !== 'active') return false;
      return row.user_role === actor.role;
    }
    const user = getUserById(db, actor.userId);
    return Boolean(user && user.status === 'active' && user.role === actor.role);
  } catch {
    return false;
  }
}

export function resolveBearerTokenActor(
  db: DatabaseSync,
  plainToken: string,
  edition: WorkbenchEdition = 'enterprise'
): Actor | null {
  if (!plainToken.startsWith('wba_')) return null;
  const tokenHash = sha256Hex(plainToken);

  const row = db
    .prepare(
      `SELECT t.id AS tok_id, t.scopes_json, t.allow_direct_write, t.revoked_at, u.*
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`
    )
    .get(tokenHash) as
    | (DbUserRow & {
        tok_id: string;
        scopes_json: string;
        allow_direct_write: number;
        revoked_at: string | null;
      })
    | undefined;

  if (!row || row.revoked_at || row.status !== 'active') {
    return null;
  }

  // Update last_used_at best-effort
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(nowIso(), row.tok_id);

  const user = mapUserRowForEdition(row, edition);
  const scopes = safeJsonParse<TokenScope[]>(row.scopes_json, ['agent:read']);
  return {
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    moduleFlags: user.moduleFlags,
    aiPolicy: user.aiPolicy,
    aiLimits: user.aiLimits,
    authType: 'token',
    tokenId: row.tok_id,
    tokenScopes: scopes,
    allowDirectWrite: Boolean(row.allow_direct_write),
    tenantId: row.tenant_id ?? 'default',
  };
}
