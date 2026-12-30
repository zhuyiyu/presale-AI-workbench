import { Hono, type Context } from 'hono';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import rootPkg from '../../../package.json' with { type: 'json' };
import {
  ActionEnvelopeSchema,
  can,
  groupTasksByProject,
  groupTasksByTime,
  isRestrictedTokenActor,
  hasAgentTokenScope,
  sortTasksByCriticalDate,
} from '@workbench/shared';
import { createActionEngine, extractIdempotencyKey, type ActionEngine } from './actions/engine.js';
import type { ActionHandler } from './actions/types.js';
import { isAbsolute } from 'node:path';
import {
  LocalAgentBridge,
  resolveDefaultLocalAgentDeploymentPolicy,
  toOutboundUrlPolicy,
  type CliAgentMode,
  type LocalAgentDeploymentPolicy,
  type OutboundUrlPolicy,
} from './ai/local-agent-bridge.js';
import { RelayBridge } from './ai/relay-bridge.js';
import {
  createAuthMiddleware,
  createAuthRoutes,
  type AuthEnv,
  type WorkbenchEdition,
} from './auth/middleware.js';
import type { BootstrapOptions } from './auth/bootstrap.js';
import {
  DomainError,
  listUserProjectRoles,
  listVisibleProjects,
  listVisibleTasks,
  safeJsonParse,
} from './db/repositories.js';
import {
  PersonalModeExtension,
  createDailyAiQuotaGuard,
  noopAiQuotaGuard,
  type AiQuotaGuard,
  type AuthProvider,
  type PolicyEvaluator,
  type WorkbenchExtension,
} from './extensions/contracts.js';
import { createEnterpriseRbacExtension } from './extensions/enterprise-rbac/index.js';
import type { SchedulerStatusSnapshot } from './jobs/scheduler.js';
import type { NewsFetchFn } from './jobs/news-sources.js';
import { createAgentRoutes } from './routes/agent.js';
import { createAiRoutes } from './routes/ai.js';
import { createCalendarRoutes, queryCalendarRange } from './routes/calendar.js';
import { createCaptureRoutes } from './routes/captures.js';
import { createFollowupRoutes } from './routes/followups.js';
import { createLedgerRoutes } from './routes/ledger.js';
import { createRelayRoutes } from './routes/relay.js';
import { createShutdownRoutes } from './routes/shutdown.js';
import { createStreamRoutes } from './routes/stream.js';
import { createTranscribeHandler, createVoiceRoutes } from './routes/voice.js';
import { createWidgetRoutes } from './routes/widget.js';
import { createWorkspaceRoutes } from './routes/workspace.js';
import {
  countUnreadLearningDays,
  getRecentChangeSummary,
  listInboxSuggestions,
  loadUserSettingsForActor,
  resolveChannelDeploymentInfo,
  resolveHealthSiyuanMeta,
  resolveHealthSnapshotMeta,
} from './routes/workspace-shared.js';
import { SseHub } from './sse/hub.js';

export const PRODUCT_VERSION: string = rootPkg.version;

/**
 * Single-source strict CSP generator bound at app creation time.
 * Cloud mode allows only `connect-src 'self'`; standalone desktop adds Tauri IPC only.
 */
export function buildCspHeader(standaloneDesktop: boolean): string {
  const connectSrc = standaloneDesktop
    ? "connect-src 'self' http://ipc.localhost ipc:"
    : "connect-src 'self'";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    connectSrc,
    "font-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
  ].join('; ');
}

export const STRICT_CSP_HEADER = buildCspHeader(false);

const STANDALONE_CONTROL_HEADER = 'x-workbench-control';

function isExactLoopbackPeer(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function timingSafeSecretEquals(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  if (provided === '1' || expected === '1') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function mergeVaryHeader(existing: string | null | undefined, ...values: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  if (existing) {
    for (const part of existing.split(',')) push(part);
  }
  for (const v of values) push(v);
  return out.join(', ');
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const COMPRESSIBLE_EXTENSIONS = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json', '.txt']);
const GZIP_MIN_BYTES = 256;
const GZIP_CACHE_LIMIT = 100;

function pickYmd(raw: string | undefined, fallbackYmd: string): string {
  const trimmed = (raw ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return fallbackYmd;
  if (Number.isNaN(Date.parse(`${trimmed}T00:00:00Z`))) return fallbackYmd;
  return trimmed;
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const base = Date.parse(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(base)) return ymd;
  return new Date(base + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

export interface CreateApiAppOptions {
  db: DatabaseSync;
  sseHub?: SseHub;
  relayBridge?: RelayBridge;
  relayAgentToken?: string;
  mountRelayOnMainApp?: boolean;
  bindHost?: string;
  standaloneDesktop?: boolean;
  standaloneHandshakeSecret?: string;
  standaloneControlSecret?: string;
  getListenPort?: () => number | null;
  getPeerAddress?: (req: Request) => string | undefined;
  onShutdownRequested?: () => Promise<void> | void;
  staticDir?: string;
  edition?: WorkbenchEdition;
  authProviders?: AuthProvider[];
  policyEvaluator?: PolicyEvaluator;
  quotaGuard?: AiQuotaGuard;
  extensions?: WorkbenchExtension[];
  getSchedulerStatus?: () => SchedulerStatusSnapshot | null;
  newsFetchFn?: NewsFetchFn;
  newsCacheDir?: string;
  localAgentDeployment?: LocalAgentDeploymentPolicy;
  outboundPolicy?: OutboundUrlPolicy;
  bootstrap?: BootstrapOptions;
}

export interface ApiAppInstance {
  app: Hono<AuthEnv>;
  sseHub: SseHub;
  actionEngine: ActionEngine;
  relayBridge: RelayBridge;
  drainAiJobs: (timeoutMs?: number) => Promise<{ pending: number; persistFailures: number }>;
  waitForInFlightRequests: (timeoutMs?: number) => Promise<{ pending: number }>;
  setDraining: (value: boolean) => void;
  isDraining: () => boolean;
}

export function createApiApp(options: CreateApiAppOptions): ApiAppInstance {
  const { db } = options;
  const edition: WorkbenchEdition = options.edition ?? 'personal';
  const sseHub = options.sseHub ?? new SseHub();
  const relayBridge = options.relayBridge ?? new RelayBridge({ db });
  const localAgentDeployment =
    options.localAgentDeployment ??
    resolveDefaultLocalAgentDeploymentPolicy({
      standaloneDesktop: options.standaloneDesktop,
      bindHost: options.bindHost,
      env: process.env,
    });
  const outboundPolicy = options.outboundPolicy ?? toOutboundUrlPolicy(localAgentDeployment);
  const localAgentBridge = new LocalAgentBridge(db, localAgentDeployment, outboundPolicy);
  // Custom test doubles may omit the optional local fallback hook; attach only when supported.
  if (typeof relayBridge.setLocalFallback === 'function') {
    relayBridge.setLocalFallback(localAgentBridge);
  }
  const broadcastAiChannelStatus = (notice: {
    ownerUserId: string | null;
    source: 'local' | 'remote';
    online: boolean;
    reason: string;
  }) => {
    if (!notice.ownerUserId || !notice.online) return;
    sseHub.broadcastToUsers([notice.ownerUserId], {
      type: 'ai.channel_status',
      source: notice.source,
      online: true,
      reason: notice.reason,
      timestamp: new Date().toISOString(),
    });
  };
  if (typeof relayBridge.setChannelStatusListener === 'function') {
    relayBridge.setChannelStatusListener(broadcastAiChannelStatus);
  }
  if (typeof localAgentBridge.setChannelStatusListener === 'function') {
    localAgentBridge.setChannelStatusListener(broadcastAiChannelStatus);
  }

  // Assemble active extensions: enterprise edition auto-enables enterprise-rbac;
  // personal edition uses the no-op baseline plus any explicitly injected extensions.
  const injectedExtensions = options.extensions ?? [];
  const extensions: WorkbenchExtension[] = [];
  if (edition === 'enterprise') {
    if (!injectedExtensions.some((ext) => ext.id === 'enterprise-rbac')) {
      extensions.push(createEnterpriseRbacExtension());
    }
  } else {
    extensions.push(PersonalModeExtension);
  }
  extensions.push(...injectedExtensions);

  const extraHandlers: Record<string, ActionHandler> = {};
  for (const ext of extensions) {
    if (ext.actionHandlers) {
      Object.assign(extraHandlers, ext.actionHandlers);
    }
  }

  const actionEngine = createActionEngine(db, sseHub, {
    edition,
    extraHandlers,
    policyEvaluator: options.policyEvaluator,
    localAgentBridge,
    relayBridge,
  });

  const app = new Hono<AuthEnv>();
  const gzipCache = new Map<string, { mtimeMs: number; gz: Buffer }>();
  const standaloneDesktop = Boolean(options.standaloneDesktop);
  const cspHeader = buildCspHeader(standaloneDesktop);
  let draining = false;
  let shutdownTriggered = false;
  const inFlightRequests = new Set<Promise<void>>();
  let drainAiJobsFn: (
    timeoutMs?: number
  ) => Promise<{ pending: number; persistFailures: number }> = async () => ({
    pending: 0,
    persistFailures: 0,
  });

  const waitForInFlightRequests = async (timeoutMs = 5_000): Promise<{ pending: number }> => {
    const waitDeadline = Date.now() + Math.max(0, timeoutMs);
    while (inFlightRequests.size > 0) {
      const left = waitDeadline - Date.now();
      if (left <= 0) break;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.allSettled([...inFlightRequests]),
          new Promise<void>((resolveWait) => {
            timer = setTimeout(resolveWait, left);
            if (typeof timer.unref === 'function') timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { pending: inFlightRequests.size };
  };

  const TAURI_DESKTOP_ORIGINS = new Set([
    'http://tauri.localhost',
    'https://tauri.localhost',
    'tauri://localhost',
  ]);

  const applySecurityHeaders = (c: Context<AuthEnv>, extraVary?: string): void => {
    const mergedVary = extraVary
      ? mergeVaryHeader(c.res.headers.get('vary'), extraVary)
      : mergeVaryHeader(c.res.headers.get('vary'));
    if (mergedVary) {
      c.header('Vary', mergedVary);
    }
    c.header('Content-Security-Policy', cspHeader);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
  };

  // Global security, strict CSP headers (single function bound to app mode),
  // Vary merging, draining gate, and narrow CORS strictly for Tauri Cloud-Thin desktop widget.
  app.use('*', async (c, next) => {
    const origin = c.req.header('origin') ?? '';
    const isTauriDesktop = TAURI_DESKTOP_ORIGINS.has(origin);
    if (isTauriDesktop && c.req.method === 'OPTIONS') {
      const res = new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
          'Access-Control-Max-Age': '600',
          'Content-Security-Policy': cspHeader,
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'same-origin',
          Vary: 'Origin',
        },
      });
      return res;
    }
    const isInternalShutdown =
      standaloneDesktop && c.req.method === 'POST' && c.req.path === '/api/internal/shutdown';
    const isInflightRelayReceipt =
      c.req.method === 'POST' && (c.req.path === '/api/relay/reply' || c.req.path === '/api/relay/heartbeat');
    if (draining && !isInternalShutdown && !isInflightRelayReceipt) {
      const res = c.json(
        { ok: false, code: 'server_draining', error: '服务正在关停中，暂不接收新请求' },
        503
      );
      c.res = res;
      if (isTauriDesktop) {
        c.header('Access-Control-Allow-Origin', origin);
      }
      applySecurityHeaders(c, isTauriDesktop ? 'Origin' : undefined);
      return c.res;
    }
    if (!isInternalShutdown) {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      inFlightRequests.add(done);
      try {
        await next();
      } finally {
        inFlightRequests.delete(done);
        resolveDone();
      }
    } else {
      await next();
    }
    if (isTauriDesktop) {
      c.header('Access-Control-Allow-Origin', origin);
    }
    applySecurityHeaders(c, isTauriDesktop ? 'Origin' : undefined);
  });

  app.get('/health', (c) => {
    return c.json({
      ok: true,
      version: PRODUCT_VERSION,
      edition,
      channelOnline: relayBridge.isRemoteOnline(),
    });
  });

  // Standalone-only internal control endpoints (strictly separate from business routes).
  if (standaloneDesktop) {
    const verifyControlRequest = (
      c: Context<AuthEnv>
    ): {
      ok: true;
      outgoing?: { writableEnded?: boolean; once?: (event: string, listener: () => void) => void };
    } | { ok: false; response: Response } => {
      const nodeEnv = c.env as
        | {
            incoming?: { socket?: { remoteAddress?: string } };
            outgoing?: {
              writableEnded?: boolean;
              once?: (event: string, listener: () => void) => void;
            };
          }
        | undefined;
      const peerAddress =
        options.getPeerAddress?.(c.req.raw) ?? nodeEnv?.incoming?.socket?.remoteAddress;
      if (!isExactLoopbackPeer(peerAddress)) {
        return {
          ok: false,
          response: c.json({ ok: false, code: 'forbidden', error: 'Loopback peer required' }, 403),
        };
      }
      if (c.req.header('origin') !== undefined) {
        return {
          ok: false,
          response: c.json({ ok: false, code: 'forbidden', error: 'Browser Origin rejected' }, 403),
        };
      }
      const listenPort = options.getListenPort?.() ?? null;
      const hostHeader = (c.req.header('host') ?? '').trim();
      if (listenPort === null || hostHeader !== `127.0.0.1:${listenPort}`) {
        return {
          ok: false,
          response: c.json(
            { ok: false, code: 'forbidden', error: 'Exact loopback Host:port required' },
            403
          ),
        };
      }
      const providedSecret = c.req.header(STANDALONE_CONTROL_HEADER);
      if (!timingSafeSecretEquals(providedSecret, options.standaloneControlSecret)) {
        return {
          ok: false,
          response: c.json({ ok: false, code: 'unauthorized', error: 'Invalid control secret' }, 401),
        };
      }
      return { ok: true, outgoing: nodeEnv?.outgoing };
    };

    app.post('/api/internal/shutdown', (c) => {
      const guard = verifyControlRequest(c);
      if (!guard.ok) return guard.response;

      draining = true;
      if (!shutdownTriggered) {
        shutdownTriggered = true;
        let dispatched = false;
        const dispatch = () => {
          if (dispatched) return;
          dispatched = true;
          void Promise.resolve(options.onShutdownRequested?.()).catch((err) => {
            console.error('[workbench-v3-api] onShutdownRequested failed:', err);
          });
        };
        const outgoing = guard.outgoing;
        if (outgoing && typeof outgoing.once === 'function' && !outgoing.writableEnded) {
          outgoing.once('finish', dispatch);
          outgoing.once('close', dispatch);
        } else {
          setImmediate(dispatch);
        }
      }

      return c.json({ ok: true, state: 'draining' }, 202);
    });

    app.post('/api/internal/local-agent-path', async (c) => {
      const guard = verifyControlRequest(c);
      if (!guard.ok) return guard.response;

      const raw = await c.req.json().catch(() => null);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return c.json({ ok: false, code: 'validation_error', error: 'Invalid control payload' }, 400);
      }
      const rec = raw as Record<string, unknown>;
      const validDrivers = new Set<CliAgentMode>(['cli_claude', 'cli_codex', 'cli_opencode']);
      if (rec.action === 'clear') {
        if (rec.driverId !== undefined) {
          if (typeof rec.driverId !== 'string' || !validDrivers.has(rec.driverId as CliAgentMode)) {
            return c.json({ ok: false, code: 'validation_error', error: 'Invalid driverId' }, 400);
          }
          localAgentBridge.clearApprovedCliDriver(rec.driverId as CliAgentMode);
        } else {
          localAgentBridge.clearApprovedCliDriver();
        }
        return c.json({ ok: true, approved: localAgentBridge.listApprovedCliDrivers() });
      }
      if (rec.action === 'approve') {
        const driverId = typeof rec.driverId === 'string' ? rec.driverId : '';
        if (!validDrivers.has(driverId as CliAgentMode)) {
          return c.json({ ok: false, code: 'validation_error', error: 'Invalid driverId' }, 400);
        }
        const executablePath = typeof rec.executablePath === 'string' ? rec.executablePath : '';
        const isAbs = isAbsolute(executablePath) || /^[A-Za-z]:[\\/]/.test(executablePath);
        if (
          !executablePath ||
          executablePath.length > 1024 ||
          /[\0\r\n]/.test(executablePath) ||
          !isAbs
        ) {
          return c.json(
            { ok: false, code: 'validation_error', error: 'executablePath must be a valid absolute path' },
            400
          );
        }
        const displayName =
          typeof rec.displayName === 'string' && rec.displayName.trim()
            ? rec.displayName.trim().slice(0, 80)
            : driverId;
        localAgentBridge.approveCliDriver({
          driverId: driverId as CliAgentMode,
          executablePath,
          displayName,
        });
        return c.json({ ok: true, approved: localAgentBridge.listApprovedCliDrivers() });
      }
      return c.json({ ok: false, code: 'validation_error', error: 'Invalid action' }, 400);
    });
  }

  app.route(
    '/api/auth',
    createAuthRoutes({
      db,
      bindHost: options.bindHost,
      standaloneDesktop: options.standaloneDesktop,
      standaloneHandshakeSecret: options.standaloneHandshakeSecret,
      edition,
      authProviders: options.authProviders,
      bootstrap: options.bootstrap,
      onLogout: () => {
        localAgentBridge.clearAllVerifications();
      },
    })
  );

  // Worker-facing unique AI relay channel endpoints (/take, /reply, /catalog, /status).
  // In dual-port isolation mode (WB_RELAY_PORT set), these are served only by
  // createRelayInternalApp on the dedicated internal listener, never on the Web port.
  if (options.mountRelayOnMainApp !== false) {
    app.route(
      '/api/relay',
      createRelayRoutes({
        relayBridge,
        agentToken: options.relayAgentToken,
      })
    );
  }

  const authMw = createAuthMiddleware({
    db,
    bindHost: options.bindHost,
    standaloneDesktop: options.standaloneDesktop,
    standaloneHandshakeSecret: options.standaloneHandshakeSecret,
    edition,
    authProviders: options.authProviders,
  });

  // First-screen request consolidation: one authenticated boot payload
  app.use('/api/bootstrap', authMw);
  app.get('/api/bootstrap', (c) => {
    const actor = c.get('actor');
    if (isRestrictedTokenActor(actor)) {
      return c.json(
        { ok: false, code: 'forbidden', error: '受限访问密钥无权访问聚合启动接口' },
        403
      );
    }
    const defaultToday = new Date().toISOString().slice(0, 10);
    const today = pickYmd(c.req.query('today'), defaultToday);
    const from = pickYmd(c.req.query('from'), addDaysYmd(today, -15));
    const to = pickYmd(c.req.query('to'), addDaysYmd(today, 45));

    const roleMap = listUserProjectRoles(db, actor.userId);
    const rawProjects = listVisibleProjects(db, actor, { forGlobalAi: false });
    const projectById = new Map(rawProjects.map((p) => [p.id, p]));
    const projects = rawProjects.map((p) => ({
      ...p,
      canEdit: can(actor, 'project.update', {
        ownerId: p.owner_id,
        projectOwnerId: p.owner_id,
        projectVisibility: p.visibility,
        projectMemberRole: roleMap.get(p.id) ?? null,
      }),
    }));
    const tasks = sortTasksByCriticalDate(
      listVisibleTasks(db, actor, { forGlobalAi: false }),
      today
    ).map((t) => {
      const proj = t.project_id ? projectById.get(t.project_id) : undefined;
      const memberRole = t.project_id ? (roleMap.get(t.project_id) ?? null) : null;
      return {
        ...t,
        canEdit: can(actor, 'task.update', {
          ownerId: t.owner_id,
          projectOwnerId: proj?.owner_id,
          projectVisibility: proj?.visibility,
          projectMemberRole: memberRole,
        }),
      };
    });
    const events = queryCalendarRange(db, actor, from, to, { forGlobalAi: false }).items;
    const inbox = listInboxSuggestions(db, actor.userId, 'pending');
    const settings = loadUserSettingsForActor(db, actor, { localAgentBridge });
    const { recentChangeCount, latestActiveChange } = getRecentChangeSummary(db, actor.userId);
    const pendingCaptureCount = Number(
      (
        db
          .prepare("SELECT COUNT(*) AS n FROM captures WHERE owner_id = ? AND status = 'pending'")
          .get(actor.userId) as { n: number }
      )?.n ?? 0
    );

    const aiView = relayBridge.resolveForActor(actor);
    const aiDeployment = resolveChannelDeploymentInfo(localAgentBridge, actor, standaloneDesktop);
    return c.json({
      ok: true,
      today,
      projects,
      tasks,
      events,
      inbox,
      settings,
      healthMeta: {
        snapshot: resolveHealthSnapshotMeta(db),
        siyuan: resolveHealthSiyuanMeta(db, actor.userId),
      },
      aiStatus: {
        source: aiView.source,
        configured: aiView.configured,
        online: aiView.online,
        protocolVersion: aiView.protocolVersion,
        catalog: aiView.catalog,
        connectedAgent: aiView.connectedAgent,
        agentDisplayName: aiView.agentDisplayName,
        features: aiView.features,
        localVerified: 'localVerified' in aiView ? Boolean(aiView.localVerified) : false,
        deploymentMode: aiDeployment.deploymentMode,
        localBridgeAllowed: aiDeployment.localBridgeAllowed,
        localCliAllowed: aiDeployment.localCliAllowed,
      },
      unreadLearningCount: countUnreadLearningDays(db, actor.userId),
      pendingCaptureCount,
      recentChangeCount,
      latestActiveChange,
    });
  });

  // Actions listing & execution
  app.use('/api/actions', authMw);
  app.use('/api/actions/*', authMw);

  app.get('/api/actions', (c) => {
    return c.json({ ok: true, actions: actionEngine.listContracts() });
  });

  app.post('/api/actions/:name', async (c) => {
    const actor = c.get('actor');
    const actionName = c.req.param('name');
    const raw = await c.req.json().catch(() => ({}));
    const parsed = ActionEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: parsed.error.message }, 400);
    }

    const payload = parsed.data.payload ?? parsed.data.input ?? {};
    const baseVersion = parsed.data.baseVersion ?? parsed.data.baseRevision;
    const idempotencyKey = extractIdempotencyKey({
      rawBody: raw,
      idempotencyHeader: c.req.header('idempotency-key'),
      xIdempotencyHeader: c.req.header('x-idempotency-key'),
    });

    try {
      const result = actionEngine.execute({
        actionName,
        actor,
        payload,
        idempotencyKey,
        clientMutationId: parsed.data.clientMutationId,
        expectedActorUserId: parsed.data.expectedActorUserId,
        baseVersion,
        dryRun: parsed.data.dryRun,
        via: actor.authType === 'token' ? 'cli' : parsed.data.via,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json(
          {
            ok: false,
            code: err.code,
            error: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
          err.status as 400
        );
      }
      throw err;
    }
  });

  // Protected feature route groups
  app.use('/api/calendar/*', authMw);
  app.route('/api/calendar', createCalendarRoutes({ db, relayBridge }));

  app.use('/api/stream', authMw);
  app.route('/api/stream', createStreamRoutes(sseHub, { db, edition }));

  app.use('/api/agent/*', authMw);
  app.use('/api/agent/*', async (c, next) => {
    const actor = c.get('actor');
    if (!hasAgentTokenScope(actor)) {
      return c.json(
        { ok: false, code: 'forbidden', error: '当前访问密钥无权访问 Agent 接口' },
        403
      );
    }
    return next();
  });
  app.route(
    '/api/agent',
    createAgentRoutes({ db, actionEngine, relayBridge, localAgentBridge })
  );

  // Feature extensions (enterprise-rbac mounts /api/admin/* and admin.user.* handlers)
  const extensionRouteCtx = {
    app,
    db,
    authMw,
    actionEngine,
    sseHub,
    relayBridge,
    edition,
  };
  for (const ext of extensions) {
    ext.registerRoutes?.(extensionRouteCtx);
  }

  const hasEnterpriseAdminExtension = extensions.some((ext) => ext.id === 'enterprise-rbac');
  if (edition === 'personal' && !hasEnterpriseAdminExtension) {
    app.use('/api/admin', authMw);
    app.use('/api/admin/*', authMw);
    const personalAdminGate = (c: Context<AuthEnv>) =>
      c.json(
        {
          ok: false,
          code: 'enterprise_edition_required',
          error: '当前为个人版，未启用企业管理模块',
        },
        501
      );
    app.all('/api/admin', personalAdminGate);
    app.all('/api/admin/*', personalAdminGate);
  }

  // Personal self-audit: current user's own recent audit logs
  app.use('/api/audit/self', authMw);
  app.get('/api/audit/self', (c) => {
    const actor = c.get('actor');
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 20) || 20));
    const logs = db
      .prepare('SELECT * FROM audit_logs WHERE actor_id = ? ORDER BY id DESC LIMIT ?')
      .all(actor.userId, limit);
    return c.json({ ok: true, logs });
  });

  app.use('/api/widget/*', authMw);
  app.route('/api/widget', createWidgetRoutes(db));

  app.use('/api/voice/*', authMw);
  app.route('/api/voice', createVoiceRoutes({ db, relayBridge, sseHub, outboundPolicy }));

  app.use('/api/captures', authMw);
  app.use('/api/captures/*', authMw);
  app.route('/api/captures', createCaptureRoutes({ db, actionEngine, relayBridge }));

  app.use('/api/followups', authMw);
  app.use('/api/followups/*', authMw);
  app.route('/api/followups', createFollowupRoutes({ db, relayBridge }));

  app.use('/api/shutdown/*', authMw);
  app.route('/api/shutdown', createShutdownRoutes({ db, relayBridge }));

  app.use('/api/review/*', authMw);
  app.route('/api/review', createLedgerRoutes({ db, relayBridge }));

  app.use('/api/ai/*', authMw);
  app.route('/api/ai', createTranscribeHandler({ db, relayBridge, outboundPolicy }));
  app.route(
    '/api/ai',
    createAiRoutes({
      db,
      relayBridge,
      localAgentBridge,
      standaloneDesktop,
      actionEngine,
      quotaGuard: options.quotaGuard ?? (edition === 'enterprise' ? createDailyAiQuotaGuard(db) : noopAiQuotaGuard),
      sseHub,
      isDraining: () => draining,
      onBackgroundJobDrain: (drain) => {
        drainAiJobsFn = drain;
      },
    })
  );

  // Core workspace read endpoints
  app.use('/api/projects', authMw);
  app.get('/api/projects', (c) => {
    const actor = c.get('actor');
    const forGlobalAi = c.req.query('globalAi') === '1';
    const roleMap = listUserProjectRoles(db, actor.userId);
    const projects = listVisibleProjects(db, actor, { forGlobalAi }).map((p) => ({
      ...p,
      canEdit: can(actor, 'project.update', {
        ownerId: p.owner_id,
        projectOwnerId: p.owner_id,
        projectVisibility: p.visibility,
        projectMemberRole: roleMap.get(p.id) ?? null,
      }),
    }));
    return c.json({ ok: true, projects });
  });

  app.use('/api/tasks', authMw);
  app.get('/api/tasks', (c) => {
    const actor = c.get('actor');
    const forGlobalAi = c.req.query('globalAi') === '1';
    const today = c.req.query('today') ?? new Date().toISOString().slice(0, 10);
    const groupBy = c.req.query('groupBy') ?? '';
    const roleMap = listUserProjectRoles(db, actor.userId);
    const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: false });
    const projectById = new Map(visibleProjects.map((p) => [p.id, p]));
    const tasks = sortTasksByCriticalDate(listVisibleTasks(db, actor, { forGlobalAi }), today).map(
      (t) => {
        const proj = t.project_id ? projectById.get(t.project_id) : undefined;
        const memberRole = t.project_id ? (roleMap.get(t.project_id) ?? null) : null;
        return {
          ...t,
          canEdit: can(actor, 'task.update', {
            ownerId: t.owner_id,
            projectOwnerId: proj?.owner_id,
            projectVisibility: proj?.visibility,
            projectMemberRole: memberRole,
          }),
        };
      }
    );

    if (groupBy === 'time') {
      return c.json({ ok: true, today, tasks, groups: groupTasksByTime(tasks, today) });
    }
    if (groupBy === 'project') {
      const projects = listVisibleProjects(db, actor, { forGlobalAi });
      const nameMap = new Map(projects.map((p) => [p.id, p.name]));
      return c.json({
        ok: true,
        today,
        tasks,
        groups: groupTasksByProject(tasks, today, nameMap),
      });
    }
    return c.json({ ok: true, today, tasks });
  });

  app.use('/api/notes', authMw);
  app.get('/api/notes', (c) => {
    const actor = c.get('actor');
    const projectId = c.req.query('projectId') ?? '';
    const rows = projectId
      ? db
          .prepare(
            `SELECT DISTINCT n.* FROM notes n
             LEFT JOIN projects p ON p.id = n.project_id
             LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
             WHERE (n.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL))
               AND n.project_id = ?
             ORDER BY n.pinned DESC, n.created_at DESC`
          )
          .all(actor.userId, actor.userId, projectId)
      : db
          .prepare(
            `SELECT DISTINCT n.* FROM notes n
             LEFT JOIN projects p ON p.id = n.project_id
             LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
             WHERE n.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL)
             ORDER BY n.pinned DESC, n.created_at DESC`
          )
          .all(actor.userId, actor.userId);
    return c.json({ ok: true, notes: rows });
  });

  app.use('/api/tokens', authMw);
  app.get('/api/tokens', (c) => {
    const actor = c.get('actor');
    const rows = db
      .prepare(
        `SELECT id, name, prefix, scopes_json, allow_direct_write, last_used_at, revoked_at, created_at
         FROM api_tokens
         WHERE user_id = ?
         ORDER BY created_at DESC`
      )
      .all(actor.userId) as Array<{
      id: string;
      name: string;
      prefix: string;
      scopes_json: string;
      allow_direct_write: number;
      last_used_at: string | null;
      revoked_at: string | null;
      created_at: string;
    }>;
    return c.json({
      ok: true,
      tokens: rows.map((r) => ({
        id: r.id,
        name: r.name,
        prefix: r.prefix,
        scopes: safeJsonParse<string[]>(r.scopes_json, []),
        allowDirectWrite: Boolean(r.allow_direct_write),
        lastUsedAt: r.last_used_at,
        revokedAt: r.revoked_at,
        createdAt: r.created_at,
      })),
    });
  });

  app.use('/api/settings', authMw);
  app.use('/api/settings/*', authMw);
  app.get('/api/settings', (c) => {
    const actor = c.get('actor');
    return c.json({
      ok: true,
      settings: loadUserSettingsForActor(db, actor, { localAgentBridge }),
    });
  });

  // Additional workspace endpoints (/api/projects/:id/members, /api/documents, /api/inbox, /api/changes, /api/learning, /api/news, /api/onboarding/seed-demo)
  app.use('/api/users/*', authMw);
  app.use('/api/projects/*', authMw);
  app.use('/api/documents', authMw);
  app.use('/api/inbox', authMw);
  app.use('/api/changes', authMw);
  app.use('/api/learning', authMw);
  app.use('/api/learning/*', authMw);
  app.use('/api/news', authMw);
  app.use('/api/news/*', authMw);
  app.use('/api/onboarding/*', authMw);
  app.use('/api/workspace/*', authMw);
  app.use('/api/siyuan/*', authMw);
  app.route(
    '/api',
    createWorkspaceRoutes({
      db,
      actionEngine,
      sseHub,
      relayBridge,
      localAgentBridge,
      standaloneDesktop: Boolean(options.standaloneDesktop),
      getSchedulerStatus: options.getSchedulerStatus,
      newsFetchFn: options.newsFetchFn,
      newsCacheDir: options.newsCacheDir,
    } as Parameters<typeof createWorkspaceRoutes>[0] & {
      newsFetchFn?: NewsFetchFn;
      newsCacheDir?: string;
    })
  );

  // Static frontend bundle hosting with SPA fallback (strict CSP already set globally)
  if (options.staticDir && existsSync(options.staticDir)) {
    const rootDir = resolve(options.staticDir);
    const indexPath = resolve(rootDir, 'index.html');

    const serveStaticFile = (
      c: Context<AuthEnv>,
      filePath: string,
      mime: string,
      cacheControl: string,
      ext: string
    ): Response => {
      const stat = statSync(filePath);
      const headers: Record<string, string> = {
        'Content-Type': mime,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin',
      };
      const compressible = COMPRESSIBLE_EXTENSIONS.has(ext);
      const largeEnough = stat.size >= GZIP_MIN_BYTES;
      if (compressible && largeEnough) {
        headers['Vary'] = 'Accept-Encoding';
        const acceptEncoding = (c.req.header('accept-encoding') ?? '').toLowerCase();
        if (acceptEncoding.includes('gzip')) {
          let entry = gzipCache.get(filePath);
          if (!entry || entry.mtimeMs !== stat.mtimeMs) {
            const gz = gzipSync(readFileSync(filePath));
            if (!entry && gzipCache.size >= GZIP_CACHE_LIMIT) {
              const oldestKey = gzipCache.keys().next().value;
              if (oldestKey !== undefined) gzipCache.delete(oldestKey);
            }
            entry = { mtimeMs: stat.mtimeMs, gz };
            gzipCache.set(filePath, entry);
          }
          headers['Content-Encoding'] = 'gzip';
          return new Response(new Uint8Array(entry.gz), { status: 200, headers });
        }
      }
      return new Response(readFileSync(filePath), { status: 200, headers });
    };

    app.get('*', (c) => {
      const reqPath = c.req.path;
      if (reqPath.startsWith('/api/')) {
        return c.json({ ok: false, code: 'not_found', error: 'API route not found' }, 404);
      }

      const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const candidate = resolve(rootDir, relPath);
      const safeInside = candidate === rootDir || candidate.startsWith(`${rootDir}${sep}`);

      if (safeInside && existsSync(candidate) && statSync(candidate).isFile()) {
        const ext = extname(candidate).toLowerCase();
        const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
        const cache = reqPath.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';
        return serveStaticFile(c, candidate, mime, cache, ext);
      }

      if (!extname(reqPath) && existsSync(indexPath)) {
        return serveStaticFile(c, indexPath, 'text/html; charset=utf-8', 'no-cache', '.html');
      }

      return c.text('Not Found', 404);
    });
  }

  return {
    app,
    sseHub,
    actionEngine,
    relayBridge,
    drainAiJobs: (timeoutMs?: number) => drainAiJobsFn(timeoutMs),
    waitForInFlightRequests,
    setDraining: (value: boolean) => {
      draining = value;
    },
    isDraining: () => draining,
  };
}

/**
 * Dedicated internal relay app mounted at root (/status, /take, /reply, /catalog)
 * for physical dual-port isolation from the Web port. Reuses the exact same
 * createRelayRoutes constant-time Bearer token guard.
 */
export function createRelayInternalApp(options: {
  relayBridge: RelayBridge;
  agentToken?: string;
}): Hono {
  const relayApp = new Hono();
  relayApp.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
  });
  relayApp.route(
    '/',
    createRelayRoutes({
      relayBridge: options.relayBridge,
      agentToken: options.agentToken,
    })
  );
  return relayApp;
}
