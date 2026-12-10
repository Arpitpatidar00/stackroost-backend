import type { Request, Response } from 'express';
import { ok } from '@/shared/http/response';
import { input } from '@/shared/http/validate';
import type { AppVersionService } from './appVersion.service';
import { policyQuerySchema } from './appVersion.validation';

/** Desktop app: forced-update policy (public; no account data). */
export class AppVersionController {
  constructor(private readonly versions: AppVersionService) {}

  policy = async (req: Request, res: Response) => {
    const { query } = input(req, policyQuerySchema);
    // Short shared cache: a raised minimum reaches every app within minutes.
    res.setHeader('Cache-Control', 'public, max-age=300');
    ok(res, await this.versions.policy(query.platform, query.version));
  };
}
