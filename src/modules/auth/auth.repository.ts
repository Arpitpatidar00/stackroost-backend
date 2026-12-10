import type { Account, EmailSignInToken, Session } from '@/generated/prisma/client';
import type { DbClient } from '@/db/prisma';

export interface AuthRepository {
  createSession(data: {
    tokenHash: string;
    accountId: string;
    expiresAt: Date;
    now: Date;
  }): Promise<Session>;
  /** Valid = before absolute expiry AND used since `idleCutoff`. */
  findActiveSession(
    tokenHash: string,
    now: Date,
    idleCutoff: Date,
  ): Promise<(Session & { account: Account }) | null>;
  touch(id: string, now: Date): Promise<void>;
  deleteSession(id: string): Promise<void>;
  /** Signs the account out everywhere (role change, compromise). */
  deleteAccountSessions(accountId: string): Promise<number>;
  /** Expired/idle sessions and expired sign-in links. */
  purgeExpired(now: Date, idleCutoff: Date): Promise<number>;
  createEmailToken(data: {
    tokenHash: string;
    email: string;
    returnTo: string;
    expiresAt: Date;
    now: Date;
  }): Promise<EmailSignInToken>;
  /** Links sent to this address since `since` (per-address throttle). */
  countEmailTokensSince(email: string, since: Date): Promise<number>;
  /**
   * Marks an unused, unexpired link used and returns it — atomically, so a
   * link signs in at most once even under concurrent clicks. Null otherwise.
   */
  consumeEmailToken(tokenHash: string, now: Date): Promise<EmailSignInToken | null>;
}

export class PrismaAuthRepository implements AuthRepository {
  constructor(private readonly db: DbClient) {}

  createSession({
    tokenHash,
    accountId,
    expiresAt,
    now,
  }: {
    tokenHash: string;
    accountId: string;
    expiresAt: Date;
    now: Date;
  }) {
    return this.db.session.create({ data: { tokenHash, accountId, expiresAt, lastUsedAt: now } });
  }

  findActiveSession(tokenHash: string, now: Date, idleCutoff: Date) {
    return this.db.session.findFirst({
      where: { tokenHash, expiresAt: { gt: now }, lastUsedAt: { gt: idleCutoff } },
      include: { account: true },
    });
  }

  async touch(id: string, now: Date) {
    await this.db.session.updateMany({ where: { id }, data: { lastUsedAt: now } });
  }

  async deleteSession(id: string) {
    await this.db.session.deleteMany({ where: { id } });
  }

  async deleteAccountSessions(accountId: string) {
    return (await this.db.session.deleteMany({ where: { accountId } })).count;
  }

  async purgeExpired(now: Date, idleCutoff: Date) {
    const { count } = await this.db.session.deleteMany({
      where: { OR: [{ expiresAt: { lte: now } }, { lastUsedAt: { lte: idleCutoff } }] },
    });
    const links = await this.db.emailSignInToken.deleteMany({ where: { expiresAt: { lte: now } } });
    return count + links.count;
  }

  createEmailToken({
    tokenHash,
    email,
    returnTo,
    expiresAt,
    now,
  }: {
    tokenHash: string;
    email: string;
    returnTo: string;
    expiresAt: Date;
    now: Date;
  }) {
    return this.db.emailSignInToken.create({
      data: { tokenHash, email, returnTo, expiresAt, createdAt: now },
    });
  }

  countEmailTokensSince(email: string, since: Date) {
    return this.db.emailSignInToken.count({ where: { email, createdAt: { gte: since } } });
  }

  async consumeEmailToken(tokenHash: string, now: Date) {
    const { count } = await this.db.emailSignInToken.updateMany({
      where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    return count === 1 ? this.db.emailSignInToken.findUnique({ where: { tokenHash } }) : null;
  }
}
