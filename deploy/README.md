# Deploying kotobaCMS on a server

This guide puts a first release on a public server that already runs Traefik v3
and whose DNS you control. It matches the code at milestone M8 (custom domains).

## Before you start: what is not there yet

- **No online payment.** Every site gets `FREE_TOKENS_PER_MONTH` (default 500,000) AI
  tokens per month; superadmins add extra tokens by hand in the admin console (Sites &
  tokens). Set `AI_GLOBAL_MONTHLY_TOKEN_CAP` to protect your AI budget. Custom domains are
  enabled by hand too, once the owner has paid.
- **No wildcard DNS yet:** each platform hostname needs its own record (see below).
- **Legal pages are templates.** Fill in `legal/*.md` (see [legal/README.md](../legal/README.md))
  before the landing page is public.

## 1. Server requirements

- Docker Engine with the Compose plugin, `git`.
- Traefik v3 running in Docker with:
  - an external Docker network that Traefik uses for its backends (default name `transit`);
  - the **Docker provider** named `docker` (the default), `exposedByDefault: false` is fine;
  - the **file provider** watching a directory (`providers.file.directory`, `watch: true`).
    The kotobaCMS worker writes `kotobacms-sites.yml` there, one router per live site hostname;
  - an HTTPS entrypoint (default `websecure`) and a Let's Encrypt resolver using the
    **HTTP-01** challenge (default name `myresolver`), with port 80 reachable from the internet.
- Outbound internet access for containers (AI provider, SMTP, DNS lookups, certificate checks).
- About 2 GB of RAM free (the worker starts Chromium for site thumbnails) and disk for site data.

The image is built on the server, so its CPU architecture does not matter.

## 2. DNS

Create A (and, if the server has IPv6, AAAA) records pointing to the server for:

```
BASE_DOMAIN
app.BASE_DOMAIN
preview.BASE_DOMAIN
forms.BASE_DOMAIN
```

Do **not** create a wildcard record. Each published site gets its own record later: the
admin console's **Publishing → DNS queue** shows the exact record to add, and the worker
activates the hostname once it resolves to `PUBLIC_IPV4` / `PUBLIC_IPV6`.

Let's Encrypt allows 50 certificates per registered domain per week; the admin console shows how
many were issued in the last 7 days.

**Custom domains** (paid add-on) are set up by the site owners at their own DNS provider: a
TXT record `_kotobacms.<domain>` proves ownership and A/AAAA records point to `PUBLIC_IPV4` /
`PUBLIC_IPV6`. Owners request the add-on in the editor's **Domain** tab; you enable it under
**Admin → Publishing → Custom domains**. The worker verifies new domains for up to 7 days,
the domain becomes the site's primary address once its certificate is valid, and every other
hostname of the site forwards to it. Active domains are re-checked every 6 hours; one that no
longer points here is switched off and the owners are emailed. If you set
`CUSTOM_DOMAIN_CNAME` (a name with A/AAAA records to the server, e.g. `sites.BASE_DOMAIN`),
owners may use a CNAME for `www.` domains instead.

## 3. Get the code and configure it

```bash
git clone git@github.com:ibuetler/kotobaCMS.git
cd kotobaCMS
cp .env.example .env
chmod 600 .env
```

Edit `.env`. The values that matter for a public release:

| Setting                                                             | Value                                                                                               |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `BASE_DOMAIN`                                                       | your domain, lower case                                                                             |
| `PUBLIC_IPV4` / `PUBLIC_IPV6`                                       | the server's public addresses (DNS verification compares against them)                              |
| `TRAEFIK_NETWORK`, `TRAEFIK_ENTRYPOINT`, `TRAEFIK_CERT_RESOLVER`    | the names from your Traefik setup                                                                   |
| `TRAEFIK_DYNAMIC_DIR`                                               | **host path** of Traefik's file-provider directory                                                  |
| `WILDCARD_DNS`                                                      | `false`                                                                                             |
| `CUSTOM_DOMAIN_CNAME`                                               | optional: a name resolving to the public IPs that `www.` custom domains may CNAME to                |
| `POSTGRES_PASSWORD`                                                 | `openssl rand -hex 24`                                                                              |
| `SESSION_SECRET`, `PREVIEW_TOKEN_SECRET`                            | `openssl rand -hex 32` each, different                                                              |
| `DATA_ENCRYPTION_KEY`                                               | `openssl rand -hex 32` (back it up: it encrypts 2FA secrets)                                        |
| `REGISTRATION`                                                      | `closed`                                                                                            |
| `REGISTRATION_ALLOWLIST`                                            | e.g. `alice@example.com,@yourcompany.ch`                                                            |
| `SUPERADMIN_USERNAME`, `SUPERADMIN_EMAIL`                           | your admin account                                                                                  |
| `AI_PROVIDER`                                                       | `openai` (or `anthropic`)                                                                           |
| `AI_MODEL`                                                          | for `openai` required: a model with tool calling, image input and JSON-schema structured outputs    |
| `AI_VISION_MODEL`                                                   | optional, for image moderation; defaults to `AI_MODEL`                                              |
| `AI_API_KEY`                                                        | the provider's API key; set a monthly budget limit in the provider's console too                    |
| `AI_PROMPTS_PER_HOUR`                                               | lower it for a first release, e.g. `20`                                                             |
| `AI_WEB_FETCH`, `AI_WEB_FETCHES_PER_HOUR`                           | the AI may read public pages a member links in a prompt (`true`, 30 per hour); `false` turns it off |
| `DEEPL_API_KEY`                                                     | optional: DeepL key for adding languages without AI tokens (Free keys end in `:fx`)                 |
| `DEEPL_MONTHLY_CHARACTERS`                                          | DeepL characters per month for all sites, default `500000` (admin console)                          |
| `GEOIP_DIR`                                                         | optional: host folder with `dbip-country.mmdb` (DB-IP Country Lite) for visitor countries           |
| `FREE_TOKENS_PER_MONTH`                                             | AI tokens per site and month, default `500000` (changeable later in the admin console)              |
| `AI_GLOBAL_MONTHLY_TOKEN_CAP`                                       | e.g. `20000000`: all sites together per month; AI pauses when reached (empty = no cap)              |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | a real mail server; without it, verification links are only written to the `app` log                |
| `LOG_LEVEL`                                                         | `info`                                                                                              |

The Traefik directory must be writable by the worker's container user, uid/gid 1000.
On the host that is a different number when Docker runs with user-namespace remapping
(`userns-remap` in `/etc/docker/daemon.json`; `docker info` then lists `name=userns`):
add the start of the `dockremap` range from `/etc/subuid` to 1000.

```bash
docker info --format '{{.SecurityOptions}}' | grep -q userns \
  && HOST_GID=$(( $(grep '^dockremap:' /etc/subgid | cut -d: -f2) + 1000 )) \
  || HOST_GID=1000
echo "$HOST_GID"                                   # e.g. 101000 with userns-remap
sudo chgrp "$HOST_GID" "$TRAEFIK_DYNAMIC_DIR"
sudo chmod g+rwx "$TRAEFIK_DYNAMIC_DIR"
```

This uses the group, so Traefik's own files in the directory keep their owner and mode.
Note that the worker can then write any dynamic Traefik configuration in this directory,
not only its own `kotobacms-sites.yml`.

Also check that `TRAEFIK_CERT_RESOLVER` is the resolver name from Traefik's static
configuration (`certificatesResolvers.<name>`), and that `SMTP_HOST` is the name on the
mail server's certificate:

```bash
echo QUIT | openssl s_client -starttls smtp -connect "$SMTP_HOST:587" \
  -verify_hostname "$SMTP_HOST" 2>&1 | grep 'Verify return code'   # must be 0 (ok)
```

## 4. Start

```bash
docker compose up -d --build        # no "--profile dev": Mailpit stays off
docker compose ps                   # all services healthy, migrate exited 0
docker compose logs app | grep -A1 'Superadmin setup link'
```

Open the setup link (single use, valid 24 h), set the superadmin password, then **set up a second
factor** in the account settings: the admin console refuses superadmins without one.

Check:

```bash
curl -s https://app.BASE_DOMAIN/api/health          # {"status":"ok","milestone":"M5"}
docker compose logs worker | grep -E 'Traefik routes|thumbnails|moderation'
cat "$TRAEFIK_DYNAMIC_DIR/kotobacms-sites.yml"        # comments only until a site is live
curl -s -o /dev/null -w '%{http_code}\n' https://nosite.BASE_DOMAIN/   # 404 from the errors service
```

Then open `https://BASE_DOMAIN/` (landing page, `/imprint`, `/privacy`, `/terms`) and
`https://app.BASE_DOMAIN/`.

## 5. First site end to end

1. Register an allow-listed account, verify the email, create a site, edit it with the AI.
2. **Publish** in the editor. The site waits for approval and its hostname appears in
   **Admin → Publishing → DNS queue** with the record to create.
3. Create the DNS record. The worker checks every 5 minutes (or press **Verify now**), activates
   the hostname, writes the Traefik router, and waits for the certificate.
4. **Approve** the publish. The site goes live once DNS and the certificate are in place;
   the owner gets an email, and the site appears on the landing page if it opted in.

## Updates

```bash
git pull
docker compose up -d --build
```

Migrations run automatically (`migrate` service) before the other services start.

While the app or site server restarts, Traefik has no router for their hosts and the
`errors` service (plain nginx, not rebuilt with kotobaCMS) answers with a styled 503 page;
unknown hosts under `BASE_DOMAIN` get a "site not found" page. After changing
`packages/shared/src/error-page.ts`, regenerate its files with
`scripts/pnpm exec tsx scripts/error-pages.ts` (a test fails until you do).

## Backups

Everything lives in two Docker volumes: `kotobacms_pgdata` (database) and `kotobacms_kotoba-data`
(site repositories, published snapshots, media, thumbnails, templates changed in the admin console). Back up both, plus `.env`:

```bash
docker compose exec -T postgres pg_dump -U kotoba -Fc kotoba > kotoba-$(date +%F).dump
docker run --rm -v kotobacms_kotoba-data:/data -v "$PWD":/backup debian:bookworm-slim \
  tar -czf /backup/kotoba-data-$(date +%F).tar.gz -C /data .
```

## Security notes

- Only Traefik is exposed; Postgres sits on an internal network.
- Containers run read-only, as a non-root user, with all capabilities dropped.
- Draft previews run in a sandboxed opaque origin on `preview.BASE_DOMAIN`.
- Thumbnails render published pages in Chromium with JavaScript off and every network request
  blocked; Chromium's own sandbox cannot run in the hardened container.
