import { beforeEach, describe, expect, it } from 'vitest';
import { createHarness, PRICES } from '../../../test/fakes/harness';

let h: ReturnType<typeof createHarness>;
const admin = { accountId: 'acc_admin', ip: '127.0.0.1' };
const device = (appVersion: string) => ({
  deviceId: 'device-0000000000000001',
  deviceName: 'Mac 1',
  appVersion,
});

const versions = () => h.container.services.appVersions;

/** A Pro subscriber's plaintext licence key. */
async function purchase() {
  const { id } = await h.uow.repos.accounts.upsertByEmail('pro@example.com');
  await h.subscribe(id, { priceId: PRICES.proMonthly });
  return h.uow.outboxOf('email.license_issued')[0]!.licenseKey;
}

beforeEach(async () => {
  h = createHarness();
  await h.seedCatalog();
});

describe('version policy', () => {
  it('with no policy nothing is required', async () => {
    expect(await versions().policy('macos', '0.0.1')).toEqual({
      minimumVersion: null,
      latestVersion: null,
      message: null,
      updateRequired: false,
    });
  });

  it('builds below the minimum must update; the minimum itself and newer are fine', async () => {
    await versions().setPolicy(admin, 'macos', { minimumVersion: '1.4.0', latestVersion: '1.5.2' });
    expect(await versions().policy('macos', '1.3.9')).toMatchObject({
      updateRequired: true,
      latestVersion: '1.5.2',
    });
    expect(await versions().policy('macos', '1.4.0-rc.1')).toMatchObject({ updateRequired: true });
    expect(await versions().policy('macos', '1.4.0')).toMatchObject({ updateRequired: false });
    expect(await versions().policy('macos', '1.10.0')).toMatchObject({ updateRequired: false });
    // Without a version: the policy alone (the app compares itself).
    expect(await versions().policy('macos')).toEqual({
      minimumVersion: '1.4.0',
      latestVersion: '1.5.2',
      message: null,
    });
  });

  it('setting the policy is audited with before/after', async () => {
    await versions().setPolicy(admin, 'macos', { minimumVersion: '1.0.0' });
    await versions().setPolicy(admin, 'macos', {
      minimumVersion: '1.2.0',
      message: 'Security fix',
    });
    const [latest] = [...h.uow.state.audit].reverse();
    expect(latest).toMatchObject({
      actorId: admin.accountId,
      action: 'app_version.set',
      targetId: 'macos',
      metadata: { from: { minimumVersion: '1.0.0' }, to: { minimumVersion: '1.2.0' } },
    });
  });

  it('rejects a latest version older than the minimum, and changes nothing', async () => {
    await expect(
      versions().setPolicy(admin, 'macos', { minimumVersion: '2.0.0', latestVersion: '1.9.0' }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await versions().adminGet('macos')).toBeNull();
    expect(h.uow.state.audit).toHaveLength(0);
  });
});

describe('licence API refuses unsupported builds', () => {
  beforeEach(async () => {
    await versions().setPolicy(admin, 'macos', {
      minimumVersion: '1.4.0',
      message: 'Update for the new licence format.',
    });
  });

  it('activation from an old build → 426 UPDATE_REQUIRED, no seat taken', async () => {
    const key = await purchase();
    await expect(h.licenses.activate(key, device('1.3.0'))).rejects.toMatchObject({
      code: 'UPDATE_REQUIRED',
      status: 426,
      message: 'Update for the new licence format.',
      details: { minimumVersion: '1.4.0' },
    });
    expect(h.uow.state.activations.size).toBe(0);
  });

  it('refresh from an old build is refused; after updating it works again', async () => {
    await versions().setPolicy(admin, 'macos', { minimumVersion: '1.0.0' });
    const key = await purchase();
    const { token } = await h.licenses.activate(key, device('1.3.0'));
    await versions().setPolicy(admin, 'macos', { minimumVersion: '1.4.0' });
    await expect(h.licenses.refresh(token, '1.3.0')).rejects.toMatchObject({
      code: 'UPDATE_REQUIRED',
    });
    await expect(h.licenses.refresh(token, '1.4.0')).resolves.toMatchObject({ plan: 'pro' });
  });

  it('a supported build activates as usual', async () => {
    const key = await purchase();
    await expect(h.licenses.activate(key, device('1.4.0'))).resolves.toMatchObject({ plan: 'pro' });
  });
});
