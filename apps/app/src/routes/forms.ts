import type { FastifyPluginAsync, FastifyReply, RouteShorthandOptions } from 'fastify';
import {
  recordReport,
  recordSubmission,
  REPORT_REASONS,
  type Config,
  type Db,
  type Mailer,
} from '@kotoba/core';
import type { SiteEvents } from '@kotoba/agent';
import { html, page, themeToggle, tx, type Html } from '../html.js';
import type { MessageKey } from '@kotoba/shared';

interface Opts {
  config: Config;
  db: Db;
  mailer: Mailer;
  events: SiteEvents;
  now: () => Date;
  constraints: NonNullable<RouteShorthandOptions['constraints']>;
}

/** A small page on the forms host, in the platform's look. */
export function formsPage(reply: FastifyReply, status: number, title: string, body: Html) {
  return reply
    .code(status)
    .type('text/html; charset=utf-8')
    .header('Cache-Control', 'no-store')
    .header('Referrer-Policy', 'no-referrer')
    .send(
      page({
        title: `${title} — ${tx('product.name')}`,
        body: html`
          <header class="top">
            <span class="brand">kotoba<span>CMS</span></span>
            <div class="tools">${themeToggle()}</div>
          </header>
          <main class="legal form-result">
            <h1>${title}</h1>
            ${body}
          </main>
        `,
      }),
    );
}

/**
 * Platform services for published sites on `forms.BASE_DOMAIN` (REQUIREMENT.md §4.8):
 * the contact form endpoint (SRV-1). No cookies and no session: visitors are anonymous.
 */
export const formsRoutes: FastifyPluginAsync<Opts> = async (
  app,
  { config, db, mailer, events, now, constraints },
) => {
  app.post<{ Params: { siteId: string; formId: string } }>(
    '/f/:siteId/:formId',
    {
      constraints,
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '10 minutes',
          keyGenerator: (req) => `${req.ip}|${(req.params as { siteId?: string }).siteId ?? ''}`,
        },
      },
    },
    async (req, reply) => {
      const body =
        req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const result = await recordSubmission(
        { db, mailer, appOrigin: config.appOrigin, now },
        {
          siteId: req.params.siteId,
          formId: req.params.formId,
          body,
          referer: req.headers.referer,
        },
      );
      if (!result.ok) {
        if (result.error === 'not_found')
          return formsPage(
            reply,
            404,
            tx('forms.notFound.title'),
            html`<p>${tx('forms.notFound.text')}</p>`,
          );
        const key = result.error === 'limit' ? 'forms.limit' : `forms.${result.error}`;
        return formsPage(
          reply,
          result.error === 'limit' ? 429 : 400,
          tx('forms.failed.title'),
          html`<p>${tx(key as 'forms.empty')}</p>`,
        );
      }
      if (result.stored) events.emit(req.params.siteId, { type: 'inbox.changed' });
      if (result.next) return reply.code(303).header('Location', result.next).send();
      return formsPage(
        reply,
        200,
        tx('forms.sent.title'),
        html`<p>${tx('forms.sent.text')}</p>
          ${result.back ? html`<p><a class="btn" href="${result.back}">${tx('forms.back')}</a></p>` : ''}`,
      );
    },
  );

  // ---- Report this site (SRV-2) ------------------------------------------------------

  const reportForm = (v: {
    host: string;
    reason?: string;
    text?: string;
    email?: string;
    error?: string;
  }) =>
    html` <p>${tx('report.intro')}</p>
      ${v.error ? html`<p class="form-error" role="alert">${v.error}</p>` : ''}
      <form class="report-form" method="post" action="/report">
        <label
          >${tx('report.host')}
          <input
            name="host"
            value="${v.host}"
            required
            maxlength="253"
            placeholder="example.${config.BASE_DOMAIN}"
          />
        </label>
        <label
          >${tx('report.reason')}
          <select name="reason" required>
            <option value="">${tx('report.choose')}</option>
            ${REPORT_REASONS.map(
              (r) =>
                html`<option value="${r}" ${v.reason === r ? html`selected` : ''}>
                  ${tx(`report.reason.${r}` as MessageKey)}
                </option>`,
            )}
          </select>
        </label>
        <label
          >${tx('report.text')}
          <textarea name="text" rows="6" maxlength="4000">${v.text ?? ''}</textarea>
        </label>
        <label
          >${tx('report.email')}
          <input
            name="email"
            type="email"
            maxlength="254"
            value="${v.email ?? ''}"
            autocomplete="email"
          />
        </label>
        <div hidden>
          <label>Leave empty <input name="_gotcha" tabindex="-1" autocomplete="off" /></label>
        </div>
        <p><button class="btn primary" type="submit">${tx('report.send')}</button></p>
        <p class="muted">${tx('report.privacy')}</p>
      </form>`;

  app.get<{ Querystring: { host?: string } }>('/report', { constraints }, async (req, reply) => {
    const host = typeof req.query.host === 'string' ? req.query.host.slice(0, 253) : '';
    return formsPage(reply, 200, tx('report.title'), reportForm({ host }));
  });

  app.post(
    '/report',
    { constraints, config: { rateLimit: { max: 5, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
        string,
        unknown
      >;
      const str = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '');
      const values = {
        host: str('host').slice(0, 253),
        reason: str('reason'),
        text: str('text'),
        email: str('email'),
      };
      if (str('_gotcha').trim())
        return formsPage(
          reply,
          200,
          tx('report.sent.title'),
          html`<p>${tx('report.sent.text')}</p>`,
        );
      const result = await recordReport({ db, mailer, config, now }, { ...values, ip: req.ip });
      if (!result.ok) {
        const error =
          result.error === 'not_found'
            ? tx('report.error.host')
            : result.error === 'reason'
              ? tx('report.error.reason')
              : tx('report.error.text');
        return formsPage(reply, 400, tx('report.title'), reportForm({ ...values, error }));
      }
      return formsPage(reply, 200, tx('report.sent.title'), html`<p>${tx('report.sent.text')}</p>`);
    },
  );
};
