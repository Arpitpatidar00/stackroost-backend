import type { Request, Response } from 'express';
import { actorOf, principal } from '@/middleware/auth';
import { noContent, ok } from '@/shared/http/response';
import { input } from '@/shared/http/validate';
import { connectCodeSchema } from '@/modules/licenses/licenses.validation';
import type { AccountService } from './account.service';
import { removeDeviceSchema } from './account.validation';

export class AccountController {
  constructor(private readonly account: AccountService) {}

  overview = async (req: Request, res: Response) => {
    const { accountId, email } = principal(req);
    ok(res, await this.account.overview(accountId, email));
  };

  removeDevice = async (req: Request, res: Response) => {
    const { params } = input(req, removeDeviceSchema);
    await this.account.removeDevice(principal(req).accountId, params.deviceId);
    noContent(res);
  };

  /** DELETE /account → 204. Every session is gone server-side, so the cookie is inert. */
  deleteAccount = async (req: Request, res: Response) => {
    await this.account.deleteAccount(actorOf(req));
    noContent(res);
  };

  /** POST /account/app-code → { code } for the app on this Mac ("Continue with Google" there). */
  createAppCode = async (req: Request, res: Response) => {
    const { accountId, email } = principal(req);
    const { body } = input(req, connectCodeSchema);
    ok(res, { code: await this.account.createAppCode(accountId, email, body.codeChallenge) });
  };

  rotateKey = async (req: Request, res: Response) => {
    const { accountId, email } = principal(req);
    // Shown once here (no-store) and emailed; never retrievable again.
    ok(res, await this.account.rotateLicenseKey(accountId, email));
  };
}
