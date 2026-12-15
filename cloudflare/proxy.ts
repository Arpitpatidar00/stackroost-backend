/**
 * Pure helpers for the Cloudflare Worker (no Workers APIs, so they are
 * unit-tested under Node like the rest of the backend).
 */

/** Every variable the backend reads (src/config/env.ts). Only these reach loadEnv. */
export const ENV_KEYS = [
  'NODE_ENV',
  'LOG_LEVEL',
  'TRUST_PROXY_HOPS',
  'DATABASE_URL',
  'API_URL',
  'WEBSITE_URL',
  'CORS_EXTRA_ORIGINS',
  'SESSION_SECRET',
  'SESSION_TTL_DAYS',
  'SESSION_IDLE_DAYS',
  'ADMIN_RECENT_AUTH_HOURS',
  'ADMIN_EMAILS',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'FREE_ACCESS_PLAN',
  'PADDLE_ENV',
  'PADDLE_API_KEY',
  'PADDLE_WEBHOOK_SECRET',
  'PADDLE_CLIENT_TOKEN',
  'PADDLE_WEBHOOK_IP_ALLOWLIST',
  'LICENSE_SIGNING_PRIVATE_KEY',
  'LICENSE_SIGNING_PUBLIC_KEY',
  'LICENSE_SIGNING_KEY_ID',
  'LICENSE_TOKEN_TTL_DAYS',
  'LICENSE_MAX_DEVICES',
  'PAST_DUE_GRACE_DAYS',
  'DOWNGRADE_APPLY_LEAD_MINUTES',
  'MAIL_FROM',
  'RESEND_API_KEY',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
] as const;

/** The port Express listens on inside the Worker (workerd's node:http bridge). */
export const API_PORT = 4000;

/**
 * Worker bindings (vars + secrets) → the backend's environment: known keys
 * only, non-empty strings only, plus the fixed port and proxy depth.
 *
 * Deployed, the database is reached through Hyperdrive (the `HYPERDRIVE`
 * binding): it holds the TLS connection to Supabase, which a Worker can't
 * verify itself, and pools it. Its connection string wins over DATABASE_URL.
 */
export function workerEnv(bindings: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ENV_KEYS) {
    const value = bindings[key];
    if (typeof value === 'string' && value !== '') out[key] = value;
  }
  const hyperdrive = bindings.HYPERDRIVE as { connectionString?: unknown } | undefined;
  if (typeof hyperdrive?.connectionString === 'string') {
    out.DATABASE_URL = hyperdrive.connectionString;
  }
  out.PORT = String(API_PORT);
  // The Worker is the only hop in front of Express (see forwardedHeaders).
  out.TRUST_PROXY_HOPS = '1';
  return out;
}

/**
 * Headers for the request handed to Express. The client's IP comes
 * from Cloudflare (`CF-Connecting-IP`, which clients cannot set) and REPLACES
 * any X-Forwarded-For they sent: Express trusts exactly one hop
 * (TRUST_PROXY_HOPS=1), so a spoofed header must never reach it. Rate limits
 * and Paddle's webhook IP allowlist depend on this.
 */
export function forwardedHeaders(incoming: Headers): Headers {
  const headers = new Headers(incoming);
  headers.delete('x-forwarded-for');
  headers.delete('forwarded');
  headers.delete('x-real-ip');
  const ip = incoming.get('cf-connecting-ip');
  if (ip) headers.set('x-forwarded-for', ip);
  headers.set('x-forwarded-proto', 'https');
  return headers;
}

export type JobName = 'outbox' | 'downgrades' | 'sessions' | 'rateLimits';

/**
 * Which background jobs a once-a-minute cron run does (the Docker worker's
 * cadence, src/jobs/worker.ts, rounded to cron minutes): emails every minute
 * (and right after every write, see worker.ts), downgrades every 5 minutes,
 * rate-limit purge every 10, session purge hourly.
 */
export function dueJobs(at: Date): JobName[] {
  const minute = at.getUTCMinutes();
  const jobs: JobName[] = ['outbox'];
  if (minute % 5 === 0) jobs.push('downgrades');
  if (minute % 10 === 0) jobs.push('rateLimits');
  if (minute === 0) jobs.push('sessions');
  return jobs;
}
