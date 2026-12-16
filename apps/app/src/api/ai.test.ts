import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  loadConfig,
  MemoryMailer,
  saveSettings,
  schema,
  siteRepoDir,
  type Database,
} from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { FakeProvider, type FakeStep, type Translator } from '@kotoba/agent';
import { derivePalette, themeCss } from '@kotoba/shared';
import { buildServer } from '../server.js';
import { APP, Client, flush } from '../__fixtures__/client.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('AI API (integration)', () => {
  let database: Database;
  let app: FastifyInstance;
  let mailer: MemoryMailer;
  let dataDir: string;
  let script: (p: string) => FakeStep[];
  let provider: FakeProvider;
  /** DeepL stand-in, off unless a test turns it on. */
  let deeplOn: boolean;
  const translator: Translator = {
    name: 'deepl',
    supports: (c) => deeplOn && c !== 'rm',
    async translate(texts, o) {
      return {
        texts: texts.map((t) =>
          o.html ? t.replace(/>([^<]*\p{L}[^<]*)</gu, `>[${o.target}]$1<`) : `[${o.target}] ${t}`,
        ),
        characters: texts.join('').length,
      };
    },
    async usage() {
      return null;
    },
  };

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await app?.close();
    await database?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await app?.close();
    await truncateAll(database);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-ai-'));
    mailer = new MemoryMailer();
    script = () => [{ text: 'ok' }];
    deeplOn = false;
    app = await buildServer({
      translator,
      config: loadConfig({
        BASE_DOMAIN: 'kotobacms.test',
        DATABASE_URL: 'postgres://u:p@localhost/db',
        SESSION_SECRET: 's'.repeat(32),
        PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
        DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
        DATA_DIR: dataDir,
      }),
      database,
      editorDist: '/nonexistent',
      mailer,
      agentProvider: (provider = new FakeProvider((p) => script(p))),
    });
  });

  async function member(name: string) {
    const c = await new Client(app).boot();
    await c.post('/api/auth/register', {
      username: name,
      email: `${name}@example.com`,
      password: 'tangerine-violin-42',
      acceptTerms: true,
    });
    await flush();
    const token = /token=([\w-]+)/.exec(mailer.last()!.text)![1];
    await c.post('/api/auth/verify-email', { token });
    return c;
  }

  async function withSite() {
    const c = await member('alice');
    const res = await c.post('/api/sites', {
      name: 'Alice',
      label: 'alice',
      profile: 'blog',
      palette: { presetId: 'ocean' },
      contentLanguage: 'en',
    });
    return { c, id: res.json().site.id as string };
  }

  it('runs a prompt and lists the new version', async () => {
    const { c, id } = await withSite();
    const chat0 = (await c.get(`/api/sites/${id}/chat`)).json();
    expect(chat0).toMatchObject({ messages: [], running: null, aiConfigured: true });
    expect(chat0.quickActions[0]).toMatchObject({ id: 'seo', title: 'Optimize SEO' });
    expect(chat0.quickActions[0].description).toMatch(/search engines/);

    script = () => [
      {
        toolCalls: [{ name: 'write_file', input: { path: 'hello.html', content: '<h1>Hi</h1>' } }],
      },
      { text: 'Added hello.html.' },
    ];
    const run = await c.post(`/api/sites/${id}/runs`, { prompt: 'Add a hello page' });
    expect(run.statusCode).toBe(202);
    await app.agent.settle(id);

    expect(await readFile(path.join(siteRepoDir(dataDir, id), 'hello.html'), 'utf8')).toBe(
      '<h1>Hi</h1>',
    );
    const chat = (await c.get(`/api/sites/${id}/chat`)).json();
    expect(chat.messages.map((m: { content: string }) => m.content)).toEqual([
      'Add a hello page',
      'Added hello.html.',
    ]);
    const versions = (await c.get(`/api/sites/${id}/versions`)).json().versions;
    expect(versions[0]).toMatchObject({
      summary: 'Add a hello page',
      author: 'alice',
      kind: 'prompt',
    });
    const diff = (await c.get(`/api/sites/${id}/versions/${versions[0].commit}/diff`)).json();
    expect(diff.diff).toContain('+<h1>Hi</h1>');
    expect((await c.get(`/api/sites/${id}/versions/zzzz/diff`)).statusCode).toBe(404);

    expect((await c.post(`/api/sites/${id}/undo`)).json().commit).toMatch(/^[0-9a-f]{40}$/);
    const restored = await c.post(`/api/sites/${id}/versions/${versions[0].commit}/restore`);
    expect(restored.statusCode).toBe(200);
    expect((await c.get(`/api/sites/${id}/versions`)).json().versions[0].summary).toBe(
      'Restore: Add a hello page',
    );
  });

  it('adds and removes languages through an AI run with standing rules', async () => {
    const { c, id } = await withSite();
    const prompts: string[] = [];
    script = (p) => {
      prompts.push(p);
      return [
        {
          toolCalls: [
            {
              name: 'write_file',
              input: { path: 'de/index.html', content: `<h1>Hallo ${prompts.length}</h1>` },
            },
          ],
        },
        { text: 'Translated.' },
      ];
    };
    const bad = await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['en'] });
    expect(bad.json()).toMatchObject({ error: 'invalid_input', field: 'languages' });
    expect(
      (await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['xx'] })).statusCode,
    ).toBe(400);
    expect((await c.post(`/api/sites/${id}/languages/check`, {})).json()).toMatchObject({
      error: 'no_languages',
    });

    const res = await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['de', 'fr'] });
    expect(res.statusCode).toBe(202);
    expect(res.json().languages).toEqual(['de', 'fr']);
    await app.agent.settle(id);
    expect(prompts[0]).toContain('German (de), French (fr)');
    expect(prompts[0]).toContain('`de/`');
    expect((await c.get(`/api/sites/${id}`)).json().site.extraLanguages).toEqual(['de', 'fr']);
    const chat = (await c.get(`/api/sites/${id}/chat`)).json();
    expect(chat.messages[0].content).toBe('Add languages: Deutsch, Français');
    expect((await c.get(`/api/sites/${id}/versions`)).json().versions[0].kind).toBe('languages');

    // Later prompts carry the rules for every language version.
    await c.post(`/api/sites/${id}/runs`, { prompt: 'Add a contact page' });
    await app.agent.settle(id);
    const context = provider.calls.at(-1)!.system[1]!;
    expect(context).toContain('This site is multilingual');
    expect(context).toContain('EN | DE | FR');

    // Removing one language needs no AI; unchanged input starts nothing.
    const asked = prompts.length;
    const removed = await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['de'] });
    expect(removed.statusCode).toBe(202);
    await app.agent.settle(id);
    expect(prompts).toHaveLength(asked);
    expect((await c.get(`/api/sites/${id}/chat`)).json().messages.at(-1).content).toContain(
      'Removed French',
    );
    const same = await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['de'] });
    expect(same.json()).toEqual({ languages: ['de'], runId: null });
    expect((await c.post(`/api/sites/${id}/languages/check`, {})).statusCode).toBe(202);
    await app.agent.settle(id);
    expect(prompts.at(-1)).toContain('Check that every language version');

    // Other members of the platform cannot touch the site.
    const bob = await member('bob');
    expect((await bob.req('PUT', `/api/sites/${id}/languages`, { languages: [] })).statusCode).toBe(
      404,
    );
  });

  it('translates with DeepL without the AI and within the monthly characters', async () => {
    const { c, id } = await withSite();
    deeplOn = true;
    const info = (await c.get(`/api/sites/${id}/languages`)).json();
    expect(info).toMatchObject({ engine: 'deepl', monthly: { used: 0, limit: 500_000 } });
    expect(info.deeplLanguages).not.toContain('rm');
    expect(info.estimate.pages).toBeGreaterThan(3);

    const res = await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['de'] });
    expect(res.statusCode).toBe(202);
    await app.agent.settle(id);
    expect(provider.calls).toHaveLength(0);
    const dir = siteRepoDir(dataDir, id);
    const de = await readFile(path.join(dir, 'de/index.html'), 'utf8');
    expect(de).toContain('<html lang="de">');
    expect(de).toContain('[de]');
    expect(de).toContain('href="../assets/theme.css"');
    expect(de).toContain('data-kotoba="languages"');
    expect(await readFile(path.join(dir, 'index.html'), 'utf8')).toContain(
      'href="de/index.html" lang="de"',
    );
    const chat = (await c.get(`/api/sites/${id}/chat`)).json();
    expect(chat.messages.at(-1).content).toMatch(/Translated \d+ pages into German with DeepL/);
    expect(chat.tokens.used).toBe(0);
    const [run] = await database.db.select().from(schema.aiRuns);
    expect(run).toMatchObject({ provider: 'deepl', status: 'completed', inputTokens: 0 });
    expect(run!.characters).toBeGreaterThan(0);
    expect((await c.get(`/api/sites/${id}/versions`)).json().versions[0].kind).toBe('languages');

    // Over this month's characters: refused before anything starts.
    const config = loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
    });
    await saveSettings(database.db, config, {
      'translation.monthlyCharacters': run!.characters + 10,
    });
    const over = await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['de', 'fr'] });
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ error: 'translation_limit', left: 10 });
    expect((await c.get(`/api/sites/${id}`)).json().site.extraLanguages).toEqual(['de']);

    // A language DeepL does not offer goes to the AI.
    script = () => [{ text: 'Done.' }];
    await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['de', 'rm'] });
    await app.agent.settle(id);
    expect(provider.calls).toHaveLength(1);

    // Removing every language takes the switcher out again.
    await c.req('PUT', `/api/sites/${id}/languages`, { languages: [] });
    await app.agent.settle(id);
    expect(await readFile(path.join(dir, 'index.html'), 'utf8')).not.toContain('kotoba-languages');
  });

  it('changes the colors without the AI, as one undoable version', async () => {
    const { c, id } = await withSite();
    const theme = path.join(siteRepoDir(dataDir, id), 'assets', 'theme.css');
    expect((await c.get(`/api/sites/${id}/design`)).json()).toEqual({ customized: false });
    expect(
      (await c.req('PUT', `/api/sites/${id}/design`, { palette: { presetId: 'nope' } })).statusCode,
    ).toBe(400);
    expect(
      (await c.req('PUT', `/api/sites/${id}/design`, { palette: { primary: 'red' } })).statusCode,
    ).toBe(400);

    const res = await c.req('PUT', `/api/sites/${id}/design`, { palette: { primary: '#AA3300' } });
    expect(res.statusCode).toBe(202);
    await app.agent.settle(id);
    expect(provider.calls).toHaveLength(0);
    const site = (await c.get(`/api/sites/${id}`)).json().site;
    expect(site.palette).toEqual({ presetId: null, ...derivePalette('#aa3300') });
    expect(await readFile(theme, 'utf8')).toBe(themeCss(derivePalette('#aa3300')));
    const [version] = (await c.get(`/api/sites/${id}/versions`)).json().versions;
    expect(version).toMatchObject({
      summary: 'Change the colors: custom ' + site.palette.light.primary,
      kind: 'design',
    });
    const chat = (await c.get(`/api/sites/${id}/chat`)).json().messages;
    expect(chat.at(-1).content).toMatch(/^Changed the colors/);

    // Hand edits to theme.css are reported, so the editor can warn before replacing them.
    await writeFile(theme, ':root { --color-primary: hotpink; }');
    expect((await c.get(`/api/sites/${id}/design`)).json()).toEqual({ customized: true });
    await c.req('PUT', `/api/sites/${id}/design`, { palette: { presetId: 'ocean' } });
    await app.agent.settle(id);
    expect((await c.get(`/api/sites/${id}`)).json().site.palette.presetId).toBe('ocean');
    expect((await c.get(`/api/sites/${id}/design`)).json()).toEqual({ customized: false });

    // Undo and restore bring the remembered colors back with the file.
    expect((await c.post(`/api/sites/${id}/undo`)).statusCode).toBe(200);
    const undone = (await c.get(`/api/sites/${id}`)).json().site.palette;
    expect(undone).toEqual({ presetId: null, ...derivePalette('#aa3300') });
    expect((await c.get(`/api/sites/${id}/design`)).json()).toEqual({ customized: false });
    const versions = (await c.get(`/api/sites/${id}/versions`)).json().versions;
    const first = versions.at(-1).commit;
    await c.post(`/api/sites/${id}/versions/${first}/restore`);
    expect((await c.get(`/api/sites/${id}`)).json().site.palette.presetId).toBe('ocean');

    // Only for the site's members.
    const bob = await member('bob');
    expect((await bob.get(`/api/sites/${id}/design`)).statusCode).toBe(404);
  });

  it('removes a language without the AI, also when no file changes', async () => {
    const { c, id } = await withSite();
    await database.db
      .update(schema.sites)
      .set({ extraLanguages: ['de'] })
      .where(eq(schema.sites.id, id));
    expect((await c.req('PUT', `/api/sites/${id}/languages`, { languages: [] })).statusCode).toBe(
      202,
    );
    await app.agent.settle(id);
    expect(provider.calls).toHaveLength(0);
    expect((await c.get(`/api/sites/${id}`)).json().site.extraLanguages).toEqual([]);
  });

  it('puts the languages back when the translation run saves nothing', async () => {
    const { c, id } = await withSite();
    script = () => [{ text: 'Sorry, I could not do that.' }];
    expect(
      (await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['it'] })).statusCode,
    ).toBe(202);
    await app.agent.settle(id);
    expect((await c.get(`/api/sites/${id}`)).json().site.extraLanguages).toEqual([]);
  });

  it('puts the languages back when the run cannot start', async () => {
    const { c, id } = await withSite();
    script = () => [{ text: 'slow', delayMs: 300 }];
    await c.post(`/api/sites/${id}/runs`, { prompt: 'first' });
    const res = await c.req('PUT', `/api/sites/${id}/languages`, { languages: ['de'] });
    expect(res.json()).toMatchObject({ error: 'site_busy' });
    await app.agent.settle(id);
    expect((await c.get(`/api/sites/${id}`)).json().site.extraLanguages).toEqual([]);
  });

  it('maps run errors to API errors', async () => {
    const { c, id } = await withSite();
    expect((await c.post(`/api/sites/${id}/runs`, { prompt: '' })).json()).toMatchObject({
      error: 'invalid_input',
    });
    expect((await c.post(`/api/sites/${id}/runs`, { quickAction: 'nope' })).json()).toMatchObject({
      error: 'invalid_input',
      field: 'quickAction',
    });
    script = () => [{ delayMs: 5000 }];
    const first = (await c.post(`/api/sites/${id}/runs`, { prompt: 'slow' })).json();
    const busy = await c.post(`/api/sites/${id}/runs`, { prompt: 'again' });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: 'site_busy', by: 'alice' });
    expect((await c.post(`/api/sites/${id}/undo`)).statusCode).toBe(409);
    expect((await c.post(`/api/sites/${id}/runs/${first.runId}/cancel`)).json()).toEqual({
      cancelled: true,
    });
    await app.agent.settle(id);
    expect((await c.get(`/api/sites/${id}/chat`)).json().running).toBeNull();
  });

  it('stops AI runs when the tokens are used up and shows the standing', async () => {
    const { c, id } = await withSite();
    const chat = (await c.get(`/api/sites/${id}/chat`)).json();
    expect(chat.tokens).toMatchObject({
      used: 0,
      allowance: 500_000,
      credits: 0,
      free: false,
      blocked: false,
      paused: false,
    });
    expect(chat.tokens.contact).toEqual(expect.any(String));

    await database.db
      .update(schema.sites)
      .set({ tokenAllowance: 100 })
      .where(eq(schema.sites.id, id));
    expect((await c.post(`/api/sites/${id}/runs`, { prompt: 'one' })).statusCode).toBe(202);
    await app.agent.settle(id);
    const tokens = (await c.get(`/api/sites/${id}/tokens`)).json();
    expect(tokens).toMatchObject({
      used: 110,
      allowance: 100,
      customAllowance: true,
      blocked: true,
    });
    // the owner was told by email that the tokens are used up
    expect(mailer.last('alice@example.com')!.subject).toContain('used up');

    const blocked = await c.post(`/api/sites/${id}/runs`, { prompt: 'two' });
    expect(blocked.statusCode).toBe(402);
    expect(blocked.json()).toEqual({ error: 'tokens_exhausted', contact: tokens.contact });

    // credits let it go on
    await database.db
      .insert(schema.tokenCredits)
      .values({ siteId: id, kind: 'topup', amount: 1000 });
    expect((await c.post(`/api/sites/${id}/runs`, { prompt: 'three' })).statusCode).toBe(202);
    await app.agent.settle(id);
    expect((await c.get(`/api/sites/${id}/tokens`)).json()).toMatchObject({
      used: 220,
      credits: 890,
      blocked: false,
    });

    // the platform cap pauses everyone but superadmins
    const config = loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
    });
    await saveSettings(database.db, config, { 'tokens.globalCap': 200 });
    expect((await c.get(`/api/sites/${id}/tokens`)).json().paused).toBe(true);
    const paused = await c.post(`/api/sites/${id}/runs`, { prompt: 'four' });
    expect(paused.statusCode).toBe(503);
    expect(paused.json()).toEqual({ error: 'ai_paused' });
  });

  it('keeps everything private to members', async () => {
    const { id } = await withSite();
    const bob = await member('bob');
    for (const p of ['chat', 'versions', 'events'])
      expect((await bob.get(`/api/sites/${id}/${p}`)).statusCode).toBe(404);
    expect((await bob.post(`/api/sites/${id}/runs`, { prompt: 'x' })).statusCode).toBe(404);
    expect((await bob.post(`/api/sites/${id}/undo`)).statusCode).toBe(404);
  });

  it('streams run events to editors', async () => {
    const { c, id } = await withSite();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const received: string[] = [];
    const stream = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const r = request(
        {
          host: '127.0.0.1',
          port,
          path: `/api/sites/${id}/events`,
          headers: { host: APP, cookie: [...c.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
        },
        resolve,
      );
      r.on('error', reject);
      r.end();
    });
    expect(stream.headers['content-type']).toContain('text/event-stream');
    stream.setEncoding('utf8');
    const done = new Promise<void>((resolve) => {
      stream.on('data', (chunk: string) => {
        for (const m of chunk.matchAll(/^event: ([\w.]+)$/gm)) received.push(m[1]!);
        if (received.includes('run.finished')) resolve();
      });
    });
    script = () => [{ text: 'hi' }];
    await c.post(`/api/sites/${id}/runs`, { prompt: 'hello' });
    await done;
    stream.destroy();
    expect(received).toEqual([
      'ready',
      'run.started',
      'chat.message',
      'run.text',
      'chat.message',
      'run.finished',
    ]);
  });
});

describe.skipIf(!url)('AI API without a provider', () => {
  it('reports that AI is not configured', async () => {
    const database = await createTestDatabase(url!);
    const dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-api-noai-'));
    const mailer = new MemoryMailer();
    const app = await buildServer({
      config: loadConfig({
        BASE_DOMAIN: 'kotobacms.test',
        DATABASE_URL: 'postgres://u:p@localhost/db',
        SESSION_SECRET: 's'.repeat(32),
        PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
        DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
        DATA_DIR: dataDir,
      }),
      database,
      editorDist: '/nonexistent',
      mailer,
      agentProvider: null,
    });
    try {
      await truncateAll(database);
      const c = await new Client(app).boot();
      await c.post('/api/auth/register', {
        username: 'carol',
        email: 'carol@example.com',
        password: 'tangerine-violin-42',
        acceptTerms: true,
      });
      await flush();
      await c.post('/api/auth/verify-email', {
        token: /token=([\w-]+)/.exec(mailer.last()!.text)![1],
      });
      const id = (
        await c.post('/api/sites', {
          name: 'C',
          label: 'carol',
          profile: 'blog',
          palette: { presetId: 'ocean' },
          contentLanguage: 'en',
        })
      ).json().site.id;
      expect((await c.get(`/api/sites/${id}/chat`)).json().aiConfigured).toBe(false);
      const res = await c.post(`/api/sites/${id}/runs`, { prompt: 'x' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'ai_not_configured' });
    } finally {
      await app.close();
      await database.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
