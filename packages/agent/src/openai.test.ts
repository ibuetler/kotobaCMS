import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import { OpenAIConversation } from './openai.js';

type Body = Record<string, unknown> & { input: Array<Record<string, unknown>> };

function fakeClient(scripts: unknown[][]) {
  const bodies: Body[] = [];
  const client = {
    responses: {
      create: async (body: Body) => {
        // Copy: the conversation keeps appending to the same input array.
        bodies.push({ ...body, input: [...body.input] });
        const events = scripts.shift() ?? [];
        return (async function* () {
          yield* events;
        })();
      },
    },
  } as unknown as Pick<OpenAI, 'responses'>;
  return { client, bodies };
}

const response = (output: unknown[], extra: Record<string, unknown> = {}) => ({
  model: 'gpt-test-2026',
  status: 'completed',
  incomplete_details: null,
  usage: { input_tokens: 11, output_tokens: 7 },
  output,
  ...extra,
});

const tools: OpenAI.Responses.FunctionTool[] = [
  { type: 'function', name: 'read_file', description: 'Read', parameters: {}, strict: false },
];

describe('OpenAIConversation (Responses API)', () => {
  it('streams text, returns tool calls and replays items with tool outputs', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' };
    const call = {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'read_file',
      arguments: '{"path":"index.html"}',
    };
    const { client, bodies } = fakeClient([
      [
        { type: 'response.output_text.delta', delta: 'Look' },
        { type: 'response.completed', response: response([reasoning, call]) },
      ],
      [
        { type: 'response.output_text.delta', delta: 'Done.' },
        {
          type: 'response.completed',
          response: response([
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Done.' }],
            },
          ]),
        },
      ],
    ]);
    const conv = new OpenAIConversation(
      client,
      'gpt-test',
      tools,
      ['sys a', 'sys b'],
      [
        { role: 'user', text: 'earlier' },
        { role: 'assistant', text: 'reply' },
      ],
    );
    const deltas: string[] = [];
    const signal = new AbortController().signal;

    const first = await conv.next(
      { userText: 'edit it' },
      { signal, onText: (d) => deltas.push(d) },
    );
    expect(first).toMatchObject({
      stop: 'tool_use',
      text: 'Look',
      model: 'gpt-test-2026',
      usage: { inputTokens: 11, outputTokens: 7 },
      toolCalls: [{ id: 'call_1', name: 'read_file', input: { path: 'index.html' } }],
    });
    expect(bodies[0]).toMatchObject({
      model: 'gpt-test',
      instructions: 'sys a\n\nsys b',
      store: false,
      include: ['reasoning.encrypted_content'],
      stream: true,
      tools,
    });
    expect(bodies[0]).not.toHaveProperty('reasoning');
    expect(bodies[0]?.input).toEqual([
      { type: 'message', role: 'user', content: 'earlier' },
      { type: 'message', role: 'assistant', content: 'reply' },
      { type: 'message', role: 'user', content: 'edit it' },
    ]);

    const second = await conv.next(
      {
        toolResults: [
          {
            id: 'call_1',
            content: [
              { type: 'text', text: '<html>' },
              { type: 'image', mediaType: 'image/png', data: 'AAAA' },
            ],
          },
        ],
      },
      { signal, onText: (d) => deltas.push(d) },
    );
    expect(second.stop).toBe('end');
    expect(deltas).toEqual(['Look', 'Done.']);
    expect(bodies[1]?.input.slice(3)).toEqual([
      reasoning,
      call,
      { type: 'function_call_output', call_id: 'call_1', output: '<html>\n[image image/png]' },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Images returned by view_media:' },
          { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,AAAA' },
        ],
      },
    ]);
  });

  it('maps incomplete and failed responses', async () => {
    const signal = new AbortController().signal;
    const { client } = fakeClient([
      [
        {
          type: 'response.incomplete',
          response: response([], {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
          }),
        },
      ],
      [
        {
          type: 'response.failed',
          response: response([], { status: 'failed', error: { message: 'boom' } }),
        },
      ],
      [],
    ]);
    const conv = new OpenAIConversation(client, 'gpt-test', tools, ['s'], []);
    expect((await conv.next({ userText: 'a' }, { signal })).stop).toBe('max_tokens');
    await expect(conv.next({ userText: 'b' }, { signal })).rejects.toThrow('boom');
    await expect(conv.next({ userText: 'c' }, { signal })).rejects.toThrow(
      'ended the stream early',
    );
  });
});
