/**
 * Cloudflare entry point. The backend itself is unchanged: the same Docker
 * image runs in Cloudflare Containers, twice:
 *
 * - ApiContainer  — `node dist/server.js`, API_INSTANCES instances; this
 *   Worker forwards every request to one of them.
 * - JobsContainer — `node dist/worker.js`, exactly one instance (emails,
 *   scheduled downgrades, purges). It never idles out; the cron re-starts it
 *   if it stopped (deploy, crash).
 *
 * The cron also keeps every API instance warm: Paddle wants a webhook answer
 * within 5 s, which a cold container start can miss.
 */
import { Container, getContainer } from '@cloudflare/containers';
import { API_PORT, containerEnv, forwardedHeaders, instanceCount } from './proxy';

interface Env {
  API: DurableObjectNamespace<ApiContainer>;
  JOBS: DurableObjectNamespace<JobsContainer>;
  API_INSTANCES?: string;
  [key: string]: unknown;
}

/** The Durable Object state type the Container base class expects. */
type State = ConstructorParameters<typeof Container>[0];

export class ApiContainer extends Container<Env> {
  override defaultPort = API_PORT;
  override sleepAfter = '30m';
  override pingEndpoint = 'localhost/health/live';

  constructor(ctx: State, env: Env) {
    super(ctx, env);
    this.envVars = containerEnv(env);
  }
}

export class JobsContainer extends Container<Env> {
  override entrypoint = ['node', 'dist/worker.js'];

  constructor(ctx: State, env: Env) {
    super(ctx, env);
    this.envVars = containerEnv(env);
  }

  /** Background work must keep running with no requests: never stop on idle. */
  override async onActivityExpired(): Promise<void> {
    await Promise.resolve();
  }

  /** Called by the cron: start the worker if it isn't running. */
  async ensureRunning(): Promise<string> {
    const state = await this.getState();
    if (state.status === 'running' || state.status === 'healthy') return state.status;
    await this.start();
    return 'started';
  }
}

const apiInstance = (env: Env, index: number) => getContainer(env.API, `api-${String(index)}`);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Same names as the cron warms (api-0 … api-N-1); rate limits live in Postgres, so any instance will do.
    const index = Math.floor(Math.random() * instanceCount(env.API_INSTANCES));
    return apiInstance(env, index).fetch(
      new Request(request, { headers: forwardedHeaders(request.headers) }),
    );
  },

  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const jobs = getContainer(env.JOBS, 'jobs').ensureRunning();
    const warm = Array.from({ length: instanceCount(env.API_INSTANCES) }, (_, i) =>
      apiInstance(env, i).fetch(new Request('https://api.internal/health/live')),
    );
    ctx.waitUntil(Promise.allSettled([jobs, ...warm]));
  },
} satisfies ExportedHandler<Env>;
