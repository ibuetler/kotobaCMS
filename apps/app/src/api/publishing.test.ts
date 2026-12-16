import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import {
  currentDir,
  gitCommitAll,
  loadConfig,
  MemoryMailer,
  runCertCheck,
  runDnsChecks,
  schema,
  siteRepoDir,
  snapshotDir,
  syncTraefikRoutes,
  totpCode,
  totpStep,
  type Config,
  type Database,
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
const HOST = 'alice.kotobacms.test';

const resolver = (ips: string[]) => ({
  resolve4: async () => ips,
  resolve6: async () => {
    throw Object.assign(new Error('no AAAA'), { code: 'ENODATA' });
  },
});
const validCert = async () => ({
  validFrom: new Date(Date.now() - 3600_000),
  validTo: new Date(Date.now() + 80 * 24 * 3600_000),
  issuer: "Let's Encrypt",
});

describe.skipIf(!url)('publishing (integration)', () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let dataDir: string;
  let config: Config;
  let sent: { name: string; data: Record<string, unknown> }[];
  let deps: PublishDeps;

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
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-publish-'));
    mailer = new MemoryMailer();
    sent = [];
    const jobs: JobQueue = {
      send: async (name, data) => void sent.push({ name, data }),
      stop: async () => {},
    };
    config = loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
      DATA_DIR: dataDir,
      PUBLIC_IPV4: IP,
      TRAEFIK_ROUTES_FILE: path.join(dataDir, 'traefik', 'kotobacms-sites.yml'),
    });
    deps = {
      db: database.db,
      config,
      mailer,
      jobs,
      log: { info() {}, warn() {}, error() {} },
      now: () => new Date(),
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
  async function withSite() {
    const c = await member('alice');
    const res = await c.post('/api/sites', {
      name: 'Alice',
      label: 'alice',
      profile: 'blog',
      palette: { presetId: 'ocean' },
      contentLanguage: 'en',
    });
    return { c, id: res.json().site.id as string };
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
  const site = async (id: string) =>
    (await database.db.select().from(schema.sites).where(eq(schema.sites.id, id)))[0]!;
  const host = async (id: string) =>
    (
      await database.db
        .select()
        .from(schema.hostnames)
        .where(and(eq(schema.hostnames.siteId, id), eq(schema.hostnames.isPrimary, true)))
    )[0]!;
  async function edit(siteId: string, file: string, content: string) {
    const repo = siteRepoDir(dataDir, siteId);
    await writeFile(path.join(repo, file), content);
    return gitCommitAll(repo, `edit ${file}`, { name: 'alice', email: 'alice@example.com' });
  }
  /** First publish taken all the way to live. */
  async function goLive() {
    const { c, id } = await withSite();
    const root = await superadmin();
    expect((await c.post(`/api/sites/${id}/publish`, { showcaseOptIn: true })).statusCode).toBe(
      200,
    );
    const pending = (await root.get('/api/admin/publishing')).json().approvals[0];
    expect((await root.post(`/api/admin/publishes/${pending.id}/approve`)).statusCode).toBe(200);
    await runDnsChecks(deps, resolver([IP]));
    await runCertCheck(deps, validCert, (await host(id)).id);
    return { c, id, root };
  }

  it('takes a first publish through approval, DNS and certificate to live', async () => {
    const { c, id } = await withSite();
    const root = await superadmin();

    mailer.sent.length = 0;
    const res = await c.post(`/api/sites/${id}/publish`, { showcaseOptIn: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ n: 1, status: 'pending_approval' });
    // Superadmins hear about it; the owner does not.
    const ask = mailer.last('zoe@example.com')!;
    expect(ask.subject).toContain('Approval needed');
    expect(ask.text).toContain(`Address: ${HOST}`);
    expect(ask.text).toContain('/admin?tab=publishing');
    expect(mailer.last('alice@example.com')).toBeUndefined();
    expect((await site(id)).status).toBe('pending_approval');
    expect((await host(id)).status).toBe('pending_dns');
    expect(existsSync(path.join(snapshotDir(dataDir, id, 1), 'index.html'))).toBe(true);
    expect(existsSync(currentDir(dataDir, id))).toBe(false);
    expect(sent.map((j) => j.name)).toContain('dns-check');
    expect((await c.get(`/api/sites/${id}/publishing`)).json()).toMatchObject({
      state: 'waiting_approval',
      changesPending: false,
      pending: { n: 1 },
    });
    // The same draft cannot be queued twice.
    expect((await c.post(`/api/sites/${id}/publish`)).json()).toEqual({
      error: 'nothing_to_publish',
    });

    // DNS can be verified before approval; the site is not live yet.
    expect(await runDnsChecks(deps, resolver(['198.51.100.7']))).toEqual([]);
    expect((await host(id)).dnsError).toBe('wrong_address');

    const queue = (await root.get('/api/admin/publishing')).json();
    expect(queue.approvals).toHaveLength(1);
    expect(queue.approvals[0]).toMatchObject({ hostname: HOST, requestedBy: 'alice', n: 1 });
    expect(queue.dns[0]).toMatchObject({ hostname: HOST, status: 'pending_dns' });
    expect(queue.records).toEqual({ a: IP, aaaa: null });

    mailer.sent.length = 0;
    expect(
      (await root.post(`/api/admin/publishes/${queue.approvals[0].id}/approve`)).statusCode,
    ).toBe(200);
    expect(await readlink(currentDir(dataDir, id))).toBe('1');
    expect(await site(id)).toMatchObject({ status: 'pending_dns', livePublishN: 1 });
    expect(mailer.last('alice@example.com')!.subject).toContain('approved');
    expect(sent.map((j) => j.name)).toContain('thumbnail');

    sent.length = 0;
    expect(await runDnsChecks(deps, resolver([IP]))).toEqual([HOST]);
    expect((await host(id)).status).toBe('active');
    expect(sent.map((j) => j.name)).toEqual(expect.arrayContaining(['traefik-sync', 'cert-check']));
    expect(await syncTraefikRoutes(deps)).toBe(true);
    const routes = await readFile(config.TRAEFIK_ROUTES_FILE!, 'utf8');
    expect(routes).toContain(`rule: "Host(\`${HOST}\`)"`);
    expect(routes).toContain('certResolver: myresolver');
    expect(await syncTraefikRoutes(deps)).toBe(false);
    expect((await c.get(`/api/sites/${id}/publishing`)).json().state).toBe('waiting_certificate');

    // No certificate yet: retried later.
    sent.length = 0;
    const failing = async () => {
      throw new Error('self-signed certificate');
    };
    expect(await runCertCheck(deps, failing, (await host(id)).id)).toBe('pending');
    expect(sent[0]).toMatchObject({ name: 'cert-check', data: { attempt: 1 } });

    expect(await runCertCheck(deps, validCert, (await host(id)).id)).toBe('valid');
    expect((await site(id)).status).toBe('live');
    expect(mailer.last('alice@example.com')!.subject).toContain('is live');
    expect((await c.get(`/api/sites/${id}/publishing`)).json()).toMatchObject({
      state: 'live',
      changesPending: false,
      live: { n: 1 },
      url: `https://${HOST}/`,
    });

    // The landing page shows the opted-in site.
    const landing = await app.inject({ url: '/', headers: { host: 'kotobacms.test' } });
    expect(landing.body).toContain(`https://${HOST}/`);
    // No screenshot yet: a mock-up in the site's colors inside a browser frame.
    expect(landing.body).toContain('class="page mock"');
    expect(landing.body).toContain(`<span>${HOST}</span>`);
    expect(landing.body).toContain('Visit site');
    expect((await root.get('/api/admin/publishing')).json().certificatesLast7Days).toBe(1);

    // Hidden by the superadmin: gone from the landing page.
    await root.req('PATCH', `/api/admin/sites/${id}/publishing`, { showcaseHidden: true });
    const hidden = await app.inject({ url: '/', headers: { host: 'kotobacms.test' } });
    expect(hidden.body).not.toContain(`https://${HOST}/`);
  });

  it('publishes later changes at once, rolls back, and waits again under re-review', async () => {
    const { c, id, root } = await goLive();

    expect((await c.post(`/api/sites/${id}/publish`)).json()).toEqual({
      error: 'nothing_to_publish',
    });
    await edit(id, 'about.html', '<html><body><h1>About us</h1></body></html>');
    expect((await c.get(`/api/sites/${id}/publishing`)).json()).toMatchObject({
      state: 'live',
      changesPending: true,
    });
    const second = await c.post(`/api/sites/${id}/publish`);
    expect(second.json()).toMatchObject({ n: 2, status: 'published' });
    expect(await readlink(currentDir(dataDir, id))).toBe('2');
    expect(existsSync(path.join(snapshotDir(dataDir, id, 2), 'about.html'))).toBe(true);

    expect((await c.post(`/api/sites/${id}/rollback`, { n: 1 })).statusCode).toBe(200);
    expect(await readlink(currentDir(dataDir, id))).toBe('1');
    expect((await site(id)).livePublishN).toBe(1);
    expect((await c.post(`/api/sites/${id}/rollback`, { n: 1 })).json()).toEqual({
      error: 'rollback_already_live',
    });
    expect((await c.post(`/api/sites/${id}/rollback`, { n: 9 })).statusCode).toBe(404);

    // Re-review: the publish waits; the live site keeps serving version 1.
    await root.req('PATCH', `/api/admin/sites/${id}/publishing`, { reReview: true });
    await edit(id, 'about.html', '<html><body><h1>About us, again</h1></body></html>');
    expect((await c.post(`/api/sites/${id}/publish`)).json()).toMatchObject({
      n: 3,
      status: 'pending_approval',
    });
    expect(await site(id)).toMatchObject({ status: 'live', livePublishN: 1 });
    expect((await c.get(`/api/sites/${id}/publishing`)).json().state).toBe('waiting_approval');
    const approval = (await root.get('/api/admin/publishing')).json().approvals[0];
    expect(approval).toMatchObject({ n: 3, reReview: true });
    await root.post(`/api/admin/publishes/${approval.id}/approve`);
    expect(await site(id)).toMatchObject({ status: 'live', livePublishN: 3, reReview: false });

    // Audit trail of every step.
    const actions = (
      await database.db
        .select({ action: schema.auditLog.action })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.targetId, id))
    ).map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'site.publish_requested',
        'site.publish_approved',
        'site.published',
        'site.rollback',
        'site.publishing_flags',
      ]),
    );
  });

  it('blocks a publish with a banned word and flags it', async () => {
    const { c, id } = await withSite();
    const root = await superadmin();
    await root.post('/api/admin/banned-words', { term: 'scamcoin' });
    await edit(
      id,
      'offer.html',
      '<html><body><img src="x.png" alt="Buy ScamCoin now"></body></html>',
    );

    expect((await c.post(`/api/sites/${id}/publish`)).json()).toEqual({ error: 'publish_banned' });
    expect((await site(id)).status).toBe('draft');
    expect((await host(id)).status).toBe('reserved');
    expect(existsSync(snapshotDir(dataDir, id, 1))).toBe(false);
    const [event] = await database.db
      .select()
      .from(schema.moderationEvents)
      .where(eq(schema.moderationEvents.siteId, id));
    expect(event).toMatchObject({
      kind: 'banned_word',
      context: 'publish',
      matchedTerm: 'scamcoin',
    });
  });

  it('rejects a first publish with a reason and takes the hostname out of the DNS queue', async () => {
    const { c, id } = await withSite();
    const root = await superadmin();
    await c.post(`/api/sites/${id}/publish`);
    const approval = (await root.get('/api/admin/publishing')).json().approvals[0];
    expect(
      (await root.post(`/api/admin/publishes/${approval.id}/reject`, { reason: '' })).statusCode,
    ).toBe(400);
    expect(
      (
        await root.post(`/api/admin/publishes/${approval.id}/reject`, {
          reason: 'Please add an imprint.',
        })
      ).statusCode,
    ).toBe(200);
    expect((await site(id)).status).toBe('draft');
    expect((await host(id)).status).toBe('reserved');
    expect(existsSync(snapshotDir(dataDir, id, 1))).toBe(false);
    const mail = mailer.last('alice@example.com')!;
    expect(mail.subject).toContain('not approved');
    expect(mail.text).toContain('Please add an imprint.');
    expect((await c.get(`/api/sites/${id}/publishing`)).json()).toMatchObject({
      state: 'unpublished',
      publishes: [{ n: 1, status: 'rejected', rejectReason: 'Please add an imprint.' }],
    });
    // Approving it afterwards is refused.
    expect((await root.post(`/api/admin/publishes/${approval.id}/approve`)).statusCode).toBe(409);
  });

  it("lists every member's sites for superadmins only", async () => {
    const { c, id } = await withSite();
    const root = await superadmin();
    expect((await c.get('/api/admin/sites')).statusCode).toBe(403);
    // The superadmin's own list stays theirs; the admin list has everyone's.
    expect((await root.get('/api/sites')).json().sites).toEqual([]);
    const res = await root.get('/api/admin/sites');
    expect(res.statusCode).toBe(200);
    expect(res.json().sites).toEqual([
      expect.objectContaining({
        id,
        name: 'Alice',
        owner: 'alice',
        hostname: HOST,
        role: 'superadmin',
      }),
    ]);
    // Deleted sites drop out.
    await database.db
      .update(schema.sites)
      .set({ status: 'deleted' })
      .where(eq(schema.sites.id, id));
    expect((await root.get('/api/admin/sites')).json().sites).toEqual([]);
  });

  it('keeps publishing to owners and the admin API to superadmins', async () => {
    const { c, id } = await withSite();
    const other = await member('bob');
    expect((await other.post(`/api/sites/${id}/publish`)).statusCode).toBe(404);
    expect((await other.get(`/api/sites/${id}/publishing`)).statusCode).toBe(404);
    expect((await c.get('/api/admin/publishing')).statusCode).toBe(403);
    expect((await c.post(`/api/admin/hostnames/${(await host(id)).id}/verify`)).statusCode).toBe(
      403,
    );
  });
});
