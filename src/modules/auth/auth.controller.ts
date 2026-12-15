import type { CookieOptions, Request, Response } from 'express';
import { principal } from '@/middleware/auth';
import { noContent, ok } from '@/shared/http/response';
import { input } from '@/shared/http/validate';
import type { Logger } from '@/shared/logger';
import type { AuthService } from './auth.service';
import {
  emailSignInCompleteSchema,
  emailSignInSchema,
  googleCallbackSchema,
  startGoogleSchema,
} from './auth.validation';

const STATE_COOKIE = 'sr_oauth';

export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly websiteUrl: string,
    private readonly sessionCookie: string,
    private readonly secureCookies: boolean,
    private readonly log: Logger,
  ) {}

  private cookie(path: string, extra: CookieOptions = {}): CookieOptions {
    return { httpOnly: true, secure: this.secureCookies, sameSite: 'lax', path, ...extra };
  }

  /** GET /auth/google → 302 to Google with a state cookie bound to this browser. */
  startGoogle = (req: Request, res: Response) => {
    const { query } = input(req, startGoogleSchema);
    const { redirectUrl, stateCookie, maxAgeMs } = this.auth.startGoogleSignIn(query.returnTo);
    res.cookie(STATE_COOKIE, stateCookie, this.cookie('/v1/auth/google', { maxAge: maxAgeMs }));
    res.redirect(302, redirectUrl);
  };

  /** GET /auth/google/callback → session cookie → 302 back to the website. Errors never echo details. */
  googleCallback = async (req: Request, res: Response) => {
    const { query } = input(req, googleCallbackSchema);
    const cookies = req.cookies as Record<string, string | undefined>;
    res.clearCookie(STATE_COOKIE, this.cookie('/v1/auth/google'));
    if ('error' in query) {
      res.redirect(302, new URL('/login?error=cancelled', this.websiteUrl).toString());
      return;
    }
    try {
      const { sessionToken, expiresAt, returnTo } = await this.auth.completeGoogleSignIn({
        code: query.code,
        state: query.state,
        stateCookie: cookies[STATE_COOKIE],
      });
      res.cookie(this.sessionCookie, sessionToken, this.cookie('/', { expires: expiresAt }));
      res.redirect(302, new URL(returnTo, this.websiteUrl).toString());
    } catch (err) {
      // The browser only learns that it failed; the reason (never the code or tokens) is logged.
      this.log.warn({ err, requestId: req.id }, 'google sign-in failed');
      res.redirect(302, new URL('/login?error=failed', this.websiteUrl).toString());
    }
  };

  /** POST /auth/email → 204 whether or not the address has an account (no enumeration). */
  requestEmailLink = async (req: Request, res: Response) => {
    const { body } = input(req, emailSignInSchema);
    await this.auth.requestEmailSignIn(body.email, body.returnTo);
    noContent(res);
  };

  /** POST /auth/email/complete → session cookie + where to go next. */
  completeEmailLink = async (req: Request, res: Response) => {
    const { body } = input(req, emailSignInCompleteSchema);
    const { sessionToken, expiresAt, returnTo } = await this.auth.completeEmailSignIn(body.token);
    res.cookie(this.sessionCookie, sessionToken, this.cookie('/', { expires: expiresAt }));
    ok(res, { returnTo });
  };

  me = (req: Request, res: Response) => {
    const { accountId, email, name, avatarUrl, role } = principal(req);
    ok(res, { account: { id: accountId, email, name, avatarUrl, role } });
  };

  logout = async (req: Request, res: Response) => {
    await this.auth.logout(principal(req).sessionId);
    res.clearCookie(this.sessionCookie, this.cookie('/'));
    noContent(res);
  };

  logoutEverywhere = async (req: Request, res: Response) => {
    await this.auth.logoutEverywhere(principal(req).accountId);
    res.clearCookie(this.sessionCookie, this.cookie('/'));
    noContent(res);
  };
}
