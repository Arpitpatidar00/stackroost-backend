import type { PrismaClient } from '@/generated/prisma/client';
import type { Env } from '@/config/env';
import { createPrisma } from '@/db/prisma';
import { PrismaUnitOfWork, type UnitOfWork } from '@/db/unitOfWork';
import { LicenseTokenSigner } from '@/domain/licensing/licenseToken';
import { GoogleIdentityProvider } from '@/integrations/google/google.identity';
import { LogMailer, type Mailer } from '@/integrations/mailer/mailer';
import { ResendMailer } from '@/integrations/mailer/resend.mailer';
import { createSmtpMailer } from '@/integrations/mailer/smtp.mailer';
import { PaddleGateway } from '@/integrations/paddle/paddle.gateway';
import { PaddleIpAllowlist, type IpAllowlist } from '@/integrations/paddle/paddle.ips';
import { requireAdmin, requireSession, sessionCookieName } from '@/middleware/auth';
import { PostgresRateLimitStore } from '@/middleware/rateLimit.store';
import { createRateLimits, type StoreFactory } from '@/middleware/rateLimits';
import { AccountController } from '@/modules/account/account.controller';
import { AccountService } from '@/modules/account/account.service';
import { AccountsService } from '@/modules/accounts/accounts.service';
import { AdminController } from '@/modules/admin/admin.controller';
import { AdminAccountsService } from '@/modules/admin/adminAccounts.service';
import { AdminInsightsService } from '@/modules/admin/adminInsights.service';
import { AdminSubscriptionsService } from '@/modules/admin/adminSubscriptions.service';
import { AppVersionController } from '@/modules/appVersion/appVersion.controller';
import { AppVersionService } from '@/modules/appVersion/appVersion.service';
import { AuditService } from '@/modules/audit/audit.service';
import { AuthController } from '@/modules/auth/auth.controller';
import { AuthService } from '@/modules/auth/auth.service';
import type { IdentityProvider } from '@/modules/auth/identity.provider';
import { BillingController } from '@/modules/billing/billing.controller';
import type { BillingGateway, CatalogGateway } from '@/modules/billing/billing.gateway';
import { BillingDisabledGateway } from '@/modules/billing/billingDisabled.gateway';
import { BillingService } from '@/modules/billing/billing.service';
import { EntitlementsService } from '@/modules/billing/entitlements.service';
import { SubscriptionsService } from '@/modules/billing/subscriptions.service';
import { CatalogService } from '@/modules/catalog/catalog.service';
import { CheckoutService } from '@/modules/checkout/checkout.service';
import { CouponsService } from '@/modules/coupons/coupons.service';
import { LicensesController } from '@/modules/licenses/licenses.controller';
import { LicensesService } from '@/modules/licenses/licenses.service';
import { systemClock, type Clock } from '@/shared/clock';
import { Signer } from '@/shared/crypto/signed';
import { createLogger, type Logger } from '@/shared/logger';
import { underBase } from '@/shared/url';

/** Infrastructure the services depend on — swapped wholesale in tests. */
export interface Infrastructure {
  uow: UnitOfWork;
  gateway: BillingGateway & CatalogGateway;
  identity: IdentityProvider;
  mailer: Mailer;
  signer: LicenseTokenSigner;
  webhookIps: IpAllowlist | null;
  rateLimitStore: StoreFactory;
  clock: Clock;
  log: Logger;
  prisma: PrismaClient | null;
  checkDatabase: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Composition root: the only place that knows concrete classes. Everything
 * else receives interfaces through constructors (explicit, type-checked DI).
 */
export function buildContainer(env: Env, infra: Infrastructure) {
  const { uow, gateway, signer, clock, log } = infra;
  const secureCookies = env.NODE_ENV === 'production';
  const hmac = new Signer(env.SESSION_SECRET);
  const policy = { pastDueGraceDays: env.PAST_DUE_GRACE_DAYS };

  const audit = new AuditService(uow);
  const accounts = new AccountsService();
  const freePlanKey = env.FREE_ACCESS_PLAN ?? null;
  const entitlements = new EntitlementsService(policy, clock, freePlanKey);
  const appVersions = new AppVersionService(uow, audit);
  const licenses = new LicensesService(
    uow,
    entitlements,
    signer,
    clock,
    {
      tokenTtlDays: env.LICENSE_TOKEN_TTL_DAYS,
      maxDevices: env.LICENSE_MAX_DEVICES,
      refreshWindowDays: 30,
    },
    appVersions,
    hmac,
  );
  const catalog = new CatalogService(
    uow,
    gateway,
    audit,
    env.PADDLE_CLIENT_TOKEN
      ? { environment: env.PADDLE_ENV, clientToken: env.PADDLE_CLIENT_TOKEN }
      : null,
    { maxDevices: env.LICENSE_MAX_DEVICES },
    freePlanKey,
  );
  const coupons = new CouponsService(uow, gateway, audit, clock);
  const billing = new BillingService(uow, gateway, accounts, licenses, entitlements, hmac, log);
  const account = new AccountService(uow, billing, licenses, audit, clock);
  const subscriptions = new SubscriptionsService(
    uow,
    gateway,
    catalog,
    policy,
    clock,
    log,
    env.DOWNGRADE_APPLY_LEAD_MINUTES,
  );
  const checkout = new CheckoutService(
    uow,
    gateway,
    catalog,
    coupons,
    entitlements,
    hmac,
    freePlanKey !== null,
  );
  const auth = new AuthService(
    uow,
    infra.identity,
    hmac,
    clock,
    {
      sessionTtlDays: env.SESSION_TTL_DAYS,
      sessionIdleDays: env.SESSION_IDLE_DAYS,
      adminEmails: env.ADMIN_EMAILS,
      websiteUrl: env.WEBSITE_URL,
    },
    licenses,
  );

  const cookieName = sessionCookieName(secureCookies);
  return {
    env,
    infra,
    services: {
      auth,
      billing,
      subscriptions,
      checkout,
      catalog,
      coupons,
      licenses,
      account,
      audit,
      appVersions,
    },
    limits: createRateLimits(infra.rateLimitStore),
    guards: {
      session: requireSession(auth, cookieName),
      admin: requireAdmin(clock, env.ADMIN_RECENT_AUTH_HOURS),
    },
    controllers: {
      auth: new AuthController(auth, env.WEBSITE_URL, cookieName, secureCookies, infra.log),
      account: new AccountController(account),
      billing: new BillingController(billing, checkout, subscriptions),
      licenses: new LicensesController(licenses),
      appVersion: new AppVersionController(appVersions),
      admin: new AdminController(
        new AdminAccountsService(uow, billing, licenses, auth, audit),
        new AdminSubscriptionsService(uow, gateway, audit),
        new AdminInsightsService(uow),
        catalog,
        coupons,
        audit,
        appVersions,
      ),
    },
  };
}

export type Container = ReturnType<typeof buildContainer>;

/**
 * Production/development infrastructure from validated env. The Cloudflare
 * Worker passes its own request-scoped client (cloudflare/worker.ts).
 */
export function createInfrastructure(
  env: Env,
  prisma: PrismaClient = createPrisma(env.DATABASE_URL),
): Infrastructure {
  const log = createLogger(env.LOG_LEVEL, env.NODE_ENV === 'development');
  return {
    uow: new PrismaUnitOfWork(prisma),
    // Paddle when its keys are set (env.ts: all or none); off during a keyless free launch.
    gateway:
      env.PADDLE_API_KEY && env.PADDLE_WEBHOOK_SECRET
        ? new PaddleGateway(env.PADDLE_API_KEY, env.PADDLE_ENV, env.PADDLE_WEBHOOK_SECRET)
        : new BillingDisabledGateway(),
    identity: new GoogleIdentityProvider(
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_CLIENT_SECRET,
      underBase(env.API_URL, '/v1/auth/google/callback'),
    ),
    // SMTP (e.g. Gmail) or Resend when configured (one is, in production: env.ts); logs locally.
    mailer:
      env.SMTP_USER && env.SMTP_PASS
        ? createSmtpMailer(
            { host: env.SMTP_HOST, port: env.SMTP_PORT, user: env.SMTP_USER, pass: env.SMTP_PASS },
            env.MAIL_FROM,
          )
        : env.RESEND_API_KEY
          ? new ResendMailer(env.RESEND_API_KEY, env.MAIL_FROM)
          : new LogMailer(log),
    signer: new LicenseTokenSigner(
      env.LICENSE_SIGNING_PRIVATE_KEY,
      env.LICENSE_SIGNING_PUBLIC_KEY,
      env.LICENSE_SIGNING_KEY_ID,
    ),
    webhookIps: env.PADDLE_WEBHOOK_IP_ALLOWLIST ? new PaddleIpAllowlist(env.PADDLE_ENV) : null,
    rateLimitStore: (prefix) => new PostgresRateLimitStore(prisma, prefix),
    clock: systemClock,
    log,
    prisma,
    checkDatabase: async () => {
      await prisma.$queryRaw`SELECT 1`;
    },
    close: () => prisma.$disconnect(),
  };
}
