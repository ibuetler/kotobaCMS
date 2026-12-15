import type { Config } from '@kotoba/core';
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from './anthropic.js';
import { OpenAIProvider } from './openai.js';
import type { AgentProvider } from './provider.js';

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
