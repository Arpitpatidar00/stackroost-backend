import { createTransport } from 'nodemailer';
import type { Email, Mailer } from './mailer';

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  /** For Gmail: an app password (Google Account → Security → App passwords). */
  pass: string;
}

/** The one Nodemailer call we use, so tests can stand in for the SMTP server. */
export interface SmtpTransport {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    text: string;
    messageId?: string;
  }): Promise<unknown>;
}

const TIMEOUT_MS = 10_000;

/**
 * SMTP adapter for the Mailer port (Nodemailer), e.g. a Gmail account with an app password.
 * Only the outbox worker calls it, after commit; a failure throws so the outbox retries with
 * backoff. SMTP has no idempotency key: the outbox job id becomes the Message-ID, so a retry
 * after a crash between "sent" and "marked done" is the same message (mail clients usually
 * show it once). Errors carry no address, body or password.
 */
export class SmtpMailer implements Mailer {
  constructor(
    private readonly transport: SmtpTransport,
    private readonly from: string,
  ) {}

  async send(email: Email): Promise<void> {
    try {
      await this.transport.sendMail({
        from: this.from,
        to: email.to,
        subject: email.subject,
        text: email.text,
        ...(email.idempotencyKey && {
          messageId: `<${email.idempotencyKey.replace(/[^\w.-]/g, '-')}@stackroost.mail>`,
        }),
      });
    } catch (e) {
      const code: { code?: unknown; responseCode?: unknown } =
        typeof e === 'object' && e !== null ? e : {};
      const reason = [code.code, code.responseCode].filter(Boolean).join(' ') || 'unknown';
      throw new Error(`smtp: send failed (${reason})`);
    }
  }
}

/** Nodemailer over implicit TLS (port 465) or STARTTLS (587), with timeouts. */
export function createSmtpMailer(config: SmtpConfig, from: string): SmtpMailer {
  const transport = createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    requireTLS: config.port !== 465,
    auth: { user: config.user, pass: config.pass },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  return new SmtpMailer(transport, from);
}
