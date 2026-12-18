// End-to-end browser smoke test of the local dev stack. Start it with `scripts/e2e`,
// which runs this file inside the app image (Chromium and playwright-core are there)
// with the environment below. It never talks to a real DNS name: Chromium maps every
// host under BASE_DOMAIN to the local Traefik.
//
//   BASE_DOMAIN   the stack's base domain
//   TRAEFIK_IP    Traefik's address on the Traefik network
//   DATABASE_URL  the stack's Postgres (the container joins the compose network)
//   MAILPIT_URL   Mailpit's API, e.g. http://mailpit:8025
//   E2E_OUT       folder for downloads and the failure screenshot (default /tmp/e2e)
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';

const { chromium } = createRequire('/app/apps/worker/package.json')('playwright-core');
const pg = createRequire('/app/packages/core/package.json')('pg');

const BASE = must('BASE_DOMAIN');
const TRAEFIK_IP = must('TRAEFIK_IP');
const DATABASE_URL = must('DATABASE_URL');
const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://mailpit:8025';
const OUT = process.env.E2E_OUT ?? '/tmp/e2e';
const APP = `https://app.${BASE}`;

// The Draft preview, the editor's tabs and other texts come from packages/shared/src/i18n/en.ts.
const EDITOR_TABS = [
  'AI assistant',
  'Media',
  'History',
  'Design',
  'Languages',
  'Inbox',
  'Visitors',
  'Members',
  'Publish',
  'Domain',
  'Backup',
];

function must(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const started = Date.now();
function step(text) {
  console.log(`[e2e ${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s] ${text}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until it returns a truthy value, or fails with `what`. */
async function until(what, fn, { timeout = 60_000, every = 1_000 } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end)
      throw new Error(`timed out: ${what}${last ? ` (${last.message ?? last})` : ''}`);
    await sleep(every);
  }
}

function assert(ok, message) {
  if (!ok) throw new Error(`assertion failed: ${message}`);
}

// ---- TOTP (RFC 6238, as packages/core/src/auth/totp.ts) -----------------------------

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of input.toUpperCase().replace(/[\s=-]/g, '')) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totp(secret) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// ---- Database and mail ----------------------------------------------------------------

const db = new pg.Client({ connectionString: DATABASE_URL });

async function sql(text, values = []) {
  const { rows } = await db.query(text, values);
  return rows;
}

/** The confirmation link from the newest mail to `email` (Mailpit API). */
async function verifyLink(email) {
  return until(`verification mail to ${email}`, async () => {
    const q = encodeURIComponent(`to:"${email}"`);
    const list = await (await fetch(`${MAILPIT_URL}/api/v1/search?query=${q}`)).json();
    for (const m of list.messages ?? []) {
      const msg = await (await fetch(`${MAILPIT_URL}/api/v1/message/${m.ID}`)).json();
      const link = `${msg.Text ?? ''}\n${msg.HTML ?? ''}`.match(
        /https:\/\/[^\s"'<>]+\/verify-email\?token=[A-Za-z0-9_-]{43}/,
      );
      if (link) return link[0];
    }
    return null;
  });
}

// ---- Browser ------------------------------------------------------------------------------

/** Everything that makes the run fail: page errors, console errors, 5xx responses. */
const problems = [];

function watch(page, who) {
  page.on('pageerror', (err) => problems.push(`${who}: page error: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const where = msg.location()?.url;
    // Chromium asks every host for /favicon.ico on its own; pages without one log a 404.
    if (where && new URL(where).pathname === '/favicon.ico') return;
    problems.push(`${who}: console error: ${msg.text()}${where ? ` (${where})` : ''}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 500) problems.push(`${who}: HTTP ${res.status()} ${res.url()}`);
  });
  return page;
}

function checkProblems(where) {
  if (problems.length) throw new Error(`${where}:\n  ${problems.join('\n  ')}`);
}

/** A JSON API call from inside the app page: same origin, session cookie and CSRF token. */
async function api(page, method, url, body) {
  const res = await page.evaluate(
    async ([method, url, body]) => {
      const csrf = globalThis.document.cookie.match(/(?:^|; )__Host-kotoba_csrf=([^;]+)/)?.[1];
      const r = await fetch(url, {
        method,
        headers: {
          ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
          ...(csrf ? { 'x-csrf-token': csrf } : {}),
        },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      });
      const text = await r.text();
      try {
        return { status: r.status, data: JSON.parse(text) };
      } catch {
        return { status: r.status, data: text };
      }
    },
    [method, url, body],
  );
  if (res.status >= 300)
    throw new Error(`${method} ${url} -> ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

async function register(page, user) {
  await page.goto(`${APP}/register`);
  await page.getByLabel('Username').fill(user.username);
  await page.getByLabel('Email address').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(user.password);
  await page.getByLabel('Repeat password').fill(user.password);
  await page.getByRole('checkbox').check();
  const [res] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/register'),
    page.getByRole('button', { name: 'Create account' }).click(),
  ]);
  if (res.status() === 429)
    throw new Error(
      'registration is rate limited (10 an hour per address, in memory): ' +
        'wait, or restart the local app with `docker compose restart app`',
    );
  assert(res.ok(), `registration answered ${res.status()}: ${await res.text()}`);
  await page.waitForURL((u) => !u.pathname.startsWith('/register'));

  await page.goto(await verifyLink(user.email));
  await page.getByText('Your email address is confirmed.').waitFor();
}

/**
 * Status and content type of a GET through Traefik, outside the browser: polling sees
 * 404s before a route exists, which must not count as browser problems.
 */
function probe(url) {
  const u = new URL(url);
  return new Promise((resolve) => {
    const req = https.get(
      {
        host: TRAEFIK_IP,
        servername: u.hostname,
        path: u.pathname + u.search,
        headers: { host: u.hostname },
        rejectUnauthorized: false,
        timeout: 10_000,
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode, type: res.headers['content-type'] ?? '' });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
  });
}

async function checkEditor(page, siteId) {
  await page.goto(`${APP}/sites/${siteId}`);
  const tabs = page.getByRole('tablist').getByRole('tab');
  await tabs.first().waitFor();
  const names = (await tabs.allInnerTexts()).map((s) => s.replace(/\s+\d+$/, '').trim());
  for (const name of EDITOR_TABS) assert(names.includes(name), `editor tab "${name}" in ${names}`);

  const iframe = page.locator('iframe[title="Draft preview"]');
  await iframe.waitFor();
  const frame = await (await iframe.elementHandle()).contentFrame();
  await until('draft preview loaded', async () => {
    const host = new URL(frame.url()).hostname;
    if (host !== `preview.${BASE}`) return false;
    return (await frame.locator('body').innerText()).trim().length > 0;
  });
}

// ---- The run ------------------------------------------------------------------------------

async function main() {
  await mkdir(OUT, { recursive: true });
  await db.connect();

  const id = randomBytes(4).toString('hex');
  const owner = {
    username: `e2eown${id}`,
    email: `e2e-own-${id}@example.test`,
    password: randomBytes(18).toString('base64url'),
  };
  const admin = {
    username: `e2eadm${id}`,
    email: `e2e-adm-${id}@example.test`,
    password: randomBytes(18).toString('base64url'),
  };
  step(`run ${id} against ${BASE} via Traefik ${TRAEFIK_IP}`);

  const browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    args: [`--host-resolver-rules=MAP *.${BASE} ${TRAEFIK_IP}, MAP ${BASE} ${TRAEFIK_IP}`],
  });
  const options = { ignoreHTTPSErrors: true, acceptDownloads: true };
  const ownerCtx = await browser.newContext(options);
  const adminCtx = await browser.newContext(options);
  const op = watch(await ownerCtx.newPage(), 'owner');
  const ap = watch(await adminCtx.newPage(), 'admin');

  try {
    step('landing page header shows kotobaCMS | kotobaSites');
    await op.goto(`https://${BASE}/`);
    const pair = op.locator('header .brand-pair');
    assert((await pair.locator('a.is-current').innerText()) === 'kotobaCMS', 'kotobaCMS current');
    assert((await pair.locator('a.brand-app').innerText()) === 'kotobaSites', 'kotobaSites mark');

    step(`register and verify ${owner.username} and ${admin.username}`);
    await register(op, owner);
    await register(ap, admin);

    step('make the second user superadmin with TOTP');
    await sql('update users set is_superadmin = true where username = $1', [admin.username]);
    const setup = await api(ap, 'POST', '/api/account/totp/setup', { password: admin.password });
    await api(ap, 'POST', '/api/account/totp/confirm', { code: totp(setup.secret) });
    await api(ap, 'GET', '/api/admin/publishing');

    step('create a site');
    const catalog = await api(op, 'GET', '/api/catalog');
    const profile = catalog.profiles?.[0]?.id;
    const preset = catalog.presets?.[0]?.id;
    assert(profile && preset, `catalog has a profile and a palette: ${Object.keys(catalog)}`);
    const label = `e2e-${id}`;
    const { site } = await api(op, 'POST', '/api/sites', {
      name: `E2E ${id}`,
      label,
      profile,
      palette: { presetId: preset },
      contentLanguage: 'en',
    });
    const host = site.hostname ?? `${label}.${BASE}`;

    step('editor: tabs and draft preview');
    await checkEditor(op, site.id);

    step('publish, approve as superadmin');
    const published = await api(op, 'POST', `/api/sites/${site.id}/publish`, {
      showcaseOptIn: true,
    });
    assert(published.status === 'pending_approval', `first publish waits: ${published.status}`);
    const queue = await api(ap, 'GET', '/api/admin/publishing');
    const pending = queue.approvals.find((a) => a.siteId === site.id);
    assert(pending, 'publish is in the approval queue');
    await api(ap, 'POST', `/api/admin/publishes/${pending.id}/approve`);

    step(`activate ${host} in the database (no real DNS locally) and sync Traefik`);
    const [h] = await sql(
      `update hostnames set status = 'active', cert_status = 'valid', cert_error = null,
         activated_at = coalesce(activated_at, now()), cert_checked_at = now(),
         cert_issued_at = coalesce(cert_issued_at, now()),
         cert_expires_at = now() + interval '60 days'
       where site_id = $1 and is_primary returning id, hostname`,
      [site.id],
    );
    assert(h?.hostname === host, `primary hostname ${h?.hostname} is ${host}`);
    await sql(`update sites set status = 'live' where id = $1`, [site.id]);
    await api(ap, 'POST', `/api/admin/hostnames/${h.id}/verify`);

    step('live site answers 200');
    await until(
      `https://${host}/ is 200`,
      async () => (await probe(`https://${host}/`))?.status === 200,
      { timeout: 90_000, every: 2_000 },
    );
    await op.goto(`https://${host}/`);

    step('showcase thumbnail is image/webp (Chromium in the worker)');
    await until(
      'showcase thumbnail',
      async () => {
        const r = await probe(`https://${BASE}/showcase/${site.id}.webp`);
        return r?.status === 200 && r.type.startsWith('image/webp');
      },
      { timeout: 120_000, every: 3_000 },
    );

    step('backup: make, download');
    await op.goto(`${APP}/sites/${site.id}`);
    await op.getByRole('tab', { name: 'Backup' }).click();
    await op.getByRole('button', { name: 'Make a backup' }).click();
    const link = op.getByRole('link', { name: /^Download/ });
    await until(
      'backup ready',
      async () => {
        if (await link.count()) return true;
        // The list refreshes on events; reopen the tab in case one was missed.
        await op.getByRole('tab', { name: 'Publish' }).click();
        await op.getByRole('tab', { name: 'Backup' }).click();
        return false;
      },
      { timeout: 120_000, every: 3_000 },
    );
    const [download] = await Promise.all([op.waitForEvent('download'), link.first().click()]);
    const file = download.suggestedFilename();
    assert(
      /^[a-z0-9-]+-\d{4}-\d{2}-\d{2}\.kotoba\.tar\.gz$/.test(file),
      `backup file name: ${file}`,
    );
    const archive = path.join(OUT, file);
    await download.saveAs(archive);

    step('import the backup as a new site');
    await op.goto(`${APP}/sites/import`);
    await op.locator('input[type="file"]').setInputFiles(archive);
    await op.locator('#import-label').fill(`e2e-${id}-imp`);
    await op.getByText(`e2e-${id}-imp.${BASE} is available`, { exact: false }).waitFor();
    await op.getByRole('button', { name: 'Import as a new site' }).click();
    await op.waitForURL(
      (u) => /^\/sites\/[0-9a-f-]{36}$/.test(u.pathname) && !u.pathname.endsWith(site.id),
    );
    const imported = new URL(op.url()).pathname.split('/').pop();
    await checkEditor(op, imported);

    await sleep(500);
    checkProblems('browser problems');
    step('passed');
  } catch (err) {
    await op.screenshot({ path: path.join(OUT, 'failure-owner.png') }).catch(() => {});
    await ap.screenshot({ path: path.join(OUT, 'failure-admin.png') }).catch(() => {});
    if (problems.length) console.error(`browser problems:\n  ${problems.join('\n  ')}`);
    throw err;
  } finally {
    await browser.close();
    await db.end();
  }
}

// A hung browser must not block forever.
const WATCHDOG_MS = Number(process.env.E2E_TIMEOUT_MS ?? 600_000);
setTimeout(() => {
  step(`FAILED: no result after ${WATCHDOG_MS / 1000}s`);
  process.exit(1);
}, WATCHDOG_MS).unref();

main().catch((err) => {
  step(`FAILED: ${err.stack ?? err}`);
  process.exit(1);
});
