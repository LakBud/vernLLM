import { describe, it, expect, vi } from 'vitest';

import { type AnthropicClient, fromAnthropic } from '../../../../src/adapters/index.js';
import { anthropicStop } from '../../../helpers.js';

import type { WireStreamChunk } from '../../../../src/types/index.js';

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

/** A fake Anthropic SSE stream, as `messages.create({ stream: true })` returns. */
function fakeAnthropicStream(
  events: unknown[],
  onReturn?: () => void | Promise<void>,
): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          if (index >= events.length) return { done: true, value: undefined };
          const value = events[index];
          index++;
          return { done: false, value };
        },
        async return() {
          await onReturn?.();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

function makeFakeStreamingAnthropicClient(
  events: unknown[],
  onReturn?: () => void | Promise<void>,
) {
  const create = vi.fn(async (_params: unknown, _options: unknown) =>
    fakeAnthropicStream(events, onReturn),
  );
  return { client: { messages: { create } } as unknown as AnthropicClient, create };
}

describe('fromAnthropic().chat.completions.createStream', () => {
  it('translates text_delta events into text-delta WireStreamChunks', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello, ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'world!' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]);
    const adapted = fromAnthropic(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      { type: 'text-delta', delta: 'Hello, ' },
      { type: 'text-delta', delta: 'world!' },
      { type: 'finish', reason: 'stop' },
      {
        type: 'usage',
        usage: {
          prompt_tokens: 5,
          completion_tokens: 3,
          total_tokens: 8,
          prompt_tokens_details: {},
        },
      },
    ]);
  });

  it('defaults prompt_tokens to 0 when message_start carries no input_tokens', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: {} } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
    const adapted = fromAnthropic(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toContainEqual({
      type: 'usage',
      usage: { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1, prompt_tokens_details: {} },
    });
  });

  it('counts cache reads and writes from message_start as prompt tokens, with the split', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      {
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 5,
            cache_creation_input_tokens: 900,
            cache_read_input_tokens: 4000,
            cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 300 },
          },
        },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]);

    const chunks = await collect(
      fromAnthropic(client).chat.completions.createStream!(
        { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toContainEqual({
      type: 'usage',
      usage: {
        prompt_tokens: 4905,
        completion_tokens: 2,
        total_tokens: 4907,
        prompt_tokens_details: {
          cached_tokens: 4000,
          cache_write_tokens: 900,
          cache_write_tokens_by_ttl: { '5m': 600, '1h': 300 },
        },
      },
    });
  });

  describe('refusals', () => {
    const run = async (events: unknown[]) => {
      const { client } = makeFakeStreamingAnthropicClient(events);
      return collect(
        fromAnthropic(client).chat.completions.createStream!(
          { model: 'claude-test', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
          { signal: new AbortController().signal },
        ),
      );
    };

    it('yields a refusal chunk, then usage, when message_delta stops with refusal', async () => {
      const chunks = await run([
        { type: 'message_start', message: { usage: { input_tokens: 5 } } },
        { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]);

      expect(chunks.map((chunk) => chunk.type)).toEqual(['refusal', 'finish', 'usage']);
    });

    const events = (stopReason: string | null | undefined) => [
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 2 } },
    ];

    it('yields no refusal chunk for stop_reason end_turn', async () => {
      const chunks = await run(events('end_turn'));

      expect(chunks.map((chunk) => chunk.type)).toEqual(['finish', 'usage']);
    });

    it.each([[null], [undefined]])(
      'yields no refusal chunk, then fails as cut off, for stop_reason %s',
      async (stopReason) => {
        const { client } = makeFakeStreamingAnthropicClient(events(stopReason));
        const chunks: WireStreamChunk[] = [];
        const read = async () => {
          for await (const chunk of fromAnthropic(client).chat.completions.createStream!(
            { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
            { signal: new AbortController().signal },
          )) {
            chunks.push(chunk);
          }
        };

        await expect(read()).rejects.toMatchObject({ code: 'stream_incomplete' });
        expect(chunks.map((chunk) => chunk.type)).toEqual(['usage']);
      },
    );
  });

  describe('cumulative input counts on message_delta', () => {
    const run = async (start: unknown, delta: unknown) => {
      const events = [
        ...(start === undefined ? [] : [{ type: 'message_start', message: { usage: start } }]),
        delta === undefined
          ? anthropicStop
          : { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: delta },
        { type: 'message_stop' },
      ];
      const { client } = makeFakeStreamingAnthropicClient(events as never);

      const chunks = await collect(
        fromAnthropic(client).chat.completions.createStream!(
          { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
          { signal: new AbortController().signal },
        ),
      );

      return chunks.find((chunk) => chunk.type === 'usage');
    };

    const start = {
      input_tokens: 5,
      cache_creation_input_tokens: 900,
      cache_read_input_tokens: 4000,
    };

    it('overwrites the start counts with the delta totals, never adding them', async () => {
      const usage = await run(start, {
        output_tokens: 2,
        input_tokens: 8,
        cache_creation_input_tokens: 950,
        cache_read_input_tokens: 4100,
      });

      expect(usage).toEqual({
        type: 'usage',
        usage: {
          prompt_tokens: 5058,
          completion_tokens: 2,
          total_tokens: 5060,
          prompt_tokens_details: { cached_tokens: 4100, cache_write_tokens: 950 },
        },
      });
    });

    it('keeps the start counts for a delta count that is null', async () => {
      const usage = await run(start, {
        output_tokens: 2,
        input_tokens: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
      });

      expect(usage).toMatchObject({ usage: { prompt_tokens: 4905 } });
    });

    it('overwrites one count and keeps the rest', async () => {
      const usage = await run(start, { output_tokens: 2, cache_read_input_tokens: 5000 });

      expect(usage).toMatchObject({
        usage: {
          prompt_tokens: 5905,
          prompt_tokens_details: { cached_tokens: 5000, cache_write_tokens: 900 },
        },
      });
    });

    it('overwrites with a delta total of 0, since 0 is a reported value', async () => {
      const usage = await run(start, { output_tokens: 2, cache_read_input_tokens: 0 });

      expect(usage).toMatchObject({ usage: { prompt_tokens: 905 } });
    });

    it('takes the counts from the delta when message_start carried no usage', async () => {
      const usage = await run(undefined, {
        output_tokens: 2,
        input_tokens: 7,
        cache_read_input_tokens: 300,
      });

      expect(usage).toMatchObject({
        usage: { prompt_tokens: 307, prompt_tokens_details: { cached_tokens: 300 } },
      });
    });

    it('keeps the start counts when message_delta has no usage key at all', async () => {
      const { client } = makeFakeStreamingAnthropicClient([
        { type: 'message_start', message: { usage: start } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ] as never);

      const chunks = await collect(
        fromAnthropic(client).chat.completions.createStream!(
          { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
          { signal: new AbortController().signal },
        ),
      );

      expect(chunks.find((chunk) => chunk.type === 'usage')).toMatchObject({
        usage: { prompt_tokens: 4905, completion_tokens: 0 },
      });
    });
  });

  it('defaults completion_tokens to 0 when message_delta carries no output_tokens', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
      { type: 'message_stop' },
    ]);
    const adapted = fromAnthropic(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toContainEqual({
      type: 'usage',
      usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5, prompt_tokens_details: {} },
    });
  });

  it('yields a rate_limit_hint chunk from response headers when supportsWithResponse is enabled', async () => {
    const create = vi.fn().mockReturnValue({
      withResponse: async () => ({
        data: fakeAnthropicStream([
          { type: 'message_start', message: { usage: { input_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 },
          },
          { type: 'message_stop' },
        ]),
        response: {
          headers: {
            get: (name: string) => (name === 'anthropic-ratelimit-requests-remaining' ? '5' : null),
          },
        },
      }),
    });
    const adapted = fromAnthropic({ messages: { create } } as unknown as AnthropicClient, {
      supportsWithResponse: true,
    });

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks[0]).toMatchObject({
      type: 'rate_limit_hint',
      hint: { remainingRequests: 5 },
    });
  });

  it('does not yield a rate_limit_hint chunk when the headers carry neither remainingRequests nor limitRequests', async () => {
    const create = vi.fn().mockReturnValue({
      withResponse: async () => ({
        data: fakeAnthropicStream([
          { type: 'message_start', message: { usage: { input_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 },
          },
          { type: 'message_stop' },
        ]),
        response: { headers: { get: () => null } },
      }),
    });
    const adapted = fromAnthropic({ messages: { create } } as unknown as AnthropicClient, {
      supportsWithResponse: true,
    });

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks.some((c) => (c as { type?: string }).type === 'rate_limit_hint')).toBe(false);
  });

  it('translates a ping event into a WireStreamChunk ping, keeping the idle-timeout clock alive', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
      { type: 'ping' },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ', world!' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]);
    const adapted = fromAnthropic(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      { type: 'text-delta', delta: 'Hello' },
      { type: 'ping' },
      { type: 'text-delta', delta: ', world!' },
      { type: 'finish', reason: 'stop' },
      {
        type: 'usage',
        usage: {
          prompt_tokens: 5,
          completion_tokens: 3,
          total_tokens: 8,
          prompt_tokens_details: {},
        },
      },
    ]);
  });

  it('translates a tool_use block + input_json_delta events into tool_call_delta WireStreamChunks', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"ci' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: 'ty":"NYC"}' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    ]);
    const adapted = fromAnthropic(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'claude-x',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'weather?' }],
          tools: [
            {
              type: 'function',
              function: {
                name: 'get_weather',
                description: 'gets weather',
                parameters: { type: 'object' },
              },
            },
          ],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'toolu_1', name: 'get_weather' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"ci' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: 'ty":"NYC"}' },
      { type: 'finish', reason: 'stop' },
      {
        type: 'usage',
        usage: {
          prompt_tokens: 5,
          completion_tokens: 4,
          total_tokens: 9,
          prompt_tokens_details: {},
        },
      },
    ]);
  });

  it('unwraps a jsonSchema-forced tool_use block into text-delta chunks (not tool_call_delta), matching the non-streaming create() path', async () => {
    const { client, create } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'extract' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"answer":' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '"42"}' },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    ]);
    const adapted = fromAnthropic(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'claude-x',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'question' }],
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'extract', schema: { type: 'object' } },
          },
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      { type: 'text-delta', delta: '{"answer":' },
      { type: 'text-delta', delta: '"42"}' },
      { type: 'finish', reason: 'stop' },
      {
        type: 'usage',
        usage: {
          prompt_tokens: 5,
          completion_tokens: 2,
          total_tokens: 7,
          prompt_tokens_details: {},
        },
      },
    ]);

    // The forced-tool request shape (name, input_schema, forced tool_choice)
    // is identical to what the non-streaming create() path sends.
    const [sentBody] = create.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(sentBody).toMatchObject({
      tools: [{ name: 'extract' }],
      tool_choice: { type: 'tool', name: 'extract' },
      stream: true,
    });
  });

  it('discards a genuine text content block that arrives alongside a jsonSchema-forced tool_use block, instead of leaking it into the accumulated JSON text', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      // A preamble text block, e.g. the model narrating before calling the
      // forced tool, legal even under `tool_choice: { type: 'tool' }`.
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: "Sure, I'll extract that." },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'extract' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"answer":"42"}' },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    ]);
    const adapted = fromAnthropic(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'claude-x',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'question' }],
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'extract', schema: { type: 'object' } },
          },
        },
        { signal: new AbortController().signal },
      ),
    );

    // The preamble text is NOT surfaced, only the forced tool's own JSON
    // payload is. If it leaked in, the accumulated text would be
    // "Sure, I'll extract that.{"answer":"42"}", which isn't valid JSON.
    expect(chunks).toEqual([
      { type: 'ping' },
      { type: 'text-delta', delta: '{"answer":"42"}' },
      { type: 'finish', reason: 'stop' },
      {
        type: 'usage',
        usage: {
          prompt_tokens: 5,
          completion_tokens: 2,
          total_tokens: 7,
          prompt_tokens_details: {},
        },
      },
    ]);
  });

  it('rejects with LLMError(validation) when the streamed tool_use name does not match the forced json_schema tool', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'wrong_tool' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"answer":"42"}' },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    ]);
    const adapted = fromAnthropic(client);

    await expect(
      collect(
        adapted.chat.completions.createStream!(
          {
            model: 'claude-x',
            max_tokens: 100,
            messages: [{ role: 'user', content: 'question' }],
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'extract', schema: { type: 'object' } },
            },
          },
          { signal: new AbortController().signal },
        ),
      ),
    ).rejects.toMatchObject({ type: 'validation' });
  });

  it('rejects with LLMError(validation) when the stream ends without emitting the forced tool or any text-delta', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
    ]);
    const adapted = fromAnthropic(client);

    await expect(
      collect(
        adapted.chat.completions.createStream!(
          {
            model: 'claude-x',
            max_tokens: 100,
            messages: [{ role: 'user', content: 'question' }],
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'extract', schema: { type: 'object' } },
            },
          },
          { signal: new AbortController().signal },
        ),
      ),
    ).rejects.toMatchObject({ type: 'validation' });
  });

  it("propagates .return() on the outer generator down to the underlying SDK stream's own .return(), so VernLLM's mid-stream cleanup actually closes the connection", async () => {
    const onReturn = vi.fn();
    const { client } = makeFakeStreamingAnthropicClient(
      [
        { type: 'message_start', message: { usage: { input_tokens: 5 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
      ],
      onReturn,
    );
    const adapted = fromAnthropic(client);

    const stream = adapted.chat.completions.createStream!(
      { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
      { signal: new AbortController().signal },
    );
    const iterator = stream[Symbol.asyncIterator]();

    // Pull one chunk, then abandon iteration early, as VernLLM does when a
    // mid-stream error (e.g. an idle timeout) fires: it calls
    // `iterator.return?.()` on this generator rather than continuing to
    // pull. This relies on the language's own IteratorClose semantics for
    // `for await...of`, calling `.return()` on a generator suspended
    // inside one forwards `.return()` to the inner iterable being
    // consumed, without any adapter-specific cancellation code needed.
    await iterator.next();
    await iterator.return?.(undefined);

    expect(onReturn).toHaveBeenCalledOnce();
  });

  it('silently ignores an unrecognized content_block_delta kind (e.g. a future thinking_delta), instead of crashing', async () => {
    const { client } = makeFakeStreamingAnthropicClient([
      { type: 'message_start', message: { usage: { input_tokens: 5 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
    const adapted = fromAnthropic(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'claude-x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toContainEqual({ type: 'text-delta', delta: 'hi' });
    expect(chunks.filter((c) => (c as { type?: string }).type === 'text-delta')).toHaveLength(1);
  });
});
