import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { can } from '@workbench/shared';
import type { AuthEnv } from '../auth/middleware.js';
import { mapUserRow, type DbUserRow } from '../db/repositories.js';

export function createAdminRoutes(db: DatabaseSync): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/users', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'admin.users.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Admin access required' }, 403);
    }
    const rows = db
      .prepare('SELECT * FROM users ORDER BY created_at ASC')
      .all() as unknown as DbUserRow[];
    return c.json({
      ok: true,
      users: rows.map(mapUserRow),
    });
  });

  app.get('/audit-logs', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'admin.audit.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Audit log access required' }, 403);
    }
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
    const rows = db
      .prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?')
      .all(limit);
    return c.json({
      ok: true,
      logs: rows,
    });
  });

  return app;
}
