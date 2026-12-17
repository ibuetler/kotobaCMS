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

type Colors = Record<string, string> | undefined;

/** A palette color, or the fallback when it is missing or not a plain hex value. */
const color = (p: Colors, key: string, fallback: string) => {
  const c = p?.[key];
  return c && HEX_RE.test(c) ? c : fallback;
};

const svgData = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

/** A mock-up of a page in the site's own colors while there is no screenshot yet. */
export function placeholder(p: Colors): string {
  const bg = color(p, 'bg', '#fbf7f4');
  const surface = color(p, 'surface', '#ffffff');
  const text = color(p, 'text', '#1f2937');
  const muted = color(p, 'muted', '#6b7280');
  const border = color(p, 'border', '#e5e7eb');
  const primary = color(p, 'primary', '#c2410c');
  const accent = color(p, 'accent', primary);
  const card = (x: number) =>
    `<rect x="${x}" y="262" width="176" height="112" rx="10" fill="${surface}" stroke="${border}"/>` +
    `<rect x="${x + 16}" y="280" width="28" height="28" rx="7" fill="${accent}" opacity=".85"/>` +
    `<rect x="${x + 16}" y="322" width="120" height="9" rx="4.5" fill="${text}" opacity=".8"/>` +
    `<rect x="${x + 16}" y="340" width="140" height="7" rx="3.5" fill="${muted}" opacity=".6"/>` +
    `<rect x="${x + 16}" y="354" width="96" height="7" rx="3.5" fill="${muted}" opacity=".6"/>`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${primary}" stop-opacity=".22"/>` +
    `<stop offset="1" stop-color="${accent}" stop-opacity=".08"/></linearGradient></defs>` +
    `<rect width="640" height="400" fill="${bg}"/>` +
    `<rect width="640" height="236" fill="url(#g)"/>` +
    `<rect width="640" height="52" fill="${surface}"/><rect y="52" width="640" height="1" fill="${border}"/>` +
    `<circle cx="38" cy="26" r="11" fill="${primary}"/>` +
    `<rect x="58" y="21" width="92" height="10" rx="5" fill="${text}" opacity=".85"/>` +
    [420, 478, 536]
      .map(
        (x) => `<rect x="${x}" y="22" width="44" height="8" rx="4" fill="${muted}" opacity=".7"/>`,
      )
      .join('') +
    `<rect x="40" y="96" width="330" height="22" rx="11" fill="${text}"/>` +
    `<rect x="40" y="128" width="250" height="22" rx="11" fill="${text}"/>` +
    `<rect x="40" y="166" width="300" height="9" rx="4.5" fill="${muted}" opacity=".8"/>` +
    `<rect x="40" y="182" width="230" height="9" rx="4.5" fill="${muted}" opacity=".8"/>` +
    `<rect x="40" y="204" width="112" height="30" rx="15" fill="${primary}"/>` +
    `<circle cx="520" cy="150" r="74" fill="${accent}" opacity=".28"/>` +
    `<circle cx="566" cy="110" r="38" fill="${primary}" opacity=".35"/>` +
    card(40) +
    card(232) +
    card(424) +
    `</svg>`;
  return svgData(svg);
}

/** The site's main colors as a row of dots. */
export function swatches(p: Colors): string {
  const dots = ['primary', 'accent', 'text', 'bg']
    .map((key, i) => {
      const fill = color(p, key, '#888888');
      return `<circle cx="${9 + i * 20}" cy="9" r="7.5" fill="${fill}" stroke="#8884" stroke-width="1.5"/>`;
    })
    .join('');
  return svgData(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 78 18">${dots}</svg>`);
}

/**
 * The two marks every kotobaCMS header shows: kotobaCMS leads to this website,
 * kotobaSites to the app. The mark of the side you are on is in full colour
 * (the app shows the same pair, with kotobaSites highlighted).
 */
const brandPair = (appOrigin: string) => html`
  <span class="brand-pair">
    <a class="brand is-current" href="/">kotoba<span>CMS</span></a>
    <a class="brand brand-app" href="${appOrigin}/">kotoba<span>Sites</span></a>
  </span>
`;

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
          ${brandPair(config.appOrigin)}
          <div class="tools">${themeToggle()}</div>
        </header>
        <main class="legal">${new Html(renderMarkdown(source))}</main>
        <footer class="bottom">
          <span>© kotobaCMS</span>
          <nav>
            <a href="/imprint">${tx('footer.imprint')}</a>
            <a href="/privacy">${tx('footer.privacy')}</a>
            <a href="/terms">${tx('footer.terms')}</a>
            <a href="https://${config.hosts.forms}/report">${tx('footer.report')}</a>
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
        description: sites.description,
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
        ${brandPair(config.appOrigin)}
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
                        <div class="shot">
                          <div class="bar" aria-hidden="true">
                            <i></i><i></i><i></i><span>${s.hostname}</span>
                          </div>
                          <div class="frame">
                            <img
                              class="${s.thumbnailAt ? 'page' : 'page mock'}"
                              src="${
                                s.thumbnailAt
                                  ? `/showcase/${s.id}.webp?v=${s.thumbnailAt.getTime()}`
                                  : placeholder(s.palette.light)
                              }"
                              alt=""
                              width="640"
                              height="400"
                              loading="lazy"
                            />
                          </div>
                        </div>
                        <div class="info">
                          <strong>${s.name}</strong>
                          ${s.description ? html`<p>${s.description}</p>` : ''}
                          <div class="foot">
                            <img
                              class="swatches"
                              src="${swatches(s.palette.light)}"
                              alt=""
                              width="78"
                              height="18"
                            />
                            <span class="visit">${tx('landing.showcase.visit')} →</span>
                          </div>
                        </div>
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
          <a href="https://${config.hosts.forms}/report">${tx('footer.report')}</a>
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
