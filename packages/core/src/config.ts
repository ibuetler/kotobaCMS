import { z } from 'zod';
import { platformHosts, type PlatformHosts } from '@kotoba/shared';

const secret = z.string().min(32, 'must be at least 32 characters');
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));
const intWithDefault = (def: number) => z.coerce.number().int().positive().default(def);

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

  DATABASE_URL: z.string().url(),
  SESSION_SECRET: secret,
  PREVIEW_TOKEN_SECRET: secret,
  /** 32-byte key (64 hex chars) for encrypting secrets at rest, e.g. TOTP seeds. */
  DATA_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters (openssl rand -hex 32)'),

  SUPERADMIN_USERNAME: optionalString,
  SUPERADMIN_EMAIL: optionalString.pipe(z.string().email().optional()),

  AI_PROVIDER: z.enum(['anthropic', 'openai']).default('anthropic'),
  AI_MODEL: optionalString,
  AI_VISION_MODEL: optionalString,
  AI_API_KEY: optionalString,

  /** Site workspaces, published snapshots and media (REQUIREMENT.md §6.4). */
  DATA_DIR: z.string().default('/data'),
  SITES_PER_USER_LIMIT: intWithDefault(10),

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
