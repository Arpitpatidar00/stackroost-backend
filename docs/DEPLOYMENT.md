# Deployment — Cloudflare (staging + production)

## Shape

```
https://api.stackroost.dev ──► Worker `stackroost-api` (cloudflare/worker.ts)
                                 ├─► ApiContainer  × API_INSTANCES   node dist/server.js  (same Docker image)
                                 └─► JobsContainer × 1               node dist/worker.js  (emails, downgrades, purges)
                                          │
                                          └──► Neon Postgres (outside Cloudflare)
```

- The backend code is unchanged: `wrangler deploy` builds the existing `Dockerfile` and runs it in
  Cloudflare Containers. The Worker only forwards requests.
- **Client IP:** the Worker replaces `X-Forwarded-For` with `CF-Connecting-IP`, and the container runs
  with `TRUST_PROXY_HOPS=1`. Rate limits and the Paddle webhook IP allowlist depend on this
  (`cloudflare/proxy.ts`, tested in `test/cloudflare.proxy.test.ts`).
- **Cron, every 5 min:** re-starts the jobs container if it stopped, and keeps the API instances
  warm, because Paddle wants a webhook answer within 5 s.

|               | staging                      | production                                 |
| ------------- | ---------------------------- | ------------------------------------------ |
| Branch        | `staging`                    | `main`                                     |
| API           | `api-staging.stackroost.dev` | `api.stackroost.dev`                       |
| Website       | `staging.stackroost.dev`     | `stackroost.dev`, `www.stackroost.dev`     |
| Paddle        | sandbox                      | live                                       |
| Database      | Neon branch `staging`        | Neon branch `main`                         |
| API instances | 1 × basic                    | 2 × standard-1 (rolled out 50 % at a time) |

## Pipeline (`.github/workflows/deploy.yml`)

1. A pull request runs CI: typecheck, lint, format, unit tests, integration tests on Postgres, build,
   Worker typecheck, and a dependency audit.
2. A push to `staging` or `main` runs CI, then **migrate** (`prisma migrate deploy`), then **deploy**
   (Worker + image + secrets as one version), then a **smoke test** of `/health/ready`, `/v1/plans`
   and `/v1/app/version-policy`.
3. Production runs in the GitHub `production` environment. Give it required reviewers so a merge to
   `main` waits for an approval.

Promote by merging `staging` → `main`. Hotfix: branch from `main`, PR into `main`, then merge `main`
back into `staging`.

## One-time setup

### Cloudflare

1. Workers **Paid** plan (Containers need it). `stackroost.dev` is already a zone in the account.
2. API token (My Profile → API Tokens): start from the **Edit Cloudflare Workers** template, add
   **Account → Containers: Edit**, and limit it to this account and the `stackroost.dev` zone. If
   the first deploy fails to attach a custom domain, also add **Zone → DNS: Edit**.
3. In both GitHub repos (backend and website) → Settings → Secrets → Actions, add repository
   secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

### Neon

One project with two branches, `main` (production) and `staging`. For each branch, copy the
**direct** connection string (not the `-pooler` host): it's used for both migrations and the API's
own connection pool.

### GitHub environments (backend repo → Settings → Environments)

Create `staging` and `production`. Production: required reviewers, and deployment branches = `main`.
Add these **environment secrets** to each, with values for that environment:

| Secret                                                           | Notes                                                                                                                              |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                   | Neon direct URL for that branch, `?sslmode=require`                                                                                |
| `SESSION_SECRET`                                                 | `openssl rand -base64 48`; different per environment                                                                               |
| `ADMIN_EMAILS`                                                   | Bootstrap admins (comma-separated)                                                                                                 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                       | Redirect URI `https://<api host>/v1/auth/google/callback`                                                                          |
| `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_CLIENT_TOKEN` | Sandbox for staging, live for production; webhook destination `https://<api host>/v1/webhooks/paddle`                              |
| `LICENSE_SIGNING_PRIVATE_KEY`, `LICENSE_SIGNING_PUBLIC_KEY`      | `npm run keys:generate`. **A separate pair per environment.** The production public key must match `RELEASE_PUBLIC_KEY` in the app |
| `LICENSE_SIGNING_KEY_ID`                                         | Optional, default `k1`                                                                                                             |
| `RESEND_API_KEY`                                                 | Required (licence keys are emailed)                                                                                                |

Optional environment **variables**: `CORS_EXTRA_ORIGINS`, `LICENSE_MAX_DEVICES`. Public values
(URLs, Paddle environment, instance counts) are in `wrangler.jsonc`.

A deploy with a missing secret fails before anything changes (`scripts/cloudflare-secrets.ts`).

## Operating

- **Logs:** Cloudflare dashboard → Workers → `stackroost-api[-staging]` → Logs (container stdout
  included), or `npx wrangler tail --env production`.
- **Rollback:** revert the commit on the branch, and the pipeline redeploys the previous code.
  Migrations are forward-only, so write additive ones.
- **Manual deploy (emergency):** `CLOUDFLARE_API_TOKEN=… npx wrangler deploy --env staging`. This
  needs Docker running locally, and secrets already uploaded by an earlier CI run.

## Known limitations / follow-ups

- Containers use Cloudflare's **default** scheduling policy, which is deprecated in favour of
  `durable_object` (in beta). `@cloudflare/containers` (0.3.x) doesn't support the new policy yet,
  and moving later means a new container application under a different class name. Revisit when the
  helper supports it.
- The first request after a container sleeps pays a cold start (seconds). The cron keeps every
  instance warm, and `sleepAfter` is 30 min.
- The pipeline has not run yet. The first push to `staging` is its first real test.
