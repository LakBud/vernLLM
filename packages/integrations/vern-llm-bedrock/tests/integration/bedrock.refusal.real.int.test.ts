import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { VernLLM, type CallMeta, type LLMError, type TokenUsage } from 'vern-llm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fromBedrock } from '../../src/index.js';
import { collect } from '../helpers.js';
import { bedrockEventStreamRaw, startRealSdkServer, type RealSdkServer } from '../realSdkServer.js';

describe('Bedrock stop reasons that fail a call (real @aws-sdk/client-bedrock-runtime client)', () => {
  let server: RealSdkServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  const usage = { inputTokens: 12, outputTokens: 0, totalTokens: 12 };
  const reply = (stopReason: string, content: unknown[] = []) => ({
    output: { message: { role: 'assistant', content } },
    stopReason,
    usage,
  });

  const refusalEvents = (stopReason: string, text?: string) => [
    { eventType: 'messageStart', payload: { role: 'assistant' } },
    ...(text
      ? [
          {
            eventType: 'contentBlockDelta',
            payload: { contentBlockIndex: 0, delta: { text } },
          },
          { eventType: 'contentBlockStop', payload: { contentBlockIndex: 0 } },
        ]
      : []),
    { eventType: 'messageStop', payload: { stopReason } },
    { eventType: 'metadata', payload: { usage } },
  ];

  function clientFor(target: RealSdkServer): BedrockRuntimeClient {
    return new BedrockRuntimeClient({
      region: 'us-east-1',
      endpoint: target.url,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      requestHandler: new NodeHttpHandler(),
      maxAttempts: 1,
    });
  }

  /** A primary that refuses, and a fallback that must not be called. */
  async function withFallback(response: Parameters<typeof startRealSdkServer>[0][number]) {
    server = await startRealSdkServer([response]);
    const fallbackServer = await startRealSdkServer([
      { body: reply('end_turn', [{ text: 'from fallback' }]) },
    ]);

    const llm = new VernLLM({
      client: fromBedrock(clientFor(server)),
      model: 'anthropic.claude-test',
      maxRetries: 3,
      baseDelayMs: 0,
      fallback: { client: fromBedrock(clientFor(fallbackServer)), model: 'anthropic.claude-fb' },
    });

    return { llm, fallbackServer };
  }

  async function single(response: Parameters<typeof startRealSdkServer>[0][number]) {
    server = await startRealSdkServer([response]);

    return new VernLLM({
      client: fromBedrock(clientFor(server)),
      model: 'anthropic.claude-test',
      maxRetries: 0,
    });
  }

  it.each([['guardrail_intervened'], ['content_filtered'], ['refusal']])(
    'fails once as model_refused on stopReason %s with no content',
    async (stopReason) => {
      const { llm, fallbackServer } = await withFallback({ body: reply(stopReason) });

      try {
        await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toMatchObject({
          type: 'invalid_params',
          code: 'model_refused',
        });
        expect(server?.requests).toHaveLength(1);
        expect(fallbackServer.requests).toHaveLength(0);
      } finally {
        await fallbackServer.close();
      }
    },
  );

  it('fails once as model_refused on a stream that stops with a guardrail and no content', async () => {
    const { llm, fallbackServer } = await withFallback({
      raw: await bedrockEventStreamRaw(refusalEvents('guardrail_intervened')),
    });

    try {
      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonMode: false,
        stream: true,
      });

      await expect(collect(chunks)).rejects.toMatchObject({ code: 'model_refused' });
      await expect(finalResult).rejects.toMatchObject({ code: 'model_refused' });
      expect(server?.requests).toHaveLength(1);
      expect(fallbackServer.requests).toHaveLength(0);
    } finally {
      await fallbackServer.close();
    }
  });

  const summarySchema = {
    name: 'Summary',
    schema: { type: 'object', properties: { headline: { type: 'string' } } },
  };

  it('fails as model_refused, not a missing tool, when a forced json_schema tool is refused', async () => {
    const { llm, fallbackServer } = await withFallback({ body: reply('refusal') });

    try {
      await expect(
        llm.call({ userContent: 'hi', jsonSchema: summarySchema }),
      ).rejects.toMatchObject({ type: 'invalid_params', code: 'model_refused' });
      expect(server?.requests).toHaveLength(1);
      expect(fallbackServer.requests).toHaveLength(0);
    } finally {
      await fallbackServer.close();
    }
  });

  it('fails a streamed forced json_schema tool as model_refused when it is refused', async () => {
    const { llm, fallbackServer } = await withFallback({
      raw: await bedrockEventStreamRaw(refusalEvents('guardrail_intervened')),
    });

    try {
      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonSchema: summarySchema,
        stream: true,
      });

      await expect(collect(chunks)).rejects.toMatchObject({ code: 'model_refused' });
      await expect(finalResult).rejects.toMatchObject({ code: 'model_refused' });
      expect(server?.requests).toHaveLength(1);
      expect(fallbackServer.requests).toHaveLength(0);
    } finally {
      await fallbackServer.close();
    }
  });

  it('still reports a missing forced tool when the stop reason is not a refusal', async () => {
    const llm = await single({ body: reply('end_turn', [{ text: 'no tool here' }]) });

    await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).rejects.toMatchObject({
      type: 'validation',
    });
  });

  const stops = [
    ['guardrail_intervened', 'guardrail'],
    ['content_filtered', 'content_filter'],
    ['refusal', 'refusal'],
  ] as const;

  it.each(stops)(
    'returns the text and reports finishReason when stopReason %s arrives after content',
    async (stopReason, finishReason) => {
      const llm = await single({
        body: reply(stopReason, [{ text: 'Sorry, I cannot answer that.' }]),
      });
      const meta: { current?: CallMeta } = {};

      await expect(llm.call({ userContent: 'hi', jsonMode: false, meta })).resolves.toBe(
        'Sorry, I cannot answer that.',
      );
      expect(meta.current?.finishReason).toBe(finishReason);
    },
  );

  it.each(stops)(
    'returns streamed text and reports finishReason when the stream ends in stopReason %s',
    async (stopReason, finishReason) => {
      const llm = await single({
        raw: await bedrockEventStreamRaw(refusalEvents(stopReason, 'Sorry, I cannot answer that.')),
      });
      const meta: { current?: CallMeta } = {};

      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonMode: false,
        stream: true,
        meta,
      });
      await collect(chunks);

      await expect(finalResult).resolves.toBe('Sorry, I cannot answer that.');
      expect(meta.current?.finishReason).toBe(finishReason);
    },
  );

  it.each([
    ['end_turn', 'stop'],
    ['max_tokens', 'length'],
  ] as const)('reports finishReason %s as %s on a normal answer', async (stopReason, expected) => {
    const llm = await single({ body: reply(stopReason, [{ text: 'An answer.' }]) });
    const meta: { current?: CallMeta } = {};

    await llm.call({ userContent: 'hi', jsonMode: false, meta });

    expect(meta.current?.finishReason).toBe(expected);
  });

  it.each([['end_turn'], ['malformed_model_output']])(
    'keeps failing as empty_response for stopReason %s with no content',
    async (stopReason) => {
      const llm = await single({ body: reply(stopReason) });

      await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toMatchObject({
        code: 'empty_response',
      });
    },
  );

  /** A primary with `responses`, a fallback that answers, and what was reported on the way. */
  async function structured(
    responses: Parameters<typeof startRealSdkServer>[0],
    options: { model: string; maxRetries: number; parseJson?: (content: string) => unknown },
  ) {
    server = await startRealSdkServer(responses);
    const failures: Array<{ usage: TokenUsage; error: LLMError }> = [];
    const answered = vi.fn(async () => ({
      choices: [{ message: { content: '{"headline":"from fallback"}' } }],
    }));
    const streamed = vi.fn(async function* () {
      yield { type: 'text-delta' as const, delta: '{"headline":"from fallback"}' };
      yield { type: 'finish' as const, reason: 'stop' };
    });
    const llm = new VernLLM({
      client: fromBedrock(clientFor(server)),
      ...options,
      baseDelayMs: 0,
      circuitBreaker: { threshold: 1 },
      fallback: {
        client: { chat: { completions: { create: answered, createStream: streamed } } },
        model: 'other',
      },
      onUsageFailure: (failed, error) => failures.push({ usage: failed, error }),
    });

    return { llm, answered, streamed, failures };
  }

  const toolUse = (input: unknown) => ({
    toolUse: { toolUseId: 'tu_1', name: 'Summary', input },
  });

  describe('schema_enforcement_failed', () => {
    it.each([
      ['no content', 'anthropic.claude-opus-5-6', []],
      ['JSON that parses', 'anthropic.claude-opus-5-6', [{ text: '{"headline":""}' }]],
      ['no forced tool', 'anthropic.claude-test', []],
    ])('goes straight to the fallback with %s', async (_, model, content) => {
      const { llm, answered, failures } = await structured(
        [{ body: reply('schema_enforcement_failed', content) }],
        { model, maxRetries: 3 },
      );

      await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).resolves.toEqual({
        headline: 'from fallback',
      });
      expect(server?.requests).toHaveLength(1);
      expect(answered).toHaveBeenCalledOnce();
      expect(llm.getCircuitState()).toBe('closed');
      expect(failures).toMatchObject([
        {
          usage: { promptTokens: 12 },
          error: { type: 'validation', code: 'schema_enforcement_failed' },
        },
      ]);
    });

    it('fails a stream with its own code, and still reports what it used', async () => {
      const { llm, failures } = await structured(
        [
          {
            raw: await bedrockEventStreamRaw(
              refusalEvents('schema_enforcement_failed', '{"headline":""}'),
            ),
          },
        ],
        { model: 'anthropic.claude-opus-5-6', maxRetries: 3 },
      );

      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonSchema: summarySchema,
        stream: true,
      });

      // Like a parse failure: the chunks end cleanly and only finalResult rejects.
      await collect(chunks);
      await expect(finalResult).rejects.toMatchObject({ code: 'schema_enforcement_failed' });
      expect(failures).toMatchObject([{ usage: { promptTokens: 12 } }]);
    });

    it('fails a forced tool stream with no tool block with its own code', async () => {
      const { llm, failures } = await structured(
        [{ raw: await bedrockEventStreamRaw(refusalEvents('schema_enforcement_failed')) }],
        { model: 'anthropic.claude-test', maxRetries: 3 },
      );

      const { finalResult } = await llm.call({
        userContent: 'hi',
        jsonSchema: summarySchema,
        stream: true,
      });
      await finalResult;

      expect(server?.requests).toHaveLength(1);
      expect(failures).toMatchObject([{ error: { code: 'schema_enforcement_failed' } }]);
    });

    it('sends a stream with no content to a fallback that can stream', async () => {
      const { llm, streamed } = await structured(
        [{ raw: await bedrockEventStreamRaw(refusalEvents('schema_enforcement_failed')) }],
        { model: 'anthropic.claude-opus-5-6', maxRetries: 3 },
      );

      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonSchema: summarySchema,
        stream: true,
      });
      await collect(chunks);

      await expect(finalResult).resolves.toEqual({ headline: 'from fallback' });
      expect(server?.requests).toHaveLength(1);
      expect(streamed).toHaveBeenCalledOnce();
    });
  });

  describe('a forced json_schema tool that was cut off', () => {
    it('is retried as truncated when part of its input came', async () => {
      const { llm, answered, failures } = await structured(
        [
          { body: reply('max_tokens', [toolUse({ headline: 'Half a' })]) },
          { body: reply('tool_use', [toolUse({ headline: 'Whole answer' })]) },
        ],
        { model: 'anthropic.claude-test', maxRetries: 1 },
      );

      await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).resolves.toEqual({
        headline: 'Whole answer',
      });
      expect(answered).not.toHaveBeenCalled();
      expect(failures).toMatchObject([{ error: { type: 'parse', code: 'response_truncated' } }]);
    });
  });

  describe('with a parseJson that repairs broken JSON', () => {
    /** Closes what was left open, as a lenient parser does. */
    const parseJson = (text: string) => JSON.parse(text.endsWith('}') ? text : `${text}}`);

    it.each([
      ['max_tokens', { headline: 'Half a' }, 'response_truncated'],
      ['max_tokens', {}, 'response_truncated'],
      ['model_context_window_exceeded', { headline: 'Half a' }, undefined],
      ['model_context_window_exceeded', {}, undefined],
    ])('still fails a forced tool cut off at %s with input %j', async (stopReason, input, code) => {
      const { llm, answered, failures } = await structured(
        [{ body: reply(stopReason, [toolUse(input)]) }],
        { model: 'anthropic.claude-test', maxRetries: 0, parseJson },
      );

      const error = await llm
        .call({ userContent: 'hi', jsonSchema: summarySchema })
        .catch((thrown: unknown) => thrown);

      expect(error).toMatchObject({ type: 'parse', code });
      expect(answered).not.toHaveBeenCalled();
      expect(llm.getCircuitState()).toBe('closed');
      expect(failures).toMatchObject([{ usage: { promptTokens: 12 }, error: { code } }]);
    });

    it.each([
      ['max_tokens', 'response_truncated'],
      ['model_context_window_exceeded', undefined],
    ])('fails a stream cut off at %s after part of its input', async (stopReason, code) => {
      const lenient = vi.fn(parseJson);
      const { llm, streamed, failures } = await structured(
        [
          {
            raw: await bedrockEventStreamRaw([
              { eventType: 'messageStart', payload: { role: 'assistant' } },
              {
                eventType: 'contentBlockStart',
                payload: {
                  contentBlockIndex: 0,
                  start: { toolUse: { toolUseId: 'tu_1', name: 'Summary' } },
                },
              },
              {
                eventType: 'contentBlockDelta',
                payload: {
                  contentBlockIndex: 0,
                  delta: { toolUse: { input: '{"headline":"Half a"' } },
                },
              },
              { eventType: 'messageStop', payload: { stopReason } },
              { eventType: 'metadata', payload: { usage } },
            ]),
          },
        ],
        { model: 'anthropic.claude-test', maxRetries: 2, parseJson: lenient },
      );

      const { finalResult } = await llm.call({
        userContent: 'hi',
        jsonSchema: summarySchema,
        stream: true,
      });

      await expect(finalResult).rejects.toMatchObject({ type: 'parse', code });
      expect(lenient).not.toHaveBeenCalled();
      expect(streamed).not.toHaveBeenCalled();
      expect(server?.requests).toHaveLength(1);
      expect(llm.getCircuitState()).toBe('closed');
      expect(failures).toMatchObject([{ usage: { promptTokens: 12 }, error: { code } }]);
    });

    it('is still used for an answer that was not cut off', async () => {
      const lenient = vi.fn(parseJson);
      const { llm } = await structured(
        [{ body: reply('tool_use', [toolUse({ headline: 'Whole answer' })]) }],
        { model: 'anthropic.claude-test', maxRetries: 0, parseJson: lenient },
      );

      await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).resolves.toEqual({
        headline: 'Whole answer',
      });
      expect(lenient).toHaveBeenCalledOnce();
    });
  });

  it('counts an empty input cut off at max_tokens as truncated, leaving the circuit closed', async () => {
    const input = {};
    const stopReason = 'max_tokens';
    const { llm, failures } = await structured([{ body: reply(stopReason, [toolUse(input)]) }], {
      model: 'anthropic.claude-test',
      maxRetries: 0,
    });

    await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).rejects.toMatchObject({
      type: 'parse',
      code: 'response_truncated',
    });
    expect(llm.getCircuitState()).toBe('closed');
    expect(failures).toMatchObject([{ error: { code: 'response_truncated' } }]);
  });

  it.each([100, 'text', null, true])(
    'treats a cut off input of %j as cut off before any output',
    async (input) => {
      const { llm, failures } = await structured(
        [{ body: reply('max_tokens', [toolUse(input)]) }],
        {
          model: 'anthropic.claude-test',
          maxRetries: 0,
        },
      );

      await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).resolves.toEqual({
        headline: 'from fallback',
      });
      expect(failures).toMatchObject([{ error: { type: 'api', code: 'response_truncated' } }]);
      expect(llm.getCircuitState()).toBe('closed');
    },
  );

  describe('cut off with nothing usable', () => {
    const start = { eventType: 'messageStart', payload: { role: 'assistant' } };
    const end = (stopReason: string) => [
      { eventType: 'messageStop', payload: { stopReason } },
      { eventType: 'metadata', payload: { usage } },
    ];
    /** A forced tool block that opened and sent no JSON. */
    const openTool = (stopReason: string) => [
      start,
      {
        eventType: 'contentBlockStart',
        payload: {
          contentBlockIndex: 0,
          start: { toolUse: { toolUseId: 'tu_1', name: 'Summary' } },
        },
      },
      ...end(stopReason),
    ];
    const thinkingOnly = (stopReason: string) => [
      start,
      {
        eventType: 'contentBlockDelta',
        payload: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'hm' } } },
      },
      { eventType: 'contentBlockStop', payload: { contentBlockIndex: 0 } },
      ...end(stopReason),
    ];
    const thinking = { reasoningContent: { reasoningText: { text: 'hm', signature: 'sig' } } };
    const forced = 'anthropic.claude-test';
    const native = 'anthropic.claude-opus-5-6';

    describe.each(['max_tokens', 'model_context_window_exceeded'])('at %s', (stopReason) => {
      it.each([
        ['no tool', forced, false, reply(stopReason, [])],
        ['no input', forced, false, reply(stopReason, [toolUse(undefined)])],
        ['only thinking', native, false, reply(stopReason, [thinking])],
        ['no tool block', forced, true, refusalEvents(stopReason)],
        ['a tool block with no JSON', forced, true, openTool(stopReason)],
        ['only thinking', native, true, thinkingOnly(stopReason)],
      ])(
        'retries, then goes to the fallback with %s on %s (stream %s)',
        async (_, model, stream, response) => {
          const { llm, answered, streamed, failures } = await structured(
            [
              Array.isArray(response)
                ? { raw: await bedrockEventStreamRaw(response) }
                : { body: response },
            ],
            {
              model,
              maxRetries: 1,
              // Repairs anything into an object, which must never stand in for an answer.
              parseJson: (text) => (text.endsWith('}') ? JSON.parse(text) : {}),
            },
          );

          const result = await llm.call({ userContent: 'hi', jsonSchema: summarySchema, stream });
          const value =
            stream && typeof result === 'object' && result && 'finalResult' in result
              ? await result.finalResult
              : result;

          expect(value).toEqual({ headline: 'from fallback' });
          expect(server?.requests).toHaveLength(2);
          expect(stream ? streamed : answered).toHaveBeenCalledOnce();

          if (model !== forced) return;
          // The provider answered fine, so one failed call must not open the circuit.
          expect(llm.getCircuitState()).toBe('closed');
          expect(failures).toMatchObject([
            { usage: { promptTokens: 12 }, error: { type: 'api', code: 'response_truncated' } },
            { usage: { promptTokens: 12 }, error: { type: 'api', code: 'response_truncated' } },
          ]);
        },
      );
    });
  });

  describe('model_context_window_exceeded', () => {
    it.each([
      ['partly filled', { headline: 'Half a' }],
      ['empty', {}],
    ])('fails a forced tool whose input is %s once, as a parse error', async (_, input) => {
      const { llm, answered, failures } = await structured(
        [{ body: reply('model_context_window_exceeded', [toolUse(input)]) }],
        { model: 'anthropic.claude-test', maxRetries: 2 },
      );

      const error = await llm
        .call({ userContent: 'hi', jsonSchema: summarySchema })
        .catch((thrown: unknown) => thrown);

      expect(error).toMatchObject({ type: 'parse', code: undefined });
      expect(server?.requests).toHaveLength(1);
      expect(answered).not.toHaveBeenCalled();
      expect(failures).toHaveLength(1);
    });
  });

  describe('a cutoff with native structured output, plain text or real tool calls', () => {
    const lookup = {
      name: 'lookup',
      description: 'Looks up',
      parameters: { type: 'object', properties: {} },
    };
    const events = (stopReason: string, content: Array<{ text?: string; tool?: boolean }>) => [
      { eventType: 'messageStart', payload: { role: 'assistant' } },
      ...content.flatMap((block, contentBlockIndex) => [
        ...(block.tool
          ? [
              {
                eventType: 'contentBlockStart',
                payload: {
                  contentBlockIndex,
                  start: { toolUse: { toolUseId: 'tu_1', name: 'lookup' } },
                },
              },
              {
                eventType: 'contentBlockDelta',
                payload: { contentBlockIndex, delta: { toolUse: { input: '{}' } } },
              },
            ]
          : [
              {
                eventType: 'contentBlockDelta',
                payload: { contentBlockIndex, delta: { text: block.text } },
              },
            ]),
        { eventType: 'contentBlockStop', payload: { contentBlockIndex } },
      ]),
      { eventType: 'messageStop', payload: { stopReason } },
      { eventType: 'metadata', payload: { usage } },
    ];

    async function outcome(
      stream: boolean,
      stopReason: string,
      content: Array<{ text?: string; tool?: boolean }>,
      call: Record<string, unknown>,
    ) {
      server = await startRealSdkServer([
        stream
          ? { raw: await bedrockEventStreamRaw(events(stopReason, content)) }
          : {
              body: reply(
                stopReason,
                content.map((block) =>
                  block.tool ? toolUseBlock : { text: block.text as string },
                ),
              ),
            },
      ]);
      const llm = new VernLLM({
        client: fromBedrock(clientFor(server)),
        model: 'anthropic.claude-opus-5-6',
        maxRetries: 0,
        circuitBreaker: { threshold: 1 },
      });

      try {
        const result: unknown = await llm.call({ userContent: 'hi', ...call, stream } as never);
        const value = stream
          ? await (result as { finalResult: Promise<unknown> }).finalResult
          : result;
        return { value, state: llm.getCircuitState() };
      } catch (error) {
        const { type, code } = error as LLMError;
        return { error: { type, code }, state: llm.getCircuitState() };
      } finally {
        await server.close();
        server = undefined;
      }
    }

    const toolUseBlock = { toolUse: { toolUseId: 'tu_1', name: 'lookup', input: {} } };
    const json = { jsonSchema: { name: 'Summary', schema: { type: 'object' } } };
    const truncated = { error: { type: 'api', code: 'response_truncated' }, state: 'closed' };
    const partial = { error: { type: 'parse', code: undefined }, state: 'closed' };
    const calls = {
      value: {
        type: 'tool_calls',
        toolCalls: [expect.objectContaining({ name: 'lookup', arguments: {} })],
      },
      state: 'closed',
    };
    const full = 'model_context_window_exceeded';

    it.each([
      ['complete JSON', full, [{ text: '{"a":1}' }], json, partial],
      [
        'complete JSON',
        'max_tokens',
        [{ text: '{"a":1}' }],
        json,
        { error: { type: 'parse', code: 'response_truncated' }, state: 'closed' },
      ],
      ['nothing', full, [], json, truncated],
      ['nothing', full, [], {}, truncated],
      ['blank text', full, [{ text: '  ' }], {}, truncated],
      ['plain text', full, [{ text: 'Partial' }], {}, { value: 'Partial', state: 'closed' }],
      ['a tool call', full, [{ tool: true }], { tools: [lookup] }, calls],
      ['a tool call', full, [{ tool: true }], { tools: [lookup], ...json }, calls],
      ['a tool call', 'max_tokens', [{ tool: true }], { tools: [lookup], ...json }, calls],
    ])('treats %s at %s the same plain and streamed (%#)', async (...row) => {
      const [, stopReason, content, call, expected] = row;

      for (const stream of [false, true]) {
        expect(await outcome(stream, stopReason, content, call)).toEqual(expected);
      }
    });
  });
});
