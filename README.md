# kotobaCMS

A multi-tenant website builder you operate by prompting an AI: the site preview on the left, the
prompt panel on the right. See [REQUIREMENT.md](REQUIREMENT.md) for the full specification.

**Status:** milestones M0–M8 of [REQUIREMENT.md](REQUIREMENT.md) §8 are built: accounts with 2FA and
passkeys, sites from four profiles, the AI editor with history, media library with image
moderation, banned words, publishing with approval, a DNS queue, certificates and showcase tiles,
token allowances and the admin console (M6), members, contact forms, reports, backups and
deletion (M7), and custom domains (M8). Payments, wildcard DNS and the other LATER items follow.

To run it on a public server, follow [deploy/README.md](deploy/README.md).

## Layout

| Path               | What                                                              |
| ------------------ | ----------------------------------------------------------------- |
| `apps/app`         | Fastify: landing page, editor SPA host, API, superadmin setup     |
| `apps/editor`      | React + Vite editor (split view)                                  |
| `apps/site-server` | Serves published sites and sandboxed draft previews               |
| `apps/worker`      | Background jobs (pg-boss)                                         |
| `packages/core`    | Config, database schema and migrations, auth helpers, bootstrap   |
| `packages/shared`  | Host classification, i18n strings                                 |
| `scripts/pnpm`     | Runs pnpm inside a Node 22 container (no Node needed on the host) |

## Run it behind Traefik

Requirements: the existing Traefik container on the `transit` network with the `myresolver`
Let's Encrypt resolver, and DNS A/AAAA records pointing to this host for:

```
kotobacms.hacking-lab.com
app.kotobacms.hacking-lab.com
preview.kotobacms.hacking-lab.com
forms.kotobacms.hacking-lab.com
```

```bash
cp .env.example .env   # fill in BASE_DOMAIN, POSTGRES_PASSWORD, secrets, superadmin
docker compose up -d --build
docker compose logs app | grep -A1 'Superadmin setup link'
```

Open the setup link to set the superadmin password. It is single-use and valid for 24 hours; while
no password is set, every restart of `app` prints a fresh link and revokes the old one.

Local mail capture: set `SMTP_HOST=mailpit` and `SMTP_PORT=1025` in `.env`, then
`docker compose --profile dev up -d` (Mailpit UI on http://127.0.0.1:8026). Without `SMTP_HOST`,
emails (including verification and reset links) are written to the `app` log instead.

Passkeys are bound to `app.<BASE_DOMAIN>`, so they only work on that exact host over HTTPS.

## Develop

All tooling runs in Docker through `scripts/pnpm`, so the host needs only Docker:

```bash
scripts/pnpm install
scripts/pnpm lint
scripts/pnpm typecheck
scripts/pnpm test
scripts/pnpm build
```

Database integration tests run when `TEST_DATABASE_URL` points to a **disposable** Postgres (they
drop and recreate the `public` schema):

```bash
docker network create kotoba-test
docker run -d --name kotoba-test-pg --network kotoba-test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=kotoba_test postgres:16
KOTOBA_PNPM_DOCKER_ARGS="--network kotoba-test -e TEST_DATABASE_URL=postgres://postgres:test@kotoba-test-pg:5432/kotoba_test" scripts/pnpm test
```

After changing `packages/core/src/db/schema.ts`, generate a migration with `scripts/pnpm db:generate`
and commit the files under `packages/core/drizzle/`.
