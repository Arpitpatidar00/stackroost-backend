import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { pkceChallenge } from '@/shared/crypto/signed';
import { createHarness, PRICES, WEBSITE } from '../../../test/fakes/harness';

/** Free launch (env FREE_ACCESS_PLAN): every account has the plan, nothing is sold. */
async function launch(plan = 'max') {
  const h = createHarness({ env: { FREE_ACCESS_PLAN: plan } });
  await h.seedCatalog();
  return h;
}

const device = { deviceId: 'device-0000000000000001', deviceName: 'Mac', appVersion: '0.2.0' };

describe('free launch', () => {
  it('the first sign-in issues the licence and emails the key once; later sign-ins do not', async () => {
    const h = await launch();
    await h.signIn('new@example.com');
    await h.signIn('new@example.com');
    const mails = h.uow.outboxOf('email.license_issued');
    expect(mails).toHaveLength(1);
    expect(mails[0]!.email).toBe('new@example.com');
    expect(h.uow.state.licenses.size).toBe(1);
  });

  it('the emailed key unlocks the free plan in the app', async () => {
    const h = await launch();
    await h.signIn('new@example.com');
    const key = h.uow.outboxOf('email.license_issued')[0]!.licenseKey;
    await expect(h.licenses.activate(key, device)).resolves.toMatchObject({
      plan: 'max',
      modules: ['homebrew', 'ports', 'remote', 'kafka'],
    });
  });

  it('someone new signs in from the app over HTTP and is unlocked without a key', async () => {
    const h = await launch();
    const { cookie } = await h.signIn('new@example.com');
    const codeVerifier = 'v'.repeat(43);
    const body = { codeChallenge: pkceChallenge(codeVerifier) };
    const createCode = () => request(h.app).post('/v1/account/app-code').send(body);

    await createCode().set('Origin', WEBSITE).expect(401); // signed out
    await createCode().set({ Cookie: cookie, Origin: 'https://evil.test' }).expect(403); // CSRF
    const { body: made } = await createCode().set({ Cookie: cookie, Origin: WEBSITE }).expect(200);

    const connected = await request(h.app)
      .post('/v1/licenses/connect')
      .send({ code: made.data.code, codeVerifier, ...device })
      .expect(200);
    expect(connected.body.data).toMatchObject({ plan: 'max' });

    await request(h.app)
      .post('/v1/licenses/deactivate')
      .send({ token: connected.body.data.token })
      .expect(204);
    await request(h.app).post('/v1/licenses/deactivate').send({}).expect(400);
  });

  it('signing in by emailed link issues the licence too', async () => {
    const h = await launch();
    await h.auth.requestEmailSignIn('link@example.com');
    const { link } = h.uow.outboxOf('email.sign_in_link')[0]!;
    await h.auth.completeEmailSignIn(new URL(link).hash.replace('#token=', ''));
    expect(h.uow.outboxOf('email.license_issued').map((m) => m.email)).toEqual([
      'link@example.com',
    ]);
  });

  it('a subscription to a higher plan than the free one still wins', async () => {
    const h = await launch('basic');
    const { account } = await h.signIn('payer@example.com');
    await h.subscribe(account.id, { priceId: PRICES.proMonthly });
    const plan = await h.container.services.billing.summary(h.uow.repos, account.id);
    expect(plan.plan?.key).toBe('pro');
  });

  it('the price list offers the free plan, even one with no prices', async () => {
    const h = createHarness({ env: { FREE_ACCESS_PLAN: 'launch' } });
    await h.uow.repos.catalog.createPlan({
      key: 'launch',
      name: 'Launch',
      description: '',
      rank: 9,
      modules: ['homebrew'],
      features: [],
    });
    const res = await request(h.app).get('/v1/plans').expect(200);
    expect(res.body.data.freeAccess).toEqual({ plan: 'launch' });
    expect(res.body.data.plans.map((p: { key: string }) => p.key)).toEqual(['launch']);
  });

  it('checkout is refused: there is nothing to buy', async () => {
    const h = await launch();
    const { cookie } = await h.signIn('new@example.com');
    const res = await request(h.app)
      .post('/v1/billing/checkout')
      .set({ Cookie: cookie, Origin: WEBSITE })
      .send({ priceId: PRICES.proMonthly })
      .expect(409);
    expect(res.body.error.code).toBe('FREE_ACCESS');
    expect(h.gateway.callsTo('createCheckout')).toEqual([]);
  });

  it('an account that never bought anything has no invoices, without asking Paddle', async () => {
    const h = await launch();
    const { cookie } = await h.signIn('new@example.com');
    const res = await request(h.app).get('/v1/billing/invoices').set('Cookie', cookie).expect(200);
    expect(res.body.data).toEqual({ invoices: [], card: null });
    expect(h.gateway.callsTo('listBilledTransactions')).toEqual([]);
  });
});

describe('without a free launch', () => {
  it('signing in grants nothing: no licence, no email (no free tier)', async () => {
    const h = createHarness();
    await h.seedCatalog();
    const { account } = await h.signIn('new@example.com');
    expect(h.uow.outboxOf('email.license_issued')).toEqual([]);
    const summary = await h.container.services.billing.summary(h.uow.repos, account.id);
    expect(summary.plan).toBeNull();
  });

  it('the price list has no free launch', async () => {
    const h = createHarness();
    await h.seedCatalog();
    const res = await request(h.app).get('/v1/plans').expect(200);
    expect(res.body.data.freeAccess).toBeNull();
  });
});
