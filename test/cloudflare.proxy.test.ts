import { describe, expect, it } from 'vitest';
import { loadEnv } from '@/config/env';
import {
  CONTAINER_ENV_KEYS,
  containerEnv,
  forwardedHeaders,
  instanceCount,
} from '../cloudflare/proxy';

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

describe('container environment', () => {
  it('passes only the backend variables, non-empty, with the fixed port and one proxy hop', () => {
    const env = containerEnv({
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
    // A staging-shaped config survives the trip into the container and still validates.
    const env = loadEnv(containerEnv(source));
    expect(env.TRUST_PROXY_HOPS).toBe(1);
    expect(env.PADDLE_WEBHOOK_IP_ALLOWLIST).toBe(true);
    for (const key of Object.keys(source)) expect(CONTAINER_ENV_KEYS).toContain(key);
  });

  it('instance count falls back to 1 on nonsense', () => {
    expect(instanceCount('3')).toBe(3);
    expect(instanceCount(undefined)).toBe(1);
    expect(instanceCount('0')).toBe(1);
    expect(instanceCount('99')).toBe(1);
  });
});
