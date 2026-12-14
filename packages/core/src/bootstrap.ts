import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { generateToken, hashToken } from './crypto.js';
import { hashPassword } from './passwords.js';
import type { Db, DbOrTx } from './db/client.js';
import { emailTokens, users } from './db/schema.js';
import { audit } from './audit.js';

export const SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export type BootstrapResult =
  | { status: 'ready'; userId: string }
  | { status: 'setup_required'; userId: string; setupUrl: string; expiresAt: Date }
  | { status: 'not_configured' }
  | { status: 'conflict'; reason: string };

/**
 * Makes sure the superadmin from .env exists (REQUIREMENT.md AUTH-10).
 * While the superadmin has no password, every start issues a fresh one-time
 * setup link (older unused links are revoked) for the caller to log.
 */
export async function ensureSuperadmin(
  db: Db,
  opts: { username?: string; email?: string; appOrigin: string; now?: Date },
): Promise<BootstrapResult> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    // Serialize concurrent starts (app replicas) on the bootstrap.
    await tx.execute(sql`select pg_advisory_xact_lock(7401338)`);

    let [admin] = await tx.select().from(users).where(eq(users.isSuperadmin, true)).limit(1);

    if (!admin) {
      if (!opts.username || !opts.email) return { status: 'not_configured' } as const;
      const [clash] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          or(
            sql`lower(${users.username}) = lower(${opts.username})`,
            sql`lower(${users.email}) = lower(${opts.email})`,
          ),
        )
        .limit(1);
      if (clash) {
        // Never silently promote an existing account.
        return {
          status: 'conflict',
          reason: 'A non-superadmin user already uses SUPERADMIN_USERNAME or SUPERADMIN_EMAIL.',
        } as const;
      }
      [admin] = await tx
        .insert(users)
        .values({
          username: opts.username,
          email: opts.email,
          isSuperadmin: true,
          isFree: true,
          emailVerifiedAt: now,
        })
        .returning();
      await audit(tx, {
        action: 'superadmin.created',
        targetType: 'user',
        targetId: admin!.id,
        details: { username: opts.username },
      });
    }

    if (admin!.passwordHash) return { status: 'ready', userId: admin!.id } as const;

    await tx
      .update(emailTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(emailTokens.userId, admin!.id),
          eq(emailTokens.purpose, 'superadmin_setup'),
          isNull(emailTokens.usedAt),
        ),
      );
    const token = generateToken();
    const expiresAt = new Date(now.getTime() + SETUP_TOKEN_TTL_MS);
    await tx.insert(emailTokens).values({
      userId: admin!.id,
      purpose: 'superadmin_setup',
      tokenHash: hashToken(token),
      expiresAt,
    });
    return {
      status: 'setup_required',
      userId: admin!.id,
      setupUrl: `${opts.appOrigin}/setup/${token}`,
      expiresAt,
    } as const;
  });
}

async function findValidSetupToken(db: DbOrTx, token: string, now: Date) {
  const [row] = await db
    .select({ tokenId: emailTokens.id, userId: users.id, username: users.username })
    .from(emailTokens)
    .innerJoin(users, eq(users.id, emailTokens.userId))
    .where(
      and(
        eq(emailTokens.tokenHash, hashToken(token)),
        eq(emailTokens.purpose, 'superadmin_setup'),
        isNull(emailTokens.usedAt),
        gt(emailTokens.expiresAt, now),
        eq(users.isSuperadmin, true),
        isNull(users.passwordHash),
      ),
    )
    .limit(1);
  return row;
}

/** Returns the superadmin username if the setup token is still valid. */
export async function checkSuperadminSetupToken(
  db: Db,
  token: string,
  now = new Date(),
): Promise<{ username: string } | null> {
  const row = await findValidSetupToken(db, token, now);
  return row ? { username: row.username } : null;
}

/** Sets the superadmin password and consumes the token. Returns false if the token is invalid. */
export async function completeSuperadminSetup(
  db: Db,
  token: string,
  password: string,
  meta: { ip?: string | null; now?: Date } = {},
): Promise<boolean> {
  const now = meta.now ?? new Date();
  const passwordHash = await hashPassword(password);
  return db.transaction(async (tx) => {
    const row = await findValidSetupToken(tx, token, now);
    if (!row) return false;
    // Consume the token atomically; a concurrent request loses the race here.
    const consumed = await tx
      .update(emailTokens)
      .set({ usedAt: now })
      .where(and(eq(emailTokens.id, row.tokenId), isNull(emailTokens.usedAt)))
      .returning({ id: emailTokens.id });
    if (consumed.length === 0) return false;
    await tx.update(users).set({ passwordHash }).where(eq(users.id, row.userId));
    await audit(tx, {
      action: 'superadmin.password_set',
      actorUserId: row.userId,
      targetType: 'user',
      targetId: row.userId,
      ip: meta.ip ?? null,
    });
    return true;
  });
}
