import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const userStatus = pgEnum('user_status', ['active', 'suspended', 'deleted']);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    username: text('username').notNull(),
    email: text('email').notNull(),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    passwordHash: text('password_hash'),
    isSuperadmin: boolean('is_superadmin').notNull().default(false),
    isFree: boolean('is_free').notNull().default(false),
    status: userStatus('status').notNull().default('active'),
    termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    /** Consecutive failed password/2FA attempts, for progressive lockout (AUTH-8). */
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('users_username_lower_idx').on(sql`lower(${t.username})`),
    uniqueIndex('users_email_lower_idx').on(sql`lower(${t.email})`),
  ],
);

export const emailTokenPurpose = pgEnum('email_token_purpose', [
  'verify_email',
  'password_reset',
  'superadmin_setup',
]);

export const emailTokens = pgTable(
  'email_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: emailTokenPurpose('purpose').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('email_tokens_user_idx').on(t.userId, t.purpose)],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    ip: inet('ip'),
    details: jsonb('details').$type<Record<string, unknown>>(),
  },
  (t) => [index('audit_log_at_idx').on(t.at), index('audit_log_actor_idx').on(t.actorUserId)],
);

/** Runtime settings the superadmin may change without a restart (REQUIREMENT.md ADM-7). */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sessionStage = pgEnum('session_stage', ['mfa_pending', 'active']);

/** Login sessions. Only a SHA-256 hash of the cookie token is stored. */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenHash: text('token_hash').notNull().unique(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    stage: sessionStage('stage').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ip: inet('ip'),
    userAgent: text('user_agent'),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

export const userTotp = pgTable('user_totp', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** AES-256-GCM encrypted base32 secret. */
  secretEnc: text('secret_enc').notNull(),
  /** Null while enrollment is pending confirmation. */
  enabledAt: timestamp('enabled_at', { withTimezone: true }),
  /** Last accepted time step, to reject code replay. */
  lastUsedStep: bigint('last_used_step', { mode: 'number' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const userPasskeys = pgTable(
  'user_passkeys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull().unique(),
    /** base64url COSE public key. */
    publicKey: text('public_key').notNull(),
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    transports: jsonb('transports').$type<string[]>(),
    deviceType: text('device_type'),
    backedUp: boolean('backed_up').notNull().default(false),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [index('user_passkeys_user_idx').on(t.userId)],
);

export const userRecoveryCodes = pgTable(
  'user_recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('user_recovery_codes_user_idx').on(t.userId)],
);

export const challengePurpose = pgEnum('challenge_purpose', ['passkey_register', 'passkey_login']);

/** Short-lived WebAuthn challenges, referenced by a random handle. */
export const authChallenges = pgTable('auth_challenges', {
  id: uuid('id').primaryKey().defaultRandom(),
  handleHash: text('handle_hash').notNull().unique(),
  purpose: challengePurpose('purpose').notNull(),
  challenge: text('challenge').notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const bannedWordMatch = pgEnum('banned_word_match', ['word', 'substring']);

/** Banned words (REQUIREMENT.md MOD-1). Managed in the admin console from M4. */
export const bannedWords = pgTable(
  'banned_words',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    term: text('term').notNull(),
    match: bannedWordMatch('match').notNull().default('word'),
    category: text('category'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('banned_words_term_lower_idx').on(sql`lower(${t.term})`)],
);

/** Flagged events for the superadmin moderation queue (REQUIREMENT.md MOD-3). */
export const moderationEvents = pgTable(
  'moderation_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    kind: text('kind').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    siteId: uuid('site_id'),
    context: text('context').notNull(),
    matchedTerm: text('matched_term'),
    details: jsonb('details').$type<Record<string, unknown>>(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [index('moderation_events_at_idx').on(t.at)],
);

// ------------------------------------------------------------------- sites (M2)

export const siteStatus = pgEnum('site_status', [
  'draft',
  'pending_approval',
  'pending_dns',
  'live',
  'suspended',
  'deleted',
]);

/** Color palette stored with a site (see @kotoba/shared palette.ts). */
export type SitePalette = {
  presetId: string | null;
  light: Record<string, string>;
  dark: Record<string, string>;
};

export const sites = pgTable(
  'sites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    status: siteStatus('status').notNull().default('draft'),
    profile: text('profile').notNull(),
    palette: jsonb('palette').$type<SitePalette>().notNull(),
    contentLanguage: text('content_language').notNull().default('en'),
    description: text('description'),
    showcaseOptIn: boolean('showcase_opt_in').notNull().default(false),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [index('sites_status_idx').on(t.status)],
);

export const siteRole = pgEnum('site_role', ['owner', 'editor']);

export const siteMembers = pgTable(
  'site_members',
  {
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: siteRole('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('site_members_pk').on(t.siteId, t.userId),
    index('site_members_user_idx').on(t.userId),
  ],
);

export const hostnameKind = pgEnum('hostname_kind', ['platform', 'custom', 'apex_redirect']);
export const hostnameStatus = pgEnum('hostname_status', [
  'reserved',
  'pending_dns',
  'active',
  'inactive',
]);

/** Hostnames of a site (REQUIREMENT.md §3, §6.5). M2 only reserves the platform hostname. */
export const hostnames = pgTable(
  'hostnames',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    hostname: text('hostname').notNull().unique(),
    kind: hostnameKind('kind').notNull(),
    status: hostnameStatus('status').notNull().default('reserved'),
    verificationToken: text('verification_token'),
    isPrimary: boolean('is_primary').notNull().default(false),
    dnsCheckedAt: timestamp('dns_checked_at', { withTimezone: true }),
    certStatus: text('cert_status'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('hostnames_site_idx').on(t.siteId)],
);
