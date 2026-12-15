/**
 * LOCAL DEVELOPMENT ONLY — drive the subscription lifecycle without Paddle.
 *
 * Sends real, correctly signed Paddle webhooks (Paddle-Signature: ts;h1 HMAC of
 * "ts:body" with PADDLE_WEBHOOK_SECRET) to the running API, so the whole path
 * runs for real: signature check → webhook ledger → mirror → entitlements →
 * licence issuance → outbox email. Refuses to run against production.
 *
 *   npm run dev:paddle -- prices                       # dev Pro/Max prices (no Paddle API)
 *   npm run dev:paddle -- subscribe you@example.com pro [month|year]
 *   npm run dev:paddle -- change    you@example.com max [month|year]
 *   npm run dev:paddle -- past-due  you@example.com
 *   npm run dev:paddle -- cancel    you@example.com
 *   npm run dev:paddle -- key       you@example.com    # licence key from the outbox (dev)
 *
 * The account must exist (sign in once with Google, or `subscribe` creates it
 * by email, as a Paddle checkout without a signed link would).
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { loadEnv } from '../src/config/env';
import { createPrisma } from '../src/db/prisma';
import { accountLink } from '../src/modules/checkout/checkout.service';
import { Signer } from '../src/shared/crypto/signed';

const env = loadEnv();
if (env.NODE_ENV === 'production' || env.PADDLE_ENV === 'production') {
  throw new Error('dev:paddle refuses to run with NODE_ENV/PADDLE_ENV=production');
}
const prisma = createPrisma(env.DATABASE_URL);

/** Dev catalogue. Amounts are placeholders until the real prices exist in Paddle. */
const DEV_PRICES = [
  { plan: 'pro', interval: 'month', id: 'pri_dev_pro_month', amountMinor: 1200 },
  { plan: 'pro', interval: 'year', id: 'pri_dev_pro_year', amountMinor: 12000 },
  { plan: 'max', interval: 'month', id: 'pri_dev_max_month', amountMinor: 2400 },
  { plan: 'max', interval: 'year', id: 'pri_dev_max_year', amountMinor: 24000 },
] as const;

const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 20);
const ids = (email: string) => ({
  customer: `ctm_dev_${short(email)}`,
  sub: `sub_dev_${short(email)}`,
});

async function seedPrices() {
  for (const p of DEV_PRICES) {
    const plan = await prisma.plan.findUnique({ where: { key: p.plan } });
    if (!plan) throw new Error(`plan "${p.plan}" missing: run npm run seed:plans first`);
    await prisma.planPrice.upsert({
      where: { paddlePriceId: p.id },
      create: {
        planId: plan.id,
        paddlePriceId: p.id,
        interval: p.interval,
        amountMinor: p.amountMinor,
        currency: 'USD',
      },
      update: {},
    });
    console.log(`${p.id.padEnd(20)} ${p.plan}/${p.interval} ${String(p.amountMinor / 100)} USD`);
  }
}

function priceFor(plan: string, interval = 'month') {
  const p = DEV_PRICES.find((x) => x.plan === plan && x.interval === interval);
  if (!p) throw new Error(`no dev price for ${plan}/${interval} (pro|max, month|year)`);
  return p;
}

async function post(eventType: string, data: Record<string, unknown>) {
  const body = JSON.stringify({
    event_id: `evt_dev_${randomUUID().replace(/-/g, '')}`,
    event_type: eventType,
    occurred_at: new Date().toISOString(),
    notification_id: `ntf_dev_${randomUUID().replace(/-/g, '')}`,
    data,
  });
  if (!env.PADDLE_WEBHOOK_SECRET)
    throw new Error('PADDLE_WEBHOOK_SECRET is not set (free launch?)');
  const ts = Math.floor(Date.now() / 1000);
  const h1 = createHmac('sha256', env.PADDLE_WEBHOOK_SECRET)
    .update(`${String(ts)}:${body}`)
    .digest('hex');
  const res = await fetch(new URL('/v1/webhooks/paddle', env.API_URL), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': `ts=${String(ts)};h1=${h1}`,
    },
    body,
  });
  const text = await res.text();
  console.log(`${eventType.padEnd(24)} → HTTP ${String(res.status)} ${text.slice(0, 120)}`);
  if (!res.ok) throw new Error(`webhook rejected (${String(res.status)})`);
}

function subscriptionData(
  email: string,
  accountId: string,
  price: (typeof DEV_PRICES)[number],
  status: string,
  periodEnd: Date,
) {
  const now = new Date().toISOString();
  const { customer, sub } = ids(email);
  const link = accountLink(new Signer(env.SESSION_SECRET), accountId);
  return {
    id: sub,
    status,
    customer_id: customer,
    address_id: 'add_dev',
    business_id: null,
    currency_code: 'USD',
    created_at: now,
    updated_at: now,
    started_at: now,
    first_billed_at: now,
    next_billed_at: status === 'canceled' ? null : periodEnd.toISOString(),
    paused_at: null,
    canceled_at: status === 'canceled' ? now : null,
    collection_mode: 'automatic',
    billing_details: null,
    current_billing_period:
      status === 'canceled' ? null : { starts_at: now, ends_at: periodEnd.toISOString() },
    billing_cycle: { interval: price.interval, frequency: 1 },
    scheduled_change: null,
    items: [
      {
        status: 'active',
        quantity: 1,
        recurring: true,
        created_at: now,
        updated_at: now,
        previously_billed_at: now,
        next_billed_at: periodEnd.toISOString(),
        trial_dates: null,
        price: {
          id: price.id,
          product_id: `pro_dev_${price.plan}`,
          description: `${price.plan} ${price.interval}ly`,
          type: 'standard',
          name: null,
          billing_cycle: { interval: price.interval, frequency: 1 },
          trial_period: null,
          tax_mode: 'account_setting',
          unit_price: { amount: String(price.amountMinor), currency_code: 'USD' },
          unit_price_overrides: [],
          quantity: { minimum: 1, maximum: 1 },
          status: 'active',
          custom_data: null,
          import_meta: null,
          created_at: now,
          updated_at: now,
        },
      },
    ],
    custom_data: { accountId: link.accountId, accountSig: link.accountSig },
    management_urls: null,
    discount: null,
    import_meta: null,
  };
}

async function account(email: string) {
  const normalized = email.toLowerCase();
  return (
    (await prisma.account.findUnique({ where: { email: normalized } })) ??
    prisma.account.create({ data: { email: normalized } })
  );
}

async function currentPlan(email: string) {
  const sub = await prisma.subscription.findUnique({ where: { id: ids(email).sub } });
  if (!sub) throw new Error(`no dev subscription for ${email}: run "subscribe" first`);
  const price = DEV_PRICES.find((p) => p.id === sub.priceId);
  if (!price) throw new Error(`subscription uses a non-dev price ${sub.priceId}`);
  return price;
}

const periodEnd = (interval: string) =>
  new Date(Date.now() + (interval === 'year' ? 365 : 30) * 86_400_000);

async function main() {
  const [cmd, email, plan, interval] = process.argv.slice(2);
  if (cmd === 'prices') return seedPrices();
  if (!email)
    throw new Error('usage: dev:paddle <prices|subscribe|change|past-due|cancel|key> <email> …');

  if (cmd === 'key') {
    const job = await prisma.outboxJob.findFirst({
      where: {
        type: { in: ['email.license_issued', 'email.license_key_rotated'] },
        payload: { path: ['email'], equals: email.toLowerCase() },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!job) throw new Error(`no licence email queued for ${email}`);
    console.log((job.payload as { licenseKey: string }).licenseKey);
    return;
  }

  const acct = await account(email);
  if (cmd === 'subscribe' || cmd === 'change') {
    const price = priceFor(plan ?? 'pro', interval ?? 'month');
    if (cmd === 'subscribe') {
      await post('customer.created', {
        id: ids(email).customer,
        email: acct.email,
        name: null,
        locale: 'en',
        status: 'active',
        marketing_consent: false,
        custom_data: null,
        import_meta: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    }
    await post(
      cmd === 'subscribe' ? 'subscription.created' : 'subscription.updated',
      subscriptionData(acct.email, acct.id, price, 'active', periodEnd(price.interval)),
    );
    return;
  }
  if (cmd === 'past-due' || cmd === 'cancel') {
    const price = await currentPlan(email);
    const status = cmd === 'cancel' ? 'canceled' : 'past_due';
    await post(
      cmd === 'cancel' ? 'subscription.canceled' : 'subscription.past_due',
      subscriptionData(acct.email, acct.id, price, status, periodEnd(price.interval)),
    );
    return;
  }
  throw new Error(`unknown command "${cmd ?? ''}"`);
}

main()
  .catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
