import type { Config } from '@kotoba/core';
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from './anthropic.js';
import { OpenAIProvider } from './openai.js';
import type { AgentProvider } from './provider.js';
import { AnthropicModerator, OpenAIModerator, type ImageModerator } from './moderation.js';

/**
 * The provider from `.env` (REQUIREMENT.md AI-1), or a reason why there is none.
 * Without AI_API_KEY the AI features stay off.
 */
export function createProvider(
  config: Config,
): { provider: AgentProvider } | { provider: null; reason: string } {
  if (!config.AI_API_KEY) return { provider: null, reason: 'AI_API_KEY is not set' };
  const timeoutMs = config.AI_RUN_TIMEOUT_SECONDS * 1000;
  if (config.AI_PROVIDER === 'openai') {
    if (!config.AI_MODEL)
      return { provider: null, reason: 'AI_MODEL must be set for AI_PROVIDER=openai' };
    return {
      provider: new OpenAIProvider({ apiKey: config.AI_API_KEY, timeoutMs }, config.AI_MODEL),
    };
  }
  return {
    provider: new AnthropicProvider(
      { apiKey: config.AI_API_KEY, timeoutMs },
      config.AI_MODEL ?? DEFAULT_ANTHROPIC_MODEL,
      config.AI_EFFORT,
    ),
  };
}

/**
 * The image moderator (MOD-4): AI_VISION_MODEL, else AI_MODEL, on the configured
 * provider. Null without an API key: uploads are then held for manual review.
 */
export function createModerator(
  config: Config,
  systemPrompt: string,
): { moderator: ImageModerator } | { moderator: null; reason: string } {
  if (!config.AI_API_KEY) return { moderator: null, reason: 'AI_API_KEY is not set' };
  const model = config.AI_VISION_MODEL ?? config.AI_MODEL;
  const opts = { apiKey: config.AI_API_KEY, timeoutMs: 120_000 };
  if (config.AI_PROVIDER === 'openai') {
    if (!model)
      return { moderator: null, reason: 'AI_VISION_MODEL or AI_MODEL must be set for openai' };
    return { moderator: new OpenAIModerator(opts, model, systemPrompt) };
  }
  return {
    moderator: new AnthropicModerator(opts, model ?? DEFAULT_ANTHROPIC_MODEL, systemPrompt),
  };
}
