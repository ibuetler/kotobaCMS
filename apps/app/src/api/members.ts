import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  acceptInvitation,
  changeMemberRole,
  getSiteForUser,
  invitationInfo,
  inviteMember,
  listInvitations,
  listMembers,
  notifySiteEvent,
  removeMember,
  revokeInvitation,
  type AuthContext,
} from '@kotoba/core';
import { ApiError, meta, parseBody, requireUser } from './http.js';

const role = z.enum(['owner', 'editor']);
const inviteSchema = z.object({ email: z.string().max(254), role }).strict();
const roleSchema = z.object({ role }).strict();
const tokenSchema = z.object({ token: z.string().max(200) }).strict();

/** Site members and invitations (REQUIREMENT.md MEM-1..3). */
export const memberRoutes: FastifyPluginAsync<{ ctx: AuthContext }> = async (app, { ctx }) => {
  /** The site and the user's role; `owner` also lets the superadmin manage members. */
  const load = async (req: FastifyRequest, siteId: string, ownerOnly: boolean) => {
    const { user } = requireUser(req);
    const found = await getSiteForUser(ctx, user, siteId);
    if (!found || found.site.templateId) throw new ApiError(404, 'not_found');
    if (ownerOnly && found.role === 'editor') throw new ApiError(403, 'owner_only');
    return { user, site: found.site, role: found.role };
  };

  app.get<{ Params: { id: string } }>('/api/sites/:id/members', async (req) => {
    const { user, site, role: myRole } = await load(req, req.params.id, false);
    const owner = myRole !== 'editor';
    const members = await listMembers(ctx.db, site.id);
    return {
      // Editors see who works on the site, owners also their addresses and invitations.
      members: members.map((m) => ({
        userId: m.userId,
        username: m.username,
        email: owner || m.userId === user.id ? m.email : null,
        role: m.role,
        since: m.since,
        you: m.userId === user.id,
      })),
      invitations: owner ? await listInvitations(ctx.db, site.id, ctx.now()) : [],
      canManage: owner,
    };
  });

  app.post<{ Params: { id: string } }>(
    '/api/sites/:id/invitations',
    { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } },
    async (req) => {
      const { user, site } = await load(req, req.params.id, true);
      if (!user.emailVerifiedAt) throw new ApiError(403, 'email_unverified');
      const body = parseBody(inviteSchema, req.body);
      const result = await inviteMember(ctx, user, site, body, meta(req));
      if (!result.ok) {
        if (result.error === 'invalid_email')
          throw new ApiError(422, 'invalid', { field: 'email' });
        if (result.error === 'already_member')
          throw new ApiError(409, 'already_member', { field: 'email' });
        if (result.error === 'registration_closed')
          throw new ApiError(422, 'invite_registration_closed', { field: 'email' });
        throw new ApiError(409, 'too_many_invitations');
      }
      return { invitation: result.invitation };
    },
  );

  app.delete<{ Params: { id: string; invitationId: string } }>(
    '/api/sites/:id/invitations/:invitationId',
    async (req) => {
      const { user, site } = await load(req, req.params.id, true);
      if (!(await revokeInvitation(ctx, user, site.id, req.params.invitationId, meta(req))))
        throw new ApiError(404, 'not_found');
      return { ok: true };
    },
  );

  app.patch<{ Params: { id: string; userId: string } }>(
    '/api/sites/:id/members/:userId',
    async (req) => {
      const { user, site } = await load(req, req.params.id, true);
      const { role: next } = parseBody(roleSchema, req.body);
      const result = await changeMemberRole(ctx, user, site.id, req.params.userId, next, meta(req));
      if (!result.ok) {
        if (result.error === 'last_owner') throw new ApiError(409, 'last_owner');
        throw new ApiError(404, 'not_found');
      }
      await notifySiteEvent(ctx.db, site.id, { type: 'site.changed' });
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/sites/:id/members/:userId',
    async (req) => {
      // Anyone may leave; removing someone else takes an owner.
      const self = requireUser(req).user.id === req.params.userId;
      const { user, site } = await load(req, req.params.id, !self);
      const result = await removeMember(ctx, user, site.id, req.params.userId, meta(req));
      if (!result.ok) {
        if (result.error === 'last_owner') throw new ApiError(409, 'last_owner');
        throw new ApiError(404, 'not_found');
      }
      await notifySiteEvent(ctx.db, site.id, { type: 'site.changed' });
      return { ok: true };
    },
  );

  // ---- The invited person ----------------------------------------------------------

  /** Shown on the invitation page, also before signing in (no session needed). */
  app.post(
    '/api/invitations/info',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (req) => {
      const { token } = parseBody(tokenSchema, req.body);
      const info = await invitationInfo(ctx, token);
      if (!info) throw new ApiError(404, 'invalid_token');
      return { invitation: info };
    },
  );

  app.post(
    '/api/invitations/accept',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req) => {
      const { user } = requireUser(req);
      const { token } = parseBody(tokenSchema, req.body);
      const result = await acceptInvitation(ctx, user, token, meta(req));
      if (!result.ok) {
        if (result.error === 'invalid_token') throw new ApiError(404, 'invalid_token');
        if (result.error === 'wrong_email') throw new ApiError(403, 'invitation_wrong_email');
        throw new ApiError(403, 'email_unverified');
      }
      return { siteId: result.siteId };
    },
  );
};
