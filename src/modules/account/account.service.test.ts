import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { anonymizedEmail } from '@/modules/accounts/accounts.repository';
import { createHarness, events, PRICES } from '../../../test/fakes/harness';

let h: ReturnType<typeof createHarness>;

const device = (n: number) => ({
  deviceId: `device-000000000000000${String(n)}`,
  deviceName: `Mac ${String(n)}`,
  appVersion: '0.2.0',
});

/** Signed-in subscriber with a licence on two Macs. */
async function subscriber() {
  const { cookie, account } = await h.signIn('owner@example.com');
  await h.subscribe(account.id, { priceId: PRICES.proMonthly });
  const key = h.uow.outboxOf('email.license_issued')[0]!.licenseKey;
  await h.licenses.activate(key, device(1));
  await h.licenses.activate(key, device(2));
  return { cookie, account, key };
}

const actor = (accountId: string) => ({ accountId, ip: '203.0.113.7' });

beforeEach(async () => {
  h = createHarness();
  await h.seedCatalog();
});

describe('AccountService.deleteAccount', () => {
  it('cancels live subscriptions in Paddle immediately', async () => {
    const { account } = await subscriber();
    await h.account.deleteAccount(actor(account.id));
    expect(h.gateway.callsTo('cancel')).toEqual([['sub_test0001', 'immediately']]);
  });

  it('revokes the licence, frees every Mac and blocks activation', async () => {
    const { account, key } = await subscriber();
    await h.account.deleteAccount(actor(account.id));

    const license = [...h.uow.state.licenses.values()][0]!;
    expect(license.status).toBe('revoked');
    expect([...h.uow.state.activations.values()]).toEqual([]);
    await expect(h.licenses.activate(key, device(3))).rejects.toMatchObject({
      code: 'LICENSE_REVOKED',
    });
  });

  it('signs out everywhere and anonymises personal data, keeping billing rows', async () => {
    const { account } = await subscriber();
    await h.account.deleteAccount(actor(account.id));

    expect([...h.uow.state.sessions.values()].filter((s) => s.accountId === account.id)).toEqual(
      [],
    );
    expect(h.uow.state.accounts.get(account.id)).toMatchObject({
      email: anonymizedEmail(account.id),
      googleSub: null,
      name: null,
      avatarUrl: null,
      role: 'user',
      deletedAt: h.clock.now(),
    });
    // Financial history is never hard-deleted.
    expect(h.uow.state.subscriptions.has('sub_test0001')).toBe(true);
    expect(h.uow.state.customers.get('ctm_1')).toMatchObject({
      accountId: account.id,
      email: null,
    });
  });

  it('records one audit entry with what was cancelled', async () => {
    const { account } = await subscriber();
    await h.account.deleteAccount(actor(account.id));
    const [entry] = (await h.audit.list({ targetId: account.id }, { page: 1, limit: 10 })).items;
    expect(entry).toMatchObject({
      actorId: account.id,
      action: 'account.delete',
      targetType: 'account',
      ip: '203.0.113.7',
      metadata: { canceledSubscriptions: ['sub_test0001'], sessionsRevoked: 1 },
    });
  });

  it('changes nothing when Paddle refuses the cancellation (retry is safe)', async () => {
    const { account, key } = await subscriber();
    h.gateway.failNext.add('cancel');

    await expect(h.account.deleteAccount(actor(account.id))).rejects.toThrow('cancel failed');

    expect(h.uow.state.accounts.get(account.id)).toMatchObject({
      email: 'owner@example.com',
      deletedAt: null,
    });
    expect([...h.uow.state.licenses.values()][0]!.status).toBe('active');
    await expect(h.licenses.activate(key, device(1))).resolves.toBeDefined();
  });

  it('a late subscription webhook never re-licenses or emails a deleted account', async () => {
    const { account } = await h.signIn('early@example.com');
    // Deleted before any licence existed (e.g. checkout still processing).
    await h.account.deleteAccount(actor(account.id));
    await h.subscribe(account.id, { priceId: PRICES.proMonthly }, '2026-11-05T00:00:00Z');

    expect(h.uow.state.licenses.size).toBe(0);
    expect(h.uow.outboxOf('email.license_issued')).toEqual([]);
  });

  it('works for an account that never subscribed', async () => {
    const { account } = await h.signIn('browser@example.com');
    await h.account.deleteAccount(actor(account.id));
    expect(h.gateway.callsTo('cancel')).toEqual([]);
    expect(h.uow.state.accounts.get(account.id)?.deletedAt).not.toBeNull();
  });

  it('signing in again with the same Google account creates a fresh, unlicensed account', async () => {
    const { account } = await subscriber();
    await h.account.deleteAccount(actor(account.id));
    const again = await h.signIn('owner@example.com');
    expect(again.account.id).not.toBe(account.id);
    expect(await h.account.overview(again.account.id, 'owner@example.com')).toMatchObject({
      plan: null,
      license: null,
    });
  });

  it('ignores an already-canceled subscription', async () => {
    const { account } = await subscriber();
    await h.deliver(events.subscription({ status: 'canceled' }, '2026-11-06T00:00:00Z'));
    await h.account.deleteAccount(actor(account.id));
    expect(h.gateway.callsTo('cancel')).toEqual([]);
  });
});

describe('DELETE /v1/account', () => {
  it('requires a session', async () => {
    await request(h.app).delete('/v1/account').set('Origin', h.env.WEBSITE_URL).expect(401);
  });

  it('rejects a cross-site request (CSRF)', async () => {
    const { cookie } = await subscriber();
    await request(h.app)
      .delete('/v1/account')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .expect(403);
  });

  it('deletes, returns 204, and the old session no longer works', async () => {
    const { cookie } = await subscriber();
    await request(h.app)
      .delete('/v1/account')
      .set('Cookie', cookie)
      .set('Origin', h.env.WEBSITE_URL)
      .expect(204);
    await request(h.app).get('/v1/account').set('Cookie', cookie).expect(401);
  });
});
