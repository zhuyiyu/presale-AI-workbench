import type {
  Actor,
  ActorCapabilities,
  ModuleFlags,
  ProjectRole,
  SystemRole,
  TokenScope,
} from '../schema/entities.js';

export type Permission =
  | 'project.read'
  | 'project.create'
  | 'project.update'
  | 'project.delete'
  | 'project.share'
  | 'task.read'
  | 'task.create'
  | 'task.update'
  | 'task.delete'
  | 'event.read'
  | 'event.create'
  | 'event.update'
  | 'event.delete'
  | 'note.read'
  | 'note.create'
  | 'note.update'
  | 'note.delete'
  | 'capture.create'
  | 'doc.read'
  | 'doc.save'
  | 'inbox.read'
  | 'inbox.propose'
  | 'inbox.apply'
  | 'inbox.undo'
  | 'widget.read'
  | 'calendar.read'
  | 'news.read'
  | 'learning.read'
  | 'ai.chat'
  | 'ai.direct_write'
  | 'ai.host_memory'
  | 'ai.host_docs'
  | 'token.manage'
  | 'settings.update'
  | 'user.policy.update_self'
  | 'admin.users.read'
  | 'admin.users.manage'
  | 'admin.audit.read';

export interface ResourceContext {
  ownerId?: string;
  projectOwnerId?: string;
  projectVisibility?: 'private' | 'shared';
  projectMemberRole?: ProjectRole | null;
  projectAiScopePolicy?: 'normal' | 'isolated';
  isGlobalAiContext?: boolean;
  /** Fields being mutated for fine-grained token scope enforcement (e.g. widget:rw on task.update). */
  updateFields?: string[];
  /** Target user role for admin user management checks. */
  targetUserRole?: SystemRole;
  /** Target user ID for self vs other checks. */
  targetUserId?: string;
}

const WIDGET_RW_ALLOWED_PERMISSIONS = new Set<Permission>([
  'widget.read',
  'calendar.read',
  'task.create',
  'task.update',
  'event.create',
  'capture.create',
]);

const WIDGET_TASK_UPDATE_FIELDS = new Set<string>([
  'status',
  'completedAt',
  'dueDate',
  'followUpDate',
  'scheduledDate',
  'scheduledStart',
  'scheduledEnd',
  'pinnedTop3Date',
]);

const AGENT_READ_PERMISSIONS = new Set<Permission>([
  'project.read',
  'task.read',
  'event.read',
  'calendar.read',
  'note.read',
  'doc.read',
  'inbox.read',
  'widget.read',
]);

const AGENT_PROPOSE_PERMISSIONS = new Set<Permission>([
  ...AGENT_READ_PERMISSIONS,
  'inbox.propose',
]);

const AGENT_APPLY_PERMISSIONS = new Set<Permission>([
  ...AGENT_PROPOSE_PERMISSIONS,
  'project.create',
  'project.update',
  'task.create',
  'task.update',
  'event.create',
  'event.update',
  'note.create',
  'note.update',
  'capture.create',
  'doc.save',
  'inbox.apply',
  'inbox.undo',
]);

function hasRestrictedToken(actor: Actor): boolean {
  if (actor.authType !== 'token') return false;
  const scopes = actor.tokenScopes ?? [];
  return !scopes.includes('full');
}

export function isRestrictedTokenActor(actor: Actor | null | undefined): boolean {
  return Boolean(actor) && hasRestrictedToken(actor as Actor);
}

/**
 * Credential-level direct-write gate (used by CLI/action-engine B1 and routes that only
 * need the credential check after their own scope/permission assertion).
 * - Token: token allow_direct_write flag × admin directWrite limit (scope checked separately).
 * - Session/standalone: effective preference (pref ∩ limit) × credential ceiling.
 */
export function hasDirectWriteCredential(actor: Actor | null | undefined): boolean {
  if (!actor || actor.status !== 'active') return false;
  if (actor.aiLimits?.directWrite === false) return false;
  if (actor.authType === 'token') return Boolean(actor.allowDirectWrite);
  return Boolean(actor.aiPolicy.directWrite && actor.allowDirectWrite);
}

const AGENT_TOKEN_SCOPES = new Set<TokenScope>(['agent:read', 'agent:propose', 'agent:apply']);

export function hasAgentTokenScope(actor: Actor): boolean {
  if (actor.authType !== 'token') return true;
  const scopes = actor.tokenScopes ?? [];
  return scopes.includes('full') || scopes.some((scope) => AGENT_TOKEN_SCOPES.has(scope));
}

export function isWidgetOnlyTokenActor(actor: Actor): boolean {
  if (actor.authType !== 'token') return false;
  const scopes = actor.tokenScopes ?? [];
  return (
    scopes.includes('widget:rw') &&
    !scopes.includes('full') &&
    !scopes.some((scope) => AGENT_TOKEN_SCOPES.has(scope))
  );
}

function checkTokenScope(
  scopes: TokenScope[] | undefined,
  permission: Permission,
  ctx?: ResourceContext
): boolean {
  const list = scopes ?? [];
  if (list.length === 0) return false;
  if (list.includes('full')) return true;

  for (const scope of list) {
    if (scope === 'widget:rw') {
      if (WIDGET_RW_ALLOWED_PERMISSIONS.has(permission)) {
        if (permission === 'task.update' && ctx?.updateFields && ctx.updateFields.length > 0) {
          const allAllowed = ctx.updateFields.every((f) => WIDGET_TASK_UPDATE_FIELDS.has(f));
          if (allAllowed) return true;
        } else {
          return true;
        }
      }
    } else if (scope === 'agent:read') {
      if (AGENT_READ_PERMISSIONS.has(permission)) return true;
    } else if (scope === 'agent:propose') {
      if (AGENT_PROPOSE_PERMISSIONS.has(permission)) return true;
    } else if (scope === 'agent:apply') {
      if (AGENT_APPLY_PERMISSIONS.has(permission)) return true;
    }
  }
  return false;
}

function isResourceOwner(actor: Actor, ctx?: ResourceContext): boolean {
  if (!ctx) return true;
  if (ctx.ownerId && ctx.ownerId === actor.userId) return true;
  if (ctx.projectOwnerId && ctx.projectOwnerId === actor.userId) return true;
  return false;
}

function checkResourceVisibilityAndAcl(
  actor: Actor,
  permission: Permission,
  ctx?: ResourceContext
): boolean {
  if (!ctx) return true;

  // Global AI privacy isolation barrier (double-enforced)
  if (ctx.isGlobalAiContext && ctx.projectAiScopePolicy === 'isolated') {
    return false;
  }

  const hasOwnershipTarget = Boolean(ctx.ownerId || ctx.projectOwnerId);
  if (!hasOwnershipTarget) return true;

  const owned = isResourceOwner(actor, ctx);
  if (owned) return true;

  // Shared project ACL check (applies equally to admin/member/guest; admin CANNOT view others' private projects!)
  const memberRole = ctx.projectMemberRole ?? null;
  if (!memberRole) {
    // Even super_admin does not read others' private content via normal workspace ACL unless explicitly shared,
    // except admin management endpoints which do not pass ownerId.
    return false;
  }

  // Project share management requires project owner (or super_admin)
  if (permission === 'project.share' || permission === 'project.delete') {
    return memberRole === 'owner';
  }

  // Read operations allowed for owner, editor, viewer
  if (
    permission === 'project.read' ||
    permission === 'task.read' ||
    permission === 'event.read' ||
    permission === 'note.read' ||
    permission === 'doc.read' ||
    permission === 'calendar.read'
  ) {
    return memberRole === 'owner' || memberRole === 'editor' || memberRole === 'viewer';
  }

  // Write operations on shared project require owner or editor
  if (
    permission === 'project.update' ||
    permission === 'task.create' ||
    permission === 'task.update' ||
    permission === 'task.delete' ||
    permission === 'event.create' ||
    permission === 'event.update' ||
    permission === 'event.delete' ||
    permission === 'note.create' ||
    permission === 'note.update' ||
    permission === 'note.delete' ||
    permission === 'doc.save'
  ) {
    return memberRole === 'owner' || memberRole === 'editor';
  }

  return false;
}

export type ModuleFlagKey = keyof ModuleFlags;

export interface ModuleVisibilityContext {
  /** True while the module configuration is not ready yet; visibility fails closed. */
  loading?: boolean;
  /** False until the account settings payload has arrived; treated as not configured. */
  settingsLoaded?: boolean;
}

/**
 * Single effective-state selector shared by navigation, settings switches and RBAC.
 * Only an explicit boolean `true` enables a module; missing/unknown flags and loading
 * states deny access so the UI never promises an entry the API would refuse.
 */
export function resolveModuleEnabled(
  actor:
    | (Pick<Actor, 'moduleFlags'> & Partial<Pick<Actor, 'role' | 'status'>>)
    | null
    | undefined,
  key: ModuleFlagKey,
  context: ModuleVisibilityContext = {}
): boolean {
  if (context.loading || context.settingsLoaded === false) return false;
  if (!actor) return false;
  if (actor.status !== undefined && actor.status !== 'active') return false;
  if (actor.role === 'guest' && (key === 'news' || key === 'learning')) return false;
  const flags = actor?.moduleFlags as Partial<Record<ModuleFlagKey, boolean>> | null | undefined;
  return flags?.[key] === true;
}

/**
 * Pure RBAC & scope decision function.
 * Enforces:
 * 1. Active user check
 * 2. Hardcoded super_admin-only rule for ai.host_memory / ai.host_docs (disallowed for restricted tokens)
 * 3. Token scope enforcement
 * 4. System role & module/AI policy enforcement
 * 5. Row-level ownership & shared project ACL + AI privacy isolation
 */
export function can(
  actor: Actor | null | undefined,
  permission: Permission,
  resourceContext?: ResourceContext
): boolean {
  if (!actor || actor.status !== 'active') {
    return false;
  }

  // Hardcoded Iron Rule: host_memory & host_docs are strictly super_admin without restricted scoped token
  if (permission === 'ai.host_memory' || permission === 'ai.host_docs') {
    if (actor.role !== 'super_admin') return false;
    if (hasRestrictedToken(actor)) return false;
    return permission === 'ai.host_memory'
      ? Boolean(actor.aiPolicy.hostMemory)
      : Boolean(actor.aiPolicy.hostDocs);
  }

  // Token scope enforcement
  if (actor.authType === 'token') {
    if (!checkTokenScope(actor.tokenScopes, permission, resourceContext)) {
      return false;
    }
  }

  // Self policy update: any active non-guest user (session/standalone or full token only)
  if (permission === 'user.policy.update_self') {
    if (actor.role === 'guest') return false;
    if (hasRestrictedToken(actor)) return false;
    return true;
  }

  // Admin permissions
  if (permission === 'admin.audit.read') {
    return actor.role === 'super_admin' || actor.role === 'admin';
  }
  if (permission === 'admin.users.read') {
    return actor.role === 'super_admin' || actor.role === 'admin';
  }
  if (permission === 'admin.users.manage') {
    if (actor.role === 'super_admin') return true;
    if (actor.role === 'admin') {
      // admin cannot modify super_admin or other admins
      if (
        resourceContext?.targetUserRole === 'super_admin' ||
        resourceContext?.targetUserRole === 'admin'
      ) {
        return false;
      }
      return true;
    }
    return false;
  }

  // Guest strict restrictions
  if (actor.role === 'guest') {
    const guestDenied = new Set<Permission>([
      'project.create',
      'project.delete',
      'project.share',
      'ai.chat',
      'ai.direct_write',
      'news.read',
      'learning.read',
      'token.manage',
      'capture.create',
    ]);
    if (guestDenied.has(permission)) return false;
    // Guests may only interact with shared projects they are explicitly added to
    if (
      permission.startsWith('project.') ||
      permission.startsWith('task.') ||
      permission.startsWith('note.') ||
      permission.startsWith('doc.')
    ) {
      if (!resourceContext?.projectMemberRole) return false;
    }
  }

  // Module & AI policy flags
  if (permission === 'calendar.read' && !resolveModuleEnabled(actor, 'calendar')) return false;
  if (permission === 'news.read' && !resolveModuleEnabled(actor, 'news')) return false;
  if (permission === 'learning.read' && !resolveModuleEnabled(actor, 'learning')) return false;
  if (permission === 'ai.chat' && !actor.aiPolicy.chat) return false;
  if (permission === 'ai.direct_write') {
    // Chat direct-write semantics: scope × credential flag × admin limit ∩ account preference.
    // Account preference off blocks chat direct-write even for full tokens; B1 CLI/import
    // paths that need only the credential gate use hasDirectWriteCredential directly.
    if (!actor.aiPolicy.directWrite) return false;
    if (!hasDirectWriteCredential(actor)) return false;
  }

  // Ownership + shared project ACL + global AI privacy isolation
  if (!checkResourceVisibilityAndAcl(actor, permission, resourceContext)) {
    return false;
  }

  return true;
}

/**
 * Computes declared capabilities for UI/API gating without exposing role string checks.
 * Note: hostMemory/hostDocs here indicate eligibility to toggle/use these capabilities;
 * current on/off state remains in actor.aiPolicy.
 */
export function computeActorCapabilities(
  actor: Actor,
  edition: 'personal' | 'enterprise'
): ActorCapabilities {
  const restricted = hasRestrictedToken(actor);
  const isSuperAdmin = actor.role === 'super_admin';
  const isAdminOrSuper = isSuperAdmin || actor.role === 'admin';
  return {
    hostMemory: isSuperAdmin && !restricted,
    hostDocs: isSuperAdmin && !restricted,
    directWrite: actor.role !== 'guest' && !restricted,
    manageAccounts: edition === 'enterprise' && isAdminOrSuper,
    shareProjects: edition === 'enterprise' && actor.role !== 'guest',
    viewAuditLogs: edition === 'enterprise' && isAdminOrSuper,
  };
}

/**
 * Computes effective AI capability mode for the single AI relay channel.
 * Non-super_admin users are unconditionally locked to 'restricted'.
 */
export function resolveRelayCapabilityMode(actor: Actor): 'full' | 'restricted' {
  if (
    actor.role === 'super_admin' &&
    !hasRestrictedToken(actor) &&
    (actor.aiPolicy.hostMemory || actor.aiPolicy.hostDocs)
  ) {
    return 'full';
  }
  return 'restricted';
}
