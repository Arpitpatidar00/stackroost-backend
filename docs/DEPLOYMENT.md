# Deployment — Cloudflare Workers, free plan (staging + production)

## Shape

```
browser ──► https://stackroost-web.<sub>.workers.dev        (website Worker: static pages)
              └─ /api/* ──service binding──►┐
desktop app, Paddle webhooks ──────────────►  Worker `stackroost-api` (cloudflare/worker.ts)
                                              Express app (src/app.ts) on workerd's node:http
                                              cron every minute: emails, downgrades, purges
                                                 │
                                                 └──► Hyperdrive ──► Supabase Postgres
```

- **The backend code is unchanged.** `cloudflare/worker.ts` runs the same Express app inside the
  Worker (`httpServerHandler`, `nodejs_compat`). The Docker image (`src/server.ts` +
  `src/jobs/worker.ts`) still runs the backend anywhere else.
- **Database:** each request (and each cron run) gets its own Prisma client, because a Worker
  can't share sockets between requests. Services reach it through `scopedPrisma`. The Worker
  builds the Prisma client with `runtime = "cloudflare"` (the `workerClient` generator; swapped in
  by `cloudflare/tsconfig.json` paths). Connections go through **Hyperdrive**: it holds the TLS
  connection to Supabase, which a Worker can't verify itself, and pools it. Hyperdrive's query
  cache is **off**, because sessions and licences must read fresh.
- **Background jobs:** a cron runs every minute (`dueJobs` in `cloudflare/proxy.ts`): emails every
  minute, downgrades every 5, rate-limit purge every 10, session purge hourly. Every write request
  also runs the outbox right after its response, so sign-in links go out immediately.
- **Client IP:** the Worker replaces `X-Forwarded-For` with `CF-Connecting-IP`, and Express trusts
  exactly one hop. Rate limits and the Paddle webhook IP allowlist depend on this.
- **Website and API on one origin:** on `*.workers.dev` every subdomain is a separate site, so the
  API's `SameSite=Lax` session cookie only works if the browser sees the website's own origin. The
  website forwards `/api/*` to the API (stackroost-web `worker/index.ts`; production runs it as a
  Pages Function with an `API` service binding). That is why
  `API_URL` (used for the Google callback) is the website's URL + `/api`. The desktop app and Paddle
  call the API Worker's own URL.

|            | staging                                    | production                         |
| ---------- | ------------------------------------------ | ---------------------------------- |
| Branch     | `staging`                                  | `main`                             |
| API Worker | `stackroost-api-staging.<sub>.workers.dev` | `stackroost-api.<sub>.workers.dev` |
| Website    | `stackroost-web-staging.<sub>.workers.dev` | `stackroost.dpdns.org` (Pages)     |
| Paddle     | sandbox                                    | live                               |
| Database   | Supabase project for staging               | Supabase project for production    |

`<sub>` is the account's workers.dev subdomain. With a domain on Cloudflare, add `routes` with
`custom_domain: true` in both `wrangler.jsonc` files (free on the Workers free plan) and update the
URLs.

## Free-plan limits that matter

- 100,000 Worker requests a day (website pages are static assets and don't count), with 10 ms of
  CPU per request. Database waits don't count toward the CPU limit.
- Hyperdrive: 100,000 database queries a day.
- 5 cron triggers per account (this uses 2).
- Supabase free projects pause after a week without traffic, so staging may need a wake-up in the
  Supabase dashboard.
- Email goes through Gmail (SMTP, an app password): about 500 a day, sent as that Gmail address.
  Connections are made by host name: on Workers, TLS fails on a socket opened to an IP address
  (only once deployed; `wrangler dev` accepts it). Without SMTP secrets Resend is used: 100 a day on
  the free plan, and without a verified domain it only delivers to your own address.

## Pipeline (`.github/workflows/deploy.yml`)

1. A pull request runs CI: typecheck (Node build and Worker build), lint, format, unit tests,
   integration tests on Postgres, build, and a dependency audit.
2. A push to `staging` or `main` runs CI, then **migrate** (`prisma migrate deploy`) and
   seed the plans (Pro, Max; only when missing), then **deploy** (Worker + secrets as one version), then a **smoke test** of `/health/ready`,
   `/v1/plans` and `/v1/app/version-policy`.
3. Production runs in the GitHub `production` environment. Give it required reviewers so a merge to
   `main` waits for an approval.

Deploy the backend before the website: the website's service binding needs the API Worker to
exist. Promote by merging `staging` → `main`.

## One-time setup

### Cloudflare (free)

1. API token (My Profile → API Tokens → Create Token): the **Edit Cloudflare Workers** template,
   plus **Account → Hyperdrive: Edit**.
2. Hyperdrive config per environment, from Supabase's **session pooler** URL (port 5432), cache
   off:
   `npx wrangler hyperdrive create stackroost-staging --connection-string="postgresql://…:5432/postgres" --caching-disabled`.
   Put the returned ids in `wrangler.jsonc` (`hyperdrive[].id`).
3. In both GitHub repos (backend and website) → Settings → Secrets → Actions, add repository
   secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

### Supabase

One project per environment. Use **Connect → Session pooler** (IPv4). GitHub runners have no IPv6,
and the direct `db.<ref>.supabase.co` host is IPv6-only.

### GitHub environments (backend repo → Settings → Environments)

Create `staging` and `production`. Production: required reviewers, and deployment branches = `main`.
Add these **environment secrets** to each, with values for that environment:

| Secret                                                           | Notes                                                                                                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                   | Session pooler URL, `?sslmode=require`. Used for migrations only (the Worker uses Hyperdrive)                                         |
| `SESSION_SECRET`                                                 | `openssl rand -base64 48`; different per environment                                                                                  |
| `ADMIN_EMAILS`                                                   | Bootstrap admins (comma-separated)                                                                                                    |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                       | Redirect URI `<website>/api/v1/auth/google/callback`                                                                                  |
| `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_CLIENT_TOKEN` | Optional with `FREE_ACCESS_PLAN`. Sandbox for staging, live for production; webhook destination `<API Worker URL>/v1/webhooks/paddle` |
| `LICENSE_SIGNING_PRIVATE_KEY`, `LICENSE_SIGNING_PUBLIC_KEY`      | `npm run keys:generate`. **A separate pair per environment.** The production public key must match `RELEASE_PUBLIC_KEY` in the app    |
| `LICENSE_SIGNING_KEY_ID`                                         | Optional, default `k1`                                                                                                                |
| `RESEND_API_KEY`                                                 | This or SMTP is required (licence keys are emailed)                                                                                   |
| `SMTP_USER`, `SMTP_PASS`                                         | Gmail address and app password; used instead of Resend when set                                                                       |

Optional environment **variables**: `CORS_EXTRA_ORIGINS`, `LICENSE_MAX_DEVICES`. Public values
(URLs, Paddle environment, sender) are in `wrangler.jsonc`.

A deploy with a missing secret fails before anything changes (`scripts/cloudflare-secrets.ts`).

## Free launch

`FREE_ACCESS_PLAN` in `wrangler.jsonc` (production: `max`) gives every account that plan without
Paddle. The first sign-in issues the licence and emails the key. To start selling: add the three
Paddle secrets, remove the variable and deploy. Free accounts then lose access as their app tokens
expire (at most `LICENSE_TOKEN_TTL_DAYS`).

## Running the Worker locally

```bash
npx prisma generate                     # both clients
npx wrangler dev --env-file <file>      # file: DATABASE_URL (a local Postgres) + the secrets above
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"   # run the cron once
```

To try the website against it, run `npx wrangler dev --port 3000` in stackroost-web. The service
binding connects to this session.

## Operating

- **Logs:** Cloudflare dashboard → Workers → `stackroost-api[-staging]` → Logs, or
  `npx wrangler tail --env production`.
- **Rollback:** `npx wrangler rollback --env production` (instant), or revert the commit and let the
  pipeline redeploy. Migrations are forward-only, so write additive ones.
