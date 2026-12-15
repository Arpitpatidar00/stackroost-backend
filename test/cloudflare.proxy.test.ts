import { describe, expect, it } from 'vitest';
import { ENV_NAMES, loadEnv } from '@/config/env';
import { dueJobs, ENV_KEYS, forwardedHeaders, workerEnv } from '../cloudflare/proxy';

describe('forwarded headers', () => {
  it('replaces a client-sent X-Forwarded-For with the IP Cloudflare saw', () => {
    const h = forwardedHeaders(
      new Headers({
        'cf-connecting-ip': '203.0.113.7',
        'x-forwarded-for': '34.232.58.13', // a Paddle IP, spoofed
        forwarded: 'for=34.232.58.13',
        'x-real-ip': '34.232.58.13',
        'paddle-signature': 'ts=1;h1=abc',
      }),
    );
    expect(h.get('x-forwarded-for')).toBe('203.0.113.7');
    expect(h.get('forwarded')).toBeNull();
    expect(h.get('x-real-ip')).toBeNull();
    expect(h.get('x-forwarded-proto')).toBe('https');
    expect(h.get('paddle-signature')).toBe('ts=1;h1=abc'); // everything else untouched
  });

  it('without a Cloudflare IP, forwards no client IP at all', () => {
    const h = forwardedHeaders(new Headers({ 'x-forwarded-for': '34.232.58.13' }));
    expect(h.get('x-forwarded-for')).toBeNull();
  });
});

describe('worker environment', () => {
  it('passes only the backend variables, non-empty, with the fixed port and one proxy hop', () => {
    const env = workerEnv({
      API: {},
      DATABASE_URL: 'postgresql://u:p@db/x',
      RESEND_API_KEY: '',
      TRUST_PROXY_HOPS: '5',
      UNRELATED: 'x',
    });
    expect(env).toEqual({
      DATABASE_URL: 'postgresql://u:p@db/x',
      PORT: '4000',
      TRUST_PROXY_HOPS: '1',
    });
  });

  it('takes the database from the Hyperdrive binding when there is one', () => {
    const env = workerEnv({
      DATABASE_URL: 'postgresql://u:p@db/x',
      HYPERDRIVE: { connectionString: 'postgresql://u:p@abc.hyperdrive.local:5432/postgres' },
    });
    expect(env.DATABASE_URL).toBe('postgresql://u:p@abc.hyperdrive.local:5432/postgres');
  });

  it('passes on every variable in the schema, optional ones included', () => {
    const fixed = ['PORT', 'TRUST_PROXY_HOPS']; // set by the Worker itself
    expect(ENV_NAMES.filter((k) => !fixed.includes(k) && !ENV_KEYS.includes(k as never))).toEqual(
      [],
    );
  });

  it('covers every variable the backend reads', () => {
    const source: Record<string, string> = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://u:p@db/x',
      API_URL: 'https://api-staging.stackroost.dev',
      WEBSITE_URL: 'https://staging.stackroost.dev',
      SESSION_SECRET: 'x'.repeat(40),
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      PADDLE_API_KEY: 'pdl_sdbx_apikey_x',
      PADDLE_WEBHOOK_SECRET: 'w',
      PADDLE_CLIENT_TOKEN: 't',
      LICENSE_SIGNING_PRIVATE_KEY: 'k',
      LICENSE_SIGNING_PUBLIC_KEY: 'k',
      RESEND_API_KEY: 're_x',
    };
    // A staging-shaped config survives the trip from Worker bindings and still validates.
    const env = loadEnv(workerEnv(source));
    expect(env.TRUST_PROXY_HOPS).toBe(1);
    expect(env.PADDLE_WEBHOOK_IP_ALLOWLIST).toBe(true);
    for (const key of Object.keys(source)) expect(ENV_KEYS).toContain(key);
  });
});

describe('cron jobs', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 11, 10, minute));

  it('sends emails every minute and nothing else off the marks', () => {
    expect(dueJobs(at(7))).toEqual(['outbox']);
  });

  it('applies downgrades every 5 minutes and purges rate limits every 10', () => {
    expect(dueJobs(at(5))).toEqual(['outbox', 'downgrades']);
    expect(dueJobs(at(30))).toEqual(['outbox', 'downgrades', 'rateLimits']);
  });

  it('purges expired sessions on the hour', () => {
    expect(dueJobs(at(0))).toEqual(['outbox', 'downgrades', 'rateLimits', 'sessions']);
  });
});
