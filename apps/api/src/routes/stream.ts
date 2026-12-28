import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { DatabaseSync } from 'node:sqlite';
import {
  can,
  isRestrictedTokenActor,
  isWidgetOnlyTokenActor,
  type Actor,
} from '@workbench/shared';
import { getStandaloneLockEpoch, inspectStandaloneLockState, type AuthEnv, type WorkbenchEdition } from '../auth/middleware.js';
import { refreshActorFromDb, resolveStandaloneOwner } from '../auth/service.js';
import { getUserById } from '../db/repositories.js';
import type { SseEvent, SseHub } from '../sse/hub.js';

function eventRequiresChatPermission(event: SseEvent): boolean {
  if (event.type.startsWith('ai.job_')) return true;
  if (
    event.type === 'mutation' &&
    (event.actionName.startsWith('inbox.') || event.actionName.startsWith('ai.'))
  ) {
    return true;
  }
  return false;
}

function eventRequiresCalendarPermission(event: SseEvent): boolean {
  if (event.type === 'calendar.reminder') return true;
  if (
    event.type === 'mutation' &&
    (event.actionName.startsWith('event.') || event.actionName.startsWith('calendar.'))
  ) {
    return true;
  }
  return false;
}

function eventAllowedForActor(event: SseEvent, actor: Actor | null | undefined): boolean {
  if (!actor) return false;
  if (eventRequiresChatPermission(event) && !can(actor, 'ai.chat')) return false;
  if (eventRequiresCalendarPermission(event) && !can(actor, 'calendar.read')) return false;
  if (!isRestrictedTokenActor(actor)) return true;
  if (isWidgetOnlyTokenActor(actor)) {
    return (
      event.type === 'mutation' ||
      event.type === 'calendar.reminder' ||
      event.type === 'patrol.eod_ready' ||
      event.type === 'patrol.morning_ready'
    );
  }
  // Restricted agent/other scoped tokens never receive chat job or host patrol events.
  return event.type === 'mutation' || event.type === 'calendar.reminder';
}

/**
 * Minimal projection for restricted credentials:
 * - mutation becomes an invalidation marker only (no business entity/action/project/actor data)
 * - reminders/patrol keep only user-facing notification fields.
 */
function projectEventForActor(event: SseEvent, actor: Actor): SseEvent | null {
  if (!isRestrictedTokenActor(actor)) return event;
  if (event.type === 'mutation') {
    return {
      type: 'mutation',
      actionName: 'invalidate',
      entityType: event.entityType === 'settings' ? 'settings' : 'invalidation',
      entityId: '',
      projectId: null,
      actorId: '',
      timestamp: event.timestamp,
    };
  }
  if (event.type === 'calendar.reminder') {
    return {
      type: 'calendar.reminder',
      eventId: event.eventId,
      title: event.title,
      startDate: event.startDate,
      startTime: event.startTime,
      minutesBefore: event.minutesBefore,
      summaryZh: event.summaryZh,
      timestamp: event.timestamp,
    };
  }
  if (event.type === 'patrol.eod_ready' || event.type === 'patrol.morning_ready') {
    return {
      type: event.type,
      date: event.date,
      summaryZh: event.summaryZh,
      timestamp: event.timestamp,
    };
  }
  return null;
}

export function createStreamRoutes(
  sseHub: SseHub,
  options: { db?: DatabaseSync; edition?: WorkbenchEdition } = {}
): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/', (c) => {
    const actor = c.get('actor');
    const sessionId = c.get('sessionId');
    const initialStandalone =
      options.db && actor.authType === 'standalone'
        ? {
            epoch: getStandaloneLockEpoch(options.db),
            lockVersionKey: inspectStandaloneLockState(options.db).versionKey,
            passwordHash: getUserById(options.db, actor.userId)?.password_hash ?? null,
          }
        : null;
    return streamSSE(c, async (stream) => {
      let closed = false;
      let keepAlive: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: () => void = () => {};
      let unregisterCloser: () => void = () => {};
      let resolveWait: () => void = () => {};

      const closeStream = () => {
        if (closed) return;
        closed = true;
        if (keepAlive) {
          clearInterval(keepAlive);
          keepAlive = null;
        }
        unsubscribe();
        unregisterCloser();
        try {
          stream.close();
        } catch {
          // Stream may already be closed by the client.
        }
        resolveWait();
      };
      unregisterCloser = sseHub.registerStreamCloser(closeStream);

      const freshActor = (): Actor | null => {
        if (!options.db) return actor;
        if (actor.authType === 'standalone') {
          const lockState = inspectStandaloneLockState(options.db);
          if (lockState.status !== 'ok' || lockState.enabled) return null;
          const owner = resolveStandaloneOwner(options.db, { autoBindUnique: false, edition: options.edition ?? 'enterprise' });
          if (owner.status !== 'bound' || owner.user.id !== actor.userId) return null;
          if (
            initialStandalone &&
            (getStandaloneLockEpoch(options.db) !== initialStandalone.epoch ||
              (lockState.versionKey ?? null) !== (initialStandalone.lockVersionKey ?? null) ||
              (initialStandalone.passwordHash !== null &&
                getUserById(options.db, actor.userId)?.password_hash !== initialStandalone.passwordHash))
          ) {
            return null;
          }
        }
        return refreshActorFromDb(
          options.db,
          actor,
          sessionId,
          options.edition ?? 'enterprise'
        );
      };

      unsubscribe = sseHub.subscribe(actor.userId, (event: SseEvent) => {
        if (closed) return;
        const current = freshActor();
        if (!current) {
          closeStream();
          return;
        }
        if (!eventAllowedForActor(event, current)) {
          // Filter out events the credential is not allowed to receive. Restricted tokens
          // (widget/agent) never hold ai.chat, so chat events are simply withheld instead of
          // tearing down their stream; revocation/expiry is handled by freshActor() === null.
          return;
        }
        const projected = projectEventForActor(event, current);
        if (!projected) return;
        void stream
          .writeSSE({
            event: projected.type,
            data: JSON.stringify(projected),
          })
          .catch(() => closeStream());
      });

      keepAlive = setInterval(() => {
        if (closed) return;
        const current = freshActor();
        if (!current) {
          closeStream();
          return;
        }
        void stream
          .writeSSE({
            event: 'ping',
            data: JSON.stringify({ ts: Date.now() }),
          })
          .catch(() => closeStream());
      }, 25_000);

      stream.onAbort(() => {
        closeStream();
      });

      await stream.writeSSE({
        event: 'connected',
        data: JSON.stringify({ ok: true, userId: actor.userId, ts: new Date().toISOString() }),
      });

      // Keep stream open until client disconnects or server closes the hub.
      await new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        resolveWait = resolve;
      });
    });
  });

  return app;
}
