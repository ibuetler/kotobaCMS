import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitCommitAll, gitInit } from '../sites/git.js';
import { checkHostnameDns, renderRoutes, routerName, writeFileAtomic } from './routing.js';
import {
  currentSnapshot,
  exportCommit,
  snapshotText,
  switchCurrent,
  visibleText,
} from './snapshot.js';
import { certRetryDelay } from './checks.js';

const SITE = '11111111-2222-3333-4444-555555555555';
const opts = {
  entrypoint: 'websecure',
  certResolver: 'myresolver',
  service: 'kotoba-sites@docker',
};

describe('renderRoutes', () => {
  it('writes one router per hostname, sorted and deduplicated', () => {
    const yaml = renderRoutes(['b.example.com', 'A.example.com', 'b.example.com'], opts);
    expect(yaml.match(/rule:/g)).toHaveLength(2);
    expect(yaml.indexOf('a.example.com')).toBeLessThan(yaml.indexOf('b.example.com'));
    expect(yaml).toContain('      rule: "Host(`a.example.com`)"');
    expect(yaml).toContain('      service: kotoba-sites@docker');
    expect(yaml).toContain('        certResolver: myresolver');
    expect(yaml).toContain(`    ${routerName('a.example.com')}:`);
  });

  it('drops anything that is not a plain hostname', () => {
    const yaml = renderRoutes(
      ['ok.example.com', 'evil.com`) || Host(`x.com', 'a b.com', 'x.com\n  inject: 1'],
      opts,
    );
    expect(yaml.match(/rule:/g)).toHaveLength(1);
    expect(yaml).not.toContain('inject');
  });

  it('writes only comments without hosts and refuses unsafe options', () => {
    // Traefik refuses an empty `routers` map and then drops its whole file provider.
    const yaml = renderRoutes([], opts);
    expect(yaml.split('\n').filter((l) => l && !l.startsWith('#'))).toEqual([]);
    expect(() => renderRoutes([], { ...opts, service: 'x\n  evil: 1' })).toThrow();
  });
});

describe('checkHostnameDns', () => {
  const missing = async () => {
    throw Object.assign(new Error('none'), { code: 'ENODATA' });
  };
  const ips = { v4: '203.0.113.10', v6: '2001:db8::10' };

  it('accepts records that all point to the platform', async () => {
    const r = await checkHostnameDns(
      { resolve4: async () => ['203.0.113.10'], resolve6: async () => ['2001:0db8:0:0::10'] },
      'a.example.com',
      ips,
    );
    expect(r).toMatchObject({ ok: true, error: null });
  });

  it('rejects missing, foreign or partly foreign records', async () => {
    expect(
      (await checkHostnameDns({ resolve4: missing, resolve6: missing }, 'a.example.com', ips))
        .error,
    ).toBe('no_records');
    expect(
      (
        await checkHostnameDns(
          { resolve4: async () => ['203.0.113.10', '198.51.100.1'], resolve6: missing },
          'a.example.com',
          ips,
        )
      ).error,
    ).toBe('wrong_address');
    expect(
      (
        await checkHostnameDns(
          {
            resolve4: async () => {
              throw Object.assign(new Error('x'), { code: 'ETIMEOUT' });
            },
            resolve6: missing,
          },
          'a.example.com',
          ips,
        )
      ).error,
    ).toBe('dns_etimeout');
    expect(
      (await checkHostnameDns({ resolve4: missing, resolve6: missing }, 'a.example.com', {})).error,
    ).toBe('no_public_ip_configured');
  });
});

describe('visibleText', () => {
  it('extracts what visitors read, not scripts or comments', () => {
    const text = visibleText(`<!doctype html><html><head><title>Shop &amp; more</title>
      <meta name="description" content="Best deals">
      <meta property="og:title" content='Og title'>
      <meta name="viewport" content="width=device-width">
      <style>.x{content:"styled"}</style><script>var hidden = "scripted";</script></head>
      <body><!-- secret comment --><h1>Welcome&nbsp;home</h1>
      <img src="a.png" alt="A cat"><input placeholder="Your name"><p>Caf&#233; &#x2764;</p></body></html>`);
    expect(text).toContain('Shop & more');
    expect(text).toContain('Best deals');
    expect(text).toContain('Og title');
    expect(text).toContain('Welcome home');
    expect(text).toContain('A cat');
    expect(text).toContain('Your name');
    expect(text).toContain('Café ❤');
    expect(text).not.toMatch(/styled|scripted|secret|width=device/);
  });
});

describe('snapshots', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kotoba-snap-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('exports a commit without uncommitted work or symlinks', async () => {
    const repo = path.join(dir, 'repo');
    await mkdir(path.join(repo, 'pages'), { recursive: true });
    await gitInit(repo);
    await writeFile(path.join(repo, 'index.html'), '<h1>Committed</h1>');
    await writeFile(path.join(repo, 'pages', 'a.html'), '<p>Page A</p>');
    await symlink('/etc/passwd', path.join(repo, 'leak.html'));
    const commit = await gitCommitAll(repo, 'v1', { name: 't', email: 't@example.com' });
    await writeFile(path.join(repo, 'index.html'), '<h1>Uncommitted</h1>');

    const dest = path.join(dir, 'published', '1');
    const files = await exportCommit(repo, commit, dest);
    expect(await readFile(path.join(dest, 'index.html'), 'utf8')).toBe('<h1>Committed</h1>');
    expect(existsSync(path.join(dest, 'leak.html'))).toBe(false);
    expect(existsSync(path.join(dest, '.git'))).toBe(false);
    expect(files.map((f) => path.relative(dest, f)).sort()).toEqual(['index.html', 'pages/a.html']);
    expect(await snapshotText(files)).toContain('Page A');
  });

  it('switches the live snapshot atomically', async () => {
    const root = path.join(dir, 'published', SITE);
    await mkdir(path.join(root, '1'), { recursive: true });
    await mkdir(path.join(root, '2'), { recursive: true });
    expect(await currentSnapshot(dir, SITE)).toBeNull();
    await switchCurrent(dir, SITE, 1);
    await switchCurrent(dir, SITE, 2);
    expect((await lstat(path.join(root, 'current'))).isSymbolicLink()).toBe(true);
    expect(await readlink(path.join(root, 'current'))).toBe('2');
    expect(await currentSnapshot(dir, SITE)).toBe(2);
    await expect(switchCurrent(dir, '../etc', 1)).rejects.toThrow();
  });

  it('writes files atomically and only when they change', async () => {
    const file = path.join(dir, 'conf', 'routes.yml');
    expect(await writeFileAtomic(file, 'a')).toBe(true);
    expect(await writeFileAtomic(file, 'a')).toBe(false);
    expect(await writeFileAtomic(file, 'b')).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('b');
  });

  it('survives concurrent writes to the same file', async () => {
    const file = path.join(dir, 'conf', 'concurrent.yml');
    await Promise.all([writeFileAtomic(file, 'x'), writeFileAtomic(file, 'y')]);
    expect(['x', 'y']).toContain(await readFile(file, 'utf8'));
  });
});

describe('certRetryDelay', () => {
  it('backs off from 30 seconds to at most 30 minutes', () => {
    expect([0, 1, 2, 10].map(certRetryDelay)).toEqual([30, 60, 120, 1800]);
  });
});
