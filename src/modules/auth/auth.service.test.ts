import { beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_EMAIL, createHarness } from '../../../test/fakes/harness';
import { EMAIL_LINK_TTL_MINUTES, EMAIL_LINKS_PER_HOUR, safeReturnTo } from './auth.service';

let h: ReturnType<typeof createHarness>;
beforeEach(() => {
  h = createHarness();
});

const complete = (email: string, overrides: { state?: string; stateCookie?: string } = {}) => {
  const { stateCookie } = h.auth.startGoogleSignIn('/account');
  const state = h.identity.lastAuthorization!.state;
  return h.auth.completeGoogleSignIn({
    code: `code:sub-${email}:${email}`,
    state: overrides.state ?? state,
    stateCookie: overrides.stateCookie ?? stateCookie,
  });
};

describe('Google sign-in', () => {
  it('first sign-in registers the account and opens a session', async () => {
    const { sessionToken, account, returnTo } = await complete('new@example.com');
    expect(account).toMatchObject({ email: 'new@example.com', role: 'user' });
    expect(returnTo).toBe('/account');
    expect(await h.auth.authenticate(sessionToken)).toMatchObject({
      email: 'new@example.com',
      role: 'user',
    });
  });

  it('uses PKCE: the verifier sent to Google matches the challenge it was shown', async () => {
    const { createHash } = await import('node:crypto');
    await complete('a@example.com');
    const { codeVerifier, nonce } = h.identity.received[0]!;
    expect(createHash('sha256').update(codeVerifier).digest('base64url')).toBe(
      h.identity.lastAuthorization!.codeChallenge,
    );
    expect(nonce).toBe(h.identity.lastAuthorization!.nonce);
  });

  it('rejects a state that does not match this browser (login CSRF)', async () => {
    await expect(complete('a@example.com', { state: 'attacker-state' })).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
  });

  it('rejects a missing or tampered state cookie', async () => {
    await expect(complete('a@example.com', { stateCookie: 'forged.cookie' })).rejects.toMatchObject(
      { code: 'UNAUTHENTICATED' },
    );
  });

  it('rejects an expired sign-in attempt (state older than 10 minutes)', async () => {
    const { stateCookie } = h.auth.startGoogleSignIn();
    const state = h.identity.lastAuthorization!.state;
    h.clock.advanceHours(1);
    await expect(
      h.auth.completeGoogleSignIn({ code: 'code:x:x@example.com', state, stateCookie }),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('promotes bootstrap admins (ADMIN_EMAILS) and nobody else', async () => {
    expect((await complete(ADMIN_EMAIL)).account.role).toBe('admin');
    expect((await complete('user@example.com')).account.role).toBe('user');
  });

  it('adopts an account created by an earlier purchase with the same email', async () => {
    const bought = await h.uow.repos.accounts.upsertByEmail('buyer@example.com');
    expect((await complete('buyer@example.com')).account.id).toBe(bought.id);
  });
});

describe('sessions', () => {
  it('expire after the idle window, but use keeps them alive', async () => {
    const { sessionToken } = await complete('a@example.com');
    h.clock.advanceDays(6);
    expect(await h.auth.authenticate(sessionToken)).not.toBeNull(); // touch
    h.clock.advanceDays(6);
    expect(await h.auth.authenticate(sessionToken)).not.toBeNull();
    h.clock.advanceDays(8);
    expect(await h.auth.authenticate(sessionToken)).toBeNull();
  });

  it('expire absolutely after the session TTL even when used daily', async () => {
    const { sessionToken } = await complete('a@example.com');
    for (let day = 0; day < 31; day++) {
      h.clock.advanceDays(1);
      await h.auth.authenticate(sessionToken);
    }
    expect(await h.auth.authenticate(sessionToken)).toBeNull();
  });

  it('logout-everywhere ends every session of the account', async () => {
    const a = await complete('a@example.com');
    const b = await complete('a@example.com');
    expect(await h.auth.logoutEverywhere(a.account.id)).toBe(2);
    expect(await h.auth.authenticate(a.sessionToken)).toBeNull();
    expect(await h.auth.authenticate(b.sessionToken)).toBeNull();
  });

  it('stores only hashes of session tokens', async () => {
    const { sessionToken } = await complete('a@example.com');
    expect(JSON.stringify([...h.uow.state.sessions.values()])).not.toContain(sessionToken);
  });
});

describe('safeReturnTo (open-redirect guard)', () => {
  it.each([
    ['/account', '/account'],
    ['/pricing?plan=pro', '/pricing?plan=pro'],
    ['//evil.com', '/account'],
    ['/\\evil.com', '/account'],
    ['https://evil.com', '/account'],
    [undefined, '/account'],
  ])('%s → %s', (input, expected) => {
    expect(safeReturnTo(input)).toBe(expected);
  });
});

describe('email sign-in links', () => {
  const linkToken = (i = 0) => {
    const { link } = h.uow.outboxOf('email.sign_in_link')[i]!;
    return new URL(link).hash.replace('#token=', '');
  };

  it('emails a one-time link to the website; only its hash is stored', async () => {
    await h.auth.requestEmailSignIn('dev@example.com', '/pricing?checkout=pri_x');
    const [mail] = h.uow.outboxOf('email.sign_in_link');
    expect(mail).toMatchObject({
      email: 'dev@example.com',
      expiresInMinutes: EMAIL_LINK_TTL_MINUTES,
    });
    expect(new URL(mail!.link).pathname).toBe('/login/email');
    const stored = [...h.uow.state.emailTokens.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0]!.tokenHash).not.toContain(linkToken());
  });

  it('the link signs in (creating the account) exactly once, to the saved page', async () => {
    await h.auth.requestEmailSignIn('new@example.com', '/pricing?checkout=pri_x');
    const token = linkToken();
    const done = await h.auth.completeEmailSignIn(token);
    expect(done.returnTo).toBe('/pricing?checkout=pri_x');
    expect(done.account).toMatchObject({ email: 'new@example.com', role: 'user' });
    expect(await h.auth.authenticate(done.sessionToken)).toMatchObject({
      email: 'new@example.com',
    });
    await expect(h.auth.completeEmailSignIn(token)).rejects.toMatchObject({ status: 401 });
  });

  it('signs in to the existing account (e.g. one made by Google) and keeps its identity', async () => {
    await complete('both@example.com');
    await h.auth.requestEmailSignIn('both@example.com');
    const done = await h.auth.completeEmailSignIn(linkToken());
    const accounts = [...h.uow.state.accounts.values()].filter(
      (a) => a.email === 'both@example.com',
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.googleSub).toBe('sub-both@example.com');
    expect(done.account.id).toBe(accounts[0]!.id);
  });

  it('expired links do not sign in', async () => {
    await h.auth.requestEmailSignIn('late@example.com');
    h.clock.current = new Date(h.clock.current.getTime() + (EMAIL_LINK_TTL_MINUTES + 1) * 60_000);
    await expect(h.auth.completeEmailSignIn(linkToken())).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    expect(await h.auth.purgeExpiredSessions()).toBe(1); // the dead link is cleaned up
  });

  it('a made-up token does not sign in', async () => {
    await expect(h.auth.completeEmailSignIn('x'.repeat(43))).rejects.toMatchObject({ status: 401 });
  });

  it('throttles links per address, then allows more an hour later', async () => {
    for (let i = 0; i < EMAIL_LINKS_PER_HOUR; i++) await h.auth.requestEmailSignIn('a@example.com');
    await expect(h.auth.requestEmailSignIn('a@example.com')).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
    });
    await h.auth.requestEmailSignIn('b@example.com'); // other addresses are unaffected
    h.clock.current = new Date(h.clock.current.getTime() + 61 * 60_000);
    await h.auth.requestEmailSignIn('a@example.com');
    expect(h.uow.outboxOf('email.sign_in_link')).toHaveLength(EMAIL_LINKS_PER_HOUR + 2);
  });

  it('promotes configured admin emails, as Google sign-in does', async () => {
    await h.auth.requestEmailSignIn(ADMIN_EMAIL);
    expect((await h.auth.completeEmailSignIn(linkToken())).account.role).toBe('admin');
  });

  it('never redirects off-site after sign-in', async () => {
    await h.auth.requestEmailSignIn('x@example.com', '//evil.example');
    expect((await h.auth.completeEmailSignIn(linkToken())).returnTo).toBe('/account');
  });
});
