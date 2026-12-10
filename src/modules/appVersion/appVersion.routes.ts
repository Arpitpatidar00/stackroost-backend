import { Router } from 'express';
import { publicRoute } from '@/middleware/auth';
import { validate } from '@/shared/http/validate';
import type { AppVersionController } from './appVersion.controller';
import { policyQuerySchema } from './appVersion.validation';

/** /v1/app — desktop app, no cookies (under appRoutes). */
export function appVersionRoutes(ctrl: AppVersionController): Router {
  const r = Router();
  r.get(
    '/version-policy',
    publicRoute('desktop app update check; public policy, no account data'),
    validate(policyQuerySchema),
    ctrl.policy,
  );
  return r;
}
