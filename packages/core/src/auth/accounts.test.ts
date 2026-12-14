import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { loadConfig } from '../config.js';
import type { Database } from '../db/client.js';
import { bannedWords, moderationEvents, sessions, users } from '../db/schema.js';
import { MemoryMailer } from '../mailer.js';
import { createTestDatabase, truncateAll } from '../testing.js';
import {
  changePassword,
  completeLogin,
  loginWithPassword,
  registerUser,
  requestPasswordReset,
  resetPassword,
  verifyEmail,
} from './accounts.js';
import { createAuthContext, type AuthContext } from './context.js';
import { createSession, listActiveSessions, resolveSession, SESSION_IDLE_MS } from './sessions.js';
import {
  beginTotpSetup,
  confirmTotpSetup,
  disableTotp,
  passkeyLoginOptions,
  passkeyRegistrationOptions,
  finishPasskeyLogin,
  twoFactorStatus,
  useRecoveryCode,
  verifyTotpLogin,
} from './twofactor.js';
import { totpCode, totpStep } from './totp.js';

const url = process.env.TEST_DATABASE_URL;
const config = loadConfig({
  BASE_DOMAIN: 'kotobacms.test',
  DATABASE_URL: 'postgres://u:p@localhost/db',
  SESSION_SECRET: 's'.repeat(32),
  PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
});
const silent = { info() {}, warn() {}, error() {} };
const meta = { ip: '203.0.113.7', userAgent: 'vitest' };
const flush = () => new Promise((r) => setTimeout(r, 0));
const tokenFrom = (text: string) => /token=([\w-]+)/.exec(text)![1]!;

describe.skipIf(!url)('accounts and 2FA (integration)', () => {
  let database: Database;
  let mailer: MemoryMailer;
  let ctx: AuthContext;
  let clock: Date;

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(() => database?.close());
  beforeEach(async () => {
    await truncateAll(database);
    mailer = new MemoryMailer();
    clock = new Date('2026-12-14T12:00:00Z');
    ctx = createAuthContext({ db: database.db, config, mailer, log: silent, now: () => clock });
  });

  const register = (over: Partial<Parameters<typeof registerUser>[1]> = {}) =>
    registerUser(
      ctx,
      {
        username: 'alice',
        email: 'Alice@Example.com',
        password: 'tangerine-violin-42',
        acceptTerms: true,
        ...over,
      },
      meta,
    );

  it('registers, rejects duplicates case-insensitively and verifies the email once', async () => {
    const r = await register();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.user.email).toBe('alice@example.com');
    expect(r.user.emailVerifiedAt).toBeNull();

    expect(await register({ username: 'ALICE', email: 'other@example.com' })).toEqual({
      ok: false,
      error: { field: 'username', code: 'taken' },
    });
    expect(await register({ username: 'bob', email: 'ALICE@example.com' })).toEqual({
      ok: false,
      error: { field: 'email', code: 'taken' },
    });

    await flush();
    const mail = mailer.last('alice@example.com')!;
    expect(mail.subject).toBe('Confirm your email address');
    const token = tokenFrom(mail.text);
    expect(mail.text).toContain('https://app.kotobacms.test/verify-email?token=');
    expect(await verifyEmail(ctx, token, meta)).toBe(true);
    expect(await verifyEmail(ctx, token, meta)).toBe(false);
    const [u] = await database.db.select().from(users);
    expect(u!.emailVerifiedAt).not.toBeNull();
  });

  it('validates registration input', async () => {
    expect(await register({ username: 'root' })).toMatchObject({
      error: { field: 'username', code: 'reserved' },
    });
    expect(await register({ email: 'bad' })).toMatchObject({
      error: { field: 'email', code: 'invalid' },
    });
    expect(await register({ password: 'password1234' })).toMatchObject({
      error: { field: 'password', code: 'common' },
    });
    expect(await register({ acceptTerms: false })).toMatchObject({ error: { field: 'terms' } });
  });

  it('blocks and flags banned usernames', async () => {
    await database.db.insert(bannedWords).values({ term: 'scam', match: 'substring' });
    expect(await register({ username: 'sc4m-shop' })).toMatchObject({
      error: { field: 'username', code: 'banned' },
    });
    const [event] = await database.db.select().from(moderationEvents);
    expect(event).toMatchObject({
      kind: 'banned_word',
      context: 'registration.username',
      matchedTerm: 'scam',
    });
  });

  it('logs in by username or email, and locks progressively', async () => {
    await register();
    expect((await loginWithPassword(ctx, 'ALICE', 'tangerine-violin-42', meta)).status).toBe('ok');
    expect(
      (await loginWithPassword(ctx, 'alice@example.com', 'tangerine-violin-42', meta)).status,
    ).toBe('ok');
    expect((await loginWithPassword(ctx, 'nobody', 'whatever-password', meta)).status).toBe(
      'invalid',
    );

    for (let i = 0; i < 5; i++) {
      expect((await loginWithPassword(ctx, 'alice', 'wrong-password!', meta)).status).toBe(
        'invalid',
      );
    }
    // Locked now: even the right password is refused.
    expect((await loginWithPassword(ctx, 'alice', 'tangerine-violin-42', meta)).status).toBe(
      'locked',
    );
    clock = new Date(clock.getTime() + 61_000);
    const ok = await loginWithPassword(ctx, 'alice', 'tangerine-violin-42', meta);
    expect(ok.status).toBe('ok');
    if (ok.status !== 'ok') return;
    await completeLogin(ctx, ok.user, meta, 'password');
    const [u] = await database.db.select().from(users);
    expect(u!.failedLoginCount).toBe(0);
    expect(u!.lockedUntil).toBeNull();
  });

  it('refuses suspended accounts', async () => {
    await register();
    await database.db.update(users).set({ status: 'suspended' });
    expect((await loginWithPassword(ctx, 'alice', 'tangerine-violin-42', meta)).status).toBe(
      'invalid',
    );
  });

  it('expires idle sessions and drops sessions of suspended users', async () => {
    const r = await register();
    if (!r.ok) throw new Error();
    const { token } = await createSession(ctx, r.user.id, 'active', meta);
    expect(await resolveSession(ctx, token)).not.toBeNull();
    clock = new Date(clock.getTime() + SESSION_IDLE_MS + 1000);
    expect(await resolveSession(ctx, token)).toBeNull();
    expect(await database.db.select().from(sessions)).toHaveLength(0);

    const second = await createSession(ctx, r.user.id, 'active', meta);
    await database.db.update(users).set({ status: 'suspended' });
    expect(await resolveSession(ctx, second.token)).toBeNull();
  });

  it('resets a password once, revoking sessions', async () => {
    const r = await register();
    if (!r.ok) throw new Error();
    await createSession(ctx, r.user.id, 'active', meta);
    await requestPasswordReset(ctx, 'ALICE@example.com', meta);
    await requestPasswordReset(ctx, 'nobody@example.com', meta);
    await flush();
    const resetMails = mailer.sent.filter((m) => m.subject === 'Reset your password');
    expect(resetMails).toHaveLength(1);
    const token = tokenFrom(resetMails[0]!.text);

    expect(await resetPassword(ctx, token, 'short', meta)).toEqual({
      ok: false,
      error: 'tooShort',
    });
    expect(await resetPassword(ctx, token, 'new-orchid-lantern', meta)).toEqual({ ok: true });
    expect(await resetPassword(ctx, token, 'another-orchid-lantern', meta)).toEqual({
      ok: false,
      error: 'invalid_token',
    });
    expect(await database.db.select().from(sessions)).toHaveLength(0);
    expect((await loginWithPassword(ctx, 'alice', 'new-orchid-lantern', meta)).status).toBe('ok');
  });

  it('expires reset links after 30 minutes', async () => {
    await register();
    await requestPasswordReset(ctx, 'alice@example.com', meta);
    await flush();
    const token = tokenFrom(mailer.last()!.text);
    clock = new Date(clock.getTime() + 31 * 60 * 1000);
    expect(await resetPassword(ctx, token, 'new-orchid-lantern', meta)).toEqual({
      ok: false,
      error: 'invalid_token',
    });
  });

  it('changes the password and keeps only the current session', async () => {
    const r = await register();
    if (!r.ok) throw new Error();
    const a = await createSession(ctx, r.user.id, 'active', meta);
    await createSession(ctx, r.user.id, 'active', meta);
    expect(
      await changePassword(
        ctx,
        r.user,
        { current: 'nope', next: 'new-orchid-lantern' },
        { ...meta, sessionId: a.session.id },
      ),
    ).toEqual({ ok: false, error: 'wrong_password' });
    expect(
      await changePassword(
        ctx,
        r.user,
        { current: 'tangerine-violin-42', next: 'new-orchid-lantern' },
        { ...meta, sessionId: a.session.id },
      ),
    ).toEqual({ ok: true });
    expect((await listActiveSessions(ctx, r.user.id)).map((s) => s.id)).toEqual([a.session.id]);
  });

  it('enrolls TOTP, issues recovery codes, rejects replays and can be disabled', async () => {
    const r = await register();
    if (!r.ok) throw new Error();
    const setup = await beginTotpSetup(ctx, r.user);
    if (!setup.ok) throw new Error();
    expect(setup.qrSvg).toContain('<svg');
    expect(setup.uri).toContain(setup.secret);

    expect(await confirmTotpSetup(ctx, r.user, '000000', meta)).toEqual({
      ok: false,
      error: 'invalid_code',
    });
    const enabled = await confirmTotpSetup(
      ctx,
      r.user,
      totpCode(setup.secret, totpStep(clock)),
      meta,
    );
    if (!enabled.ok) throw new Error();
    expect(enabled.recoveryCodes).toHaveLength(10);
    expect(await twoFactorStatus(ctx.db, r.user.id)).toEqual({
      totp: true,
      passkeys: 0,
      recoveryCodesLeft: 10,
      enabled: true,
    });
    expect((await beginTotpSetup(ctx, r.user)).ok).toBe(false);

    // The code used for enrollment cannot log in again; the next step's code can, once.
    expect(await verifyTotpLogin(ctx, r.user.id, totpCode(setup.secret, totpStep(clock)))).toBe(
      false,
    );
    clock = new Date(clock.getTime() + 30_000);
    const next = totpCode(setup.secret, totpStep(clock));
    expect(await verifyTotpLogin(ctx, r.user.id, next)).toBe(true);
    expect(await verifyTotpLogin(ctx, r.user.id, next)).toBe(false);

    const code = enabled.recoveryCodes![0]!;
    expect(await useRecoveryCode(ctx, r.user.id, code.toUpperCase())).toBe(true);
    expect(await useRecoveryCode(ctx, r.user.id, code)).toBe(false);
    expect((await twoFactorStatus(ctx.db, r.user.id)).recoveryCodesLeft).toBe(9);

    expect(await disableTotp(ctx, r.user, meta)).toEqual({ ok: true });
    expect(await twoFactorStatus(ctx.db, r.user.id)).toEqual({
      totp: false,
      passkeys: 0,
      recoveryCodesLeft: 0,
      enabled: false,
    });
  });

  it('does not let the superadmin remove the last second factor', async () => {
    const r = await register();
    if (!r.ok) throw new Error();
    await database.db.update(users).set({ isSuperadmin: true }).where(eq(users.id, r.user.id));
    const admin = { ...r.user, isSuperadmin: true };
    const setup = await beginTotpSetup(ctx, admin);
    if (!setup.ok) throw new Error();
    await confirmTotpSetup(ctx, admin, totpCode(setup.secret, totpStep(clock)), meta);
    expect(await disableTotp(ctx, admin, meta)).toEqual({
      ok: false,
      error: 'last_factor_superadmin',
    });
  });

  it('binds passkeys to the app host and makes challenges single-use', async () => {
    const r = await register();
    if (!r.ok) throw new Error();
    const reg = await passkeyRegistrationOptions(ctx, r.user);
    expect(reg.options.rp.id).toBe('app.kotobacms.test');
    expect(reg.options.authenticatorSelection?.residentKey).toBe('required');

    const login = await passkeyLoginOptions(ctx, null);
    expect(login.options.rpId).toBe('app.kotobacms.test');
    expect(login.options.userVerification).toBe('required');
    const fake = {
      id: 'unknown',
      rawId: 'unknown',
      type: 'public-key',
      response: {},
      clientExtensionResults: {},
    };
    expect(
      await finishPasskeyLogin(ctx, { handle: login.handle, response: fake as never }),
    ).toBeNull();
    expect(
      await finishPasskeyLogin(ctx, { handle: login.handle, response: fake as never }),
    ).toBeNull();
    expect(
      await finishPasskeyLogin(ctx, { handle: undefined, response: fake as never }),
    ).toBeNull();
  });
});
