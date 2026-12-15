/**
 * A small provider abstraction (REQUIREMENT.md AI-1): streaming, tool calling and
 * usage reporting. Each conversation keeps its provider-native transcript, so
 * provider-specific content (e.g. thinking blocks) is passed back unchanged.
 */

/** JSON Schema of a tool's input (object schema). */
export type JsonSchema = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Untrusted model output: always validate before use. */
  input: unknown;
}

/** Rich tool output: text, or images for the model to look at (view_media). */
export type ToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: 'image/jpeg' | 'image/png' | 'image/webp'; data: string };

export interface ToolResult {
  id: string;
  content: string | ToolContentBlock[];
  isError?: boolean;
}

/** Plain-text form of a tool result (for logs and text-only channels). */
export function toolResultText(content: ToolResult['content']): string {
  if (typeof content === 'string') return content;
  return content.map((b) => (b.type === 'text' ? b.text : `[image ${b.mediaType}]`)).join('\n');
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export type StopKind =
  /** The model finished its answer. */
  | 'end'
  /** The model wants tool results. */
  | 'tool_use'
  /** Output was cut off at the token limit. */
  | 'max_tokens'
  /** The provider's safety system declined. */
  | 'refusal'
  | 'other';

export interface TurnResult {
  stop: StopKind;
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** The model that actually answered (may differ after a server-side fallback). */
  model: string;
}

export interface HistoryMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface TurnOptions {
  signal: AbortSignal;
  onText?: (delta: string) => void;
}

export type TurnInput = { userText: string } | { toolResults: ToolResult[] };

export interface AgentConversation {
  next(input: TurnInput, opts: TurnOptions): Promise<TurnResult>;
}

export interface AgentProvider {
  readonly name: string;
  readonly model: string;
  start(opts: {
    system: string[];
    history: HistoryMessage[];
    tools: ToolSpec[];
  }): AgentConversation;
}

export type ProviderErrorKind =
  'auth' | 'rate_limited' | 'overloaded' | 'bad_request' | 'unavailable' | 'aborted' | 'unknown';

/** Provider failures mapped to a few kinds the UI can explain. */
export class ProviderError extends Error {
  override name = 'ProviderError';
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
