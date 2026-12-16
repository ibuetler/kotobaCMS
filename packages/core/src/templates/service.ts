import { cp, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { and, count, eq, isNull, ne } from 'drizzle-orm';
import { paletteFromPreset } from '@kotoba/shared';
import { audit } from '../audit.js';
import type { AuthContext } from '../auth/context.js';
import type { SessionUser } from '../auth/sessions.js';
import { siteTemplates, sites, type SitePalette } from '../db/schema.js';
import { gitCommitAll, gitInit } from '../sites/git.js';
import { TEMPLATE_ID_RE, templateFilesDir, type ProfileCatalog } from '../sites/profiles.js';
import { gitAuthor } from '../sites/service.js';
import { materializeProfile, removeSiteFiles, siteRepoDir } from '../sites/workspace.js';

export const TEMPLATE_NAME_MAX = 60;
export const TEMPLATE_TEXT_MAX = 300;
export const TEMPLATE_PROMPT_MAX = 8000;
export const TEMPLATE_SVG_MAX = 50_000;

export type TemplateError =
  | 'not_found'
  | 'not_builtin'
  | 'builtin'
  | 'in_use'
  | 'no_draft'
  | 'no_index'
  | 'invalid_svg'
  | 'last_visible';

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: TemplateError };

/** Files that are generated per site and never part of a template. */
const GENERATED = new Set(['.git', 'assets/theme.css']);

async function ensureRow(ctx: AuthContext, catalog: ProfileCatalog, id: string) {
  const p = catalog.find(id);
  if (!p) return false;
  await ctx.db
    .insert(siteTemplates)
    .values({ id, builtin: p.builtin, sortOrder: p.order })
    .onConflictDoNothing();
  return true;
}

async function liveEditSite(ctx: AuthContext, siteId: string | null) {
  if (!siteId) return null;
  const [site] = await ctx.db
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.id, siteId), ne(sites.status, 'deleted'), isNull(sites.deletedAt)))
    .limit(1);
  return site ?? null;
}

/**
 * The workspace a superadmin edits a template in: a site without members, hostname
 * or publishing, opened in the normal editor. Placeholders stay unrendered.
 */
export async function openTemplateDraft(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  id: string,
): Promise<Result<{ siteId: string; created: boolean }>> {
  const p = catalog.find(id);
  if (!p) return { ok: false, error: 'not_found' };
  const existing = await liveEditSite(ctx, p.editSiteId);
  if (existing) return { ok: true, siteId: existing.id, created: false };

  const palette = paletteFromPreset(catalog.presets[0]!);
  const [site] = await ctx.db
    .insert(sites)
    .values({
      name: p.name,
      profile: p.id,
      palette: palette as SitePalette,
      contentLanguage: 'en',
      description: p.defaultDescription || null,
      createdBy: user.id,
      templateId: p.id,
    })
    .returning();
  const dir = siteRepoDir(ctx.config.DATA_DIR, site!.id);
  try {
    await materializeProfile({
      sources: catalog.fileSources(p.id),
      dest: dir,
      vars: null,
      palette,
    });
    await gitInit(dir);
    await gitCommitAll(dir, `Start editing the ${p.name} template`, gitAuthor(ctx, user));
  } catch (err) {
    await removeSiteFiles(ctx.config.DATA_DIR, site!.id).catch(() => {});
    await ctx.db.delete(sites).where(eq(sites.id, site!.id));
    throw err;
  }
  await ensureRow(ctx, catalog, p.id);
  await ctx.db
    .update(siteTemplates)
    .set({ editSiteId: site!.id, updatedBy: user.id, updatedAt: ctx.now() })
    .where(eq(siteTemplates.id, p.id));
  await audit(ctx.db, {
    action: 'template.edit',
    actorUserId: user.id,
    targetType: 'template',
    targetId: p.id,
    details: { siteId: site!.id },
  });
  await catalog.refresh(ctx.db, ctx.config.DATA_DIR);
  return { ok: true, siteId: site!.id, created: true };
}

async function copyTemplateFiles(from: string, to: string) {
  await cp(from, to, {
    recursive: true,
    filter: (src) => !GENERATED.has(path.relative(from, src).split(path.sep).join('/')),
  });
}

/** Replaces the saved files of a template atomically. */
async function replaceFiles(dataDir: string, id: string, fill: (dir: string) => Promise<void>) {
  const dir = templateFilesDir(dataDir, id);
  const next = `${dir}.next`;
  const old = `${dir}.old`;
  await rm(next, { recursive: true, force: true });
  await mkdir(next, { recursive: true });
  await fill(next);
  await rm(old, { recursive: true, force: true });
  if (await stat(dir).catch(() => null)) await rename(dir, old);
  await rename(next, dir);
  await rm(old, { recursive: true, force: true });
}

/** Saves the draft workspace as the template new sites start from. */
export async function saveTemplateDraft(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  id: string,
): Promise<Result> {
  const p = catalog.find(id);
  if (!p) return { ok: false, error: 'not_found' };
  const draft = await liveEditSite(ctx, p.editSiteId);
  if (!draft) return { ok: false, error: 'no_draft' };
  const repo = siteRepoDir(ctx.config.DATA_DIR, draft.id);
  if (!(await stat(path.join(repo, 'index.html')).catch(() => null))) {
    return { ok: false, error: 'no_index' };
  }
  await replaceFiles(ctx.config.DATA_DIR, id, (dir) => copyTemplateFiles(repo, dir));
  await ensureRow(ctx, catalog, id);
  await ctx.db
    .update(siteTemplates)
    .set({ filesSavedAt: ctx.now(), updatedBy: user.id, updatedAt: ctx.now() })
    .where(eq(siteTemplates.id, id));
  await audit(ctx.db, {
    action: 'template.save',
    actorUserId: user.id,
    targetType: 'template',
    targetId: id,
  });
  await catalog.refresh(ctx.db, ctx.config.DATA_DIR);
  return { ok: true };
}

/** Throws the draft workspace away; the saved template stays as it is. */
export async function discardTemplateDraft(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  id: string,
): Promise<Result> {
  const p = catalog.find(id);
  if (!p) return { ok: false, error: 'not_found' };
  await dropDraft(ctx, p.editSiteId);
  await ctx.db
    .update(siteTemplates)
    .set({ editSiteId: null, updatedBy: user.id, updatedAt: ctx.now() })
    .where(eq(siteTemplates.id, id));
  await audit(ctx.db, {
    action: 'template.discard',
    actorUserId: user.id,
    targetType: 'template',
    targetId: id,
  });
  await catalog.refresh(ctx.db, ctx.config.DATA_DIR);
  return { ok: true };
}

async function dropDraft(ctx: AuthContext, siteId: string | null) {
  if (!siteId) return;
  await ctx.db
    .update(sites)
    .set({ status: 'deleted', deletedAt: ctx.now() })
    .where(eq(sites.id, siteId));
  await removeSiteFiles(ctx.config.DATA_DIR, siteId).catch(() => {});
}

export interface TemplateMetaInput {
  name?: string;
  description?: string;
  defaultDescription?: string;
  prompt?: string;
  previewSvg?: string;
  order?: number;
  hidden?: boolean;
}

const SVG_RE = /^\s*(<\?xml[^>]*\?>\s*)?<svg[\s>][\s\S]*<\/svg>\s*$/;

/** Name, texts, AI instructions, thumbnail, order and visibility. */
export async function updateTemplateMeta(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  id: string,
  input: TemplateMetaInput,
): Promise<Result> {
  const p = catalog.find(id);
  if (!p) return { ok: false, error: 'not_found' };
  if (input.previewSvg !== undefined && !SVG_RE.test(input.previewSvg)) {
    return { ok: false, error: 'invalid_svg' };
  }
  if (input.hidden && !p.hidden && catalog.profiles.length <= 1) {
    return { ok: false, error: 'last_visible' };
  }
  const b = catalog.builtin(id);
  // A value equal to the built-in one is stored as null, so repository updates apply.
  const keep = (value: string | undefined, builtin: string | undefined) =>
    value === undefined ? undefined : b && value.trim() === builtin?.trim() ? null : value;
  const set = {
    name: keep(input.name?.trim(), b?.name),
    description: keep(input.description?.trim(), b?.description),
    defaultDescription: keep(input.defaultDescription?.trim(), b?.defaultDescription),
    prompt: keep(input.prompt?.trim(), b?.prompt),
    previewSvg: keep(input.previewSvg, b?.previewSvg),
    sortOrder: input.order,
    hidden: input.hidden,
  };
  await ensureRow(ctx, catalog, id);
  await ctx.db
    .update(siteTemplates)
    .set({ ...set, updatedBy: user.id, updatedAt: ctx.now() })
    .where(eq(siteTemplates.id, id));
  await audit(ctx.db, {
    action: 'template.update',
    actorUserId: user.id,
    targetType: 'template',
    targetId: id,
    details: { fields: Object.keys(input) },
  });
  await catalog.refresh(ctx.db, ctx.config.DATA_DIR);
  return { ok: true };
}

/** A free id derived from the name: `my-shop`, `my-shop-2`, … */
function freeId(catalog: ProfileCatalog, name: string): string {
  const base =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/, '') || 'template';
  let id = base;
  for (let n = 2; catalog.find(id) || !TEMPLATE_ID_RE.test(id); n++) id = `${base}-${n}`;
  return id;
}

/** A new, hidden template with a copy of another one's files and texts. */
export async function duplicateTemplate(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  sourceId: string,
  name: string,
): Promise<Result<{ id: string }>> {
  const source = catalog.find(sourceId);
  if (!source) return { ok: false, error: 'not_found' };
  const id = freeId(catalog, name);
  const sources = catalog.fileSources(sourceId);
  await replaceFiles(ctx.config.DATA_DIR, id, async (dir) => {
    for (const s of sources) await copyTemplateFiles(s, dir);
  });
  const maxOrder = Math.max(0, ...catalog.all().map((p) => p.order));
  await ctx.db.insert(siteTemplates).values({
    id,
    builtin: false,
    name: name.trim(),
    description: source.description,
    defaultDescription: source.defaultDescription,
    prompt: source.prompt,
    previewSvg: catalog.rawPreviewSvg(sourceId) ?? null,
    sortOrder: maxOrder + 1,
    hidden: true,
    filesSavedAt: ctx.now(),
    updatedBy: user.id,
    updatedAt: ctx.now(),
  });
  await audit(ctx.db, {
    action: 'template.duplicate',
    actorUserId: user.id,
    targetType: 'template',
    targetId: id,
    details: { from: sourceId },
  });
  await catalog.refresh(ctx.db, ctx.config.DATA_DIR);
  return { ok: true, id };
}

/** Back to the repository version of a built-in template: files and texts. */
export async function resetTemplate(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  id: string,
): Promise<Result> {
  const p = catalog.find(id);
  if (!p) return { ok: false, error: 'not_found' };
  if (!p.builtin) return { ok: false, error: 'not_builtin' };
  await dropDraft(ctx, p.editSiteId);
  await ctx.db
    .update(siteTemplates)
    .set({
      name: null,
      description: null,
      defaultDescription: null,
      prompt: null,
      previewSvg: null,
      filesSavedAt: null,
      editSiteId: null,
      updatedBy: user.id,
      updatedAt: ctx.now(),
    })
    .where(eq(siteTemplates.id, id));
  await rm(path.dirname(templateFilesDir(ctx.config.DATA_DIR, id)), {
    recursive: true,
    force: true,
  });
  await audit(ctx.db, {
    action: 'template.reset',
    actorUserId: user.id,
    targetType: 'template',
    targetId: id,
  });
  await catalog.refresh(ctx.db, ctx.config.DATA_DIR);
  return { ok: true };
}

/** Sites (not template drafts) made from a template. */
export async function templateUsage(ctx: AuthContext): Promise<Map<string, number>> {
  const rows = await ctx.db
    .select({ profile: sites.profile, n: count() })
    .from(sites)
    .where(and(ne(sites.status, 'deleted'), isNull(sites.deletedAt), isNull(sites.templateId)))
    .groupBy(sites.profile);
  return new Map(rows.map((r) => [r.profile, r.n]));
}

/** Deletes a template made in the admin console, if no site was made from it. */
export async function deleteTemplate(
  ctx: AuthContext,
  catalog: ProfileCatalog,
  user: SessionUser,
  id: string,
): Promise<Result> {
  const p = catalog.find(id);
  if (!p) return { ok: false, error: 'not_found' };
  if (p.builtin) return { ok: false, error: 'builtin' };
  if ((await templateUsage(ctx)).get(id)) return { ok: false, error: 'in_use' };
  if (!p.hidden && catalog.profiles.length <= 1) return { ok: false, error: 'last_visible' };
  await dropDraft(ctx, p.editSiteId);
  await ctx.db.delete(siteTemplates).where(eq(siteTemplates.id, id));
  await rm(path.dirname(templateFilesDir(ctx.config.DATA_DIR, id)), {
    recursive: true,
    force: true,
  });
  await audit(ctx.db, {
    action: 'template.delete',
    actorUserId: user.id,
    targetType: 'template',
    targetId: id,
  });
  await catalog.refresh(ctx.db, ctx.config.DATA_DIR);
  return { ok: true };
}
