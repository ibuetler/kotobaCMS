/**
 * DeepL API client (https://developers.deepl.com/docs/api-reference/translate).
 * Free keys end in `:fx` and use the free endpoint.
 */

export interface TranslateOptions {
  /** Site language codes (`en`, `de`…). */
  source: string;
  target: string;
  /** The texts are HTML fragments. */
  html: boolean;
  /** Describes the texts for DeepL (not translated, not billed). */
  context?: string;
  signal?: AbortSignal;
}

export interface Translator {
  readonly name: string;
  /** Whether a site language can be translated from and into. */
  supports(code: string): boolean;
  translate(
    texts: string[],
    opts: TranslateOptions,
  ): Promise<{ texts: string[]; characters: number }>;
  /** Characters used and included in the current billing period, if known. */
  usage(signal?: AbortSignal): Promise<{ used: number; limit: number } | null>;
}

export type TranslatorErrorKind = 'auth' | 'quota' | 'too_large' | 'unavailable' | 'invalid';

export class TranslatorError extends Error {
  override name = 'TranslatorError';
  constructor(
    readonly kind: TranslatorErrorKind,
    message: string,
  ) {
    super(message);
  }
}

/** Target codes DeepL wants where a plain upper-case code is deprecated. */
const TARGET: Record<string, string> = { en: 'EN-GB', pt: 'PT-PT' };
/** Site languages DeepL translates (not Rumantsch). */
export const DEEPL_LANGUAGES = ['en', 'de', 'fr', 'it', 'es', 'pt', 'nl', 'pl', 'sv', 'ja'];

/** DeepL limits: 50 texts and 128 KiB per request; keep a margin. */
const MAX_TEXTS = 50;
export const DEEPL_MAX_REQUEST_BYTES = 100_000;
const RETRIES = 3;

export function deeplBaseUrl(apiKey: string): string {
  return apiKey.trim().endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
}

export function createDeepL(opts: {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Waits between retries (tests pass a no-op). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Translator {
  const doFetch = opts.fetch ?? fetch;
  const base = (opts.baseUrl ?? deeplBaseUrl(opts.apiKey)).replace(/\/$/, '');
  const sleep = opts.sleep ?? wait;
  const headers = {
    Authorization: `DeepL-Auth-Key ${opts.apiKey.trim()}`,
    'Content-Type': 'application/json',
  };

  async function call(pathname: string, init: RequestInit, signal?: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await doFetch(`${base}${pathname}`, { ...init, headers, signal });
      } catch (err) {
        if (signal?.aborted) throw err;
        if (attempt >= RETRIES)
          throw new TranslatorError('unavailable', 'DeepL could not be reached.');
        await sleep(1000 * 2 ** attempt, signal);
        continue;
      }
      if (res.ok) return (await res.json()) as unknown;
      if (res.status === 403 || res.status === 401)
        throw new TranslatorError('auth', 'DeepL rejected the API key.');
      if (res.status === 456)
        throw new TranslatorError('quota', 'The DeepL character quota is used up.');
      if (res.status === 413) throw new TranslatorError('too_large', 'The page is too large.');
      if ((res.status === 429 || res.status >= 500) && attempt < RETRIES) {
        await sleep(1000 * 2 ** attempt, signal);
        continue;
      }
      if (res.status === 429 || res.status >= 500)
        throw new TranslatorError('unavailable', `DeepL is not available (${res.status}).`);
      throw new TranslatorError('invalid', `DeepL refused the request (${res.status}).`);
    }
  }

  return {
    name: 'deepl',
    supports: (code) => DEEPL_LANGUAGES.includes(code),
    async translate(texts, o) {
      const out: string[] = [];
      let characters = 0;
      for (const batch of batches(texts)) {
        const body = {
          text: batch,
          source_lang: o.source.toUpperCase(),
          target_lang: TARGET[o.target] ?? o.target.toUpperCase(),
          show_billed_characters: true,
          ...(o.context ? { context: o.context } : {}),
          ...(o.html ? { tag_handling: 'html' } : {}),
        };
        const data = (await call(
          '/v2/translate',
          { method: 'POST', body: JSON.stringify(body) },
          o.signal,
        )) as { translations?: { text?: unknown; billed_characters?: unknown }[] };
        const list = data.translations ?? [];
        if (list.length !== batch.length)
          throw new TranslatorError('invalid', 'DeepL returned an unexpected answer.');
        batch.forEach((text, i) => {
          const tr = list[i]!;
          out.push(typeof tr.text === 'string' ? tr.text : '');
          characters +=
            typeof tr.billed_characters === 'number' ? tr.billed_characters : text.length;
        });
      }
      return { texts: out, characters };
    },
    async usage(signal) {
      try {
        const data = (await call('/v2/usage', { method: 'GET' }, signal)) as {
          character_count?: unknown;
          character_limit?: unknown;
        };
        return typeof data.character_count === 'number' && typeof data.character_limit === 'number'
          ? { used: data.character_count, limit: data.character_limit }
          : null;
      } catch {
        return null;
      }
    },
  };
}

/** Groups texts so that no request exceeds DeepL's limits. */
function* batches(texts: string[]): Generator<string[]> {
  let batch: string[] = [];
  let bytes = 0;
  for (const text of texts) {
    const size = Buffer.byteLength(text);
    if (batch.length && (batch.length >= MAX_TEXTS || bytes + size > DEEPL_MAX_REQUEST_BYTES)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(text);
    bytes += size;
  }
  if (batch.length) yield batch;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });
}
