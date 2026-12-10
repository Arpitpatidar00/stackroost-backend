import type { AppVersionPolicy } from '@/generated/prisma/client';
import type { DbClient } from '@/db/prisma';

export interface AppVersionPolicyInput {
  platform: string;
  minimumVersion: string;
  latestVersion: string | null;
  message: string | null;
  updatedById: string;
}

export interface AppVersionRepository {
  find(platform: string): Promise<AppVersionPolicy | null>;
  upsert(input: AppVersionPolicyInput): Promise<AppVersionPolicy>;
}

export class PrismaAppVersionRepository implements AppVersionRepository {
  constructor(private readonly db: DbClient) {}

  find(platform: string) {
    return this.db.appVersionPolicy.findUnique({ where: { platform } });
  }

  upsert(input: AppVersionPolicyInput) {
    const { platform, ...data } = input;
    return this.db.appVersionPolicy.upsert({ where: { platform }, create: input, update: data });
  }
}
