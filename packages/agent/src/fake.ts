import type {
  AgentConversation,
  AgentProvider,
  HistoryMessage,
  ToolCall,
  ToolResult,
  ToolSpec,
  TurnInput,
  TurnOptions,
  TurnResult,
} from './provider.js';
import { ProviderError } from './provider.js';

export interface FakeStep {
  text?: string;
  toolCalls?: Omit<ToolCall, 'id'>[];
  stop?: TurnResult['stop'];
  /** Wait this long (ms) before answering; honours the abort signal. */
  delayMs?: number;
  throws?: ProviderError;
}

export interface FakeCall {
  system: string[];
  history: HistoryMessage[];
  tools: ToolSpec[];
  inputs: TurnInput[];
}

/**
 * Scripted provider for tests and local development without an API key.
 * `script` receives the user prompt and returns the steps of the run.
 */
export class FakeProvider implements AgentProvider {
  readonly name = 'fake';
  readonly model = 'fake-model';
  readonly calls: FakeCall[] = [];

  constructor(private readonly script: (prompt: string) => FakeStep[]) {}

  start(opts: {
    system: string[];
    history: HistoryMessage[];
    tools: ToolSpec[];
  }): AgentConversation {
    const call: FakeCall = { ...opts, inputs: [] };
    this.calls.push(call);
    let steps: FakeStep[] | null = null;
    let n = 0;
    return {
      next: async (input: TurnInput, turn: TurnOptions): Promise<TurnResult> => {
        call.inputs.push(input);
        if ('userText' in input) steps = this.script(input.userText);
        const step = steps?.[n++] ?? { text: '' };
        if (step.delayMs) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, step.delayMs);
            turn.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new ProviderError('aborted', 'aborted'));
            });
          });
        }
        if (turn.signal.aborted) throw new ProviderError('aborted', 'aborted');
        if (step.throws) throw step.throws;
        if (step.text) turn.onText?.(step.text);
        const toolCalls = (step.toolCalls ?? []).map((c, i) => ({ ...c, id: `call_${n}_${i}` }));
        return {
          stop: step.stop ?? (toolCalls.length ? 'tool_use' : 'end'),
          text: step.text ?? '',
          toolCalls,
          usage: { inputTokens: 100, outputTokens: 10 },
          model: this.model,
        };
      },
    };
  }

  /** Tool results the provider received, in order. */
  results(callIndex = -1): ToolResult[] {
    const call = this.calls.at(callIndex);
    return (call?.inputs ?? []).flatMap((i) => ('toolResults' in i ? i.toolResults : []));
  }
}
