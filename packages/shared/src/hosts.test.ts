import { describe, expect, it } from 'vitest';
import { classifyHost, normalizeHost, platformHosts } from './hosts.js';

const base = 'kotobacms.hacking-lab.com';

describe('platformHosts', () => {
  it('derives fixed hosts from a mixed-case base domain', () => {
    expect(platformHosts('KotobaCMS.hacking-lab.com')).toEqual({
      landing: base,
      app: `app.${base}`,
      preview: `preview.${base}`,
      forms: `forms.${base}`,
    });
  });
});

describe('normalizeHost', () => {
  it('strips port, trailing dot and case', () => {
    expect(normalizeHost('App.Example.COM.:443')).toBe('app.example.com');
    expect(normalizeHost('[::1]:3000')).toBe('[::1]');
  });
});

describe('classifyHost', () => {
  it.each([
    [base, 'landing'],
    [`app.${base}`, 'app'],
    [`APP.${base}:443`, 'app'],
    [`preview.${base}`, 'preview'],
    [`forms.${base}`, 'forms'],
    [`mysite.${base}`, 'site'],
    ['www.mydomain.com', 'site'],
    ['', 'unknown'],
    [undefined, 'unknown'],
    ['[::1]', 'unknown'],
    ['bad_host!', 'unknown'],
  ] as const)('%s -> %s', (host, kind) => {
    expect(classifyHost(host, base)).toBe(kind);
  });
});
