import { z } from 'zod';

/**
 * The ONLY module that reads process.env. Validated once at boot: a missing,
 * malformed or insecure variable crashes the process with a precise message.
 */
const csv = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
  );

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    /** Reverse proxies in front of the API (load balancer = 1). Drives req.ip. */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),

    DATABASE_URL: z.url(),

    /** Public URL of this API (Google redirects back here). */
    API_URL: z.url(),
    /** Public URL of the website (CORS origin, post-login redirect). */
    WEBSITE_URL: z.url(),
    CORS_EXTRA_ORIGINS: csv,

    /** HMAC key for the OAuth state cookie and checkout signatures. ≥ 32 random chars. */
    SESSION_SECRET: z.string().min(32),
    SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
    SESSION_IDLE_DAYS: z.coerce.number().int().positive().default(7),
    /** Admin actions require a sign-in younger than this. */
    ADMIN_RECENT_AUTH_HOURS: z.coerce.number().int().positive().default(12),
    /** Emails granted the admin role on Google sign-in (bootstrap; manage the rest via the API). */
    ADMIN_EMAILS: csv.transform((emails) => emails.map((e) => e.toLowerCase())),

    // Trimmed: Google refuses a value pasted with a stray space or line break.
    GOOGLE_CLIENT_ID: z.string().trim().min(1),
    GOOGLE_CLIENT_SECRET: z.string().trim().min(1),

    /**
     * Free launch: every signed-in account gets this plan (its key, e.g. "max") at no charge,
     * and nothing is sold. Paddle is optional while it is set. Unset it to sell plans again.
     */
    FREE_ACCESS_PLAN: z.string().min(1).optional(),

    PADDLE_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
    /** The three Paddle keys: all or none, and required unless FREE_ACCESS_PLAN is set. */
    PADDLE_API_KEY: z.string().min(1).optional(),
    PADDLE_WEBHOOK_SECRET: z.string().min(1).optional(),
    /** Client-side token for Paddle.js on the website (public by design). */
    PADDLE_CLIENT_TOKEN: z.string().min(1).optional(),
    /** Only accept webhooks from Paddle's published IPs (api.paddle.com/ips). */
    PADDLE_WEBHOOK_IP_ALLOWLIST: bool.optional(),

    /** Ed25519 keypair (PEM; \n-escaped allowed) for signing license tokens. */
    LICENSE_SIGNING_PRIVATE_KEY: z.string().min(1),
    LICENSE_SIGNING_PUBLIC_KEY: z.string().min(1),
    LICENSE_SIGNING_KEY_ID: z.string().min(1).default('k1'),
    LICENSE_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(14),
    LICENSE_MAX_DEVICES: z.coerce.number().int().positive().default(3),
    /** Days access survives while a renewal payment is past_due (Paddle retries the card). */
    PAST_DUE_GRACE_DAYS: z.coerce.number().int().min(0).default(7),
    /** Apply scheduled downgrades this long before the period ends (before Paddle renews). */
    DOWNGRADE_APPLY_LEAD_MINUTES: z.coerce.number().int().positive().default(60),

    MAIL_FROM: z.string().min(1).default('Stackroost <hello@stackroost.dev>'),
    /** Resend API key. Production needs Resend or SMTP (licence keys are only delivered by email). */
    RESEND_API_KEY: z.string().min(1).optional(),
    /**
     * SMTP (Nodemailer), e.g. Gmail with an app password; used instead of Resend when SMTP_USER and
     * SMTP_PASS are set. Gmail sends only as its own address: MAIL_FROM must use SMTP_USER.
     */
    SMTP_HOST: z.string().min(1).default('smtp.gmail.com'),
    /** 587 (STARTTLS): Cloudflare Workers can't open Gmail's port 465. */
    SMTP_PORT: z.coerce.number().int().positive().default(587),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASS: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (!env.SMTP_USER !== !env.SMTP_PASS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMTP_PASS'],
        message: 'set SMTP_USER and SMTP_PASS together',
      });
    }
    const paddleKeys = ['PADDLE_API_KEY', 'PADDLE_WEBHOOK_SECRET', 'PADDLE_CLIENT_TOKEN'] as const;
    const paddleSet = paddleKeys.filter((key) => env[key]);
    // Paddle is on (all three keys) or off (none, only during a free launch): never half set up.
    if (paddleSet.length > 0 || !env.FREE_ACCESS_PLAN) {
      for (const key of paddleKeys) {
        if (!env[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: paddleSet.length
              ? 'set all three Paddle keys, or none'
              : 'required (unless FREE_ACCESS_PLAN is set)',
          });
        }
      }
    }
    if (env.NODE_ENV !== 'production') return;
    // Production refuses insecure configurations instead of running with them.
    for (const key of ['API_URL', 'WEBSITE_URL'] as const) {
      if (!env[key].startsWith('https://')) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must be https in production' });
      }
    }
    if (
      env.PADDLE_ENV === 'production' &&
      env.PADDLE_API_KEY &&
      !env.PADDLE_API_KEY.startsWith('pdl_live_')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['PADDLE_API_KEY'],
        message: 'expected a live key (pdl_live_…)',
      });
    }
    if (!env.RESEND_API_KEY && !(env.SMTP_USER && env.SMTP_PASS)) {
      ctx.addIssue({
        code: 'custom',
        path: ['RESEND_API_KEY'],
        message:
          'RESEND_API_KEY or SMTP_USER + SMTP_PASS required in production (licence keys are emailed)',
      });
    }
    if (env.PADDLE_WEBHOOK_IP_ALLOWLIST === false) {
      ctx.addIssue({
        code: 'custom',
        path: ['PADDLE_WEBHOOK_IP_ALLOWLIST'],
        message: 'must stay enabled in production',
      });
    }
  });

/** Every variable the backend reads; a test checks that the Worker passes each one on. */
export const ENV_NAMES = Object.keys(schema.shape);

type Parsed = z.infer<typeof schema>;
export type Env = Omit<Parsed, 'PADDLE_WEBHOOK_IP_ALLOWLIST'> & {
  PADDLE_WEBHOOK_IP_ALLOWLIST: boolean;
};

const unescapePem = (pem: string) => pem.replace(/\\n/g, '\n');

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const env = parsed.data;
  return {
    ...env,
    // Default: on in production, off elsewhere (local tunnels have no fixed IP).
    PADDLE_WEBHOOK_IP_ALLOWLIST: env.PADDLE_WEBHOOK_IP_ALLOWLIST ?? env.NODE_ENV === 'production',
    LICENSE_SIGNING_PRIVATE_KEY: unescapePem(env.LICENSE_SIGNING_PRIVATE_KEY),
    LICENSE_SIGNING_PUBLIC_KEY: unescapePem(env.LICENSE_SIGNING_PUBLIC_KEY),
  };
}
