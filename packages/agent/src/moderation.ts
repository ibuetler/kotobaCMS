import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { z } from 'zod';
import { mapAnthropicError } from './anthropic.js';
import { mapOpenAIError } from './openai.js';
import { ProviderError, type Usage } from './provider.js';

/** Categories the moderation model may report (REQUIREMENT.md MOD-4). */
export const MODERATION_CATEGORIES = [
  'sexual',
  'nudity',
  'minors',
  'violence',
  'gore',
  'hate_symbols',
  'self_harm',
  'illegal',
  'other',
] as const;

export const moderationSchema = z.object({
  verdict: z.enum(['allow', 'reject', 'uncertain']),
  categories: z.array(z.enum(MODERATION_CATEGORIES)).max(MODERATION_CATEGORIES.length),
  reason: z.string().max(500),
  alt: z.string().max(300),
});
export type ModerationVerdict = z.infer<typeof moderationSchema>;

/** JSON Schema for structured output (strict: every property required, no extras). */
export const MODERATION_JSON_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['allow', 'reject', 'uncertain'] },
    categories: { type: 'array', items: { type: 'string', enum: [...MODERATION_CATEGORIES] } },
    reason: { type: 'string', description: 'One short sentence for the site owner.' },
    alt: { type: 'string', description: 'Alt text in the content language; "" if rejected.' },
  },
  required: ['verdict', 'categories', 'reason', 'alt'],
  additionalProperties: false,
} as const;

export interface ModerationInput {
  /** A downscaled rendition (≤ 1568 px), never the original upload. */
  image: Buffer;
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp';
  /** Language for the alt text, e.g. "de". */
  contentLanguage: string;
}

export interface ModerationResult extends ModerationVerdict {
  usage: Usage;
  model: string;
  /** True when the provider declined to classify (treated as uncertain). */
  declined: boolean;
}

/** Classifies an image and suggests an alt text in one call (MOD-4, MED-4). */
export interface ImageModerator {
  readonly name: string;
  readonly model: string;
  moderate(input: ModerationInput, signal?: AbortSignal): Promise<ModerationResult>;
}

const DECLINED: ModerationVerdict = {
  verdict: 'uncertain',
  categories: [],
  reason: 'The automatic check could not classify this image.',
  alt: '',
};

function userText(lang: string) {
  return `Classify this uploaded image. Write the alt text in the language "${lang}".`;
}

function parseVerdict(text: string): ModerationVerdict {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ProviderError('unknown', 'moderation answer was not valid JSON', { cause: err });
  }
  const parsed = moderationSchema.safeParse(raw);
  if (!parsed.success)
    throw new ProviderError('unknown', 'moderation answer did not match the schema');
  return parsed.data;
}

const FALLBACK_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
]);

export class AnthropicModerator implements ImageModerator {
  readonly name = 'anthropic';
  private readonly client: Anthropic;

  constructor(
    opts: { apiKey?: string; timeoutMs?: number },
    readonly model: string,
    private readonly system: string,
  ) {
    this.client = new Anthropic({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      timeout: opts.timeoutMs ?? 120_000,
    });
  }

  async moderate(input: ModerationInput, signal?: AbortSignal): Promise<ModerationResult> {
    let message: Anthropic.Beta.BetaMessage;
    try {
      message = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: 4000,
          system: this.system,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: input.mediaType,
                    data: input.image.toString('base64'),
                  },
                },
                { type: 'text', text: userText(input.contentLanguage) },
              ],
            },
          ],
          thinking: { type: 'adaptive' },
          output_config: {
            effort: 'medium',
            format: { type: 'json_schema', schema: { ...MODERATION_JSON_SCHEMA } },
          },
          ...(FALLBACK_MODELS.has(this.model)
            ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
            : {}),
        },
        { signal },
      );
    } catch (err) {
      throw mapAnthropicError(err);
    }
    const usage = {
      inputTokens:
        message.usage.input_tokens +
        (message.usage.cache_creation_input_tokens ?? 0) +
        (message.usage.cache_read_input_tokens ?? 0),
      outputTokens: message.usage.output_tokens,
    };
    if (message.stop_reason === 'refusal')
      return { ...DECLINED, usage, model: message.model, declined: true };
    if (message.stop_reason === 'max_tokens')
      throw new ProviderError('unknown', 'moderation answer was cut off');
    const text = message.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return { ...parseVerdict(text), usage, model: message.model, declined: false };
  }
}

export class OpenAIModerator implements ImageModerator {
  readonly name = 'openai';
  private readonly client: OpenAI;

  constructor(
    opts: { apiKey?: string; timeoutMs?: number },
    readonly model: string,
    private readonly system: string,
  ) {
    this.client = new OpenAI({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      timeout: opts.timeoutMs ?? 120_000,
    });
  }

  async moderate(input: ModerationInput, signal?: AbortSignal): Promise<ModerationResult> {
    let res: OpenAI.Chat.ChatCompletion;
    try {
      res = await this.client.chat.completions.create(
        {
          model: this.model,
          max_completion_tokens: 4000,
          messages: [
            { role: 'system', content: this.system },
            {
              role: 'user',
              content: [
                {
                  type: 'image_url',
                  image_url: {
                    url: `data:${input.mediaType};base64,${input.image.toString('base64')}`,
                  },
                },
                { type: 'text', text: userText(input.contentLanguage) },
              ],
            },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'image_moderation',
              strict: true,
              schema: { ...MODERATION_JSON_SCHEMA },
            },
          },
        },
        { signal },
      );
    } catch (err) {
      throw mapOpenAIError(err);
    }
    const usage = {
      inputTokens: res.usage?.prompt_tokens ?? 0,
      outputTokens: res.usage?.completion_tokens ?? 0,
    };
    const choice = res.choices[0];
    if (!choice || choice.finish_reason === 'content_filter' || choice.message.refusal)
      return { ...DECLINED, usage, model: res.model, declined: true };
    if (choice.finish_reason === 'length')
      throw new ProviderError('unknown', 'moderation answer was cut off');
    return {
      ...parseVerdict(choice.message.content ?? ''),
      usage,
      model: res.model,
      declined: false,
    };
  }
}

/** Test double: answers with whatever `decide` returns. */
export class FakeModerator implements ImageModerator {
  readonly name = 'fake';
  readonly model = 'fake-vision';
  readonly calls: ModerationInput[] = [];
  constructor(
    private readonly decide: (input: ModerationInput) => ModerationVerdict | Error = () => ({
      verdict: 'allow',
      categories: [],
      reason: 'ok',
      alt: 'A test image',
    }),
  ) {}
  async moderate(input: ModerationInput): Promise<ModerationResult> {
    this.calls.push(input);
    const out = this.decide(input);
    if (out instanceof Error) throw out;
    return {
      ...out,
      usage: { inputTokens: 1000, outputTokens: 50 },
      model: this.model,
      declined: false,
    };
  }
}
