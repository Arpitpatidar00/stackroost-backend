/**
 * Pure helpers for the Cloudflare front Worker (no Workers APIs, so they are
 * unit-tested under Node like the rest of the backend).
 */

/** Every variable the backend reads (src/config/env.ts). Only these reach the container. */
export const CONTAINER_ENV_KEYS = [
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
] as const;

/** The port the API listens on inside the container (Dockerfile EXPOSE). */
export const API_PORT = 4000;

/**
 * Worker bindings (vars + secrets) → the container's environment: known keys
 * only, non-empty strings only, plus the fixed port and proxy depth.
 */
export function containerEnv(bindings: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CONTAINER_ENV_KEYS) {
    const value = bindings[key];
    if (typeof value === 'string' && value !== '') out[key] = value;
  }
  out.PORT = String(API_PORT);
  // This Worker is the only hop in front of Express (see forwardedHeaders).
  out.TRUST_PROXY_HOPS = '1';
  return out;
}

/**
 * Headers for the request we forward to the container. The client's IP comes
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

/** `API_INSTANCES` var → a sane instance count (1–10). */
export function instanceCount(raw: unknown): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : 1;
}
