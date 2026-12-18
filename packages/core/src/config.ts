import { z } from 'zod';
import { platformHosts, type PlatformHosts } from '@kotoba/shared';

const secret = z.string().min(32, 'must be at least 32 characters');
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));
/** Positive integer; unset or empty (`NAME=` in .env) means the default. */
const intWithDefault = (def: number) =>
  z.preprocess(
    (v) => (v === undefined || (typeof v === 'string' && v.trim() === '') ? undefined : v),
    z.coerce.number().int().positive().default(def),
  );

/** Positive integer or unset (`NAME=` in .env): no value. */
const optionalInt = z.preprocess(
  (v) => (v === undefined || (typeof v === 'string' && v.trim() === '') ? undefined : v),
  z.coerce.number().int().positive().optional(),
);

/** Environment schema. Secrets live in .env only (REQUIREMENT.md §7). */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  PORT: intWithDefault(3000),

  BASE_DOMAIN: z
    .string()
    .min(1)
    .transform((v) => v.trim().toLowerCase())
    .refine((v) => /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(v), {
      message: 'must be a valid domain name such as kotobacms.example.com',
    }),
  PUBLIC_IPV4: optionalString,
  PUBLIC_IPV6: optionalString,
  WILDCARD_DNS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * Optional host name customers may CNAME a `www.` custom domain to (DOM-2), e.g.
   * sites.kotobacms.com. It must resolve to PUBLIC_IPV4/PUBLIC_IPV6; empty = A/AAAA only.
   */
  CUSTOM_DOMAIN_CNAME: optionalString,

  /** Traefik integration (REQUIREMENT.md §3.6). */
  TRAEFIK_ENTRYPOINT: z.string().trim().min(1).default('websecure'),
  TRAEFIK_CERT_RESOLVER: z.string().trim().min(1).default('myresolver'),
  /** Traefik service (provider-qualified) that serves sites, set by docker-compose.yml. */
  TRAEFIK_SITES_SERVICE: z.string().trim().min(1).default('kotoba-sites@docker'),
  /**
   * The generated per-site routes file inside the worker container. docker-compose.yml
   * mounts TRAEFIK_DYNAMIC_DIR (a host path) there; unset = routes are not written.
   */
  TRAEFIK_ROUTES_FILE: optionalString,

  /** Chromium for publish thumbnails (LAND-6); unset = no thumbnails. */
  THUMBNAIL_CHROMIUM_PATH: optionalString,

  /** Country database (MaxMind format, e.g. DB-IP Country Lite) for visitor statistics. */
  GEOIP_DB: optionalString,

  DATABASE_URL: z.string().url(),
  SESSION_SECRET: secret,
  PREVIEW_TOKEN_SECRET: secret,
  /** 32-byte key (64 hex chars) for encrypting secrets at rest, e.g. TOTP seeds. */
  DATA_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters (openssl rand -hex 32)'),

  /**
   * open = anyone may register; closed = only addresses on REGISTRATION_ALLOWLIST
   * (invite-only while running a first public release).
   */
  REGISTRATION: z.enum(['open', 'closed']).default('open'),
  /** Comma-separated emails (a@b.ch) or whole domains (@b.ch) allowed when closed. */
  REGISTRATION_ALLOWLIST: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? '')
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),

  SUPERADMIN_USERNAME: optionalString,
  SUPERADMIN_EMAIL: optionalString.pipe(z.string().email().optional()),

  AI_PROVIDER: z.enum(['anthropic', 'openai']).default('anthropic'),
  AI_MODEL: optionalString,
  AI_VISION_MODEL: optionalString,
  AI_API_KEY: optionalString,
  /** Anthropic effort level for agent runs (low | medium | high | xhigh | max). */
  AI_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
  AI_MAX_STEPS: intWithDefault(40),
  AI_RUN_TIMEOUT_SECONDS: intWithDefault(300),
  /** Prompts per user per hour (cost and abuse limit). */
  AI_PROMPTS_PER_HOUR: intWithDefault(60),
  /** Let the AI read public web pages the member links in a prompt (`fetch_page`). */
  AI_WEB_FETCH: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /**
   * Chromium for `view_page` (screenshots of pages a member links, e.g. "style it like
   * this site"); unset = the AI can read linked pages but not see them.
   */
  AI_WEB_VIEW_CHROMIUM_PATH: optionalString,
  /** Web pages the AI may read or view per member per hour. */
  AI_WEB_FETCHES_PER_HOUR: intWithDefault(30),
  /** All sites together per month; unset = no cap (TOK-6). Changeable in the admin console. */
  AI_GLOBAL_MONTHLY_TOKEN_CAP: optionalInt,
  /**
   * DeepL API key for translating sites into further languages; without it the AI
   * translates. Free keys end in `:fx` and use DeepL's free endpoint.
   */
  DEEPL_API_KEY: optionalString,
  /** DeepL characters per month for all sites; changeable in the admin console. */
  DEEPL_MONTHLY_CHARACTERS: intWithDefault(500_000),
  /** Default monthly allowance per site (TOK-3). Changeable in the admin console. */
  FREE_TOKENS_PER_MONTH: intWithDefault(500_000),

  /** Limits for a site's draft files (REQUIREMENT.md AI-4). */
  SITE_MAX_BYTES: intWithDefault(50 * 1024 * 1024),
  SITE_MAX_FILE_BYTES: intWithDefault(1024 * 1024),
  SITE_MAX_FILES: intWithDefault(500),

  /** Media library (REQUIREMENT.md §4.7). */
  MEDIA_MAX_UPLOAD_BYTES: intWithDefault(20 * 1024 * 1024),
  MEDIA_MAX_PER_SITE: intWithDefault(500),
  /** Largest backup archive accepted for import (EXP-3), compressed and unpacked. */
  IMPORT_MAX_BYTES: intWithDefault(1024 * 1024 * 1024),
  /** Decoded size limit (width × height) against decompression bombs. */
  MEDIA_MAX_PIXELS: intWithDefault(80_000_000),

  /** Site workspaces, published snapshots and media (REQUIREMENT.md §6.4). */
  DATA_DIR: z.string().default('/data'),
  SITES_PER_USER_LIMIT: intWithDefault(10),
  /** Different visitors reporting a site before its next publish needs approval (SRV-2). */
  REPORT_REREVIEW_THRESHOLD: intWithDefault(3),

  SMTP_HOST: optionalString,
  SMTP_PORT: intWithDefault(587),
  SMTP_USER: optionalString,
  SMTP_PASSWORD: optionalString,
  SMTP_FROM: optionalString,
});

export type Env = z.infer<typeof envSchema>;

export interface Config extends Env {
  hosts: PlatformHosts;
  /** https:// origin of the editor/admin app, used for Origin checks and links. */
  appOrigin: string;
  landingOrigin: string;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Parses and validates the environment. Throws ConfigError listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const hosts = platformHosts(parsed.data.BASE_DOMAIN);
  return {
    ...parsed.data,
    hosts,
    appOrigin: `https://${hosts.app}`,
    landingOrigin: `https://${hosts.landing}`,
  };
}
