import Anthropic from '@anthropic-ai/sdk';
import type {
  AgentConversation,
  AgentProvider,
  StopKind,
  ToolSpec,
  TurnInput,
  TurnOptions,
  TurnResult,
} from './provider.js';
import { ProviderError } from './provider.js';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';
const MAX_OUTPUT_TOKENS = 32_000;
/** Models that accept server-side refusal fallbacks with `fallbacks: "default"`. */
const FALLBACK_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
]);

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

function mapStop(reason: Anthropic.Beta.BetaStopReason | null): StopKind {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

export function mapAnthropicError(err: unknown): ProviderError {
  if (err instanceof Anthropic.APIUserAbortError)
    return new ProviderError('aborted', 'aborted', { cause: err });
  if (
    err instanceof Anthropic.AuthenticationError ||
    err instanceof Anthropic.PermissionDeniedError
  )
    return new ProviderError('auth', 'The AI provider rejected the API key.', { cause: err });
  if (err instanceof Anthropic.RateLimitError)
    return new ProviderError('rate_limited', 'The AI provider is rate limiting requests.', {
      cause: err,
    });
  if (err instanceof Anthropic.BadRequestError)
    return new ProviderError('bad_request', err.message, { cause: err });
  if (err instanceof Anthropic.InternalServerError)
    return new ProviderError('overloaded', 'The AI provider is overloaded.', { cause: err });
  if (err instanceof Anthropic.APIConnectionError)
    return new ProviderError('unavailable', 'The AI provider could not be reached.', {
      cause: err,
    });
  if (err instanceof Anthropic.APIError)
    return new ProviderError('unknown', err.message, { cause: err });
  return new ProviderError('unknown', err instanceof Error ? err.message : String(err), {
    cause: err,
  });
}

class AnthropicConversation implements AgentConversation {
  private readonly messages: Anthropic.Beta.BetaMessageParam[];

  constructor(
    private readonly client: Anthropic,
    private readonly model: string,
    private readonly effort: Effort,
    private readonly system: Anthropic.Beta.BetaTextBlockParam[],
    private readonly tools: Anthropic.Beta.BetaTool[],
    history: { role: 'user' | 'assistant'; text: string }[],
  ) {
    this.messages = history.map((m) => ({ role: m.role, content: m.text }));
  }

  async next(input: TurnInput, opts: TurnOptions): Promise<TurnResult> {
    this.messages.push(
      'userText' in input
        ? { role: 'user', content: input.userText }
        : {
            role: 'user',
            // All results of one turn go back in a single user message.
            content: input.toolResults.map((r) => ({
              type: 'tool_result' as const,
              tool_use_id: r.id,
              // Images go inside the tool_result of the tool that produced them.
              content:
                typeof r.content === 'string'
                  ? r.content
                  : r.content.map((b) =>
                      b.type === 'text'
                        ? { type: 'text' as const, text: b.text }
                        : {
                            type: 'image' as const,
                            source: {
                              type: 'base64' as const,
                              media_type: b.mediaType,
                              data: b.data,
                            },
                          },
                    ),
              ...(r.isError ? { is_error: true } : {}),
            })),
          },
    );

    let jsonRetries = 0;
    for (;;) {
      const stream = this.client.beta.messages.stream(
        {
          model: this.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: this.system,
          tools: this.tools,
          messages: this.messages,
          thinking: { type: 'adaptive' },
          output_config: { effort: this.effort },
          // Caches the stable prefix (tools, system, earlier turns) across loop steps.
          cache_control: { type: 'ephemeral' },
          ...(FALLBACK_MODELS.has(this.model)
            ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
            : {}),
        },
        { signal: opts.signal },
      );
      if (opts.onText) stream.on('text', (delta) => opts.onText!(delta));

      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await stream.finalMessage();
      } catch (err) {
        if (opts.signal.aborted) throw new ProviderError('aborted', 'aborted', { cause: err });
        // With eager input streaming, an unparseable tool input (or a dropped
        // connection) rejects without an APIError: re-issue the same turn.
        if (!(err instanceof Anthropic.APIError) && jsonRetries++ < 2) continue;
        throw mapAnthropicError(err);
      }

      // Append the response unchanged (thinking, fallback and tool_use blocks
      // included); the transcript is append-only.
      this.messages.push({ role: 'assistant', content: message.content });
      const text = message.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');
      const toolCalls = message.content
        .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
        .map((b) => ({ id: b.id, name: b.name, input: b.input }));
      const usage = message.usage;
      return {
        stop: mapStop(message.stop_reason),
        text,
        toolCalls,
        model: message.model,
        usage: {
          inputTokens:
            usage.input_tokens +
            (usage.cache_creation_input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0),
          outputTokens: usage.output_tokens,
        },
      };
    }
  }
}

export class AnthropicProvider implements AgentProvider {
  readonly name = 'anthropic';
  private readonly client: Anthropic;

  constructor(
    opts: { apiKey?: string; timeoutMs?: number },
    readonly model: string = DEFAULT_ANTHROPIC_MODEL,
    private readonly effort: Effort = 'high',
  ) {
    // Without an explicit key the SDK resolves credentials from the environment.
    this.client = new Anthropic({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      timeout: opts.timeoutMs ?? 10 * 60 * 1000,
    });
  }

  start(opts: {
    system: string[];
    history: { role: 'user' | 'assistant'; text: string }[];
    tools: ToolSpec[];
  }): AgentConversation {
    const tools: Anthropic.Beta.BetaTool[] = opts.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
      // Large file contents stream as generated; inputs are validated by our tools.
      eager_input_streaming: true,
    }));
    const system = opts.system.map((text) => ({ type: 'text' as const, text }));
    return new AnthropicConversation(
      this.client,
      this.model,
      this.effort,
      system,
      tools,
      opts.history,
    );
  }
}
