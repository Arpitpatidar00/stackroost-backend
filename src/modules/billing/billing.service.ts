import type { Repositories, UnitOfWork } from '@/db/unitOfWork';
import type { AccountsService } from '@/modules/accounts/accounts.service';
import { verifyAccountLink } from '@/modules/checkout/checkout.service';
import type { LicensesService } from '@/modules/licenses/licenses.service';
import type { Signer } from '@/shared/crypto/signed';
import { AppError } from '@/shared/errors/AppError';
import type { Logger } from '@/shared/logger';
import type { BillingEvent, BillingGateway } from './billing.gateway';
import type { EntitlementsService } from './entitlements.service';

/** The account page lists this many recent invoices; older ones are in the billing portal. */
const INVOICE_LIMIT = 12;

type Handled<K extends BillingEvent['kind']> = Extract<BillingEvent, { kind: K }>;

export type WebhookOutcome = 'processed' | 'duplicate' | 'ignored';

/**
 * Paddle → our mirror. Delivery is at-least-once and unordered, so:
 * - every event is recorded in a ledger (event id) inside the same
 *   transaction as its effects → duplicates are no-ops, including emails;
 * - subscription writes are convergent (older events never win);
 * - purchases link to accounts by the signed checkout custom data, else by
 *   the customer's email — never by an unsigned, client-supplied id.
 */
export class BillingService {
  /** Strategy registry: one handler per event kind. */
  private readonly handlers: {
    [K in Exclude<BillingEvent['kind'], 'ignored'>]: (
      tx: Repositories,
      event: Handled<K>,
    ) => Promise<void>;
  } = {
    customer: (tx, e) => this.onCustomer(tx, e),
    subscription: (tx, e) => this.onSubscription(tx, e),
  };

  constructor(
    private readonly uow: UnitOfWork,
    private readonly gateway: BillingGateway,
    private readonly accounts: AccountsService,
    private readonly licenses: LicensesService,
    private readonly entitlements: EntitlementsService,
    private readonly signer: Signer,
    private readonly log: Logger,
  ) {}

  async handleWebhook(rawBody: string, signature: string): Promise<WebhookOutcome> {
    let event: BillingEvent;
    try {
      event = await this.gateway.parseWebhook(rawBody, signature);
    } catch {
      // Tampered, wrong/rotated secret or stale: indistinguishable. Non-2xx → Paddle retries.
      throw new AppError('WEBHOOK_REJECTED', 'Webhook signature verification failed.', 401);
    }
    if (event.kind === 'ignored') return 'ignored';

    return this.uow.transaction(async (tx) => {
      const fresh = await tx.webhookEvents.tryRecord({
        id: event.eventId,
        eventType: event.eventType,
        occurredAt: event.occurredAt,
      });
      if (!fresh) return 'duplicate';
      await (this.handlers[event.kind] as (tx: Repositories, e: BillingEvent) => Promise<void>)(
        tx,
        event,
      );
      this.log.info(
        { eventId: event.eventId, eventType: event.eventType },
        'paddle event processed',
      );
      return 'processed';
    });
  }

  /**
   * Account deletion: stop every live subscription in Paddle immediately.
   * External and irreversible, so it runs before the local transaction; any
   * failure aborts the deletion with nothing changed locally.
   */
  async cancelAllForDeletion(accountId: string): Promise<string[]> {
    const subs = await this.uow.repos.subscriptions.listByAccount(accountId);
    const live = subs.filter((s) => s.status !== 'canceled');
    for (const sub of live) await this.gateway.cancel(sub.id, 'immediately');
    return live.map((s) => s.id);
  }

  /** Paddle-hosted portal: invoices, payment method, cancellation. */
  async portalUrl(accountId: string): Promise<string> {
    const [customer] = await this.uow.repos.customers.listByAccount(accountId);
    if (!customer) throw new AppError('NO_SUBSCRIPTION', 'Subscribe first to manage billing.', 422);
    const subs = await this.uow.repos.subscriptions.listByAccount(accountId);
    return this.gateway.createPortalUrl(
      customer.id,
      subs.filter((s) => s.customerId === customer.id && s.status !== 'canceled').map((s) => s.id),
    );
  }

  /**
   * Recent invoices and the card that paid the latest one, for the account
   * page. Read live from Paddle (it is the ledger); only this account's
   * customers are queried, so another account's invoices can never appear.
   */
  async invoices(accountId: string) {
    const customers = await this.uow.repos.customers.listByAccount(accountId);
    // Never bought anything (e.g. free launch accounts): nothing to ask Paddle for.
    if (customers.length === 0) return { invoices: [], card: null };
    const billed = await this.gateway.listBilledTransactions(
      customers.map((c) => c.id),
      INVOICE_LIMIT,
    );
    const prices = new Map<string, Awaited<ReturnType<typeof this.priceLabel>>>();
    for (const priceId of new Set(billed.map((t) => t.priceId).filter((p) => p !== null))) {
      prices.set(priceId, await this.priceLabel(priceId));
    }
    return {
      invoices: billed.map((t) => ({
        id: t.id,
        billedAt: t.billedAt.toISOString(),
        description: (t.priceId ? prices.get(t.priceId) : null) ?? 'Stackroost',
        amount: t.amount,
        currency: t.currency,
        status: t.status,
      })),
      card: billed.find((t) => t.card)?.card ?? null,
    };
  }

  /** Invoice PDF link, only for a transaction billed to one of this account's customers. */
  async invoicePdfUrl(accountId: string, transactionId: string): Promise<string> {
    const customers = await this.uow.repos.customers.listByAccount(accountId);
    const [mine] = await this.gateway.listBilledTransactions(
      customers.map((c) => c.id),
      1,
      [transactionId],
    );
    if (!mine) throw AppError.notFound('Invoice');
    return this.gateway.invoicePdfUrl(mine.id);
  }

  /** "Stackroost Max · monthly" for a catalogue price; null for one we don't sell. */
  private async priceLabel(paddlePriceId: string): Promise<string | null> {
    const price = await this.uow.repos.catalog.findPriceByPaddleId(paddlePriceId);
    if (!price) return null;
    return `Stackroost ${price.plan.name} · ${price.interval === 'year' ? 'yearly' : 'monthly'}`;
  }

  /** Subscription state for the website (from the mirror, no API call). */
  async summary(repos: Repositories, accountId: string) {
    const [plan, subs] = await Promise.all([
      this.entitlements.planFor(repos, accountId),
      repos.subscriptions.listByAccount(accountId),
    ]);
    const current = subs.find((s) => s.status !== 'canceled') ?? subs[0] ?? null;
    const pending = current?.pendingPriceId
      ? await repos.catalog.findPriceByPaddleId(current.pendingPriceId)
      : null;
    return {
      plan: plan && {
        key: plan.key,
        name: plan.name,
        modules: plan.modules,
        features: plan.features,
      },
      subscription: current && {
        id: current.id,
        status: current.status,
        priceId: current.priceId,
        currentPeriodEndsAt: current.currentPeriodEndsAt?.toISOString() ?? null,
        scheduledChange: current.scheduledChangeAction
          ? {
              action: current.scheduledChangeAction,
              effectiveAt: current.scheduledChangeAt?.toISOString() ?? null,
            }
          : null,
        pendingPlanChange: pending && {
          plan: pending.plan.key,
          priceId: pending.paddlePriceId,
          effectiveAt: current.currentPeriodEndsAt?.toISOString() ?? null,
        },
        /** Show "update your payment method" while Paddle retries the card. */
        paymentFailing: current.status === 'past_due',
      },
    };
  }

  private async onCustomer(tx: Repositories, { customer }: Handled<'customer'>) {
    const existing = await tx.customers.findById(customer.id);
    // Already bound to an account at checkout → keep that link; just mirror the email.
    if (existing?.accountId) {
      await tx.customers.upsert({ id: customer.id, email: customer.email });
      await this.grantIfEntitled(tx, existing.accountId);
      return;
    }
    const account = await this.accounts.findOrCreateByEmail(tx, customer.email);
    await tx.customers.upsert({ id: customer.id, email: account.email, accountId: account.id });
    await this.grantIfEntitled(tx, account.id);
  }

  private async onSubscription(
    tx: Repositories,
    { subscription: s, occurredAt }: Handled<'subscription'>,
  ) {
    const customer =
      (await tx.customers.findById(s.customerId)) ??
      (await tx.customers.upsert({ id: s.customerId }));

    await tx.subscriptions.upsertIfNewer({
      id: s.id,
      customerId: s.customerId,
      status: s.status,
      priceId: s.priceId,
      productId: s.productId,
      currentPeriodEndsAt: s.currentPeriodEndsAt,
      scheduledChangeAction: s.scheduledChange?.action ?? null,
      scheduledChangeAt: s.scheduledChange?.effectiveAt ?? null,
      lastEventAt: occurredAt,
    });

    let accountId = customer.accountId;
    if (
      !accountId &&
      s.accountId &&
      s.accountSig &&
      verifyAccountLink(this.signer, s.accountId, s.accountSig)
    ) {
      const linked = await tx.accounts.findById(s.accountId);
      if (linked) {
        await tx.customers.upsert({ id: customer.id, accountId: linked.id });
        accountId = linked.id;
      }
    }
    if (accountId) await this.grantIfEntitled(tx, accountId);
  }

  private async grantIfEntitled(tx: Repositories, accountId: string) {
    const account = await tx.accounts.findById(accountId);
    // A late webhook must never re-license (or email) a deleted account.
    if (account && !account.deletedAt && (await this.entitlements.planFor(tx, accountId))) {
      await this.licenses.ensureIssued(tx, account.id, account.email);
    }
  }
}
