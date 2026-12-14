import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { contrastProblems } from '@kotoba/shared';
import { loadConfig } from '../config.js';
import type { Database } from '../db/client.js';
import { bannedWords, hostnames, siteMembers, sites, users } from '../db/schema.js';
import { MemoryMailer } from '../mailer.js';
import { createTestDatabase, truncateAll } from '../testing.js';
import { createAuthContext, type AuthContext } from '../auth/context.js';
import type { SessionUser } from '../auth/sessions.js';
import { git } from './git.js';
import { checkSiteLabel } from './hostnames.js';
import { createPreviewToken, verifyPreviewToken } from './preview-token.js';
import { ProfileCatalog } from './profiles.js';
import {
  checkLabelAvailability,
  createSite,
  getSiteForUser,
  listSitesForUser,
  type CreateSiteInput,
} from './service.js';
import { renderTemplate, siteRepoDir } from './workspace.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const catalog = new ProfileCatalog(
  path.join(repoRoot, 'profiles'),
  path.join(repoRoot, 'presets/colors.json'),
);

describe('profiles and presets', () => {
  it('loads the four v1 profiles in order', () => {
    expect(catalog.profiles.map((p) => p.id)).toEqual(['blog', 'product', 'company', 'portfolio']);
    expect(catalog.presets).toHaveLength(8);
  });

  it('colors previews and leaves no placeholders', () => {
    const svg = catalog.previewSvg('blog', {
      bg: '#ffffff',
      surface: '#ffffff',
      text: '#000000',
      muted: '#555555',
      border: '#dddddd',
      primary: '#c2410c',
      onPrimary: '#ffffff',
      accent: '#0369a1',
    })!;
    expect(svg).toContain('#c2410c');
    expect(svg).not.toContain('{{');
  });
});

describe('hostname labels', () => {
  it.each([
    ['mysite', null],
    ['my-site-2', null],
    ['a', null],
    ['ab', 'invalid'],
    ['-site', 'invalid'],
    ['site-', 'invalid'],
    ['my--site', 'invalid'],
    ['MySite', 'invalid'],
    ['x'.repeat(33), 'invalid'],
    ['preview', 'reserved'],
    ['app', 'reserved'],
  ])('%s -> %s', (label, expected) => {
    expect(checkSiteLabel(label)).toBe(expected);
  });
});

describe('templates', () => {
  it('escapes values and keeps unknown placeholders', () => {
    expect(
      renderTemplate('<h1>{{site.name}}</h1>{{other}}', { 'site.name': '<b>"Tom & Jerry"</b>' }),
    ).toBe('<h1>&lt;b&gt;&quot;Tom &amp; Jerry&quot;&lt;/b&gt;</h1>{{other}}');
  });
});

describe('preview tokens', () => {
  const secret = 'x'.repeat(32);
  const claims = {
    siteId: '11111111-1111-1111-1111-111111111111',
    userId: 'u1',
    expiresAt: new Date('2030-01-01T00:00:00Z'),
  };
  it('round-trips and rejects tampering, other secrets and expiry', () => {
    const token = createPreviewToken(claims, secret);
    expect(token).toMatch(/^[\w-]+\.[\w-]+$/);
    expect(verifyPreviewToken(token, secret, new Date('2029-12-31T00:00:00Z'))).toEqual(claims);
    expect(verifyPreviewToken(token, 'y'.repeat(32))).toBeNull();
    expect(verifyPreviewToken(token, secret, new Date('2030-01-02T00:00:00Z'))).toBeNull();
    const [p, s] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ s: 'other', u: 'u1', e: 1893456000 })).toString(
      'base64url',
    );
    expect(verifyPreviewToken(`${forged}.${s}`, secret, new Date('2029-01-01'))).toBeNull();
    expect(verifyPreviewToken(`${p}.${s}.x`, secret, new Date('2029-01-01'))).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('site service (integration)', () => {
  let database: Database;
  let ctx: AuthContext;
  let dataDir: string;
  let alice: SessionUser;
  let bob: SessionUser;
  const meta = { ip: '203.0.113.9', userAgent: 'vitest' };
  const input = (over: Partial<CreateSiteInput> = {}): CreateSiteInput => ({
    name: 'Alice & Co <Blog>',
    label: 'alice-blog',
    profile: 'blog',
    palette: { presetId: 'ocean' },
    description: 'Notes about "things"',
    contentLanguage: 'de',
    ...over,
  });

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await database?.close();
  });
  beforeEach(async () => {
    await truncateAll(database);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-sites-'));
    const config = loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
      DATA_DIR: dataDir,
      SITES_PER_USER_LIMIT: '2',
    });
    ctx = createAuthContext({
      db: database.db,
      config,
      mailer: new MemoryMailer(),
      log: { info() {}, warn() {}, error() {} },
    });
    [alice] = (await database.db
      .insert(users)
      .values({ username: 'alice', email: 'alice@example.com', emailVerifiedAt: new Date() })
      .returning()) as [SessionUser];
    [bob] = (await database.db
      .insert(users)
      .values({ username: 'bob', email: 'bob@example.com', emailVerifiedAt: new Date() })
      .returning()) as [SessionUser];
  });

  it('creates a site with owner, reserved hostname and a committed workspace', async () => {
    const r = await createSite(ctx, catalog, alice, input(), meta);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.site).toMatchObject({
      name: 'Alice & Co <Blog>',
      status: 'draft',
      profile: 'blog',
      contentLanguage: 'de',
    });
    expect(contrastProblems(r.site.palette.light as never)).toEqual([]);

    const [member] = await database.db.select().from(siteMembers);
    expect(member).toMatchObject({ siteId: r.site.id, userId: alice.id, role: 'owner' });
    const [host] = await database.db.select().from(hostnames);
    expect(host).toMatchObject({
      hostname: 'alice-blog.kotobacms.test',
      kind: 'platform',
      status: 'reserved',
      isPrimary: true,
    });

    const dir = siteRepoDir(dataDir, r.site.id);
    const index = await readFile(path.join(dir, 'index.html'), 'utf8');
    expect(index).toContain('<html lang="de">');
    expect(index).toContain('Alice &amp; Co &lt;Blog&gt;');
    expect(index).toContain('Notes about &quot;things&quot;');
    expect(index).not.toMatch(/\{\{[\w.]+\}\}/);
    expect(await readFile(path.join(dir, 'assets/theme.css'), 'utf8')).toContain(
      '--color-primary:',
    );
    expect(existsSync(path.join(dir, 'posts/welcome.html'))).toBe(true);

    const log = await git(dir, ['log', '--format=%an <%ae>|%s']);
    expect(log.trim()).toBe(
      `alice <${alice.id}@users.kotobacms.test>|Create site from the Blog profile`,
    );
    expect((await git(dir, ['status', '--porcelain'])).trim()).toBe('');
  });

  it('accepts a custom primary color', async () => {
    const r = await createSite(
      ctx,
      catalog,
      alice,
      input({ palette: { primary: '#FFFF00' } }),
      meta,
    );
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.site.palette.presetId).toBeNull();
    expect(contrastProblems(r.site.palette.dark as never)).toEqual([]);
  });

  it('validates input and enforces unique labels', async () => {
    expect(await createSite(ctx, catalog, alice, input({ label: 'app' }), meta)).toMatchObject({
      error: { field: 'label', code: 'reserved' },
    });
    expect(await createSite(ctx, catalog, alice, input({ profile: 'nope' }), meta)).toMatchObject({
      error: { field: 'profile' },
    });
    expect(
      await createSite(ctx, catalog, alice, input({ palette: { presetId: 'nope' } }), meta),
    ).toMatchObject({ error: { field: 'palette' } });
    expect(
      await createSite(ctx, catalog, alice, input({ palette: { primary: 'red' } }), meta),
    ).toMatchObject({ error: { field: 'palette' } });
    expect(await createSite(ctx, catalog, alice, input({ name: '  ' }), meta)).toMatchObject({
      error: { field: 'name' },
    });
    expect(
      await createSite(ctx, catalog, alice, input({ contentLanguage: 'english' }), meta),
    ).toMatchObject({ error: { field: 'contentLanguage' } });

    expect((await createSite(ctx, catalog, alice, input(), meta)).ok).toBe(true);
    expect(await createSite(ctx, catalog, bob, input({ label: 'Alice-Blog' }), meta)).toMatchObject(
      { error: { field: 'label', code: 'taken' } },
    );
    expect(await checkLabelAvailability(ctx, 'alice-blog')).toEqual({
      available: false,
      reason: 'taken',
    });
    expect(await checkLabelAvailability(ctx, 'free-label')).toEqual({ available: true });
  });

  it('requires a verified email and enforces the per-user limit', async () => {
    const unverified = { ...alice, emailVerifiedAt: null };
    expect(await createSite(ctx, catalog, unverified, input(), meta)).toMatchObject({
      error: { code: 'email_unverified' },
    });
    expect((await createSite(ctx, catalog, alice, input({ label: 'one' }), meta)).ok).toBe(true);
    expect((await createSite(ctx, catalog, alice, input({ label: 'two' }), meta)).ok).toBe(true);
    expect(await createSite(ctx, catalog, alice, input({ label: 'three' }), meta)).toMatchObject({
      error: { code: 'site_limit' },
    });
    const admin = { ...alice, isSuperadmin: true };
    expect((await createSite(ctx, catalog, admin, input({ label: 'four' }), meta)).ok).toBe(true);
  });

  it('blocks banned words in label and name', async () => {
    await database.db.insert(bannedWords).values({ term: 'casino', match: 'substring' });
    expect(
      await createSite(ctx, catalog, alice, input({ label: 'best-casino' }), meta),
    ).toMatchObject({ error: { field: 'label', code: 'banned' } });
    expect(await createSite(ctx, catalog, alice, input({ name: 'My Casino' }), meta)).toMatchObject(
      { error: { field: 'name', code: 'banned' } },
    );
  });

  it('only lets members (and the superadmin) open a site', async () => {
    const r = await createSite(ctx, catalog, alice, input(), meta);
    if (!r.ok) throw new Error();
    expect((await getSiteForUser(ctx, alice, r.site.id))?.role).toBe('owner');
    expect(await getSiteForUser(ctx, bob, r.site.id)).toBeNull();
    expect((await getSiteForUser(ctx, { ...bob, isSuperadmin: true }, r.site.id))?.role).toBe(
      'superadmin',
    );
    expect(await getSiteForUser(ctx, alice, 'not-a-uuid')).toBeNull();
    expect((await listSitesForUser(ctx, alice.id)).map((s) => s.hostname)).toEqual([
      'alice-blog.kotobacms.test',
    ]);
    expect(await listSitesForUser(ctx, bob.id)).toEqual([]);

    await database.db.update(sites).set({ status: 'deleted' }).where(eq(sites.id, r.site.id));
    expect(await getSiteForUser(ctx, alice, r.site.id)).toBeNull();
  });
});
