import { describe, expect, it } from 'vitest';
import { buildSiteServer } from './server.js';

const app = buildSiteServer({ baseDomain: 'kotobacms.test' });

describe('site-server (M0 placeholder)', () => {
  it('answers health checks', async () => {
    const res = await app.inject({ url: '/healthz', headers: { host: 'localhost' } });
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('returns a site-not-found page for unknown sites', async () => {
    const res = await app.inject({ url: '/', headers: { host: 'mysite.kotobacms.test' } });
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('Site not found');
    expect(res.headers['content-security-policy']).toBeUndefined();
  });

  it('sandboxes everything on the preview host', async () => {
    const res = await app.inject({ url: '/s/x/', headers: { host: 'preview.kotobacms.test' } });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-security-policy']).toBe(
      'sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors https://app.kotobacms.test',
    );
  });
});
