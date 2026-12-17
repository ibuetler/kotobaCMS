import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { cleanupSubmissions, loadConfig, MemoryMailer, schema, type Database } from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { buildServer } from '../server.js';
import { Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('contact forms and inbox (integration)', () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let dataDir: string;
  const clock = new Date('2026-12-14T12:00:00Z');
  const config = () =>
    loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
      DATA_DIR: dataDir,
    });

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
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-sites-'));
    mailer = new MemoryMailer();
    app = await buildServer({
      config: config(),
      database,
      editorDist: '/nonexistent',
      mailer,
      now: () => clock,
    });
  });

  async function user(name: string, verify = true) {
    const c = await new Client(app).boot();
    await c.post('/api/auth/register', {
      username: name,
      email: `${name}@example.com`,
      password: 'tangerine-violin-42',
      acceptTerms: true,
    });
    if (verify) {
      await flush();
      const token = /token=([\w-]+)/.exec(mailer.last()!.text)![1];
      await c.post('/api/auth/verify-email', { token });
    }
    return c;
  }

  const site = {
    name: 'Alice writes',
    label: 'alice',
    profile: 'company',
    palette: { presetId: 'teal' },
    contentLanguage: 'en',
  };

  const FORMS = 'forms.kotobacms.test';
  let visitor = 0;
  /** Each call comes from another visitor address unless `ip` is given. */
  const post = (
    siteId: string,
    form: string,
    fields: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method: 'POST',
      url: `/f/${siteId}/${form}`,
      headers: {
        host: FORMS,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': `198.51.100.${++visitor}`,
        ...headers,
      },
      payload: new URLSearchParams(fields).toString(),
    });

  async function liveSite() {
    const alice = await user('alice');
    const id = (await alice.post('/api/sites', site)).json().site.id as string;
    await database.db
      .update(schema.sites)
      .set({ status: 'live', livePublishN: 1 })
      .where(eq(schema.sites.id, id));
    return { alice, id };
  }

  it('takes messages for live sites only and emails the owners', async () => {
    const { alice, id } = await liveSite();
    const draft = (
      await alice.post('/api/sites', { ...site, name: 'Draft', label: 'drafty' })
    ).json().site.id as string;
    expect((await post(draft, 'contact', { message: 'hi' })).statusCode).toBe(404);
    expect((await post(id, 'Bad_Name', { message: 'hi' })).statusCode).toBe(404);
    expect((await post(id, 'contact', { message: '  ' })).statusCode).toBe(400);

    const sent = await post(
      id,
      'contact',
      { name: 'Eve <script>', email: 'eve@example.org', message: 'Hello\nthere', _gotcha: '' },
      { referer: 'https://alice.kotobacms.test/contact.html' },
    );
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toContain('Message sent');
    expect(sent.body).toContain('href="https://alice.kotobacms.test/contact.html"');
    expect(sent.headers['set-cookie']).toBeUndefined();
    const mail = mailer.last('alice@example.com')!;
    expect(mail.subject).toBe('New message from "Alice writes"');
    expect(mail.text).toContain('name: Eve <script>');
    expect(mail.html).toContain('Eve &lt;script&gt;');
    expect(mail.text).toContain(`/sites/${id}?panel=inbox`);

    // Bots filling the hidden field see success, but nothing is kept.
    expect((await post(id, 'contact', { message: 'spam', _gotcha: 'x' })).statusCode).toBe(200);
    // A thank-you page of the site itself; other addresses are ignored.
    const next = await post(id, 'contact', {
      message: 'again',
      _next: 'https://alice.kotobacms.test/thanks.html',
    });
    expect(next.statusCode).toBe(303);
    expect(next.headers.location).toBe('https://alice.kotobacms.test/thanks.html');
    const elsewhere = await post(id, 'contact', { message: 'x', _next: 'https://evil.example/' });
    expect(elsewhere.statusCode).toBe(200);

    const inbox = (await alice.get(`/api/sites/${id}/inbox`)).json();
    expect(inbox.unread).toBe(3);
    const first = inbox.messages.find((m: { email: string | null }) => m.email);
    expect(first).toMatchObject({
      formId: 'contact',
      fields: [
        ['name', 'Eve <script>'],
        ['email', 'eve@example.org'],
        ['message', 'Hello\nthere'],
      ],
      email: 'eve@example.org',
      page: 'https://alice.kotobacms.test/contact.html',
      readAt: null,
    });
    expect(JSON.stringify(inbox)).not.toContain('spam');
  });

  it('lets members read and delete messages, nobody else', async () => {
    const { alice, id } = await liveSite();
    await post(id, 'contact', { message: 'one' });
    const bob = await user('bob');
    expect((await bob.get(`/api/sites/${id}/inbox`)).statusCode).toBe(404);
    const [m] = (await alice.get(`/api/sites/${id}/inbox`)).json().messages;
    expect(
      (await alice.post(`/api/sites/${id}/inbox/read`, { ids: [m.id], read: true })).json(),
    ).toEqual({ changed: 1 });
    expect((await alice.get(`/api/sites/${id}/inbox/unread`)).json()).toEqual({ unread: 0 });
    expect((await bob.req('DELETE', `/api/sites/${id}/inbox/${m.id}`)).statusCode).toBe(404);
    expect((await alice.req('DELETE', `/api/sites/${id}/inbox/${m.id}`)).statusCode).toBe(200);
    expect((await alice.get(`/api/sites/${id}/inbox`)).json().messages).toEqual([]);

    // Kept for a year, then the daily job deletes them.
    await post(id, 'contact', { message: 'two' });
    const later = (days: number) => ({
      db: database.db,
      now: () => new Date(clock.getTime() + days * 24 * 60 * 60 * 1000),
    });
    expect(await cleanupSubmissions(later(364))).toBe(0);
    expect(await cleanupSubmissions(later(366))).toBe(1);
  });

  it('limits how often one visitor can send', async () => {
    const { id } = await liveSite();
    const codes = [];
    for (let i = 0; i < 6; i++)
      codes.push(
        (await post(id, 'contact', { message: `m${i}` }, { 'x-forwarded-for': '203.0.113.5' }))
          .statusCode,
      );
    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
  });

  const report = (fields: Record<string, string>, ip: string) =>
    app.inject({
      method: 'POST',
      url: '/report',
      headers: {
        host: FORMS,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': ip,
      },
      payload: new URLSearchParams(fields).toString(),
    });

  it('takes reports and puts a site under re-review after enough reporters', async () => {
    const { id } = await liveSite();
    const form = await app.inject({
      method: 'GET',
      url: '/report?host=alice.kotobacms.test',
      headers: { host: FORMS },
    });
    expect(form.statusCode).toBe(200);
    expect(form.body).toContain('value="alice.kotobacms.test"');

    const host = 'https://alice.kotobacms.test/about.html';
    expect(
      (await report({ host: 'nobody.kotobacms.test', reason: 'spam' }, '192.0.2.1')).statusCode,
    ).toBe(400);
    expect((await report({ host, reason: 'nonsense' }, '192.0.2.1')).statusCode).toBe(400);
    // The same visitor reporting twice counts once.
    for (const ip of ['192.0.2.1', '192.0.2.1', '192.0.2.2']) {
      const res = await report({ host, reason: 'phishing', text: 'Asks for bank logins' }, ip);
      expect(res.statusCode).toBe(200);
    }
    const flags = async () =>
      (await database.db.select().from(schema.sites).where(eq(schema.sites.id, id)))[0]!.reReview;
    expect(await flags()).toBe(false);
    await report({ host, reason: 'phishing', email: 'r@example.org' }, '192.0.2.3');
    expect(await flags()).toBe(true);
    expect(mailer.last('alice@example.com')!.subject).toBe(
      '"Alice writes" was reported by visitors',
    );

    const events = await database.db
      .select()
      .from(schema.moderationEvents)
      .where(eq(schema.moderationEvents.kind, 'visitor_report'));
    expect(events).toHaveLength(4);
    expect(JSON.stringify(events)).not.toContain('192.0.2.');
    expect(JSON.stringify(events)).toContain('reporter: r@example.org');
  });
});
