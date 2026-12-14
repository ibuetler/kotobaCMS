import type { FastifyPluginAsync, RouteShorthandOptions } from 'fastify';
import type { Config } from '@kotoba/core';
import { html, page, tx } from '../html.js';

interface Opts {
  config: Config;
  constraints: NonNullable<RouteShorthandOptions['constraints']>;
}

/** Server-rendered product page on BASE_DOMAIN (REQUIREMENT.md §4.1). Tiles arrive in M5. */
export const landingRoutes: FastifyPluginAsync<Opts> = async (app, { config, constraints }) => {
  app.get('/', { constraints }, async (_req, reply) => {
    const body = html`
      <header class="top">
        <a class="brand" href="/">kotoba<span>CMS</span></a>
        <a class="btn" href="${config.appOrigin}/login">${tx('landing.cta.login')}</a>
      </header>
      <main>
        <section class="hero">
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
            <p class="muted">${tx('landing.showcase.empty')}</p>
          </div>
        </section>
        <section class="band">
          <h2>${tx('landing.pricing.title')}</h2>
          <p>${tx('landing.pricing.body')}</p>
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
};
