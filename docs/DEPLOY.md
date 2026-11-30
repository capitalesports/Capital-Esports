# Deploying

The app is a single Next.js 16 project on **Cloudflare Workers** (via `@opennextjs/cloudflare`) with a managed **PostgreSQL** (Neon). Scheduled work runs on **Cloudflare Cron Triggers**; uploads live in **Cloudflare R2**.

## 1. Database

1. Create a Postgres 15+ database (Supabase: *Project → Settings → Database*; Neon: *Project → Connection details*).
2. Use the **pooled** connection string for `DATABASE_URL` (Supabase "Transaction pooler" on port 6543 with `?pgbouncer=true`, or Neon's `-pooler` host) because every Worker request opens its own short connection.
3. Apply the schema from your machine or CI (never `migrate dev` against production):

   ```bash
   DATABASE_URL="<direct (non-pooled) connection string>" npx prisma migrate deploy
   ```

4. Seed the first admin, the first season and the points tables (idempotent; creates 6 sample matches only if the database has none — delete them afterwards if you don't want them):

   ```bash
   DATABASE_URL="<direct connection string>" ADMIN_PHONE="+91XXXXXXXXXX" npm run db:seed
   ```

Use a **separate database for Preview** deployments so test data never touches production.

## 2. Cloudflare Worker

The site runs on **Cloudflare Workers** through [`@opennextjs/cloudflare`](https://opennext.js.org/cloudflare) (moved from Vercel on 2026-11-28; the Vercel project is kept, disconnected, for a rollback; see section 9).

| File | Role |
| --- | --- |
| `wrangler.jsonc` | Worker name, compatibility date and `nodejs_compat`, static assets, the R2 bucket, Cron Triggers, non-secret vars (`DEPLOY_ENV=production`, `NEXT_PUBLIC_SITE_URL`). |
| `worker.ts` | Entry point: edge cache for logged-out visitors (`lib/edge-cache.ts`), Cron Triggers (`lib/cron-schedule.ts`), hands the Prisma query compiler to the client. |
| `open-next.config.ts` | Adapter settings (no ISR, so no paid cache storage). |
| `cloudflare/build.production.env` | Public `NEXT_PUBLIC_*` values inlined into the browser bundle at build time. Never put a secret here. |
| `scripts/cf-build.mjs` | `npm run cf:build`: moves local `.env*` files aside while building (the adapter would otherwise bake them into the Worker) and restores them. |

### First-time setup

```bash
npx wrangler login                                   # browser: Allow
npx wrangler r2 bucket create capital-esports-uploads
node scripts/set-cf-secrets.mjs                      # hidden prompts, piped to `wrangler secret put`
npm run deploy                                       # build + deploy
```

### Every deploy

```bash
npm run deploy          # = npm run cf:build && opennextjs-cloudflare deploy
npm run cf:size         # optional: gzip size vs the plan limit (3 MiB Free, 10 MiB Paid)
```

From GitHub, `.github/workflows/deploy.yml` deploys `main` after CI passes once the repository has the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets. Alternatively connect the repository in *Workers & Pages → capital-esports → Settings → Builds* with build command `npm run cf:build` and deploy command `npx opennextjs-cloudflare deploy`.

Local check of the real Worker runtime: `npm run cf:build -- --profile e2e`, then `npx wrangler dev` (bindings from `.dev.vars`, see `.dev.vars.example`) or `E2E_TARGET=cloudflare npm run test:e2e`.

### Environment

Runtime secrets are set with `wrangler secret put <NAME>` (or `node scripts/set-cf-secrets.mjs`, which never prints a value). Rotating `SESSION_SECRET` logs everyone out; new VAPID keys break existing push subscriptions, so copy those from the old host.

| Variable | Where | Notes |
| --- | --- | --- |
| `NEXT_PUBLIC_SITE_URL` | `wrangler.jsonc` vars + `cloudflare/build.production.env` | `https://capitalesports.in`. |
| `DEPLOY_ENV` | `wrangler.jsonc` vars | `production`. Marks a hosted deployment: dev stubs (OTP code 123456, fake payments/storage/email) are refused. |
| `NEXT_PUBLIC_FIREBASE_*`, `NEXT_PUBLIC_PHONE_LOGIN`, `NEXT_PUBLIC_SENTRY_DSN` | `cloudflare/build.production.env` | Build time (browser bundle). |
| `DATABASE_URL` | secret | Neon **pooled** URL (`-pooler` host). On Workers each request opens one WebSocket through `@prisma/adapter-neon`. |
| `SESSION_SECRET`, `CRON_SECRET` | secret | Cron Triggers send `CRON_SECRET` as a Bearer token to `/api/cron/*`. |
| `FIREBASE_ADMIN_PROJECT_ID` | `wrangler.jsonc` vars | `capital-esports`. ID tokens are verified with `jose` against Google's public keys, so no service-account key is stored. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | secret | Web Push. |
| `RESEND_API_KEY`, `EMAIL_FROM` | secret | Email. |
| `PAYMENTS_ENABLED`, `RAZORPAY_*`, `CASHFREE_*`, `PAYOUT_TWO_STEP_THRESHOLD_PAISE` | secret | Payments (Cashfree is called over REST; no SDK). |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | secret | Optional result-screenshot reader. |

### Domain

`capitalesports.in` is a Workers **Custom Domain** (Workers → capital-esports → Settings → Domains & Routes), apex plus `www`, with a redirect rule `www` → apex. The zone's DNS lives on Cloudflare; email records (MX/TXT/SPF/DKIM) are untouched.

## 3. Scheduled jobs (Cron Triggers)

Defined in `wrangler.jsonc` → `triggers.crons`, mapped to routes in `lib/cron-schedule.ts` (a unit test keeps them equal). UTC times; IST = UTC + 5:30.

| Schedule (UTC) | IST | Routes |
| --- | --- | --- |
| `*/5 11-17 * * *` | every 5 min, 4:30 PM–11:25 PM | `/api/cron/match-status`, `/api/cron/payment-expiry` |
| `0 3 * * *` | 8:30 AM daily | same, as a daily safety net |
| `30 21 * * *` | 3:00 AM | `/api/cron/reconcile` |
| `35 18 * * *` | 12:05 AM | `/api/cron/season-end` |

Outside match hours page views still run the throttled status catch-up (DECISIONS M27). The window keeps the Neon free plan's compute in budget (DECISIONS M77); the old GitHub keep-alive workflow is now manual-only. Workers Free allows 5 Cron Triggers per account.

## 4. File storage (Cloudflare R2)

Uploads (avatars, result screenshots, payment QR codes and proofs) go to the R2 bucket `capital-esports-uploads` (binding `UPLOADS`) and are served by `/api/files/<key>` from the site's own origin, cached for a year (keys contain a random UUID and are never overwritten). Files are validated by magic bytes and size on upload and served with `nosniff` and a sandboxing CSP.

**Moving existing files from Vercel Blob** (one time):

```bash
BLOB_READ_WRITE_TOKEN=<token> node scripts/migrate-blob-to-r2.mjs copy        # re-runnable
DATABASE_URL=<direct Neon URL> node scripts/migrate-blob-to-r2.mjs rewrite     # dry run
DATABASE_URL=<direct Neon URL> node scripts/migrate-blob-to-r2.mjs rewrite --apply
```

Run the rewrite once the Worker serves the domain. Old Blob URLs keep working until the Blob store is deleted.

## 5. Webhooks

| Provider | URL | Events |
| --- | --- | --- |
| Cashfree PG | `https://<domain>/api/webhooks/cashfree` | Payment success / failed / user dropped, refund status |
| Cashfree Payouts (v2) | `https://<domain>/api/webhooks/cashfree-payouts` | Transfer events |
| Razorpay | `https://<domain>/api/webhooks/razorpay` | payment.captured, payment.authorized, order.paid, refund.* |

Cashfree hooks verify `x-webhook-signature` (HMAC-SHA256 of timestamp + raw body), Razorpay hooks `x-razorpay-signature`; all are idempotent. Webhooks are never edge-cached.

## 6. Monitoring

- **Sentry**: set the DSN (and auth token for readable stack traces). Cookies, headers, bodies, query strings and user info are not sent.
- **Uptime**: add checks (e.g. Better Stack, UptimeRobot) on `https://<domain>/` (expect 200) and `https://<domain>/api/health` (200 when the app and database are up, 503 otherwise), every 1–5 minutes.

## 7. Backups and restore

**Automated backups**: Supabase Pro keeps daily backups (7 days; enable Point-in-Time Recovery for more); Neon keeps history for the plan's retention window. Turn them on and note the retention.

**Own daily export** (belt and braces), e.g. from a scheduled GitHub Action or any machine:

```bash
pg_dump "<direct connection string>" -Fc -f esports-$(date +%F).dump
```

Store the file somewhere other than the database provider.

**Restore procedure** (tested on 2026-09-27 against a copy of the local database: all row counts matched and `prisma migrate status` reported the schema up to date):

```bash
# 1. Create an empty database (never restore over production directly)
createdb -h <host> -U <user> esports_restore
# 2. Restore the dump
pg_restore -h <host> -U <user> -d esports_restore --no-owner --no-privileges esports-YYYY-MM-DD.dump
# 3. Check it
DATABASE_URL="postgresql://<user>:<pw>@<host>/esports_restore" npx prisma migrate status
psql "postgresql://<user>:<pw>@<host>/esports_restore" -c 'select count(*) from "User"; select count(*) from "Match";'
# 4. Point DATABASE_URL (`wrangler secret put DATABASE_URL`) at the restored database, run the smoke checks below
```

Repeat a restore drill at least once per quarter.

## 8. Smoke checks after each production deploy

1. `GET /api/health` → `{"ok":true,"db":"ok"}`.
2. Log in with a real phone number; open `/dashboard`.
3. Open a scrim page; check times are in IST.
4. As admin, open `/admin/matches`.
5. `curl -sI https://capitalesports.in/` twice while logged out: the second response has `x-edge-cache: HIT` (or `STALE` / `HIT-R2` / `STALE-R2`: served from a copy while it refreshes, DECISIONS M79).
6. `npx wrangler tail --format json` while opening pages: no `exceededCpu` outcomes (Error 1102). Cached pages, `/api/me` without a cookie and logout should show 0–2 ms of `cpuTime`.
7. Password logins re-hash legacy scrypt passwords to PBKDF2 on success; `npx tsx scripts/password-hash-report.ts` (with the production `DATABASE_URL`) shows how many legacy hashes remain.
8. Check Sentry receives a test event (only when `NEXT_PUBLIC_SENTRY_DSN` is set).

Test a risky Worker change on a sliver of traffic first: `npx wrangler versions upload`, then `npx wrangler versions deploy <current>@99% <new>@1%`, and send your own requests to the new version with the header `Cloudflare-Workers-Version-Overrides: capital-esports="<new version id>"`. Roll back with `npx wrangler rollback <version id>` (version ids: `npx wrangler deployments list`); the git tag `pre-free-plan-cpu-fix` marks the code before M79 and `pre-m80-worker-lanes` the code before M80 (Worker version 387a69a7). Note: CI does not deploy yet (it fails at `npm ci` and the gitleaks scan); production is deployed with `npm run deploy` or the versions commands above.

## 9. Rollback to Vercel

The Vercel project `capital-esports` is kept (Git auto-deploy disconnected) and the tag `pre-cloudflare` marks the last Vercel code.

1. In Cloudflare DNS, remove the Worker custom domains and restore the Vercel records: apex `A 76.76.21.21`, `www CNAME cname.vercel-dns.com` (DNS only, grey cloud).
2. In Vercel, redeploy the `pre-cloudflare` commit (or the last production deployment). Files uploaded to R2 after the move are not on Vercel Blob; run the migration script's `rewrite` in reverse only if needed.
3. Uploaded file URLs rewritten to `/api/files/…` need the Worker: before switching back, either keep the Worker on a subdomain or restore the old Blob URLs from a database backup taken before the rewrite.
