import type { UnitOfWork } from '@/db/unitOfWork';
import type { Actor, AuditService } from '@/modules/audit/audit.service';
import type { BillingService } from '@/modules/billing/billing.service';
import type { LicensesService } from '@/modules/licenses/licenses.service';
import type { Clock } from '@/shared/clock';

/** Website account page (backend-for-frontend): composes billing + licensing. */
export class AccountService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly billing: BillingService,
    private readonly licenses: LicensesService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  async overview(accountId: string, email: string) {
    const [billing, license] = await Promise.all([
      this.billing.summary(this.uow.repos, accountId),
      this.licenses.overview(accountId),
    ]);
    return { email, ...billing, license };
  }

  removeDevice(accountId: string, deviceId: string) {
    return this.licenses.removeDevice(accountId, deviceId);
  }

  /** The website's half of the app's "Continue with Google" (LicensesService.connect is the app's). */
  createAppCode(accountId: string, email: string, codeChallenge: string) {
    return this.licenses.createConnectCode(accountId, email, codeChallenge);
  }

  rotateLicenseKey(accountId: string, email: string) {
    return this.licenses.rotateKey(accountId, email);
  }

  /**
   * Owner-initiated deletion (soft): live subscriptions are cancelled in Paddle
   * first (a failure aborts with nothing changed), then in one transaction the
   * licence is revoked, every Mac and session removed, and personal data
   * anonymised. Subscription and customer rows stay (financial history is
   * never hard-deleted); signing in again later creates a fresh account.
   */
  async deleteAccount(actor: Actor): Promise<void> {
    const { accountId } = actor;
    const canceledSubscriptions = await this.billing.cancelAllForDeletion(accountId);
    await this.uow.transaction(async (tx) => {
      await this.licenses.revokeForDeletion(tx, accountId);
      const sessionsRevoked = await tx.auth.deleteAccountSessions(accountId);
      await tx.customers.clearEmailForAccount(accountId);
      await tx.accounts.anonymize(accountId, this.clock.now());
      await this.audit.record(
        tx,
        actor,
        'account.delete',
        { type: 'account', id: accountId },
        { canceledSubscriptions, sessionsRevoked },
      );
    });
  }
}
