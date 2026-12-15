import type { Repositories } from '@/db/unitOfWork';
import {
  resolvePlan,
  withFreeAccess,
  type CatalogPlan,
  type EntitlementPolicy,
} from '@/domain/entitlements/entitlements';
import type { Plan } from '@/generated/prisma/client';
import type { Clock } from '@/shared/clock';

export const toCatalogPlan = (p: Plan): CatalogPlan => ({
  id: p.id,
  key: p.key,
  name: p.name,
  rank: p.rank,
  modules: p.modules,
  features: p.features,
});

/**
 * "What can this account use right now?" — from the synced subscription mirror
 * and the admin-managed catalogue. Deactivating a plan stops new sales only;
 * existing subscribers keep what they pay for. During a free launch
 * (`freePlanKey`, env FREE_ACCESS_PLAN) every account also has that plan.
 */
export class EntitlementsService {
  constructor(
    private readonly policy: EntitlementPolicy,
    private readonly clock: Clock,
    private readonly freePlanKey: string | null = null,
  ) {}

  async planFor(repos: Repositories, accountId: string): Promise<CatalogPlan | null> {
    const subs = await repos.subscriptions.listByAccount(accountId);
    const priceIds = new Set(
      subs.flatMap((s) => [s.priceId, s.graceFromPriceId]).filter((id): id is string => !!id),
    );
    const plans = new Map<string, CatalogPlan>();
    for (const priceId of priceIds) {
      const price = await repos.catalog.findPriceByPaddleId(priceId);
      if (price) plans.set(priceId, toCatalogPlan(price.plan));
    }
    const paid = resolvePlan(subs, (id) => plans.get(id) ?? null, this.policy, this.clock.now());
    return withFreeAccess(paid, await this.freePlan(repos));
  }

  /** The plan every account has during a free launch, or null (no launch, or no such plan). */
  async freePlan(repos: Repositories): Promise<CatalogPlan | null> {
    if (!this.freePlanKey) return null;
    const plan = await repos.catalog.findPlanByKey(this.freePlanKey);
    return plan && toCatalogPlan(plan);
  }
}
