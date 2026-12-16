import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  deleteTemplate,
  discardTemplateDraft,
  duplicateTemplate,
  openTemplateDraft,
  resetTemplate,
  saveTemplateDraft,
  TEMPLATE_NAME_MAX,
  TEMPLATE_PROMPT_MAX,
  TEMPLATE_SVG_MAX,
  TEMPLATE_TEXT_MAX,
  templateUsage,
  updateTemplateMeta,
  type AuthContext,
  type ProfileCatalog,
  type TemplateError,
} from '@kotoba/core';
import type { AgentService } from '@kotoba/agent';
import { ApiError, parseBody, perMinute, requireSuperadmin } from './http.js';

const metaSchema = z
  .object({
    name: z.string().trim().min(1).max(TEMPLATE_NAME_MAX).optional(),
    description: z.string().max(TEMPLATE_TEXT_MAX).optional(),
    defaultDescription: z.string().max(TEMPLATE_TEXT_MAX).optional(),
    prompt: z.string().max(TEMPLATE_PROMPT_MAX).optional(),
    previewSvg: z.string().max(TEMPLATE_SVG_MAX).optional(),
    order: z.number().int().min(0).max(10_000).optional(),
    hidden: z.boolean().optional(),
  })
  .strict();

const duplicateSchema = z
  .object({ name: z.string().trim().min(1).max(TEMPLATE_NAME_MAX) })
  .strict();

const STATUS: Record<TemplateError, number> = {
  not_found: 404,
  not_builtin: 409,
  builtin: 409,
  in_use: 409,
  no_draft: 409,
  no_index: 409,
  invalid_svg: 400,
  last_visible: 409,
};

function fail(result: { ok: false; error: TemplateError }): never {
  throw new ApiError(STATUS[result.error], `template_${result.error}`);
}

/** Starter templates in the admin console (TPL): edited like a site, in the editor. */
export const adminTemplateRoutes: FastifyPluginAsync<{
  ctx: AuthContext;
  catalog: ProfileCatalog;
  agent: AgentService;
}> = async (app, { ctx, catalog, agent }) => {
  const refreshed = () => catalog.refresh(ctx.db, ctx.config.DATA_DIR);

  app.get('/api/admin/templates', async (req) => {
    await requireSuperadmin(ctx, req);
    await refreshed();
    const usage = await templateUsage(ctx);
    return {
      templates: catalog.all().map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        defaultDescription: p.defaultDescription,
        prompt: p.prompt,
        previewSvg: catalog.rawPreviewSvg(p.id) ?? '',
        pages: p.pages,
        order: p.order,
        hidden: p.hidden,
        builtin: p.builtin,
        changed: p.filesSaved || p.metaChanged,
        draftSiteId: p.editSiteId,
        sites: usage.get(p.id) ?? 0,
        updatedAt: p.updatedAt,
      })),
    };
  });

  app.put<{ Params: { id: string } }>('/api/admin/templates/:id', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const input = parseBody(metaSchema, req.body);
    const result = await updateTemplateMeta(ctx, catalog, user, req.params.id, input);
    if (!result.ok) fail(result);
    return { ok: true };
  });

  /** Opens (or reuses) the template's draft workspace for the editor. */
  app.post<{ Params: { id: string } }>(
    '/api/admin/templates/:id/draft',
    { config: perMinute(20) },
    async (req, reply) => {
      const { user } = await requireSuperadmin(ctx, req);
      const result = await openTemplateDraft(ctx, catalog, user, req.params.id);
      if (!result.ok) fail(result);
      return reply.code(result.created ? 201 : 200).send({ siteId: result.siteId });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/templates/:id/save',
    { config: perMinute(20) },
    async (req) => {
      const { user } = await requireSuperadmin(ctx, req);
      const draft = catalog.find(req.params.id)?.editSiteId;
      if (draft && (await agent.running(draft))) throw new ApiError(409, 'template_ai_running');
      const result = await saveTemplateDraft(ctx, catalog, user, req.params.id);
      if (!result.ok) fail(result);
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string } }>('/api/admin/templates/:id/discard', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const draft = catalog.find(req.params.id)?.editSiteId;
    if (draft && (await agent.running(draft))) throw new ApiError(409, 'template_ai_running');
    const result = await discardTemplateDraft(ctx, catalog, user, req.params.id);
    if (!result.ok) fail(result);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>(
    '/api/admin/templates/:id/duplicate',
    { config: perMinute(10) },
    async (req, reply) => {
      const { user } = await requireSuperadmin(ctx, req);
      const { name } = parseBody(duplicateSchema, req.body);
      const result = await duplicateTemplate(ctx, catalog, user, req.params.id, name);
      if (!result.ok) fail(result);
      return reply.code(201).send({ id: result.id });
    },
  );

  app.post<{ Params: { id: string } }>('/api/admin/templates/:id/reset', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const draft = catalog.find(req.params.id)?.editSiteId;
    if (draft && (await agent.running(draft))) throw new ApiError(409, 'template_ai_running');
    const result = await resetTemplate(ctx, catalog, user, req.params.id);
    if (!result.ok) fail(result);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/admin/templates/:id', async (req) => {
    const { user } = await requireSuperadmin(ctx, req);
    const draft = catalog.find(req.params.id)?.editSiteId;
    if (draft && (await agent.running(draft))) throw new ApiError(409, 'template_ai_running');
    const result = await deleteTemplate(ctx, catalog, user, req.params.id);
    if (!result.ok) fail(result);
    return { ok: true };
  });
};
