import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { loadConfig, MemoryMailer, totpCode, totpStep, type Database } from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { buildServer } from '../server.js';

const url = process.env.TEST_DATABASE_URL;
const config = loadConfig({
  BASE_DOMAIN: 'kotobacms.test',
  DATABASE_URL: 'postgres://u:p@localhost/db',
  SESSION_SECRET: 's'.repeat(32),
  PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
});
const APP = 'app.kotobacms.test';
const ORIGIN = 'https://app.kotobacms.test';
const flush = () => new Promise((r) => setTimeout(r, 0));

/** Minimal cookie jar + CSRF-aware client around fastify.inject. */
class Client {
  jar = new Map<string, string>();
  constructor(private app: FastifyInstance) {}

  async req(
    method: InjectOptions['method'],
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) {
    const headers: Record<string, string> = {
      host: APP,
      cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '),
      ...(method !== 'GET'
        ? { origin: ORIGIN, 'x-csrf-token': this.jar.get('__Host-kotoba_csrf') ?? '' }
        : {}),
      ...extra,
    };
    const res = await this.app.inject({
      method,
      url: path,
      headers,
      payload: body as InjectOptions['payload'],
    });
    for (const c of res.cookies) {
      if (
        c.value === '' ||
        (c.maxAge !== undefined && c.maxAge <= 0) ||
        (c.expires && c.expires.getTime() < Date.now())
      ) {
        this.jar.delete(c.name);
      } else {
        this.jar.set(c.name, c.value);
      }
    }
    return res;
  }
  get = (p: string) => this.req('GET', p);
  post = (p: string, b: unknown = {}) => this.req('POST', p, b);
  async boot() {
    await this.get('/api/auth/session');
    return this;
  }
}

describe.skipIf(!url)('auth API (integration)', () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let clock = new Date('2026-12-14T12:00:00Z');

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await app?.close();
    await database?.close();
  });
  beforeEach(async () => {
    await app?.close();
    await truncateAll(database);
    mailer = new MemoryMailer();
    clock = new Date('2026-12-14T12:00:00Z');
    app = await buildServer({
      config,
      database,
      editorDist: '/nonexistent',
      mailer,
      now: () => clock,
    });
  });

  const register = async (c: Client, username = 'alice') =>
    c.post('/api/auth/register', {
      username,
      email: `${username}@example.com`,
      password: 'tangerine-violin-42',
      acceptTerms: true,
    });

  it('issues a CSRF cookie and rejects unsafe requests without Origin and token', async () => {
    const c = await new Client(app).boot();
    expect(c.jar.get('__Host-kotoba_csrf')).toMatch(/^[\w-]{43}$/);
    const noToken = await c.req(
      'POST',
      '/api/auth/login',
      { identifier: 'x', password: 'y' },
      { 'x-csrf-token': 'wrong' },
    );
    expect(noToken.statusCode).toBe(403);
    expect(noToken.json()).toEqual({ error: 'bad_csrf_token' });
    const badOrigin = await c.req(
      'POST',
      '/api/auth/login',
      { identifier: 'x', password: 'y' },
      { origin: 'https://evil.kotobacms.test' },
    );
    expect(badOrigin.json()).toEqual({ error: 'bad_origin' });
  });

  it('sets hardened session cookies', async () => {
    const c = await new Client(app).boot();
    const res = await register(c);
    const cookie = res.cookies.find((k) => k.name === '__Host-kotoba_session')!;
    expect(cookie).toMatchObject({ path: '/', secure: true, httpOnly: true, sameSite: 'Lax' });
    expect(cookie.domain).toBeUndefined();
  });

  it('registers, verifies email, logs out and in again', async () => {
    const c = await new Client(app).boot();
    const reg = await register(c);
    expect(reg.statusCode).toBe(200);
    expect(reg.json().user).toMatchObject({
      username: 'alice',
      emailVerified: false,
      mustEnroll2fa: false,
    });

    await flush();
    const token = /token=([\w-]+)/.exec(mailer.last()!.text)![1];
    expect((await c.post('/api/auth/verify-email', { token })).statusCode).toBe(200);
    expect((await c.get('/api/auth/session')).json().user.emailVerified).toBe(true);

    expect((await c.post('/api/auth/logout')).statusCode).toBe(200);
    expect((await c.get('/api/auth/session')).json().user).toBeNull();
    expect((await c.get('/api/account')).statusCode).toBe(401);

    const bad = await c.post('/api/auth/login', { identifier: 'alice', password: 'nope' });
    expect(bad.statusCode).toBe(401);
    const ok = await c.post('/api/auth/login', {
      identifier: 'alice',
      password: 'tangerine-violin-42',
    });
    expect(ok.json().status).toBe('ok');
    expect((await c.get('/api/account')).json().sessions).toHaveLength(1);
  });

  it('reports registration errors per field', async () => {
    const c = await new Client(app).boot();
    await register(c);
    const other = await new Client(app).boot();
    const dup = await register(other);
    expect(dup.statusCode).toBe(422);
    expect(dup.json()).toEqual({ error: 'taken', field: 'username' });
    const invalid = await other.post('/api/auth/register', { username: 'bob' });
    expect(invalid.json()).toMatchObject({ error: 'invalid_input' });
  });

  it('requires TOTP after password login once enabled, with re-auth to set it up', async () => {
    const c = await new Client(app).boot();
    await register(c);
    expect((await c.post('/api/account/totp/setup', { password: 'wrong' })).statusCode).toBe(403);
    const setup = await c.post('/api/account/totp/setup', { password: 'tangerine-violin-42' });
    expect(setup.json().qr).toMatch(/^data:image\/svg\+xml;base64,/);
    const secret = setup.json().secret as string;
    const confirmed = await c.post('/api/account/totp/confirm', {
      code: totpCode(secret, totpStep(clock)),
    });
    expect(confirmed.json().recoveryCodes).toHaveLength(10);
    const recovery = confirmed.json().recoveryCodes as string[];

    await c.post('/api/auth/logout');
    const step1 = await c.post('/api/auth/login', {
      identifier: 'alice@example.com',
      password: 'tangerine-violin-42',
    });
    expect(step1.json()).toEqual({
      status: 'mfa',
      methods: { totp: true, passkey: false, recovery: true },
    });
    // A pending login is not a session.
    expect((await c.get('/api/account')).statusCode).toBe(401);
    expect((await c.get('/api/auth/session')).json()).toEqual({ user: null, pendingMfa: true });

    expect((await c.post('/api/auth/mfa/totp', { code: '000000' })).statusCode).toBe(401);
    clock = new Date(clock.getTime() + 30_000);
    const pendingCookie = c.jar.get('__Host-kotoba_session');
    const ok = await c.post('/api/auth/mfa/totp', { code: totpCode(secret, totpStep(clock)) });
    expect(ok.json().status).toBe('ok');
    // The session token is rotated on completion.
    expect(c.jar.get('__Host-kotoba_session')).not.toBe(pendingCookie);
    expect((await c.get('/api/account')).statusCode).toBe(200);

    // Recovery code path.
    await c.post('/api/auth/logout');
    await c.post('/api/auth/login', { identifier: 'alice', password: 'tangerine-violin-42' });
    expect((await c.post('/api/auth/mfa/recovery', { code: recovery[0] })).json().status).toBe(
      'ok',
    );
  });

  it('flags superadmins without 2FA and lets them enroll', async () => {
    const c = await new Client(app).boot();
    await register(c);
    await database.pool.query('update users set is_superadmin = true');
    expect((await c.get('/api/auth/session')).json().user.mustEnroll2fa).toBe(true);
  });

  it('lists and revokes other sessions', async () => {
    const a = await new Client(app).boot();
    await register(a);
    const b = await new Client(app).boot();
    await b.post('/api/auth/login', { identifier: 'alice', password: 'tangerine-violin-42' });
    const account = (await a.get('/api/account')).json();
    expect(account.sessions).toHaveLength(2);
    const other = account.sessions.find((s: { current: boolean }) => !s.current);
    expect((await a.post(`/api/account/sessions/${other.id}/revoke`)).statusCode).toBe(200);
    expect((await b.get('/api/account')).statusCode).toBe(401);
  });

  it('resets the password via email link', async () => {
    const c = await new Client(app).boot();
    await register(c);
    await c.post('/api/auth/logout');
    expect(
      (await c.post('/api/auth/password/forgot', { email: 'ALICE@example.com' })).json(),
    ).toEqual({ ok: true });
    expect(
      (await c.post('/api/auth/password/forgot', { email: 'ghost@example.com' })).json(),
    ).toEqual({ ok: true });
    await flush();
    const token = /token=([\w-]+)/.exec(mailer.last()!.text)![1];
    expect((await c.post('/api/auth/password/reset', { token, password: 'short' })).json()).toEqual(
      { error: 'tooShort', field: 'password' },
    );
    expect(
      (await c.post('/api/auth/password/reset', { token, password: 'new-orchid-lantern' }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await c.post('/api/auth/login', { identifier: 'alice', password: 'new-orchid-lantern' })
      ).json().status,
    ).toBe('ok');
  });

  it('rate-limits login attempts per IP', async () => {
    const c = await new Client(app).boot();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await c.post('/api/auth/login', { identifier: 'x', password: 'y' })).statusCode);
    }
    expect(codes.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('only serves the API on the app host', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { host: 'kotobacms.test' },
    });
    expect(res.statusCode).toBe(404);
  });
});
