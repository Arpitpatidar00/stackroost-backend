import { z } from 'zod';
import type { Repositories, UnitOfWork } from '@/db/unitOfWork';
import type { Account, Role } from '@/generated/prisma/client';
import { addDays, type Clock } from '@/shared/clock';
import { pkceChallenge, type Signer } from '@/shared/crypto/signed';
import { randomToken, safeEqual, sha256 } from '@/shared/crypto/tokens';
import { AppError } from '@/shared/errors/AppError';
import type { LicensesService } from '@/modules/licenses/licenses.service';
import type { IdentityProvider } from './identity.provider';

export interface AuthConfig {
  sessionTtlDays: number;
  sessionIdleDays: number;
  adminEmails: readonly string[];
  /** Where emailed sign-in links point (the website opens them and finishes sign-in). */
  websiteUrl: string;
}

export interface SessionPrincipal {
  accountId: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  role: Role;
  sessionId: string;
  /** When this session was created by a fresh Google sign-in. */
  authenticatedAt: Date;
}

/** The signed state cookie's contents — re-validated after the signature check. */
const oauthStateSchema = z.object({
  state: z.string().min(20),
  verifier: z.string().min(43),
  nonce: z.string().min(20),
  returnTo: z.string(),
});
type OAuthState = z.infer<typeof oauthStateSchema>;

const view = (a: Account) => ({
  id: a.id,
  email: a.email,
  name: a.name,
  avatarUrl: a.avatarUrl,
  role: a.role,
});

const STATE_TTL_MS = 10 * 60 * 1000;
/** Emailed sign-in links: short-lived, single use, and a few per address per hour. */
export const EMAIL_LINK_TTL_MINUTES = 15;
export const EMAIL_LINKS_PER_HOUR = 5;
/** Sliding idle expiry is refreshed at most this often (bounded write load). */
const TOUCH_EVERY_MS = 5 * 60 * 1000;

/**
 * Only same-site relative paths: blocks open redirects (`//evil.com`,
 * `/\evil.com`, `https://…`) after sign-in.
 */
export function safeReturnTo(path: string | undefined): string {
  if (!path || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    return '/account';
  }
  return path.slice(0, 512);
}

/**
 * Registration and sign-in with Google (OpenID Connect, code + PKCE). The
 * first sign-in creates the account. Sessions are random 256-bit tokens stored
 * only as SHA-256, with absolute and idle expiry.
 */
export class AuthService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly identity: IdentityProvider,
    private readonly signer: Signer,
    private readonly clock: Clock,
    private readonly config: AuthConfig,
    private readonly licenses: Pick<LicensesService, 'issueIfEntitled'>,
  ) {}

  /** Step 1: where to send the browser, plus the signed state cookie binding this browser. */
  startGoogleSignIn(returnTo?: string): {
    redirectUrl: string;
    stateCookie: string;
    maxAgeMs: number;
  } {
    const flow: OAuthState = {
      state: randomToken(),
      verifier: randomToken(48),
      nonce: randomToken(),
      returnTo: safeReturnTo(returnTo),
    };
    return {
      redirectUrl: this.identity.authorizationUrl({
        state: flow.state,
        nonce: flow.nonce,
        codeChallenge: pkceChallenge(flow.verifier),
      }),
      stateCookie: this.signer.sign(flow, STATE_TTL_MS, this.clock.now().getTime()),
      maxAgeMs: STATE_TTL_MS,
    };
  }

  /** Step 2: Google redirected back. Verifies state (CSRF), code (PKCE) and ID token. */
  async completeGoogleSignIn(input: {
    code: string;
    state: string;
    stateCookie: string | undefined;
  }) {
    const parsed = oauthStateSchema.safeParse(
      input.stateCookie ? this.signer.verify(input.stateCookie, this.clock.now().getTime()) : null,
    );
    const flow = parsed.success ? parsed.data : null;
    if (!flow || !safeEqual(flow.state, input.state)) {
      throw AppError.unauthenticated('Sign-in expired or was started elsewhere. Try again.');
    }
    let identity;
    try {
      identity = await this.identity.verifyCallback({
        code: input.code,
        codeVerifier: flow.verifier,
        nonce: flow.nonce,
      });
    } catch (cause) {
      const error = AppError.unauthenticated('Google sign-in failed. Try again.');
      error.cause = cause;
      throw error;
    }

    return this.uow.transaction(async (tx) => {
      const now = this.clock.now();
      const account = await tx.accounts.upsertGoogleIdentity({
        googleSub: identity.subject,
        email: identity.email,
        name: identity.name,
        avatarUrl: identity.picture,
        promoteToAdmin: this.config.adminEmails.includes(identity.email),
        now,
      });
      await this.licenses.issueIfEntitled(tx, account.id, account.email);
      return {
        ...(await this.openSession(tx, account.id, now)),
        returnTo: flow.returnTo,
        account: view(account),
      };
    });
  }

  /**
   * "Email me a sign-in link". Always does the same work whether or not an
   * account exists, so the response never reveals who has one. The link points
   * at the website, which posts the token back: mail scanners that prefetch
   * links (GET) can't burn it, and the token stays out of server logs (#hash).
   */
  async requestEmailSignIn(email: string, returnTo?: string): Promise<void> {
    await this.uow.transaction(async (tx) => {
      const now = this.clock.now();
      const recent = await tx.auth.countEmailTokensSince(
        email,
        new Date(now.getTime() - 3_600_000),
      );
      if (recent >= EMAIL_LINKS_PER_HOUR) {
        throw new AppError(
          'RATE_LIMITED',
          'Too many sign-in links for this address. Check your inbox, or try again in an hour.',
          429,
        );
      }
      const token = randomToken();
      await tx.auth.createEmailToken({
        tokenHash: sha256(token),
        email,
        returnTo: safeReturnTo(returnTo),
        expiresAt: new Date(now.getTime() + EMAIL_LINK_TTL_MINUTES * 60_000),
        now,
      });
      const link = new URL('/login/email', this.config.websiteUrl);
      link.hash = `token=${token}`;
      await tx.outbox.enqueue({
        type: 'email.sign_in_link',
        payload: { email, link: link.toString(), expiresInMinutes: EMAIL_LINK_TTL_MINUTES },
      });
    });
  }

  /** The website posts the token from the link: single use, then a normal session. */
  async completeEmailSignIn(token: string) {
    return this.uow.transaction(async (tx) => {
      const now = this.clock.now();
      const link = await tx.auth.consumeEmailToken(sha256(token), now);
      if (!link) {
        throw AppError.unauthenticated(
          'This sign-in link has expired or was already used. Ask for a new one.',
        );
      }
      const account = await tx.accounts.signInByEmail({
        email: link.email,
        promoteToAdmin: this.config.adminEmails.includes(link.email),
        now,
      });
      await this.licenses.issueIfEntitled(tx, account.id, account.email);
      return {
        ...(await this.openSession(tx, account.id, now)),
        returnTo: link.returnTo,
        account: view(account),
      };
    });
  }

  private async openSession(tx: Repositories, accountId: string, now: Date) {
    const sessionToken = randomToken();
    const expiresAt = addDays(now, this.config.sessionTtlDays);
    await tx.auth.createSession({ tokenHash: sha256(sessionToken), accountId, expiresAt, now });
    return { sessionToken, expiresAt };
  }

  async authenticate(sessionToken: string): Promise<SessionPrincipal | null> {
    const now = this.clock.now();
    const session = await this.uow.repos.auth.findActiveSession(
      sha256(sessionToken),
      now,
      addDays(now, -this.config.sessionIdleDays),
    );
    if (!session) return null;
    if (now.getTime() - session.lastUsedAt.getTime() > TOUCH_EVERY_MS) {
      await this.uow.repos.auth.touch(session.id, now);
    }
    return {
      accountId: session.accountId,
      email: session.account.email,
      name: session.account.name,
      avatarUrl: session.account.avatarUrl,
      role: session.account.role,
      sessionId: session.id,
      authenticatedAt: session.createdAt,
    };
  }

  async logout(sessionId: string): Promise<void> {
    await this.uow.repos.auth.deleteSession(sessionId);
  }

  async logoutEverywhere(accountId: string): Promise<number> {
    return this.uow.repos.auth.deleteAccountSessions(accountId);
  }

  /** Worker housekeeping. */
  purgeExpiredSessions(): Promise<number> {
    const now = this.clock.now();
    return this.uow.repos.auth.purgeExpired(now, addDays(now, -this.config.sessionIdleDays));
  }
}
