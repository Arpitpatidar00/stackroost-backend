import { describe, expect, it } from 'vitest';
import { SmtpMailer, type SmtpTransport } from './smtp.mailer';

const email = {
  to: 'buyer@example.com',
  subject: 'Your Stackroost license',
  text: 'key: SRST-AAAA',
  idempotencyKey: 'outbox:job-1',
};

const recording = (sent: unknown[], fail?: Error): SmtpTransport => ({
  sendMail: (message) => {
    if (fail) return Promise.reject(fail);
    sent.push(message);
    return Promise.resolve({ messageId: 'x' });
  },
});

describe('SmtpMailer', () => {
  it('sends one email from the configured sender, the outbox job as its Message-ID', async () => {
    const sent: unknown[] = [];
    await new SmtpMailer(recording(sent), 'Stackroost <stackroost.app@gmail.com>').send(email);
    expect(sent).toEqual([
      {
        from: 'Stackroost <stackroost.app@gmail.com>',
        to: 'buyer@example.com',
        subject: 'Your Stackroost license',
        text: 'key: SRST-AAAA',
        messageId: '<outbox-job-1@stackroost.mail>',
      },
    ]);
  });

  it('sends without a Message-ID when there is no idempotency key', async () => {
    const sent: Record<string, unknown>[] = [];
    await new SmtpMailer(recording(sent), 'S <a@b.co>').send({
      ...email,
      idempotencyKey: undefined,
    });
    expect(sent[0]).not.toHaveProperty('messageId');
  });

  it('throws (so the outbox retries) with the SMTP code only: no address, body or password', async () => {
    const failure = Object.assign(
      new Error('535 bad credentials for buyer@example.com pw=secret'),
      {
        code: 'EAUTH',
        responseCode: 535,
      },
    );
    const mailer = new SmtpMailer(recording([], failure), 'S <a@b.co>');
    const error = await mailer.send(email).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toBe('smtp: send failed (EAUTH 535)');
    expect(error?.message).not.toMatch(/buyer|secret|SRST/);
  });
});
