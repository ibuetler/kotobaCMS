import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  deleteInboxMessage,
  getSiteForUser,
  listInbox,
  markInbox,
  unreadCount,
  type AuthContext,
} from '@kotoba/core';
import type { SiteEvents } from '@kotoba/agent';
import { ApiError, parseBody, requireUser } from './http.js';

const markSchema = z
  .object({ ids: z.array(z.string().uuid()).min(1).max(500), read: z.boolean() })
  .strict();
const UUID_RE = /^[0-9a-f-]{36}$/;

/** The site's inbox of contact form messages (SRV-1), for its members. */
export const inboxRoutes: FastifyPluginAsync<{ ctx: AuthContext; events: SiteEvents }> = async (
  app,
  { ctx, events },
) => {
  const load = async (req: Parameters<typeof requireUser>[0], siteId: string) => {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, siteId);
    if (!found) throw new ApiError(404, 'not_found');
    return found.site;
  };

  app.get<{ Params: { id: string } }>('/api/sites/:id/inbox', async (req) => {
    const site = await load(req, req.params.id);
    const messages = await listInbox(ctx.db, site.id);
    return { messages, unread: messages.filter((m) => !m.readAt).length };
  });

  app.get<{ Params: { id: string } }>('/api/sites/:id/inbox/unread', async (req) => {
    const site = await load(req, req.params.id);
    return { unread: await unreadCount(ctx.db, site.id) };
  });

  app.post<{ Params: { id: string } }>('/api/sites/:id/inbox/read', async (req) => {
    const site = await load(req, req.params.id);
    const { ids, read } = parseBody(markSchema, req.body);
    const changed = await markInbox(ctx.db, site.id, ids, read, ctx.now());
    if (changed) events.emit(site.id, { type: 'inbox.changed' });
    return { changed };
  });

  app.delete<{ Params: { id: string; messageId: string } }>(
    '/api/sites/:id/inbox/:messageId',
    async (req) => {
      const site = await load(req, req.params.id);
      if (!UUID_RE.test(req.params.messageId)) throw new ApiError(404, 'not_found');
      if (!(await deleteInboxMessage(ctx.db, site.id, req.params.messageId)))
        throw new ApiError(404, 'not_found');
      events.emit(site.id, { type: 'inbox.changed' });
      return { ok: true };
    },
  );
};
