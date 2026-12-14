import type { FastifyInstance, InjectOptions } from 'fastify';

export const APP = 'app.kotobacms.test';
export const ORIGIN = 'https://app.kotobacms.test';
export const flush = () => new Promise((r) => setTimeout(r, 0));

/** Minimal cookie jar + CSRF-aware client around fastify.inject. */
export class Client {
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
