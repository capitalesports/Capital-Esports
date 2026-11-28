# Capital Esports

Esports platform for India (Free Fire, BGMI, Valorant): scrims, tournaments, leaderboards and Phone OTP login. Next.js 16 + Prisma 7 + Neon Postgres, hosted on **Cloudflare Workers** via [`@opennextjs/cloudflare`](https://opennext.js.org/cloudflare).

Product rules live in `docs/SPEC.md`; working notes for contributors (and coding agents) in `CLAUDE.md`; full deployment, backup and rollback guide in [`docs/DEPLOY.md`](docs/DEPLOY.md).

## Local development

```bash
npm ci                    # also generates both Prisma clients and the artwork
cp .env.example .env      # fill DATABASE_URL etc. (local Postgres on port 5440)
npx prisma migrate deploy
npm run db:seed
npm run dev               # http://localhost:3100, OTP stub code 123456
```

Checks: `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:e2e`.

## Deploy (Cloudflare Workers)

```bash
npm run deploy
```

`npm run deploy` builds the Worker (`npm run cf:build`) and uploads it with `opennextjs-cloudflare deploy`. It needs `npx wrangler login` (or `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` in CI).

| Command | What it does |
| --- | --- |
| `npm run cf:build` | Production Worker build into `.open-next/`. Local `.env*` files are moved aside during the build so they are never baked into the Worker; public build values come from `cloudflare/build.production.env`. |
| `npm run cf:size` | Gzip bundle size vs the plan limit (3 MiB Workers Free; `WORKER_SIZE_LIMIT_MIB=10` on Paid). |
| `npm run deploy` | Build + deploy to production. |
| `npm run cf:upload` | Build + upload a new version without sending traffic to it (gradual deployments). |
| `node scripts/set-cf-secrets.mjs` | Set runtime secrets with hidden prompts (`wrangler secret put` under the hood). |
| `npm run cf:build -- --profile e2e` then `E2E_TARGET=cloudflare npm run test:e2e` | Playwright suite against the Worker in the local workerd runtime (bindings from `.dev.vars`; see `.dev.vars.example`). |

GitHub: `.github/workflows/deploy.yml` deploys `main` after CI passes once the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` exist. CI also builds the Worker and checks its size.

First-time setup (R2 bucket, secrets, custom domain), Cron Triggers, the Blob → R2 migration and the Vercel rollback are described in [`docs/DEPLOY.md`](docs/DEPLOY.md).
