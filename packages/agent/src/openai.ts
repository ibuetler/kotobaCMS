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

type Responses = OpenAI.Responses.Response;
type InputItem = OpenAI.Responses.ResponseInputItem;

/** Output items that go back into the next request's input, as the Responses API expects. */
const REPLAYED_ITEMS = new Set(['message', 'reasoning', 'function_call']);

function mapStop(res: Responses, hasToolCalls: boolean): StopKind {
  if (res.status === 'incomplete') {
    switch (res.incomplete_details?.reason) {
      case 'max_output_tokens':
        return 'max_tokens';
      case 'content_filter':
        return 'refusal';
      default:
        return 'other';
    }
  }
  if (res.status !== 'completed') return 'other';
  if (hasToolCalls) return 'tool_use';
  const refused = res.output.some(
    (item) => item.type === 'message' && item.content.some((c) => c.type === 'refusal'),
  );
  return refused ? 'refusal' : 'end';
}

/**
 * One agent conversation on the Responses API. Chat Completions rejects function
 * tools on reasoning models, so the agent uses /v1/responses. Nothing is stored at
 * OpenAI (store: false): the full item list, encrypted reasoning included, is sent
 * again with every turn.
 */
export class OpenAIConversation implements AgentConversation {
  private readonly input: InputItem[];
  private readonly instructions: string;

  constructor(
    private readonly client: Pick<OpenAI, 'responses'>,
    private readonly model: string,
    private readonly tools: OpenAI.Responses.FunctionTool[],
    system: string[],
    history: { role: 'user' | 'assistant'; text: string }[],
  ) {
    this.instructions = system.join('\n\n');
    this.input = history.map((m) => ({ type: 'message', role: m.role, content: m.text }));
  }

  async next(input: TurnInput, opts: TurnOptions): Promise<TurnResult> {
    if ('userText' in input)
      this.input.push({ type: 'message', role: 'user', content: input.userText });
    else {
      // Tool outputs carry text only: images follow in one user message.
      const images: OpenAI.Responses.ResponseInputImage[] = [];
      for (const r of input.toolResults) {
        const text = toolResultText(r.content);
        this.input.push({
          type: 'function_call_output',
          call_id: r.id,
          output: r.isError ? `ERROR: ${text}` : text,
        });
        if (typeof r.content !== 'string')
          for (const b of r.content)
            if (b.type === 'image')
              images.push({
                type: 'input_image',
                detail: 'auto',
                image_url: `data:${b.mediaType};base64,${b.data}`,
              });
      }
      if (images.length)
        this.input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Images returned by view_media:' }, ...images],
        });
    }

    try {
      const stream = await this.client.responses.create(
        {
          model: this.model,
          instructions: this.instructions,
          input: this.input,
          tools: this.tools,
          max_output_tokens: MAX_OUTPUT_TOKENS,
          store: false,
          include: ['reasoning.encrypted_content'],
          stream: true,
        },
        { signal: opts.signal },
      );
      let text = '';
      let final: Responses | undefined;
      for await (const event of stream) {
        switch (event.type) {
          case 'response.output_text.delta':
            text += event.delta;
            opts.onText?.(event.delta);
            break;
          case 'response.completed':
          case 'response.incomplete':
            final = event.response;
            break;
          case 'response.failed':
            throw new ProviderError(
              'unknown',
              event.response.error?.message ?? 'The AI provider failed to answer.',
            );
          case 'error':
            throw new ProviderError('unknown', event.message);
        }
      }
      if (!final) throw new ProviderError('unknown', 'The AI provider ended the stream early.');

      for (const item of final.output)
        if (REPLAYED_ITEMS.has(item.type)) this.input.push(item as InputItem);
      const calls = final.output.filter(
        (item): item is OpenAI.Responses.ResponseFunctionToolCall => item.type === 'function_call',
      );
      return {
        stop: mapStop(final, calls.length > 0),
        text,
        model: final.model || this.model,
        usage: {
          inputTokens: final.usage?.input_tokens ?? 0,
          outputTokens: final.usage?.output_tokens ?? 0,
        },
        toolCalls: calls.map((c) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(c.arguments || '{}');
          } catch {
            parsed = { __invalid_json__: c.arguments };
          }
          return { id: c.call_id, name: c.name, input: parsed };
        }),
      };
    } catch (err) {
      if (opts.signal.aborted) throw new ProviderError('aborted', 'aborted', { cause: err });
      if (err instanceof ProviderError) throw err;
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
    const tools: OpenAI.Responses.FunctionTool[] = opts.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
      strict: false,
    }));
    return new OpenAIConversation(this.client, this.model, tools, opts.system, opts.history);
  }
}
