import OpenAI from 'openai';
import type {
  AgentConversation,
  AgentProvider,
  StopKind,
  ToolSpec,
  TurnInput,
  TurnOptions,
  TurnResult,
} from './provider.js';
import { ProviderError, toolResultText } from './provider.js';

const MAX_OUTPUT_TOKENS = 32_000;

export function mapOpenAIError(err: unknown): ProviderError {
  if (err instanceof OpenAI.APIUserAbortError)
    return new ProviderError('aborted', 'aborted', { cause: err });
  if (err instanceof OpenAI.AuthenticationError || err instanceof OpenAI.PermissionDeniedError)
    return new ProviderError('auth', 'The AI provider rejected the API key.', { cause: err });
  if (err instanceof OpenAI.RateLimitError)
    return new ProviderError('rate_limited', 'The AI provider is rate limiting requests.', {
      cause: err,
    });
  if (err instanceof OpenAI.BadRequestError)
    return new ProviderError('bad_request', err.message, { cause: err });
  if (err instanceof OpenAI.InternalServerError)
    return new ProviderError('overloaded', 'The AI provider is overloaded.', { cause: err });
  if (err instanceof OpenAI.APIConnectionError)
    return new ProviderError('unavailable', 'The AI provider could not be reached.', {
      cause: err,
    });
  if (err instanceof OpenAI.APIError)
    return new ProviderError('unknown', err.message, { cause: err });
  return new ProviderError('unknown', err instanceof Error ? err.message : String(err), {
    cause: err,
  });
}

function mapStop(reason: string | null | undefined): StopKind {
  switch (reason) {
    case 'stop':
      return 'end';
    case 'tool_calls':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    default:
      return 'other';
  }
}

class OpenAIConversation implements AgentConversation {
  private readonly messages: OpenAI.Chat.ChatCompletionMessageParam[];

  constructor(
    private readonly client: OpenAI,
    private readonly model: string,
    private readonly tools: OpenAI.Chat.ChatCompletionTool[],
    system: string[],
    history: { role: 'user' | 'assistant'; text: string }[],
  ) {
    this.messages = [
      { role: 'system', content: system.join('\n\n') },
      ...history.map((m) => ({ role: m.role, content: m.text })),
    ];
  }

  async next(input: TurnInput, opts: TurnOptions): Promise<TurnResult> {
    if ('userText' in input) this.messages.push({ role: 'user', content: input.userText });
    else {
      // Tool messages carry text only: images follow in one user message.
      const images: OpenAI.Chat.ChatCompletionContentPart[] = [];
      for (const r of input.toolResults) {
        const text = toolResultText(r.content);
        this.messages.push({
          role: 'tool',
          tool_call_id: r.id,
          content: r.isError ? `ERROR: ${text}` : text,
        });
        if (typeof r.content !== 'string')
          for (const b of r.content)
            if (b.type === 'image')
              images.push({
                type: 'image_url',
                image_url: { url: `data:${b.mediaType};base64,${b.data}` },
              });
      }
      if (images.length)
        this.messages.push({
          role: 'user',
          content: [{ type: 'text', text: 'Images returned by view_media:' }, ...images],
        });
    }

    try {
      const stream = await this.client.chat.completions.create(
        {
          model: this.model,
          messages: this.messages,
          tools: this.tools,
          max_completion_tokens: MAX_OUTPUT_TOKENS,
          stream: true,
          stream_options: { include_usage: true },
        },
        { signal: opts.signal },
      );
      let text = '';
      let finish: string | null | undefined;
      let model = this.model;
      const usage = { inputTokens: 0, outputTokens: 0 };
      const calls = new Map<number, { id: string; name: string; args: string }>();
      for await (const chunk of stream) {
        model = chunk.model || model;
        if (chunk.usage) {
          usage.inputTokens = chunk.usage.prompt_tokens;
          usage.outputTokens = chunk.usage.completion_tokens;
        }
        const choice = chunk.choices[0];
        if (!choice) continue;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta;
        if (delta?.content) {
          text += delta.content;
          opts.onText?.(delta.content);
        }
        for (const tc of delta?.tool_calls ?? []) {
          const cur = calls.get(tc.index) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(tc.index, cur);
        }
      }
      const ordered = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
      this.messages.push({
        role: 'assistant',
        content: text || null,
        ...(ordered.length
          ? {
              tool_calls: ordered.map((c) => ({
                id: c.id,
                type: 'function' as const,
                function: { name: c.name, arguments: c.args },
              })),
            }
          : {}),
      });
      return {
        stop: mapStop(finish),
        text,
        model,
        usage,
        toolCalls: ordered.map((c) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(c.args || '{}');
          } catch {
            parsed = { __invalid_json__: c.args };
          }
          return { id: c.id, name: c.name, input: parsed };
        }),
      };
    } catch (err) {
      if (opts.signal.aborted) throw new ProviderError('aborted', 'aborted', { cause: err });
      throw mapOpenAIError(err);
    }
  }
}

export class OpenAIProvider implements AgentProvider {
  readonly name = 'openai';
  private readonly client: OpenAI;

  constructor(
    opts: { apiKey?: string; timeoutMs?: number },
    readonly model: string,
  ) {
    this.client = new OpenAI({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      timeout: opts.timeoutMs ?? 10 * 60 * 1000,
    });
  }

  start(opts: {
    system: string[];
    history: { role: 'user' | 'assistant'; text: string }[];
    tools: ToolSpec[];
  }): AgentConversation {
    const tools: OpenAI.Chat.ChatCompletionTool[] = opts.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    return new OpenAIConversation(this.client, this.model, tools, opts.system, opts.history);
  }
}
