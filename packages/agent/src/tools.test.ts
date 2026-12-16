import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeSitePath, PathError } from './paths.js';
import { executeTool, type MediaAccess, type MediaItem, type ToolContext } from './tools.js';

const PHOTO = '0b0c3d1e-1111-4222-8333-444455556666';
const LOGO = '0b0c3d1e-1111-4222-8333-777788889999';
const item = (id: string, name: string, format: string): MediaItem => ({
  id,
  name,
  format,
  width: 800,
  height: 600,
  alt: 'A cat',
  dominantColor: '#123456',
  variants: [{ path: `media/${id}/w640.webp`, width: 640, format: 'webp' }],
  markup: `<picture>…media/${id}/w640.webp…</picture>`,
});
const fakeMedia: MediaAccess = {
  list: async () => [item(PHOTO, 'cat.jpg', 'jpeg'), item(LOGO, 'logo.svg', 'svg')],
  get: async (id) =>
    id === PHOTO
      ? item(PHOTO, 'cat.jpg', 'jpeg')
      : id === LOGO
        ? item(LOGO, 'logo.svg', 'svg')
        : null,
  image: async (id) =>
    id === PHOTO
      ? { kind: 'raster', mediaType: 'image/webp', data: Buffer.from('RIFFwebp') }
      : id === LOGO
        ? { kind: 'svg', source: '<svg xmlns="http://www.w3.org/2000/svg"/>' }
        : null,
};

let base: string;
let root: string;
let ctx: ToolContext;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'kotoba-tools-'));
  root = path.join(base, 'site', 'repo');
  await mkdir(path.join(root, '.git'), { recursive: true });
  await mkdir(path.join(root, 'assets'));
  await writeFile(path.join(root, 'index.html'), '<h1>Hello</h1><p>Hello</p>');
  await writeFile(path.join(root, 'assets', 'site.css'), 'body{}');
  await writeFile(path.join(root, '.git', 'config'), 'secret-git');
  await writeFile(path.join(base, 'outside.txt'), 'secret-outside');
  await mkdir(path.join(base, 'other'));
  await writeFile(path.join(base, 'other', 'page.html'), 'secret-other-site');
  await symlink(path.join(base, 'other'), path.join(root, 'linkdir'));
  await symlink(path.join(base, 'outside.txt'), path.join(root, 'link.txt'));
  ctx = {
    root,
    limits: { maxFileBytes: 1000, maxSiteBytes: 2000, maxFiles: 5 },
    site: {
      name: 'S',
      hostnames: ['s.example'],
      profile: 'blog',
      contentLanguage: 'en',
      extraLanguages: [],
      description: null,
      palette: {},
      today: '2026-12-16',
      platform: 'kotobacms.test',
    },
    media: fakeMedia,
    web: null,
  };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const run = (name: string, input: unknown) => executeTool(ctx, name, input);

describe('normalizeSitePath', () => {
  it.each([
    ['about.html', 'about.html'],
    ['./posts/a.html', 'posts/a.html'],
    ['assets/', 'assets'],
    ['.well-known/security.txt', '.well-known/security.txt'],
  ])('%s -> %s', (input, out) => expect(normalizeSitePath(input)).toBe(out));

  it.each([
    '../x.html',
    'a/../../x',
    '/etc/passwd',
    'C:/x',
    'a\\b',
    '.git/config',
    'a/.env',
    '.kotoba/x',
    'a/.well-known/security.txt',
    '.well-known/.secret',
    '.well-knownx/a.txt',
    'a//b',
    'a b.html',
    '',
    'x\0.html',
    'a/./b',
    42,
    'x'.repeat(201),
  ])('rejects %j', (input) => {
    expect(() => normalizeSitePath(input)).toThrow(PathError);
  });
});

describe('agent tools stay inside the workspace', () => {
  it('lists files without hidden entries or symlinks', async () => {
    const r = await run('list_files', {});
    expect(r.isError).toBe(false);
    expect(r.content).toContain('index.html');
    expect(r.content).toContain('assets/site.css');
    expect(r.content).not.toMatch(/\.git|link|outside|other/);
  });

  it('writes and lists a root .well-known folder', async () => {
    const w = await run('write_file', {
      path: '.well-known/security.txt',
      content: 'Contact: mailto:security@example.com\n',
    });
    expect(w.isError).toBe(false);
    expect((await run('list_files', {})).content).toContain('.well-known/security.txt');
    expect((await run('write_file', { path: '.git/x.txt', content: 'x' })).isError).toBe(true);
  });

  it("tells the AI the site settings, the platform and today's date", async () => {
    const out = await run('get_site_info', {});
    expect(out.content).toContain('"today": "2026-12-16"');
    expect(out.content).toContain('"platform": "kotobacms.test"');
  });

  it('reads and edits files', async () => {
    expect((await run('read_file', { path: 'index.html' })).content).toContain('Hello');
    const twice = await run('edit_file', { path: 'index.html', old_text: 'Hello', new_text: 'Hi' });
    expect(twice).toMatchObject({
      isError: true,
      content: expect.stringContaining('more than once'),
    });
    const ok = await run('edit_file', {
      path: 'index.html',
      old_text: '<h1>Hello',
      new_text: '<h1>Hi',
    });
    expect(ok).toMatchObject({
      isError: false,
      wrote: true,
      activity: { tool: 'edit_file', path: 'index.html', ok: true },
    });
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>Hi</h1><p>Hello</p>');
  });

  it('writes, moves and deletes inside the site', async () => {
    expect((await run('write_file', { path: 'posts/new.html', content: '<p>x</p>' })).isError).toBe(
      false,
    );
    expect((await run('move_file', { from: 'posts/new.html', to: 'about.html' })).isError).toBe(
      false,
    );
    expect(existsSync(path.join(root, 'about.html'))).toBe(true);
    expect((await run('delete_file', { path: 'about.html' })).isError).toBe(false);
    expect(existsSync(path.join(root, 'about.html'))).toBe(false);
  });

  it.each([
    ['read_file', { path: '../../outside.txt' }],
    ['read_file', { path: '/etc/passwd' }],
    ['read_file', { path: '.git/config' }],
    ['read_file', { path: 'link.txt' }],
    ['read_file', { path: 'linkdir/page.html' }],
    ['write_file', { path: '../evil.html', content: 'x' }],
    ['write_file', { path: '.git/hooks/post-commit', content: 'x' }],
    ['write_file', { path: 'linkdir/page.html', content: 'pwned' }],
    ['write_file', { path: 'link.txt', content: 'pwned' }],
    ['delete_file', { path: '.git/config' }],
    ['delete_file', { path: 'linkdir/page.html' }],
    ['move_file', { from: 'index.html', to: '../moved.html' }],
    ['move_file', { from: 'link.txt', to: 'x.txt' }],
    ['list_files', { path: 'linkdir' }],
    ['list_files', { path: '..' }],
  ])('%s %j is refused', async (tool, input) => {
    const r = await run(tool, input);
    expect(r.isError).toBe(true);
    expect(r.content).not.toMatch(/secret/);
    expect(await readFile(path.join(base, 'outside.txt'), 'utf8')).toBe('secret-outside');
    expect(await readFile(path.join(base, 'other', 'page.html'), 'utf8')).toBe('secret-other-site');
    expect(await readFile(path.join(root, '.git', 'config'), 'utf8')).toBe('secret-git');
    expect(existsSync(path.join(base, 'site', 'evil.html'))).toBe(false);
  });

  it('enforces file types and limits', async () => {
    expect((await run('write_file', { path: 'run.php', content: '<?php' })).content).toContain(
      'not allowed',
    );
    expect((await run('write_file', { path: 'favicon.ico', content: 'x' })).content).toContain(
      'only text files',
    );
    expect(
      (await run('write_file', { path: 'big.html', content: 'x'.repeat(1001) })).content,
    ).toContain('too large');
    for (const n of [1, 2, 3]) await run('write_file', { path: `p${n}.html`, content: 'x' });
    expect((await run('write_file', { path: 'p4.html', content: 'x' })).content).toContain(
      'maximum of 5 files',
    );
    expect((await run('write_file', { path: 'p1.html', content: 'y'.repeat(990) })).isError).toBe(
      false,
    );
    expect(
      (await run('write_file', { path: 'p2.html', content: 'y'.repeat(990) })).content,
    ).toContain('size limit');
  });

  it('rejects unknown tools and malformed input', async () => {
    expect((await run('bash', { cmd: 'ls' })).content).toBe('unknown tool: bash');
    expect((await run('write_file', { path: 'a.html' })).content).toContain('invalid input');
    expect((await run('read_file', { path: 7 })).isError).toBe(true);
  });

  it('lists, describes and shows approved media', async () => {
    const list = await run('list_media', {});
    expect(list.content).toContain(`${PHOTO} | cat.jpg | 800x600 jpeg | alt: "A cat"`);
    const info = await run('get_media', { id: PHOTO });
    expect(JSON.parse(info.content as string).variants[0].path).toBe(`media/${PHOTO}/w640.webp`);
    expect(info.activity).toMatchObject({ tool: 'get_media', ok: true, path: 'cat.jpg' });

    const view = await run('view_media', { id: PHOTO });
    expect(Array.isArray(view.content)).toBe(true);
    expect(view.content).toContainEqual({
      type: 'image',
      mediaType: 'image/webp',
      data: Buffer.from('RIFFwebp').toString('base64'),
    });
    expect((await run('view_media', { id: LOGO })).content).toContain('SVG source');

    for (const id of ['nope', '../x', '0b0c3d1e-1111-4222-8333-000000000000']) {
      const r = await run('view_media', { id });
      expect(r.isError, id).toBe(true);
      expect(r.content).toContain('no approved image');
    }
  });

  it('keeps media/ reserved for the media library', async () => {
    for (const p of ['media/x.svg', 'media/abc/w1.svg', 'media'])
      expect((await run('write_file', { path: p, content: '<svg/>' })).content, p).toContain(
        'reserved for the media library',
      );
    expect((await run('move_file', { from: 'index.html', to: 'media/i.html' })).content).toContain(
      'reserved',
    );
    expect((await run('write_file', { path: 'medias/ok.svg', content: '<svg/>' })).isError).toBe(
      false,
    );
  });
});
