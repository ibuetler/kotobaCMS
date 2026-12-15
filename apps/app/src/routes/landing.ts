import { readFile } from 'node:fs/promises';
import type { FastifyPluginAsync, RouteShorthandOptions } from 'fastify';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { MEDIA_ID_RE, schema, thumbnailPath, type Config, type Db } from '@kotoba/core';
import { HEX_RE } from '@kotoba/shared';
import path from 'node:path';
import { Html, html, page, themeToggle, tx } from '../html.js';
import { renderMarkdown } from '../markdown.js';
import { legalDir } from '../paths.js';

const { hostnames, sites } = schema;

interface Opts {
  config: Config;
  db: Db;
  /** Directory with imprint.md, privacy.md and terms.md (LAND-5). */
  legalDir?: string;
  constraints: NonNullable<RouteShorthandOptions['constraints']>;
}

const SHOWCASE_LIMIT = 24;

/** Sites on the landing page (LAND-2): live, approved, opted in, not hidden, reachable. */
function showcaseWhere(siteId?: string) {
  return and(
    eq(sites.status, 'live'),
    isNotNull(sites.approvedAt),
    isNull(sites.deletedAt),
    eq(sites.showcaseOptIn, true),
    eq(sites.showcaseHidden, false),
    eq(hostnames.status, 'active'),
    eq(hostnames.certStatus, 'valid'),
    siteId ? eq(sites.id, siteId) : undefined,
  );
}

/** A flat placeholder in the site's primary color while there is no screenshot. */
function placeholder(color: string | undefined): string {
  const fill = color && HEX_RE.test(color) ? color : '#c2410c';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 10"><rect width="16" height="10" fill="${fill}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** Server-rendered product page on BASE_DOMAIN with showcase tiles (REQUIREMENT.md §4.1). */
export const landingRoutes: FastifyPluginAsync<Opts> = async (
  app,
  { config, db, constraints, legalDir: legal = legalDir },
) => {
  /** Legal pages, maintained by the operator as Markdown in the repository (LAND-5). */
  for (const name of ['imprint', 'privacy', 'terms'] as const) {
    app.get(`/${name}`, { constraints }, async (_req, reply) => {
      let source: string;
      try {
        source = await readFile(path.join(legal, `${name}.md`), 'utf8');
      } catch {
        return reply.callNotFound();
      }
      const body = html`
        <header class="top">
          <a class="brand" href="/">kotoba<span>CMS</span></a>
          <div class="tools">${themeToggle()}</div>
        </header>
        <main class="legal">${new Html(renderMarkdown(source))}</main>
        <footer class="bottom">
          <span>© kotobaCMS</span>
          <nav>
            <a href="/imprint">${tx('footer.imprint')}</a>
            <a href="/privacy">${tx('footer.privacy')}</a>
            <a href="/terms">${tx('footer.terms')}</a>
          </nav>
        </footer>
      `;
      return reply
        .type('text/html; charset=utf-8')
        .header('Cache-Control', 'public, max-age=300')
        .send(page({ title: `${tx(`footer.${name}`)} — ${tx('product.name')}`, body }));
    });
  }

  const showcase = async () =>
    db
      .select({
        id: sites.id,
        name: sites.name,
        palette: sites.palette,
        thumbnailAt: sites.thumbnailAt,
        hostname: hostnames.hostname,
      })
      .from(sites)
      .innerJoin(hostnames, and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true)))
      .where(showcaseWhere())
      .orderBy(desc(sites.approvedAt))
      .limit(SHOWCASE_LIMIT);

  app.get('/', { constraints }, async (req, reply) => {
    // The product page must stay up even if the showcase cannot be loaded.
    const tiles = await showcase().catch((err: unknown) => {
      req.log.error({ err }, 'showcase query failed');
      return [];
    });
    const body = html`
      <header class="top">
        <a class="brand" href="/">kotoba<span>CMS</span></a>
        <div class="tools">
          ${themeToggle()}
          <a class="btn small" href="${config.appOrigin}/login">${tx('landing.cta.login')}</a>
          <a class="btn small primary" href="${config.appOrigin}/register"
            >${tx('landing.cta.register')}</a
          >
        </div>
      </header>
      <main>
        <section class="hero">
          <span class="eyebrow">${tx('landing.eyebrow')}</span>
          <h1>${tx('product.tagline')}</h1>
          <p>${tx('landing.intro')}</p>
          <div class="actions">
            <a class="btn primary" href="${config.appOrigin}/register"
              >${tx('landing.cta.register')}</a
            >
            <a class="btn" href="${config.appOrigin}/login">${tx('landing.cta.login')}</a>
          </div>
        </section>
        <section class="band">
          <h2>${tx('landing.how.title')}</h2>
          <ol class="steps">
            <li>${tx('landing.how.step1')}</li>
            <li>${tx('landing.how.step2')}</li>
            <li>${tx('landing.how.step3')}</li>
          </ol>
        </section>
        <section class="band">
          <h2>${tx('landing.showcase.title')}</h2>
          <div class="tiles">
            ${
              tiles.length
                ? tiles.map(
                    (s) =>
                      html`<a
                        class="tile"
                        href="https://${s.hostname}/"
                        rel="noopener"
                        target="_blank"
                      >
                        <img
                          src="${
                            s.thumbnailAt
                              ? `/showcase/${s.id}.webp?v=${s.thumbnailAt.getTime()}`
                              : placeholder(s.palette.light.primary)
                          }"
                          alt=""
                          width="640"
                          height="400"
                          loading="lazy"
                        />
                        <strong>${s.name}</strong>
                        <small class="muted">${s.hostname}</small>
                      </a>`,
                  )
                : html`<p class="muted">${tx('landing.showcase.empty')}</p>`
            }
          </div>
        </section>
        <section class="band">
          <div class="pricing">
            <h2>${tx('landing.pricing.title')}</h2>
            <p>${tx('landing.pricing.body')}</p>
          </div>
        </section>
      </main>
      <footer class="bottom">
        <span>© kotobaCMS</span>
        <nav>
          <a href="/imprint">${tx('footer.imprint')}</a>
          <a href="/privacy">${tx('footer.privacy')}</a>
          <a href="/terms">${tx('footer.terms')}</a>
        </nav>
      </footer>
    `;
    return reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'public, max-age=60')
      .send(page({ title: `${tx('product.name')} — ${tx('product.tagline')}`, body }));
  });

  /** Screenshot of a showcased site (LAND-6); hidden or unlisted sites are 404. */
  app.get<{ Params: { file: string } }>('/showcase/:file', { constraints }, async (req, reply) => {
    const id = req.params.file.replace(/\.webp$/, '');
    if (!MEDIA_ID_RE.test(id) || !req.params.file.endsWith('.webp')) return reply.callNotFound();
    const [site] = await db
      .select({ id: sites.id })
      .from(sites)
      .innerJoin(hostnames, and(eq(hostnames.siteId, sites.id), eq(hostnames.isPrimary, true)))
      .where(showcaseWhere(id))
      .limit(1);
    if (!site) return reply.callNotFound();
    let data: Buffer;
    try {
      data = await readFile(thumbnailPath(config.DATA_DIR, site.id));
    } catch {
      return reply.callNotFound();
    }
    return reply
      .type('image/webp')
      .header('Cache-Control', 'public, max-age=300')
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .send(data);
  });
};
