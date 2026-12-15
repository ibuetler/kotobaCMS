import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import {
  aiBlockReason,
  approveMedia,
  holdMedia,
  loadBannedTerms,
  matchBanned,
  mediaOriginalPath,
  mediaStagingDir,
  notifySiteEvent,
  recordUsage,
  rejectMedia,
  removeMediaFiles,
  schema,
  sniffImageFormat,
  type Config,
  type Db,
  type Mailer,
  type MediaModeration,
} from '@kotoba/core';
import { ProviderError, type ImageModerator } from '@kotoba/agent';
import { ImageError, processImage } from './process.js';

const { media, sites } = schema;

export interface MediaJobDeps {
  db: Db;
  dataDir: string;
  maxPixels: number;
  /** Null when no AI is configured: everything is held for manual review. */
  moderator: ImageModerator | null;
  /** For token accounting (TOK-1) and the quota emails. */
  config: Config;
  mailer?: Mailer;
  now?: () => Date;
  log: (level: string, msg: string, extra?: Record<string, unknown>) => void;
}

export type MediaJobResult = 'approved' | 'rejected' | 'held' | 'failed' | 'skipped';

/** Processes and moderates one upload (MED-2, MED-3, MOD-4). Idempotent. */
export async function handleMediaJob(deps: MediaJobDeps, mediaId: string): Promise<MediaJobResult> {
  const now = () => deps.now?.() ?? new Date();
  const [row] = await deps.db
    .select({ m: media, lang: sites.contentLanguage })
    .from(media)
    .innerJoin(sites, eq(sites.id, media.siteId))
    .where(and(eq(media.id, mediaId), eq(media.status, 'pending')))
    .limit(1);
  if (!row) return 'skipped';
  const { m } = row;

  const fail = async (message: string) => {
    await removeMediaFiles(deps.dataDir, m.siteId, m.id);
    await deps.db
      .update(media)
      .set({ status: 'failed', error: message, processedAt: now() })
      .where(eq(media.id, m.id));
    await notifySiteEvent(deps.db, m.siteId, {
      type: 'media.changed',
      mediaId: m.id,
      status: 'failed',
    });
    return 'failed' as const;
  };

  let original: Buffer;
  try {
    original = await readFile(mediaOriginalPath(deps.dataDir, m.siteId, m.id));
  } catch {
    return fail('The uploaded file is missing.');
  }
  const format = sniffImageFormat(original);
  if (!format) return fail('The file is not a supported image.');

  let processed;
  try {
    processed = await processImage(original, format, { maxPixels: deps.maxPixels });
  } catch (err) {
    if (err instanceof ImageError) return fail(`The file could not be processed: ${err.message}.`);
    throw err;
  }

  const staging = mediaStagingDir(deps.dataDir, m.siteId, m.id);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  for (const v of processed.variants) await writeFile(path.join(staging, v.file), v.data);
  await deps.db
    .update(media)
    .set({
      format: processed.format,
      width: processed.width,
      height: processed.height,
      variants: processed.variants.map(({ file, width, format: f, bytes }) => ({
        file,
        width,
        format: f,
        bytes,
      })),
      dominantColor: processed.dominantColor,
      lqip: processed.lqip,
      processedAt: now(),
    })
    .where(eq(media.id, m.id));

  const review = { db: deps.db, dataDir: deps.dataDir, now };
  const held = async (reason: string, extra: Partial<MediaModeration> = {}) => {
    await holdMedia(review, m.id, {
      verdict: 'uncertain',
      categories: [],
      reason,
      model: null,
      at: now().toISOString(),
      ...extra,
    });
    return 'held' as const;
  };

  if (!deps.moderator) return held('Automatic image moderation is not configured.');
  // No AI call when the site's tokens or the global cap are used up (TOK-4, TOK-6).
  if (await aiBlockReason(deps.db, deps.config, m.siteId, { now: now() }))
    return held('The AI tokens are used up for now; a person will review the image.');

  let result;
  try {
    result = await deps.moderator.moderate({
      image: processed.moderationImage.data,
      mediaType: processed.moderationImage.mediaType,
      contentLanguage: row.lang,
    });
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    deps.log('warn', 'image moderation failed', {
      mediaId: m.id,
      kind: err.kind,
      err: err.message,
    });
    return held('The automatic check is unavailable; a person will review the image.');
  }

  // Moderation tokens are charged to the site (TOK-1, MOD-4).
  await recordUsage(
    { db: deps.db, config: deps.config, mailer: deps.mailer, now: now() },
    {
      siteId: m.siteId,
      userId: m.uploadedBy,
      kind: 'image_moderation',
      provider: deps.moderator.name,
      model: result.model,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    },
  );

  const moderation: MediaModeration = {
    verdict: result.verdict,
    categories: result.categories,
    reason: result.reason,
    model: result.model,
    at: now().toISOString(),
  };
  if (result.verdict === 'reject') {
    await rejectMedia(review, m.id, { reason: result.reason, moderation });
    return 'rejected';
  }
  if (result.verdict === 'uncertain') {
    await holdMedia(review, m.id, moderation);
    return 'held';
  }
  await deps.db.update(media).set({ moderation }).where(eq(media.id, m.id));
  // An AI alt text that trips the banned-word list is simply not used.
  const alt = result.alt.trim().slice(0, 300);
  const usable = alt && !matchBanned(alt, await loadBannedTerms(deps.db)) ? alt : '';
  await approveMedia(review, m.id, { alt: usable, altSource: usable ? 'ai' : undefined });
  return 'approved';
}
