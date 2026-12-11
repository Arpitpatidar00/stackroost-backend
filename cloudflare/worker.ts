/**
 * Cloudflare Workers entry (free plan: no containers). The Express app runs
 * inside the Worker through workerd's node:http bridge (`httpServerHandler`),
 * unchanged; the Docker image (src/server.ts + src/jobs/worker.ts) stays the
 * way to run it anywhere else.
 *
 * Two Workers rules shape this file:
 * - I/O objects (database sockets) can't be shared between requests, so every
 *   request — and every cron run — gets its own Prisma client. The services
 *   are built once and reach that client through `scopedPrisma`.
 * - There is no long-running process, so the job worker's loop becomes a cron
 *   (every minute, see dueJobs) plus an outbox run after every write, which
 *   sends sign-in emails right away instead of on the next minute.
 *
 * `@/generated/prisma/client` resolves to the Workers build of the client here
 * (cloudflare/tsconfig.json paths, which wrangler bundles with).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { httpServerHandler } from 'cloudflare:node';
import express from 'express';
import { createApp } from '@/app';
import { loadEnv, type Env } from '@/config/env';
import { buildContainer, createInfrastructure, type Container } from '@/container';
import { createPrisma } from '@/db/prisma';
import type { PrismaClient } from '@/generated/prisma/client';
import { OutboxWorker } from '@/jobs/outbox.worker';
import { purgeRateLimitBuckets } from '@/middleware/rateLimit.store';
import { API_PORT, dueJobs, forwardedHeaders, workerEnv, type JobName } from './proxy';

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}
interface ScheduledController {
  scheduledTime: number;
}
type Bindings = Record<string, unknown>;

const scope = new AsyncLocalStorage<PrismaClient>();

/** The PrismaClient the services hold: forwards every call to the current scope's client. */
const scopedPrisma = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = scope.getStore();
    if (!client) throw new Error('database used outside a request or job scope');
    const value: unknown = Reflect.get(client, prop, client);
    return typeof value === 'function'
      ? (value as (...args: unknown[]) => unknown).bind(client)
      : value;
  },
});

interface Booted {
  env: Env;
  c: Container;
}
let booted: Booted | null = null;

/** Builds the app once per isolate, from the first request's bindings. */
function boot(bindings: Bindings): Booted {
  if (booted) return booted;
  const env = loadEnv(workerEnv(bindings));
  const c = buildContainer(env, createInfrastructure(env, scopedPrisma));
  const server = express();
  server.disable('x-powered-by');
  server.use((_req, res, next) => {
    const client = createPrisma(env.DATABASE_URL);
    res.on('close', () => void client.$disconnect());
    scope.run(client, next);
  });
  server.use(createApp(c));
  server.listen(API_PORT);
  booted = { env, c };
  return booted;
}

/** Runs background jobs in their own database scope; a failing job never stops the others. */
async function runJobs({ env, c }: Booted, jobs: readonly JobName[]): Promise<void> {
  const client = createPrisma(env.DATABASE_URL);
  const { infra, services } = c;
  const outbox = new OutboxWorker(infra.uow, infra.mailer, infra.clock, infra.log);
  const run: Record<JobName, () => Promise<unknown>> = {
    outbox: () => outbox.runOnce(),
    downgrades: () => services.subscriptions.applyDueDowngrades(),
    sessions: () => services.auth.purgeExpiredSessions(),
    rateLimits: () => purgeRateLimitBuckets(scopedPrisma),
  };
  try {
    await scope.run(client, async () => {
      for (const job of jobs) {
        try {
          const result = await run[job]();
          if (result) infra.log.info({ job, result }, 'job ran');
        } catch (err) {
          infra.log.error({ err, job }, 'job failed');
        }
      }
    });
  } finally {
    await client.$disconnect();
  }
}

const READ_ONLY = new Set(['GET', 'HEAD', 'OPTIONS']);
const handler = httpServerHandler({ port: API_PORT });

export default {
  async fetch(request: Request, bindings: Bindings, ctx: ExecutionContext): Promise<Response> {
    const app = boot(bindings);
    const forwarded = new Request(request, { headers: forwardedHeaders(request.headers) });
    const response = await handler.fetch(forwarded, bindings, ctx);
    // A write may have queued an email (sign-in link, licence key): send it now.
    if (!READ_ONLY.has(request.method)) ctx.waitUntil(runJobs(app, ['outbox']));
    return response;
  },

  scheduled(controller: ScheduledController, bindings: Bindings, ctx: ExecutionContext): void {
    ctx.waitUntil(runJobs(boot(bindings), dueJobs(new Date(controller.scheduledTime))));
  },
};
