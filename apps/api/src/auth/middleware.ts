import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  computeActorCapabilities,
  DeployerVerifyRequestSchema,
  type Actor,
  type BootstrapMode,
} from '@workbench/shared';
import { DomainError, getUserById } from '../db/repositories.js';
import type { AuthProvider } from '../extensions/contracts.js';
import {
  BootstrapDeployerGate,
  bootstrapAgentSetup,
  bootstrapOwnerAccount,
  inspectBootstrapStatus,
  previewAssistBootstrapDraft,
  type BootstrapOptions,
} from './bootstrap.js';
import { hashPassword, timingSafeStringEqual, verifyPassword } from './crypto.js';
import {
  authenticatePasswordLogin,
  createSession,
  ensureInitialSuperAdmin,
  resolveBearerTokenActor,
  resolveDefaultOwnerUsername,
  resolveSessionActor,
  resolveStandaloneOwner,
  revokeSession,
  SESSION_COOKIE_NAME,
  STANDALONE_LOCK_SETTING_KEY,
} from './service.js';

export interface AuthEnv {
  Variables: {
    actor: Actor;
    csrfToken?: string;
    sessionId?: string;
  };
}

export type WorkbenchEdition = 'personal' | 'enterprise';

export interface AuthMiddlewareOptions {
  db: DatabaseSync;
  bindHost?: string;
  standaloneDesktop?: boolean;
  standaloneHandshakeSecret?: string;
  edition?: WorkbenchEdition;
  onLogout?: (userId: string) => void;
  authProviders?: AuthProvider[];
  bootstrap?: BootstrapOptions;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isLoopbackHost(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').split(':')[0]?.toLowerCase() ?? '';
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function isRequestHttps(c: Context): boolean {
  const proto = c.req.header('x-forwarded-proto');
  if (proto) return proto.split(',')[0]?.trim().toLowerCase() === 'https';
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

function isSameOriginHeader(originOrReferer: string, reqUrl: string): boolean {
  try {
    const src = new URL(originOrReferer);
    const dst = new URL(reqUrl);
    return src.origin === dst.origin;
  } catch {
    return false;
  }
}

function isStandaloneAllowed(options: AuthMiddlewareOptions): boolean {
  const bindHost = options.bindHost ?? '127.0.0.1';
  return Boolean(options.standaloneDesktop) && isLoopbackHost(bindHost);
}

function parseStandaloneLockObject(valueJson: string): { enabled: boolean; configured: boolean } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(valueJson);
  } catch {
    return null;
  }
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.enabled !== 'boolean') return null;
  if (rec.configured !== undefined && typeof rec.configured !== 'boolean') return null;
  if (rec.enabled && rec.configured === false) return null;
  return {
    enabled: rec.enabled,
    configured: rec.configured ?? rec.enabled,
  };
}

export interface StandaloneLockState {
  status: 'ok' | 'corrupt' | 'conflict';
  enabled: boolean;
  configured: boolean;
  versionKey?: string | null;
}

const standaloneLockEpochs = new WeakMap<DatabaseSync, number>();

export function getStandaloneLockEpoch(db: DatabaseSync): number {
  return standaloneLockEpochs.get(db) ?? 0;
}

function lockStateMatches(a: StandaloneLockState, b: StandaloneLockState): boolean {
  return (
    a.status === 'ok' &&
    b.status === 'ok' &&
    a.enabled === b.enabled &&
    a.configured === b.configured &&
    (a.versionKey ?? null) === (b.versionKey ?? null)
  );
}

export function inspectStandaloneLockState(db: DatabaseSync): StandaloneLockState {
  let rows: Array<{ user_id: string; value_json: string; updated_at?: string | null }>;
  try {
    rows = db
      .prepare('SELECT user_id, value_json, updated_at FROM user_settings WHERE setting_key = ?')
      .all(STANDALONE_LOCK_SETTING_KEY) as Array<{ user_id: string; value_json: string; updated_at?: string | null }>;
  } catch {
    return { status: 'corrupt', enabled: true, configured: true };
  }
  if (rows.length === 0) return { status: 'ok', enabled: false, configured: false };
  for (const row of rows) {
    if (!parseStandaloneLockObject(row.value_json)) {
      return { status: 'corrupt', enabled: true, configured: true };
    }
  }
  if (rows.length > 1) return { status: 'conflict', enabled: true, configured: true };
  const single = rows[0]!;
  const lock = parseStandaloneLockObject(single.value_json)!;
  const owner = resolveStandaloneOwner(db, { autoBindUnique: false });
  if (owner.status !== 'bound' || owner.user.id !== single.user_id) {
    return { status: 'conflict', enabled: true, configured: true };
  }
  return {
    status: 'ok',
    enabled: lock.enabled,
    configured: lock.configured,
    versionKey: `${single.user_id}:${single.updated_at ?? ''}:${single.value_json}`,
  };
}

/**
 * Standalone local passcode lock (fail-closed):
 * Returns true if the bound owner's lock is enabled, OR if the SQLite query fails,
 * OR if any `standalone_lock` record is malformed/corrupt or conflicts across rows/owners.
 */
export function isStandalonePasscodeLockEnabled(db: DatabaseSync): boolean {
  return inspectStandaloneLockState(db).enabled;
}

function hasValidStandaloneHandshake(c: Context, options: AuthMiddlewareOptions): boolean {
  if (!isStandaloneAllowed(options)) return false;
  const hostHeader = c.req.header('host') ?? new URL(c.req.url).host;
  if (!isLoopbackHost(hostHeader)) return false;

  const marker = c.req.header('x-workbench-standalone');
  if (!marker) return false;
  const expectedSecret =
    typeof options.standaloneHandshakeSecret === 'string'
      ? options.standaloneHandshakeSecret.trim()
      : '';
  if (!expectedSecret) return false;
  return timingSafeStringEqual(marker, expectedSecret);
}

function setSessionCookie(c: Context, sessionId: string, expiresAt: string): void {
  const hostHeader = c.req.header('host') ?? new URL(c.req.url).host;
  const secure = isRequestHttps(c) && !isLoopbackHost(hostHeader);
  setCookie(c, SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    sameSite: 'Lax',
    secure,
    path: '/',
    expires: new Date(expiresAt),
  });
}

/**
 * Dual-mode A1 Authentication Middleware:
 * 1. Bearer Scoped API Token (Authorization: Bearer wba_...)
 * 2. Web Session Cookie (wb_session) + Origin/CSRF check on non-GET/HEAD requests
 * 3. Standalone Desktop Sidecar local handshake (strictly 127.0.0.1 + WB_STANDALONE_DESKTOP=1 + header)
 *
 * Iron Rule 17: Even on 127.0.0.1, requests without a browser session or desktop handshake
 * (e.g. wb CLI) MUST present a valid Bearer Token.
 */
export function createAuthMiddleware(options: AuthMiddlewareOptions): MiddlewareHandler<AuthEnv> {
  const { db } = options;
  const customProviders = options.authProviders ?? [];
  const edition: WorkbenchEdition = options.edition ?? 'personal';

  return async (c, next) => {
    // Flow 0: Optional injected AuthProviders (e.g. enterprise SSO/OIDC)
    for (const provider of customProviders) {
      const result = await provider.authenticate(c, db);
      if (result) {
        c.set('actor', result.actor);
        if (result.csrfToken) c.set('csrfToken', result.csrfToken);
        if (result.sessionId) c.set('sessionId', result.sessionId);
        return next();
      }
    }

    const authHeader = c.req.header('authorization') ?? '';

    // Flow 2: Bearer API Token
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      const actor = resolveBearerTokenActor(db, token, edition);
      if (!actor) {
        return c.json({ ok: false, code: 'unauthorized', error: '访问密钥无效或已停用' }, 401);
      }
      c.set('actor', actor);
      return next();
    }

    // Flow 1: Session Cookie
    const sessionId = getCookie(c, SESSION_COOKIE_NAME);
    if (sessionId) {
      const resolved = resolveSessionActor(db, sessionId, edition);
      if (!resolved) {
        return c.json({ ok: false, code: 'unauthorized', error: '登录状态已失效，请重新登录' }, 401);
      }

      if (!SAFE_METHODS.has(c.req.method.toUpperCase())) {
        const csrfHeader = c.req.header('x-csrf-token') ?? '';
        const originHeader = c.req.header('origin') ?? '';
        const csrfValid =
          csrfHeader.length > 0 && timingSafeStringEqual(csrfHeader, resolved.csrfToken);
        const originValid =
          originHeader.length > 0 && isSameOriginHeader(originHeader, c.req.url);

        if (!csrfValid && !originValid) {
          return c.json(
            {
              ok: false,
              code: 'forbidden',
              error: '安全校验未通过，请刷新页面后重试',
            },
            403
          );
        }
      }

      c.set('actor', resolved.actor);
      c.set('csrfToken', resolved.csrfToken);
      c.set('sessionId', resolved.sessionId);
      return next();
    }

    // Flow 3: Standalone Desktop Sidecar auto-auth (explicitly opt-in, loopback only, with desktop marker)
    // Disabled when local standalone passcode lock is enabled or bound owner is unavailable/ambiguous.
    if (hasValidStandaloneHandshake(c, options) && !isStandalonePasscodeLockEnabled(db)) {
      const owner = resolveStandaloneOwner(db, { autoBindUnique: true, edition });
      let ownerUser = owner.status === 'bound' ? owner.user : null;
      if (!ownerUser && owner.status === 'none') {
        try {
          ownerUser = ensureInitialSuperAdmin(db, { standaloneDesktop: true, edition }).user;
        } catch {
          ownerUser = null;
        }
      }
      if (ownerUser) {
        const actor: Actor = {
          userId: ownerUser.id,
          username: ownerUser.username,
          displayName: ownerUser.displayName,
          role: ownerUser.role,
          status: ownerUser.status,
          moduleFlags: ownerUser.moduleFlags,
          aiPolicy: ownerUser.aiPolicy,
          aiLimits: ownerUser.aiLimits,
          authType: 'standalone',
          desktopAuth: true,
          allowDirectWrite: ownerUser.aiPolicy.directWrite,
          tenantId: getUserById(db, ownerUser.id)?.tenant_id ?? 'default',
        };
        c.set('actor', actor);
        return next();
      }
    }

    return c.json({ ok: false, code: 'unauthorized', error: '请先登录' }, 401);
  };
}

const LoginBodySchema = z.object({
  username: z.string().optional(),
  password: z.string().min(1),
});

export function createAuthRoutes(options: AuthMiddlewareOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db } = options;
  const bootstrapMode: BootstrapMode = options.standaloneDesktop ? 'standalone' : 'cloud';
  const deployerGate =
    bootstrapMode === 'cloud' ? new BootstrapDeployerGate(options.bootstrap) : undefined;
  const replyDomainErr = (c: Context, err: unknown) => {
    if (err instanceof DomainError) {
      return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
    }
    throw err;
  };

  app.get('/bootstrap-status', (c) => {
    return c.json(inspectBootstrapStatus(db, { mode: bootstrapMode, edition: options.edition ?? 'personal', deployerGate }));
  });
  app.get('/bootstrap/status', (c) => {
    return c.json(inspectBootstrapStatus(db, { mode: bootstrapMode, edition: options.edition ?? 'personal', deployerGate }));
  });

  app.post('/bootstrap/agent-setup', async (c) => {
    try {
      const result = bootstrapAgentSetup(db, await c.req.json().catch(() => null), {
        mode: bootstrapMode,
        edition: options.edition ?? 'personal',
        userAgent: c.req.header('user-agent') ?? '',
        deployerGate,
      });
      setSessionCookie(c, result.sessionId, result.expiresAt);
      const { sessionId: _omit, ...body } = result;
      return c.json({ ok: true, ...body }, 201);
    } catch (err) {
      return replyDomainErr(c, err);
    }
  });

  app.post('/bootstrap/deployer-verify', async (c) => {
    if (bootstrapMode !== 'cloud' || !deployerGate) {
      return c.json({ ok: false, code: 'validation_error', error: '单机离线模式无需云端部署者验证' }, 400);
    }
    const parsed = DeployerVerifyRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: '请输入部署者验证码' }, 400);
    }
    try {
      return c.json({ ok: true, ...deployerGate.verifyCode(db, parsed.data.code, parsed.data.instanceId) });
    } catch (err) {
      return replyDomainErr(c, err);
    }
  });

  app.post('/bootstrap/cancel', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const ticket =
      raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).bootstrapTicket === 'string'
        ? ((raw as Record<string, unknown>).bootstrapTicket as string)
        : undefined;
    return c.json({ ok: true, cancelled: deployerGate ? deployerGate.cancelTicket(ticket) : false });
  });

  app.post('/bootstrap/assist-preview', async (c) => {
    try {
      return c.json({
        ok: true,
        ...previewAssistBootstrapDraft(db, await c.req.json().catch(() => null), { mode: bootstrapMode, deployerGate }),
      });
    } catch (err) {
      return replyDomainErr(c, err);
    }
  });

  app.post('/bootstrap', async (c) => {
    try {
      const result = bootstrapOwnerAccount(db, await c.req.json().catch(() => null), {
        mode: bootstrapMode,
        edition: options.edition ?? 'personal',
        userAgent: c.req.header('user-agent') ?? '',
        deployerGate,
      });
      setSessionCookie(c, result.sessionId, result.expiresAt);
      const { sessionId: _omit, ...body } = result;
      return c.json({ ok: true, ...body }, 201);
    } catch (err) {
      return replyDomainErr(c, err);
    }
  });

  app.get('/mode', (c) => {
    const edition: WorkbenchEdition = options.edition ?? 'personal';
    // Keep the legacy minimal shape when standaloneDesktop is not explicitly configured.
    if (options.standaloneDesktop === undefined) {
      return c.json({ ok: true, edition });
    }
    const standaloneAllowed = isStandaloneAllowed(options);
    return c.json({
      ok: true,
      edition,
      standaloneDesktop: standaloneAllowed,
      standaloneLockEnabled: standaloneAllowed ? isStandalonePasscodeLockEnabled(db) : false,
    });
  });

  app.post('/login', async (c) => {
    const edition: WorkbenchEdition = options.edition ?? 'personal';
    const raw = await c.req.json().catch(() => null);
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const rawUsername = typeof record.username === 'string' ? record.username.trim() : '';
    const rawPassword =
      typeof record.password === 'string' ? (record.password as string) : '';
    const parsed = LoginBodySchema.safeParse(raw);
    if (!parsed.success) {
      const message =
        edition === 'personal' && !rawPassword ? '请输入密码' : '请输入用户名和密码';
      return c.json({ ok: false, code: 'validation_error', error: message }, 400);
    }

    let username = rawUsername;
    if (!username) {
      if (edition === 'personal') {
        if (options.standaloneDesktop) {
          const ownerUsername = resolveDefaultOwnerUsername(db, { standaloneDesktop: true });
          if (!ownerUsername) {
            return c.json(
              { ok: false, code: 'validation_error', error: '请填写管理员用户名和密码以确认机主' },
              400
            );
          }
          username = ownerUsername;
        } else {
          username = resolveDefaultOwnerUsername(db) ?? 'admin';
        }
      } else {
        return c.json(
          { ok: false, code: 'validation_error', error: '请输入用户名和密码' },
          400
        );
      }
    }

    try {
      const result = authenticatePasswordLogin(
        db,
        username,
        parsed.data.password,
        c.req.header('user-agent') ?? '',
        edition,
        {
          confirmStandaloneOwnerBinding: Boolean(options.standaloneDesktop),
          desktopHandshakeVerified: hasValidStandaloneHandshake(c, options),
        }
      );
      setSessionCookie(c, result.sessionId, result.expiresAt);
      return c.json({
        ok: true,
        user: result.user,
        csrfToken: result.csrfToken,
        expiresAt: result.expiresAt,
      });
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 401);
      }
      throw err;
    }
  });

  app.post('/standalone-bootstrap', (c) => {
    const lockState = inspectStandaloneLockState(db);
    if (lockState.status !== 'ok') {
      return c.json(
        {
          ok: false,
          code: lockState.status === 'corrupt' ? 'standalone_lock_corrupt' : 'standalone_lock_conflict',
          error: '本地口令锁状态损坏或存在冲突，已保持闭锁，请使用独立恢复流程修复后重试',
        },
        401
      );
    }
    if (lockState.enabled) {
      return c.json(
        {
          ok: false,
          code: 'standalone_lock_enabled',
          error: '已开启本地口令锁，请使用口令登录',
        },
        401
      );
    }
    if (!hasValidStandaloneHandshake(c, options)) {
      return c.json(
        { ok: false, code: 'forbidden', error: 'Standalone bootstrap is disabled or invalid handshake' },
        403
      );
    }
    const edition: WorkbenchEdition = options.edition ?? 'personal';
    let ownerUser;
    try {
      ownerUser = ensureInitialSuperAdmin(db, { standaloneDesktop: true, edition }).user;
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 401);
      }
      throw err;
    }
    // Reuse an existing valid session belonging to the bound owner instead of minting duplicates.
    const existingSid = getCookie(c, SESSION_COOKIE_NAME);
    if (existingSid) {
      const existing = resolveSessionActor(db, existingSid, edition);
      if (existing && existing.actor.userId === ownerUser.id) {
        const expRow = db
          .prepare('SELECT expires_at FROM sessions WHERE id = ?')
          .get(existingSid) as { expires_at: string } | undefined;
        return c.json({
          ok: true,
          user: ownerUser,
          csrfToken: existing.csrfToken,
          expiresAt: expRow?.expires_at ?? new Date(Date.now() + 3600_000).toISOString(),
          standalone: true,
          reused: true,
        });
      }
    }
    const rawUa = c.req.header('user-agent') ?? '';
    const session = createSession(db, ownerUser.id, rawUa, undefined, true);
    setSessionCookie(c, session.sessionId, session.expiresAt);
    return c.json({
      ok: true,
      user: ownerUser,
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt,
      standalone: true,
    });
  });

  if (options.standaloneDesktop === true) {
    const StandaloneLockSchema = z.discriminatedUnion('action', [
      z.object({
        action: z.literal('enable'),
        currentPassword: z.string().optional(),
        newPassword: z.string().optional(),
        confirmPassword: z.string().optional(),
      }),
      z.object({
        action: z.literal('change'),
        currentPassword: z.string().min(1),
        newPassword: z.string().min(6).max(200),
        confirmPassword: z.string().min(6).max(200),
      }),
      z.object({
        action: z.literal('disable'),
        currentPassword: z.string().min(1),
      }),
    ]);

    app.post('/standalone-lock', async (c) => {
      if (!hasValidStandaloneHandshake(c, options)) {
        return c.json({ ok: false, code: 'forbidden', error: '需要有效的单机桌面握手' }, 403);
      }
      const sessionId = getCookie(c, SESSION_COOKIE_NAME);
      if (!sessionId) {
        return c.json({ ok: false, code: 'unauthorized', error: '请先建立机主会话' }, 401);
      }
      const edition: WorkbenchEdition = options.edition ?? 'personal';
      const resolved = resolveSessionActor(db, sessionId, edition);
      if (!resolved || resolved.actor.authType !== 'session' || resolved.actor.status !== 'active') {
        return c.json({ ok: false, code: 'unauthorized', error: '登录状态已失效，请重新登录' }, 401);
      }
      const owner = resolveStandaloneOwner(db, { autoBindUnique: false, edition });
      if (owner.status !== 'bound' || owner.user.id !== resolved.actor.userId) {
        return c.json({ ok: false, code: 'forbidden', error: '仅绑定机主可管理本地口令锁' }, 403);
      }
      const csrfHeader = c.req.header('x-csrf-token') ?? '';
      if (!csrfHeader || !timingSafeStringEqual(csrfHeader, resolved.csrfToken)) {
        return c.json({ ok: false, code: 'forbidden', error: '安全校验未通过，请刷新页面后重试' }, 403);
      }
      const preLockState = inspectStandaloneLockState(db);
      const prePasswordHash = getUserById(db, owner.user.id)?.password_hash ?? null;

      const raw = await c.req.json().catch(() => null);
      const parsed = StandaloneLockSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ ok: false, code: 'validation_error', error: '口令锁参数无效' }, 400);
      }
      const userRow = getUserById(db, owner.user.id);
      if (!userRow || userRow.status !== 'active' || userRow.role !== 'super_admin') {
        return c.json({ ok: false, code: 'unauthorized', error: '机主账号不可用' }, 401);
      }

      const lockState = inspectStandaloneLockState(db);
      if (lockState.status !== 'ok') {
        return c.json(
          {
            ok: false,
            code: lockState.status === 'corrupt' ? 'standalone_lock_corrupt' : 'standalone_lock_conflict',
            error: '本地口令锁状态损坏或存在多行冲突，已保持闭锁，请使用独立恢复流程修复后重试',
          },
          409
        );
      }
      if (
        !lockStateMatches(preLockState, lockState) ||
        (prePasswordHash !== null && userRow.password_hash !== prePasswordHash)
      ) {
        return c.json(
          { ok: false, code: 'standalone_lock_conflict', error: '本地口令锁状态在请求期间已变更，请刷新后重试' },
          409
        );
      }
      const configured = lockState.configured;
      const req = parsed.data;
      let nextPasswordHash: string | null = null;
      let nextEnabled = true;

      if (req.action === 'enable') {
        if (!configured) {
          const np = req.newPassword ?? '';
          const cp = req.confirmPassword ?? '';
          if (np.length < 6 || np.length > 200 || np !== cp) {
            return c.json(
              { ok: false, code: 'validation_error', error: '两次输入的口令需一致且至少 6 位' },
              400
            );
          }
          nextPasswordHash = hashPassword(np);
        } else {
          if (!req.currentPassword || !verifyPassword(req.currentPassword, userRow.password_hash)) {
            return c.json({ ok: false, code: 'unauthorized', error: '当前口令不正确' }, 401);
          }
          if (req.newPassword !== undefined || req.confirmPassword !== undefined) {
            const np = req.newPassword ?? '';
            const cp = req.confirmPassword ?? '';
            if (np.length < 6 || np.length > 200 || np !== cp) {
              return c.json(
                { ok: false, code: 'validation_error', error: '两次输入的新口令需一致且至少 6 位' },
                400
              );
            }
            nextPasswordHash = hashPassword(np);
          }
        }
        nextEnabled = true;
      } else if (req.action === 'change') {
        if (!verifyPassword(req.currentPassword, userRow.password_hash)) {
          return c.json({ ok: false, code: 'unauthorized', error: '当前口令不正确' }, 401);
        }
        if (req.newPassword !== req.confirmPassword) {
          return c.json({ ok: false, code: 'validation_error', error: '两次输入的新口令需一致' }, 400);
        }
        nextPasswordHash = hashPassword(req.newPassword);
        nextEnabled = lockState.enabled;
      } else {
        if (!verifyPassword(req.currentPassword, userRow.password_hash)) {
          return c.json({ ok: false, code: 'unauthorized', error: '当前口令不正确' }, 401);
        }
        nextEnabled = false;
      }

      const ts = new Date().toISOString();
      const rawUa = c.req.header('user-agent') ?? '';
      let nextSession: { sessionId: string; csrfToken: string; expiresAt: string };
      let txReject: { status: 401 | 409; code: string; error: string } | null = null;
      db.exec('BEGIN IMMEDIATE');
      try {
        const txResolved = resolveSessionActor(db, sessionId, edition);
        const txOwner = resolveStandaloneOwner(db, { autoBindUnique: false, edition });
        const txUserRow = getUserById(db, owner.user.id);
        const txLockState = inspectStandaloneLockState(db);
        if (
          !txResolved ||
          txResolved.actor.authType !== 'session' ||
          txResolved.actor.status !== 'active' ||
          txResolved.actor.userId !== owner.user.id ||
          !timingSafeStringEqual(csrfHeader, txResolved.csrfToken) ||
          txOwner.status !== 'bound' ||
          txOwner.user.id !== txResolved.actor.userId ||
          !txUserRow ||
          txUserRow.status !== 'active' ||
          txUserRow.role !== 'super_admin'
        ) {
          txReject = { status: 401, code: 'unauthorized', error: '登录状态、安全校验或机主绑定已失效，请重新登录' };
        } else if (
          !lockStateMatches(lockState, txLockState) ||
          txUserRow.password_hash !== userRow.password_hash
        ) {
          txReject = { status: 409, code: 'standalone_lock_conflict', error: '本地口令锁状态在提交前已变更，请刷新后重试' };
        }
        if (txReject) {
          db.exec('ROLLBACK');
          return c.json({ ok: false, code: txReject.code, error: txReject.error }, txReject.status);
        }
        if (nextPasswordHash) {
          db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
            nextPasswordHash,
            ts,
            owner.user.id
          );
        }
        db.prepare(
          `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, setting_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        ).run(
          owner.user.id,
          STANDALONE_LOCK_SETTING_KEY,
          JSON.stringify({ enabled: nextEnabled, configured: true }),
          ts
        );
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(owner.user.id);
        nextSession = createSession(db, owner.user.id, rawUa, undefined, true);
        db.exec('COMMIT');
        standaloneLockEpochs.set(db, getStandaloneLockEpoch(db) + 1);
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw err;
      }

      setSessionCookie(c, nextSession.sessionId, nextSession.expiresAt);
      return c.json({
        ok: true,
        enabled: nextEnabled,
        configured: true,
        csrfToken: nextSession.csrfToken,
        expiresAt: nextSession.expiresAt,
      });
    });
  }

  const meAuth = createAuthMiddleware(options);
  app.get('/me', async (c) => {
    const edition: WorkbenchEdition = options.edition ?? 'personal';
    let authenticated = false;
    const authResult = await meAuth(c, async () => {
      authenticated = true;
    });
    if (!authenticated) {
      if (authResult && authResult.status === 401) {
        const body = (await authResult
          .clone()
          .json()
          .catch(() => null)) as Record<string, unknown> | null;
        return c.json(
          {
            ok: false,
            code: 'unauthorized',
            error: '请先登录',
            ...(body ?? {}),
            edition,
          },
          401
        );
      }
      return authResult as Response;
    }

    const actor = c.get('actor');
    const csrfToken = c.get('csrfToken');
    return c.json({
      ok: true,
      edition,
      features: {
        enterpriseAdmin: edition === 'enterprise',
        projectSharing: edition === 'enterprise',
        multiAccountRbac: edition === 'enterprise',
      },
      capabilities: computeActorCapabilities(actor, edition),
      actor,
      ...(csrfToken ? { csrfToken } : {}),
    });
  });

  const ChangePasswordSchema = z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(6).max(200),
  });

  app.use('/change-password', createAuthMiddleware(options));
  app.post('/change-password', async (c) => {
    const actor = c.get('actor');
    const raw = await c.req.json().catch(() => null);
    const parsed = ChangePasswordSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: '请填写当前密码和至少 6 位的新密码' }, 400);
    }
    const row = getUserById(db, actor.userId);
    if (!row || !verifyPassword(parsed.data.currentPassword, row.password_hash)) {
      return c.json({ ok: false, code: 'unauthorized', error: '当前密码不正确' }, 401);
    }
    const nextHash = hashPassword(parsed.data.newPassword);
    const ts = new Date().toISOString();
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
      nextHash,
      ts,
      row.id
    );
    return c.json({ ok: true, updatedAt: ts });
  });

  app.use('/logout', createAuthMiddleware(options));
  app.post('/logout', (c) => {
    const sid = c.get('sessionId');
    const actor = c.get('actor');
    if (sid) revokeSession(db, sid);
    if (actor?.userId && options.onLogout) {
      try {
        options.onLogout(actor.userId);
      } catch {
        // ignore logout cleanup errors
      }
    }
    deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
    return c.json({ ok: true });
  });

  return app;
}
