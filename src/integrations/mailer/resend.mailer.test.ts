import { describe, expect, it } from 'vitest';
import { ResendMailer } from './resend.mailer';

const email = {
  to: 'buyer@example.com',
  subject: 'Your Stackroost license',
  text: 'key: SRST-AAAA',
  idempotencyKey: 'outbox:job-1',
};

interface Call {
  url: string;
  init: RequestInit;
}

const fakeFetch = (status: number, calls: Call[] = []) =>
  ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response('{"id":"x"}', { status }));
  }) as unknown as typeof fetch;

/** Like Workers' fetch: throws when called with another object as `this`. */
function workersFetch(this: unknown): Promise<Response> {
  if (this !== undefined && this !== globalThis) {
    return Promise.reject(new TypeError('Illegal invocation'));
  }
  return Promise.resolve(new Response('{"id":"x"}', { status: 200 }));
}

describe('ResendMailer', () => {
  it('calls fetch unbound, as Cloudflare Workers requires', async () => {
    const mailer = new ResendMailer('re_secret', 'S <a@b.co>', workersFetch);
    await expect(mailer.send(email)).resolves.toBeUndefined();
  });

  it('posts one email with auth, sender and an idempotency key', async () => {
    const calls: Call[] = [];
    const mailer = new ResendMailer(
      're_secret',
      'Stackroost <hello@stackroost.dev>',
      fakeFetch(200, calls),
    );
    await mailer.send(email);

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      authorization: 'Bearer re_secret',
      'idempotency-key': 'outbox:job-1',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      from: 'Stackroost <hello@stackroost.dev>',
      to: ['buyer@example.com'],
      subject: 'Your Stackroost license',
      text: 'key: SRST-AAAA',
    });
  });

  it.each([400, 401, 429, 500, 503])('throws on HTTP %i so the outbox retries', async (status) => {
    await expect(new ResendMailer('re_secret', 'f', fakeFetch(status)).send(email)).rejects.toThrow(
      `resend: HTTP ${String(status)}`,
    );
  });

  it('never leaks the key, recipient or body into errors', async () => {
    const failing = (() =>
      Promise.reject(new TypeError('getaddrinfo ENOTFOUND'))) as unknown as typeof fetch;
    const err: Error = await new ResendMailer('re_secret', 'f', failing).send(email).then(
      () => {
        throw new Error('expected send to fail');
      },
      (e: unknown) => e as Error,
    );
    expect(err.message).toBe('resend: request failed (TypeError)');
    for (const secret of ['re_secret', 'buyer@example.com', 'SRST-AAAA']) {
      expect(err.message).not.toContain(secret);
    }
  });

  it('omits the idempotency header when the caller has no key', async () => {
    const calls: Call[] = [];
    await new ResendMailer('k', 'f', fakeFetch(200, calls)).send({
      to: email.to,
      subject: email.subject,
      text: email.text,
    });
    expect(calls[0]!.init.headers).not.toHaveProperty('idempotency-key');
  });
});
