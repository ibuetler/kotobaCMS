import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import {
  DEACTIVATE_AFTER_MS,
  loadConfig,
  MemoryMailer,
  RECHECK_INTERVAL_MS,
  runCertCheck,
  runCustomDomainChecks,
  runDnsChecks,
  schema,
  syncTraefikRoutes,
  totpCode,
  totpStep,
  VERIFY_WINDOW_MS,
  type Config,
  type Database,
  type DomainResolver,
  type JobQueue,
  type PublishDeps,
} from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { FakeProvider } from '@kotoba/agent';
import { buildServer } from '../server.js';
import { Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;
const PASSWORD = 'tangerine-violin-42';
const IP = '203.0.113.10';
const PLATFORM = 'alice.kotobacms.test';
const WWW = 'www.alice-shop.example';
const APEX = 'alice-shop.example';

const missing = async () => {
  throw Object.assign(new Error('none'), { code: 'ENODATA' });
};
/** A resolver that answers A records and TXT records from the given maps. */
function dns(a: Record<string, string[]>, txt: Record<string, string> = {}): DomainResolver {
  return {
    resolve4: async (h) => a[h] ?? missing(),
    resolve6: missing,
    resolveTxt: async (h) => (txt[h] ? [[txt[h].slice(0, 10), txt[h].slice(10)]] : missing()),
  };
}
const validCert = async () => ({
  validFrom: new Date(Date.now() - 3600_000),
  validTo: new Date(Date.now() + 80 * 24 * 3600_000),
  issuer: "Let's Encrypt",
});

describe.skipIf(!url)('custom domains (integration)', () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let dataDir: string;
  let config: Config;
  let deps: PublishDeps;
  let clock: number;

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await app?.close();
    await database?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await app?.close();
    await truncateAll(database);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-domains-'));
    mailer = new MemoryMailer();
    clock = Date.now();
    const jobs: JobQueue = { send: async () => {}, stop: async () => {} };
    config = loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
      DATA_DIR: dataDir,
      PUBLIC_IPV4: IP,
      CUSTOM_DOMAIN_CNAME: 'sites.kotobacms.test',
      TRAEFIK_ROUTES_FILE: path.join(dataDir, 'traefik', 'kotobacms-sites.yml'),
    });
    deps = {
      db: database.db,
      config,
      mailer,
      jobs,
      log: { info() {}, warn() {}, error() {} },
      now: () => new Date(clock),
    };
    app = await buildServer({
      config,
      database,
      editorDist: '/nonexistent',
      mailer,
      jobs,
      agentProvider: new FakeProvider(() => [{ text: 'ok' }]),
    });
  });

  async function member(name: string) {
    const c = await new Client(app).boot();
    await c.post('/api/auth/register', {
      username: name,
      email: `${name}@example.com`,
      password: PASSWORD,
      acceptTerms: true,
    });
    await flush();
    const token = /token=([\w-]+)/.exec(mailer.last()!.text)![1];
    await c.post('/api/auth/verify-email', { token });
    return c;
  }
  async function superadmin() {
    const c = await member('zoe');
    await database.db
      .update(schema.users)
      .set({ isSuperadmin: true })
      .where(eq(schema.users.username, 'zoe'));
    const setup = await c.post('/api/account/totp/setup', { password: PASSWORD });
    const secret = setup.json().secret as string;
    await c.post('/api/account/totp/confirm', { code: totpCode(secret, totpStep(new Date())) });
    return c;
  }
  const hostRow = async (hostname: string) =>
    (
      await database.db
        .select()
        .from(schema.hostnames)
        .where(eq(schema.hostnames.hostname, hostname))
    )[0];
  const primary = async (siteId: string) =>
    (
      await database.db
        .select()
        .from(schema.hostnames)
        .where(and(eq(schema.hostnames.siteId, siteId), eq(schema.hostnames.isPrimary, true)))
    )[0]!;

  /** A live site at its platform hostname, with the add-on enabled by the superadmin. */
  async function liveSiteWithAddOn() {
    const c = await member('alice');
    const id = (
      await c.post('/api/sites', {
        name: 'Alice',
        label: 'alice',
        profile: 'blog',
        palette: { presetId: 'ocean' },
        contentLanguage: 'en',
      })
    ).json().site.id as string;
    const root = await superadmin();
    await c.post(`/api/sites/${id}/publish`, {});
    const pending = (await root.get('/api/admin/publishing')).json().approvals[0];
    await root.post(`/api/admin/publishes/${pending.id}/approve`);
    await runDnsChecks(deps, dns({ [PLATFORM]: [IP] }));
    await runCertCheck(deps, validCert, (await hostRow(PLATFORM))!.id);
    expect(
      (await c.post(`/api/sites/${id}/domain/request`, { message: 'Invoice to ACME' })).statusCode,
    ).toBe(200);
    expect((await root.post(`/api/admin/sites/${id}/domain/enable`)).statusCode).toBe(200);
    return { c, id, root };
  }

  it('takes a request through enablement, DNS and certificate to the primary address', async () => {
    const c = await member('alice');
    const id = (
      await c.post('/api/sites', {
        name: 'Alice',
        label: 'alice',
        profile: 'blog',
        palette: { presetId: 'ocean' },
        contentLanguage: 'en',
      })
    ).json().site.id as string;
    const root = await superadmin();

    // Nothing to add before the add-on is enabled.
    expect((await c.get(`/api/sites/${id}/domain`)).json()).toMatchObject({
      entitlement: null,
      published: false,
    });
    expect((await c.post(`/api/sites/${id}/domain`, { domain: WWW })).json().error).toBe(
      'domain_not_enabled',
    );

    // The request reaches the superadmins (DOM-1).
    mailer.sent.length = 0;
    const req = await c.post(`/api/sites/${id}/domain/request`, { message: 'Invoice to ACME' });
    expect(req.json().entitlement).toMatchObject({
      status: 'requested',
      message: 'Invoice to ACME',
    });
    expect(mailer.last('zoe@example.com')!.subject).toContain('Custom domain requested');
    expect(mailer.last('zoe@example.com')!.text).toContain('Invoice to ACME');
    expect((await c.post(`/api/sites/${id}/domain/request`)).json().error).toBe(
      'domain_already_requested',
    );
    const list = (await root.get('/api/admin/domains')).json().sites;
    expect(list).toMatchObject([{ siteId: id, status: 'requested', requestedBy: 'alice' }]);
    // Declining needs a reason the owners see; owners cannot decide.
    expect((await root.post(`/api/admin/sites/${id}/domain/decline`)).json().error).toBe(
      'domain_reason_required',
    );
    expect((await c.post(`/api/admin/sites/${id}/domain/enable`)).statusCode).toBe(403);

    mailer.sent.length = 0;
    expect((await root.post(`/api/admin/sites/${id}/domain/enable`)).statusCode).toBe(200);
    const enabled = mailer.last('alice@example.com')!;
    expect(enabled.subject).toContain('Custom domain enabled');
    expect(enabled.text).toContain(`/sites/${id}?panel=domain`);

    // A never-published site cannot add its domain yet.
    expect((await c.post(`/api/sites/${id}/domain`, { domain: WWW })).json().error).toBe(
      'domain_not_published',
    );
    await c.post(`/api/sites/${id}/publish`, {});
    const pending = (await root.get('/api/admin/publishing')).json().approvals[0];
    await root.post(`/api/admin/publishes/${pending.id}/approve`);
    await runDnsChecks(deps, dns({ [PLATFORM]: [IP] }));
    await runCertCheck(deps, validCert, (await hostRow(PLATFORM))!.id);

    // Typed loosely: scheme, case, path and trailing dot are dropped (DOM-2).
    const added = await c.post(`/api/sites/${id}/domain`, {
      domain: 'https://WWW.Alice-Shop.example./shop',
      includeApex: true,
    });
    expect(added.statusCode).toBe(200);
    const state = added.json();
    const www = state.domains.find((d: { hostname: string }) => d.hostname === WWW);
    const apex = state.domains.find((d: { hostname: string }) => d.hostname === APEX);
    expect(www).toMatchObject({ kind: 'custom', status: 'pending_dns', primary: false });
    expect(apex).toMatchObject({ kind: 'apex_redirect', status: 'pending_dns' });
    const token = (await hostRow(WWW))!.verificationToken!;
    expect(www.records).toEqual([
      { type: 'TXT', name: `_kotobacms.${WWW}`, value: token },
      { type: 'A', name: WWW, value: IP },
      { type: 'CNAME', name: WWW, value: 'sites.kotobacms.test', alternative: true },
    ]);
    // A bare domain cannot be a CNAME.
    expect(apex.records.map((r: { type: string }) => r.type)).toEqual(['TXT', 'A']);
    expect(new Date(www.checkUntil).getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000);
    expect(
      (await c.post(`/api/sites/${id}/domain`, { domain: 'www.other.example' })).json().error,
    ).toBe('domain_already_has_domain');
    // Custom domains are not in the superadmin's DNS queue: the owner sets them up.
    expect((await root.get('/api/admin/publishing')).json().dns).toEqual([]);

    // Not there yet: the reasons are recorded, and the next check waits (back-off).
    let r = await runCustomDomainChecks(deps, dns({}));
    expect(r.activated).toEqual([]);
    expect((await hostRow(WWW))!).toMatchObject({
      dnsError: 'txt_missing,no_records',
      dnsAttempts: 1,
    });
    clock += 30_000;
    await runCustomDomainChecks(
      deps,
      dns({ [WWW]: ['198.51.100.7'] }, { [`_kotobacms.${WWW}`]: token }),
    );
    expect((await hostRow(WWW))!.dnsError).toBe('txt_missing,no_records');
    clock += 2 * 60_000;
    await runCustomDomainChecks(
      deps,
      dns({ [WWW]: ['198.51.100.7'] }, { [`_kotobacms.${WWW}`]: 'kotobacms-verify-x' }),
    );
    expect((await hostRow(WWW))!.dnsError).toBe('txt_wrong,wrong_address');

    // Right records: both names go live as routes; the www one becomes primary
    // once its certificate is valid (DOM-3, DOM-4).
    clock += 10 * 60_000;
    const good = dns(
      { [WWW]: [IP], [APEX]: [IP] },
      { [`_kotobacms.${WWW}`]: token, [`_kotobacms.${APEX}`]: token },
    );
    r = await runCustomDomainChecks(deps, good);
    expect(r.activated.sort()).toEqual([APEX, WWW]);
    await syncTraefikRoutes(deps);
    const routes = await readFile(config.TRAEFIK_ROUTES_FILE!, 'utf8');
    for (const h of [PLATFORM, WWW, APEX]) expect(routes).toContain(`Host(\`${h}\`)`);
    expect((await primary(id)).hostname).toBe(PLATFORM);

    mailer.sent.length = 0;
    await runCertCheck(deps, validCert, (await hostRow(APEX))!.id);
    expect((await primary(id)).hostname).toBe(PLATFORM);
    await runCertCheck(deps, validCert, (await hostRow(WWW))!.id);
    expect((await primary(id)).hostname).toBe(WWW);
    expect(mailer.last('alice@example.com')!.subject).toContain('is live at your domain');
    expect((await c.get(`/api/sites/${id}/publishing`)).json()).toMatchObject({
      state: 'live',
      url: `https://${WWW}/`,
    });
    const site = (await c.get('/api/sites')).json().sites[0];
    expect(site.hostname).toBe(WWW);

    // Owners may switch back; a bare domain only ever forwards.
    const platformId = (await hostRow(PLATFORM))!.id;
    expect(
      (await c.post(`/api/sites/${id}/domain/primary`, { hostnameId: (await hostRow(APEX))!.id }))
        .statusCode,
    ).toBe(404);
    expect(
      (await c.post(`/api/sites/${id}/domain/primary`, { hostnameId: platformId })).statusCode,
    ).toBe(200);
    expect((await primary(id)).hostname).toBe(PLATFORM);
    await c.post(`/api/sites/${id}/domain/primary`, { hostnameId: (await hostRow(WWW))!.id });
    expect((await primary(id)).hostname).toBe(WWW);

    // Removing it falls back to the platform hostname (DOM-5).
    expect((await c.req('DELETE', `/api/sites/${id}/domain`)).statusCode).toBe(200);
    expect(await hostRow(WWW)).toBeUndefined();
    expect(await hostRow(APEX)).toBeUndefined();
    expect((await primary(id)).hostname).toBe(PLATFORM);
    expect((await c.get(`/api/sites/${id}/publishing`)).json().state).toBe('live');
  });

  it('stops serving a domain that no longer points here, and tells the owners (DOM-6)', async () => {
    const { c, id } = await liveSiteWithAddOn();
    await c.post(`/api/sites/${id}/domain`, { domain: WWW });
    const token = (await hostRow(WWW))!.verificationToken!;
    await runCustomDomainChecks(deps, dns({ [WWW]: [IP] }, { [`_kotobacms.${WWW}`]: token }));
    await runCertCheck(deps, validCert, (await hostRow(WWW))!.id);
    expect((await primary(id)).hostname).toBe(WWW);

    // The TXT record may go; only the address matters once verified.
    clock += RECHECK_INTERVAL_MS + 1000;
    await runCustomDomainChecks(deps, dns({ [WWW]: [IP] }));
    expect((await hostRow(WWW))!).toMatchObject({ status: 'active', dnsFailingSince: null });

    // A resolver failure never takes a domain down.
    clock += RECHECK_INTERVAL_MS + 1000;
    const broken: DomainResolver = {
      ...dns({}),
      resolve4: async () => {
        throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
      },
    };
    await runCustomDomainChecks(deps, broken);
    expect((await hostRow(WWW))!).toMatchObject({ status: 'active', dnsError: 'dns_etimeout' });

    // Pointing elsewhere: watched every round, deactivated after a grace period.
    clock += RECHECK_INTERVAL_MS + 1000;
    const moved = dns({ [WWW]: ['198.51.100.7'] });
    await runCustomDomainChecks(deps, moved);
    expect((await hostRow(WWW))!.status).toBe('active');
    expect((await hostRow(WWW))!.dnsFailingSince).not.toBeNull();
    mailer.sent.length = 0;
    clock += DEACTIVATE_AFTER_MS;
    const r = await runCustomDomainChecks(deps, moved);
    expect(r.deactivated).toEqual([WWW]);
    expect((await hostRow(WWW))!).toMatchObject({
      status: 'inactive',
      isPrimary: false,
      dnsError: 'dns_changed',
    });
    expect((await primary(id)).hostname).toBe(PLATFORM);
    const mail = mailer.last('alice@example.com')!;
    expect(mail.subject).toBe(`${WWW}: no longer points to kotobaCMS`);
    expect(mail.text).toContain(`https://${PLATFORM}/`);
    await syncTraefikRoutes(deps);
    expect(await readFile(config.TRAEFIK_ROUTES_FILE!, 'utf8')).not.toContain(WWW);

    // Fixed records and "Check now" bring it back.
    expect((await c.post(`/api/sites/${id}/domain/check`)).json().domains[1]).toMatchObject({
      hostname: WWW,
      status: 'pending_dns',
    });
    await runCustomDomainChecks(
      deps,
      dns({ [WWW]: [IP] }, { [`_kotobacms.${WWW}`]: token }),
      (await hostRow(WWW))!.id,
    );
    expect((await hostRow(WWW))!.status).toBe('active');
  });

  it('gives up after 7 days, refuses foreign and platform domains, and ends the add-on', async () => {
    const { c, id, root } = await liveSiteWithAddOn();
    for (const [domain, error] of [
      ['not a domain', 'domain_invalid'],
      ['192.0.2.1', 'domain_invalid'],
      ['shop.kotobacms.test', 'domain_platform_domain'],
      ['kotobacms.test', 'domain_platform_domain'],
    ] as const) {
      expect((await c.post(`/api/sites/${id}/domain`, { domain })).json().error).toBe(error);
    }
    await database.db.insert(schema.bannedWords).values({ term: 'casino' });
    expect(
      (await c.post(`/api/sites/${id}/domain`, { domain: 'www.casino.example' })).json().error,
    ).toBe('domain_banned');

    await c.post(`/api/sites/${id}/domain`, { domain: WWW });
    mailer.sent.length = 0;
    clock += VERIFY_WINDOW_MS + 1000;
    const r = await runCustomDomainChecks(deps, dns({}));
    expect(r.gaveUp).toEqual([WWW]);
    expect((await hostRow(WWW))!.status).toBe('inactive');
    expect(mailer.last('alice@example.com')!.subject).toBe(`${WWW}: not verified`);
    // Nothing is checked any more until the owner asks.
    clock += 3600_000;
    await runCustomDomainChecks(deps, dns({}));
    expect((await hostRow(WWW))!.dnsAttempts).toBe(1);

    // Another site cannot take a domain that is in use.
    const bob = await member('bob');
    const other = (
      await bob.post('/api/sites', {
        name: 'Bob',
        label: 'bobsite',
        profile: 'blog',
        palette: { presetId: 'ocean' },
        contentLanguage: 'en',
      })
    ).json().site.id as string;
    await database.db
      .update(schema.sites)
      .set({ approvedAt: new Date() })
      .where(eq(schema.sites.id, other));
    await database.db
      .insert(schema.customDomainEntitlements)
      .values({ siteId: other, status: 'enabled' });
    expect((await bob.post(`/api/sites/${other}/domain`, { domain: WWW })).json().error).toBe(
      'domain_taken',
    );

    // Ending the add-on removes the domain and tells the owners (DOM-5).
    expect(
      (await root.post(`/api/admin/sites/${id}/domain/end`, { reason: 'Not renewed' })).statusCode,
    ).toBe(200);
    expect(await hostRow(WWW)).toBeUndefined();
    const ended = mailer.last('alice@example.com')!;
    expect(ended.subject).toContain('ended');
    expect(ended.text).toContain('Not renewed');
    expect((await c.get(`/api/sites/${id}/domain`)).json().entitlement).toMatchObject({
      status: 'ended',
      reason: 'Not renewed',
    });
    expect(
      (await root.get('/api/admin/domains'))
        .json()
        .sites.map((x: { siteName: string }) => x.siteName),
    ).toEqual(['Bob']);
    expect((await c.post(`/api/sites/${id}/domain`, { domain: WWW })).json().error).toBe(
      'domain_not_enabled',
    );
  });
});
