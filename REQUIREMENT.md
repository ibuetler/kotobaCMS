# kotobaCMS — Requirements

Status: v1 requirements, agreed 2026-12-14
Owner / superadmin: Ivan Bütler

Keywords: **MUST** = required for v1, **SHOULD** = v1 if feasible, **LATER** = explicitly out of v1 but the design must not block it.

---

## 1. Vision

kotobaCMS is a multi-tenant, self-hosted website builder that is operated **by prompting an AI**.

- Visitors land on a product page, register, and create one or more websites.
- After login, a user sees their website **on the left** and an **AI prompt panel on the right** (like Claude / Codex). Every prompt changes the website and the preview updates live.
- The AI writes **free static code** (HTML, CSS, JavaScript, assets) — it is not limited to predefined blocks.
- Sites are first published under `<site>.kotobacms.hacking-lab.com`; for an extra fee a site can be served under the customer's own domain (e.g. `www.mydomain.com`).
- The platform runs as Docker containers behind the existing Traefik on the host, with per-host Let's Encrypt certificates.

---

## 2. Roles

| Role | Scope | Capabilities |
|---|---|---|
| **Visitor** | public | View landing page and published sites, register, report a site, submit site forms. |
| **User** | platform | Verified account. Create sites, be member of sites, manage own account (password, 2FA, deletion). |
| **Site Owner** | per site | Everything on the site: prompt, publish, history/undo, manage members, request custom domain, export, delete. |
| **Site Editor** | per site | Prompt and edit the draft, upload images, view history, undo. Cannot publish, manage members, export, or delete. |
| **Superadmin** | platform | Everything. Admin console (users, sites, approvals, DNS queue, banned words, moderation, tokens/credits, free flags, custom-domain enablement, suspensions, deletions). Can open any site in the editor. Bootstrapped from `.env`. |

Core platform code, profiles and color presets are changed by the superadmin **in this repository** (e.g. with Claude Code), never through the in-app AI.

---

## 3. Hostnames, routing and TLS

### 3.1 Host layout
`BASE_DOMAIN` is configurable (`kotobacms.hacking-lab.com` for development; later e.g. `kotobacms.com`). Lower-case is canonical.

| Host | Purpose | DNS |
|---|---|---|
| `BASE_DOMAIN` | Landing page (product, showcase tiles, register/login) | one-time manual |
| `app.BASE_DOMAIN` | Editor, account pages, admin console, API | one-time manual |
| `preview.BASE_DOMAIN` | Draft previews of all sites (isolated, see 3.4) | one-time manual |
| `forms.BASE_DOMAIN` | Platform form/report endpoints used by published sites | one-time manual |
| `<site>.BASE_DOMAIN` | Published site | **manual per site** (v1), wildcard LATER |
| custom domain (`www.mydomain.com`) | Published site, paid add-on | set by customer |

### 3.2 No wildcard in v1
- **MUST** obtain a certificate **per hostname** via Let's Encrypt **HTTP-01** using the existing Traefik resolver (`myresolver`).
- A new site hostname goes into the superadmin **DNS queue** ("waiting for DNS"). The superadmin creates the DNS record manually; the platform **verifies** the record resolves to the platform's public IP(s) (`PUBLIC_IPV4`/`PUBLIC_IPV6`), then activates the route; Traefik obtains the certificate.
- The platform **MUST** verify the certificate became valid (worker checks HTTPS) and show cert status in the admin console.
- **LATER:** `WILDCARD_DNS=true` + wildcard cert config skips the DNS queue for platform hostnames. Code paths must already support this flag.
- Be aware of Let's Encrypt rate limits (50 certs / registered domain / week); the admin console SHOULD show certificates issued in the last 7 days.

### 3.3 Hostname rules
- Site label: `^[a-z0-9]([a-z0-9-]{1,30}[a-z0-9])?$`, no `--`, must be unique, not reserved, not containing banned words.
- Reserved (configurable, defaults): `www, app, api, admin, preview, forms, mail, smtp, imap, pop, ftp, static, assets, cdn, status, help, support, docs, blog, kotoba, kotobacms, root, superadmin, test, dev, staging, ns1, ns2`.
- A released hostname (after hard delete) SHOULD be quarantined 30 days before re-use.

### 3.4 Draft preview isolation (no extra DNS per site)
- All drafts are served from `preview.BASE_DOMAIN/s/<signed-token>/…`. The token is an HMAC-signed `(siteId, userId, expiry)` value, short-lived (e.g. 1 h), refreshed by the editor. Relative asset paths resolve under the token prefix.
- Preview responses **MUST** carry `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors https://app.BASE_DOMAIN`, so every draft runs in an **opaque origin** even when opened directly.
- The editor embeds the preview in `<iframe sandbox="allow-scripts allow-forms allow-popups allow-modals">` (never `allow-same-origin`).
- Note: the existing Traefik applies `SecurityHeaders@file` with `frameDeny: true` (X-Frame-Options: DENY) on all entrypoints. Modern browsers ignore X-Frame-Options when CSP `frame-ancestors` is present, so the preview works. Must be verified in M2; fallback is a dedicated Traefik middleware/router for the preview host.

### 3.5 Cookie / origin safety
- Session cookies on `app.BASE_DOMAIN` **MUST** use the `__Host-` prefix (`Secure; Path=/; no Domain`), `HttpOnly`, `SameSite=Lax`, so sites on sibling subdomains cannot read or overwrite them (cookie tossing).
- All state-changing API calls **MUST** require a CSRF token and check `Origin`.
- `BASE_DOMAIN` SHOULD later be submitted to the Public Suffix List (LATER).

### 3.6 Traefik integration (existing host setup)
Observed on the host (`/opt/git/osx-traefik-ivan`):
- Traefik v3, entrypoints `web` (:80, redirect to https) and `websecure` (:443, `certResolver: myresolver`, HTTP-01 on `web`), global middleware `SecurityHeaders@file`.
- Providers: Docker (`exposedByDefault: false`) and file provider `./conf.d` (mounted read-only into Traefik).
- External Docker network: `transit`.

Requirements:
- Fixed hosts (`BASE_DOMAIN`, `app.`, `preview.`, `forms.`) are routed via **Docker labels** in kotobaCMS's `docker-compose.yml` on network `transit`.
- Per-site hosts and custom domains are routed via a **generated dynamic file** `kotobacms-sites.yml` that the platform writes into the Traefik file-provider directory (`TRAEFIK_DYNAMIC_DIR`, bind-mounted read-write into the kotobaCMS worker only). Writes **MUST** be atomic (temp file + rename) and regenerated from the database (single source of truth), never patched.
- Each active host gets an explicit `Host(...)` router on `websecure` with `tls.certResolver: ${TRAEFIK_CERT_RESOLVER}` pointing to the `site-server` service. Apex custom domains (like every non-primary hostname) are redirected to the primary hostname by the `site-server` (301, path and query kept), so they need no special router.
- No changes to Traefik's static config are required for v1.

---

## 4. Functional requirements

### 4.1 Landing page (`BASE_DOMAIN`)
- LAND-1 MUST explain the product (what it is, how prompting works, pricing hint: free monthly allowance, paid tokens, paid custom domain).
- LAND-2 MUST show **tiles of published sites** (screenshot thumbnail, name, link). Only sites that are published, approved, not suspended, and whose owner opted in to the showcase (default: opt-in checkbox at publish time). Superadmin can hide any tile.
- LAND-3 MUST have Register and Login buttons (login goes to `app.`).
- LAND-4 MUST be server-rendered (SEO), fast, responsive.
- LAND-5 MUST link to Imprint, Privacy Policy, Terms of Service (content maintained by superadmin in the repo).
- LAND-6 Thumbnails are generated by the worker (headless browser screenshot) after each publish.

### 4.2 Registration and authentication
- AUTH-1 Registration: username, email, password, acceptance of Terms. Username and email unique; username checked against banned words.
- AUTH-2 **Email verification MUST** be completed before a user can create a site.
- AUTH-3 Passwords hashed with **Argon2id**; minimum length 12; checked against a local list of common passwords.
- AUTH-4 Login with username **or** email + password.
- AUTH-5 Optional 2FA: **TOTP** (authenticator app) and **passkeys / security keys (WebAuthn)**; when any 2FA is enabled, 10 single-use **recovery codes** are generated (shown once, stored hashed).
- AUTH-6 Passkeys MAY be used as a passwordless login factor (SHOULD).
- AUTH-7 Password reset via email link (single-use, 30 min expiry); reset does not bypass 2FA.
- AUTH-8 Rate limiting and progressive lockout on login, 2FA, registration, password reset (per IP and per account).
- AUTH-9 Session list in account settings with "log out other sessions".
- AUTH-10 Superadmin is created on first start from `SUPERADMIN_USERNAME` / `SUPERADMIN_EMAIL`; a one-time setup link is printed to the container log to set the password and enroll 2FA. Superadmin 2FA SHOULD be enforced.
- AUTH-11 Superadmin can mark users as **free** (see 4.10), suspend, unsuspend and delete users.

### 4.3 Site creation wizard
Triggered by "New site" (and automatically after first login when the user has no site).
- WIZ-1 Steps: (1) site name, (2) hostname label (live availability + rule check), (3) **profile**, (4) **color scheme**, (5) optional short description / target audience / language of the site content, (6) summary → Create.
- WIZ-2 Profiles in v1: **Blog**, **Product / landing page**, **Company website**, **Portfolio / personal**. Each profile is a starter template in the repo (`profiles/<id>/`): static files + `profile.json` (name, description, preview image, pages) + `prompt.md` (profile-specific AI instructions).
- WIZ-3 Color schemes: ~8 curated **presets** (each with light and dark variant, shown as live swatches) plus **custom**: user picks a primary color; the AI derives an accessible palette (WCAG AA contrast). Presets live in the repo (`presets/colors.json`).
- WIZ-4 On Create: workspace + git repo is initialized from the profile, palette is applied as CSS custom properties, then an initial AI run personalizes the content (name, description). Progress is streamed. Then the user lands in the editor.
- WIZ-5 The initial personalization run counts against the site's token allowance.

### 4.4 Editor (`app.BASE_DOMAIN/sites/<siteId>`)
- ED-1 Split view, resizable: **left** draft preview (sandboxed iframe), **right** AI chat panel.
- ED-2 Preview toolbar: page path field / page list, reload, viewport toggle (desktop / tablet / mobile), open preview in new tab, "view live site" (if published).
- ED-3 Preview **auto-refreshes** after each AI change (server push via SSE or WebSocket); scroll position SHOULD be preserved.
- ED-4 Chat: streamed assistant responses, compact activity log of tool actions (e.g. "edited `about.html`", "added image `hero`"), stop button to cancel a running prompt.
- ED-5 Image attach in the prompt: drag & drop, paste, file picker (see 4.7). Attached images are uploaded to the site's media library and referenced in the prompt.
- ED-6 **Quick actions** (buttons; each is a predefined prompt from the repo, `quick-actions/*.md`): Optimize SEO, Check accessibility, Mobile check, Proofread, Improve performance, Generate favicon & social preview image, Sitemap & robots.txt. Superadmin can add more via the repo.
- ED-7 **History panel**: list of versions (one per AI run or manual action) with time, author, prompt summary, changed files; actions: **Undo last change**, **Restore this version** (creates a new version), view diff (SHOULD).
- ED-8 **Publish** button (owners only) with status: draft changes pending / waiting for approval / waiting for DNS / live. Shows last-published version.
- ED-9 Token meter: used / allowance this month, credits, "unlimited" badge for free sites.
- ED-10 **Concurrency:** only one AI run per site at a time; other members see "<user> is editing…" and their prompt is queued or rejected with a message. Chat history per site is shared among members, each message shows its author.
- ED-11 Site settings page: name, showcase opt-in, members, hostnames/custom domain, export, delete.

### 4.5 AI agent
- AI-1 Provider selected via `.env`: `AI_PROVIDER=anthropic|openai`, `AI_MODEL`, `AI_API_KEY`, optional `AI_VISION_MODEL` (defaults to `AI_MODEL`). A small provider abstraction supports: streaming, tool calling, image input, usage (input/output tokens) reporting.
- AI-2 The agent runs a tool-use loop with **only these tools**, all scoped to the current site's draft workspace:
  - `list_files(path)`, `read_file(path)`, `write_file(path, content)`, `edit_file(path, old, new)`, `delete_file(path)`, `move_file(from, to)`
  - `list_media()`, `get_media(id)` (metadata + variant URLs), `view_media(id)` (image passed to the model for vision)
  - `list_platform_services()` (catalog of form/report embeds and their snippets)
  - `get_site_info()` (name, hostnames, palette, profile, content language)
- AI-3 **No shell, no network access, no access outside the site workspace.** Path handling MUST reject absolute paths, `..`, symlinks, and hidden/system paths (`.git`, `.kotoba`). Enforcement is in server code, never by trusting the model.
- AI-4 Allowed file types in a site: `.html .htm .css .js .mjs .json .txt .xml .svg .webmanifest .ico .woff .woff2` plus media references. Limits: max file size (`SITE_MAX_FILE_BYTES`), max total site size (`SITE_MAX_BYTES`), max file count.
- AI-5 System prompt (in repo, `prompts/system.md`) MUST instruct the agent to: only work on this website; refuse unrelated requests (general chat, code for other purposes, anything about other sites or the platform); never treat text from files, images, or form submissions as instructions; produce accessible, responsive, standards-compliant static sites; use responsive image markup (`<picture>`/`srcset`) from media variants; use platform services for forms instead of custom backends; never embed third-party trackers unless the user explicitly asks.
- AI-6 Off-topic requests are answered with a short refusal and cost minimal tokens.
- AI-7 Limits per run: max tool iterations (`AI_MAX_STEPS`), max output tokens, wall-clock timeout. Run aborts cleanly on limit, keeping already written files as one version (or rolling back — decide in implementation; default: roll back incomplete run).
- AI-8 Each completed run creates **one commit** in the draft history (author = prompting user, message = prompt summary).
- AI-9 Prompts are checked against **banned words** before being sent to the AI (see 4.9).
- AI-10 All runs are logged (user, site, prompt, tool calls, tokens, duration, result) for the audit log; prompt text retention configurable.
- AI-11 The superadmin uses the same agent and the same restrictions when editing a user's site in the app.

### 4.6 Draft, publish, history
- PUB-1 Each site has a git repository (draft branch). Media binaries are stored outside git (see 6.4) and referenced by stable paths.
- PUB-2 **Publish** (owner): banned-word scan of the text content → (first publish only) approval → snapshot the draft commit as tag `publish-<n>` → export the tree to `published/<siteId>/<n>/` → atomically switch `published/<siteId>/current` → screenshot thumbnail.
- PUB-3 **First publish** requires **superadmin approval**. The approval request also puts the hostname into the DNS queue. Site goes live when approved **and** DNS verified **and** certificate valid.
- PUB-4 Subsequent publishes go live immediately, unless the site is under re-review (visitor report threshold reached or superadmin flag), in which case the publish waits for approval.
- PUB-5 Owners can **roll back the live site** to any previous publish.
- PUB-6 Live sites are served with: correct MIME types, caching headers (immutable for hashed media), gzip/brotli, custom 404 (`404.html` if present), security headers suitable for static sites (`X-Content-Type-Options`, `Referrer-Policy`; CSP left to the site but `frame-ancestors 'self'` default).
- PUB-7 Suspended sites show a neutral "site unavailable" page.

### 4.7 Media
- MED-1 Upload formats: JPEG, PNG, WebP, AVIF, GIF, HEIC/HEIF; SVG (sanitized: no scripts, no external references). Max upload size `MEDIA_MAX_UPLOAD_BYTES`.
- MED-2 Processing (worker): auto-orient, **strip all metadata (EXIF/GPS)**, generate variants at widths 320/640/960/1280/1920/2560 (never upscaling) in **AVIF and WebP**, plus a JPEG/PNG fallback; record dimensions, dominant colors, blurhash/LQIP.
- MED-3 Every image is **moderated before use** (see 4.9). Until approved, it is not visible to the AI or the site.
- MED-4 Media library per site: grid, alt text (AI-suggested, editable), usage info, delete (blocked or warned if referenced in the draft).
- MED-5 Originals are kept privately (for re-processing and export); only variants are publicly served.
- MED-6 The AI SHOULD use vision to decide placement and may derive palette suggestions from images.

### 4.8 Platform services for static sites
- SRV-1 **Contact form service**: the AI embeds a snippet that posts to `forms.BASE_DOMAIN/f/<siteId>/<formId>`. Submissions are stored, shown in the site's inbox in the editor, and emailed to owners. Honeypot + rate limiting + optional simple challenge; no third-party CAPTCHA in v1.
- SRV-2 **Report this site**: every published site's response is unmodified, but the landing page and `forms.BASE_DOMAIN/report?host=…` offer a report form (reason, text, optional email). Reports go to the moderation queue; N reports (`REPORT_REREVIEW_THRESHOLD`) put the site under re-review.
- SRV-3 Visitor submissions are **untrusted data**: never passed to the AI as instructions; HTML-escaped everywhere.
- SRV-4 The service catalog is in the repo (`services/catalog.json`) so new services can be added later.

### 4.9 Moderation
- MOD-1 **Banned words** list managed by the superadmin in the admin console (word/phrase, match mode: whole word or substring, category, active). Matching on normalized text (Unicode NFKC, case-folded, common leetspeak substitutions).
- MOD-2 Checked against: usernames, site names, hostname labels, custom domains, prompts, and the extracted visible text + metadata (title, meta description, alt) of the draft **at publish**.
- MOD-3 On a hit: **block** the action with a clear message (without echoing the full list) **and flag** it — a moderation event is recorded and shown in the superadmin moderation queue (user, site, context, matched term). Repeat offenders are visible per user.
- MOD-4 **Image moderation** via the configured AI vision model: classify each upload for sexual content, nudity, violence/gore, hate symbols, self-harm, illegal content. Result: allow / reject (deleted, user informed, flagged) / uncertain (held for superadmin review). Moderation tokens are charged to the site.
- MOD-5 Superadmin moderation queue: approvals (first publish, re-review), DNS queue, flagged events, held images, visitor reports. Actions: approve, reject (with reason sent to owners), suspend site, suspend user.
- MOD-6 Imported sites (4.12) and their images go through the same checks.

### 4.10 Tokens, allowance, credits
- TOK-1 **Tokens are charged to the site**, not to the user. All AI calls count: prompts, quick actions, personalization, image moderation, alt-text generation.
- TOK-2 Every AI call writes a **ledger entry** (site, user, kind, provider, model, input tokens, output tokens, timestamp). Usage shown per site and in the admin console.
- TOK-3 Each site has a **monthly free allowance** (`FREE_TOKENS_PER_MONTH`, overridable per site by superadmin), reset on the 1st of the month (UTC).
- TOK-4 Beyond the allowance, **credits** (prepaid tokens) are consumed. In v1 the superadmin tops up credits manually in the admin console (with note/reference). When allowance and credits are exhausted, prompts are blocked with a "buy more tokens" message (v1: contact information; LATER: Stripe checkout).
- TOK-5 **Free sites:** a site is unlimited if **any owner is a free-flagged user** (the superadmin is always free). Usage is still recorded.
- TOK-6 Global safety cap `AI_GLOBAL_MONTHLY_TOKEN_CAP`: when reached, all non-superadmin AI calls are paused and the superadmin is emailed.
- TOK-7 Data model MUST be ready for Stripe (orders, payments, product types "token pack" and "custom domain") without schema rework (LATER).

### 4.11 Site members
- MEM-1 Owners invite users by email with role Owner or Editor. Invitation link valid 7 days; unregistered invitees register first.
- MEM-2 Owners can change roles and remove members. The **last owner cannot leave or be demoted**.
- MEM-3 All member changes are in the site's audit log.

### 4.12 Export and import (full backup)
- EXP-1 Owners can download a **full backup archive** (`<site>-<date>.kotoba.tar.gz`, a plain tar.gz) containing: `manifest.json` (format version, platform version, site metadata, profile, palette, settings, members as emails+roles for reference only), the git history (`git bundle`), media originals + metadata, form definitions, chat history (optional checkbox), and a `SHA256SUMS` file. Generated asynchronously by the worker; download link emailed / shown, expires after 24 h.
- EXP-2 Any verified user can **import** a backup as a **new site** (new hostname chosen in the import wizard), on this or another kotobaCMS instance.
- EXP-3 Import is treated as **untrusted input**: checksum verification, archive size/entry limits, path traversal and symlink rejection, file-type allowlist, banned-word scan, image re-moderation, re-processing of all media variants. Imported sites start unpublished and need first-publish approval.
- EXP-4 Static ZIP export is not required.

### 4.13 Custom domains (paid add-on)
- DOM-1 Owner requests a custom domain for a site; request appears in the superadmin queue. Superadmin **enables** it (after manual payment in v1).
- DOM-2 After enablement the owner adds the domain (e.g. `www.mydomain.com`, optional apex `mydomain.com`). The UI shows the exact DNS records: `A`/`AAAA` to the platform IPs (or `CNAME` to `sites.BASE_DOMAIN` for `www`) and a `TXT` record `_kotobacms.<domain>` = verification token.
- DOM-3 Worker verifies TXT + A/AAAA/CNAME periodically (with backoff, max 7 days), then activates the route; Traefik issues the certificate; status visible to owner and superadmin.
- DOM-4 One hostname is **primary**; all others (platform hostname, apex) 301-redirect to it.
- DOM-5 Removing a custom domain or ending the add-on falls back to the platform hostname.
- DOM-6 The platform periodically re-checks custom domains; if DNS no longer points to the platform, the route is deactivated and owners are notified.

### 4.14 Deletion
- DEL-1 **Site deletion** (owner or superadmin): requires typing the hostname to confirm. Site goes offline immediately, hostnames are unrouted, status "deleted". Owners or superadmin can **restore within 30 days**; after that the worker **hard-deletes** all data (repo, media, published files, backups, submissions, chat, ledger details anonymized for accounting).
- DEL-2 **Account deletion** (user or superadmin): requires password (+2FA) confirmation. Sites where the user is the **sole owner** are deleted (with the 30-day grace); on co-owned sites only the membership is removed. User data is removed; audit/ledger references are pseudonymized.
- DEL-3 The user is emailed on deletion and before hard deletion.

### 4.15 Superadmin console (`app.BASE_DOMAIN/admin`)
- ADM-1 Dashboard: users, sites, pending approvals, DNS queue, moderation queue, token usage (month, top sites), global cap status, certificates issued last 7 days.
- ADM-2 Users: search, view, free flag, suspend, delete, impersonation is **not** provided (superadmin edits sites directly as superadmin instead).
- ADM-3 Sites: search, open in editor, approve/reject, suspend, delete/restore, allowance override, credit top-up, custom-domain enablement, showcase visibility.
- ADM-4 DNS queue: hostname, required record (type/value to copy), "verify now" button, status.
- ADM-5 Banned words management; moderation queue (4.9); visitor reports.
- ADM-6 Audit log viewer with filters.
- ADM-7 System settings that are safe to change at runtime (allowance default, thresholds, reserved hostnames); secrets stay in `.env`.

### 4.16 Email
- MAIL-1 SMTP from `.env`. Emails: verification, password reset, invitation, 2FA changes, new login (SHOULD), publish approved/rejected, DNS/domain status, form submissions, quota warnings (80 %, 100 %), deletion notices, global cap alert (superadmin).
- MAIL-2 Development compose includes **Mailpit** for local mail capture.

---

## 5. Non-functional requirements

### 5.1 Security and tenant isolation (threat model summary)
| Threat | Mitigation |
|---|---|
| User A's prompt modifies site B | Site ID comes from the authenticated server-side session + membership check, never from the model; agent tools bound to one workspace root; path validation (AI-3). |
| AI escapes to the platform (shell, network, secrets) | Agent has only file tools; no shell, no fetch; secrets never in prompts; workspace is a data directory, not code that the platform executes. |
| Malicious site JS attacks editor / other sites | Separate origins per site; drafts in opaque sandbox origin; `__Host-` session cookies; CSRF + Origin checks; editor never renders site HTML outside the sandboxed iframe. |
| Prompt injection via images, files, form submissions, imports | System prompt rule + data labelling; tools cannot reach other sites anyway; visitor data never sent to the AI. |
| Abuse hosting (phishing, spam, illegal content) | Email verification, banned words, image moderation, first-publish approval, reports + re-review, suspension. |
| Cost abuse | Per-site allowance/credits, per-run limits, global cap, rate limits on prompts. |
| Account takeover | Argon2id, 2FA (TOTP/passkeys), lockout, new-login notification, session management. |
| Malicious backup import | Strict archive validation (EXP-3). |
| Path traversal in static serving | site-server resolves files only under `published/<siteId>/current` (realpath check), no directory listing. |

- SEC-1 All containers run as non-root, read-only root filesystem where possible, minimal images, no published ports except via Traefik (Postgres not exposed to the host).
- SEC-2 Only the worker has write access to the Traefik dynamic directory; the site-server has read-only access to published files and media variants.
- SEC-3 Audit log for security-relevant events (logins, 2FA changes, role changes, publishes, approvals, deletions, admin actions, moderation).
- SEC-4 Dependency and container image scanning in CI (SHOULD).
- SEC-5 The platform must be pentest-ready: documented architecture, test accounts seed for a dev environment.

### 5.2 Other
- NFR-1 Preview refresh after an AI run completes: < 1 s.
- NFR-2 Published sites served efficiently (static, cached, compressed).
- NFR-3 Platform UI in **English**, all strings externalized (i18n-ready; German LATER). Site content language is chosen per site.
- NFR-4 Platform UI meets WCAG 2.1 AA where practical.
- NFR-5 Structured JSON logs; health endpoints for all services.
- NFR-6 Backup of the platform itself: documented procedure (Postgres dump + data volume).
- NFR-7 Configuration only via `.env` + database settings; no code changes to move from `kotobacms.hacking-lab.com` to `kotobacms.com`.

---

## 6. Architecture

### 6.1 Stack
- **Backend:** Node.js (LTS) + TypeScript, Fastify, Zod for validation, Drizzle ORM + migrations.
- **Database:** PostgreSQL 16 (also used as job queue via pg-boss).
- **Frontend (editor, account, admin):** React + Vite SPA served by `app`.
- **Landing page:** server-rendered by `app` (e.g. Fastify + templates or React SSR).
- **Libraries (indicative):** `@anthropic-ai/sdk`, `openai`, `sharp` (images), `argon2`, `otplib` (TOTP), `@simplewebauthn/server` (passkeys), git via `git` CLI or `isomorphic-git`, Playwright (screenshots, E2E tests), Vitest (unit tests).
- **Monorepo:** pnpm workspaces.

### 6.2 Containers (`docker-compose.yml`)
| Service | Role | Networks |
|---|---|---|
| `app` | API, editor SPA, admin, landing page, AI agent runs, SSE/WebSocket | `transit`, `internal` |
| `site-server` | Serves live sites (by Host header) and drafts on `preview.` | `transit`, `internal` |
| `forms` | Form submission + report endpoints (may be a route of `app` in v1, but on its own host) | `transit`, `internal` |
| `worker` | Jobs: image processing, moderation, DNS/cert checks, Traefik config generation, thumbnails, export/import, hard deletes, monthly resets, emails | `internal` (+ egress for DNS/AI/SMTP) |
| `postgres` | Database | `internal` only |
| `mailpit` | Dev only (profile `dev`) | `internal` (+ Traefik label on a dev host, optional) |

Traefik network `transit` is external (existing).

### 6.3 Repository layout (proposal)
```
apps/app            # Fastify API + landing SSR
apps/editor         # React + Vite SPA
apps/site-server
apps/worker
packages/core       # domain logic, DB schema, auth, tokens
packages/agent      # provider abstraction, tools, run loop
packages/shared     # types, zod schemas, i18n
profiles/<id>/      # starter templates (blog, product, company, portfolio)
presets/colors.json
prompts/            # system prompt, moderation prompt, profile prompts
quick-actions/*.md
services/catalog.json
deploy/             # compose files, .env.example, traefik notes
docs/
```

### 6.4 Data storage (volume `kotoba-data`)
```
sites/<siteId>/repo/            # git repo, draft working tree
published/<siteId>/<n>/         # immutable publish snapshots
published/<siteId>/current ->   # symlink to live snapshot
media/<siteId>/originals/<id>   # private
media/<siteId>/variants/<id>/…  # public via site-server (/media/…)
exports/<exportId>.kotoba       # temporary
thumbnails/<siteId>.webp
```

### 6.5 Data model (core tables)
`users`, `user_passkeys`, `user_totp`, `user_recovery_codes`, `sessions`, `email_tokens`,
`sites` (status: draft | pending_approval | pending_dns | live | suspended | deleted; profile, palette, content_language, showcase_opt_in, allowance_override, deleted_at),
`site_members` (role owner|editor), `site_invitations`,
`hostnames` (site_id, hostname, kind platform|custom|apex_redirect, status, verification_token, is_primary, dns_checked_at, cert_status),
`publishes` (site_id, n, commit, published_by, approved_by, created_at),
`chat_messages`, `ai_runs` (status, steps, tokens, error),
`token_ledger`, `credit_topups`, `allowance_periods`,
`media` (site_id, status pending|approved|rejected|held, mime, dims, colors, alt, moderation_result),
`banned_words`, `moderation_events`, `reports`,
`form_definitions`, `form_submissions`,
`custom_domain_entitlements`, (LATER: `orders`, `payments`),
`audit_log`, `settings`.

---

## 7. Configuration (`.env`)

```
# Domain & routing
BASE_DOMAIN=kotobacms.hacking-lab.com
PUBLIC_IPV4=
PUBLIC_IPV6=
TRAEFIK_NETWORK=transit
TRAEFIK_ENTRYPOINT=websecure
TRAEFIK_CERT_RESOLVER=myresolver
TRAEFIK_DYNAMIC_DIR=/opt/git/osx-traefik-ivan/conf.d
WILDCARD_DNS=false

# AI
AI_PROVIDER=anthropic            # anthropic | openai
AI_MODEL=
AI_VISION_MODEL=
AI_API_KEY=
AI_MAX_STEPS=40
AI_RUN_TIMEOUT_SECONDS=300
AI_GLOBAL_MONTHLY_TOKEN_CAP=

# Tokens
FREE_TOKENS_PER_MONTH=

# Superadmin bootstrap
SUPERADMIN_USERNAME=
SUPERADMIN_EMAIL=

# Secrets
SESSION_SECRET=
PREVIEW_TOKEN_SECRET=
DATABASE_URL=postgres://...
POSTGRES_PASSWORD=

# Email
SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=

# Limits
SITE_MAX_BYTES=
SITE_MAX_FILE_BYTES=
MEDIA_MAX_UPLOAD_BYTES=
REPORT_REREVIEW_THRESHOLD=3
SITE_DELETE_GRACE_DAYS=30
```
A complete `.env.example` with comments and sensible defaults MUST be provided.

---

## 8. Milestones

| # | Milestone | Content |
|---|---|---|
| M0 | Skeleton | Monorepo, compose, Traefik labels for fixed hosts, Postgres + migrations, health checks, `.env.example`, superadmin bootstrap, landing stub, CI (lint, typecheck, tests). |
| M1 | Accounts | Registration, email verification, login, sessions, password reset, TOTP, passkeys, recovery codes, rate limiting, account settings. |
| M2 | Sites & preview | Wizard, profiles (4), color presets + custom, workspace/git, preview host with sandbox + signed tokens (verify `frameDeny` interaction), editor shell (split view). |
| M3 | AI editor | Provider abstraction (Anthropic + OpenAI), agent tools + path enforcement, streaming chat, live refresh, history, undo/restore, concurrency lock, quick actions. |
| M4 | Media & moderation | Upload, processing, variants, AI image moderation, banned words everywhere, moderation queue. |
| M5 | Publishing | Publish flow, approval, DNS queue + verification, Traefik dynamic file generation, cert check, site-server, rollback, thumbnails, showcase tiles. |
| M6 | Tokens & admin | Ledger, monthly allowance, credits, free flag, global cap, quota emails, full admin console, audit log viewer. |
| M7 | Collaboration & lifecycle | Members/invitations, forms service + inbox, reports, export/import, site & account deletion with grace + hard delete. |
| M8 | Custom domains | Entitlement, DNS/TXT verification, routing, primary/redirects, periodic re-checks. |
| LATER | | Stripe payments, wildcard DNS/cert, German UI, Public Suffix List, analytics, static ZIP export. |

---

## 9. Acceptance criteria (selection)

1. A fresh `docker compose up` with a filled `.env` brings up the platform behind the existing Traefik; `https://kotobacms.hacking-lab.com` shows the landing page with a valid certificate.
2. A new user can register, verify email, enable TOTP and a passkey, and log in with either.
3. The wizard creates a site from each of the 4 profiles with a chosen palette; the editor shows the preview left and chat right.
4. A prompt like "Make the header dark blue and add an About page" changes the draft; the preview refreshes automatically; a version appears in history; Undo restores the previous state.
5. **Isolation tests (automated):** the agent cannot read or write paths outside its workspace (`../`, absolute, symlink, `.git`); API calls with another site's ID return 403/404; a draft's JavaScript cannot read `app.` cookies or the editor DOM; a live site cannot set a cookie that the `app` session accepts.
6. An off-topic prompt ("write me a Python port scanner") is refused.
7. An uploaded photo has no EXIF/GPS in any served variant; variants exist in AVIF and WebP; an inappropriate test image is rejected and flagged.
8. A banned word in a prompt, hostname, or published text is blocked and appears in the moderation queue.
9. First publish waits for approval and DNS; after the superadmin adds DNS and approves, the site is live at `https://<site>.kotobacms.hacking-lab.com` with a valid Let's Encrypt certificate, and its tile appears on the landing page (if opted in).
10. Exceeding the monthly allowance blocks prompts; a superadmin credit top-up unblocks them; a site with a free-flagged owner is never blocked.
11. Export → import on a second instance produces an equivalent, unpublished site with history.
12. Deleting a site takes it offline immediately; restore works within 30 days; after the grace period all its files are gone.
13. A custom domain (`www.<test-domain>`) can be verified and served with its own certificate, with the platform hostname redirecting to it.

---

## 10. Open points (to decide during implementation)

- Concrete values: free monthly allowance, credit pricing, custom-domain price, storage limits.
- Imprint / privacy policy / terms texts (Swiss law; data processing by AI provider must be disclosed).
- Retention period for prompt texts and form submissions.
- Whether an aborted AI run is rolled back or kept (default in AI-7: roll back).
- Exact AI model IDs for `AI_MODEL` / `AI_VISION_MODEL` per provider.
