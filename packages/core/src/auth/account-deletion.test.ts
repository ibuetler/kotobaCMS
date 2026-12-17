import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { loadConfig } from '../config.js';
import type { Database } from '../db/client.js';
import {
  auditLog,
  featureRequests,
  sessions,
  siteMembers,
  sites,
  tokenLedger,
  users,
} from '../db/schema.js';
import { MemoryMailer } from '../mailer.js';
import { purgeDeletedSites } from '../sites/deletion.js';
import { createTestDatabase, truncateAll } from '../testing.js';
import {
  deleteAccountAsAdmin,
  deleteOwnAccount,
  listDeletedAccounts,
  purgeDeletedAccounts,
  restoreAccount,
  sendAccountPurgeNotices,
} from './account-deletion.js';
import { loginWithPassword, registerUser } from './accounts.js';
import { createAuthContext, type AuthContext } from './context.js';
import { createSession, type SessionUser } from './sessions.js';
import { totpCode, totpStep } from './totp.js';
import { beginTotpSetup, confirmTotpSetup } from './twofactor.js';

const url = process.env.TEST_DATABASE_URL;
const silent = { info() {}, warn() {}, error() {} };
const meta = { ip: '203.0.113.7', userAgent: 'vitest' };
const flush = () => new Promise((r) => setTimeout(r, 0));
const DAY = 24 * 60 * 60 * 1000;
const PASSWORD = 'tangerine-violin-42';

describe.skipIf(!url)('account deletion (integration)', () => {
  let database: Database;
  let mailer: MemoryMailer;
  let ctx: AuthContext;
  let clock: Date;
  let dataDir: string;

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await database?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await truncateAll(database);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-account-'));
    mailer = new MemoryMailer();
    clock = new Date('2026-12-14T12:00:00Z');
    const config = loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
      DATA_DIR: dataDir,
    });
    ctx = createAuthContext({ db: database.db, config, mailer, log: silent, now: () => clock });
  });

  async function user(username: string): Promise<SessionUser> {
    const r = await registerUser(
      ctx,
      { username, email: `${username}@example.com`, password: PASSWORD, acceptTerms: true },
      meta,
    );
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.user;
  }
  async function site(name: string, members: [SessionUser, 'owner' | 'editor'][]) {
    const [row] = await database.db
      .insert(sites)
      .values({
        name,
        profile: 'blog',
        palette: {} as never,
        status: 'live',
        createdBy: members[0]![0].id,
      })
      .returning({ id: sites.id });
    await database.db
      .insert(siteMembers)
      .values(members.map(([u, role]) => ({ siteId: row!.id, userId: u.id, role })));
    return row!.id;
  }
  const status = async (id: string) =>
    (await database.db.select().from(sites).where(eq(sites.id, id)))[0]?.status;
  const memberIds = async (id: string) =>
    (await database.db.select().from(siteMembers).where(eq(siteMembers.siteId, id)))
      .map((m) => m.userId)
      .sort();

  it('deletes alone-owned sites, leaves shared ones and can be undone by a superadmin', async () => {
    const alice = await user('alice');
    const bob = await user('bob');
    const carol = await user('carol');
    const own = await site('Alice alone', [
      [alice, 'owner'],
      [bob, 'editor'],
    ]);
    const shared = await site('Shared', [
      [alice, 'owner'],
      [bob, 'owner'],
    ]);
    const helping = await site('Carol', [
      [carol, 'owner'],
      [alice, 'editor'],
    ]);
    await createSession(ctx, alice.id, 'active', meta);

    expect(await deleteOwnAccount(ctx, alice, { password: 'nope' }, meta)).toEqual({
      ok: false,
      error: 'wrong_password',
    });
    const result = await deleteOwnAccount(ctx, alice, { password: PASSWORD }, meta);
    expect(result).toMatchObject({
      ok: true,
      deletedSites: [own],
      leftSites: expect.arrayContaining([shared, helping]),
      purgeAt: new Date('2027-01-13T12:00:00Z'),
    });

    expect(await status(own)).toBe('deleted');
    expect(await status(shared)).toBe('live');
    expect(await memberIds(shared)).toEqual([bob.id]);
    expect(await memberIds(helping)).toEqual([carol.id]);
    expect(await database.db.select().from(sessions).where(eq(sessions.userId, alice.id))).toEqual(
      [],
    );
    expect((await loginWithPassword(ctx, 'alice', PASSWORD, meta)).status).toBe('invalid');
    await flush();
    const mail = mailer.last('alice@example.com')!;
    expect(mail.subject).toBe('Your kotobaCMS account was deleted');
    expect(mail.text).toContain('Alice alone');
    expect(mail.text).toContain('January 13, 2027');
    expect((await listDeletedAccounts(ctx.db, clock)).map((u) => u.username)).toEqual(['alice']);

    // A site Alice had deleted herself earlier is not brought back with the account.
    const admin = { id: carol.id };
    const restored = await restoreAccount(ctx, admin, alice.id, meta);
    expect(restored).toEqual({ ok: true, restoredSites: [own] });
    expect(await status(own)).toBe('live');
    expect((await loginWithPassword(ctx, 'alice', PASSWORD, meta)).status).toBe('ok');
  });

  it('asks for a second factor when two-factor authentication is on', async () => {
    const alice = await user('alice');
    const setup = await beginTotpSetup(ctx, alice);
    if (!setup.ok) throw new Error();
    const enabled = await confirmTotpSetup(
      ctx,
      alice,
      totpCode(setup.secret, totpStep(clock)),
      meta,
    );
    if (!enabled.ok || !enabled.recoveryCodes) throw new Error();
    const input = { password: PASSWORD };
    expect(await deleteOwnAccount(ctx, alice, input, meta)).toEqual({
      ok: false,
      error: 'code_required',
    });
    expect(await deleteOwnAccount(ctx, alice, { ...input, code: '123456' }, meta)).toEqual({
      ok: false,
      error: 'wrong_code',
    });
    const done = await deleteOwnAccount(
      ctx,
      alice,
      { ...input, code: enabled.recoveryCodes[0]! },
      meta,
    );
    expect(done.ok).toBe(true);
  });

  it('keeps superadmins, lets a superadmin delete others', async () => {
    const root = await user('olga');
    await database.db.update(users).set({ isSuperadmin: true }).where(eq(users.id, root.id));
    const superRoot = { ...root, isSuperadmin: true };
    expect(await deleteOwnAccount(ctx, superRoot, { password: PASSWORD }, meta)).toEqual({
      ok: false,
      error: 'superadmin',
    });
    const bob = await user('bob');
    expect(await deleteAccountAsAdmin(ctx, bob, root.id, meta)).toEqual({
      ok: false,
      error: 'superadmin',
    });
    expect((await deleteAccountAsAdmin(ctx, root, bob.id, meta)).ok).toBe(true);
    await flush();
    expect(mailer.last('bob@example.com')!.text).toContain('deleted by the operator');
    expect(await deleteAccountAsAdmin(ctx, root, bob.id, meta)).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('reminds three days before and then removes the account for good', async () => {
    const alice = await user('alice');
    const bob = await user('bob');
    const own = await site('Alice alone', [[alice, 'owner']]);
    await database.db.insert(tokenLedger).values({
      siteId: own,
      userId: alice.id,
      kind: 'chat',
      provider: 'openai',
      model: 'm',
      inputTokens: 5,
      outputTokens: 5,
    });
    const [request] = await database.db
      .insert(featureRequests)
      .values({ userId: alice.id, title: 'Dark mode', body: 'Please' })
      .returning({ id: featureRequests.id });
    const images = path.join(dataDir, 'requests', request!.id);
    await mkdir(images, { recursive: true });
    await writeFile(path.join(images, 'x'), 'img');
    await deleteOwnAccount(ctx, alice, { password: PASSWORD }, meta);
    const start = clock;
    const at = (days: number) => ({
      db: database.db,
      mailer,
      config: { DATA_DIR: dataDir },
      now: () => new Date(start.getTime() + days * DAY),
    });

    expect(await sendAccountPurgeNotices(at(26))).toBe(0);
    expect(await sendAccountPurgeNotices(at(27.5))).toBe(1);
    expect(mailer.last('alice@example.com')!.subject).toBe(
      'Your deleted kotobaCMS account is removed soon',
    );
    expect(await sendAccountPurgeNotices(at(28))).toBe(0);

    expect(await purgeDeletedAccounts(at(29))).toEqual([]);
    expect(await purgeDeletedAccounts(at(31))).toEqual([alice.id]);
    expect(await purgeDeletedSites(at(31))).toEqual([own]);
    expect(await database.db.select().from(users).where(eq(users.id, alice.id))).toEqual([]);
    expect(await database.db.select().from(featureRequests)).toEqual([]);
    expect(existsSync(images)).toBe(false);
    // Usage and audit stay, without the person.
    const ledger = await database.db.select().from(tokenLedger);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.userId).toBeNull();
    const trail = await database.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'user.delete'));
    expect(trail[0]?.actorUserId).toBeNull();
    expect(await restoreAccount(ctx, bob, alice.id, meta)).toEqual({
      ok: false,
      error: 'not_found',
    });
  });
});
