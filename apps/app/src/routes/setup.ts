import type { FastifyPluginAsync, FastifyReply, RouteShorthandOptions } from 'fastify';
import {
  checkNewPassword,
  checkSuperadminSetupToken,
  completeSuperadminSetup,
  PASSWORD_MIN_LENGTH,
  type Config,
  type Database,
} from '@kotoba/core';
import { html, page, tx, type Html } from '../html.js';

interface Opts {
  config: Config;
  database: Database;
  constraints: NonNullable<RouteShorthandOptions['constraints']>;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function render(reply: FastifyReply, status: number, body: Html) {
  return (
    reply
      .code(status)
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      // The token is in the URL: never leak it via Referer.
      .header('Referrer-Policy', 'no-referrer')
      .send(page({ title: tx('setup.title'), body: html`<main class="narrow">${body}</main>` }))
  );
}

function form(username: string, error?: string): Html {
  return html`
    <h1>${tx('setup.title')}</h1>
    <p>${tx('setup.intro', { username })}</p>
    ${error ? html`<p class="notice error" role="alert">${error}</p>` : ''}
    <form class="stack" method="post">
      <input type="text" name="username" value="${username}" autocomplete="username" hidden />
      <label
        >${tx('setup.password')}
        <input
          type="password"
          name="password"
          autocomplete="new-password"
          minlength="${PASSWORD_MIN_LENGTH}"
          required
      /></label>
      <label
        >${tx('setup.passwordConfirm')}
        <input
          type="password"
          name="confirm"
          autocomplete="new-password"
          minlength="${PASSWORD_MIN_LENGTH}"
          required
      /></label>
      <button class="btn primary" type="submit">${tx('setup.submit')}</button>
    </form>
  `;
}

const invalid = () =>
  html`<h1>${tx('setup.title')}</h1>
    <p class="notice error">${tx('setup.invalid')}</p>`;

/** One-time superadmin password setup (REQUIREMENT.md AUTH-10). 2FA enrollment follows in M1. */
export const setupRoutes: FastifyPluginAsync<Opts> = async (app, opts) => {
  const { db } = opts.database;
  const rateLimit = { max: 10, timeWindow: '15 minutes' };

  app.get<{ Params: { token: string } }>(
    '/setup/:token',
    { constraints: opts.constraints, config: { rateLimit } },
    async (req, reply) => {
      const { token } = req.params;
      const valid = TOKEN_RE.test(token) && (await checkSuperadminSetupToken(db, token));
      if (!valid) return render(reply, 404, invalid());
      return render(reply, 200, form(valid.username));
    },
  );

  app.post<{ Params: { token: string }; Body: { password?: unknown; confirm?: unknown } }>(
    '/setup/:token',
    { constraints: opts.constraints, config: { rateLimit } },
    async (req, reply) => {
      // CSRF defence: only accept form posts from the app origin itself.
      if (req.headers.origin !== opts.config.appOrigin) {
        return render(reply, 403, html`<p class="notice error">${tx('error.badOrigin')}</p>`);
      }
      const { token } = req.params;
      const valid = TOKEN_RE.test(token) && (await checkSuperadminSetupToken(db, token));
      if (!valid) return render(reply, 404, invalid());

      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const confirm = typeof req.body?.confirm === 'string' ? req.body.confirm : '';
      const problem = checkNewPassword(password, confirm);
      if (problem) {
        const message =
          problem === 'mismatch'
            ? tx('error.passwordMismatch')
            : tx('error.passwordTooShort', { min: PASSWORD_MIN_LENGTH });
        return render(reply, 422, form(valid.username, message));
      }

      const ok = await completeSuperadminSetup(db, token, password, { ip: req.ip });
      if (!ok) return render(reply, 404, invalid());
      req.log.info({ event: 'superadmin.password_set' }, 'superadmin password set');
      return render(
        reply,
        200,
        html`<h1>${tx('setup.title')}</h1>
          <p class="notice">${tx('setup.done')}</p>`,
      );
    },
  );
};
