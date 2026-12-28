import { enterpriseAdminActionHandlers } from '../../actions/admin.js';
import { createAdminRoutes } from '../../routes/admin.js';
import type { WorkbenchExtension } from '../contracts.js';

/**
 * Enterprise RBAC extension: mounts /api/admin/* and registers admin.user.* actions.
 * Only loaded when WB_EDITION=enterprise (or explicitly injected via options.extensions).
 */
export function createEnterpriseRbacExtension(): WorkbenchExtension {
  return {
    id: 'enterprise-rbac',
    edition: 'enterprise',
    registerRoutes(ctx) {
      ctx.app.use('/api/admin', ctx.authMw);
      ctx.app.use('/api/admin/*', ctx.authMw);
      ctx.app.route('/api/admin', createAdminRoutes(ctx.db));
    },
    actionHandlers: enterpriseAdminActionHandlers,
  };
}
