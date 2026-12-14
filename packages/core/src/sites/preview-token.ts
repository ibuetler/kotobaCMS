import { createHmac } from 'node:crypto';
import { safeEqual } from '../crypto.js';

export const PREVIEW_TOKEN_TTL_MS = 60 * 60 * 1000;

export interface PreviewClaims {
  siteId: string;
  userId: string;
  expiresAt: Date;
}

const sign = (payload: string, secret: string) =>
  createHmac('sha256', secret).update(`preview.v1.${payload}`).digest('base64url');

/** A URL-safe signed token granting read access to one site's draft (REQUIREMENT.md §3.4). */
export function createPreviewToken(claims: PreviewClaims, secret: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      s: claims.siteId,
      u: claims.userId,
      e: Math.floor(claims.expiresAt.getTime() / 1000),
    }),
  ).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyPreviewToken(
  token: string,
  secret: string,
  now = new Date(),
): PreviewClaims | null {
  if (token.length > 400) return null;
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  if (!safeEqual(sig, sign(payload, secret))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (typeof data.s !== 'string' || typeof data.u !== 'string' || typeof data.e !== 'number')
      return null;
    const expiresAt = new Date(data.e * 1000);
    if (expiresAt <= now) return null;
    return { siteId: data.s, userId: data.u, expiresAt };
  } catch {
    return null;
  }
}
