# kotobaCMS — project status

Where the roadmap stands, what is still open, and how work is done. Read this first when
picking the project up again; update it when a milestone or open point changes.

_Last updated: 2026-12-17 (after M8 was deployed, commit `7ec0a1d`)._

## Milestones ([REQUIREMENT.md](REQUIREMENT.md) §8)

| #   | Milestone                                                                     | Status        | Commit    |
| --- | ----------------------------------------------------------------------------- | ------------- | --------- |
| M0  | Skeleton                                                                      | done, live    | `a0df844` |
| M1  | Accounts (2FA, passkeys)                                                      | done, live    | `9484343` |
| M2  | Sites & preview                                                               | done, live    | `8a895ef` |
| M3  | AI editor                                                                     | done, live    | `bb517f7` |
| M4  | Media & moderation                                                            | done, live    | `b9e2f8d` |
| M5  | Publishing                                                                    | done, live    | `27fa995` |
| M6  | Tokens & admin                                                                | done, live    | `42a960d` |
| M7  | Collaboration & lifecycle (members, forms, reports, backups, deletion)        | done, live    | `edf0e5f` |
| M8  | Custom domains (request/enable, DNS verification, primary address, redirects) | done, live \* | `7ec0a1d` |

\* M8 is tested with simulated DNS only. Acceptance criterion 13 (§9: a real custom domain
verified and served with its own certificate) still needs an end-to-end run with a domain
whose DNS we control.

Beyond the plan, also built: site languages, visitor statistics, design panel, templates,
feature requests, audit-log detail badges, full-width admin pages, a Backup tab
(`<site>-<date>.kotoba.tar.gz`), invitations that respect closed registration, "View live
site" links, and the kotobaCMS │ kotobaSites header.

## Open work

1. **M8 end to end with a real domain** (acceptance criterion 13). Steps: request in the
   editor's Domain tab → superadmin enables it under Admin → Publishing → Custom domains →
   add the domain → create the TXT `_kotobacms.<domain>` and A records → watch the worker
   verify it, the certificate, the switch of primary address and the 301 redirects.
2. **LATER list** (§8, not scheduled):
   - Stripe payments: tokens and custom domains are enabled by hand today; the data model is
     ready for orders and payments (TOK-7).
   - Wildcard DNS + wildcard certificate: `WILDCARD_DNS` exists, Traefik wildcard-cert setup
     does not.
   - German UI (editor and emails; site content is already multilingual).
   - Public Suffix List entry for `BASE_DOMAIN` (§3.5), mostly a submission.
   - Analytics beyond the cookie-free Visitors tab.
   - Static ZIP export of the published site (separate from `.kotoba.tar.gz` backups).

## Decisions still open (§10, owner's call)

- Prices: free monthly allowance, credit pricing, custom-domain price, storage limits.
- Final legal texts in `legal/*.md` (imprint, privacy, terms).
- Retention of prompt texts (form messages: 1 year today).
- `CUSTOM_DOMAIN_CNAME` stays empty until a name such as `sites.<BASE_DOMAIN>` exists in DNS.

## How work is done

- Production: server `jupiter`, checkout `/opt/git/kotobaCMS`, behind the host's Traefik.
  Hosts: `kotobacms.hacking-lab.com` (landing), `app.`, `preview.`, `forms.`, one per site.
- Flow: change → lint, typecheck, tests, `scripts/e2e` on the local stack → commit and push
  to `main` (only when asked) → the owner pulls and rebuilds on jupiter:

  ```bash
  cd /opt/git/kotobaCMS && sudo --preserve-env=SSH_AUTH_SOCK git pull
  cd /opt/git/kotobaCMS && sudo docker compose build && sudo docker compose up -d
  ```

- Node runs only through the Docker wrapper `scripts/pnpm`:
  - lint: `scripts/pnpm lint` · typecheck: `scripts/pnpm -r typecheck`
  - tests (needs the `kotoba-test-pg` container on network `kotoba-test`):
    `KOTOBA_PNPM_DOCKER_ARGS="--network kotoba-test -e TEST_DATABASE_URL=postgres://postgres:test@kotoba-test-pg:5432/kotoba_test" scripts/pnpm exec vitest run`
  - migrations: edit `packages/core/src/db/schema.ts`, then
    `scripts/pnpm --filter @kotoba/core exec drizzle-kit generate --name <name>`
- Local stack: `docker compose --profile dev build -q && docker compose --profile dev up -d`
  (Mailpit for mail; local sites never get real DNS or certificates).
- Browser check: `scripts/e2e` runs the smoke test in `e2e/smoke.mjs` against the local stack
  (see README, "Browser smoke test"); run it before pushing UI or publishing changes.
