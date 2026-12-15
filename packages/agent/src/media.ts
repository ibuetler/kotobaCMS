import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  MEDIA_ID_RE,
  mediaPath,
  pictureMarkup,
  readMediaVariant,
  schema,
  type DbOrTx,
  type MediaRow,
} from '@kotoba/core';
import type { MediaAccess, MediaItem } from './tools.js';

const { media } = schema;
/** Long edge of the rendition sent for vision (large enough to judge, cheap in tokens). */
const VISION_WIDTH = 1280;

export function toMediaItem(row: MediaRow): MediaItem {
  return {
    id: row.id,
    name: row.name,
    format: row.format,
    width: row.width,
    height: row.height,
    alt: row.alt,
    dominantColor: row.dominantColor,
    variants: row.variants.map((v) => ({
      path: mediaPath(row.id, v.file),
      width: v.width,
      format: v.format,
    })),
    markup: pictureMarkup(row),
  };
}

/** Approved media of one site, from the database and the variants on disk. */
export function createMediaAccess(
  deps: { db: DbOrTx; dataDir: string },
  siteId: string,
): MediaAccess {
  const approved = (id?: string) =>
    deps.db
      .select()
      .from(media)
      .where(
        and(
          eq(media.siteId, siteId),
          eq(media.status, 'approved'),
          ...(id ? [eq(media.id, id)] : []),
        ),
      )
      .orderBy(desc(media.createdAt))
      .limit(id ? 1 : 200);

  return {
    async list() {
      return (await approved()).map(toMediaItem);
    },
    async get(id) {
      if (!MEDIA_ID_RE.test(id)) return null;
      const [row] = await approved(id);
      return row ? toMediaItem(row) : null;
    },
    async image(id) {
      if (!MEDIA_ID_RE.test(id)) return null;
      const [row] = await approved(id);
      if (!row) return null;
      const svg = row.variants.find((v) => v.format === 'svg');
      if (svg) {
        const data = await readMediaVariant(deps.dataDir, siteId, row.id, svg.file);
        return data ? { kind: 'svg', source: data.toString('utf8') } : null;
      }
      const webp = row.variants
        .filter((v) => v.format === 'webp')
        .sort((a, b) => a.width - b.width);
      const pick = webp.filter((v) => v.width <= VISION_WIDTH).at(-1) ?? webp[0];
      if (!pick) return null;
      const data = await readMediaVariant(deps.dataDir, siteId, row.id, pick.file);
      return data ? { kind: 'raster', mediaType: 'image/webp', data } : null;
    },
  };
}

/** The approved images among `ids` that belong to `siteId`, in the given order. */
export async function approvedMedia(
  db: DbOrTx,
  siteId: string,
  ids: string[],
): Promise<MediaRow[]> {
  if (!ids.length || !ids.every((id) => MEDIA_ID_RE.test(id))) return [];
  const rows = await db
    .select()
    .from(media)
    .where(and(eq(media.siteId, siteId), eq(media.status, 'approved'), inArray(media.id, ids)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is MediaRow => !!r);
}
