import { describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { errorCopy, errorPage, errorStatus, staticErrorPages } from './index.js';

describe('errorPage', () => {
  it('shows the status, fixed wording and no scripts', () => {
    const html = errorPage({ status: 503 });
    expect(html).toContain('>503<');
    expect(html).toContain(errorCopy(503).title);
    expect(html).not.toMatch(/<script|<link|src=/i);
  });

  it('escapes text and only shows well-formed references', () => {
    const html = errorPage({ status: 404, title: '<b>x</b>', body: '"y"', reference: 'abc-123' });
    expect(html).toContain('&#60;b&#62;x&#60;/b&#62;');
    expect(html).toContain('<code>abc-123</code>');
    expect(errorPage({ status: 500, reference: '<script>alert(1)</script>' })).not.toContain(
      'Reference',
    );
  });

  it('falls back to the status class and treats anything odd as 500', () => {
    expect(errorCopy(418)).toEqual(errorCopy(400));
    expect(errorCopy(599)).toEqual(errorCopy(500));
    expect(errorStatus(undefined)).toBe(500);
    expect(errorStatus(200)).toBe(500);
    expect(errorStatus(429)).toBe(429);
  });

  it('matches the static pages of the error container', async () => {
    // Regenerate with: scripts/pnpm exec tsx scripts/error-pages.ts
    const dir = new URL('../../../deploy/errors/html/', import.meta.url);
    const expected = staticErrorPages();
    expect((await readdir(dir)).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, content] of Object.entries(expected)) {
      expect(await readFile(new URL(name, dir), 'utf8'), name).toBe(content);
    }
  });
});
