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
  /** multipart/form-data upload of one file in the field "file". */
  upload(p: string, filename: string, data: Buffer, type = 'application/octet-stream') {
    const boundary = `----kotoba${Math.random().toString(16).slice(2)}`;
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`,
      ),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return this.req('POST', p, body, {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    });
  }
  /** multipart/form-data with text fields and files. */
  form(
    p: string,
    fields: Record<string, string>,
    files: { name: string; filename: string; data: Buffer; type?: string }[],
  ) {
    const boundary = `----kotoba${Math.random().toString(16).slice(2)}`;
    const parts: Buffer[] = [];
    for (const [k, v] of Object.entries(fields))
      parts.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`),
      );
    for (const f of files)
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type ?? 'application/octet-stream'}\r\n\r\n`,
        ),
        f.data,
        Buffer.from('\r\n'),
      );
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return this.req('POST', p, Buffer.concat(parts), {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    });
  }
  get = (p: string) => this.req('GET', p);
  post = (p: string, b: unknown = {}) => this.req('POST', p, b);
  async boot() {
    await this.get('/api/auth/session');
    return this;
  }
}
