import { sql } from 'drizzle-orm';
import {
  bigint,
  date,
  bigserial,
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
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
    /** Account deletion (DEL-2): the account is removed for good 30 days later. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    /** When the "removed for good soon" email went out (DEL-3). */
    purgeNoticeAt: timestamp('purge_notice_at', { withTimezone: true }),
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
    /** From the list shipped with kotobaCMS (synced on deploy); can be turned off, not deleted. */
    builtin: boolean('builtin').notNull().default(false),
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
    resolvedBy: uuid('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    /** What the superadmin decided, e.g. "dismissed", "approved", "rejected", "suspended". */
    resolution: text('resolution'),
  },
  (t) => [
    index('moderation_events_at_idx').on(t.at),
    index('moderation_events_open_idx').on(t.resolvedAt, t.at),
  ],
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
    /** The status to return to when a suspension is lifted (MOD-5). */
    suspendedFrom: siteStatus('suspended_from'),
    /** The status to restore a deleted site to (DEL-1). */
    deletedFrom: siteStatus('deleted_from'),
    /** When the superadmin approved the first publish (PUB-3); null = never approved. */
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    /** Under re-review: publishes wait for approval again (PUB-4). */
    reReview: boolean('re_review').notNull().default(false),
    /** The publish that `published/<siteId>/current` points to. */
    livePublishN: integer('live_publish_n'),
    /** Superadmin hid the showcase tile (LAND-2). */
    showcaseHidden: boolean('showcase_hidden').notNull().default(false),
    /** Last screenshot thumbnail (LAND-6). */
    thumbnailAt: timestamp('thumbnail_at', { withTimezone: true }),
    /** Monthly token allowance set by the superadmin; null = the default (TOK-3). */
    tokenAllowance: integer('token_allowance'),
    /** Set on the workspace a superadmin uses to edit this starter template (TPL). */
    /** Languages besides `contentLanguage`, each in its own folder (`en/`, `fr/`, …). */
    extraLanguages: text('extra_languages')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    templateId: text('template_id'),
  },
  (t) => [index('sites_status_idx').on(t.status)],
);

/**
 * Starter templates changed in the admin console (TPL). Built-in templates come from
 * the repository's `profiles/`; a row overrides them. Null metadata means "as built in";
 * `filesSavedAt` set means the files live in `DATA_DIR/templates/<id>/files`.
 */
export const siteTemplates = pgTable('site_templates', {
  id: text('id').primaryKey(),
  builtin: boolean('builtin').notNull().default(false),
  name: text('name'),
  description: text('description'),
  defaultDescription: text('default_description'),
  prompt: text('prompt'),
  previewSvg: text('preview_svg'),
  sortOrder: integer('sort_order'),
  hidden: boolean('hidden').notNull().default(false),
  filesSavedAt: timestamp('files_saved_at', { withTimezone: true }),
  /** The template site open in the editor, if any. */
  editSiteId: uuid('edit_site_id').references(() => sites.id, { onDelete: 'set null' }),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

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
    /** Why the last DNS check failed, for the DNS queue (ADM-4). */
    dnsError: text('dns_error'),
    /** null (no route yet) | pending | valid | error (§3.2). */
    certStatus: text('cert_status'),
    certCheckedAt: timestamp('cert_checked_at', { withTimezone: true }),
    /** When a valid certificate was first seen (certificates issued last 7 days, ADM-1). */
    certIssuedAt: timestamp('cert_issued_at', { withTimezone: true }),
    certExpiresAt: timestamp('cert_expires_at', { withTimezone: true }),
    certError: text('cert_error'),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    /** Custom domains (DOM-3): when the current verification began (7 days, then it stops). */
    verifyStartedAt: timestamp('verify_started_at', { withTimezone: true }),
    /** Failed DNS checks in a row, for the back-off between checks (DOM-3). */
    dnsAttempts: integer('dns_attempts').notNull().default(0),
    /** Active custom domains whose DNS stopped pointing here (DOM-6), since when. */
    dnsFailingSince: timestamp('dns_failing_since', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('hostnames_site_idx').on(t.siteId)],
);

// ---- M8: custom domains -------------------------------------------------------

export const domainEntitlementStatus = pgEnum('domain_entitlement_status', [
  'requested',
  'enabled',
  'declined',
  'ended',
]);

/**
 * The custom-domain add-on of a site (DOM-1): an owner asks, a superadmin enables
 * it after payment (or declines), and can end it again (DOM-5). One row per site.
 */
export const customDomainEntitlements = pgTable('custom_domain_entitlements', {
  siteId: uuid('site_id')
    .primaryKey()
    .references(() => sites.id, { onDelete: 'cascade' }),
  status: domainEntitlementStatus('status').notNull(),
  requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
  /** The owner's note with the request (which domain, invoice details). */
  message: text('message'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  /** Why it was declined or ended, shown to the owners. */
  reason: text('reason'),
});

// ---- M3: AI runs, chat, token ledger ------------------------------------------

export const aiRunStatus = pgEnum('ai_run_status', ['running', 'completed', 'failed', 'cancelled']);
export const aiRunKind = pgEnum('ai_run_kind', ['prompt', 'quick_action', 'languages', 'design']);

/** One AI agent run on a site (REQUIREMENT.md AI-7, AI-10). */
export const aiRuns = pgTable(
  'ai_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    kind: aiRunKind('kind').notNull(),
    quickAction: text('quick_action'),
    prompt: text('prompt').notNull(),
    status: aiRunStatus('status').notNull().default('running'),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    steps: integer('steps').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    /** Characters billed by the translation service (DeepL) for this run. */
    characters: integer('characters').notNull().default(0),
    toolLog: jsonb('tool_log').$type<unknown[]>().notNull().default([]),
    commit: text('commit'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('ai_runs_site_idx').on(t.siteId, t.startedAt),
    index('ai_runs_user_idx').on(t.userId, t.startedAt),
    // Concurrency lock (ED-10): at most one running run per site.
    uniqueIndex('ai_runs_one_running_per_site')
      .on(t.siteId)
      .where(sql`status = 'running'`),
  ],
);

export const chatRole = pgEnum('chat_role', ['user', 'assistant', 'system']);

/** Shared per-site chat (ED-10): every message shows its author. */
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => aiRuns.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    role: chatRole('role').notNull(),
    content: text('content').notNull(),
    /** Assistant messages: tool activity log and run outcome. */
    meta: jsonb('meta').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('chat_messages_site_idx').on(t.siteId, t.createdAt)],
);

/** Every AI call, charged to a site (REQUIREMENT.md TOK-1, TOK-2). */
export const tokenLedger = pgTable(
  'token_ledger',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    runId: uuid('run_id').references(() => aiRuns.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('token_ledger_site_idx').on(t.siteId, t.createdAt),
    index('token_ledger_created_idx').on(t.createdAt),
  ],
);

// ---- M6: credits, quota notices, Stripe-ready orders ------------------------------

export const orderProduct = pgEnum('order_product', ['token_pack', 'custom_domain']);
export const orderStatus = pgEnum('order_status', [
  'pending',
  'paid',
  'failed',
  'cancelled',
  'refunded',
]);

/** Purchases (TOK-7). Unused until payments arrive (LATER: Stripe); the shape is ready. */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    product: orderProduct('product').notNull(),
    /** Tokens for a token pack; 1 for a custom domain. */
    quantity: bigint('quantity', { mode: 'number' }).notNull(),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').notNull(),
    status: orderStatus('status').notNull().default('pending'),
    /** e.g. "stripe" and the checkout session id. */
    provider: text('provider'),
    providerRef: text('provider_ref'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
  },
  (t) => [
    index('orders_user_idx').on(t.userId),
    uniqueIndex('orders_provider_ref_idx').on(t.provider, t.providerRef),
  ],
);

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    providerPaymentId: text('provider_payment_id').notNull(),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').notNull(),
    status: text('status').notNull(),
    raw: jsonb('raw').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('payments_provider_id_idx').on(t.provider, t.providerPaymentId)],
);

export const creditKind = pgEnum('credit_kind', ['topup', 'usage', 'adjustment']);

/**
 * Prepaid tokens of a site (TOK-4): top-ups are positive, consumption beyond the
 * monthly allowance is negative. The balance is the sum.
 */
export const tokenCredits = pgTable(
  'token_credits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    kind: creditKind('kind').notNull(),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    note: text('note'),
    reference: text('reference'),
    /** Set when a paid order bought these tokens (LATER). */
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('token_credits_site_idx').on(t.siteId, t.createdAt)],
);

/** Quota emails already sent: one per site, month and level (80 %, 100 %). */
export const quotaNotices = pgTable(
  'quota_notices',
  {
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    period: text('period').notNull(),
    level: integer('level').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('quota_notices_pk').on(t.siteId, t.period, t.level)],
);

// ---- M4: media library ----------------------------------------------------------

export const mediaStatus = pgEnum('media_status', [
  /** Uploaded; being processed and moderated. Not visible to the AI or the site. */
  'pending',
  'approved',
  /** Rejected by moderation; files deleted. */
  'rejected',
  /** Moderation was uncertain (or unavailable): waits for the superadmin. */
  'held',
  /** Not a usable image. */
  'failed',
]);

export type MediaVariant = { file: string; width: number; format: string; bytes: number };
export type MediaModeration = {
  verdict: 'allow' | 'reject' | 'uncertain';
  categories: string[];
  reason: string;
  model: string | null;
  at: string;
};

/** Images of a site (REQUIREMENT.md §4.7). Binaries live on disk, outside git. */
export const media = pgTable(
  'media',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    uploadedBy: uuid('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    status: mediaStatus('status').notNull().default('pending'),
    /** Sanitized original file name, for display only. */
    name: text('name').notNull(),
    /** Detected input format (jpeg, png, webp, avif, gif, heic, svg). */
    format: text('format').notNull(),
    bytes: integer('bytes').notNull(),
    width: integer('width'),
    height: integer('height'),
    variants: jsonb('variants').$type<MediaVariant[]>().notNull().default([]),
    dominantColor: text('dominant_color'),
    /** Tiny blurred placeholder as a data: URL. */
    lqip: text('lqip'),
    alt: text('alt').notNull().default(''),
    altSource: text('alt_source'),
    moderation: jsonb('moderation').$type<MediaModeration>(),
    error: text('error'),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    index('media_site_idx').on(t.siteId, t.createdAt),
    index('media_status_idx').on(t.status),
  ],
);

// ---- M5: publishing -----------------------------------------------------------

export const publishStatus = pgEnum('publish_status', [
  'pending_approval',
  'published',
  'rejected',
  'superseded',
]);

/**
 * Publish snapshots (REQUIREMENT.md PUB-2..5). Each has an immutable export in
 * `published/<siteId>/<n>/`; `published` rows can be rolled back to.
 */
export const publishes = pgTable(
  'publishes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    n: integer('n').notNull(),
    commit: text('commit').notNull(),
    status: publishStatus('status').notNull(),
    publishedBy: uuid('published_by').references(() => users.id, { onDelete: 'set null' }),
    approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    rejectReason: text('reject_reason'),
    /** Approval of a site that was already live (re-review, PUB-4). */
    reReview: boolean('re_review').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('publishes_site_n_idx').on(t.siteId, t.n),
    index('publishes_status_idx').on(t.status),
  ],
);

export const featureRequestStatus = pgEnum('feature_request_status', [
  'open',
  'planned',
  'done',
  'declined',
]);

/**
 * Feature requests members raise from the app (account menu or the editor); the
 * superadmin triages them in the admin console and can reply.
 */
export const featureRequests = pgTable(
  'feature_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The site the member was editing, if sent from the editor. */
    siteId: uuid('site_id').references(() => sites.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    body: text('body').notNull(),
    status: featureRequestStatus('status').notNull().default('open'),
    reply: text('reply'),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('feature_requests_status_idx').on(t.status, t.createdAt),
    index('feature_requests_user_idx').on(t.userId),
  ],
);

/** Screenshots and pictures attached to a feature request (files in DATA_DIR/requests). */
export const featureRequestImages = pgTable(
  'feature_request_images',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id')
      .notNull()
      .references(() => featureRequests.id, { onDelete: 'cascade' }),
    /** jpeg, png, gif or webp, from the file's bytes. */
    format: text('format').notNull(),
    bytes: integer('bytes').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('feature_request_images_request_idx').on(t.requestId)],
);

/**
 * Visitor statistics of published sites (STAT): daily counts per metric, never
 * per person. Metrics: `views` and `visitors` (key ''), `page`, `notfound` (views per
 * path), `referrer`, `country`, `browser`, `os`, `device` (visitors per value).
 */
export const siteStats = pgTable(
  'site_stats',
  {
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    metric: text('metric').notNull(),
    key: text('key').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.day, t.metric, t.key] })],
);

/**
 * Who was already counted today: a hash of the day's secret salt, the site, the IP
 * address and the browser. Removed after a day, together with the salt.
 */
export const siteVisitorHashes = pgTable(
  'site_visitor_hashes',
  {
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    hash: text('hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.day, t.hash] })],
);

/** The secret salt of each day's visitor hashes; deleted once the day is over. */
export const statsSalts = pgTable('stats_salts', {
  day: date('day', { mode: 'string' }).primaryKey(),
  salt: text('salt').notNull(),
});

/**
 * Messages visitors send through a published site's contact form (SRV-1). Untrusted
 * visitor data (SRV-3): shown as text, never given to the AI. No IP address is kept.
 */
export const formSubmissions = pgTable(
  'form_submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** The form's name from its address, e.g. "contact". */
    formId: text('form_id').notNull(),
    /** Field name and value pairs in the order the form sent them. */
    fields: jsonb('fields').$type<[string, string][]>().notNull(),
    /** The visitor's address when the form had a valid `email` field. */
    email: text('email'),
    /** The page the form was on (same site only). */
    page: text('page'),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('form_submissions_site_idx').on(t.siteId, t.createdAt)],
);

/** Invitations to join a site (MEM-1); valid 7 days, for one email address. */
export const siteInvitations = pgTable(
  'site_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Normalized (lower-case); only an account with this verified address can accept. */
    email: text('email').notNull(),
    role: siteRole('role').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('site_invitations_site_email_idx').on(t.siteId, t.email),
    index('site_invitations_email_idx').on(t.email),
  ],
);

export const exportStatus = pgEnum('export_status', ['pending', 'ready', 'failed']);

/** Backup archives of a site (EXP-1), built by the worker; the file expires after 24 h. */
export const siteExports = pgTable(
  'site_exports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    includeChat: boolean('include_chat').notNull().default(false),
    status: exportStatus('status').notNull().default('pending'),
    bytes: bigint('bytes', { mode: 'number' }),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('site_exports_site_idx').on(t.siteId, t.createdAt)],
);
