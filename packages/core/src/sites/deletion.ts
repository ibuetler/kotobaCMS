import { rm } from 'node:fs/promises';
import { and, count, desc, eq, isNotNull, isNull, lt, ne } from 'drizzle-orm';
import { audit } from '../audit.js';
import type { Db } from '../db/client.js';
import { hostnames, siteMembers, sites } from '../db/schema.js';
import type { AuthContext, RequestMeta } from '../auth/context.js';
import type { SessionUser } from '../auth/sessions.js';
import { mediaSiteDir } from '../media/storage.js';
import { publishedRoot, thumbnailPath } from '../publishing/snapshot.js';
import { removeSiteFiles } from './workspace.js';

/** Deleted sites can be restored this long; then the worker removes them (DEL-1). */
export const SITE_RESTORE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface DeletedSite {
  id: string;
  name: string;
  hostname: string | null;
  deletedAt: Date;
  /** When the site and all its data are removed for good. */
  purgeAt: Date;
}

type Actor = Pick<SessionUser, 'id' | 'isSuperadmin'>;

/** The site an owner (or the superadmin) may delete or restore; null otherwise. */
async function ownedSite(ctx: AuthContext, user: Actor, siteId: string) {
  if (!/^[0-9a-f-]{36}$/.test(siteId)) return null;
  const [row] = await ctx.db
    .select({ site: sites, role: siteMembers.role, hostname: hostnames.hostname })
    .from(sites)
    .leftJoin(siteMembers, and(eq(siteMembers.siteId, sites.id), eq(siteMembers.userId, user.id)))
    .leftJoin(hostnames, and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true)))
    .where(and(eq(sites.id, siteId), isNull(sites.templateId)))
    .limit(1);
  if (!row || (row.role !== 'owner' && !user.isSuperadmin)) return null;
  return row;
}

/**
 * Takes a site offline at once (DEL-1): status "deleted", so the site server, routes,
 * dashboards and the showcase drop it. The member confirms with the site's hostname.
 */
export async function deleteSite(
  ctx: AuthContext,
  user: Actor,
  siteId: string,
  confirm: string,
  meta: RequestMeta,
): Promise<{ ok: true } | { ok: false; error: 'not_found' | 'confirm' }> {
  const row = await ownedSite(ctx, user, siteId);
  if (!row || row.site.status === 'deleted') return { ok: false, error: 'not_found' };
  const expected = row.hostname ?? row.site.name;
  if (confirm.trim().toLowerCase() !== expected.toLowerCase())
    return { ok: false, error: 'confirm' };
  await ctx.db
    .update(sites)
    .set({ status: 'deleted', deletedFrom: row.site.status, deletedAt: ctx.now() })
    .where(eq(sites.id, siteId));
  await audit(ctx.db, {
    action: 'site.delete',
    actorUserId: user.id,
    targetType: 'site',
    targetId: siteId,
    ip: meta.ip,
    details: { name: row.site.name, hostname: row.hostname },
  });
  return { ok: true };
}

/** Brings a deleted site back within the restore period, as it was before. */
export async function restoreSite(
  ctx: AuthContext,
  user: Actor,
  siteId: string,
  meta: RequestMeta,
): Promise<{ ok: true } | { ok: false; error: 'not_found' | 'site_limit' }> {
  const row = await ownedSite(ctx, user, siteId);
  const since = new Date(ctx.now().getTime() - SITE_RESTORE_DAYS * DAY_MS);
  if (!row || row.site.status !== 'deleted' || !row.site.deletedAt || row.site.deletedAt < since)
    return { ok: false, error: 'not_found' };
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
    if ((owned?.n ?? 0) >= ctx.config.SITES_PER_USER_LIMIT)
      return { ok: false, error: 'site_limit' };
  }
  await ctx.db
    .update(sites)
    .set({ status: row.site.deletedFrom ?? 'draft', deletedFrom: null, deletedAt: null })
    .where(eq(sites.id, siteId));
  await audit(ctx.db, {
    action: 'site.restore',
    actorUserId: user.id,
    targetType: 'site',
    targetId: siteId,
    ip: meta.ip,
  });
  return { ok: true };
}

/** The user's own deleted sites that can still be restored, newest first. */
export async function listDeletedSites(ctx: AuthContext, userId: string): Promise<DeletedSite[]> {
  const since = new Date(ctx.now().getTime() - SITE_RESTORE_DAYS * DAY_MS);
  const rows = await ctx.db
    .select({ site: sites, hostname: hostnames.hostname })
    .from(siteMembers)
    .innerJoin(sites, eq(sites.id, siteMembers.siteId))
    .leftJoin(hostnames, and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true)))
    .where(
      and(
        eq(siteMembers.userId, userId),
        eq(siteMembers.role, 'owner'),
        eq(sites.status, 'deleted'),
        isNull(sites.templateId),
        isNotNull(sites.deletedAt),
      ),
    )
    .orderBy(desc(sites.deletedAt));
  return rows
    .filter(({ site }) => site.deletedAt! >= since)
    .map(({ site, hostname }) => ({
      id: site.id,
      name: site.name,
      hostname,
      deletedAt: site.deletedAt!,
      purgeAt: new Date(site.deletedAt!.getTime() + SITE_RESTORE_DAYS * DAY_MS),
    }));
}

/**
 * Removes sites deleted longer ago than the restore period for good: their files,
 * images, published snapshots and every database row that belongs to them (the usage
 * ledger keeps its entries without the site). Returns the removed site ids.
 */
export async function purgeDeletedSites(deps: {
  db: Db;
  config: { DATA_DIR: string };
  now: () => Date;
}): Promise<string[]> {
  const before = new Date(deps.now().getTime() - SITE_RESTORE_DAYS * DAY_MS);
  const rows = await deps.db
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.status, 'deleted'), lt(sites.deletedAt, before)));
  const removed: string[] = [];
  for (const { id } of rows) {
    const dir = deps.config.DATA_DIR;
    await removeSiteFiles(dir, id);
    await rm(mediaSiteDir(dir, id), { recursive: true, force: true });
    await rm(publishedRoot(dir, id), { recursive: true, force: true });
    await rm(thumbnailPath(dir, id), { force: true });
    await deps.db.delete(sites).where(eq(sites.id, id));
    removed.push(id);
  }
  return removed;
}
