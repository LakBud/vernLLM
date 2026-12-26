import { describe, it, expect, vi } from 'vitest';

import { fromBedrock } from '../../src/index.js';
import {
  collect,
  fakeStream,
  stubbedClient,
  type ConverseHandler,
  bedrockStop,
} from '../helpers.js';

function makeFakeStreamingBedrockClient(events: unknown[], onReturn?: () => void | Promise<void>) {
  const converse = vi.fn<ConverseHandler>(async () => ({}));
  const converseStream = vi.fn(async (_params: unknown, _options: unknown) => ({
    stream: fakeStream(events, onReturn),
  }));

  return {
    client: stubbedClient({ converse, converseStream }),
    converseStream,
  };
}

describe('fromBedrock().chat.completions.createStream', () => {
  it('folds cache counts into the streamed usage chunk and reports the split', async () => {
    const { client } = makeFakeStreamingBedrockClient([
      { messageStart: { role: 'assistant' } },
      { messageStop: { stopReason: 'end_turn' } },
      {
        metadata: {
          usage: {
            inputTokens: 5,
            outputTokens: 3,
            totalTokens: 5008,
            cacheReadInputTokens: 4000,
            cacheWriteInputTokens: 1000,
            cacheDetails: [{ ttl: '1h', inputTokens: 1000 }],
          },
        },
      },
    ]);

    const chunks = await collect(
      fromBedrock(client).chat.completions.createStream!(
        {
          model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toContainEqual({
      type: 'usage',
      usage: {
        prompt_tokens: 5005,
        completion_tokens: 3,
        total_tokens: 5008,
        prompt_tokens_details: {
          cached_tokens: 4000,
          cache_write_tokens: 1000,
          cache_write_tokens_by_ttl: { '1h': 1000 },
        },
      },
    });
  });

  it('translates text deltas into text-delta WireStreamChunks', async () => {
    const { client } = makeFakeStreamingBedrockClient([
      { messageStart: { role: 'assistant' } },
      { contentBlockStart: { contentBlockIndex: 0, start: {} } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Hello, ' } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'world!' } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
      { messageStop: { stopReason: 'end_turn' } },
      { metadata: { usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } },
    ]);
    const adapted = fromBedrock(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        },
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

  it('yields no finish chunk when messageStop has no stopReason', async () => {
    const { client } = makeFakeStreamingBedrockClient([
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Hi' } } },
      { messageStop: {} },
    ]);

    const chunks = await collect(
      fromBedrock(client).chat.completions.createStream!(
        {
          model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([{ type: 'text-delta', delta: 'Hi' }]);
  });

  it('translates a toolUse block + input deltas into tool_call_delta WireStreamChunks, keyed by contentBlockIndex', async () => {
    const { client } = makeFakeStreamingBedrockClient([
      {
        contentBlockStart: {
          contentBlockIndex: 0,
          start: { toolUse: { toolUseId: 'tool_1', name: 'get_weather' } },
        },
      },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"ci' } } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: 'ty":"NYC"}' } } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
      bedrockStop,
      { metadata: { usage: { inputTokens: 5, outputTokens: 4, totalTokens: 9 } } },
    ]);
    const adapted = fromBedrock(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'weather?' }],
          tools: [
            {
              type: 'function',
              function: { name: 'get_weather', description: 'gets weather', parameters: {} },
            },
          ],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'tool_1', name: 'get_weather' },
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

  it('unwraps a jsonSchema-forced toolUse block into text-delta chunks (not tool_call_delta), matching the non-streaming create() path', async () => {
    const { client, converseStream } = makeFakeStreamingBedrockClient([
      {
        contentBlockStart: {
          contentBlockIndex: 0,
          start: { toolUse: { toolUseId: 'tool_1', name: 'extract' } },
        },
      },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"answer":' } } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '"42"}' } } } },
      bedrockStop,
      { metadata: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } },
    ]);
    const adapted = fromBedrock(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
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

    const [sentRequest] = converseStream.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(sentRequest).toMatchObject({
      toolConfig: {
        tools: [{ toolSpec: { name: 'extract' } }],
        toolChoice: { tool: { name: 'extract' } },
      },
    });
  });

  it('discards a genuine text content block that arrives alongside a jsonSchema-forced toolUse block, instead of leaking it into the accumulated JSON text', async () => {
    const { client } = makeFakeStreamingBedrockClient([
      // A preamble text block, e.g. the model narrating before calling the
      // forced tool.
      { contentBlockStart: { contentBlockIndex: 0, start: {} } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Sure, I'll extract that." } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
      {
        contentBlockStart: {
          contentBlockIndex: 1,
          start: { toolUse: { toolUseId: 'tool_1', name: 'extract' } },
        },
      },
      {
        contentBlockDelta: {
          contentBlockIndex: 1,
          delta: { toolUse: { input: '{"answer":"42"}' } },
        },
      },
      bedrockStop,
      { metadata: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } },
    ]);
    const adapted = fromBedrock(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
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

  it('silently drops an unexpected non-matching toolUse delta that arrives while a jsonSchema tool is forced', async () => {
    const { client } = makeFakeStreamingBedrockClient([
      // A stray toolUse block for a DIFFERENT tool than the one forced by
      // jsonSchema mode: kind is 'tool_use', not 'json-tool', so its delta
      // must not surface as either text or a tool_call_delta.
      {
        contentBlockStart: {
          contentBlockIndex: 0,
          start: { toolUse: { toolUseId: 'stray_1', name: 'unexpected_tool' } },
        },
      },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"x":1}' } } } },
      {
        contentBlockStart: {
          contentBlockIndex: 1,
          start: { toolUse: { toolUseId: 'tool_1', name: 'extract' } },
        },
      },
      {
        contentBlockDelta: {
          contentBlockIndex: 1,
          delta: { toolUse: { input: '{"answer":"42"}' } },
        },
      },
      bedrockStop,
      { metadata: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } },
    ]);
    const adapted = fromBedrock(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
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

  it('throws a validation LLMError when json_schema mode is forced but the stream never emits the matching toolUse block', async () => {
    const { client } = makeFakeStreamingBedrockClient([
      { contentBlockStart: { contentBlockIndex: 0, start: {} } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'no tool call here' } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
      bedrockStop,
      { metadata: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } },
    ]);
    const adapted = fromBedrock(client);

    await expect(
      collect(
        adapted.chat.completions.createStream!(
          {
            model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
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
    ).rejects.toMatchObject({ name: 'LLMError', type: 'validation' });
  });

  describe('mid-stream AWS exception events', () => {
    it('surfaces throttlingException as LLMError(api, 429) instead of silently dropping it', async () => {
      const { client } = makeFakeStreamingBedrockClient([
        { contentBlockStart: { contentBlockIndex: 0, start: {} } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'partial' } } },
        { throttlingException: { message: 'Too many requests' } },
      ]);
      const adapted = fromBedrock(client);

      await expect(
        collect(
          adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({ type: 'api', status: 429, message: 'Too many requests' });
    });

    it('surfaces validationException as LLMError(api, 400)', async () => {
      const { client } = makeFakeStreamingBedrockClient([
        { validationException: { message: 'Malformed request' } },
      ]);
      const adapted = fromBedrock(client);

      await expect(
        collect(
          adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({ type: 'api', status: 400, message: 'Malformed request' });
    });

    it('surfaces internalServerException as LLMError(api, 500)', async () => {
      const { client } = makeFakeStreamingBedrockClient([
        { internalServerException: { message: 'Something went wrong on AWS' } },
      ]);
      const adapted = fromBedrock(client);

      await expect(
        collect(
          adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({ type: 'api', status: 500, message: 'Something went wrong on AWS' });
    });

    it('surfaces serviceUnavailableException as LLMError(api, 503)', async () => {
      const { client } = makeFakeStreamingBedrockClient([
        { serviceUnavailableException: { message: 'Bedrock is temporarily unavailable' } },
      ]);
      const adapted = fromBedrock(client);

      await expect(
        collect(
          adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({ type: 'api', status: 503 });
    });

    it('surfaces modelStreamErrorException as LLMError(api), using its own status code when present', async () => {
      const { client } = makeFakeStreamingBedrockClient([
        { modelStreamErrorException: { message: 'Model stream failed', originalStatusCode: 424 } },
      ]);
      const adapted = fromBedrock(client);

      await expect(
        collect(
          adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({ type: 'api', status: 424, message: 'Model stream failed' });
    });

    it('falls back to a generic message when throttlingException carries none', async () => {
      const { client } = makeFakeStreamingBedrockClient([{ throttlingException: {} }]);
      const adapted = fromBedrock(client);

      await expect(
        collect(
          adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({
        type: 'api',
        status: 429,
        message: 'Bedrock throttled the request mid-stream',
      });
    });

    it('falls back to a generic message when validationException carries none', async () => {
      const { client } = makeFakeStreamingBedrockClient([{ validationException: {} }]);
      const adapted = fromBedrock(client);

      await expect(
        collect(
          adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({
        type: 'api',
        status: 400,
        message: 'Bedrock rejected the request mid-stream',
      });
    });

    it('falls back to a generic message and status 500 when internalServerException carries no message', async () => {
      const { client } = makeFakeStreamingBedrockClient([{ internalServerException: {} }]);
      const adapted = fromBedrock(client);

      await expect(
        collect(
          adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          ),
        ),
      ).rejects.toMatchObject({
        type: 'api',
        status: 500,
        message: 'Bedrock reported a mid-stream error',
      });
    });

    it('does not treat an exception event as if the stream simply ended (regression: previously silently truncated instead of throwing)', async () => {
      const { client } = makeFakeStreamingBedrockClient([
        { contentBlockStart: { contentBlockIndex: 0, start: {} } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'partial output' } } },
        { throttlingException: { message: 'Too many requests' } },
        // These would only be reached if the exception event were
        // mistakenly ignored and iteration continued past it.
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: ' more text' } } },
        { messageStop: { stopReason: 'end_turn' } },
      ]);
      const adapted = fromBedrock(client);

      const collected: unknown[] = [];

      await expect(
        (async () => {
          for await (const chunk of adapted.chat.completions.createStream!(
            {
              model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
              max_tokens: 100,
              messages: [{ role: 'user', content: 'hi' }],
            },
            { signal: new AbortController().signal },
          )) {
            collected.push(chunk);
          }
        })(),
      ).rejects.toMatchObject({ type: 'api', status: 429 });

      // Only the real content before the exception was yielded, the
      // exception stopped iteration instead of being skipped over.
      expect(collected).toEqual([{ type: 'text-delta', delta: 'partial output' }]);
    });
  });

  it("propagates .return() on the outer generator down to the underlying SDK stream's own .return()", async () => {
    const onReturn = vi.fn();
    const { client } = makeFakeStreamingBedrockClient(
      [
        { contentBlockStart: { contentBlockIndex: 0, start: {} } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'partial' } } },
      ],
      onReturn,
    );
    const adapted = fromBedrock(client);

    const stream = adapted.chat.completions.createStream!(
      {
        model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      },
      { signal: new AbortController().signal },
    );
    const iterator = stream[Symbol.asyncIterator]();

    await iterator.next();
    await iterator.return?.(undefined);

    expect(onReturn).toHaveBeenCalledOnce();
  });
});
