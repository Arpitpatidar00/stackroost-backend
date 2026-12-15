/**
 * CI only: writes the Worker's secrets (from the GitHub environment's secrets,
 * passed in as env vars) to a 0600 JSON file for `wrangler deploy --secrets-file`,
 * so code and secrets go live as one version. Fails, naming the keys, when a
 * required one is missing — never deploys a half-configured API.
 *
 * DATABASE_URL is not among them: the Worker reaches the database through its
 * Hyperdrive binding (wrangler.jsonc). CI uses DATABASE_URL only for migrations.
 *
 *   tsx scripts/cloudflare-secrets.ts <out.json>
 */
import { writeFileSync } from 'node:fs';

const REQUIRED = [
  'SESSION_SECRET',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'LICENSE_SIGNING_PRIVATE_KEY',
  'LICENSE_SIGNING_PUBLIC_KEY',
] as const;

/**
 * Uploaded when set; the backend's defaults apply otherwise. ADMIN_EMAILS bootstraps admins on
 * sign-in; without it nobody gets the admin console. Paddle keys are absent during a free launch
 * (FREE_ACCESS_PLAN in wrangler.jsonc); email is Resend or SMTP (Gmail). env.ts checks these
 * combinations when the Worker starts, so a half-configured API never serves.
 */
const OPTIONAL = [
  'PADDLE_API_KEY',
  'PADDLE_WEBHOOK_SECRET',
  'PADDLE_CLIENT_TOKEN',
  'RESEND_API_KEY',
  'SMTP_USER',
  'SMTP_PASS',
  'ADMIN_EMAILS',
  'LICENSE_SIGNING_KEY_ID',
  'CORS_EXTRA_ORIGINS',
  'LICENSE_MAX_DEVICES',
] as const;

const out = process.argv[2];
if (!out) {
  console.error('usage: tsx scripts/cloudflare-secrets.ts <out.json>');
  process.exit(2);
}

const value = (key: string) => process.env[key]?.trim() ?? '';
const missing = REQUIRED.filter((key) => !value(key));
if (missing.length > 0) {
  console.error(`Missing secrets in this GitHub environment: ${missing.join(', ')}`);
  process.exit(1);
}

const secrets: Record<string, string> = {};
for (const key of [...REQUIRED, ...OPTIONAL]) if (value(key)) secrets[key] = value(key);

writeFileSync(out, JSON.stringify(secrets), { mode: 0o600 });
console.log(`Wrote ${String(Object.keys(secrets).length)} secrets (values not shown).`);
