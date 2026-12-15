import type { MediaModeration, MediaVariant } from '../db/schema.js';
import type { media } from '../db/schema.js';

export type MediaRow = typeof media.$inferSelect;

export interface MediaDto {
  id: string;
  status: MediaRow['status'];
  name: string;
  format: string;
  bytes: number;
  width: number | null;
  height: number | null;
  alt: string;
  dominantColor: string | null;
  lqip: string | null;
  /** Site-relative paths, e.g. `media/<id>/w640.webp`. Empty unless approved. */
  variants: (MediaVariant & { path: string })[];
  /** Why it is not usable (rejected / held / failed), in plain words. */
  reason: string | null;
  usedIn: string[];
  createdAt: string;
}

/** Site-relative URL path of a variant, as pages reference it. */
export const mediaPath = (id: string, file: string) => `media/${id}/${file}`;

export function reasonFor(row: Pick<MediaRow, 'status' | 'error' | 'moderation'>): string | null {
  switch (row.status) {
    case 'rejected':
      return row.moderation?.reason || 'The image was rejected by moderation.';
    case 'held':
      return 'The image is waiting for a manual review.';
    case 'failed':
      return row.error || 'The file could not be processed.';
    default:
      return null;
  }
}

export function toMediaDto(row: MediaRow, usedIn: string[] = []): MediaDto {
  return {
    id: row.id,
    status: row.status,
    name: row.name,
    format: row.format,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    alt: row.alt,
    dominantColor: row.dominantColor,
    lqip: row.lqip,
    variants:
      row.status === 'approved'
        ? row.variants.map((v) => ({ ...v, path: mediaPath(row.id, v.file) }))
        : [],
    reason: reasonFor(row),
    usedIn,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Ready-to-use responsive markup (AI-5): `<picture>` with AVIF and WebP sources
 * plus the JPEG/PNG fallback, or a plain `<img>` for SVG. `base` is the relative
 * prefix from the page to the site root ("" or "../").
 */
export function pictureMarkup(
  row: Pick<MediaRow, 'id' | 'width' | 'height' | 'alt' | 'variants'>,
  base = '',
): string {
  const alt = row.alt.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const size = row.width && row.height ? ` width="${row.width}" height="${row.height}"` : '';
  const svg = row.variants.find((v) => v.format === 'svg');
  if (svg) return `<img src="${base}${mediaPath(row.id, svg.file)}" alt="${alt}"${size}>`;
  const set = (format: string) =>
    row.variants
      .filter((v) => v.format === format)
      .sort((a, b) => a.width - b.width)
      .map((v) => `${base}${mediaPath(row.id, v.file)} ${v.width}w`)
      .join(', ');
  const fallbackFormat = row.variants.some((v) => v.format === 'png') ? 'png' : 'jpg';
  const fallback = row.variants
    .filter((v) => v.format === fallbackFormat)
    .sort((a, b) => a.width - b.width);
  const src = fallback.find((v) => v.width >= 960) ?? fallback.at(-1);
  const sizes = 'sizes="(max-width: 960px) 100vw, 960px"';
  return [
    '<picture>',
    `  <source type="image/avif" srcset="${set('avif')}" ${sizes}>`,
    `  <source type="image/webp" srcset="${set('webp')}" ${sizes}>`,
    `  <img src="${base}${src ? mediaPath(row.id, src.file) : ''}" srcset="${set(fallbackFormat)}" ${sizes} alt="${alt}"${size} loading="lazy" decoding="async">`,
    '</picture>',
  ].join('\n');
}

export type { MediaModeration, MediaVariant };
