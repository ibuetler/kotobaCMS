import { describe, expect, it } from 'vitest';
import { SecretBox } from './secretbox.js';
import { base32Decode, base32Encode, otpauthUri, totpCode, totpStep, verifyTotp } from './totp.js';
import { checkPasswordPolicy, checkUsername, isValidEmail } from './policy.js';
import { matchBanned, normalizeForMatching } from './banned.js';
import { lockDuration, registrationAllowed } from './accounts.js';

describe('SecretBox', () => {
  const box = new SecretBox('ab'.repeat(32));
  it('round-trips and binds to the associated data', () => {
    const sealed = box.seal('JBSWY3DPEHPK3PXP', 'totp:u1');
    expect(sealed).toMatch(/^v1\./);
    expect(box.open(sealed, 'totp:u1')).toBe('JBSWY3DPEHPK3PXP');
    expect(() => box.open(sealed, 'totp:u2')).toThrow();
    expect(() => new SecretBox('cd'.repeat(32)).open(sealed, 'totp:u1')).toThrow();
    expect(box.seal('x')).not.toBe(box.seal('x'));
  });
});

describe('TOTP (RFC 6238 SHA-1 vectors, last 6 digits)', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  it('encodes base32 like the RFC', () => {
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
  });
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('t=%i -> %s', (t, code) => {
    expect(totpCode(secret, totpStep(new Date(t * 1000)))).toBe(code);
  });
  it('accepts ±1 step and rejects replays', () => {
    const now = new Date(1234567890 * 1000);
    const step = totpStep(now);
    expect(verifyTotp(secret, totpCode(secret, step - 1), now)).toBe(step - 1);
    expect(verifyTotp(secret, totpCode(secret, step + 1), now)).toBe(step + 1);
    expect(verifyTotp(secret, totpCode(secret, step - 2), now)).toBeNull();
    expect(verifyTotp(secret, totpCode(secret, step), now, step)).toBeNull();
    expect(verifyTotp(secret, '12345', now)).toBeNull();
  });
  it('builds an otpauth URI', () => {
    expect(otpauthUri({ secret, account: 'ivan', issuer: 'kotobaCMS' })).toBe(
      `otpauth://totp/kotobaCMS%3Aivan?secret=${secret}&issuer=kotobaCMS&algorithm=SHA1&digits=6&period=30`,
    );
  });
});

describe('policies', () => {
  it('validates usernames', () => {
    expect(checkUsername('ivan')).toBeNull();
    expect(checkUsername('Ivan_B-1')).toBeNull();
    expect(checkUsername('ab')).toBe('invalid');
    expect(checkUsername('-ivan')).toBe('invalid');
    expect(checkUsername('iv an')).toBe('invalid');
    expect(checkUsername('Admin')).toBe('reserved');
  });
  it('validates emails', () => {
    expect(isValidEmail('a.b+c@example.co.uk')).toBe(true);
    expect(isValidEmail('nope')).toBe(false);
    expect(isValidEmail('a@b')).toBe(false);
  });
  it('checks passwords', () => {
    expect(checkPasswordPolicy('short')).toBe('tooShort');
    expect(checkPasswordPolicy('Password1234')).toBe('common');
    expect(checkPasswordPolicy('zzzzzzzzzzzz')).toBe('common');
    expect(checkPasswordPolicy('my-ivanb-secret!', { username: 'IvanB' })).toBe('personal');
    expect(checkPasswordPolicy('xx-hello.world-xx', { email: 'hello.world@x.ch' })).toBe(
      'personal',
    );
    expect(checkPasswordPolicy('long enough pw', { confirm: 'other' })).toBe('mismatch');
    expect(checkPasswordPolicy('tangerine-violin-42')).toBeNull();
  });
});

describe('banned words', () => {
  const terms = [
    { term: 'scam', match: 'word' as const },
    { term: 'free money', match: 'word' as const },
    { term: 'casino', match: 'substring' as const },
  ];
  it('normalizes case, accents and leetspeak', () => {
    expect(normalizeForMatching('ŚC4M')).toBe('scam');
  });
  it('matches whole words, phrases and substrings', () => {
    expect(matchBanned('This is a SC4M!', terms)).toBe('scam');
    expect(matchBanned('scampi for dinner', terms)).toBeNull();
    expect(matchBanned('get FREE   money now', terms)).toBe('free money');
    expect(matchBanned('best-ca$ino-deals', terms)).toBe('casino');
    expect(matchBanned('c.a.s.i.n.o', terms)).toBe('casino');
    expect(matchBanned('harmless text', terms)).toBeNull();
  });
});

describe('lockout', () => {
  it('starts after five failures, doubles, caps at one hour', () => {
    expect(lockDuration(4)).toBe(0);
    expect(lockDuration(5)).toBe(60_000);
    expect(lockDuration(6)).toBe(120_000);
    expect(lockDuration(20)).toBe(3_600_000);
  });
});

describe('registrationAllowed', () => {
  const closed = (list: string[]) => ({
    REGISTRATION: 'closed' as const,
    REGISTRATION_ALLOWLIST: list,
  });
  it('lets everyone in when open', () => {
    expect(
      registrationAllowed({ REGISTRATION: 'open', REGISTRATION_ALLOWLIST: [] }, 'a@x.ch'),
    ).toBe(true);
  });
  it('allows only listed addresses and domains when closed', () => {
    const cfg = closed(['alice@example.com', '@team.example']);
    expect(registrationAllowed(cfg, 'alice@example.com')).toBe(true);
    expect(registrationAllowed(cfg, 'bob@team.example')).toBe(true);
    expect(registrationAllowed(cfg, 'bob@example.com')).toBe(false);
    expect(registrationAllowed(cfg, 'eve@evilteam.example')).toBe(false);
    expect(registrationAllowed(cfg, 'eve@sub.team.example')).toBe(false);
    expect(registrationAllowed(closed([]), 'alice@example.com')).toBe(false);
  });
});
