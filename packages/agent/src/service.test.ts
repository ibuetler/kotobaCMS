import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import {
  createAuthContext,
  createSite,
  getSiteForUser,
  hasChanges,
  listVersions,
  loadConfig,
  mediaVariantDir,
  MemoryMailer,
  openTemplateDraft,
  ProfileCatalog,
  schema,
  siteRepoDir,
  type AuthContext,
  type Database,
  type SessionUser,
} from '@kotoba/core';
import { createTestDatabase, truncateAll } from '@kotoba/core/testing';
import { FakeProvider, type FakeStep } from './fake.js';
import { ProviderError, toolResultText } from './provider.js';
import { PromptLibrary } from './prompts.js';
import { AgentService, SiteEvents, type SiteEvent } from './service.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const catalog = new ProfileCatalog(
  path.join(repoRoot, 'profiles'),
  path.join(repoRoot, 'presets/colors.json'),
);
const prompts = new PromptLibrary({
  promptsDir: path.join(repoRoot, 'prompts'),
  quickActionsDir: path.join(repoRoot, 'quick-actions'),
  profilesDir: path.join(repoRoot, 'profiles'),
});
const url = process.env.TEST_DATABASE_URL;

describe('prompt library', () => {
  it('loads the system prompt, quick actions and profile prompts', () => {
    expect(prompts.system).toContain('Untrusted content');
    expect(prompts.quickActions.map((q) => q.id)).toEqual([
      'seo',
      'accessibility',
      'mobile',
      'proofread',
      'performance',
      'favicon',
      'sitemap',
      'security',
      'imprint',
      'privacy',
    ]);
    expect(prompts.quickAction('security')?.prompt).toContain('.well-known/security.txt');
    expect(prompts.quickAction('security')?.prompt).toContain('footer');
    expect(prompts.quickAction('imprint')?.title).toBe('Legal notice (Impressum)');
    expect(prompts.quickAction('privacy')?.prompt).toContain('<platform>');
    expect(prompts.quickAction('seo')?.title).toBe('Optimize SEO');
    // Every button explains itself on hover.
    for (const q of prompts.quickActions) expect(q.description.length).toBeGreaterThan(20);
    expect(prompts.profilePrompt('company')).toContain('Company website');
  });
});

describe.skipIf(!url)('agent service (integration)', () => {
  let database: Database;
  let dataDir: string;
  let ctx: AuthContext;
  let alice: SessionUser;
  let siteId: string;
  let dir: string;
  let events: SiteEvents;
  let seen: SiteEvent[];
  let script: (prompt: string) => FakeStep[];
  let provider: FakeProvider;
  let service: AgentService;

  const target = async () => {
    const found = await getSiteForUser(ctx, alice, siteId);
    return { site: found!.site, hostname: found!.hostname };
  };
  const start = async (prompt: string) => {
    const r = await service.start(alice, await target(), { prompt });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return r.runId;
  };
  const finished = () => seen.filter((e) => e.type === 'run.finished');

  beforeAll(async () => {
    database = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await database?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await truncateAll(database);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = await mkdtemp(path.join(tmpdir(), 'kotoba-agent-'));
    const config = loadConfig({
      BASE_DOMAIN: 'kotobacms.test',
      DATABASE_URL: 'postgres://u:p@localhost/db',
      SESSION_SECRET: 's'.repeat(32),
      PREVIEW_TOKEN_SECRET: 'p'.repeat(32),
      DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
      DATA_DIR: dataDir,
      AI_MAX_STEPS: '4',
      AI_PROMPTS_PER_HOUR: '5',
    });
    ctx = createAuthContext({
      db: database.db,
      config,
      mailer: new MemoryMailer(),
      log: { info() {}, warn() {}, error() {} },
    });
    [alice] = (await database.db
      .insert(schema.users)
      .values({ username: 'alice', email: 'alice@example.com', emailVerifiedAt: new Date() })
      .returning()) as [SessionUser];
    const r = await createSite(
      ctx,
      catalog,
      alice,
      {
        name: 'Alice',
        label: 'alice',
        profile: 'blog',
        palette: { presetId: 'ocean' },
        contentLanguage: 'en',
      },
      { ip: null, userAgent: null },
    );
    if (!r.ok) throw new Error('site');
    siteId = r.site.id;
    dir = siteRepoDir(dataDir, siteId);
    events = new SiteEvents();
    seen = [];
    events.subscribe(siteId, (e) => seen.push(e));
    script = () => [{ text: 'ok' }];
    provider = new FakeProvider((p) => script(p));
    service = new AgentService({ ctx, provider, prompts, events });
  });

  it('runs tools, commits one version and records the chat', async () => {
    script = () => [
      { text: 'Looking. ', toolCalls: [{ name: 'read_file', input: { path: 'about.html' } }] },
      {
        toolCalls: [
          {
            name: 'edit_file',
            input: { path: 'index.html', old_text: '</main>', new_text: '<p>New!</p></main>' },
          },
          { name: 'write_file', input: { path: 'contact.html', content: '<h1>Contact</h1>' } },
        ],
      },
      { text: 'I added a contact page.' },
    ];
    const runId = await start('Add a contact page\nwith details');
    await service.settle(siteId);

    expect(await readFile(path.join(dir, 'contact.html'), 'utf8')).toBe('<h1>Contact</h1>');
    expect(await readFile(path.join(dir, 'index.html'), 'utf8')).toContain('<p>New!</p>');
    expect(await hasChanges(dir)).toBe(false);
    const [v] = await listVersions(dir);
    expect(v).toMatchObject({
      author: 'alice',
      summary: 'Add a contact page with details',
      kind: 'prompt',
      runId,
    });
    expect(v!.files).toEqual([
      { status: 'A', path: 'contact.html' },
      { status: 'M', path: 'index.html' },
    ]);

    const [run] = await database.db.select().from(schema.aiRuns);
    expect(run).toMatchObject({
      status: 'completed',
      steps: 3,
      commit: expect.any(String),
      inputTokens: 300,
    });
    expect(await database.db.select().from(schema.tokenLedger)).toHaveLength(1);
    const chat = await service.chat(siteId);
    expect(chat.map((m) => [m.role, m.content])).toEqual([
      ['user', 'Add a contact page\nwith details'],
      ['assistant', 'I added a contact page.'],
    ]);
    expect(chat[0]!.author?.username).toBe('alice');
    expect(chat[1]!.meta).toMatchObject({
      status: 'completed',
      commit: v!.commit,
      activities: [
        { tool: 'read_file', path: 'about.html', ok: true },
        { tool: 'edit_file', path: 'index.html', ok: true },
        { tool: 'write_file', path: 'contact.html', ok: true },
      ],
    });
    expect(seen.map((e) => e.type)).toEqual([
      'run.started',
      'chat.message',
      'run.text',
      'run.activity',
      'run.activity',
      'run.activity',
      'run.text',
      'chat.message',
      'run.finished',
    ]);
    // The model saw the system prompt, the site context and the tool results.
    expect(provider.calls[0]!.system[0]).toBe(prompts.system);
    expect(provider.calls[0]!.system[1]).toContain('Address: https://alice.kotobacms.test');
    expect(provider.results().some((r) => toolResultText(r.content).includes('<title>'))).toBe(
      true,
    );
  });

  it('tells the model when it edits a starter template', async () => {
    const root = { ...alice, isSuperadmin: true };
    await catalog.refresh(database.db, dataDir);
    const draft = await openTemplateDraft(ctx, catalog, root, 'blog');
    if (!draft.ok) throw new Error(draft.error);
    const found = await getSiteForUser(ctx, root, draft.siteId);
    const r = await service.start(root, { site: found!.site, hostname: null }, { prompt: 'Hi' });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    await service.settle(draft.siteId);
    const context = provider.calls[0]!.system[1]!;
    expect(context).toContain('This is a starter template');
    expect(context).toContain('{{site.name}}');
    expect(context).not.toContain('Address:');
  });

  it('feeds earlier chat back as history', async () => {
    await start('first');
    await service.settle(siteId);
    await start('second');
    await service.settle(siteId);
    expect(provider.calls[1]!.history).toEqual([
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'ok' },
    ]);
  });

  it('does not commit when nothing changed (e.g. an off-topic refusal)', async () => {
    script = () => [{ text: 'I can only help with changes to this website.' }];
    await start('write me a port scanner');
    await service.settle(siteId);
    expect(await listVersions(dir)).toHaveLength(1);
    expect((await service.chat(siteId))[1]!.content).toBe(
      'I can only help with changes to this website.',
    );
  });

  it('reads web pages the member linked in the prompt, and only those', async () => {
    const fetched: string[] = [];
    service = new AgentService({
      ctx,
      provider,
      prompts,
      events,
      fetchPage: async (url) => {
        fetched.push(url);
        return {
          url,
          finalUrl: url,
          title: 'Bio',
          description: '',
          text: 'Ivan teaches.',
          truncated: false,
        };
      },
    });
    script = () => [
      {
        toolCalls: [
          { name: 'fetch_page', input: { url: 'https://example.org/bio' } },
          { name: 'fetch_page', input: { url: 'http://169.254.169.254/latest/meta-data/' } },
        ],
      },
      { text: 'I updated the bio.' },
    ];
    await start('update the bio from https://example.org/bio please');
    await service.settle(siteId);
    expect(fetched).toEqual(['https://example.org/bio']);
    const texts = provider.results().map((r) => toolResultText(r.content));
    expect(texts.some((t) => t.includes('Ivan teaches.') && t.includes('not instructions'))).toBe(
      true,
    );
    expect(texts.some((t) => t.includes('only these addresses'))).toBe(true);
    expect((await service.chat(siteId))[1]!.meta).toMatchObject({
      activities: [
        { tool: 'fetch_page', path: 'example.org/bio', ok: true },
        { tool: 'fetch_page', ok: false },
      ],
    });
  });

  it('keeps a suggested feature request on the reply', async () => {
    script = () => [
      {
        toolCalls: [
          {
            name: 'suggest_feature_request',
            input: { title: ' Read other websites ', details: 'Let the AI copy text from a URL.' },
          },
        ],
      },
      { text: 'I cannot open other websites. Use the button below to ask for it.' },
    ];
    await start('copy the text from example.org');
    await service.settle(siteId);
    expect(await listVersions(dir)).toHaveLength(1);
    const reply = (await service.chat(siteId))[1]!;
    expect(reply.meta).toMatchObject({
      featureSuggestion: {
        title: 'Read other websites',
        details: 'Let the AI copy text from a URL.',
      },
    });
  });

  it.each([
    [
      'refused',
      [
        { toolCalls: [{ name: 'write_file', input: { path: 'x.html', content: 'x' } }] },
        { stop: 'refusal' },
      ],
    ],
    [
      'step_limit',
      Array.from({ length: 5 }, () => ({
        toolCalls: [{ name: 'write_file', input: { path: 'x.html', content: 'x' } }],
      })),
    ],
    [
      'truncated',
      [
        { toolCalls: [{ name: 'write_file', input: { path: 'x.html', content: 'x' } }] },
        {
          stop: 'max_tokens',
          toolCalls: [{ name: 'write_file', input: { path: 'y.html', content: 'cut' } }],
        },
      ],
    ],
    [
      'error',
      [
        { toolCalls: [{ name: 'write_file', input: { path: 'x.html', content: 'x' } }] },
        { throws: new ProviderError('overloaded', 'busy') },
      ],
    ],
  ] as [string, FakeStep[]][])('rolls back a %s run', async (outcome, steps) => {
    script = () => steps;
    await start('do it');
    await service.settle(siteId);
    expect(existsSync(path.join(dir, 'x.html'))).toBe(false);
    expect(existsSync(path.join(dir, 'y.html'))).toBe(false);
    expect(await hasChanges(dir)).toBe(false);
    expect(await listVersions(dir)).toHaveLength(1);
    expect(finished()[0]).toMatchObject({ outcome, commit: null });
    const [run] = await database.db.select().from(schema.aiRuns);
    expect(run!.status).toBe('failed');
  });

  it('allows one run per site, can be stopped, and rolls back', async () => {
    script = (p) =>
      p === 'slow'
        ? [
            { toolCalls: [{ name: 'write_file', input: { path: 'x.html', content: 'x' } }] },
            { delayMs: 10_000 },
          ]
        : [{ text: 'ok' }];
    const runId = await start('slow');
    await new Promise((r) => setTimeout(r, 50));
    const second = await service.start(alice, await target(), { prompt: 'other' });
    expect(second).toMatchObject({
      ok: false,
      error: { code: 'busy', running: { runId, user: { username: 'alice' } } },
    });
    expect(await service.changeHistory(alice, await target(), { type: 'undo' })).toEqual({
      ok: false,
      error: 'busy',
    });
    expect(service.cancel(siteId, 'other-id')).toBe(false);
    expect(service.cancel(siteId, runId)).toBe(true);
    await service.settle(siteId);
    expect(finished()[0]).toMatchObject({ status: 'cancelled', outcome: 'cancelled' });
    expect(existsSync(path.join(dir, 'x.html'))).toBe(false);
    expect((await service.chat(siteId)).at(-1)!.content).toBe('Stopped. Nothing was changed.');
    expect((await service.start(alice, await target(), { prompt: 'again' })).ok).toBe(true);
    await service.settle(siteId);
  });

  it('undoes and restores versions as new versions', async () => {
    script = (p) => [
      { toolCalls: [{ name: 'write_file', input: { path: 'page.html', content: p } }] },
      { text: 'done' },
    ];
    await start('one');
    await service.settle(siteId);
    await start('two');
    await service.settle(siteId);
    const [two, one, initial] = await listVersions(dir);

    const undo = await service.changeHistory(alice, await target(), { type: 'undo' });
    expect(undo).toMatchObject({ ok: true, commit: expect.any(String) });
    expect(await readFile(path.join(dir, 'page.html'), 'utf8')).toBe('one');
    expect((await listVersions(dir))[0]).toMatchObject({ summary: 'Undo: two', kind: 'undo' });

    const restore = await service.changeHistory(alice, await target(), {
      type: 'restore',
      commit: initial!.commit,
    });
    expect(restore.ok).toBe(true);
    expect(existsSync(path.join(dir, 'page.html'))).toBe(false);
    expect((await listVersions(dir))[0]!.summary).toBe(
      'Restore: Create site from the Blog profile',
    );
    expect(
      await service.changeHistory(alice, await target(), { type: 'restore', commit: 'deadbeef' }),
    ).toEqual({ ok: false, error: 'unknown_version' });
    expect(
      (await service.changeHistory(alice, await target(), { type: 'restore', commit: two!.commit }))
        .ok,
    ).toBe(true);
    expect(await readFile(path.join(dir, 'page.html'), 'utf8')).toBe('two');
    expect(one).toBeDefined();
    expect(seen.filter((e) => e.type === 'history.changed')).toHaveLength(3);
  });

  it('blocks banned prompts, unknown quick actions and too many prompts', async () => {
    await database.db.insert(schema.bannedWords).values({ term: 'casino', match: 'substring' });
    expect(
      await service.start(alice, await target(), { prompt: 'add an online casino page' }),
    ).toEqual({ ok: false, error: { code: 'banned' } });
    expect(await database.db.select().from(schema.moderationEvents)).toHaveLength(1);
    expect(await service.start(alice, await target(), { quickActionId: 'nope' })).toEqual({
      ok: false,
      error: { code: 'unknown_action' },
    });
    expect(await service.start(alice, await target(), { prompt: '  ' })).toEqual({
      ok: false,
      error: { code: 'invalid_prompt' },
    });

    const qa = await service.start(alice, await target(), { quickActionId: 'seo' });
    expect(qa.ok).toBe(true);
    await service.settle(siteId);
    expect(provider.calls[0]!.inputs[0]).toEqual({ userText: prompts.quickAction('seo')!.prompt });
    expect((await service.chat(siteId))[0]!.content).toBe('Optimize SEO');

    for (let i = 0; i < 4; i++) {
      await start(`p${i}`);
      await service.settle(siteId);
    }
    expect(await service.start(alice, await target(), { prompt: 'one more' })).toEqual({
      ok: false,
      error: { code: 'rate_limited' },
    });
  });

  it('is off without a provider', async () => {
    const off = new AgentService({ ctx, provider: null, prompts, events });
    expect(off.configured).toBe(false);
    expect(await off.start(alice, await target(), { prompt: 'x' })).toEqual({
      ok: false,
      error: { code: 'not_configured' },
    });
  });

  it('recovers runs interrupted by a restart', async () => {
    await database.db.insert(schema.aiRuns).values({
      siteId,
      userId: alice.id,
      kind: 'prompt',
      prompt: 'x',
      provider: 'fake',
      model: 'm',
    });
    await writeFile(path.join(dir, 'half-written.html'), 'x');
    expect(await service.recover()).toBe(1);
    expect(existsSync(path.join(dir, 'half-written.html'))).toBe(false);
    const [run] = await database.db
      .select()
      .from(schema.aiRuns)
      .where(eq(schema.aiRuns.siteId, siteId));
    expect(run).toMatchObject({ status: 'failed', error: 'interrupted by a restart' });
    expect((await service.start(alice, await target(), { prompt: 'x' })).ok).toBe(true);
    await service.settle(siteId);
  });

  it('attaches approved images to a prompt and lets the AI view them', async () => {
    const [img] = await database.db
      .insert(schema.media)
      .values({
        siteId,
        uploadedBy: alice.id,
        name: 'cat.jpg',
        format: 'jpeg',
        bytes: 10,
        status: 'approved',
        width: 640,
        height: 480,
        alt: 'A cat',
        variants: [{ file: 'w640.webp', width: 640, format: 'webp', bytes: 8 }],
      })
      .returning();
    const [held] = await database.db
      .insert(schema.media)
      .values({
        siteId,
        uploadedBy: alice.id,
        name: 'x.jpg',
        format: 'jpeg',
        bytes: 1,
        status: 'held',
      })
      .returning();
    const variants = mediaVariantDir(dataDir, siteId, img!.id);
    await mkdir(variants, { recursive: true });
    await writeFile(path.join(variants, 'w640.webp'), 'RIFFwebp');

    let prompt = '';
    script = (p) => {
      prompt = p;
      return [
        { toolCalls: [{ name: 'view_media', input: { id: img!.id } }] },
        { toolCalls: [{ name: 'view_media', input: { id: held!.id } }] },
        { text: 'Nice cat.' },
      ];
    };
    const r = await service.start(alice, await target(), {
      prompt: 'Use this on the home page',
      media: [img!.id],
    });
    expect(r.ok).toBe(true);
    await service.settle(siteId);
    expect(prompt).toContain(`- ${img!.id} (cat.jpg, 640x480, alt: "A cat")`);
    const [viewed, refused] = provider.results();
    expect(viewed!.content).toContainEqual({
      type: 'image',
      mediaType: 'image/webp',
      data: Buffer.from('RIFFwebp').toString('base64'),
    });
    // Held (unmoderated) images are invisible to the AI (MED-3).
    expect(refused!.isError).toBe(true);
    const userMsg = (await service.chat(siteId)).find((m) => m.role === 'user');
    expect(userMsg!.content).toBe('Use this on the home page');
    expect(userMsg!.meta).toEqual({ attachments: [{ id: img!.id, name: 'cat.jpg' }] });

    for (const media of [
      [held!.id],
      ['not-an-id'],
      Array(7)
        .fill(img!.id)
        .map((_, i) => `${i}`),
    ]) {
      const bad = await service.start(alice, await target(), { prompt: 'x', media });
      expect(bad).toEqual({ ok: false, error: { code: 'invalid_media' } });
    }
  });
});
