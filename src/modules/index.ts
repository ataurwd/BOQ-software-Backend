import { Router, RequestHandler } from 'express';
import { authRouter } from './auth/auth.routes.ts';
import { adminRouter } from './admin/admin.routes.ts';
import { crmRouter } from './crm/crm.routes.ts';
import { projectsRouter } from './projects/projects.routes.ts';
import { boqRouter } from './boq/boq.routes.ts';
import { materialsRouter } from './materials/materials.routes.ts';
import { quotationsRouter } from './quotations/quotations.routes.ts';
import { procurementRouter } from './procurement/procurement.routes.ts';
import { accountingRouter } from './accounting/accounting.routes.ts';

/**
 * Registers all domain modules cleanly behind DB connection readiness.
 * Exposed on both /api and /api/v1 prefixes for backwards compatibility.
 */
export function buildApiRouter(ensureDb: RequestHandler): Router {
  const api = Router();
  api.use(ensureDb);

  api.use('/auth', authRouter);
  api.use('/', adminRouter);
  api.use('/', crmRouter);
  api.use('/', projectsRouter);
  api.use('/', boqRouter);
  api.use('/', materialsRouter);
  api.use('/', quotationsRouter);
  api.use('/', procurementRouter);
  api.use('/', accountingRouter);

  return api;
}
