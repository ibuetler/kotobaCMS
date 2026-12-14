import { describe, expect, it } from 'vitest';
import { normalizePath, previewSrc, suggestLabel } from './siteUtils';

describe('suggestLabel', () => {
  it.each([
    ['Café Müller & Co.', 'cafe-muller-co'],
    ['  My   Blog!! ', 'my-blog'],
    ['日本語', ''],
    ['A'.repeat(40), 'a'.repeat(32)],
    ['abc ' + 'd'.repeat(27) + ' tail', 'abc-' + 'd'.repeat(27)],
  ])('%s -> %s', (name, label) => {
    expect(suggestLabel(name)).toBe(label);
  });
});

describe('preview paths', () => {
  it('keeps navigation inside the site', () => {
    expect(normalizePath('posts/a.html')).toBe('/posts/a.html');
    expect(normalizePath('//evil.example/x')).toBe('/');
    expect(normalizePath('javascript:alert(1)')).toBe('/');
    expect(normalizePath('https://evil.example/')).toBe('/');
    expect(normalizePath('')).toBe('/');
  });

  it('joins base and path', () => {
    expect(previewSrc('https://preview.x/s/tok/', '/posts/a.html')).toBe(
      'https://preview.x/s/tok/posts/a.html',
    );
    expect(previewSrc('https://preview.x/s/tok/', '/')).toBe('https://preview.x/s/tok/');
  });
});
