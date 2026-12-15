import { pino, type Logger } from 'pino';

export type { Logger };

interface ErrorLog {
  type: string;
  message: string;
  code?: unknown;
  stack?: string;
  cause?: ErrorLog;
}

/**
 * An error as plain data, with the errors that caused it. pino's own `err` serializer is missing
 * from the build Cloudflare Workers get (pino/browser), where errors would log as `{}`.
 */
export function serializeError(err: unknown, depth = 0): unknown {
  if (!(err instanceof Error)) return err;
  const { code } = err as { code?: unknown };
  const out: ErrorLog = { type: err.name, message: err.message };
  if (code !== undefined) out.code = code;
  if (err.stack) out.stack = err.stack;
  if (err.cause instanceof Error && depth < 4) {
    out.cause = serializeError(err.cause, depth + 1) as ErrorLog;
  }
  return out;
}

/** Structured JSON logs. Secrets and PII-bearing headers are redacted at source. */
export function createLogger(level: string, pretty: boolean): Logger {
  return pino({
    level,
    serializers: { err: serializeError },
    browser: { serialize: true },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["paddle-signature"]',
        '*.licenseKey',
        '*.token',
        '*.email',
      ],
      censor: '[redacted]',
    },
    ...(pretty ? { transport: { target: 'pino-pretty', options: { singleLine: true } } } : {}),
  });
}
