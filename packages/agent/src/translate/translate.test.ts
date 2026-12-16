import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDeepL, deeplBaseUrl, TranslatorError, type Translator } from './deepl.js';
import { applyStructure, countCharacters, relocate, translateDocument } from './page.js';
import { changeLanguages, estimateTranslation, mainPages } from './site.js';
import { tokenize, serialize } from './html.js';

/** Marks every text node and plain text with the target language. */
function fakeTranslator(log: { texts: string[]; html: boolean }[] = []): Translator {
  return {
    name: 'fake',
    supports: (c) => c !== 'rm',
    async translate(texts, o) {
      log.push({ texts, html: o.html });
      const out = texts.map((t) =>
        o.html ? t.replace(/>([^<]*\p{L}[^<]*)</gu, `>[${o.target}]$1<`) : `[${o.target}] ${t}`,
      );
      return { texts: out, characters: texts.join('').length };
    },
    async usage() {
      return null;
    },
  };
}

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>About us</title>
    <meta name="description" content="Who we are &amp; what we do" />
    <link rel="stylesheet" href="assets/site.css" />
    <style>.hero { background: url(img/bg.jpg); }</style>
  </head>
  <body>
    <header class="site-header">
      <div class="container">
        <a class="logo" href="index.html">Acme</a>
        <nav aria-label="Main"><a href="about.html">About</a> <a href="/posts/">Posts</a></nav>
      </div>
    </header>
    <main>
      <h1>Hello <b>world</b></h1>
      <img src="media/team.jpg" alt="Our team" srcset="media/team.jpg 1x, media/team@2x.jpg 2x" />
      <p>Run <code>npm install</code> first.</p>
      <script>console.log("hi <b>")</script>
      <input type="submit" value="Send" />
      <a href="https://example.com/x">Out</a> <a href="#top">Top</a> <a href="feed.xml">Feed</a>
    </main>
  </body>
</html>
`;

describe('html tokenizer', () => {
  it('writes an untouched document back byte for byte', () => {
    expect(serialize(tokenize(PAGE))).toBe(PAGE);
    const odd = `<p class='a "b"' data-x=1 hidden>a < b <!-- c --> <br/></p><x`;
    expect(serialize(tokenize(odd))).toBe(odd);
  });
});

describe('translateDocument', () => {
  it('translates text, title, meta and readable attributes but not code', async () => {
    const log: { texts: string[]; html: boolean }[] = [];
    const t = fakeTranslator(log);
    const out = await translateDocument(PAGE, async (texts, html) => {
      const r = await t.translate(texts, { source: 'en', target: 'de', html });
      return r.texts;
    });
    expect(out).toContain('<title>[de] About us</title>');
    expect(out).toContain('content="[de] Who we are &amp; what we do"');
    expect(out).toContain('alt="[de] Our team"');
    expect(out).toContain('value="[de] Send"');
    expect(out).toContain('>[de]Hello <b>[de]world</b>');
    expect(out).toContain('<code>npm install</code>');
    expect(out).toContain('<script>console.log("hi <b>")</script>');
    expect(out).not.toContain('data-kt');
    // Code and scripts were never sent.
    const sent = log.map((l) => l.texts.join('\n')).join('\n');
    expect(sent).not.toContain('npm install');
    expect(sent).not.toContain('console.log');
    const counted = await countCharacters(PAGE);
    expect(counted).toBeGreaterThan(100);
    expect(counted).toBeLessThan(PAGE.length / 2);
  });

  it('gives short texts context: what they are and what the page says', async () => {
    const contexts = new Map<string, string>();
    await translateDocument(PAGE, async (texts, html, context) => {
      if (!html) for (const t of texts) contexts.set(t, context ?? '');
      return texts;
    });
    expect(contexts.get('Main')).toMatch(/^Accessible name .* of a navigation menu/);
    expect(contexts.get('Main')).toContain('The page reads: Acme About Posts Hello world');
    expect(contexts.get('Our team')).toMatch(/^Text alternative/);
    // The main navigation has a fixed name per language.
    const out = await translateDocument(PAGE, async (texts) => texts, {
      source: 'en',
      target: 'de',
    });
    expect(out).toContain('<nav aria-label="Hauptnavigation">');
    expect(contexts.get('About us')).toMatch(/^Title or description/);
  });

  it('fails when the translation drops a protected part', async () => {
    await expect(
      translateDocument(PAGE, async (texts, html) =>
        html ? texts.map((t) => t.replace(/<kt-k[^>]*><\/kt-k>/g, '')) : texts,
      ),
    ).rejects.toThrow(/lost parts/);
  });
});

describe('relocate', () => {
  const pages = new Set(['index.html', 'about.html', 'posts/index.html', 'posts/a.html']);

  it('keeps page links inside the language and points shared files back', () => {
    const out = relocate(PAGE, { page: 'about.html', lang: 'de', pages });
    expect(out).toContain('<html lang="de">');
    expect(out).toContain('href="../assets/site.css"');
    expect(out).toContain('url(../img/bg.jpg)');
    expect(out).toContain('href="index.html"');
    expect(out).toContain('href="about.html"');
    expect(out).toContain('href="/de/posts/"');
    expect(out).toContain('src="../media/team.jpg"');
    expect(out).toContain('srcset="../media/team.jpg 1x, ../media/team@2x.jpg 2x"');
    expect(out).toContain('href="https://example.com/x"');
    expect(out).toContain('href="#top"');
    expect(out).toContain('href="../feed.xml"');
  });

  it('resolves links from pages in subfolders', () => {
    const html = '<a href="../about.html">A</a><a href="a.html">B</a><img src="../media/x.png">';
    const out = relocate(html, { page: 'posts/a.html', lang: 'fr', pages });
    expect(out).toBe(
      '<a href="../about.html">A</a><a href="a.html">B</a><img src="../../media/x.png">',
    );
  });
});

describe('applyStructure', () => {
  it('adds the switcher in the header wrapper and hreflang links in the head', () => {
    const out = applyStructure(PAGE, { page: 'about.html', lang: 'de', main: 'en', extra: ['de'] });
    expect(out).toContain('<html lang="de">');
    expect(out).toContain('<link rel="alternate" hreflang="en" href="../about.html">');
    expect(out).toContain('<link rel="alternate" hreflang="de" href="about.html">');
    expect(out).toContain('hreflang="x-default" href="../about.html"');
    expect(out).toContain('href="../assets/languages.css" data-kotoba="languages"');
    expect(out).toMatch(
      /<nav class="kotoba-languages" data-kotoba="languages" aria-label="Sprache"><ul><li><a href="..\/about.html" lang="en" hreflang="en" title="English">EN<\/a><\/li><li><a href="about.html" lang="de" hreflang="de" title="Deutsch" aria-current="true">DE<\/a><\/li><\/ul><\/nav>\s*<\/div>\s*<\/header>/,
    );
    // Applying again replaces instead of adding a second switcher.
    const again = applyStructure(out, {
      page: 'about.html',
      lang: 'de',
      main: 'en',
      extra: ['de'],
    });
    expect(again).toBe(out);
    // No further languages: everything is taken out again.
    const none = applyStructure(out, { page: 'about.html', lang: 'en', main: 'en', extra: [] });
    expect(none).not.toContain('kotoba-languages');
    expect(none).not.toContain('hreflang');
  });

  it('replaces a switcher the AI built before', () => {
    const html = `<html lang="en"><head><link rel="alternate" hreflang="de" href="de/index.html"></head><body><header><a href="index.html">Home</a><div class="lang-switch" aria-label="Language"><ul><li><a href="index.html" hreflang="en">EN</a></li><li><a href="de/index.html" hreflang="de">DE</a></li></ul></div></header></body></html>`;
    const out = applyStructure(html, {
      page: 'index.html',
      lang: 'en',
      main: 'en',
      extra: ['de', 'fr'],
    });
    expect(out).not.toContain('lang-switch');
    expect(out).toContain('<a href="index.html">Home</a><nav class="kotoba-languages"');
    expect(out).toContain('href="fr/index.html" lang="fr"');
    expect(out.match(/hreflang="de"/g)).toHaveLength(2);
  });
});

describe('changeLanguages', () => {
  let root: string;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function site() {
    root = await mkdtemp(path.join(tmpdir(), 'kotoba-translate-'));
    await mkdir(path.join(root, 'assets'));
    await mkdir(path.join(root, 'posts'));
    await mkdir(path.join(root, 'fr'));
    await writeFile(path.join(root, 'index.html'), PAGE.replace('About us', 'Home'));
    await writeFile(path.join(root, 'about.html'), PAGE);
    await writeFile(path.join(root, 'posts/a.html'), '<html><body><p>Post</p></body></html>');
    await writeFile(path.join(root, 'assets/site.css'), 'body{}');
    await writeFile(path.join(root, 'fr/index.html'), '<p>Bonjour</p>');
    return root;
  }
  const limits = { maxFileBytes: 1_000_000, maxSiteBytes: 10_000_000, maxFiles: 100 };

  it('translates added languages, removes others and links all versions', async () => {
    await site();
    expect(await mainPages(root)).toEqual(['about.html', 'index.html', 'posts/a.html']);
    expect((await estimateTranslation(root)).pages).toBe(3);
    const activities: { tool: string; path?: string; ok: boolean }[] = [];
    const r = await changeLanguages({
      root,
      main: 'en',
      added: ['de'],
      removed: ['fr'],
      extra: ['de'],
      translator: fakeTranslator(),
      limits,
      signal: new AbortController().signal,
      onActivity: (a) => activities.push(a),
    });
    expect(r.characters).toBeGreaterThan(0);
    expect(r.text).toContain('Translated 3 pages into German with DeepL');
    expect(r.text).toContain('Removed French');
    await expect(stat(path.join(root, 'fr'))).rejects.toThrow();
    const de = await readFile(path.join(root, 'de/about.html'), 'utf8');
    expect(de).toContain('<title>[de] About us</title>');
    expect(de).toContain('href="../assets/site.css"');
    expect(de).toContain('aria-current="true">DE</a>');
    const post = await readFile(path.join(root, 'de/posts/a.html'), 'utf8');
    expect(post).toContain('[de]Post');
    expect(post).toContain('href="../../assets/languages.css"');
    const main = await readFile(path.join(root, 'index.html'), 'utf8');
    expect(main).toContain('<title>Home</title>');
    expect(main).toContain('href="de/index.html" lang="de"');
    expect(await readFile(path.join(root, 'assets/languages.css'), 'utf8')).toContain(
      '.kotoba-languages',
    );
    expect(activities.filter((a) => a.tool === 'translate_page')).toHaveLength(3);
  });

  it('stops on a service error and keeps a copy of a page that is too large', async () => {
    await site();
    const failing: Translator = {
      ...fakeTranslator(),
      async translate() {
        throw new TranslatorError('quota', 'The DeepL character quota is used up.');
      },
    };
    const base = {
      root,
      main: 'en',
      added: ['de'],
      removed: [],
      extra: ['de'],
      limits,
      signal: new AbortController().signal,
      onActivity: () => {},
    };
    await expect(changeLanguages({ ...base, translator: failing })).rejects.toThrow(/quota/);
    await expect(stat(path.join(root, 'de'))).rejects.toThrow();

    const big = fakeTranslator();
    const partly: Translator = {
      ...big,
      async translate(texts, o) {
        if (texts.some((t) => t.includes('Post'))) throw new TranslatorError('too_large', 'big');
        return big.translate(texts, o);
      },
    };
    const r = await changeLanguages({ ...base, translator: partly });
    expect(r.text).toContain('de/posts/a.html');
    expect(await readFile(path.join(root, 'de/posts/a.html'), 'utf8')).toContain('<p>Post</p>');
  });
});

describe('DeepL client', () => {
  it('picks the endpoint from the key and sends batches', async () => {
    expect(deeplBaseUrl('abc:fx')).toBe('https://api-free.deepl.com');
    expect(deeplBaseUrl('abc')).toBe('https://api.deepl.com');
    const calls: { url: string; auth: string; body: Record<string, unknown> }[] = [];
    const fetchStub = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { text: string[] };
      calls.push({
        url,
        auth: (init.headers as Record<string, string>).Authorization!,
        body,
      });
      return new Response(
        JSON.stringify({
          translations: body.text.map((t) => ({ text: `de:${t}`, billed_characters: t.length })),
        }),
      );
    }) as unknown as typeof fetch;
    const deepl = createDeepL({ apiKey: 'k:fx', fetch: fetchStub });
    const texts = Array.from({ length: 60 }, (_, i) => `t${i}`);
    const r = await deepl.translate(texts, { source: 'de', target: 'en', html: true });
    expect(r.texts[59]).toBe('de:t59');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://api-free.deepl.com/v2/translate');
    expect(calls[0]!.auth).toBe('DeepL-Auth-Key k:fx');
    expect(calls[0]!.body).toMatchObject({
      source_lang: 'DE',
      target_lang: 'EN-GB',
      tag_handling: 'html',
    });
    expect(deepl.supports('rm')).toBe(false);
  });

  it('retries when busy and reports quota and key errors', async () => {
    let n = 0;
    const statuses = [429, 200];
    const fetchStub = (async () => {
      const status = statuses[n++] ?? 456;
      return status === 200
        ? new Response(JSON.stringify({ translations: [{ text: 'ok' }] }))
        : new Response('', { status });
    }) as unknown as typeof fetch;
    const deepl = createDeepL({ apiKey: 'k', fetch: fetchStub, sleep: async () => {} });
    expect(
      (await deepl.translate(['x'], { source: 'en', target: 'de', html: false })).texts,
    ).toEqual(['ok']);
    await expect(
      deepl.translate(['x'], { source: 'en', target: 'de', html: false }),
    ).rejects.toMatchObject({ kind: 'quota' });
    const denied = createDeepL({
      apiKey: 'k',
      fetch: (async () => new Response('', { status: 403 })) as unknown as typeof fetch,
    });
    await expect(
      denied.translate(['x'], { source: 'en', target: 'de', html: false }),
    ).rejects.toMatchObject({ kind: 'auth' });
    expect(await denied.usage()).toBeNull();
  });
});
