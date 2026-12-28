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
