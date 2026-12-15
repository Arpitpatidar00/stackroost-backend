import { describe, expect, it } from 'vitest';
import { loadEnv } from './env';

const base = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://u@db/x',
  API_URL: 'https://api.stackroost.dev',
  WEBSITE_URL: 'https://stackroost.dev',
  SESSION_SECRET: 'x'.repeat(32),
  GOOGLE_CLIENT_ID: 'id',
  GOOGLE_CLIENT_SECRET: 'secret',
  PADDLE_ENV: 'production',
  PADDLE_API_KEY: 'pdl_live_apikey_x',
  PADDLE_WEBHOOK_SECRET: 's',
  PADDLE_CLIENT_TOKEN: 'live_x',
  LICENSE_SIGNING_PRIVATE_KEY: 'k',
  LICENSE_SIGNING_PUBLIC_KEY: 'k',
  RESEND_API_KEY: 're_x',
};

describe('loadEnv (production hardening)', () => {
  it('accepts a secure production config and enables the webhook IP allowlist', () => {
    expect(loadEnv(base).PADDLE_WEBHOOK_IP_ALLOWLIST).toBe(true);
  });

  it.each([
    [{ API_URL: 'http://api.stackroost.dev' }, 'API_URL'],
    [{ PADDLE_API_KEY: 'pdl_sdbx_apikey_x' }, 'PADDLE_API_KEY'],
    [{ PADDLE_WEBHOOK_IP_ALLOWLIST: 'false' }, 'PADDLE_WEBHOOK_IP_ALLOWLIST'],
    [{ SESSION_SECRET: 'short' }, 'SESSION_SECRET'],
    [{ RESEND_API_KEY: undefined }, 'RESEND_API_KEY'],
    [{ SMTP_USER: 'a@gmail.com' }, 'SMTP_PASS'],
  ])('refuses %o', (override, key) => {
    expect(() => loadEnv({ ...base, ...override })).toThrow(key);
  });

  it('ignores stray spaces and line breaks around the pasted Google values', () => {
    const env = loadEnv({ ...base, GOOGLE_CLIENT_ID: ' id', GOOGLE_CLIENT_SECRET: 'secret \n' });
    expect(env).toMatchObject({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' });
    expect(() => loadEnv({ ...base, GOOGLE_CLIENT_SECRET: ' ' })).toThrow('GOOGLE_CLIENT_SECRET');
  });

  it('accepts SMTP (e.g. Gmail) instead of Resend', () => {
    const env = loadEnv({
      ...base,
      RESEND_API_KEY: undefined,
      SMTP_USER: 'a@gmail.com',
      SMTP_PASS: 'p',
    });
    expect(env).toMatchObject({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: 587 });
  });

  it('a free launch needs no Paddle keys; otherwise all three, never some', () => {
    const noPaddle = {
      ...base,
      PADDLE_API_KEY: undefined,
      PADDLE_WEBHOOK_SECRET: undefined,
      PADDLE_CLIENT_TOKEN: undefined,
    };
    expect(loadEnv({ ...noPaddle, FREE_ACCESS_PLAN: 'max' }).FREE_ACCESS_PLAN).toBe('max');
    expect(() => loadEnv(noPaddle)).toThrow(/PADDLE_API_KEY[\s\S]*unless FREE_ACCESS_PLAN/);
    expect(() =>
      loadEnv({ ...noPaddle, FREE_ACCESS_PLAN: 'max', PADDLE_API_KEY: 'pdl_live_apikey_x' }),
    ).toThrow(/PADDLE_WEBHOOK_SECRET: set all three Paddle keys, or none/);
  });

  it('names every missing variable at once', () => {
    expect(() => loadEnv({ NODE_ENV: 'production' })).toThrow(
      /DATABASE_URL[\s\S]*GOOGLE_CLIENT_ID/,
    );
  });
});
