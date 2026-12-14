import { describe, expect, it } from 'vitest';
import { generateToken, hashToken, safeEqual } from './crypto.js';
import { checkNewPassword, hashPassword, verifyPassword } from './passwords.js';

describe('tokens', () => {
  it('generates unique url-safe tokens and stable hashes', () => {
    const a = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(a);
    expect(hashToken(a)).toBe(hashToken(a));
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('passwords', () => {
  it('hashes with argon2id and verifies', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(h, 'correct horse battery')).toBe(true);
    expect(await verifyPassword(h, 'wrong')).toBe(false);
    expect(await verifyPassword('garbage', 'x')).toBe(false);
  });

  it('checks new passwords', () => {
    expect(checkNewPassword('short', 'short')).toBe('tooShort');
    expect(checkNewPassword('long enough pw', 'different pw!')).toBe('mismatch');
    expect(checkNewPassword('long enough pw', 'long enough pw')).toBeNull();
  });
});
