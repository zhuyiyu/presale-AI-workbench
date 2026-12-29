import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import {
  can as sharedCan,
  type Actor,
  type Permission,
  type ResourceContext,
} from '@workbench/shared';
import type { ActionHandler } from '../actions/types.js';
import type { ActionEngine } from '../actions/engine.js';
import type { RelayBridge } from '../ai/relay-bridge.js';
import type { AuthEnv, WorkbenchEdition } from '../auth/middleware.js';
import type { SseHub } from '../sse/hub.js';
import { readStoredUserAiPolicy, type DbUserRow } from '../db/repositories.js';

export interface AuthProviderResult {
  actor: Actor;
  csrfToken?: string;
  sessionId?: string;
}

/**
 * Pluggable authentication provider (e.g. OIDC / SSO / Feishu enterprise login).
 * Returning null lets the middleware fall through to the next provider.
 */
export interface AuthProvider {
  name: string;
  authenticate(
    c: Context,
    db: DatabaseSync
  ): AuthProviderResult | null | Promise<AuthProviderResult | null>;
}

/**
 * Pluggable policy decision point. Defaults to @workbench/shared's pure RBAC `can()`.
 */
export interface PolicyEvaluator {
  can(actor: Actor | null | undefined, permission: Permission, ctx?: ResourceContext): boolean;
}

export const defaultPolicyEvaluator: PolicyEvaluator = {
  can: (actor, permission, ctx) => sharedCan(actor, permission, ctx),
};

export interface AiQuotaCheckResult {
  allowed: boolean;
  reason?: string;
  release?: () => void;
}

/**
 * Pluggable AI quota hook (department quotas / external rate limits).
 */
export interface AiQuotaGuard {
  check(
    actor: Actor,
    ctx: { scopeId: string; model?: string }
  ): AiQuotaCheckResult | Promise<AiQuotaCheckResult>;
}

export const noopAiQuotaGuard: AiQuotaGuard = {
  check: () => ({ allowed: true }),
};

/** Enterprise daily AI quota: counts today's completed user turns plus active chat jobs. */
export function createDailyAiQuotaGuard(db: DatabaseSync): AiQuotaGuard {
  const pendingByUser = new Map<string, number>();
  return {
    check(actor) {
      const row = db.prepare('SELECT role, ai_policy_json FROM users WHERE id = ?').get(actor.userId) as Pick<DbUserRow, 'role' | 'ai_policy_json'> | undefined;
      if (!row) return { allowed: true };
      const limit = readStoredUserAiPolicy(row, 'enterprise').effective.dailyLimit;
      if (!(limit > 0)) return { allowed: true };
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const from = start.toISOString(), to = new Date(start.getTime() + 86_400_000).toISOString();
      const done = db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE user_id = ? AND role = 'user' AND created_at >= ? AND created_at < ?").get(actor.userId, from, to) as { n: number } | undefined;
      const active = db.prepare("SELECT COUNT(*) AS n FROM ai_jobs WHERE user_id = ? AND kind = 'chat' AND status IN ('queued', 'running')").get(actor.userId) as { n: number } | undefined;
      const reserved = pendingByUser.get(actor.userId) ?? 0;
      const used = Number(done?.n ?? 0) + Number(active?.n ?? 0) + reserved;
      if (used >= limit) {
        return { allowed: false, reason: `今日 AI 助手调用次数已达每日限额（${limit} 次），请明日再试或联系管理员调整` };
      }
      pendingByUser.set(actor.userId, reserved + 1);
      let released = false;
      return {
        allowed: true,
        release: () => {
          if (released) return;
          released = true;
          const current = pendingByUser.get(actor.userId) ?? 0;
          if (current <= 1) pendingByUser.delete(actor.userId);
          else pendingByUser.set(actor.userId, current - 1);
        },
      };
    },
  };
}

export interface ExtensionRouteContext {
  app: Hono<AuthEnv>;
  db: DatabaseSync;
  authMw: MiddlewareHandler<AuthEnv>;
  actionEngine: ActionEngine;
  sseHub: SseHub;
  relayBridge: RelayBridge;
  edition: WorkbenchEdition;
}

/**
 * Workbench feature extension contract. Enterprise capabilities live in extensions
 * rather than leaking into the personal-edition code path.
 */
export interface WorkbenchExtension {
  id: string;
  edition?: 'personal' | 'enterprise' | 'all';
  registerRoutes?(ctx: ExtensionRouteContext): void;
  actionHandlers?: Record<string, ActionHandler>;
}

/**
 * No-op baseline extension for personal edition (no admin routes or admin actions).
 */
export const PersonalModeExtension: WorkbenchExtension = {
  id: 'personal-mode',
  edition: 'personal',
};
