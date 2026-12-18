import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import { and, asc, eq, inArray, lt } from 'drizzle-orm';
import tar from 'tar-stream';
import { z } from 'zod';
import { checkBanned } from '../auth/banned.js';
import type { AuthContext, RequestMeta } from '../auth/context.js';
import { emails } from '../auth/emails.js';
import type { SessionUser } from '../auth/sessions.js';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { chatMessages, media, siteExports, siteMembers, sites, users } from '../db/schema.js';
import { JOBS, type JobQueue } from '../media/jobs.js';
import { cleanFileName, sniffImageFormat } from '../media/sniff.js';
import { MEDIA_ID_RE, mediaOriginalPath } from '../media/storage.js';
import { visibleText } from '../publishing/snapshot.js';
import { git, gitInit, type GitAuthor } from './git.js';
import type { ProfileCatalog } from './profiles.js';
import { createSiteWith, type CreateSiteError, type SiteRow } from './service.js';
import { siteRepoDir } from './workspace.js';

const run = promisify(execFile);

export const BACKUP_FORMAT = 'kotoba-backup';
export const BACKUP_VERSION = 1;
/** A finished backup can be downloaded this long (EXP-1). */
export const EXPORT_TTL_MS = 24 * 60 * 60 * 1000;
/** Only the newest versions of a long history are imported. */
export const IMPORT_MAX_COMMITS = 1000;

export type ExportRow = typeof siteExports.$inferSelect;

export function exportFilePath(dataDir: string, exportId: string): string {
  if (!MEDIA_ID_RE.test(exportId)) throw new Error('invalid export id');
  return path.join(dataDir, 'exports', `${exportId}.kotoba`);
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

// ---- Export ------------------------------------------------------------------------

export interface ExportDeps {
  db: Db;
  config: Config;
  mailer: AuthContext['mailer'];
  log: { error(obj: object, msg?: string): void };
  now(): Date;
}

/** Queues a backup of a site (EXP-1); the worker builds it. */
export async function requestExport(
  deps: { db: Db; jobs: JobQueue; now(): Date },
  siteId: string,
  userId: string,
  includeChat: boolean,
): Promise<ExportRow> {
  const now = deps.now();
  const [row] = await deps.db
    .insert(siteExports)
    .values({
      siteId,
      requestedBy: userId,
      includeChat,
      createdAt: now,
      expiresAt: new Date(now.getTime() + EXPORT_TTL_MS),
    })
    .returning();
  await deps.jobs.send(JOBS.siteExport, { exportId: row!.id });
  return row!;
}

/** The manifest of a backup: everything about the site besides files and images. */
function manifestOf(
  site: SiteRow,
  members: { email: string; role: string }[],
  images: (typeof media.$inferSelect)[],
  exportedAt: Date,
  includeChat: boolean,
) {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    platform: 'kotobaCMS',
    exportedAt: exportedAt.toISOString(),
    site: {
      name: site.name,
      description: site.description,
      profile: site.profile,
      palette: site.palette,
      contentLanguage: site.contentLanguage,
      extraLanguages: site.extraLanguages,
      showcaseOptIn: site.showcaseOptIn,
    },
    /** For reference only: an import never adds members. */
    members,
    media: images.map((m) => ({
      id: m.id,
      name: m.name,
      alt: m.alt,
      format: m.format,
      width: m.width,
      height: m.height,
    })),
    forms: 'Contact forms are part of the pages; their messages are not included.',
    chat: includeChat,
  };
}

/** Builds one queued backup archive; called by the worker. */
export async function buildExport(deps: ExportDeps, exportId: string): Promise<void> {
  const [row] = await deps.db
    .select()
    .from(siteExports)
    .where(eq(siteExports.id, exportId))
    .limit(1);
  if (!row || row.status !== 'pending') return;
  const file = exportFilePath(deps.config.DATA_DIR, row.id);
  const tmpDir = path.join(deps.config.DATA_DIR, 'exports', `${row.id}.tmp`);
  try {
    const [site] = await deps.db.select().from(sites).where(eq(sites.id, row.siteId)).limit(1);
    if (!site || site.status === 'deleted') throw new Error('the site no longer exists');
    const members = await deps.db
      .select({ email: users.email, role: siteMembers.role })
      .from(siteMembers)
      .innerJoin(users, eq(users.id, siteMembers.userId))
      .where(eq(siteMembers.siteId, site.id))
      .orderBy(asc(siteMembers.createdAt));
    const images = await deps.db
      .select()
      .from(media)
      .where(and(eq(media.siteId, site.id), eq(media.status, 'approved')))
      .orderBy(asc(media.createdAt));

    await mkdir(tmpDir, { recursive: true });
    const bundle = path.join(tmpDir, 'history.bundle');
    await git(siteRepoDir(deps.config.DATA_DIR, site.id), ['bundle', 'create', bundle, 'draft']);

    const now = deps.now();
    const entries: { name: string; read: () => Promise<Buffer> }[] = [];
    const json = (v: unknown) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`);
    const kept = [];
    for (const image of images) {
      const original = mediaOriginalPath(deps.config.DATA_DIR, site.id, image.id);
      try {
        await stat(original);
      } catch {
        continue;
      }
      kept.push(image);
      entries.push({ name: `media/${image.id}`, read: () => readFile(original) });
    }
    const manifest = json(manifestOf(site, members, kept, now, row.includeChat));
    entries.unshift(
      { name: 'manifest.json', read: async () => manifest },
      { name: 'history.bundle', read: () => readFile(bundle) },
    );
    if (row.includeChat) {
      const chat = await deps.db
        .select({
          role: chatMessages.role,
          author: users.username,
          content: chatMessages.content,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .leftJoin(users, eq(users.id, chatMessages.userId))
        .where(eq(chatMessages.siteId, site.id))
        .orderBy(asc(chatMessages.createdAt))
        .limit(20_000);
      const data = json(chat);
      entries.push({ name: 'chat.json', read: async () => data });
    }

    const pack = tar.pack();
    const written = pipeline(
      pack,
      createGzip(),
      createWriteStream(`${file}.part`, { mode: 0o600 }),
    );
    const sums: string[] = [];
    const add = (name: string, data: Buffer) =>
      new Promise<void>((resolve, reject) => {
        pack.entry({ name, size: data.length, mode: 0o644, mtime: now }, data, (err) =>
          err ? reject(err) : resolve(),
        );
      });
    for (const entry of entries) {
      const data = await entry.read();
      sums.push(`${sha256(data)}  ${entry.name}`);
      await add(entry.name, data);
    }
    await add('SHA256SUMS', Buffer.from(`${sums.join('\n')}\n`));
    pack.finalize();
    await written;
    await rename(`${file}.part`, file);
    const { size } = await stat(file);

    const readyAt = deps.now();
    const expiresAt = new Date(readyAt.getTime() + EXPORT_TTL_MS);
    await deps.db
      .update(siteExports)
      .set({ status: 'ready', bytes: size, readyAt, expiresAt })
      .where(eq(siteExports.id, row.id));
    if (row.requestedBy) {
      const [user] = await deps.db
        .select({ email: users.email, username: users.username })
        .from(users)
        .where(and(eq(users.id, row.requestedBy), eq(users.status, 'active')))
        .limit(1);
      if (user)
        deps.mailer
          .send(
            emails.siteExportReady(user.email, user.username, {
              siteName: site.name,
              url: `${deps.config.appOrigin}/sites/${site.id}?panel=backup`,
              expiresAt,
            }),
          )
          .catch((err: unknown) => deps.log.error({ err }, 'email delivery failed'));
    }
  } catch (err) {
    deps.log.error({ err, exportId }, 'site export failed');
    await rm(`${file}.part`, { force: true });
    await deps.db
      .update(siteExports)
      .set({ status: 'failed', error: (err as Error).message.slice(0, 300) })
      .where(eq(siteExports.id, row.id));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/** Removes expired backups, files and rows (EXP-1: 24 h); returns how many. */
export async function cleanupExports(deps: { db: Db; config: Config; now(): Date }) {
  const old = await deps.db
    .select({ id: siteExports.id })
    .from(siteExports)
    .where(lt(siteExports.expiresAt, deps.now()));
  for (const { id } of old) await rm(exportFilePath(deps.config.DATA_DIR, id), { force: true });
  if (old.length)
    await deps.db.delete(siteExports).where(
      inArray(
        siteExports.id,
        old.map((o) => o.id),
      ),
    );
  return old.length;
}

// ---- Import ------------------------------------------------------------------------

export type ImportError =
  | CreateSiteError
  | {
      field: 'file';
      code: 'invalid' | 'checksum' | 'too_large' | 'version' | 'banned' | 'media_limit';
      detail?: string;
    };

class ImportFailure extends Error {
  constructor(
    readonly code: Extract<ImportError, { field: 'file' }>['code'],
    readonly detail?: string,
  ) {
    super(detail ?? code);
  }
}

const hexColors = z.record(z.string(), z.string());
const manifestSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.number().int(),
  site: z.object({
    name: z.string().max(200),
    description: z.string().max(1000).nullable().optional(),
    profile: z.string().max(100),
    palette: z.object({
      presetId: z.string().max(100).nullable(),
      light: hexColors,
      dark: hexColors,
    }),
    contentLanguage: z.string().max(20),
    extraLanguages: z.array(z.string().max(20)).max(20).default([]),
  }),
  media: z
    .array(
      z.object({
        id: z.string().regex(MEDIA_ID_RE),
        name: z.string().max(300),
        alt: z.string().max(300).default(''),
      }),
    )
    .max(10_000),
});

const ENTRY_RE =
  /^(manifest\.json|history\.bundle|chat\.json|SHA256SUMS|media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Unpacks an archive into `dir` (EXP-3): only the known entry names, regular files
 * only (no links, folders or devices), within size and count limits. Returns each
 * entry's SHA-256.
 */
async function unpack(archive: string, dir: string, maxBytes: number, maxEntries: number) {
  const hashes = new Map<string, string>();
  let total = 0;
  await mkdir(path.join(dir, 'media'), { recursive: true });
  // The loop below must start listening before any other await: entries emitted
  // earlier would be lost.
  const extract = tar.extract();
  const reading = pipeline(createReadStream(archive), createGunzip(), extract).catch(
    (err: Error) => {
      throw new ImportFailure('invalid', `not a readable backup archive (${err.message})`);
    },
  );
  try {
    for await (const entry of extract) {
      const { name, type } = entry.header;
      if (type !== 'file' || !ENTRY_RE.test(name))
        throw new ImportFailure('invalid', `unexpected entry "${String(name).slice(0, 100)}"`);
      if (hashes.has(name)) throw new ImportFailure('invalid', `duplicate entry "${name}"`);
      if (hashes.size >= maxEntries) throw new ImportFailure('too_large', 'too many entries');
      const hash = createHash('sha256');
      const out = createWriteStream(path.join(dir, name), { mode: 0o600 });
      for await (const chunk of entry as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > maxBytes) {
          out.destroy();
          throw new ImportFailure('too_large');
        }
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
      }
      await new Promise<void>((resolve, reject) =>
        out.end((err?: Error | null) => (err ? reject(err) : resolve())),
      );
      hashes.set(name, hash.digest('hex'));
    }
    await reading;
  } catch (err) {
    extract.destroy();
    await reading.catch(() => {});
    if (err instanceof ImportFailure) throw err;
    throw new ImportFailure('invalid', `not a readable backup archive (${(err as Error).message})`);
  }
  return hashes;
}

function verifyChecksums(hashes: Map<string, string>, sums: string) {
  const listed = new Map<string, string>();
  for (const line of sums.split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!m) throw new ImportFailure('checksum', 'SHA256SUMS is malformed');
    listed.set(m[2]!, m[1]!);
  }
  for (const [name, hash] of hashes) {
    if (name === 'SHA256SUMS') continue;
    if (listed.get(name) !== hash) throw new ImportFailure('checksum', `"${name}" does not match`);
  }
  for (const name of listed.keys())
    if (!hashes.has(name)) throw new ImportFailure('checksum', `"${name}" is missing`);
}

async function gitBlob(cwd: string, sha: string): Promise<Buffer> {
  const { stdout } = await run('git', ['-c', `safe.directory=${cwd}`, 'cat-file', 'blob', sha], {
    cwd,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: '/tmp',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
  return stdout;
}

const TEXT_PATH = /\.(html?|css|js|mjs|json|txt|xml|svg|webmanifest)$/i;
const VISIBLE_PATH = /\.(html?|xml|txt|svg)$/i;

export interface ImportOptions {
  /**
   * The site file rules the AI's tools use (EXP-3): returns the normalized path or
   * throws for a path or file type a site may not contain.
   */
  checkPath(p: string): string;
}

/**
 * Replays the history of an untrusted bundle into a fresh repository at `dest`: every
 * version file by file through the site file rules, image ids rewritten, as new
 * commits with the original author name, date and message. Returns the final files'
 * visible text for the banned-word check.
 */
async function replayHistory(
  config: Config,
  bundle: string,
  work: string,
  dest: string,
  ids: Map<string, string>,
  opts: ImportOptions,
  importer: GitAuthor,
): Promise<string> {
  const bare = path.join(work, 'source.git');
  await mkdir(bare);
  await git(bare, ['init', '--quiet', '--bare']);
  try {
    await git(bare, [
      '-c',
      'transfer.fsckObjects=true',
      '-c',
      'fetch.fsckObjects=true',
      'fetch',
      '--quiet',
      '--no-tags',
      bundle,
      '+refs/heads/draft:refs/heads/draft',
    ]);
  } catch {
    throw new ImportFailure('invalid', 'the history in the backup is damaged or incomplete');
  }
  const commits = (
    await git(bare, [
      'rev-list',
      '--reverse',
      '--first-parent',
      `--max-count=${IMPORT_MAX_COMMITS}`,
      'draft',
    ])
  )
    .split('\n')
    .filter(Boolean);
  if (!commits.length) throw new ImportFailure('invalid', 'the backup has no versions');

  await mkdir(dest, { recursive: true });
  await gitInit(dest);
  const rewrite = (text: string) =>
    text.replace(
      /media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//g,
      (m, id: string) => (ids.has(id) ? `media/${ids.get(id)}/` : m),
    );
  let current = new Map<string, string>(); // path → blob sha
  for (const commit of commits) {
    const listing = await git(bare, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit]);
    const next = new Map<string, string>();
    let bytes = 0;
    for (const line of listing.split('\0')) {
      if (!line) continue;
      const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(-|\d+)\t(.+)$/s.exec(line);
      if (!m) throw new ImportFailure('invalid', 'unreadable file list in the history');
      const [, mode, type, sha, size, file] = m;
      if (type !== 'blob' || (mode !== '100644' && mode !== '100755'))
        throw new ImportFailure('invalid', `"${file!.slice(0, 100)}" is not a regular file`);
      let normalized: string;
      try {
        normalized = opts.checkPath(file!);
      } catch (err) {
        throw new ImportFailure('invalid', `"${file!.slice(0, 100)}": ${(err as Error).message}`);
      }
      if (normalized !== file) throw new ImportFailure('invalid', `"${file!.slice(0, 100)}"`);
      if (Number(size) > config.SITE_MAX_FILE_BYTES)
        throw new ImportFailure('too_large', `"${file}" is too large`);
      bytes += Number(size);
      next.set(file!, sha!);
    }
    if (next.size > config.SITE_MAX_FILES) throw new ImportFailure('too_large', 'too many files');
    if (bytes > config.SITE_MAX_BYTES)
      throw new ImportFailure('too_large', 'the site is too large');

    for (const file of current.keys())
      if (!next.has(file)) await unlink(path.join(dest, file)).catch(() => {});
    for (const [file, sha] of next) {
      if (current.get(file) === sha) continue;
      // Paths were checked above; folders are created by us, never followed links.
      const target = path.join(dest, file);
      await mkdir(path.dirname(target), { recursive: true });
      const data = await gitBlob(bare, sha);
      const content = TEXT_PATH.test(file) ? rewrite(data.toString('utf8')) : data;
      // A folder of an earlier version may stand where this file goes now.
      if ((await stat(target).catch(() => null))?.isDirectory())
        await rm(target, { recursive: true, force: true });
      await writeFile(target, content);
    }
    current = next;

    const info = await git(bare, ['log', '-1', '--format=%an%x00%aI%x00%B', commit]);
    const [author = '', date = '', ...rest] = info.split('\0');
    const message = rest.join('\0').trim().slice(0, 2000) || 'Imported version';
    const name =
      author
        .replace(/[<>\n\r\0]/g, '')
        .trim()
        .slice(0, 100) || importer.name;
    await git(dest, ['add', '--all']);
    await git(dest, ['commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', message], {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: importer.email,
      GIT_AUTHOR_DATE: /^\d{4}-\d\d-\d\dT[\d:+-]+Z?$/.test(date) ? date : new Date().toISOString(),
      GIT_COMMITTER_NAME: 'kotobaCMS',
      GIT_COMMITTER_EMAIL: 'kotobacms@localhost',
    });
  }
  const parts: string[] = [];
  for (const file of current.keys()) {
    if (!VISIBLE_PATH.test(file)) continue;
    const text = await readFile(path.join(dest, file), 'utf8');
    parts.push(/\.html?$/i.test(file) ? visibleText(text) : text);
  }
  return parts.join('\n');
}

export interface ImportInput {
  label: string;
  /** Defaults to the name in the backup. */
  name?: string;
}

/**
 * Imports a backup archive as a new site of `user` (EXP-2), treating it as untrusted
 * input (EXP-3). Images are re-moderated and re-processed; the site starts
 * unpublished and needs the first-publish approval.
 */
export async function importSite(
  ctx: AuthContext & { jobs: JobQueue },
  catalog: ProfileCatalog,
  user: SessionUser,
  archive: string,
  input: ImportInput,
  meta: RequestMeta,
  opts: ImportOptions,
): Promise<{ ok: true; site: SiteRow } | { ok: false; error: ImportError }> {
  const { config } = ctx;
  if (!user.emailVerifiedAt && !user.isSuperadmin)
    return { ok: false, error: { field: null, code: 'email_unverified' } };
  await mkdir(path.join(config.DATA_DIR, 'imports'), { recursive: true });
  const work = await mkdtemp(path.join(config.DATA_DIR, 'imports', 'import-'));
  try {
    const files = path.join(work, 'files');
    const hashes = await unpack(
      archive,
      files,
      config.IMPORT_MAX_BYTES,
      config.MEDIA_MAX_PER_SITE + 10,
    );
    if (!hashes.has('SHA256SUMS') || !hashes.has('manifest.json') || !hashes.has('history.bundle'))
      throw new ImportFailure('invalid', 'this is not a kotobaCMS backup');
    verifyChecksums(hashes, await readFile(path.join(files, 'SHA256SUMS'), 'utf8'));

    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path.join(files, 'manifest.json'), 'utf8'));
    } catch {
      throw new ImportFailure('invalid', 'manifest.json is not valid JSON');
    }
    if ((raw as { version?: unknown })?.version !== BACKUP_VERSION)
      throw new ImportFailure('version');
    const parsed = manifestSchema.safeParse(raw);
    if (!parsed.success) throw new ImportFailure('invalid', 'manifest.json is incomplete');
    const manifest = parsed.data;

    // Images: the bytes decide the format again; each gets a new id.
    const images: {
      oldId: string;
      id: string;
      name: string;
      alt: string;
      format: string;
      data: Buffer;
    }[] = [];
    for (const item of manifest.media) {
      if (!hashes.has(`media/${item.id}`) || images.some((i) => i.oldId === item.id)) continue;
      const data = await readFile(path.join(files, 'media', item.id));
      if (data.length > config.MEDIA_MAX_UPLOAD_BYTES) continue;
      const format = sniffImageFormat(data);
      if (!format) continue;
      const alt = item.alt.replace(/\s+/g, ' ').trim().slice(0, 300);
      images.push({
        oldId: item.id,
        id: randomUUID(),
        name: cleanFileName(item.name),
        alt,
        format,
        data,
      });
    }
    if (images.length > config.MEDIA_MAX_PER_SITE) throw new ImportFailure('media_limit');

    const profile = catalog.profile(manifest.site.profile) ?? catalog.all()[0];
    if (!profile) throw new Error('no site profiles');
    const author = { name: user.username, email: `${user.id}@users.${config.BASE_DOMAIN}` };
    const repo = path.join(work, 'repo');
    const text = await replayHistory(
      config,
      path.join(files, 'history.bundle'),
      work,
      repo,
      new Map(images.map((i) => [i.oldId, i.id])),
      opts,
      author,
    );
    const flag = { userId: user.id, context: 'site.import' };
    const alts = images
      .map((i) => i.alt)
      .filter(Boolean)
      .join('\n');
    if (
      (await checkBanned(ctx.db, text, flag)) ||
      (alts && (await checkBanned(ctx.db, alts, flag)))
    )
      throw new ImportFailure('banned');

    const fields = {
      name: (input.name?.trim() || manifest.site.name).slice(0, 200),
      label: input.label,
      profile: profile.id,
      palette: {
        presetId:
          manifest.site.palette.presetId && catalog.preset(manifest.site.palette.presetId)
            ? manifest.site.palette.presetId
            : null,
        light: manifest.site.palette.light,
        dark: manifest.site.palette.dark,
      },
      description: manifest.site.description ?? undefined,
      contentLanguage: manifest.site.contentLanguage,
      extraLanguages: manifest.site.extraLanguages,
    } as Parameters<typeof createSiteWith>[3];
    const created = await createSiteWith(
      ctx,
      catalog,
      user,
      fields,
      meta,
      async (dir) => {
        await mkdir(path.dirname(dir), { recursive: true });
        await rename(repo, dir);
      },
      { imported: true, exportedAt: (raw as { exportedAt?: unknown }).exportedAt ?? null },
    );
    if (!created.ok) return created;
    const site = created.site;

    for (const image of images) {
      await ctx.db.insert(media).values({
        id: image.id,
        siteId: site.id,
        uploadedBy: user.id,
        name: image.name,
        format: image.format,
        bytes: image.data.length,
        alt: image.alt,
        altSource: image.alt ? 'user' : null,
        createdAt: ctx.now(),
      });
      const file = mediaOriginalPath(config.DATA_DIR, site.id, image.id);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, image.data, { mode: 0o600 });
      await ctx.jobs.send(JOBS.mediaProcess, { mediaId: image.id });
    }
    return { ok: true, site };
  } catch (err) {
    if (err instanceof ImportFailure)
      return { ok: false, error: { field: 'file', code: err.code, detail: err.detail } };
    throw err;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
