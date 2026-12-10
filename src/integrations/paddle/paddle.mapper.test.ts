import type { EventEntity, Transaction } from '@paddle/paddle-node-sdk';
import { describe, expect, it } from 'vitest';
import { toBilledTransaction, toBillingEvent } from './paddle.mapper';

// Shaped like the SDK's deserialised events (camelCase), cast for the test.
const event = (eventType: string, data: unknown) =>
  ({
    eventId: 'evt_1',
    eventType,
    occurredAt: '2026-11-02T10:00:00Z',
    data,
  }) as unknown as EventEntity;

describe('toBillingEvent', () => {
  it('maps a subscription event with plan, period, scheduled change and accountId', () => {
    const e = toBillingEvent(
      event('subscription.updated', {
        id: 'sub_1',
        customerId: 'ctm_1',
        status: 'active',
        items: [{ price: { id: 'pri_pro_m', productId: 'pro_1' } }],
        currentBillingPeriod: { startsAt: '2026-11-01T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' },
        scheduledChange: { action: 'cancel', effectiveAt: '2026-12-01T00:00:00Z' },
        customData: { accountId: 'acc_1', accountSig: 'sig_1' },
      }),
    );
    expect(e).toEqual({
      eventId: 'evt_1',
      eventType: 'subscription.updated',
      occurredAt: new Date('2026-11-02T10:00:00Z'),
      kind: 'subscription',
      subscription: {
        id: 'sub_1',
        customerId: 'ctm_1',
        status: 'active',
        priceId: 'pri_pro_m',
        productId: 'pro_1',
        currentPeriodEndsAt: new Date('2026-12-01T00:00:00Z'),
        scheduledChange: { action: 'cancel', effectiveAt: new Date('2026-12-01T00:00:00Z') },
        accountId: 'acc_1',
        accountSig: 'sig_1',
      },
    });
  });

  it('tolerates missing optional data (no period, no custom data)', () => {
    const e = toBillingEvent(
      event('subscription.created', {
        id: 'sub_2',
        customerId: 'ctm_2',
        status: 'trialing',
        items: [],
        currentBillingPeriod: null,
        scheduledChange: null,
        customData: { accountId: 42 },
      }),
    );
    expect(e.kind === 'subscription' && e.subscription).toMatchObject({
      priceId: '',
      currentPeriodEndsAt: null,
      scheduledChange: null,
      accountId: null,
      accountSig: null,
    });
  });

  it('maps customer events', () => {
    const e = toBillingEvent(event('customer.updated', { id: 'ctm_1', email: 'a@b.co' }));
    expect(e).toMatchObject({ kind: 'customer', customer: { id: 'ctm_1', email: 'a@b.co' } });
  });

  it('marks events we do not handle as ignored (acknowledged, not failed)', () => {
    expect(toBillingEvent(event('payout.paid', {})).kind).toBe('ignored');
  });
});

describe('toBilledTransaction', () => {
  const txn = (over: Record<string, unknown> = {}) =>
    ({
      id: 'txn_1',
      status: 'completed',
      customerId: 'ctm_1',
      billedAt: '2026-11-01T10:00:00Z',
      currencyCode: 'USD',
      items: [{ price: { id: 'pri_max_m' } }],
      details: { totals: { grandTotal: '1900' } },
      payments: [
        { methodDetails: { type: 'card', card: { type: 'mastercard', last4: '1111' } } },
        { methodDetails: { type: 'card', card: { type: 'visa', last4: '4242' } } },
      ],
      ...over,
    }) as unknown as Transaction;

  it('maps a collected transaction, with the card of the last attempt', () => {
    expect(toBilledTransaction(txn())).toEqual({
      id: 'txn_1',
      customerId: 'ctm_1',
      status: 'paid',
      billedAt: new Date('2026-11-01T10:00:00Z'),
      amount: '1900',
      currency: 'USD',
      priceId: 'pri_max_m',
      card: { brand: 'visa', last4: '4242' },
    });
  });

  it('maps billed → due and past_due → past_due; PayPal has no card', () => {
    expect(toBilledTransaction(txn({ status: 'billed' }))?.status).toBe('due');
    const pp = txn({
      status: 'past_due',
      payments: [{ methodDetails: { type: 'paypal', card: null } }],
    });
    expect(toBilledTransaction(pp)).toMatchObject({ status: 'past_due', card: null });
  });

  it('skips what is not an invoice', () => {
    expect(toBilledTransaction(txn({ status: 'draft' }))).toBeNull();
    expect(toBilledTransaction(txn({ status: 'canceled' }))).toBeNull();
    expect(toBilledTransaction(txn({ billedAt: null }))).toBeNull();
    expect(toBilledTransaction(txn({ customerId: null }))).toBeNull();
    expect(toBilledTransaction(txn({ details: null }))).toBeNull();
  });
});
