import convertHeic from 'heic-convert';
import sharp, { type Metadata, type Sharp, type SharpOptions } from 'sharp';
import type { ImageFormat, MediaVariant } from '@kotoba/core';
import { sanitizeSvg, SvgError } from './svg.js';

/** Variant widths (MED-2); never upscaled. */
export const VARIANT_WIDTHS = [320, 640, 960, 1280, 1920, 2560];
/** Size of the copy sent to the moderation model. */
const MODERATION_EDGE = 1024;

export class ImageError extends Error {
  override name = 'ImageError';
}

export interface ProcessedImage {
  format: ImageFormat;
  width: number;
  height: number;
  variants: (MediaVariant & { data: Buffer })[];
  dominantColor: string | null;
  lqip: string | null;
  moderationImage: { data: Buffer; mediaType: 'image/jpeg' | 'image/png' };
}

/** The widths to produce for an image `width` pixels wide. */
export function variantWidths(width: number): number[] {
  const list = VARIANT_WIDTHS.filter((w) => w <= width);
  const max = VARIANT_WIDTHS.at(-1)!;
  // Keep the full resolution (up to the largest variant) available.
  if (width < max && !list.includes(width)) list.push(width);
  return list;
}

const hex = (n: number) => Math.round(n).toString(16).padStart(2, '0');

async function summarize(img: () => Sharp) {
  const stats = await img().stats();
  const d = stats.dominant;
  const tiny = await img().resize(16, 16, { fit: 'inside' }).webp({ quality: 40 }).toBuffer();
  return {
    dominantColor: `#${hex(d.r)}${hex(d.g)}${hex(d.b)}`,
    lqip: `data:image/webp;base64,${tiny.toString('base64')}`,
  };
}

async function moderationCopy(img: () => Sharp) {
  const data = await img()
    .resize(MODERATION_EDGE, MODERATION_EDGE, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 85 })
    .toBuffer();
  return { data, mediaType: 'image/jpeg' as const };
}

async function processSvg(input: Buffer, maxPixels: number): Promise<ProcessedImage> {
  let clean;
  try {
    clean = sanitizeSvg(input.toString('utf8'));
  } catch (err) {
    throw new ImageError(err instanceof SvgError ? err.message : 'not a valid SVG file');
  }
  const svg = Buffer.from(clean.svg, 'utf8');
  // Rendered only for moderation and the placeholder; sharp/librsvg sees the sanitized file.
  const scale = Math.min(1, MODERATION_EDGE / Math.max(clean.width, clean.height));
  const raster = await sharp(svg, {
    limitInputPixels: maxPixels,
    density: 72 * Math.max(scale, 0.05),
  })
    .resize(MODERATION_EDGE, MODERATION_EDGE, { fit: 'inside' })
    .png()
    .toBuffer()
    .catch(() => {
      throw new ImageError('the SVG could not be rendered');
    });
  const img = () => sharp(raster);
  return {
    format: 'svg',
    width: clean.width,
    height: clean.height,
    variants: [
      { file: 'image.svg', width: clean.width, format: 'svg', bytes: svg.length, data: svg },
    ],
    ...(await summarize(img)),
    moderationImage: await moderationCopy(img),
  };
}

/**
 * Turns an upload into web variants (MED-2): auto-oriented, all metadata (EXIF,
 * GPS, XMP, ICC) stripped, AVIF + WebP + JPEG/PNG at each width. Pure: writes nothing.
 */
export async function processImage(
  original: Buffer,
  format: ImageFormat,
  opts: { maxPixels: number },
): Promise<ProcessedImage> {
  if (format === 'svg') return processSvg(original, opts.maxPixels);

  let input = original;
  if (format === 'heic') {
    try {
      input = Buffer.from(await convertHeic({ buffer: original, format: 'JPEG', quality: 0.92 }));
    } catch {
      throw new ImageError('the HEIC file could not be read');
    }
  }
  const options: SharpOptions = { limitInputPixels: opts.maxPixels, failOn: 'error' };
  let meta: Metadata;
  try {
    meta = await sharp(input, options).metadata();
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    throw new ImageError(
      /pixel limit/i.test(msg)
        ? 'the image has too many pixels'
        : 'the file is not a readable image',
    );
  }
  if (!meta.width || !meta.height) throw new ImageError('the file is not a readable image');
  // EXIF orientations 5–8 swap width and height.
  const swap = (meta.orientation ?? 1) >= 5;
  const width = swap ? meta.height : meta.width;
  const height = swap ? meta.width : meta.height;
  // Animated GIF/WebP: the first frame only.
  const img = () => sharp(input, { ...options, animated: false }).rotate();

  const fallback = meta.hasAlpha ? 'png' : 'jpg';
  const variants: ProcessedImage['variants'] = [];
  try {
    for (const w of variantWidths(width)) {
      const base = () => img().resize({ width: w, withoutEnlargement: true });
      const outputs: [string, Promise<Buffer>][] = [
        ['avif', base().avif({ quality: 50, effort: 4 }).toBuffer()],
        ['webp', base().webp({ quality: 78 }).toBuffer()],
        [
          fallback,
          fallback === 'png'
            ? base().png({ compressionLevel: 9, palette: false }).toBuffer()
            : base().jpeg({ quality: 80, mozjpeg: true }).toBuffer(),
        ],
      ];
      for (const [fmt, promise] of outputs) {
        const data = await promise;
        variants.push({ file: `w${w}.${fmt}`, width: w, format: fmt, bytes: data.length, data });
      }
    }
  } catch {
    throw new ImageError('the image could not be converted');
  }
  return {
    format,
    width,
    height,
    variants,
    ...(await summarize(img)),
    moderationImage: await moderationCopy(img),
  };
}
