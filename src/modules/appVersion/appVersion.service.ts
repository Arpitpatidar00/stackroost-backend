import type { Repositories, UnitOfWork } from '@/db/unitOfWork';
import { isBelow, parseSemver, compareSemver } from '@/domain/appVersion/semver';
import type { Actor, AuditService } from '@/modules/audit/audit.service';
import { AppError } from '@/shared/errors/AppError';
import type { AppVersionPolicy } from '@/generated/prisma/client';

/** The only platform the app ships on today; the table is keyed so others can follow. */
export const APP_PLATFORMS = ['macos'] as const;
export type AppPlatform = (typeof APP_PLATFORMS)[number];

/** What the desktop app sees: enough to decide (and explain) a forced update. */
export interface PublicVersionPolicy {
  minimumVersion: string | null;
  latestVersion: string | null;
  message: string | null;
  /** Present when the caller sent its version. */
  updateRequired?: boolean;
}

export interface SetPolicyInput {
  minimumVersion: string;
  latestVersion?: string | null;
  message?: string | null;
}

const toPublic = (p: AppVersionPolicy | null): PublicVersionPolicy => ({
  minimumVersion: p?.minimumVersion ?? null,
  latestVersion: p?.latestVersion ?? null,
  message: p?.message ?? null,
});

export const updateRequired = (minimumVersion: string, message: string | null) =>
  new AppError(
    'UPDATE_REQUIRED',
    message ??
      `This version of Stackroost is no longer supported. Update to ${minimumVersion} or later.`,
    426,
    { minimumVersion },
  );

/**
 * Forced updates: an admin raises the minimum supported version; the app
 * checks the policy and blocks itself, and the licence API refuses older
 * builds (so a patched or offline-forever client still can't renew).
 */
export class AppVersionService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly audit: AuditService,
  ) {}

  /** App: the policy, plus whether `currentVersion` (if given) must update. */
  async policy(platform: AppPlatform, currentVersion?: string): Promise<PublicVersionPolicy> {
    const policy = toPublic(await this.uow.repos.appVersions.find(platform));
    if (currentVersion === undefined) return policy;
    return {
      ...policy,
      updateRequired:
        policy.minimumVersion !== null && isBelow(currentVersion, policy.minimumVersion),
    };
  }

  /** Licence API gate: throws UPDATE_REQUIRED (426) for builds below the minimum. */
  async assertSupported(
    tx: Repositories,
    platform: AppPlatform,
    appVersion: string,
  ): Promise<void> {
    const policy = await tx.appVersions.find(platform);
    if (policy && isBelow(appVersion, policy.minimumVersion)) {
      throw updateRequired(policy.minimumVersion, policy.message);
    }
  }

  /** Admin: read the current policy (null = nothing enforced). */
  async adminGet(platform: AppPlatform) {
    return this.uow.repos.appVersions.find(platform);
  }

  /** Admin: set the policy. Audited in the same transaction. */
  async setPolicy(actor: Actor, platform: AppPlatform, input: SetPolicyInput) {
    const minimum = parseSemver(input.minimumVersion);
    const latest = input.latestVersion ? parseSemver(input.latestVersion) : null;
    if (!minimum || (input.latestVersion && !latest)) {
      throw AppError.validation([
        { path: 'minimumVersion', message: 'expected a semantic version' },
      ]);
    }
    if (latest && compareSemver(latest, minimum) < 0) {
      throw new AppError('CONFLICT', 'latestVersion must not be older than minimumVersion.', 409);
    }
    return this.uow.transaction(async (tx) => {
      const before = await tx.appVersions.find(platform);
      const saved = await tx.appVersions.upsert({
        platform,
        minimumVersion: input.minimumVersion,
        latestVersion: input.latestVersion ?? null,
        message: input.message ?? null,
        updatedById: actor.accountId,
      });
      await this.audit.record(
        tx,
        actor,
        'app_version.set',
        { type: 'app_version_policy', id: platform },
        {
          from: before && {
            minimumVersion: before.minimumVersion,
            latestVersion: before.latestVersion,
          },
          to: { minimumVersion: saved.minimumVersion, latestVersion: saved.latestVersion },
        },
      );
      return saved;
    });
  }
}
