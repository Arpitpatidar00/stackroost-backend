import { createRequire } from 'node:module';
import type { pino as Pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { serializeError } from './logger';

const refused = () => {
  const err = new Error('sign-in failed');
  err.cause = new Error('google token exchange failed: 401 invalid_client');
  return err;
};

describe('serializeError', () => {
  it('keeps the message, code and cause', () => {
    const err = Object.assign(refused(), { code: 'UNAUTHENTICATED' });
    expect(serializeError(err)).toMatchObject({
      type: 'Error',
      message: 'sign-in failed',
      code: 'UNAUTHENTICATED',
      cause: { message: 'google token exchange failed: 401 invalid_client' },
    });
  });

  it('stops on errors that cause each other', () => {
    const a = new Error('a');
    a.cause = new Error('b', { cause: a });
    expect(() => JSON.stringify(serializeError(a))).not.toThrow();
  });

  it('leaves values that are not errors alone', () => {
    expect(serializeError('plain')).toBe('plain');
  });

  it("reaches the log in pino's Workers build too", () => {
    const { pino } = createRequire(import.meta.url)('pino/browser') as { pino: typeof Pino };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    pino({ serializers: { err: serializeError }, browser: { serialize: true } }).warn(
      { err: refused() },
      'google sign-in failed',
    );
    expect(JSON.stringify(warn.mock.calls)).toContain('401 invalid_client');
    warn.mockRestore();
  });
});
