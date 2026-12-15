import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const valid = {
  BASE_DOMAIN: 'KotobaCMS.hacking-lab.com',
  DATABASE_URL: 'postgres://kotoba:pw@postgres:5432/kotoba',
  SESSION_SECRET: 'x'.repeat(32),
  PREVIEW_TOKEN_SECRET: 'y'.repeat(32),
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
};

describe('loadConfig', () => {
  it('parses a minimal valid environment with defaults', () => {
    const c = loadConfig(valid);
    expect(c.BASE_DOMAIN).toBe('kotobacms.hacking-lab.com');
    expect(c.hosts.app).toBe('app.kotobacms.hacking-lab.com');
    expect(c.appOrigin).toBe('https://app.kotobacms.hacking-lab.com');
    expect(c.PORT).toBe(3000);
    expect(c.WILDCARD_DNS).toBe(false);
    expect(c.AI_PROVIDER).toBe('anthropic');
    expect(c.SUPERADMIN_EMAIL).toBeUndefined();
  });

  it('treats empty optional values as unset', () => {
    const c = loadConfig({ ...valid, SUPERADMIN_EMAIL: '', AI_API_KEY: '  ' });
    expect(c.SUPERADMIN_EMAIL).toBeUndefined();
    expect(c.AI_API_KEY).toBeUndefined();
  });

  it('uses the default for empty numeric values but rejects bad ones', () => {
    const c = loadConfig({ ...valid, SITE_MAX_BYTES: '', SITE_MAX_FILE_BYTES: ' ', PORT: '8080' });
    expect(c.SITE_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect(c.SITE_MAX_FILE_BYTES).toBe(1024 * 1024);
    expect(c.PORT).toBe(8080);
    expect(() => loadConfig({ ...valid, SITE_MAX_FILES: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...valid, AI_MAX_STEPS: 'many' })).toThrow(ConfigError);
  });

  it('lists every problem', () => {
    expect(() =>
      loadConfig({ ...valid, BASE_DOMAIN: 'not a domain', SESSION_SECRET: 'short' }),
    ).toThrow(ConfigError);
    try {
      loadConfig({ ...valid, BASE_DOMAIN: 'not a domain', SESSION_SECRET: 'short' });
    } catch (e) {
      expect((e as Error).message).toContain('BASE_DOMAIN');
      expect((e as Error).message).toContain('SESSION_SECRET');
    }
  });

  it('rejects an invalid superadmin email', () => {
    expect(() => loadConfig({ ...valid, SUPERADMIN_EMAIL: 'nope' })).toThrow(/SUPERADMIN_EMAIL/);
  });
});
