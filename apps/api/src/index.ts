import { serve } from '@hono/node-server';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { clearAllSessions, ensureInitialSuperAdmin, resolveStandaloneOwner } from './auth/service.js';
import { closeDatabaseSafely, openDatabase } from './db/client.js';
import { createApiApp, createRelayInternalApp, PRODUCT_VERSION } from './app.js';
import {
  createBackgroundScheduler,
  type BackgroundScheduler,
  type SchedulerStatusSnapshot,
} from './jobs/scheduler.js';

function detectDefaultStaticDir(): string | undefined {
  if (process.env.WB_STATIC_DIR) {
    const explicit = resolve(process.env.WB_STATIC_DIR);
    if (existsSync(explicit)) return explicit;
  }
  const candidates = [
    fileURLToPath(new URL('../../web/dist', import.meta.url)),
    fileURLToPath(new URL('../web/dist', import.meta.url)),
    resolve(process.cwd(), 'apps/web/dist'),
  ];
  for (const dir of candidates) {
    if (existsSync(resolve(dir, 'index.html'))) return dir;
  }
  return undefined;
}

function parseOptionalRelayPort(raw: string | undefined): number | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error('Invalid WB_RELAY_PORT');
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid WB_RELAY_PORT');
  }
  return port;
}

export interface StartedServer {
  server: ReturnType<typeof serve>;
  relayServer: ReturnType<typeof serve> | null;
  db: DatabaseSync;
  port: number;
  shutdown(): Promise<void>;
}

function isValidStandaloneSecret(s: string | undefined): s is string {
  return Boolean(s && s === s.trim() && s !== '1' && /^[\x21-\x7e]+$/.test(s));
}

function validateStandaloneSecrets(h: string | undefined, c: string | undefined, r: string | undefined): void {
  if (!isValidStandaloneSecret(h)) throw new Error('Standalone desktop mode requires valid WB_STANDALONE_SECRET');
  if (!isValidStandaloneSecret(c)) throw new Error('Standalone desktop mode requires valid WB_STANDALONE_CONTROL_SECRET');
  if (h.trim() === c.trim()) throw new Error('WB_STANDALONE_CONTROL_SECRET must differ from WB_STANDALONE_SECRET');
  if (r !== undefined) {
    if (!isValidStandaloneSecret(r)) throw new Error('Standalone desktop mode requires valid WB_RELAY_AGENT_TOKEN');
    if (r.trim() === h.trim() || r.trim() === c.trim()) {
      throw new Error('WB_RELAY_AGENT_TOKEN must differ from standalone secrets');
    }
  }
}

function closeHttpServer(srv: ReturnType<typeof serve> | null): Promise<void> {
  return new Promise<void>((resolveClose) => {
    if (!srv) {
      resolveClose();
      return;
    }
    try {
      srv.close(() => resolveClose());
    } catch {
      resolveClose();
    }
  });
}

function invokeOptionalClose(srv: ReturnType<typeof serve> | null, method: 'closeIdleConnections' | 'closeAllConnections'): void {
  if (!srv) return;
  const candidate = srv as unknown as Record<string, unknown>;
  const fn = candidate[method];
  if (typeof fn === 'function') {
    try {
      fn.call(srv);
    } catch {
      // ignore socket teardown failures during shutdown
    }
  }
}

export function startServer(options: { exitOnFatal?: boolean } = {}): StartedServer {
  const host = process.env.WB_HOST ?? '127.0.0.1';
  const port = Number(process.env.WB_PORT ?? 18097);
  const dbPath = resolve(process.env.WB_DB_PATH ?? './data/workbench-v3.sqlite');
  const standaloneDesktop = process.env.WB_STANDALONE_DESKTOP === '1';
  const edition = process.env.WB_EDITION === 'enterprise' ? 'enterprise' : 'personal';
  const staticDir = detectDefaultStaticDir();
  const relayHost = (process.env.WB_RELAY_HOST ?? '').trim() || '127.0.0.1';
  const relayPort = parseOptionalRelayPort(process.env.WB_RELAY_PORT);
  if (relayPort !== null && relayPort === port) {
    throw new Error('WB_RELAY_PORT must not equal WB_PORT');
  }
  const relayAgentToken = process.env.WB_RELAY_AGENT_TOKEN;

  const standaloneHandshakeSecret = process.env.WB_STANDALONE_SECRET;
  const standaloneControlSecret = process.env.WB_STANDALONE_CONTROL_SECRET;
  if (standaloneDesktop) {
    // Strip secrets from process.env immediately so child processes do not inherit them.
    delete process.env.WB_STANDALONE_SECRET;
    delete process.env.WB_STANDALONE_CONTROL_SECRET;
    delete process.env.WB_RELAY_AGENT_TOKEN;
    if (host !== '127.0.0.1') {
      throw new Error('Standalone desktop mode requires WB_HOST=127.0.0.1');
    }
    validateStandaloneSecrets(standaloneHandshakeSecret, standaloneControlSecret, relayAgentToken);
  }

  const dbDir = dirname(dbPath);
  if (!existsSync(dbDir)) {
    mkdirSync(dbDir, { recursive: true, mode: 0o700 });
    chmodSync(dbDir, 0o700);
  }
  const db = openDatabase(dbPath, { initSchema: true });
  let existingUsers = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number } | undefined)?.n ?? 0
  );
  if (standaloneDesktop) {
    // Clear leftover sessions from previous launches so stale persisted cookies
    // cannot bypass standalone passcode lock checks after restart.
    clearAllSessions(db);
    const owner = resolveStandaloneOwner(db, { autoBindUnique: true, edition });
    if (owner.status === 'none') {
      const anyAdmin = db
        .prepare("SELECT id FROM users WHERE role = 'super_admin' LIMIT 1")
        .get() as { id: string } | undefined;
      if (anyAdmin) {
        console.error('[workbench-v3-api] standalone owner disabled; passwordless auth disabled');
      } else if (existingUsers > 0) {
        ensureInitialSuperAdmin(db, { dataDir: dirname(dbPath), standaloneDesktop: true, edition });
      }
    } else if (owner.status !== 'bound') {
      console.error(`[workbench-v3-api] standalone owner state=${owner.status}; passwordless auth disabled`);
    }
  } else {
    const legacySeedEnv = Boolean(
      (process.env.WB_INIT_ADMIN_USER ?? '').trim() || (process.env.WB_INIT_ADMIN_PASSWORD_FILE ?? '').trim()
    );
    if (existingUsers > 0 || legacySeedEnv) {
      ensureInitialSuperAdmin(db, {
        dataDir: dirname(dbPath),
        standaloneDesktop: false,
        edition,
      });
      existingUsers = Number(
        (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number } | undefined)?.n ?? 0
      );
    }
  }

  let schedulerRef: BackgroundScheduler | null = null;
  let actualPort: number | null = Number.isInteger(port) && port > 0 ? port : null;
  let server: ReturnType<typeof serve> | null = null;
  let relayServer: ReturnType<typeof serve> | null = null;
  let shutdownPromise: Promise<void> | null = null;
  let exitCodeOverride: number | null = null;
  const isCliEntry = Boolean(options.exitOnFatal);

  const cloudEmptyBootstrap = !standaloneDesktop && existingUsers === 0;
  if (cloudEmptyBootstrap && !(process.env.WB_DEPLOYER_CODE ?? '').trim() && !(process.env.WB_DEPLOYER_CODE_FILE ?? '').trim()) {
    console.log(`[workbench-v3-api] bootstrap deployer code file: ${join(dirname(dbPath), 'bootstrap-deployer-code.txt')}`);
  }

  const api = createApiApp({
    db,
    bindHost: host,
    standaloneDesktop,
    standaloneHandshakeSecret,
    standaloneControlSecret,
    getListenPort: () => actualPort,
    onShutdownRequested: () => shutdown(),
    relayAgentToken,
    mountRelayOnMainApp: !relayPort,
    staticDir,
    edition,
    ...(cloudEmptyBootstrap ? { bootstrap: { dataDir: dirname(dbPath) } } : {}),
    getSchedulerStatus: (): SchedulerStatusSnapshot | null =>
      schedulerRef ? schedulerRef.getStatus() : null,
  });
  const { app, actionEngine, sseHub, relayBridge } = api;

  const scheduler = createBackgroundScheduler({
    db,
    actionEngine,
    sseHub,
    relayBridge,
    env: process.env,
  });
  schedulerRef = scheduler;

  const onSignal = (): void => {
    void shutdown();
  };

  // IPC graceful shutdown channel for Windows tests where POSIX SIGTERM is unavailable.
  const onIpcMessage = (message: unknown): void => {
    if (message === 'shutdown') onSignal();
  };

  const detachSignals = (): void => {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('message', onIpcMessage);
    if (typeof process.disconnect === 'function' && process.connected) process.disconnect();
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      detachSignals();
      let failed = false;
      const drainTimeoutMs = 5_000;
      const deadline = Date.now() + drainTimeoutMs;
      const remainingMs = () => Math.max(0, deadline - Date.now());

      // 1. Atomically enter draining state so new requests receive 503.
      api.setDraining(true);

      // 2. Stop scheduler timers immediately before closing HTTP listeners.
      try {
        scheduler.stop();
      } catch (err) {
        failed = true;
        console.warn('[workbench-v3-api] scheduler.stop failed during shutdown:', err);
      }

      // 3. Keep HTTP listeners open during bounded drain so in-flight tasks can receive
      //    POST /api/relay/reply receipts while middleware rejects new business requests with 503.
      const drainBudgetMs = Math.min(4_000, remainingMs());
      const [schedResult, httpResult] = await Promise.all([
        scheduler.stopAndDrain(drainBudgetMs).catch((err) => {
          failed = true;
          console.error('[workbench-v3-api] scheduler.stopAndDrain failed during shutdown:', err);
          return { pending: 1 };
        }),
        api.waitForInFlightRequests(drainBudgetMs).catch((err) => {
          failed = true;
          console.error('[workbench-v3-api] waitForInFlightRequests failed during shutdown:', err);
          return { pending: 1 };
        }),
      ]);

      try {
        sseHub.close();
      } catch (err) {
        failed = true;
        console.warn('[workbench-v3-api] sseHub.close failed during shutdown:', err);
      }

      // 4. Close both HTTP listeners once in-flight handlers have drained (or budget elapsed).
      const closePromises = Promise.all([closeHttpServer(relayServer), closeHttpServer(server)]);
      invokeOptionalClose(relayServer, 'closeIdleConnections');
      invokeOptionalClose(server, 'closeIdleConnections');
      const closeBudgetMs = Math.min(1_000, remainingMs());
      const idleTimer = setTimeout(() => {
        invokeOptionalClose(relayServer, 'closeIdleConnections');
        invokeOptionalClose(server, 'closeIdleConnections');
      }, Math.min(100, closeBudgetMs));
      const forceTimer = setTimeout(() => {
        invokeOptionalClose(relayServer, 'closeAllConnections');
        invokeOptionalClose(server, 'closeAllConnections');
      }, Math.min(500, closeBudgetMs));
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
      if (typeof forceTimer.unref === 'function') forceTimer.unref();

      let closeTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        closePromises,
        new Promise<void>((resolveWait) => {
          closeTimer = setTimeout(resolveWait, closeBudgetMs);
          if (typeof closeTimer.unref === 'function') closeTimer.unref();
        }),
      ]);
      if (closeTimer) clearTimeout(closeTimer);
      clearTimeout(idleTimer);
      clearTimeout(forceTimer);

      // 5. Close relay strictly within the remaining shutdown deadline.
      let relayStuck = false;
      try {
        const budgetMs = remainingMs();
        const relayClosePromise = Promise.resolve().then(() => relayBridge.close());
        relayClosePromise.catch((err) => {
          console.error('[workbench-v3-api] relayBridge.close rejected during shutdown:', err);
        });
        if (budgetMs <= 0) {
          failed = true;
          relayStuck = true;
          console.error('[workbench-v3-api] relayBridge.close skipped: shutdown budget exhausted');
        } else {
          let relayTimer: ReturnType<typeof setTimeout> | null = null;
          const outcome = await Promise.race([
            relayClosePromise.then(
              () => 'closed' as const,
              (err) => {
                console.error('[workbench-v3-api] relayBridge.close failed during shutdown:', err);
                return 'failed' as const;
              }
            ),
            new Promise<'timeout'>((resolveTimeout) => {
              relayTimer = setTimeout(() => resolveTimeout('timeout'), budgetMs);
            }),
          ]);
          if (relayTimer) clearTimeout(relayTimer);
          if (outcome !== 'closed') {
            failed = true;
            relayStuck = true;
            if (outcome === 'timeout') {
              console.error(`[workbench-v3-api] relayBridge.close timed out after ${budgetMs}ms`);
            }
          }
        }
      } catch (err) {
        failed = true;
        relayStuck = true;
        console.error('[workbench-v3-api] relayBridge.close failed during shutdown:', err);
      }

      // 6. Re-check background AI jobs after in-flight HTTP handlers have settled/timed out.
      const aiResult = await api.drainAiJobs(remainingMs()).catch((err) => {
        failed = true;
        console.error('[workbench-v3-api] drainAiJobs failed during shutdown:', err);
        return { pending: 1, persistFailures: 1 };
      });
      if (aiResult.persistFailures > 0) {
        failed = true;
        console.error(
          `[workbench-v3-api] shutdown detected ${aiResult.persistFailures} ai_job persistence failure(s)`
        );
      }

      // 7. Only close SQLite after all DB-touching work has converged.
      const stuckStages: string[] = [];
      if (httpResult.pending > 0) stuckStages.push(`http(${httpResult.pending})`);
      if (schedResult.pending > 0) stuckStages.push(`scheduler(${schedResult.pending})`);
      if (relayStuck) stuckStages.push('relay');
      if (aiResult.pending > 0) stuckStages.push(`ai_jobs(${aiResult.pending})`);

      if (stuckStages.length > 0) {
        failed = true;
        console.error(
          `[workbench-v3-api] shutdown drain timed out with pending work [${stuckStages.join(', ')}]; skipping db.close() to avoid late handle access`
        );
      } else {
        const dbResult = closeDatabaseSafely(db, { busyTimeoutMs: 250 });
        if (!dbResult.closed) {
          failed = true;
        }
      }

      const finalCode = failed ? 1 : (exitCodeOverride ?? 0);
      if (isCliEntry || failed) {
        process.exitCode = finalCode;
      }
    })();
    return shutdownPromise;
  };

  let retriedEphemeral = false;
  const attachServer = (targetPort: number): ReturnType<typeof serve> => {
    const srv = serve({ fetch: app.fetch, hostname: host, port: targetPort }, (info) => {
      actualPort = info.port;
      scheduler.start();
      const listenMsg = `[workbench-v3-api] listening on http://${info.address}:${info.port}${staticDir ? ` (static: ${staticDir})` : ''}`;
      if (standaloneDesktop) {
        process.stdout.write(
          `${JSON.stringify({ ready: true, pid: process.pid, port: info.port, version: PRODUCT_VERSION })}\n`
        );
        console.error(listenMsg);
      } else {
        console.log(listenMsg);
      }
    });
    srv.on('error', (err: NodeJS.ErrnoException) => {
      if (standaloneDesktop && err.code === 'EADDRINUSE' && targetPort !== 0 && !retriedEphemeral) {
        retriedEphemeral = true;
        actualPort = null;
        console.error(
          `[workbench-v3-api] port ${targetPort} in use; retrying once on 127.0.0.1:0`
        );
        void closeHttpServer(srv);
        server = attachServer(0);
        return;
      }
      console.error('[workbench-v3-api] failed to start:', err.message);
      exitCodeOverride = 1;
      void shutdown();
    });
    return srv;
  };
  server = attachServer(port);

  if (relayPort) {
    const relayApp = createRelayInternalApp({
      relayBridge,
      agentToken: relayAgentToken,
    });
    relayServer = serve(
      { fetch: relayApp.fetch, hostname: relayHost, port: relayPort },
      (info) => {
        const msg = `[workbench-v3-relay] listening on http://${info.address}:${info.port}`;
        if (standaloneDesktop) {
          console.error(msg);
        } else {
          console.log(msg);
        }
      }
    );
    relayServer.on('error', (err: Error) => {
      console.error('[workbench-v3-relay] failed to start:', err.message);
      exitCodeOverride = 1;
      void shutdown();
    });
  }

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  if (typeof process.send === 'function') process.on('message', onIpcMessage);

  return {
    server,
    relayServer,
    db,
    get port() {
      return actualPort ?? port;
    },
    shutdown,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startServer({ exitOnFatal: true });
}
