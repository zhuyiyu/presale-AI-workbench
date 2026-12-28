import { Hono } from 'hono';
import { z } from 'zod';
import { timingSafeStringEqual } from '../auth/crypto.js';
import { RELAY_INSTANCE_ID_RE, type RelayBridge } from '../ai/relay-bridge.js';
import { DomainError } from '../db/repositories.js';

const CATALOG_BODY_LIMIT_BYTES = 512 * 1024;
const REPLY_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const HEARTBEAT_BODY_LIMIT_BYTES = 8 * 1024;

// Keep top-level shape validation only; individual suggestion entries are validated
// and counted by the unified suggestion normalizer/guard so one bad item never drops the turn.
const StructuredReplySchema = z.object({
  reply: z.string().max(262_144),
  suggestions: z.array(z.unknown()).max(50).optional(),
});

const ReplyBodySchema = z
  .object({
    id: z.string().min(1).max(128),
    session: z.string().regex(/^[0-9a-f]{64}$/),
    text: z.string().max(262_144).optional(),
    error: z.string().max(2048).optional(),
    structured: StructuredReplySchema.optional(),
  })
  .superRefine((v, ctx) => {
    const hasText = v.text !== undefined;
    const hasStructured = v.structured !== undefined;
    const hasError = v.error !== undefined;
    if (hasError && (hasText || hasStructured)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot provide both error and reply content',
      });
      return;
    }
    if (hasText && hasStructured) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot provide both text and structured reply',
      });
      return;
    }
    if (hasError && !v.error!.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Error message must not be blank',
      });
      return;
    }
    if (!hasText && !hasStructured && !hasError) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either text, structured, or error must be provided',
      });
    }
  });

const HeartbeatBodySchema = z.object({
  id: z.string().min(1).max(128),
  session: z.string().regex(/^[0-9a-f]{64}$/),
  stage: z.string().max(64).optional(),
  detail: z.string().max(500).optional(),
  elapsedMs: z.number().finite().nonnegative().optional(),
  round: z.number().int().min(1).max(100).optional(),
});

const CatalogCapabilitiesSchema = z
  .object({
    memory: z.boolean().optional(),
    hostDocs: z.boolean().optional(),
    structuredOutput: z.boolean().optional(),
  })
  .strict();

const CatalogAgentSchema = z.object({
  name: z.string().min(1).max(120),
  agentDisplayName: z.string().max(120).optional(),
  driver: z.string().min(1).max(80),
  version: z.string().max(64).optional(),
  host: z.string().max(120).optional(),
  protocolVersion: z.string().max(32).optional(),
  instanceId: z.string().regex(RELAY_INSTANCE_ID_RE).optional(),
  capabilities: CatalogCapabilitiesSchema.optional(),
});

const CatalogBodySchema = z.object({
  defaultModel: z.string().max(200).optional(),
  models: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        label: z.string().max(200).optional(),
        group: z.string().max(100).optional(),
        tags: z.array(z.string().max(64)).max(20).optional(),
      })
    )
    .max(400)
    .optional(),
  agent: CatalogAgentSchema.nullable().optional(),
});

let warnedMissingRelayToken = false;

const BEARER_HEADER_RE = /^Bearer ([^\s]+)$/;

async function readJsonWithLimit(
  req: Request,
  maxBytes: number
): Promise<{ ok: true; data: unknown } | { ok: false; status: 400 | 413; code: string; error: string }> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, code: 'payload_too_large', error: 'Request body exceeds size limit' };
    }
  }
  const reader = req.body?.getReader();
  if (!reader) {
    return { ok: false, status: 400, code: 'validation_error', error: 'Invalid JSON body' };
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return { ok: false, status: 413, code: 'payload_too_large', error: 'Request body exceeds size limit' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, code: 'validation_error', error: 'Failed to read request body' };
  }
  const rawText = Buffer.concat(chunks).toString('utf8');
  try {
    return { ok: true, data: JSON.parse(rawText) };
  } catch {
    return { ok: false, status: 400, code: 'validation_error', error: 'Invalid JSON body' };
  }
}

export function createRelayRoutes(options: {
  relayBridge: RelayBridge;
  agentToken?: string;
}): Hono {
  const app = new Hono();
  const { relayBridge } = options;
  const configuredToken = typeof options.agentToken === 'string' ? options.agentToken.trim() : '';

  app.use('*', async (c, next) => {
    if (!configuredToken) {
      if (!warnedMissingRelayToken) {
        warnedMissingRelayToken = true;
        console.warn(
          '[workbench-v3-relay] WB_RELAY_AGENT_TOKEN is not configured; relay endpoints are disabled'
        );
      }
      return c.json(
        {
          ok: false,
          code: 'relay_auth_not_configured',
          error: 'Relay agent token is not configured',
        },
        503
      );
    }
    const header = c.req.header('authorization') ?? '';
    const match = BEARER_HEADER_RE.exec(header);
    if (!match || !timingSafeStringEqual(match[1] ?? '', configuredToken)) {
      return c.json({ ok: false, code: 'unauthorized', error: 'Invalid relay agent token' }, 401);
    }
    return next();
  });

  app.get('/status', (c) => {
    const remoteOnline = relayBridge.isRemoteOnline();
    return c.json({
      ok: true,
      online: remoteOnline,
      catalog: remoteOnline
        ? relayBridge.getRemoteCatalog()
        : { defaultModel: '', models: [], updatedAt: '', agent: null },
      connectedAgent: remoteOnline ? relayBridge.getRemoteConnectedAgent() : null,
    });
  });

  app.post('/take', async (c) => {
    const waitMs = Math.min(20_000, Math.max(0, Number(c.req.query('waitMs') ?? 15_000) || 0));
    const instanceId = c.req.header('x-wb-instance')?.trim() || undefined;
    try {
      const task = await relayBridge.take(waitMs, c.req.raw.signal, instanceId);
      if (!task) {
        return c.body(null, 204);
      }
      return c.json(task);
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  app.post('/heartbeat', async (c) => {
    const bodyResult = await readJsonWithLimit(c.req.raw, HEARTBEAT_BODY_LIMIT_BYTES);
    if (!bodyResult.ok) {
      return c.json({ ok: false, code: bodyResult.code, error: bodyResult.error }, bodyResult.status);
    }
    const parsed = HeartbeatBodySchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: parsed.error.message }, 400);
    }
    const instanceId = c.req.header('x-wb-instance')?.trim() || undefined;
    try {
      const result = relayBridge.heartbeat({ ...parsed.data, instanceId });
      return c.json(result);
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  app.post('/reply', async (c) => {
    const bodyResult = await readJsonWithLimit(c.req.raw, REPLY_BODY_LIMIT_BYTES);
    if (!bodyResult.ok) {
      return c.json({ ok: false, code: bodyResult.code, error: bodyResult.error }, bodyResult.status);
    }
    const parsed = ReplyBodySchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: parsed.error.message }, 400);
    }
    const instanceId = c.req.header('x-wb-instance')?.trim() || undefined;
    try {
      relayBridge.reply({
        ...parsed.data,
        instanceId,
      });
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  app.post('/catalog', async (c) => {
    const bodyResult = await readJsonWithLimit(c.req.raw, CATALOG_BODY_LIMIT_BYTES);
    if (!bodyResult.ok) {
      return c.json({ ok: false, code: bodyResult.code, error: bodyResult.error }, bodyResult.status);
    }
    const rawBody =
      bodyResult.data && typeof bodyResult.data === 'object' && !Array.isArray(bodyResult.data)
        ? (bodyResult.data as Record<string, unknown>)
        : null;
    if (
      rawBody &&
      ('protocolVersion' in rawBody || 'instanceId' in rawBody || 'capabilities' in rawBody)
    ) {
      return c.json(
        {
          ok: false,
          code: 'validation_error',
          error: 'Extension fields protocolVersion, instanceId, and capabilities must be nested under agent',
        },
        400
      );
    }
    const parsed = CatalogBodySchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: parsed.error.message }, 400);
    }
    const headerInstanceId = c.req.header('x-wb-instance')?.trim() || undefined;
    const rawProto = parsed.data.agent?.protocolVersion;
    if (rawProto !== undefined && rawProto !== '1.0' && rawProto !== '1.1') {
      return c.json(
        { ok: false, code: 'unsupported_protocol_version', error: `Unsupported protocolVersion: ${rawProto}` },
        409
      );
    }
    const protocolVersion =
      parsed.data.agent === null || parsed.data.agent === undefined ? undefined : (rawProto ?? '1.0');
    const instanceId = parsed.data.agent?.instanceId ?? null;
    const capabilities = parsed.data.agent?.capabilities ?? null;
    try {
      const catalog = relayBridge.updateCatalog({
        defaultModel: parsed.data.defaultModel,
        models: parsed.data.models?.map((m) => ({
          id: m.id,
          label: m.label ?? m.id,
          group: m.group,
          tags: m.tags,
        })),
        agent:
          parsed.data.agent === null || parsed.data.agent === undefined
            ? parsed.data.agent
            : {
                ...parsed.data.agent,
                protocolVersion: protocolVersion ?? '1.0',
              },
        protocolVersion,
        instanceId,
        capabilities,
        headerInstanceId,
      });
      return c.json({ ok: true, ...catalog });
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  return app;
}
