import type { Account, Role } from '@/generated/prisma/client';
import type { DbClient } from '@/db/prisma';
import { skipTake, type Page, type PageRequest } from '@/shared/http/pagination';

/** Unique, undeliverable placeholder (RFC 2606 `.invalid`) for a deleted account's email. */
export const anonymizedEmail = (accountId: string) => `deleted+${accountId}@deleted.invalid`;

export interface GoogleIdentityUpsert {
  googleSub: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  /** Bootstrap admins (ADMIN_EMAILS) are promoted; nobody is demoted here. */
  promoteToAdmin: boolean;
  now: Date;
}

export interface AccountsRepository {
  findById(id: string): Promise<Account | null>;
  findByEmail(email: string): Promise<Account | null>;
  /** Race-safe get-or-create on the unique email (purchases before registration). */
  upsertByEmail(email: string): Promise<Account>;
  /**
   * Sign-in: match by Google subject, else adopt an account created by a
   * purchase with the same verified email, else create.
   */
  upsertGoogleIdentity(input: GoogleIdentityUpsert): Promise<Account>;
  /** Sign-in by an emailed link (the address is proven): find or create, record the login. */
  signInByEmail(input: { email: string; promoteToAdmin: boolean; now: Date }): Promise<Account>;
  list(filter: { search?: string; role?: Role }, page: PageRequest): Promise<Page<Account>>;
  setRole(id: string, role: Role): Promise<Account>;
  /** Account deletion: drop personal data, keep the row (billing history points at it). */
  anonymize(id: string, now: Date): Promise<Account>;
}

export class PrismaAccountsRepository implements AccountsRepository {
  constructor(private readonly db: DbClient) {}

  findById(id: string) {
    return this.db.account.findUnique({ where: { id } });
  }

  findByEmail(email: string) {
    return this.db.account.findUnique({ where: { email } });
  }

  upsertByEmail(email: string) {
    return this.db.account.upsert({ where: { email }, create: { email }, update: {} });
  }

  async upsertGoogleIdentity({
    googleSub,
    email,
    name,
    avatarUrl,
    promoteToAdmin,
    now,
  }: GoogleIdentityUpsert) {
    const login = {
      email,
      name,
      avatarUrl,
      lastLoginAt: now,
      ...(promoteToAdmin && { role: 'admin' as const }),
    };
    const bySub = await this.db.account.findUnique({ where: { googleSub } });
    if (bySub) return this.db.account.update({ where: { id: bySub.id }, data: login });
    return this.db.account.upsert({
      where: { email },
      create: { googleSub, ...login },
      update: { googleSub, ...login },
    });
  }

  signInByEmail({
    email,
    promoteToAdmin,
    now,
  }: {
    email: string;
    promoteToAdmin: boolean;
    now: Date;
  }) {
    const login = { lastLoginAt: now, ...(promoteToAdmin && { role: 'admin' as const }) };
    return this.db.account.upsert({
      where: { email },
      create: { email, ...login },
      update: login,
    });
  }

  async list(filter: { search?: string; role?: Role }, page: PageRequest) {
    const where = {
      ...(filter.role && { role: filter.role }),
      ...(filter.search && {
        OR: [
          { email: { contains: filter.search, mode: 'insensitive' as const } },
          { name: { contains: filter.search, mode: 'insensitive' as const } },
        ],
      }),
    };
    const [items, total] = await Promise.all([
      this.db.account.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(page) }),
      this.db.account.count({ where }),
    ]);
    return { items, total };
  }

  setRole(id: string, role: Role) {
    return this.db.account.update({ where: { id }, data: { role } });
  }

  anonymize(id: string, now: Date) {
    return this.db.account.update({
      where: { id },
      data: {
        email: anonymizedEmail(id),
        googleSub: null,
        name: null,
        avatarUrl: null,
        role: 'user',
        deletedAt: now,
      },
    });
  }
}
