import { randomBytes } from 'node:crypto';
import { and, count, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import QRCode from 'qrcode';
import { audit } from '../audit.js';
import { generateToken, hashToken, safeEqual } from '../crypto.js';
import type { DbOrTx } from '../db/client.js';
import { authChallenges, userPasskeys, userRecoveryCodes, userTotp } from '../db/schema.js';
import { base32Encode, generateTotpSecret, otpauthUri, verifyTotp } from './totp.js';
import { sendLater, type AuthContext, type RequestMeta } from './context.js';
import { emails } from './emails.js';
import type { SessionUser } from './sessions.js';

export const RECOVERY_CODE_COUNT = 10;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

// ------------------------------------------------------------------ overview

export interface TwoFactorStatus {
  totp: boolean;
  passkeys: number;
  recoveryCodesLeft: number;
  enabled: boolean;
}

export async function twoFactorStatus(db: DbOrTx, userId: string): Promise<TwoFactorStatus> {
  const [[totp], [pk], [rc]] = await Promise.all([
    db
      .select({ n: count() })
      .from(userTotp)
      .where(and(eq(userTotp.userId, userId), isNotNull(userTotp.enabledAt))),
    db.select({ n: count() }).from(userPasskeys).where(eq(userPasskeys.userId, userId)),
    db
      .select({ n: count() })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt))),
  ]);
  const status = {
    totp: (totp?.n ?? 0) > 0,
    passkeys: pk?.n ?? 0,
    recoveryCodesLeft: rc?.n ?? 0,
  };
  return { ...status, enabled: status.totp || status.passkeys > 0 };
}

function notify(ctx: AuthContext, user: SessionUser, event: string) {
  sendLater(ctx, emails.securityNotice(user.email, user.username, event));
}

// ------------------------------------------------------------- recovery codes

function newRecoveryCode(): string {
  const raw = base32Encode(randomBytes(7)).slice(0, 10).toLowerCase();
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

const normalizeRecoveryCode = (code: string) => code.toLowerCase().replace(/[^a-z2-7]/g, '');

/** Replaces all recovery codes; returns the new plaintext codes (shown once). */
export async function regenerateRecoveryCodes(db: DbOrTx, userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  await db.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
  await db
    .insert(userRecoveryCodes)
    .values(codes.map((c) => ({ userId, codeHash: hashToken(normalizeRecoveryCode(c)) })));
  return codes;
}

export async function useRecoveryCode(
  ctx: AuthContext,
  userId: string,
  code: string,
): Promise<boolean> {
  const normalized = normalizeRecoveryCode(code);
  if (normalized.length !== 10) return false;
  const used = await ctx.db
    .update(userRecoveryCodes)
    .set({ usedAt: ctx.now() })
    .where(
      and(
        eq(userRecoveryCodes.userId, userId),
        eq(userRecoveryCodes.codeHash, hashToken(normalized)),
        isNull(userRecoveryCodes.usedAt),
      ),
    )
    .returning({ id: userRecoveryCodes.id });
  return used.length > 0;
}

/** When the first second factor is added, recovery codes are created and returned. */
async function codesIfFirstFactor(db: DbOrTx, userId: string, before: TwoFactorStatus) {
  return before.enabled ? undefined : regenerateRecoveryCodes(db, userId);
}

// ------------------------------------------------------------------------ TOTP

export async function beginTotpSetup(
  ctx: AuthContext,
  user: SessionUser,
): Promise<
  { ok: true; secret: string; uri: string; qrSvg: string } | { ok: false; error: 'already_enabled' }
> {
  const [existing] = await ctx.db.select().from(userTotp).where(eq(userTotp.userId, user.id));
  if (existing?.enabledAt) return { ok: false, error: 'already_enabled' };
  const secret = generateTotpSecret();
  const secretEnc = ctx.secretBox.seal(secret, `totp:${user.id}`);
  await ctx.db
    .insert(userTotp)
    .values({ userId: user.id, secretEnc })
    .onConflictDoUpdate({
      target: userTotp.userId,
      set: { secretEnc, enabledAt: null, lastUsedStep: null, createdAt: ctx.now() },
    });
  const uri = otpauthUri({
    secret,
    account: user.username,
    issuer: `kotobaCMS (${ctx.config.BASE_DOMAIN})`,
  });
  const qrSvg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { ok: true, secret, uri, qrSvg };
}

export async function confirmTotpSetup(
  ctx: AuthContext,
  user: SessionUser,
  code: string,
  meta: RequestMeta,
): Promise<
  { ok: true; recoveryCodes?: string[] } | { ok: false; error: 'no_pending_setup' | 'invalid_code' }
> {
  const [row] = await ctx.db.select().from(userTotp).where(eq(userTotp.userId, user.id));
  if (!row || row.enabledAt) return { ok: false, error: 'no_pending_setup' };
  const secret = ctx.secretBox.open(row.secretEnc, `totp:${user.id}`);
  const step = verifyTotp(secret, code, ctx.now());
  if (step === null) return { ok: false, error: 'invalid_code' };
  const before = await twoFactorStatus(ctx.db, user.id);
  const recoveryCodes = await ctx.db.transaction(async (tx) => {
    await tx
      .update(userTotp)
      .set({ enabledAt: ctx.now(), lastUsedStep: step })
      .where(eq(userTotp.userId, user.id));
    await audit(tx, {
      action: 'auth.totp_enabled',
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ip: meta.ip ?? null,
    });
    return codesIfFirstFactor(tx, user.id, before);
  });
  notify(ctx, user, 'authenticator app added');
  return recoveryCodes ? { ok: true, recoveryCodes } : { ok: true };
}

/** Verifies a TOTP login code (with replay protection). */
export async function verifyTotpLogin(
  ctx: AuthContext,
  userId: string,
  code: string,
): Promise<boolean> {
  const [row] = await ctx.db
    .select()
    .from(userTotp)
    .where(and(eq(userTotp.userId, userId), isNotNull(userTotp.enabledAt)));
  if (!row) return false;
  const secret = ctx.secretBox.open(row.secretEnc, `totp:${userId}`);
  const step = verifyTotp(secret, code, ctx.now(), row.lastUsedStep);
  if (step === null) return false;
  // Conditional update: two concurrent requests with the same code cannot both win.
  const updated = await ctx.db
    .update(userTotp)
    .set({ lastUsedStep: step })
    .where(and(eq(userTotp.userId, userId), sql`coalesce(${userTotp.lastUsedStep}, -1) < ${step}`))
    .returning({ userId: userTotp.userId });
  return updated.length > 0;
}

export type RemoveFactorError = 'not_found' | 'last_factor_superadmin';

export async function disableTotp(
  ctx: AuthContext,
  user: SessionUser,
  meta: RequestMeta,
): Promise<{ ok: true } | { ok: false; error: RemoveFactorError }> {
  const status = await twoFactorStatus(ctx.db, user.id);
  if (!status.totp) return { ok: false, error: 'not_found' };
  if (user.isSuperadmin && status.passkeys === 0)
    return { ok: false, error: 'last_factor_superadmin' };
  await ctx.db.transaction(async (tx) => {
    await tx.delete(userTotp).where(eq(userTotp.userId, user.id));
    if (status.passkeys === 0)
      await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, user.id));
    await audit(tx, {
      action: 'auth.totp_disabled',
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ip: meta.ip ?? null,
    });
  });
  notify(ctx, user, 'authenticator app removed');
  return { ok: true };
}

// -------------------------------------------------------------------- passkeys

/**
 * Passkeys are bound to the app host only (rpID = app.BASE_DOMAIN). Using the base
 * domain would let any user site on a sibling subdomain request assertions for them.
 */
function rp(ctx: AuthContext) {
  return { rpID: ctx.config.hosts.app, origin: ctx.config.appOrigin, rpName: 'kotobaCMS' };
}

async function storeChallenge(
  db: DbOrTx,
  purpose: 'passkey_register' | 'passkey_login',
  challenge: string,
  userId: string | null,
  now: Date,
): Promise<string> {
  const handle = generateToken();
  await db.insert(authChallenges).values({
    handleHash: hashToken(handle),
    purpose,
    challenge,
    userId,
    expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
  });
  return handle;
}

/** Single use: the challenge row is deleted when read. */
async function takeChallenge(
  ctx: AuthContext,
  handle: string | undefined,
  purpose: 'passkey_register' | 'passkey_login',
) {
  if (!handle) return null;
  const [row] = await ctx.db
    .delete(authChallenges)
    .where(
      and(eq(authChallenges.handleHash, hashToken(handle)), eq(authChallenges.purpose, purpose)),
    )
    .returning();
  if (!row || row.expiresAt <= ctx.now()) return null;
  return row;
}

export async function passkeyRegistrationOptions(
  ctx: AuthContext,
  user: SessionUser,
): Promise<{ options: PublicKeyCredentialCreationOptionsJSON; handle: string }> {
  const existing = await ctx.db
    .select({ id: userPasskeys.credentialId, transports: userPasskeys.transports })
    .from(userPasskeys)
    .where(eq(userPasskeys.userId, user.id));
  const { rpID, rpName } = rp(ctx);
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.username,
    userDisplayName: user.username,
    userID: Buffer.from(user.id.replace(/-/g, ''), 'hex'),
    attestationType: 'none',
    excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports ?? undefined })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
  });
  const handle = await storeChallenge(
    ctx.db,
    'passkey_register',
    options.challenge,
    user.id,
    ctx.now(),
  );
  return { options, handle };
}

export async function finishPasskeyRegistration(
  ctx: AuthContext,
  user: SessionUser,
  input: { handle: string | undefined; response: RegistrationResponseJSON; name?: string },
  meta: RequestMeta,
): Promise<
  | { ok: true; recoveryCodes?: string[] }
  | { ok: false; error: 'invalid_challenge' | 'verification_failed' }
> {
  const challenge = await takeChallenge(ctx, input.handle, 'passkey_register');
  if (!challenge || challenge.userId !== user.id) return { ok: false, error: 'invalid_challenge' };
  const { rpID, origin } = rp(ctx);
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false,
    });
  } catch (err) {
    ctx.log.warn({ err }, 'passkey registration rejected');
    return { ok: false, error: 'verification_failed' };
  }
  if (!verification.verified) return { ok: false, error: 'verification_failed' };
  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const before = await twoFactorStatus(ctx.db, user.id);
  const name = (input.name ?? '').trim().slice(0, 60) || 'Passkey';
  const recoveryCodes = await ctx.db.transaction(async (tx) => {
    await tx.insert(userPasskeys).values({
      userId: user.id,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      transports: credential.transports ?? null,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      name,
    });
    await audit(tx, {
      action: 'auth.passkey_added',
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ip: meta.ip ?? null,
      details: { name },
    });
    return codesIfFirstFactor(tx, user.id, before);
  });
  notify(ctx, user, `passkey "${name}" added`);
  return recoveryCodes ? { ok: true, recoveryCodes } : { ok: true };
}

/**
 * Authentication options. With a user (second factor) the allowed credentials are
 * that user's passkeys; without one (passwordless) the browser offers any
 * discoverable passkey for this site.
 */
export async function passkeyLoginOptions(
  ctx: AuthContext,
  userId: string | null,
): Promise<{ options: PublicKeyCredentialRequestOptionsJSON; handle: string }> {
  const allow = userId
    ? await ctx.db
        .select({ id: userPasskeys.credentialId, transports: userPasskeys.transports })
        .from(userPasskeys)
        .where(eq(userPasskeys.userId, userId))
    : [];
  const options = await generateAuthenticationOptions({
    rpID: rp(ctx).rpID,
    allowCredentials: allow.map((c) => ({ id: c.id, transports: c.transports ?? undefined })),
    userVerification: userId ? 'preferred' : 'required',
  });
  const handle = await storeChallenge(
    ctx.db,
    'passkey_login',
    options.challenge,
    userId,
    ctx.now(),
  );
  return { options, handle };
}

/** Verifies a passkey assertion; returns the authenticated user id or null. */
export async function finishPasskeyLogin(
  ctx: AuthContext,
  input: { handle: string | undefined; response: AuthenticationResponseJSON },
): Promise<string | null> {
  const challenge = await takeChallenge(ctx, input.handle, 'passkey_login');
  if (!challenge) return null;
  const [passkey] = await ctx.db
    .select()
    .from(userPasskeys)
    .where(eq(userPasskeys.credentialId, String(input.response?.id ?? '')))
    .limit(1);
  if (!passkey) return null;
  // A second-factor challenge only accepts the pending user's own passkeys.
  if (challenge.userId && !safeEqual(challenge.userId, passkey.userId)) return null;
  const { rpID, origin } = rp(ctx);
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: passkey.credentialId,
        publicKey: Buffer.from(passkey.publicKey, 'base64url'),
        counter: passkey.counter,
        transports: passkey.transports ?? undefined,
      },
      // Passwordless login: the passkey must prove user verification (PIN/biometrics).
      requireUserVerification: challenge.userId === null,
    });
  } catch (err) {
    ctx.log.warn({ err }, 'passkey assertion rejected');
    return null;
  }
  if (!verification.verified) return null;
  await ctx.db
    .update(userPasskeys)
    .set({ counter: verification.authenticationInfo.newCounter, lastUsedAt: ctx.now() })
    .where(eq(userPasskeys.id, passkey.id));
  return passkey.userId;
}

export async function listPasskeys(db: DbOrTx, userId: string) {
  return db
    .select({
      id: userPasskeys.id,
      name: userPasskeys.name,
      createdAt: userPasskeys.createdAt,
      lastUsedAt: userPasskeys.lastUsedAt,
      backedUp: userPasskeys.backedUp,
    })
    .from(userPasskeys)
    .where(eq(userPasskeys.userId, userId))
    .orderBy(userPasskeys.createdAt);
}

export async function removePasskey(
  ctx: AuthContext,
  user: SessionUser,
  passkeyId: string,
  meta: RequestMeta,
): Promise<{ ok: true } | { ok: false; error: RemoveFactorError }> {
  const status = await twoFactorStatus(ctx.db, user.id);
  const [pk] = await ctx.db
    .select()
    .from(userPasskeys)
    .where(and(eq(userPasskeys.id, passkeyId), eq(userPasskeys.userId, user.id)));
  if (!pk) return { ok: false, error: 'not_found' };
  const isLast = !status.totp && status.passkeys === 1;
  if (user.isSuperadmin && isLast) return { ok: false, error: 'last_factor_superadmin' };
  await ctx.db.transaction(async (tx) => {
    await tx.delete(userPasskeys).where(eq(userPasskeys.id, pk.id));
    if (isLast) await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, user.id));
    await audit(tx, {
      action: 'auth.passkey_removed',
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ip: meta.ip ?? null,
      details: { name: pk.name },
    });
  });
  notify(ctx, user, `passkey "${pk.name}" removed`);
  return { ok: true };
}

export async function regenerateRecoveryCodesFor(
  ctx: AuthContext,
  user: SessionUser,
  meta: RequestMeta,
): Promise<{ ok: true; codes: string[] } | { ok: false; error: 'no_2fa' }> {
  if (!(await twoFactorStatus(ctx.db, user.id)).enabled) return { ok: false, error: 'no_2fa' };
  const codes = await regenerateRecoveryCodes(ctx.db, user.id);
  await audit(ctx.db, {
    action: 'auth.recovery_codes_regenerated',
    actorUserId: user.id,
    targetType: 'user',
    targetId: user.id,
    ip: meta.ip ?? null,
  });
  notify(ctx, user, 'recovery codes regenerated');
  return { ok: true, codes };
}

/** Purges expired WebAuthn challenges (called opportunistically). */
export async function purgeExpiredChallenges(db: DbOrTx, now: Date) {
  await db.delete(authChallenges).where(sql`${authChallenges.expiresAt} < ${now}`);
}
