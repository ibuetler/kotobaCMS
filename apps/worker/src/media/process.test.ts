import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { processImage, variantWidths } from './process.js';
import { sanitizeCss, sanitizeSvg, SvgError } from './svg.js';

const MAX = 80_000_000;

/** A JPEG with GPS EXIF data and an orientation tag. */
async function jpegWithGps(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: '#3366cc' } })
    .jpeg()
    .withExif({
      IFD0: { Make: 'TestCam' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '47/1 22/1 0/1' },
    })
    .toBuffer();
}

describe('variantWidths', () => {
  it('never upscales and keeps the full resolution', () => {
    expect(variantWidths(5000)).toEqual([320, 640, 960, 1280, 1920, 2560]);
    expect(variantWidths(1000)).toEqual([320, 640, 960, 1000]);
    expect(variantWidths(640)).toEqual([320, 640]);
    expect(variantWidths(200)).toEqual([200]);
  });
});

describe('processImage', () => {
  it('strips EXIF/GPS and produces AVIF, WebP and JPEG variants', async () => {
    const original = await jpegWithGps(1000, 600);
    expect((await sharp(original).metadata()).exif).toBeDefined();
    const out = await processImage(original, 'jpeg', { maxPixels: MAX });
    expect(out.width).toBe(1000);
    expect(new Set(out.variants.map((v) => v.format))).toEqual(new Set(['avif', 'webp', 'jpg']));
    expect(out.variants.map((v) => v.file)).toContain('w1000.webp');
    for (const v of out.variants) {
      const meta = await sharp(v.data).metadata();
      expect(meta.exif, v.file).toBeUndefined();
      expect(meta.xmp, v.file).toBeUndefined();
      expect(meta.width, v.file).toBe(v.width);
      expect(v.bytes).toBe(v.data.length);
    }
    expect(out.dominantColor).toMatch(/^#[0-9a-f]{6}$/);
    expect(out.lqip).toMatch(/^data:image\/webp;base64,/);
    expect(out.moderationImage.mediaType).toBe('image/jpeg');
  });

  it('auto-orients (EXIF orientation 6 swaps width and height)', async () => {
    const rotated = await sharp({
      create: { width: 800, height: 400, channels: 3, background: '#000' },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect((await sharp(rotated).metadata()).orientation).toBe(6);
    const out = await processImage(rotated, 'jpeg', { maxPixels: MAX });
    expect([out.width, out.height]).toEqual([400, 800]);
    const v = out.variants.find((x) => x.file === 'w320.webp')!;
    const meta = await sharp(v.data).metadata();
    expect(meta.height).toBeGreaterThan(meta.width!);
  });

  it('keeps transparency with a PNG fallback', async () => {
    const png = await sharp({
      create: { width: 400, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    const out = await processImage(png, 'png', { maxPixels: MAX });
    expect(out.variants.map((v) => v.file).sort()).toEqual([
      'w320.avif',
      'w320.png',
      'w320.webp',
      'w400.avif',
      'w400.png',
      'w400.webp',
    ]);
  });

  it('refuses decompression bombs and garbage', async () => {
    const big = await sharp({
      create: { width: 4000, height: 4000, channels: 3, background: '#000' },
    })
      .png()
      .toBuffer();
    await expect(processImage(big, 'png', { maxPixels: 1_000_000 })).rejects.toThrow(
      /too many pixels/,
    );
    await expect(
      processImage(Buffer.from('\xff\xd8\xffnot really a jpeg at all', 'latin1'), 'jpeg', {
        maxPixels: MAX,
      }),
    ).rejects.toThrow(/not a readable image|could not be converted/);
  });

  it('processes an SVG into one sanitized file', async () => {
    const out = await processImage(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><script>alert(1)</script><rect width="200" height="100" fill="red"/></svg>',
      ),
      'svg',
      { maxPixels: MAX },
    );
    expect([out.width, out.height]).toEqual([200, 100]);
    expect(out.variants).toHaveLength(1);
    expect(out.variants[0]!.file).toBe('image.svg');
    expect(out.variants[0]!.data.toString()).not.toContain('script');
  });
});

describe('sanitizeSvg', () => {
  const svg = (body: string, attrs = '') =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"${attrs}>${body}</svg>`;

  it('removes scripts, handlers, foreign content and external references', () => {
    const { svg: out } = sanitizeSvg(
      svg(
        `<script>alert(1)</script>
         <rect onclick="alert(1)" onload="x()" width="5" height="5" fill="url(#g)"/>
         <foreignObject><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject>
         <image href="https://evil.example/x.png"/>
         <use xlink:href="https://evil.example/s.svg#a"/><use href="#local"/>
         <a href="javascript:alert(1)"><circle r="2"/></a>
         <style>@import url(https://evil.example/x.css); .a{fill:url(https://evil.example/f)} .b{fill:url(#ok)}</style>
         <path style="fill:url(http://x/y)" d="M0 0"/>`,
        ' onload="alert(1)"',
      ),
    );
    for (const bad of [
      'script',
      'onclick',
      'onload',
      'foreignObject',
      '<image',
      'evil.example',
      'javascript',
      '@import',
      'http://x',
    ])
      expect(out, bad).not.toContain(bad);
    expect(out).toContain('fill="url(#g)"');
    expect(out).toContain('href="#local"');
    expect(out).toContain('url(#ok)');
    expect(out).toContain('<circle');
  });

  it('rejects DOCTYPE/entities and non-SVG documents', () => {
    expect(() =>
      sanitizeSvg(
        '<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
      ),
    ).toThrow(SvgError);
    expect(() => sanitizeSvg('<html><body/></html>')).toThrow(SvgError);
    expect(() => sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>')).toThrow(
      SvgError,
    );
  });

  it('derives the size from width/height or the viewBox', () => {
    expect(
      sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150"/>'),
    ).toMatchObject({
      width: 300,
      height: 150,
    });
    expect(
      sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg" width="600" viewBox="0 0 300 150"/>'),
    ).toMatchObject({ width: 600, height: 300 });
  });

  it('sanitizes CSS urls', () => {
    expect(sanitizeCss('a{background:url("https://x")} b{fill:url(#y)}')).toBe(
      'a{background:none} b{fill:url(#y)}',
    );
  });
});
