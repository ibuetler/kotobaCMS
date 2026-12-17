import { loadSettings } from '../settings.js';
import { and, count, desc, eq, isNull, ne } from 'drizzle-orm';
import {
  derivePalette,
  HEX_RE,
  isPaletteVariant,
  paletteFromPreset,
  type Palette,
} from '@kotoba/shared';
import { audit } from '../audit.js';
import { uniqueViolation } from '../db/client.js';
import { hostnames, siteMembers, sites } from '../db/schema.js';
import { checkBanned } from '../auth/banned.js';
import type { AuthContext, RequestMeta } from '../auth/context.js';
import type { SessionUser } from '../auth/sessions.js';
import { gitCommitAll, gitInit } from './git.js';
import { checkSiteLabel, platformHostname } from './hostnames.js';
import type { ProfileCatalog } from './profiles.js';
import { materializeProfile, removeSiteFiles, siteRepoDir } from './workspace.js';

export const CONTENT_LANGUAGE_RE = /^[a-z]{2,3}(-[A-Z]{2})?$/;
export const SITE_NAME_MAX = 80;
export const SITE_DESCRIPTION_MAX = 300;

export type SiteRow = typeof sites.$inferSelect;
export type SiteRole = 'owner' | 'editor';

export interface CreateSiteInput {
  name: string;
  label: string;
  profile: string;
  palette: { presetId: string } | { primary: string };
  description?: string;
  contentLanguage: string;
}

export type CreateSiteError =
  | { field: 'name'; code: 'invalid' | 'banned' }
  | { field: 'label'; code: 'invalid' | 'reserved' | 'taken' | 'banned' }
  | { field: 'profile' | 'palette' | 'contentLanguage'; code: 'invalid' }
  | { field: 'description'; code: 'invalid' | 'banned' }
  | { field: null; code: 'email_unverified' | 'site_limit' };

/** Git author for commits made on behalf of a user (no real email address is stored in git). */
export function gitAuthor(ctx: AuthContext, user: Pick<SessionUser, 'id' | 'username'>) {
  return { name: user.username, email: `${user.id}@users.${ctx.config.BASE_DOMAIN}` };
}

/** A preset or a custom primary color as the full palette; null when invalid. */
export function resolvePalette(
  catalog: ProfileCatalog,
  input: CreateSiteInput['palette'],
): Palette | null {
  if ('presetId' in input) {
    const preset = catalog.preset(input.presetId);
    return preset ? paletteFromPreset(preset) : null;
  }
  const primary = input.primary.toLowerCase();
  return HEX_RE.test(primary) ? { presetId: null, ...derivePalette(primary) } : null;
}

/** Built-in rules plus the labels a superadmin reserved in the settings (ADM-7). */
async function checkLabel(ctx: AuthContext, label: string) {
  const problem = checkSiteLabel(label);
  if (problem) return problem;
  const settings = await loadSettings(ctx.db, ctx.config);
  return settings['hostnames.reserved'].includes(label) ? ('reserved' as const) : null;
}

/** Is `label` usable for a new site? Banned-word hits are not flagged here (live typing). */
export async function checkLabelAvailability(
  ctx: AuthContext,
  label: string,
): Promise<{ available: true } | { available: false; reason: 'invalid' | 'reserved' | 'taken' }> {
  const problem = await checkLabel(ctx, label);
  if (problem) return { available: false, reason: problem };
  const host = platformHostname(label, ctx.config.BASE_DOMAIN);
  const [taken] = await ctx.db
    .select({ id: hostnames.id })
    .from(hostnames)
    .where(eq(hostnames.hostname, host))
    .limit(1);
  return taken ? { available: false, reason: 'taken' } : { available: true };
}

/** A new site's settings, the palette already resolved. */
export interface NewSiteFields {
  name: string;
  label: string;
  profile: string;
  palette: Palette;
  description?: string;
  contentLanguage: string;
  extraLanguages?: string[];
}

/**
 * Creates a site (REQUIREMENT.md WIZ-4): database rows, the creator as owner, the
 * reserved platform hostname, and a git workspace seeded from the profile.
 */
export async function createSite(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  input: CreateSiteInput,
  meta: RequestMeta,
): Promise<{ ok: true; site: SiteRow } | { ok: false; error: CreateSiteError }> {
  const palette = resolvePalette(catalog, input.palette);
  if (!palette) return { ok: false, error: { field: 'palette', code: 'invalid' } };
  const profile = catalog.profile(input.profile);
  return createSiteWith(ctx, catalog, user, { ...input, palette }, meta, async (dir, fields) => {
    await materializeProfile({
      sources: catalog.fileSources(profile!.id),
      dest: dir,
      palette,
      vars: {
        'site.name': fields.name,
        'site.description': fields.description ?? profile!.defaultDescription,
        'site.lang': fields.contentLanguage,
        year: String(ctx.now().getUTCFullYear()),
      },
    });
    await gitInit(dir);
    await gitCommitAll(dir, `Create site from the ${profile!.name} profile`, gitAuthor(ctx, user));
  });
}

/**
 * Validates and creates a site; `seed` fills its (new, empty) workspace folder. When
 * seeding fails, the site is removed again and the error thrown.
 */
export async function createSiteWith(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  input: NewSiteFields,
  meta: RequestMeta,
  seed: (dir: string, fields: NewSiteFields, site: SiteRow) => Promise<void>,
  auditDetails: Record<string, unknown> = {},
): Promise<{ ok: true; site: SiteRow } | { ok: false; error: CreateSiteError }> {
  const name = input.name.trim();
  const label = input.label.trim().toLowerCase();
  const description = input.description?.trim() || undefined;

  if (!user.emailVerifiedAt && !user.isSuperadmin)
    return { ok: false, error: { field: null, code: 'email_unverified' } };
  if (!name || name.length > SITE_NAME_MAX)
    return { ok: false, error: { field: 'name', code: 'invalid' } };
  if (description && description.length > SITE_DESCRIPTION_MAX) {
    return { ok: false, error: { field: 'description', code: 'invalid' } };
  }
  const labelProblem = await checkLabel(ctx, label);
  if (labelProblem) return { ok: false, error: { field: 'label', code: labelProblem } };
  const profile = catalog.profile(input.profile);
  if (!profile) return { ok: false, error: { field: 'profile', code: 'invalid' } };
  const palette = input.palette;
  if (!isPaletteVariant(palette.light) || !isPaletteVariant(palette.dark))
    return { ok: false, error: { field: 'palette', code: 'invalid' } };
  if (!CONTENT_LANGUAGE_RE.test(input.contentLanguage)) {
    return { ok: false, error: { field: 'contentLanguage', code: 'invalid' } };
  }
  const extraLanguages = input.extraLanguages ?? [];
  if (
    extraLanguages.length > 10 ||
    extraLanguages.some((l) => !CONTENT_LANGUAGE_RE.test(l) || l === input.contentLanguage)
  ) {
    return { ok: false, error: { field: 'contentLanguage', code: 'invalid' } };
  }

  const flag = { userId: user.id };
  if (await checkBanned(ctx.db, label, { ...flag, context: 'site.hostname' })) {
    return { ok: false, error: { field: 'label', code: 'banned' } };
  }
  if (await checkBanned(ctx.db, name, { ...flag, context: 'site.name' })) {
    return { ok: false, error: { field: 'name', code: 'banned' } };
  }
  if (
    description &&
    (await checkBanned(ctx.db, description, { ...flag, context: 'site.description' }))
  ) {
    return { ok: false, error: { field: 'description', code: 'banned' } };
  }

  if (!user.isSuperadmin) {
    const [owned] = await ctx.db
      .select({ n: count() })
      .from(siteMembers)
      .innerJoin(sites, eq(sites.id, siteMembers.siteId))
      .where(
        and(
          eq(siteMembers.userId, user.id),
          eq(siteMembers.role, 'owner'),
          ne(sites.status, 'deleted'),
        ),
      );
    if ((owned?.n ?? 0) >= ctx.config.SITES_PER_USER_LIMIT) {
      return { ok: false, error: { field: null, code: 'site_limit' } };
    }
  }

  const host = platformHostname(label, ctx.config.BASE_DOMAIN);
  let site: SiteRow;
  try {
    site = await ctx.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(sites)
        .values({
          name,
          profile: profile.id,
          palette: { presetId: palette.presetId, light: palette.light, dark: palette.dark },
          contentLanguage: input.contentLanguage,
          extraLanguages: [...new Set(extraLanguages)],
          description: description ?? null,
          createdBy: user.id,
        })
        .returning();
      await tx.insert(siteMembers).values({ siteId: created!.id, userId: user.id, role: 'owner' });
      await tx
        .insert(hostnames)
        .values({ siteId: created!.id, hostname: host, kind: 'platform', isPrimary: true });
      await audit(tx, {
        action: 'site.created',
        actorUserId: user.id,
        targetType: 'site',
        targetId: created!.id,
        ip: meta.ip ?? null,
        details: { profile: profile.id, hostname: host, ...auditDetails },
      });
      return created!;
    });
  } catch (err) {
    if (uniqueViolation(err)) return { ok: false, error: { field: 'label', code: 'taken' } };
    throw err;
  }

  const dir = siteRepoDir(ctx.config.DATA_DIR, site.id);
  try {
    await seed(dir, { ...input, name, label, description }, site);
  } catch (err) {
    // Never leave a site without a workspace.
    ctx.log.error({ err, siteId: site.id }, 'workspace creation failed');
    await removeSiteFiles(ctx.config.DATA_DIR, site.id).catch(() => {});
    await ctx.db.delete(sites).where(eq(sites.id, site.id));
    throw err;
  }
  return { ok: true, site };
}

export interface SiteSummary {
  id: string;
  name: string;
  status: SiteRow['status'];
  profile: string;
  hostname: string | null;
  role: SiteRole | 'superadmin';
  updatedAt: Date;
}

export async function listSitesForUser(ctx: AuthContext, userId: string): Promise<SiteSummary[]> {
  const rows = await ctx.db
    .select({ site: sites, role: siteMembers.role, hostname: hostnames.hostname })
    .from(siteMembers)
    .innerJoin(sites, eq(sites.id, siteMembers.siteId))
    .leftJoin(hostnames, and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true)))
    .where(
      and(eq(siteMembers.userId, userId), ne(sites.status, 'deleted'), isNull(sites.deletedAt)),
    )
    .orderBy(desc(sites.updatedAt));
  return rows.map(({ site, role, hostname }) => ({
    id: site.id,
    name: site.name,
    status: site.status,
    profile: site.profile,
    hostname,
    role,
    updatedAt: site.updatedAt,
  }));
}

/**
 * A site the user may work on: members by role; the superadmin may open any site
 * (REQUIREMENT.md AI-11). Deleted sites are invisible here.
 */
export async function getSiteForUser(
  ctx: AuthContext,
  user: Pick<SessionUser, 'id' | 'isSuperadmin'>,
  siteId: string,
): Promise<{ site: SiteRow; role: SiteRole | 'superadmin'; hostname: string | null } | null> {
  if (!/^[0-9a-f-]{36}$/.test(siteId)) return null;
  const [row] = await ctx.db
    .select({ site: sites, role: siteMembers.role, hostname: hostnames.hostname })
    .from(sites)
    .leftJoin(siteMembers, and(eq(siteMembers.siteId, sites.id), eq(siteMembers.userId, user.id)))
    .leftJoin(hostnames, and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true)))
    .where(and(eq(sites.id, siteId), ne(sites.status, 'deleted')))
    .limit(1);
  if (!row) return null;
  const role = row.role ?? (user.isSuperadmin ? 'superadmin' : null);
  if (!role) return null;
  return { site: row.site, role, hostname: row.hostname };
}
