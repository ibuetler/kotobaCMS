import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeSitePath, PathError } from './paths.js';
import { executeTool, type ToolContext } from './tools.js';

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
      description: null,
      palette: {},
    },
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
});
