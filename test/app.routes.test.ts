import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_EMAIL, asWebhook, createHarness, events, PRICES, WEBSITE } from './fakes/harness';
import { FEATURE_IDS, MODULE_IDS } from '@/domain/catalog/modules';

let h: ReturnType<typeof createHarness>;
beforeEach(async () => {
  h = createHarness();
  await h.seedCatalog();
});

/** A browser request from our website (Origin set, as browsers do on POST). */
const fromSite = (cookie: string) => ({ Cookie: cookie, Origin: WEBSITE });
const signed = { 'Paddle-Signature': 'valid', 'Content-Type': 'application/json' };

describe('platform', () => {
  it('health probes and the error envelope', async () => {
    await request(h.app).get('/health/ready').expect(200);
    const res = await request(h.app).get('/v1/nope').expect(404);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Route not found.', details: [] },
    });
  });

  it('security headers: CSP none, nosniff, no framework banner', async () => {
    const res = await request(h.app).get('/v1/plans');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('CORS only for the website origin, with credentials', async () => {
    const ok = await request(h.app).get('/v1/plans').set('Origin', WEBSITE);
    expect(ok.headers['access-control-allow-origin']).toBe(WEBSITE);
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await request(h.app).get('/v1/plans').set('Origin', 'https://evil.test');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('public pricing', () => {
  it('lists the three plans with prices, modules and the Paddle.js config', async () => {
    const res = await request(h.app).get('/v1/plans').expect(200);
    expect(res.body.data.plans.map((p: { key: string }) => p.key)).toEqual(['basic', 'pro', 'max']);
    expect(res.body.data.checkout).toEqual({ environment: 'sandbox', clientToken: 'test_client' });
    // "Each licence covers N Macs" on the pricing page.
    expect(res.body.data.license).toEqual({ maxDevices: 2 });
  });
});

describe('Google sign-in over HTTP', () => {
  it('start redirects to Google with an httpOnly state cookie scoped to the callback', async () => {
    const res = await request(h.app).get('/v1/auth/google').expect(302);
    expect(res.headers.location).toMatch(/^https:\/\/accounts\.google\.test\/auth/);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toMatch(/^sr_oauth=.+Path=\/v1\/auth\/google.+HttpOnly.+SameSite=Lax/i);
  });

  it('callback sets the session cookie; the account is registered', async () => {
    const { cookie } = await h.signIn('me@example.com');
    const me = await request(h.app).get('/v1/auth/me').set('Cookie', cookie).expect(200);
    expect(me.body.data.account).toMatchObject({
      email: 'me@example.com',
      name: 'User me@example.com',
      avatarUrl: 'https://lh3.googleusercontent.test/a/me%40example.com',
      role: 'user',
    });
  });

  it('a callback without the state cookie fails safely (redirect, no session)', async () => {
    const res = await request(h.app)
      .get('/v1/auth/google/callback')
      .query({ code: 'code:x:x@example.com', state: 'abc' })
      .expect(302);
    expect(res.headers.location).toBe(`${WEBSITE}/login?error=failed`);
    expect(JSON.stringify(res.headers['set-cookie'] ?? [])).not.toContain('sr_session=');
  });

  it('a failed Google sign-in logs why, without the code, and tells the browser nothing', async () => {
    const warn = vi.spyOn(h.container.infra.log, 'warn');
    const agent = request.agent(h.app);
    const start = await agent.get('/v1/auth/google').expect(302);
    const state = new URL(start.headers.location as string).searchParams.get('state');
    const res = await agent
      .get('/v1/auth/google/callback')
      .set(
        'Cookie',
        (start.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]!),
      )
      .query({ code: 'refused-by-google', state })
      .expect(302);
    expect(res.headers.location).toBe(`${WEBSITE}/login?error=failed`);

    const logged = warn.mock.calls.find(([, message]) => message === 'google sign-in failed');
    const { err } = logged?.[0] as unknown as { err: Error };
    expect((err.cause as Error).message).toBe('invalid code');
    expect(`${String(err.stack)}${String((err.cause as Error).stack)}`).not.toContain(
      'refused-by-google',
    );
  });

  it('user cancelling on Google returns to the login page', async () => {
    const res = await request(h.app)
      .get('/v1/auth/google/callback')
      .query({ error: 'access_denied' })
      .expect(302);
    expect(res.headers.location).toBe(`${WEBSITE}/login?error=cancelled`);
  });
});

describe('email sign-in over HTTP', () => {
  it('sends a link without revealing whether the account exists, then the link signs in', async () => {
    await h.uow.repos.accounts.upsertByEmail('known@example.com');
    for (const email of ['known@example.com', 'Unknown@Example.com']) {
      const res = await request(h.app)
        .post('/v1/auth/email')
        .set('Origin', WEBSITE)
        .send({ email, returnTo: '/account' });
      expect(res.status).toBe(204);
    }
    const mails = h.uow.outboxOf('email.sign_in_link');
    expect(mails.map((m) => m.email)).toEqual(['known@example.com', 'unknown@example.com']);

    const token = new URL(mails[1]!.link).hash.replace('#token=', '');
    const done = await request(h.app)
      .post('/v1/auth/email/complete')
      .set('Origin', WEBSITE)
      .send({ token })
      .expect(200);
    expect(done.body.data).toEqual({ returnTo: '/account' });
    const cookie = (done.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toMatch(/HttpOnly/i);
    const me = await request(h.app)
      .get('/v1/auth/me')
      .set('Cookie', cookie.split(';')[0]!)
      .expect(200);
    expect(me.body.data.account.email).toBe('unknown@example.com');

    await request(h.app)
      .post('/v1/auth/email/complete')
      .set('Origin', WEBSITE)
      .send({ token })
      .expect(401);
  });

  it('rejects other sites, bad input and over-asking', async () => {
    await request(h.app)
      .post('/v1/auth/email')
      .set('Origin', 'https://evil.example')
      .send({ email: 'a@example.com' })
      .expect(403);
    const bad = await request(h.app)
      .post('/v1/auth/email')
      .set('Origin', WEBSITE)
      .send({ email: 'not-an-email' })
      .expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'email' });
    for (let i = 0; i < 5; i++) {
      await request(h.app)
        .post('/v1/auth/email')
        .set('Origin', WEBSITE)
        .send({ email: 'a@example.com' })
        .expect(204);
    }
    const limited = await request(h.app)
      .post('/v1/auth/email')
      .set('Origin', WEBSITE)
      .send({ email: 'a@example.com' })
      .expect(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('CSRF and caching on cookie routes', () => {
  it('state-changing requests without our Origin are rejected', async () => {
    const { cookie } = await h.signIn('me@example.com');
    const noOrigin = await request(h.app).post('/v1/auth/logout').set('Cookie', cookie).expect(403);
    expect(noOrigin.body.error.code).toBe('CSRF_REJECTED');
    await request(h.app)
      .post('/v1/auth/logout')
      .set({ Cookie: cookie, Origin: 'https://evil.test' })
      .expect(403);
    await request(h.app).post('/v1/auth/logout').set(fromSite(cookie)).expect(204);
  });

  it('authenticated responses are never cached', async () => {
    const { cookie } = await h.signIn('me@example.com');
    const res = await request(h.app).get('/v1/account').set('Cookie', cookie).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('the end-to-end subscriber flow', () => {
  it('register → locked → coupon checkout → subscribed → app unlocks → upgrade', async () => {
    const { cookie, account } = await h.signIn('buyer@example.com');

    const before = await request(h.app).get('/v1/account').set('Cookie', cookie).expect(200);
    expect(before.body.data.plan).toBeNull(); // nothing unlocked yet

    await h.coupons.create(
      { accountId: 'admin', ip: null },
      {
        code: 'LAUNCH30',
        description: 'Launch',
        type: 'percentage',
        amount: 30,
        currency: null,
        recurring: false,
        maxRecurringIntervals: null,
        usageLimit: null,
        expiresAt: null,
        planIds: [],
      },
    );
    const preview = await request(h.app)
      .post('/v1/billing/coupons/preview')
      .set(fromSite(cookie))
      .send({ priceId: PRICES.proMonthly, code: 'launch30' })
      .expect(200);
    expect(preview.body.data).toMatchObject({ code: 'LAUNCH30', amount: '30' });
    const checkout = await request(h.app)
      .post('/v1/billing/checkout')
      .set(fromSite(cookie))
      .send({ priceId: PRICES.proMonthly, couponCode: 'launch30' })
      .expect(201);
    expect(checkout.body.data.transactionId).toMatch(/^txn_/);

    await h.subscribe(account.id); // Paddle confirms the purchase
    const after = await request(h.app).get('/v1/account').set('Cookie', cookie).expect(200);
    expect(after.body.data.plan).toMatchObject({ key: 'pro' });

    const key = h.uow.outboxOf('email.license_issued')[0]!.licenseKey;
    const act = await request(h.app)
      .post('/v1/licenses/activate')
      .send({
        licenseKey: key,
        deviceId: 'a1b2c3d4e5f6a7b8',
        deviceName: 'MacBook Pro',
        appVersion: '0.2.0',
      })
      .expect(200);
    expect(act.body.data).toMatchObject({ plan: 'pro', modules: ['homebrew', 'ports', 'remote'] });

    const up = await request(h.app)
      .post('/v1/billing/subscription/change/preview')
      .set(fromSite(cookie))
      .send({ priceId: PRICES.maxMonthly })
      .expect(200);
    expect(up.body.data).toMatchObject({ change: 'upgrade', dueNow: { amount: '1000' } });
    await request(h.app)
      .post('/v1/billing/subscription/change')
      .set(fromSite(cookie))
      .send({ priceId: PRICES.maxMonthly })
      .expect(200);
  });

  it('checkout requires sign-in and validates the price id shape', async () => {
    await request(h.app)
      .post('/v1/billing/checkout')
      .set('Origin', WEBSITE)
      .send({ priceId: PRICES.proMonthly })
      .expect(401);
    const { cookie } = await h.signIn('me@example.com');
    const bad = await request(h.app)
      .post('/v1/billing/checkout')
      .set(fromSite(cookie))
      .send({ priceId: 'free-please' })
      .expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'priceId' });
  });
});

describe('invoices', () => {
  const invoice = (id: string, customerId: string) => ({
    id,
    customerId,
    status: 'paid' as const,
    billedAt: new Date('2026-11-01T00:00:00Z'),
    amount: '1900',
    currency: 'USD',
    priceId: PRICES.maxMonthly,
    card: { brand: 'visa', last4: '4242' },
  });

  it('needs sign-in', async () => {
    await request(h.app).get('/v1/billing/invoices').expect(401);
    await request(h.app).get('/v1/billing/invoices/txn_01abcdefghij/pdf').expect(401);
  });

  it("lists the subscriber's invoices and links only their own PDFs", async () => {
    const { cookie, account } = await h.signIn('buyer@example.com');
    await h.subscribe(account.id);
    h.gateway.transactions.push(
      invoice('txn_01mine000000', 'ctm_1'),
      invoice('txn_01theirs0000', 'ctm_9'),
    );
    const list = await request(h.app).get('/v1/billing/invoices').set('Cookie', cookie).expect(200);
    expect(list.headers['cache-control']).toContain('no-store');
    expect(list.body.data).toEqual({
      invoices: [
        {
          id: 'txn_01mine000000',
          billedAt: '2026-11-01T00:00:00.000Z',
          description: 'Stackroost MAX · monthly',
          amount: '1900',
          currency: 'USD',
          status: 'paid',
        },
      ],
      card: { brand: 'visa', last4: '4242' },
    });
    const pdf = await request(h.app)
      .get('/v1/billing/invoices/txn_01mine000000/pdf')
      .set('Cookie', cookie)
      .expect(200);
    expect(pdf.body.data.url).toBe('https://invoices.example/txn_01mine000000.pdf');
    await request(h.app)
      .get('/v1/billing/invoices/txn_01theirs0000/pdf')
      .set('Cookie', cookie)
      .expect(404);
    const bad = await request(h.app)
      .get('/v1/billing/invoices/not-a-txn/pdf')
      .set('Cookie', cookie)
      .expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'transactionId' });
  });
});

describe('admin API', () => {
  it('requires the admin role (401 signed out, 403 for users)', async () => {
    await request(h.app).get('/v1/admin/stats').expect(401);
    const { cookie } = await h.signIn('user@example.com');
    await request(h.app).get('/v1/admin/stats').set('Cookie', cookie).expect(403);
  });

  it('requires a recent sign-in for admin actions', async () => {
    const { cookie } = await h.signIn(ADMIN_EMAIL);
    await request(h.app).get('/v1/admin/stats').set('Cookie', cookie).expect(200);
    h.clock.advanceHours(13);
    const res = await request(h.app).get('/v1/admin/stats').set('Cookie', cookie).expect(401);
    expect(res.body.error.code).toBe('REAUTH_REQUIRED');
  });

  it('creates a coupon; the action is audited with who did it', async () => {
    const { cookie, account } = await h.signIn(ADMIN_EMAIL);
    const created = await request(h.app)
      .post('/v1/admin/coupons')
      .set(fromSite(cookie))
      .send({
        code: 'BLACKFRIDAY',
        description: 'BF',
        type: 'percentage',
        amount: 40,
        // Relative to the wall clock: the validator compares against new Date().
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      })
      .expect(201);
    expect(created.body.data).toMatchObject({ code: 'BLACKFRIDAY', type: 'percentage' });
    const log = await request(h.app).get('/v1/admin/audit-log').set('Cookie', cookie).expect(200);
    expect(log.body.data[0]).toMatchObject({ action: 'coupon.create', actorId: account.id });
    expect(log.body.meta).toMatchObject({ page: 1, total: 1 });
  });

  it('serves the module/feature catalogue plans are composed from (admins only)', async () => {
    const user = await h.signIn('user@example.com');
    await request(h.app).get('/v1/admin/catalogue').set('Cookie', user.cookie).expect(403);
    const { cookie } = await h.signIn(ADMIN_EMAIL);
    const res = await request(h.app).get('/v1/admin/catalogue').set('Cookie', cookie).expect(200);
    expect(res.body.data.modules).toEqual([...MODULE_IDS]);
    expect(res.body.data.features).toEqual([...FEATURE_IDS]);
  });

  it('rejects unknown fields and unknown modules in admin input', async () => {
    const { cookie } = await h.signIn(ADMIN_EMAIL);
    const plan = { key: 'team', name: 'Team', rank: 4, modules: ['homebrew'] };
    await request(h.app)
      .post('/v1/admin/plans')
      .set(fromSite(cookie))
      .send({ ...plan, isAdmin: true })
      .expect(400);
    await request(h.app)
      .post('/v1/admin/plans')
      .set(fromSite(cookie))
      .send({ ...plan, modules: ['not-a-module'] })
      .expect(400);
    await request(h.app).post('/v1/admin/plans').set(fromSite(cookie)).send(plan).expect(201);
  });

  it('lists subscriptions (paginated) and cancels through Paddle', async () => {
    const buyer = await h.uow.repos.accounts.upsertByEmail('buyer@example.com');
    await h.subscribe(buyer.id);
    const { cookie } = await h.signIn(ADMIN_EMAIL);
    const list = await request(h.app)
      .get('/v1/admin/subscriptions')
      .query({ status: 'active', limit: 10 })
      .set('Cookie', cookie)
      .expect(200);
    expect(list.body.data[0]).toMatchObject({
      id: 'sub_test0001',
      account: { email: 'buyer@example.com' },
    });
    await request(h.app)
      .post('/v1/admin/subscriptions/sub_test0001/cancel')
      .set(fromSite(cookie))
      .send({ effectiveFrom: 'next_billing_period' })
      .expect(204);
    expect(h.gateway.callsTo('cancel')).toEqual([['sub_test0001', 'next_billing_period']]);
  });

  it('stats: subscribers per plan and MRR', async () => {
    const buyer = await h.uow.repos.accounts.upsertByEmail('buyer@example.com');
    await h.subscribe(buyer.id);
    const { cookie } = await h.signIn(ADMIN_EMAIL);
    const res = await request(h.app).get('/v1/admin/stats').set('Cookie', cookie).expect(200);
    expect(res.body.data).toMatchObject({
      subscriptionsByPlan: { pro: { active: 1 } },
      mrrMinor: { USD: 1500 },
    });
  });

  it('an admin cannot demote themselves; demoting another admin signs them out', async () => {
    const { cookie, account } = await h.signIn(ADMIN_EMAIL);
    await request(h.app)
      .patch(`/v1/admin/accounts/${account.id}/role`)
      .set(fromSite(cookie))
      .send({ role: 'user' })
      .expect(409);

    const other = await h.signIn('second-admin@example.com');
    await h.uow.repos.accounts.setRole(other.account.id, 'admin');
    await request(h.app)
      .patch(`/v1/admin/accounts/${other.account.id}/role`)
      .set(fromSite(cookie))
      .send({ role: 'user' })
      .expect(200);
    await request(h.app).get('/v1/auth/me').set('Cookie', other.cookie).expect(401);
  });
});

describe('paddle webhook', () => {
  it('rejects a missing (400) or bad (401) signature', async () => {
    await request(h.app).post('/v1/webhooks/paddle').send('{}').expect(400);
    await request(h.app)
      .post('/v1/webhooks/paddle')
      .set({ ...signed, 'Paddle-Signature': 'forged' })
      .send('{}')
      .expect(401);
  });

  it('processes a signed event from the raw body', async () => {
    const res = await request(h.app)
      .post('/v1/webhooks/paddle')
      .set(signed)
      .send(asWebhook(events.customer('ctm_1', 'b@example.com')))
      .expect(200);
    expect(res.body.data.outcome).toBe('processed');
  });

  it('with the IP allowlist on, only Paddle IPs get through (and it fails closed)', async () => {
    const allowOnly = (ip: string) => ({ allows: (c: string) => Promise.resolve(c === ip) });
    const body = asWebhook(events.customer('ctm_1', 'b@example.com'));

    const blocked = createHarness({ webhookIps: allowOnly('34.232.58.13') });
    await request(blocked.app).post('/v1/webhooks/paddle').set(signed).send(body).expect(403);

    const down = createHarness({ webhookIps: { allows: () => Promise.reject(new Error('down')) } });
    await request(down.app).post('/v1/webhooks/paddle').set(signed).send(body).expect(403);

    const local = createHarness({ webhookIps: allowOnly('127.0.0.1') });
    await request(local.app).post('/v1/webhooks/paddle').set(signed).send(body).expect(200);
  });
});

describe('forced updates', () => {
  const put = (cookie: string, body: object) =>
    request(h.app).put('/v1/admin/app-versions/macos').set(fromSite(cookie)).send(body);

  it('the app reads the policy without cookies; cached briefly', async () => {
    const empty = await request(h.app)
      .get('/v1/app/version-policy')
      .query({ version: '1.0.0' })
      .expect(200);
    expect(empty.body.data).toEqual({
      minimumVersion: null,
      latestVersion: null,
      message: null,
      updateRequired: false,
    });
    expect(empty.headers['cache-control']).toBe('public, max-age=300');

    const { cookie } = await h.signIn(ADMIN_EMAIL);
    await put(cookie, { minimumVersion: '1.4.0', latestVersion: '1.5.0' }).expect(200);
    const old = await request(h.app)
      .get('/v1/app/version-policy')
      .query({ platform: 'macos', version: '1.3.2' })
      .expect(200);
    expect(old.body.data).toMatchObject({
      minimumVersion: '1.4.0',
      latestVersion: '1.5.0',
      updateRequired: true,
    });
  });

  it('rejects a malformed version or platform', async () => {
    await request(h.app).get('/v1/app/version-policy').query({ version: 'v1' }).expect(400);
    await request(h.app).get('/v1/app/version-policy').query({ platform: 'windows' }).expect(400);
  });

  it('only admins set the policy; input is strict', async () => {
    await request(h.app)
      .put('/v1/admin/app-versions/macos')
      .set('Origin', WEBSITE)
      .send({ minimumVersion: '1.0.0' })
      .expect(401);
    const user = await h.signIn('someone@example.com');
    await put(user.cookie, { minimumVersion: '1.0.0' }).expect(403);

    const { cookie } = await h.signIn(ADMIN_EMAIL);
    await put(cookie, { minimumVersion: '1.0' }).expect(400);
    await put(cookie, { minimumVersion: '1.0.0', force: true }).expect(400);
    await put(cookie, { minimumVersion: '2.0.0', latestVersion: '1.0.0' }).expect(409);
    const saved = await put(cookie, { minimumVersion: '1.2.0', message: 'Security fix' }).expect(
      200,
    );
    expect(saved.body.data).toMatchObject({
      platform: 'macos',
      minimumVersion: '1.2.0',
      message: 'Security fix',
    });
    const read = await request(h.app)
      .get('/v1/admin/app-versions/macos')
      .set('Cookie', cookie)
      .expect(200);
    expect(read.body.data).toMatchObject({ minimumVersion: '1.2.0' });
  });

  it('licence refresh from an old build answers 426 UPDATE_REQUIRED', async () => {
    const { cookie } = await h.signIn(ADMIN_EMAIL);
    await put(cookie, { minimumVersion: '9.0.0' }).expect(200);
    const res = await request(h.app)
      .post('/v1/licenses/activate')
      .send({
        licenseKey: 'SR-AAAAA-BBBBB-CCCCC-DDDDD-EEEEE',
        deviceId: 'device-0000000000000001',
        deviceName: 'Mac',
        appVersion: '1.0.0',
      })
      .expect(426);
    expect(res.body.error).toMatchObject({
      code: 'UPDATE_REQUIRED',
      details: { minimumVersion: '9.0.0' },
    });
  });
});
