import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import tar from 'tar-stream';
import {
  buildExport,
  git,
  gitCommitAll,
  gitInit,
  loadConfig,
  MemoryMailer,
  schema,
  siteRepoDir,
  type Database,
  type JobQueue,
} from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { buildServer } from '../server.js';
import { Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Reads a .kotoba archive into name → bytes. */
async function untar(gz: Buffer) {
  const out = new Map<string, Buffer>();
  const extract = tar.extract();
  const done = (async () => {
    for await (const entry of extract) {
      const chunks: Buffer[] = [];
      for await (const c of entry as AsyncIterable<Buffer>) chunks.push(c);
      out.set(entry.header.name, Buffer.concat(chunks));
    }
  })();
  extract.end(gunzipSync(gz));
  await done;
  return out;
}

/** Packs entries; `sums` adds a matching SHA256SUMS. */
async function packTar(
  files: Map<string, Buffer>,
  opts: { sums?: boolean; link?: string } = {},
): Promise<Buffer> {
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  pack.on('data', (c) => void chunks.push(c as Buffer));
  const ended = new Promise<void>((r) => pack.on('end', () => r()));
  const entries = new Map(files);
  if (opts.sums) {
    entries.delete('SHA256SUMS');
    const lines = [...entries].map(([n, d]) => `${sha(d)}  ${n}`);
    entries.set('SHA256SUMS', Buffer.from(`${lines.join('\n')}\n`));
  }
  for (const [name, data] of entries) pack.entry({ name }, data);
  if (opts.link) pack.entry({ name: opts.link, type: 'symlink', linkname: '/etc/passwd' });
  pack.finalize();
  await ended;
  return gzipSync(Buffer.concat(chunks));
}

describe.skipIf(!url)('site backups (integration)', { timeout: 30_000 }, () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let dataDir: string;
  let sent: { name: string; data: Record<string, unknown> }[];
  const clock = new Date('2026-12-16T12:00:00Z');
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
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-backups-'));
    mailer = new MemoryMailer();
    sent = [];
    const jobs: JobQueue = {
      send: async (name, data) => void sent.push({ name, data }),
      stop: async () => {},
    };
    app = await buildServer({
      config: config(),
      database,
      editorDist: '/nonexistent',
      mailer,
      jobs,
      now: () => clock,
    });
  });

  async function member(name: string) {
    const c = await new Client(app).boot();
    await c.post('/api/auth/register', {
      username: name,
      email: `${name}@example.com`,
      password: 'tangerine-violin-42',
      acceptTerms: true,
    });
    await flush();
    const token = /token=([\w-]+)/.exec(mailer.last()!.text)![1];
    await c.post('/api/auth/verify-email', { token });
    return c;
  }

  /** A site with an approved image used on a second page, and a backup of it. */
  async function exportedSite() {
    const c = await member('alice');
    const created = await c.post('/api/sites', {
      name: 'Alice Bakes',
      label: 'alice',
      profile: 'blog',
      palette: { presetId: 'ocean' },
      contentLanguage: 'en',
    });
    const siteId = created.json().site.id as string;
    const up = await c.upload(`/api/sites/${siteId}/media`, 'cake.jpg', JPEG);
    const mediaId = up.json().media.id as string;
    await database.db
      .update(schema.media)
      .set({ status: 'approved', alt: 'A lemon cake' })
      .where(eq(schema.media.id, mediaId));
    const repo = siteRepoDir(dataDir, siteId);
    await writeFile(
      path.join(repo, 'cakes.html'),
      `<h1>Lemon cake</h1><img src="/media/${mediaId}/w640.webp" alt="A lemon cake">`,
    );
    await gitCommitAll(repo, 'Add the cakes page', { name: 'alice', email: 'a@users.test' });

    const res = await c.post(`/api/sites/${siteId}/exports`, { includeChat: true });
    expect(res.statusCode).toBe(202);
    const exportId = res.json().export.id as string;
    expect(sent.at(-1)).toEqual({ name: 'site-export', data: { exportId } });
    expect((await c.post(`/api/sites/${siteId}/exports`, {})).json().error).toBe('export_running');
    const log = { error: (obj: object) => console.error(obj) };
    await buildExport(
      { db: database.db, config: config(), mailer, log, now: () => clock },
      exportId,
    );
    await flush();
    expect(mailer.last()!.subject).toContain('backup of "Alice Bakes" is ready');

    const list = await c.get(`/api/sites/${siteId}/exports`);
    expect(list.json().exports[0]).toMatchObject({ id: exportId, status: 'ready' });
    const dl = await c.get(`/api/sites/${siteId}/exports/${exportId}/download`);
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toBe(
      'attachment; filename="alice-bakes-2026-12-16.kotoba.tar.gz"',
    );
    return { c, siteId, mediaId, archive: dl.rawPayload };
  }

  const importAs = (c: Client, label: string, data: Buffer, name?: string) =>
    c.form('/api/sites/import', { label, ...(name ? { name } : {}) }, [
      { name: 'file', filename: 'backup.kotoba', data },
    ]);

  it('exports a site and imports it as a new one', async () => {
    const { c, siteId, mediaId, archive } = await exportedSite();
    const files = await untar(archive);
    expect([...files.keys()]).toEqual([
      'manifest.json',
      'history.bundle',
      `media/${mediaId}`,
      'chat.json',
      'SHA256SUMS',
    ]);
    const manifest = JSON.parse(files.get('manifest.json')!.toString());
    expect(manifest).toMatchObject({
      format: 'kotoba-backup',
      version: 1,
      site: { name: 'Alice Bakes', profile: 'blog', contentLanguage: 'en' },
      members: [{ email: 'alice@example.com', role: 'owner' }],
      media: [{ id: mediaId, alt: 'A lemon cake', format: 'jpeg' }],
    });

    // Another user, another site: everything new.
    const bob = await member('bob');
    sent.length = 0;
    const res = await importAs(bob, 'bobs-copy', archive, 'Bob Bakes');
    expect(res.statusCode, res.body).toBe(201);
    const site = res.json().site;
    expect(site).toMatchObject({ name: 'Bob Bakes', status: 'draft', role: 'owner' });
    expect(site.hostname).toBe('bobs-copy.kotobacms.test');

    const [image] = await database.db
      .select()
      .from(schema.media)
      .where(eq(schema.media.siteId, site.id));
    expect(image).toMatchObject({ status: 'pending', alt: 'A lemon cake', format: 'jpeg' });
    expect(image!.id).not.toBe(mediaId);
    expect(sent).toEqual([{ name: 'media-process', data: { mediaId: image!.id } }]);

    const repo = siteRepoDir(dataDir, site.id);
    const page = await readFile(path.join(repo, 'cakes.html'), 'utf8');
    expect(page).toContain(`/media/${image!.id}/w640.webp`);
    const log = (await git(repo, ['log', '--format=%an|%s'])).trim().split('\n');
    expect(log[0]).toBe('alice|Add the cakes page');
    expect(log).toHaveLength(2);
    // The source site is untouched, and the importer is not a member of it.
    expect((await bob.get(`/api/sites/${siteId}`)).statusCode).toBe(404);
    expect((await c.get(`/api/sites/${siteId}`)).statusCode).toBe(200);
    expect((await importAs(bob, 'bobs-copy', archive)).json().error).toBe('site_taken');
  });

  it('refuses damaged and unsafe archives', async () => {
    const { archive } = await exportedSite();
    const bob = await member('bob');
    const files = await untar(archive);
    const err = async (data: Buffer) => (await importAs(bob, 'evil', data)).json();

    // A changed file that SHA256SUMS does not match.
    const tampered = new Map(files);
    tampered.set('manifest.json', Buffer.from(files.get('manifest.json')!.toString() + ' '));
    expect((await err(await packTar(tampered))).error).toBe('import_checksum');

    // Links and unknown entries.
    expect((await err(await packTar(files, { sums: true, link: 'media/x' }))).error).toBe(
      'import_invalid',
    );
    const extra = new Map(files).set('../../etc/cron.d/x', Buffer.from('boom'));
    expect((await err(await packTar(extra, { sums: true }))).error).toBe('import_invalid');

    // A history with a file type a site may not contain.
    const work = await mkdtemp(path.join(tmpdir(), 'kotoba-evil-'));
    const repo = path.join(work, 'repo');
    await mkdir(repo);
    await gitInit(repo);
    await writeFile(path.join(repo, 'index.html'), '<h1>Hi</h1>');
    await writeFile(path.join(repo, 'shell.php'), '<?php system($_GET["c"]);');
    await gitCommitAll(repo, 'evil', { name: 'x', email: 'x@x' });
    await git(repo, ['bundle', 'create', path.join(work, 'b.bundle'), 'draft']);
    const evil = new Map(files).set('history.bundle', await readFile(path.join(work, 'b.bundle')));
    const res = await err(await packTar(evil, { sums: true }));
    expect(res.error).toBe('import_invalid');
    expect(res.detail).toContain('shell.php');

    // A link inside the history.
    const repo2 = path.join(work, 'repo2');
    await mkdir(repo2);
    await gitInit(repo2);
    await symlink('/etc/passwd', path.join(repo2, 'passwd.txt'));
    await gitCommitAll(repo2, 'link', { name: 'x', email: 'x@x' });
    await git(repo2, ['bundle', 'create', path.join(work, 'c.bundle'), 'draft']);
    const linked = new Map(files).set(
      'history.bundle',
      await readFile(path.join(work, 'c.bundle')),
    );
    expect((await err(await packTar(linked, { sums: true }))).detail).toContain('passwd.txt');
    await rm(work, { recursive: true, force: true });

    expect((await err(Buffer.from('not an archive'))).error).toBe('import_invalid');
    // Nothing was created.
    const sites = await database.db.select().from(schema.sites);
    expect(sites).toHaveLength(1);
  });

  it('keeps backups to owners', async () => {
    const { siteId } = await exportedSite();
    const bob = await member('bob');
    expect((await bob.get(`/api/sites/${siteId}/exports`)).statusCode).toBe(404);
    expect((await bob.post(`/api/sites/${siteId}/exports`, {})).statusCode).toBe(404);
  });
});
