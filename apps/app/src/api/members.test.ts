import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { loadConfig, MemoryMailer, schema, type Database } from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { buildServer } from '../server.js';
import { Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('site members and invitations (integration)', () => {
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
      REGISTRATION: 'closed',
      REGISTRATION_ALLOWLIST:
        'alice@example.com,carol@example.com,bob@example.com,dave@example.com',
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

  const inviteToken = (to: string) => /token=([\w-]+)/.exec(mailer.last(to)!.text)![1]!;

  it('invites by email, lets the invited address register and join', async () => {
    const alice = await user('alice');
    const id = (await alice.post('/api/sites', site)).json().site.id as string;
    const early = await new Client(app).boot();

    // Registration is invite-only: an invitation does not open it for anyone else.
    const outsider = await alice.post(`/api/sites/${id}/invitations`, {
      email: 'zed@example.com',
      role: 'editor',
    });
    expect(outsider.statusCode).toBe(422);
    expect(outsider.json().error).toBe('invite_registration_closed');
    expect(mailer.last('zed@example.com')).toBeUndefined();
    const refused = await early.post('/api/auth/register', {
      username: 'zed',
      email: 'zed@example.com',
      password: 'tangerine-violin-42',
      acceptTerms: true,
    });
    expect(refused.json().error).toBe('not_invited');

    const sent = await alice.post(`/api/sites/${id}/invitations`, {
      email: 'Bob@Example.com',
      role: 'editor',
    });
    expect(sent.statusCode).toBe(200);
    await flush();
    expect(mailer.last('bob@example.com')!.subject).toBe('alice invited you to "Alice writes"');
    const token = inviteToken('bob@example.com');

    const info = await early.post('/api/invitations/info', { token });
    expect(info.json().invitation).toMatchObject({
      siteName: 'Alice writes',
      role: 'editor',
      email: 'bob@example.com',
      invitedBy: 'alice',
    });

    // Carol (another account) cannot use Bob's link.
    const carol = await user('carol');
    expect((await carol.post('/api/invitations/accept', { token })).json().error).toBe(
      'invitation_wrong_email',
    );

    const bob = await user('bob');
    expect((await bob.post('/api/invitations/accept', { token })).json()).toEqual({ siteId: id });
    expect((await bob.get(`/api/sites/${id}`)).json().site.role).toBe('editor');
    // Used once.
    expect((await bob.post('/api/invitations/accept', { token })).statusCode).toBe(404);

    const members = (await bob.get(`/api/sites/${id}/members`)).json();
    expect(members.canManage).toBe(false);
    expect(
      members.members.map((m: { username: string; email: string | null }) => [m.username, m.email]),
    ).toEqual([
      ['alice', null],
      ['bob', 'bob@example.com'],
    ]);
    expect(
      (await bob.post(`/api/sites/${id}/invitations`, { email: 'x@example.com', role: 'owner' }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await alice.post(`/api/sites/${id}/invitations`, {
          email: 'bob@example.com',
          role: 'owner',
        })
      ).json().error,
    ).toBe('already_member');
  });

  it('keeps at least one owner and lets members leave', async () => {
    const alice = await user('alice');
    const id = (await alice.post('/api/sites', site)).json().site.id as string;
    const aliceId = (await alice.get('/api/auth/session')).json().user.id as string;
    await alice.post(`/api/sites/${id}/invitations`, {
      email: 'carol@example.com',
      role: 'editor',
    });
    await flush();
    const token = inviteToken('carol@example.com');
    const carol = await user('carol');
    await carol.post('/api/invitations/accept', { token });
    const carolId = (await carol.get('/api/auth/session')).json().user.id as string;

    const role = (c: Client, userId: string, r: string) =>
      c.req('PATCH', `/api/sites/${id}/members/${userId}`, { role: r });
    expect((await role(alice, aliceId, 'editor')).json().error).toBe('last_owner');
    expect((await alice.req('DELETE', `/api/sites/${id}/members/${aliceId}`)).json().error).toBe(
      'last_owner',
    );
    expect((await role(carol, carolId, 'owner')).statusCode).toBe(403);
    expect((await role(alice, carolId, 'owner')).statusCode).toBe(200);
    // Now Alice may step down and leave.
    expect((await role(carol, aliceId, 'editor')).statusCode).toBe(200);
    expect((await alice.req('DELETE', `/api/sites/${id}/members/${aliceId}`)).statusCode).toBe(200);
    expect((await alice.get(`/api/sites/${id}`)).statusCode).toBe(404);

    // Invitations can be revoked.
    const inv = (
      await carol.post(`/api/sites/${id}/invitations`, {
        email: 'dave@example.com',
        role: 'editor',
      })
    ).json().invitation;
    expect((await carol.get(`/api/sites/${id}/members`)).json().invitations).toHaveLength(1);
    expect((await carol.req('DELETE', `/api/sites/${id}/invitations/${inv.id}`)).statusCode).toBe(
      200,
    );
    expect((await carol.get(`/api/sites/${id}/members`)).json().invitations).toEqual([]);

    const trail = await database.db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, id));
    expect(trail.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'site.member_invite',
        'site.member_join',
        'site.member_role',
        'site.member_leave',
        'site.member_invite_revoke',
      ]),
    );
  });
});
