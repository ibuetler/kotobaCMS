import type { AgentProvider, HistoryMessage, ToolResult, TurnInput, Usage } from './provider.js';
import { ProviderError } from './provider.js';
import {
  executeTool,
  TOOL_SPECS,
  type Activity,
  type FeatureSuggestion,
  type ToolContext,
} from './tools.js';

export type RunOutcome =
  /** The model finished normally. */
  | 'completed'
  /** The provider's safety system declined. */
  | 'refused'
  /** AI_MAX_STEPS reached. */
  | 'step_limit'
  /** Output cut off at the token limit. */
  | 'truncated'
  /** Stopped by a member or the run timeout. */
  | 'cancelled'
  | 'error';

export type RunEvent = { type: 'text'; delta: string } | { type: 'activity'; activity: Activity };

export interface RunResult {
  outcome: RunOutcome;
  /** The model's final answer (text of the last turn), or all text if it never finished. */
  text: string;
  activities: Activity[];
  usage: Usage;
  steps: number;
  /** Whether any tool changed files. */
  wrote: boolean;
  /** Set when the agent could not help and suggested a feature request. */
  featureSuggestion?: FeatureSuggestion;
  model: string;
  error?: Error;
}

export interface RunOptions {
  provider: AgentProvider;
  system: string[];
  history: HistoryMessage[];
  prompt: string;
  tools: ToolContext;
  maxSteps: number;
  signal: AbortSignal;
  onEvent?: (event: RunEvent) => void;
}

/** The agent's tool-use loop (REQUIREMENT.md AI-2, AI-7). No persistence here. */
export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const result: RunResult = {
    outcome: 'completed',
    text: '',
    activities: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    steps: 0,
    wrote: false,
    model: opts.provider.model,
  };
  const texts: string[] = [];
  const conversation = opts.provider.start({
    system: opts.system,
    history: opts.history,
    tools: TOOL_SPECS,
  });
  let input: TurnInput = { userText: opts.prompt };

  try {
    for (;;) {
      if (result.steps >= opts.maxSteps) {
        result.outcome = 'step_limit';
        break;
      }
      result.steps++;
      const turn = await conversation.next(input, {
        signal: opts.signal,
        onText: (delta) => opts.onEvent?.({ type: 'text', delta }),
      });
      result.usage.inputTokens += turn.usage.inputTokens;
      result.usage.outputTokens += turn.usage.outputTokens;
      result.model = turn.model;
      if (turn.text) texts.push(turn.text);

      if (turn.stop === 'refusal') {
        result.outcome = 'refused';
        break;
      }
      // A tool input cut off at the limit may look valid: never run it.
      if (turn.stop === 'max_tokens') {
        result.outcome = 'truncated';
        break;
      }
      if (turn.toolCalls.length === 0) {
        result.text = turn.text;
        break;
      }

      const results: ToolResult[] = [];
      for (const call of turn.toolCalls) {
        if (opts.signal.aborted) throw new ProviderError('aborted', 'aborted');
        const outcome = await executeTool(opts.tools, call.name, call.input);
        result.activities.push(outcome.activity);
        if (outcome.wrote) result.wrote = true;
        if (call.name === 'suggest_feature_request' && !outcome.isError) {
          const { title, details } = call.input as FeatureSuggestion;
          result.featureSuggestion = { title: title.trim(), details: details.trim() };
        }
        opts.onEvent?.({ type: 'activity', activity: outcome.activity });
        results.push({ id: call.id, content: outcome.content, isError: outcome.isError });
      }
      input = { toolResults: results };
    }
  } catch (err) {
    result.outcome =
      opts.signal.aborted || (err instanceof ProviderError && err.kind === 'aborted')
        ? 'cancelled'
        : 'error';
    result.error = err instanceof Error ? err : new Error(String(err));
  }
  if (!result.text) result.text = texts.join('\n\n');
  return result;
}
