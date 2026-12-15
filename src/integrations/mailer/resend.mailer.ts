import type { Email, Mailer } from './mailer';

type Fetch = typeof fetch;

const ENDPOINT = 'https://api.resend.com/emails';
const TIMEOUT_MS = 10_000;

/**
 * Resend (https://resend.com) adapter for the Mailer port. Only the outbox
 * worker calls it, after commit. Any non-2xx throws so the outbox retries with
 * backoff; `idempotencyKey` (the outbox job id) makes a retry after a crash
 * between "sent" and "marked done" a no-op at Resend instead of a second email.
 * Errors carry the status only: never the body, recipient or API key.
 */
export class ResendMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  async send(email: Email): Promise<void> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      'content-type': 'application/json',
    };
    if (email.idempotencyKey) headers['idempotency-key'] = email.idempotencyKey;

    // Called unbound: Workers' fetch throws "Illegal invocation" when `this` is another object.
    const fetchImpl = this.fetchImpl;
    let res: Response;
    try {
      res = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from: this.from,
          to: [email.to],
          subject: email.subject,
          text: email.text,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      const reason = e instanceof Error ? e.name : 'unknown';
      throw new Error(`resend: request failed (${reason})`);
    }
    if (!res.ok) {
      throw new Error(`resend: HTTP ${String(res.status)}`);
    }
  }
}
