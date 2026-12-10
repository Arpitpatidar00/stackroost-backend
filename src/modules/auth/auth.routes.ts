import { Router, type RequestHandler } from 'express';
import { publicRoute } from '@/middleware/auth';
import type { RateLimits } from '@/middleware/rateLimits';
import { validate } from '@/shared/http/validate';
import type { AuthController } from './auth.controller';
import {
  emailSignInCompleteSchema,
  emailSignInSchema,
  googleCallbackSchema,
  startGoogleSchema,
} from './auth.validation';

export function authRoutes(
  ctrl: AuthController,
  session: RequestHandler,
  limits: RateLimits,
): Router {
  const r = Router();
  r.get(
    '/google',
    publicRoute('registration / sign-in starts here'),
    limits.auth,
    validate(startGoogleSchema),
    ctrl.startGoogle,
  );
  r.get(
    '/google/callback',
    publicRoute('Google redirects back; verified by state + PKCE'),
    limits.auth,
    validate(googleCallbackSchema),
    ctrl.googleCallback,
  );
  r.post(
    '/email',
    publicRoute('sign-in by emailed link; throttled per IP and per address'),
    limits.auth,
    validate(emailSignInSchema),
    ctrl.requestEmailLink,
  );
  r.post(
    '/email/complete',
    publicRoute('the website posts the one-time token from the link'),
    limits.auth,
    validate(emailSignInCompleteSchema),
    ctrl.completeEmailLink,
  );
  r.get('/me', session, ctrl.me);
  r.post('/logout', session, ctrl.logout);
  r.post('/logout-all', session, ctrl.logoutEverywhere);
  return r;
}
