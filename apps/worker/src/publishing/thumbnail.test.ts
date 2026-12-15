import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { snapshotResponse } from './thumbnail.js';

const SITE = '11111111-2222-3333-4444-555555555555';
const MEDIA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('snapshotResponse', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kotoba-thumb-'));
    const root = path.join(dir, 'published', SITE);
    await mkdir(path.join(root, '1'), { recursive: true });
    await writeFile(path.join(root, '1', 'index.html'), '<h1>Hi</h1>');
    await writeFile(path.join(root, '1', 'style.css'), 'body{}');
    await symlink('1', path.join(root, 'current'));
    await mkdir(path.join(dir, 'media', SITE, 'variants', MEDIA), { recursive: true });
    await writeFile(path.join(dir, 'media', SITE, 'variants', MEDIA, 'w320.webp'), 'webp');
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the snapshot and media from disk', async () => {
    expect(await snapshotResponse(dir, SITE, 'http://site.invalid/')).toMatchObject({
      contentType: 'text/html; charset=utf-8',
      status: 200,
    });
    expect(
      (await snapshotResponse(dir, SITE, 'http://site.invalid/style.css'))?.body.toString(),
    ).toBe('body{}');
    expect(
      (await snapshotResponse(dir, SITE, `http://site.invalid/media/${MEDIA}/w320.webp`))
        ?.contentType,
    ).toBe('image/webp');
  });

  it('refuses the network and paths outside the snapshot', async () => {
    for (const url of [
      'https://example.com/',
      'http://169.254.169.254/latest/meta-data/',
      'http://site.invalid/../../../etc/passwd',
      'http://site.invalid/%2e%2e/%2e%2e/etc/passwd',
      'http://site.invalid/missing.html',
      'data:text/html,hi',
    ]) {
      expect(await snapshotResponse(dir, SITE, url)).toBeNull();
    }
  });
});
