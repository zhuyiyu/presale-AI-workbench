import { z } from 'zod';
import {
  AiPolicySchema,
  ModuleFlagsSchema,
  SystemRoleSchema,
  TokenScopeSchema,
  normalizePatrolPrefs,
  normalizeStageTemplatesSetting,
  normalizeWorkSchedulePrefs,
  type AiPolicy,
  type ChangeBatchEntry,
  type ModuleFlags,
} from '@workbench/shared';
import { hashPassword } from '../auth/crypto.js';
import { createUser, createUserApiToken, resolveStandaloneOwner, revokeUserApiToken } from '../auth/service.js';
import {
  assertApprovedCliModeForBridge,
  assertNoCustomCliPathInput,
  computeLocalConfigFingerprint,
  isCliAgentMode,
  normalizeLocalAgentConfig,
  readLocalAgentConfig,
  toPublicLocalAgentConfig,
  validateOutboundUrl,
} from '../ai/local-agent-bridge.js';
import {
  DomainError,
  getUserById,
  mapUserRowForEdition,
  readStoredUserAiPolicy,
  serializeStoredUserAiPolicy,
  updateUserRoleOrStatus,
} from '../db/repositories.js';
import { toPlainRow, type ActionHandler } from './types.js';
import { saveVoiceSttConfig } from '../routes/voice.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeModuleFlags(base: ModuleFlags, patch?: Partial<ModuleFlags>): ModuleFlags {
  const next = { ...base };
  if (patch) {
    for (const key of ['calendar', 'news', 'learning', 'apps'] as const) {
      const value = patch[key];
      if (typeof value === 'boolean') next[key] = value;
    }
  }
  return next;
}

function mergeAiPolicy(base: AiPolicy, patch?: Partial<AiPolicy>): AiPolicy {
  const next = { ...base };
  if (patch) {
    if (typeof patch.chat === 'boolean') next.chat = patch.chat;
    if (typeof patch.directWrite === 'boolean') next.directWrite = patch.directWrite;
    if (typeof patch.hostMemory === 'boolean') next.hostMemory = patch.hostMemory;
    if (typeof patch.hostDocs === 'boolean') next.hostDocs = patch.hostDocs;
    if (typeof patch.dailyLimit === 'number' && Number.isFinite(patch.dailyLimit)) {
      next.dailyLimit = patch.dailyLimit;
    }
    if (Array.isArray(patch.allowedModels)) next.allowedModels = [...patch.allowedModels];
  }
  return next;
}

const AdminUserCreateSchema = z.object({
  username: z.string().min(1).max(64),
  displayName: z.string().max(100).optional(),
  password: z.string().min(6).max(200),
  role: SystemRoleSchema.default('member'),
  moduleFlags: ModuleFlagsSchema.partial().optional(),
  aiPolicy: AiPolicySchema.partial().optional(),
});

const AdminUserUpdateRoleSchema = z.object({
  userId: z.string().min(1),
  role: SystemRoleSchema,
});

const AdminUserSetPolicySchema = z.object({
  userId: z.string().min(1),
  moduleFlags: ModuleFlagsSchema.partial().optional(),
  aiPolicy: AiPolicySchema.partial().strict().optional(),
});

const AdminUserToggleStatusSchema = z.object({
  userId: z.string().min(1),
  status: z.enum(['active', 'disabled']),
});

const AdminUserResetPasswordSchema = z.object({
  userId: z.string().min(1),
  newPassword: z.string().min(6).max(200),
});

const UserTokenCreateSchema = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(TokenScopeSchema).min(1),
  allowDirectWrite: z.boolean().default(false),
});

const UserTokenRevokeSchema = z.object({
  tokenId: z.string().min(1),
});

const UserSettingsUpdateSchema = z.object({
  key: z.string().min(1).max(100),
  value: z.unknown(),
});

const UserPolicyUpdateSelfSchema = z
  .object({
    moduleFlags: ModuleFlagsSchema.partial().optional(),
    aiPolicy: AiPolicySchema.partial().strict().optional(),
  })
  .strict();

export const enterpriseAdminActionHandlers: Record<string, ActionHandler> = {
  'admin.user.create': (ctx, payload) => {
    const parsed = AdminUserCreateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    ctx.assertCan('admin.users.manage', { targetUserRole: d.role });

    const user = createUser(ctx.db, {
      username: d.username,
      displayName: d.displayName,
      password: d.password,
      role: d.role,
      moduleFlags: d.moduleFlags,
      aiPolicy: d.aiPolicy,
    });
    return {
      data: { user },
      entityType: 'user',
      entityId: user.id,
      projectId: null,
      summaryZh: `创建账号「${user.username}」(${user.role})`,
      entries: [],
      recipients: [ctx.actor.userId],
      recordChangeBatch: false,
    };
  },

  'admin.user.update_role': (ctx, payload) => {
    const parsed = AdminUserUpdateRoleSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const target = getUserById(ctx.db, d.userId);
    if (!target) throw new DomainError(404, 'not_found', 'User not found');

    ctx.assertCan('admin.users.manage', { targetUserId: target.id, targetUserRole: target.role });
    ctx.assertCan('admin.users.manage', { targetUserId: target.id, targetUserRole: d.role });

    const updated = updateUserRoleOrStatus(ctx.db, d.userId, { role: d.role });
    // If demoted away from super_admin, strip hostMemory & hostDocs from both preferences
    // and admin limits immediately (never allow a later self-update to re-enable them).
    if (d.role !== 'super_admin') {
      const stored = readStoredUserAiPolicy(updated, ctx.edition ?? 'enterprise');
      const safePrefs = { ...stored.preferences, hostMemory: false, hostDocs: false };
      const safeLimits = { ...stored.limits, hostMemory: false, hostDocs: false };
      ctx.db
        .prepare('UPDATE users SET ai_policy_json = ?, updated_at = ? WHERE id = ?')
        .run(serializeStoredUserAiPolicy(safePrefs, safeLimits), ctx.ts, updated.id);
    }
    const finalRow = getUserById(ctx.db, updated.id)!;
    return {
      data: { user: mapUserRowForEdition(finalRow, ctx.edition ?? 'enterprise') },
      entityType: 'user',
      entityId: updated.id,
      projectId: null,
      summaryZh: `调整账号「${updated.username}」角色为 ${d.role}`,
      entries: [],
      recipients: [ctx.actor.userId, updated.id],
      recordChangeBatch: false,
    };
  },

  'admin.user.set_policy': (ctx, payload) => {
    const parsed = AdminUserSetPolicySchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const target = getUserById(ctx.db, d.userId);
    if (!target) throw new DomainError(404, 'not_found', 'User not found');

    ctx.assertCan('admin.users.manage', { targetUserId: target.id, targetUserRole: target.role });

    const mapped = mapUserRowForEdition(target, ctx.edition ?? 'enterprise');
    const stored = readStoredUserAiPolicy(target, ctx.edition ?? 'enterprise');
    const nextFlags = mergeModuleFlags(mapped.moduleFlags, d.moduleFlags);
    // Admin set_policy writes the admin ceiling (limits) for booleans and the admin-only
    // quota/model fields; user self-service preferences remain in the top-level booleans.
    const nextPrefs = { ...stored.preferences };
    const nextLimits = { ...stored.limits };
    if (d.aiPolicy) {
      if (typeof d.aiPolicy.chat === 'boolean') nextLimits.chat = d.aiPolicy.chat;
      if (typeof d.aiPolicy.directWrite === 'boolean') nextLimits.directWrite = d.aiPolicy.directWrite;
      if (typeof d.aiPolicy.hostMemory === 'boolean') nextLimits.hostMemory = d.aiPolicy.hostMemory;
      if (typeof d.aiPolicy.hostDocs === 'boolean') nextLimits.hostDocs = d.aiPolicy.hostDocs;
      if (typeof d.aiPolicy.dailyLimit === 'number' && Number.isFinite(d.aiPolicy.dailyLimit)) {
        nextPrefs.dailyLimit = d.aiPolicy.dailyLimit;
      }
      if (Array.isArray(d.aiPolicy.allowedModels)) {
        nextPrefs.allowedModels = [...d.aiPolicy.allowedModels];
      }
    }
    // Hardcoded iron rule: non-super_admin can NEVER enable hostMemory / hostDocs
    if (target.role !== 'super_admin') {
      nextPrefs.hostMemory = false;
      nextPrefs.hostDocs = false;
      nextLimits.hostMemory = false;
      nextLimits.hostDocs = false;
    }

    ctx.db
      .prepare('UPDATE users SET module_flags_json = ?, ai_policy_json = ?, updated_at = ? WHERE id = ?')
      .run(
        JSON.stringify(nextFlags),
        serializeStoredUserAiPolicy(nextPrefs, nextLimits),
        ctx.ts,
        target.id
      );

    const updated = mapUserRowForEdition(getUserById(ctx.db, target.id)!, ctx.edition ?? 'enterprise');
    return {
      data: { user: updated },
      entityType: 'user',
      entityId: target.id,
      projectId: null,
      summaryZh: `更新账号「${target.username}」模块与 AI 策略`,
      entries: [],
      recipients: [ctx.actor.userId, target.id],
      recordChangeBatch: false,
    };
  },

  'admin.user.toggle_status': (ctx, payload) => {
    const parsed = AdminUserToggleStatusSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const target = getUserById(ctx.db, d.userId);
    if (!target) throw new DomainError(404, 'not_found', 'User not found');

    ctx.assertCan('admin.users.manage', { targetUserId: target.id, targetUserRole: target.role });
    const updated = updateUserRoleOrStatus(ctx.db, d.userId, { status: d.status });
    return {
      data: { user: mapUserRowForEdition(updated, ctx.edition ?? 'enterprise') },
      entityType: 'user',
      entityId: updated.id,
      projectId: null,
      summaryZh: `${d.status === 'active' ? '启用' : '停用'}账号「${updated.username}」`,
      entries: [],
      recipients: [ctx.actor.userId, updated.id],
      recordChangeBatch: false,
    };
  },

  'admin.user.reset_password': (ctx, payload) => {
    const parsed = AdminUserResetPasswordSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const target = getUserById(ctx.db, d.userId);
    if (!target) throw new DomainError(404, 'not_found', 'User not found');

    ctx.assertCan('admin.users.manage', { targetUserId: target.id, targetUserRole: target.role });
    if (ctx.localAgentBridge?.getPolicy().mode === 'standalone' || ctx.actor.authType === 'standalone') {
      const owner = resolveStandaloneOwner(ctx.db, { autoBindUnique: false, edition: ctx.edition ?? 'enterprise' });
      const isBoundOwner =
        (owner.status === 'bound' && owner.user.id === target.id) ||
        (owner.status === 'disabled' && owner.ownerUserId === target.id);
      if (isBoundOwner || (owner.status === 'error' && target.role === 'super_admin')) {
        throw new DomainError(
          403,
          'forbidden',
          '单机模式下禁止通过通用重置修改已绑定机主的口令，请使用 /api/auth/standalone-lock 或本地恢复流程'
        );
      }
    }
    const hash = hashPassword(d.newPassword);
    ctx.db
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(hash, ctx.ts, target.id);
    // Invalidate existing sessions for security
    ctx.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    return {
      data: { userId: target.id, resetAt: ctx.ts },
      entityType: 'user',
      entityId: target.id,
      projectId: null,
      summaryZh: `重置账号「${target.username}」密码`,
      entries: [],
      recipients: [ctx.actor.userId],
      recordChangeBatch: false,
    };
  },
};

export const userSelfServiceActionHandlers: Record<string, ActionHandler> = {
  'user.policy.update_self': (ctx, payload) => {
    ctx.assertCan('user.policy.update_self');
    const parsed = UserPolicyUpdateSelfSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const row = getUserById(ctx.db, ctx.actor.userId);
    if (!row) throw new DomainError(404, 'not_found', '账号不存在或已停用');

    const mapped = mapUserRowForEdition(row, ctx.edition ?? 'enterprise');
    const stored = readStoredUserAiPolicy(row, ctx.edition ?? 'enterprise');
    const nextFlags = mergeModuleFlags(mapped.moduleFlags, d.moduleFlags);
    // Self-service only writes top-level user preferences. Admin limits (limits object)
    // and admin-only quota/model allowlist are preserved verbatim and can never be elevated.
    const nextPrefs = mergeAiPolicy(stored.preferences, d.aiPolicy);
    const nextLimits = { ...stored.limits };

    // Hard safety guard: hostMemory/hostDocs can only be enabled by a full super_admin
    const canUseHostCapabilities =
      ctx.actor.role === 'super_admin' &&
      (ctx.actor.authType !== 'token' || (ctx.actor.tokenScopes ?? []).includes('full'));
    if (!canUseHostCapabilities) {
      nextPrefs.hostMemory = false;
      nextPrefs.hostDocs = false;
    }
    nextPrefs.dailyLimit = stored.preferences.dailyLimit;
    nextPrefs.allowedModels = [...stored.preferences.allowedModels];

    ctx.db
      .prepare('UPDATE users SET module_flags_json = ?, ai_policy_json = ?, updated_at = ? WHERE id = ?')
      .run(
        JSON.stringify(nextFlags),
        serializeStoredUserAiPolicy(nextPrefs, nextLimits),
        ctx.ts,
        mapped.id
      );

    const updated = mapUserRowForEdition(getUserById(ctx.db, mapped.id)!, ctx.edition ?? 'enterprise');
    return {
      data: { user: updated },
      entityType: 'user',
      entityId: updated.id,
      projectId: null,
      summaryZh: '更新个人能力与模块配置',
      entries: [],
      recipients: [ctx.actor.userId],
      recordChangeBatch: false,
    };
  },

  'user.token.create': (ctx, payload) => {
    ctx.assertCan('token.manage');
    const parsed = UserTokenCreateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const issued = createUserApiToken(ctx.db, {
      userId: ctx.actor.userId,
      name: d.name,
      scopes: d.scopes,
      allowDirectWrite: d.allowDirectWrite,
    });
    return {
      data: { token: issued },
      entityType: 'user',
      entityId: issued.id,
      projectId: null,
      summaryZh: `签发个人访问密钥「${d.name}」`,
      entries: [],
      recipients: [ctx.actor.userId],
      recordChangeBatch: false,
    };
  },

  'user.token.revoke': (ctx, payload) => {
    ctx.assertCan('token.manage');
    const parsed = UserTokenRevokeSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const revoked = revokeUserApiToken(ctx.db, ctx.actor.userId, parsed.data.tokenId);
    if (!revoked) throw new DomainError(404, 'not_found', 'Token not found or already revoked');
    return {
      data: { revokedTokenId: parsed.data.tokenId },
      entityType: 'user',
      entityId: parsed.data.tokenId,
      projectId: null,
      summaryZh: `吊销个人访问密钥 ${parsed.data.tokenId}`,
      entries: [],
      recipients: [ctx.actor.userId],
      recordChangeBatch: false,
    };
  },

  'user.settings.update': (ctx, payload) => {
    ctx.assertCan('settings.update');
    const parsed = UserSettingsUpdateSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;

    let storedValue: unknown = d.value ?? null;
    let summaryZh = `保存个人设置「${d.key}」`;
    let entries: ChangeBatchEntry[] = [];
    let recordChangeBatch = false;
    let onCommit: (() => void) | undefined;

    if (d.key === 'stage_templates') {
      const beforeRow = ctx.db
        .prepare(
          `SELECT user_id, setting_key, value_json, updated_at
           FROM user_settings
           WHERE user_id = ? AND setting_key = ?`
        )
        .get(ctx.actor.userId, d.key) as Record<string, unknown> | undefined;
      const isClearing = d.value === null || d.value === undefined;
      let normalizedValue: unknown = null;
      if (!isClearing) {
        const normalized = normalizeStageTemplatesSetting(d.value);
        if (
          normalized.items.length === 0 ||
          !normalized.items.some(
            (item) =>
              typeof item.name === 'string' &&
              item.name.trim().length > 0 &&
              Array.isArray(item.stages) &&
              item.stages.some((stage) => typeof stage === 'string' && stage.trim().length > 0)
          )
        ) {
          throw new DomainError(
            400,
            'validation_error',
            '阶段模板格式无效，请至少保留一个有效模板和阶段'
          );
        }
        normalizedValue = normalized;
      }
      if (isClearing) {
        ctx.db
          .prepare('DELETE FROM user_settings WHERE user_id = ? AND setting_key = ?')
          .run(ctx.actor.userId, d.key);
      } else {
        ctx.db
          .prepare(
            `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id, setting_key) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at = excluded.updated_at`
          )
          .run(ctx.actor.userId, d.key, JSON.stringify(normalizedValue), ctx.ts);
      }
      storedValue = normalizedValue;
      summaryZh = '更新阶段模板配置';
      entries = [
        {
          entityType: 'settings',
          entityId: `${ctx.actor.userId}:${d.key}`,
          op: beforeRow ? 'update' : 'create',
          beforeVersion: 0,
          afterVersion: 1,
          beforeRow: beforeRow ? toPlainRow(beforeRow) : null,
          afterRow: {
            user_id: ctx.actor.userId,
            setting_key: d.key,
            value_json: JSON.stringify(normalizedValue),
            updated_at: ctx.ts,
          },
        },
      ];
      recordChangeBatch = true;
    } else if (d.key === 'work_schedule') {
      storedValue = normalizeWorkSchedulePrefs(d.value);
      ctx.db
        .prepare(
          `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, setting_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .run(ctx.actor.userId, d.key, JSON.stringify(storedValue), ctx.ts);
    } else if (d.key === 'patrol_prefs') {
      storedValue = normalizePatrolPrefs(d.value);
      ctx.db
        .prepare(
          `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, setting_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .run(ctx.actor.userId, d.key, JSON.stringify(storedValue), ctx.ts);
    } else if (d.key === 'local_agent_config') {
      const bridge = ctx.localAgentBridge;
      const decision = bridge ? bridge.evaluateActor(ctx.actor) : null;
      if (!bridge || !decision || !decision.allowed) {
        if (decision?.reason === 'fixed_endpoint_invalid') {
          throw new DomainError(
            503,
            'local_agent_fixed_endpoint_invalid',
            '当前部署固定的本地 Agent 网关配置无效，已停用'
          );
        }
        if (decision?.reason === 'desktop_auth_required') {
          throw new DomainError(403, 'forbidden', '当前部署要求真实桌面认证上下文');
        }
        throw new DomainError(403, 'forbidden', '当前部署或账号无权修改本地 Agent 配置');
      }
      assertNoCustomCliPathInput(d.value);
      const rawPatch = isPlainObject(d.value) ? d.value : {};
      const outboundPolicy = bridge.outboundPolicy();
      let forcedFixedEndpoint: string | null = null;
      if (decision.policy.mode === 'cloud-fixed') {
        const fixed = validateOutboundUrl(decision.policy.fixedEndpoint ?? '', outboundPolicy);
        if (!decision.policy.fixedEndpoint || !fixed.ok) {
          throw new DomainError(
            503,
            'local_agent_fixed_endpoint_invalid',
            '当前部署固定的本地 Agent 网关配置无效，已停用'
          );
        }
        forcedFixedEndpoint = fixed.normalized;
        if (
          rawPatch.mode !== undefined &&
          rawPatch.mode !== 'openai_compat' &&
          rawPatch.mode !== 'disabled'
        ) {
          throw new DomainError(403, 'forbidden', '当前部署已固定本地 Agent 网关，不能切换桥接模式');
        }
        if (rawPatch.cliBin !== undefined && rawPatch.cliBin !== '' && rawPatch.cliBin !== null) {
          throw new DomainError(403, 'forbidden', '当前部署不允许配置本机 CLI 桥接');
        }
        if (typeof rawPatch.endpoint === 'string' && rawPatch.endpoint.trim()) {
          const draft = validateOutboundUrl(rawPatch.endpoint, outboundPolicy);
          if (!draft.ok) {
            throw new DomainError(
              400,
              'validation_error',
              `本地 Agent 端点地址无效：${draft.reason}`
            );
          }
          if (fixed.normalized !== draft.normalized) {
            throw new DomainError(403, 'forbidden', '当前部署已固定本地 Agent 网关地址，不能修改');
          }
        }
      }
      const existing = readLocalAgentConfig(ctx.db, ctx.actor.userId);
      // Compute the final effective target BEFORE token-change validation so an old token can
      // never be paired with a newly switched fixed endpoint. In a valid cloud-fixed deployment
      // any save that does not explicitly disable the bridge targets the fixed openai_compat
      // gateway (including a first save that only submits localToken); only an explicit
      // disabled request or an invalid fixed endpoint clears the config/token.
      const cloudFixedEnabled = forcedFixedEndpoint !== null && rawPatch.mode !== 'disabled';
      const patchForNormalize =
        forcedFixedEndpoint !== null
          ? {
              ...rawPatch,
              endpoint: forcedFixedEndpoint,
              ...(cloudFixedEnabled ? { mode: 'openai_compat' } : {}),
            }
          : d.value;
      const normalized = normalizeLocalAgentConfig(
        patchForNormalize,
        existing,
        outboundPolicy
      );
      assertApprovedCliModeForBridge(bridge, decision, normalized.mode);
      if (isCliAgentMode(normalized.mode)) {
        normalized.cliBin = '';
      }
      if (forcedFixedEndpoint !== null) {
        normalized.endpoint = forcedFixedEndpoint;
      }
      ctx.db
        .prepare(
          `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, setting_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .run(ctx.actor.userId, d.key, JSON.stringify(normalized), ctx.ts);
      if (computeLocalConfigFingerprint(existing) !== computeLocalConfigFingerprint(normalized)) {
        const targetUserId = ctx.actor.userId;
        const relay = ctx.relayBridge;
        const local = ctx.localAgentBridge;
        onCommit = () => {
          if (relay?.notifyLocalConfigChanged) {
            relay.notifyLocalConfigChanged(targetUserId);
          } else {
            local?.clearVerification(targetUserId);
          }
        };
      }
      // Never echo localToken plaintext back to the caller.
      const approvedDisplayName = isCliAgentMode(normalized.mode)
        ? bridge.getApprovedCliDisplayName(normalized.mode)
        : null;
      storedValue = toPublicLocalAgentConfig(normalized, approvedDisplayName);
      summaryZh = '更新本地 Agent 桥接配置';
    } else if (d.key === 'voice_stt') {
      const rawPatch = isPlainObject(d.value) ? d.value : {};
      try {
        const saved = saveVoiceSttConfig(
          ctx.db,
          ctx.actor.userId,
          {
            enabled: typeof rawPatch.enabled === 'boolean' ? rawPatch.enabled : undefined,
            baseUrl: typeof rawPatch.baseUrl === 'string' ? rawPatch.baseUrl : undefined,
            apiKey: typeof rawPatch.apiKey === 'string' ? rawPatch.apiKey : undefined,
            model: typeof rawPatch.model === 'string' ? rawPatch.model : undefined,
            language: typeof rawPatch.language === 'string' ? rawPatch.language : undefined,
            hotwordCorrection:
              typeof rawPatch.hotwordCorrection === 'boolean'
                ? rawPatch.hotwordCorrection
                : undefined,
            captureAutoSubmit:
              typeof rawPatch.captureAutoSubmit === 'boolean'
                ? rawPatch.captureAutoSubmit
                : undefined,
            clearSecret: Boolean(rawPatch.clearSecret),
            clearAll: Boolean(rawPatch.clearAll),
          },
          ctx.localAgentBridge?.outboundPolicy() ?? {}
        );
        // Never echo plaintext apiKey back to the caller.
        storedValue = saved.publicView;
      } catch (err) {
        throw new DomainError(
          400,
          'validation_error',
          err instanceof Error ? err.message : '保存语音配置失败'
        );
      }
      summaryZh = '更新语音转写配置';
    } else if (d.key === 'standalone_lock') {
      throw new DomainError(
        403,
        'forbidden',
        '请通过专用单机口令锁入口 /api/auth/standalone-lock 管理本地口令锁'
      );
    } else if (
      d.key === '__standalone_owner_binding' ||
      d.key === 'standalone_owner_binding' ||
      d.key.startsWith('__standalone_')
    ) {
      throw new DomainError(403, 'forbidden', '禁止通过通用设置修改受保护的系统绑定键');
    } else if (d.key === 'desktop_notifications') {
      const raw = isPlainObject(d.value) ? d.value : {};
      storedValue = {
        enabled: raw.enabled !== false,
        meetingBefore10m: raw.meetingBefore10m !== false,
        eodReady: raw.eodReady !== false,
      };
      ctx.db
        .prepare(
          `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, setting_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .run(ctx.actor.userId, d.key, JSON.stringify(storedValue), ctx.ts);
      summaryZh = '更新桌面通知偏好';
    } else {
      ctx.db
        .prepare(
          `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, setting_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .run(ctx.actor.userId, d.key, JSON.stringify(storedValue), ctx.ts);
    }

    return {
      data: { key: d.key, value: storedValue, updatedAt: ctx.ts },
      entityType: 'settings',
      entityId: `${ctx.actor.userId}:${d.key}`,
      projectId: null,
      summaryZh,
      entries,
      recipients: [ctx.actor.userId],
      recordChangeBatch,
      ...(onCommit ? { onCommit } : {}),
    };
  },
};

export const adminAndUserActionHandlers: Record<string, ActionHandler> = {
  ...userSelfServiceActionHandlers,
  ...enterpriseAdminActionHandlers,
};
