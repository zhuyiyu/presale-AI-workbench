import type { Hono } from 'hono';
import {
  can,
  isRestrictedTokenActor,
  isWidgetOnlyTokenActor,
} from '@workbench/shared';
import {
  assertApprovedCliModeForBridge,
  assertNoCustomCliPathInput,
  isCliAgentMode,
  normalizeLocalAgentConfig,
  readLocalAgentConfig,
  toPublicLocalAgentConfig,
  validateOutboundUrl,
} from '../ai/local-agent-bridge.js';
import type { AuthEnv } from '../auth/middleware.js';
import { DomainError } from '../db/repositories.js';
import {
  AI_REASONING_LEVELS,
  computeNewsStats,
  createRelayAuthorizer,
  isPlainObject,
  isValidModelId,
  relayCanAttempt,
  resolveAiSettingsView,
  resolveChannelDeploymentInfo,
  resolveChannelView,
  truncateText,
  type WorkspaceRoutesOptions,
} from './workspace-shared.js';

// AI settings read & model connectivity test (/api/settings/ai, /api/settings/ai/test)
export function registerWorkspaceAiRoutes(
  app: Hono<AuthEnv>,
  options: WorkspaceRoutesOptions
): void {
  const { db, relayBridge, localAgentBridge, standaloneDesktop } = options;

  // AI settings read & model connectivity test (/api/settings/ai, /api/settings/ai/test)
  app.get('/settings/ai', (c) => {
    const actor = c.get('actor');
    if (!actor) {
      return c.json({ ok: false, code: 'unauthorized', error: '请先登录' }, 401);
    }
    if (isWidgetOnlyTokenActor(actor)) {
      return c.json({ ok: false, code: 'forbidden', error: '当前令牌无权读取 AI 设置' }, 403);
    }
    const restricted = isRestrictedTokenActor(actor);
    const channel = resolveChannelView(relayBridge, actor);
    const deployment = resolveChannelDeploymentInfo(localAgentBridge, actor, standaloneDesktop);
    const view = resolveAiSettingsView(db, actor.userId, relayBridge, actor, channel);
    const newsStats = computeNewsStats(db);
    const localSnap =
      'localSnapshot' in channel && channel.localSnapshot
        ? channel.localSnapshot
        : !restricted && localAgentBridge
          ? localAgentBridge.getResolvedSnapshot(actor)
          : undefined;
    const localCfg = localSnap?.config as Parameters<typeof toPublicLocalAgentConfig>[0] | undefined;
    return c.json({
      ok: true,
      overrides: view.overrides,
      effective: view.effective,
      sources: view.sources,
      defaults: view.defaults,
      catalog: channel.catalog,
      source: channel.source,
      configured: channel.configured,
      online: channel.online,
      protocolVersion: channel.protocolVersion,
      features: channel.features,
      agentDisplayName: channel.agentDisplayName,
      connectedAgent: channel.connectedAgent,
      relayOnline: channel.online,
      standaloneDesktop: Boolean(standaloneDesktop),
      deploymentMode: deployment.deploymentMode,
      localBridgeAllowed: deployment.localBridgeAllowed,
      localCliAllowed: deployment.localCliAllowed,
      localAgent:
        !restricted && localAgentBridge && localCfg
          ? toPublicLocalAgentConfig(
              localCfg,
              isCliAgentMode(localCfg.mode) ? localAgentBridge.getApprovedCliDisplayName(localCfg.mode) : null
            )
          : null,
      localVerified:
        !restricted && localAgentBridge && localSnap
          ? localSnap.verified
          : false,
      newsStats,
      slots: {
        chat: { model: view.effective.chatModel, reasoning: view.effective.chatReasoning },
        news: { model: view.effective.newsModel, reasoning: view.effective.newsReasoning },
      },
    });
  });

  // Local / LAN Agent bridge connectivity test (saved config or unsaved draft; token never echoed)
  app.post('/settings/local-agent/test', async (c) => {
    const actor = c.get('actor');
    if (!actor) {
      return c.json({ ok: false, code: 'unauthorized', error: '请先登录' }, 401);
    }
    if (!can(actor, 'ai.chat')) {
      return c.json({ ok: false, code: 'forbidden', error: '当前账号无权测试本地 Agent' }, 403);
    }
    if (!localAgentBridge) {
      return c.json(
        { ok: false, code: 'local_agent_unavailable', error: '本地 Agent 桥接服务不可用' },
        503
      );
    }
    const decision = localAgentBridge.evaluateActor(actor);
    if (!decision.allowed) {
      if (decision.reason === 'fixed_endpoint_invalid') {
        return c.json(
          {
            ok: false,
            code: 'local_agent_fixed_endpoint_invalid',
            error: '当前部署固定的本地 Agent 网关配置无效，已停用',
          },
          503
        );
      }
      return c.json(
        {
          ok: false,
          code: 'forbidden',
          error:
            decision.reason === 'disabled'
              ? '当前部署未启用本地 Agent 桥接'
              : decision.reason === 'desktop_auth_required'
                ? '当前部署要求真实桌面认证上下文'
                : '当前部署或账号无权使用本地 Agent 桥接',
        },
        403
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    try {
      assertNoCustomCliPathInput(rawBody);
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
    const body = isPlainObject(rawBody) ? rawBody : {};
    const draftRaw = isPlainObject(body.config)
      ? body.config
      : isPlainObject(body.localAgent)
        ? body.localAgent
        : body;
    // Allow callers to pass `model` beside a nested config/localAgent draft too.
    const draft =
      !Object.prototype.hasOwnProperty.call(draftRaw, 'model') &&
      typeof body.model === 'string'
        ? { ...draftRaw, model: body.model }
        : draftRaw;
    const hasDraftFields = [
      'mode',
      'name',
      'endpoint',
      'model',
      'localToken',
      'clearLocalToken',
      'cliBin',
    ].some((key) => Object.prototype.hasOwnProperty.call(draft, key));

    let effectiveConfig;
    try {
      const existing = localAgentBridge.getConfigForActor(actor);
      const outboundPolicy = localAgentBridge.outboundPolicy();
      let forcedFixedEndpoint: string | null = null;
      if (decision.policy.mode === 'cloud-fixed') {
        const fixed = validateOutboundUrl(decision.policy.fixedEndpoint ?? '', outboundPolicy);
        if (!decision.policy.fixedEndpoint || !fixed.ok) {
          return c.json(
            {
              ok: false,
              code: 'local_agent_fixed_endpoint_invalid',
              error: '当前部署固定的本地 Agent 网关配置无效，已停用',
            },
            503
          );
        }
        forcedFixedEndpoint = fixed.normalized;
        if (
          draft.mode !== undefined &&
          draft.mode !== 'openai_compat' &&
          draft.mode !== 'disabled'
        ) {
          return c.json(
            { ok: false, code: 'forbidden', error: '当前部署已固定本地 Agent 网关，不能切换桥接模式' },
            403
          );
        }
        if (typeof draft.endpoint === 'string' && draft.endpoint.trim()) {
          const drafted = validateOutboundUrl(draft.endpoint, outboundPolicy);
          if (!drafted.ok) {
            return c.json(
              {
                ok: false,
                code: 'validation_error',
                error: `本地 Agent 端点地址无效：${drafted.reason}`,
              },
              400
            );
          }
          if (fixed.normalized !== drafted.normalized) {
            return c.json(
              {
                ok: false,
                code: 'forbidden',
                error: '当前部署已固定本地 Agent 网关地址，不能修改',
              },
              403
            );
          }
        }
      }
      const cloudFixedEnabled = forcedFixedEndpoint !== null && draft.mode !== 'disabled';
      const draftForNormalize =
        forcedFixedEndpoint !== null
          ? {
              ...draft,
              endpoint: forcedFixedEndpoint,
              ...(cloudFixedEnabled ? { mode: 'openai_compat' } : {}),
            }
          : draft;
      effectiveConfig = hasDraftFields
        ? normalizeLocalAgentConfig(draftForNormalize, existing, outboundPolicy)
        : existing;
      assertApprovedCliModeForBridge(localAgentBridge, decision, effectiveConfig.mode);
      if (!hasDraftFields && effectiveConfig.mode === 'disabled' && decision.ownerUserId) {
        assertApprovedCliModeForBridge(
          localAgentBridge,
          decision,
          readLocalAgentConfig(db, decision.ownerUserId).mode
        );
      }
      if (forcedFixedEndpoint !== null) {
        effectiveConfig = { ...effectiveConfig, endpoint: forcedFixedEndpoint, cliBin: '' };
      }
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }

    if (effectiveConfig.mode === 'disabled') {
      return c.json(
        {
          ok: false,
          code: 'local_agent_disabled',
          error: '本地 Agent 尚未配置或已停用，请先选择桥接模式并保存',
        },
        400
      );
    }

    const allowedModels = Array.isArray(actor.aiPolicy?.allowedModels)
      ? actor.aiPolicy.allowedModels.map((m) => String(m).trim()).filter(Boolean)
      : [];
    if (allowedModels.length > 0) {
      const testModel = (effectiveConfig.model || '').trim();
      if (!testModel || !allowedModels.includes(testModel)) {
        return c.json(
          { ok: false, code: 'model_not_allowed', error: '当前账号无权使用所选模型' },
          403
        );
      }
    }
    // effectiveConfig.model is forwarded to cli_opencode via testConnection (--model <id>).
    const localTestAuthorize = createRelayAuthorizer({
      db,
      actor,
      sessionId: c.get('sessionId'),
      scopeId: 'settings:local-agent-test',
    });
    const localTestAuth = localTestAuthorize({ model: effectiveConfig.model || undefined, stage: 'dispatch' });
    if (!localTestAuth.ok) {
      const err = localTestAuth.error;
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
      }
      return c.json({ ok: false, code: 'forbidden', error: '账号状态或权限已变更' }, 403);
    }
    const result = await localAgentBridge.testConnection(
      effectiveConfig,
      (localTestAuth.actor ?? actor).userId,
      localTestAuth.actor ?? actor
    );
    const localTestPostAuth = localTestAuthorize({ model: effectiveConfig.model || undefined, stage: 'accept' });
    if (!localTestPostAuth.ok) {
      const err = localTestPostAuth.error;
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
      }
      return c.json({ ok: false, code: 'forbidden', error: '账号状态或权限已变更' }, 403);
    }
    if (!result.ok) {
      const safeError = (result.error ?? '未知错误').replace(
        /(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|opt|etc|root|private)\/)[^\s'"]+/g,
        '[路径已隐藏]'
      );
      return c.json(
        {
          ok: false,
          code: 'local_agent_test_failed',
          error: `本地 Agent 连通性测试失败：${safeError}`,
          latencyMs: result.latencyMs,
          agent: result.agent ?? null,
        },
        502
      );
    }
    return c.json({
      ok: true,
      reply: result.reply ?? 'OK',
      latencyMs: result.latencyMs,
      agent: result.agent ?? null,
    });
  });

  app.post('/settings/ai/test', async (c) => {
    const actor = c.get('actor');
    if (!actor) {
      return c.json({ ok: false, code: 'unauthorized', error: '请先登录' }, 401);
    }
    if (!can(actor, 'ai.chat')) {
      return c.json({ ok: false, code: 'forbidden', error: 'AI chat permission disabled' }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const authorize = createRelayAuthorizer({
      db,
      actor,
      sessionId: c.get('sessionId'),
      scopeId: 'settings:ai-test',
    });
    const postBodyAuth = authorize({ skipModelCheck: true, stage: 'dispatch' });
    if (!postBodyAuth.ok && postBodyAuth.error instanceof DomainError && postBodyAuth.error.code === 'forbidden') {
      return c.json({ ok: false, code: 'forbidden', error: postBodyAuth.error.message }, 403);
    }
    const liveActor = postBodyAuth.actor ?? actor;
    const slotRaw = body?.slot;
    if (
      slotRaw !== undefined &&
      slotRaw !== null &&
      slotRaw !== '' &&
      slotRaw !== 'chat' &&
      slotRaw !== 'news'
    ) {
      return c.json(
        { ok: false, code: 'validation_error', error: 'slot 必须是 chat 或 news' },
        400
      );
    }
    const slot: 'chat' | 'news' = slotRaw === 'news' ? 'news' : 'chat';
    const view = resolveAiSettingsView(db, liveActor.userId, relayBridge, liveActor);
    let model = slot === 'chat' ? view.effective.chatModel : view.effective.newsModel;
    let reasoning = slot === 'chat' ? view.effective.chatReasoning : view.effective.newsReasoning;

    if (body?.model !== undefined && body?.model !== null) {
      if (typeof body.model !== 'string') {
        return c.json({ ok: false, code: 'validation_error', error: 'model 必须是字符串' }, 400);
      }
      const trimmed = body.model.trim();
      if (trimmed && !isValidModelId(trimmed)) {
        return c.json({ ok: false, code: 'validation_error', error: 'model 格式无效' }, 400);
      }
      if (trimmed) model = trimmed;
    }
    if (body?.reasoning !== undefined && body?.reasoning !== null) {
      if (typeof body.reasoning !== 'string') {
        return c.json({ ok: false, code: 'validation_error', error: 'reasoning 必须是字符串' }, 400);
      }
      const trimmed = body.reasoning.trim();
      if (trimmed !== '' && !AI_REASONING_LEVELS.has(trimmed)) {
        return c.json(
          { ok: false, code: 'validation_error', error: 'reasoning 仅支持 none、low、medium、high 或空字符串' },
          400
        );
      }
      reasoning = trimmed;
    }

    if (!relayCanAttempt(relayBridge, actor)) {
      return c.json(
        {
          ok: false,
          code: 'relay_offline',
          error: 'AI 通道当前离线，无法完成模型连通性测试。',
        },
        503
      );
    }

    const allowedModels = Array.isArray(liveActor.aiPolicy?.allowedModels)
      ? liveActor.aiPolicy.allowedModels.map((m: string) => String(m).trim()).filter(Boolean)
      : [];
    if (allowedModels.length > 0 && (!model || !allowedModels.includes(model))) {
      return c.json(
        { ok: false, code: 'model_not_allowed', error: '当前账号无权使用所选模型' },
        403
      );
    }

    const startedAt = Date.now();
    try {
      const replyRaw = await relayBridge!.ask({
        actor: liveActor,
        scopeId: 'settings:ai-test',
        requestedCapability: 'restricted',
        authorize,
        ...(model ? { model } : {}),
        ...(reasoning && AI_REASONING_LEVELS.has(reasoning)
          ? { reasoning: reasoning as 'none' | 'low' | 'medium' | 'high' }
          : {}),
        timeoutMs: 20_000,
        messages: [
          { role: 'system', content: '你是模型连通性校验助手，请只回复 OK。' },
          { role: 'user', content: '请回复 OK' },
        ],
      });
      const reply = replyRaw.trim();
      if (!reply) {
        return c.json({ ok: false, code: 'ai_failed', error: 'AI 未返回有效内容' }, 502);
      }
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return c.json({
        ok: true,
        slot,
        model,
        reasoning,
        latencyMs,
        replyPreview: truncateText(reply.replace(/\s+/g, ' ').trim(), 200),
      });
    } catch (err) {
      if (err instanceof DomainError && (err.status === 403 || err.code === 'model_not_allowed' || err.code === 'forbidden')) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
      }
      const rawMsg = err instanceof Error ? err.message : '模型连通性测试失败';
      const msg =
        rawMsg
          .replace(/[\u0000-\u001f\u007f]/g, ' ')
          .replace(/\bBearer\s+[A-Za-z0-9._:/+-]+/gi, 'Bearer [已脱敏]')
          .replace(/\b(?:sk|wba)[_-][A-Za-z0-9._-]+/g, '[已脱敏]')
          .replace(/\bhttps?:\/\/[^\s]+/gi, '[链接已隐藏]')
          .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|opt|etc|root|private)\/)[^\s'"]+/g, '[路径已隐藏]')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 400) || '模型连通性测试失败';
      return c.json({ ok: false, code: 'ai_failed', error: msg }, 502);
    }
  });
}
