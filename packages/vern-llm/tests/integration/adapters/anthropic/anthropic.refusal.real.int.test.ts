import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fromAnthropic } from '../../../../src/adapters/claude/index.js';
import { VernLLM } from '../../../../src/vernLLM.js';
import { drain } from '../../../helpers.js';
import { sseRaw, startRealSdkServer, type RealSdkServer } from '../../../realSdkServer.js';

import type { CallMeta, LLMError, TokenUsage } from '../../../../src/types/index.js';

describe('Anthropic stop reasons that fail a call (real @anthropic-ai/sdk client)', () => {
  let server: RealSdkServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  const message = (content: unknown[], stopReason: string) => ({
    id: 'msg_refusal',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 6 },
  });

  const refusalStream = (stopReason: string, text?: string) =>
    sseRaw([
      {
        event: 'message_start',
        data: { type: 'message_start', message: { usage: { input_tokens: 12 } } },
      },
      ...(text
        ? [
            {
              event: 'content_block_start',
              data: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            },
            {
              event: 'content_block_delta',
              data: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text },
              },
            },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          ]
        : []),
      {
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { output_tokens: 6 },
        },
      },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]);

  /** A primary that refuses, and a fallback that must not be called. */
  async function withFallback(response: Parameters<typeof startRealSdkServer>[0][number]) {
    server = await startRealSdkServer([response]);
    const fallbackServer = await startRealSdkServer([
      { body: message([{ type: 'text', text: 'from fallback' }], 'end_turn') },
    ]);

    const llm = new VernLLM({
      client: fromAnthropic(
        new Anthropic({ apiKey: 'test-key', baseURL: server.url, maxRetries: 0 }),
      ),
      model: 'claude-test',
      maxRetries: 3,
      fallback: {
        client: fromAnthropic(
          new Anthropic({ apiKey: 'test-key', baseURL: fallbackServer.url, maxRetries: 0 }),
        ),
        model: 'claude-fallback',
      },
    });

    return { llm, fallbackServer };
  }

  it('fails once as model_refused when stop_reason is refusal with no content', async () => {
    const { llm, fallbackServer } = await withFallback({ body: message([], 'refusal') });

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
  });

  it('fails once as model_refused on a stream that ends in a refusal with no content', async () => {
    const { llm, fallbackServer } = await withFallback({ raw: refusalStream('refusal') });

    try {
      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonMode: false,
        stream: true,
      });

      await expect(drain(chunks)).rejects.toMatchObject({ code: 'model_refused' });
      await expect(finalResult).rejects.toMatchObject({ code: 'model_refused' });
      expect(server?.requests).toHaveLength(1);
      expect(fallbackServer.requests).toHaveLength(0);
    } finally {
      await fallbackServer.close();
    }
  });

  const toolUse = (input: unknown) => ({ type: 'tool_use', id: 'tu_1', name: 'Summary', input });

  const summarySchema = {
    name: 'Summary',
    schema: { type: 'object', properties: { headline: { type: 'string' } } },
  };

  it('fails as model_refused, not a missing tool, when a forced json_schema tool is refused', async () => {
    const { llm, fallbackServer } = await withFallback({ body: message([], 'refusal') });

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
    const { llm, fallbackServer } = await withFallback({ raw: refusalStream('refusal') });

    try {
      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonSchema: summarySchema,
        stream: true,
      });

      await expect(drain(chunks)).rejects.toMatchObject({ code: 'model_refused' });
      await expect(finalResult).rejects.toMatchObject({ code: 'model_refused' });
      expect(server?.requests).toHaveLength(1);
      expect(fallbackServer.requests).toHaveLength(0);
    } finally {
      await fallbackServer.close();
    }
  });

  it('still reports a missing forced tool when the stop reason is not a refusal', async () => {
    server = await startRealSdkServer([
      { body: message([{ type: 'text', text: 'no tool here' }], 'end_turn') },
    ]);
    const llm = new VernLLM({
      client: fromAnthropic(
        new Anthropic({ apiKey: 'test-key', baseURL: server.url, maxRetries: 0 }),
      ),
      model: 'claude-test',
      maxRetries: 0,
    });

    await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).rejects.toMatchObject({
      type: 'validation',
    });
  });

  it('returns a partial answer that ends in a refusal', async () => {
    server = await startRealSdkServer([
      { body: message([{ type: 'text', text: 'Partial answer.' }], 'refusal') },
    ]);
    const llm = new VernLLM({
      client: fromAnthropic(
        new Anthropic({ apiKey: 'test-key', baseURL: server.url, maxRetries: 0 }),
      ),
      model: 'claude-test',
    });

    const meta: { current?: CallMeta } = {};

    await expect(llm.call({ userContent: 'hi', jsonMode: false, meta })).resolves.toBe(
      'Partial answer.',
    );
    expect(meta.current?.finishReason).toBe('refusal');
  });

  it('returns streamed text that ends in a refusal', async () => {
    server = await startRealSdkServer([{ raw: refusalStream('refusal', 'Partial answer.') }]);
    const llm = new VernLLM({
      client: fromAnthropic(
        new Anthropic({ apiKey: 'test-key', baseURL: server.url, maxRetries: 0 }),
      ),
      model: 'claude-test',
    });

    const meta: { current?: CallMeta } = {};

    const { chunks, finalResult } = await llm.call({
      userContent: 'hi',
      jsonMode: false,
      stream: true,
      meta,
    });
    await drain(chunks);

    await expect(finalResult).resolves.toBe('Partial answer.');
    expect(meta.current?.finishReason).toBe('refusal');
  });

  it('leaves other stop reasons with no content as empty_response', async () => {
    server = await startRealSdkServer([{ body: message([], 'end_turn') }]);
    const llm = new VernLLM({
      client: fromAnthropic(
        new Anthropic({ apiKey: 'test-key', baseURL: server.url, maxRetries: 0 }),
      ),
      model: 'claude-test',
      maxRetries: 0,
    });

    await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toMatchObject({
      code: 'empty_response',
    });
  });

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
      client: fromAnthropic(
        new Anthropic({ apiKey: 'test-key', baseURL: server.url, maxRetries: 0 }),
      ),
      ...options,
      baseDelayMs: 0,
      circuitBreaker: { threshold: 1 },
      fallback: {
        client: { chat: { completions: { create: answered, createStream: streamed } } },
        model: 'other',
      },
      onUsageFailure: (usage, error) => failures.push({ usage, error }),
    });

    return { llm, answered, streamed, failures };
  }

  describe('schema_enforcement_failed', () => {
    const native = { model: 'claude-opus-5-6', maxRetries: 3 };

    it.each([
      ['no content', []],
      ['JSON cut short', [{ type: 'text', text: '{"headline":"par' }]],
      ['JSON that parses', [{ type: 'text', text: '{"headline":""}' }]],
      ['a leftover tool call', [{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} }]],
    ])('goes straight to the fallback with %s', async (_, content) => {
      const { llm, answered, failures } = await structured(
        [{ body: message(content, 'schema_enforcement_failed') }],
        native,
      );

      await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).resolves.toEqual({
        headline: 'from fallback',
      });
      expect(server?.requests).toHaveLength(1);
      expect(answered).toHaveBeenCalledOnce();
      expect(llm.getCircuitState()).toBe('closed');
      expect(failures).toMatchObject([
        {
          usage: { promptTokens: 12, completionTokens: 6 },
          error: { type: 'validation', code: 'schema_enforcement_failed' },
        },
      ]);
    });

    it('fails with its own code when a forced tool never matched', async () => {
      const { llm, failures } = await structured(
        [{ body: message([], 'schema_enforcement_failed') }],
        { model: 'claude-test', maxRetries: 3 },
      );

      await llm.call({ userContent: 'hi', jsonSchema: summarySchema });

      expect(server?.requests).toHaveLength(1);
      expect(failures).toMatchObject([{ error: { code: 'schema_enforcement_failed' } }]);
    });

    it.each(['claude-opus-5-6', 'claude-test'])(
      'sends a stream with no content to a fallback that can stream, on %s',
      async (model) => {
        const { llm, streamed, failures } = await structured(
          [{ raw: refusalStream('schema_enforcement_failed') }],
          { model, maxRetries: 3 },
        );

        const { chunks, finalResult } = await llm.call({
          userContent: 'hi',
          jsonSchema: summarySchema,
          stream: true,
        });
        await drain(chunks);

        await expect(finalResult).resolves.toEqual({ headline: 'from fallback' });
        expect(server?.requests).toHaveLength(1);
        expect(streamed).toHaveBeenCalledOnce();
        expect(llm.getCircuitState()).toBe('closed');
        expect(failures).toMatchObject([
          { usage: { promptTokens: 12, completionTokens: 6 }, error: { type: 'validation' } },
        ]);
      },
    );

    it('fails a stream whose text had already reached the caller', async () => {
      const { llm, failures } = await structured(
        [{ raw: refusalStream('schema_enforcement_failed', '{"headline":""}') }],
        native,
      );

      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonSchema: summarySchema,
        stream: true,
      });

      // Like a parse failure: the chunks end cleanly and only finalResult rejects.
      await drain(chunks);
      await expect(finalResult).rejects.toMatchObject({ code: 'schema_enforcement_failed' });
      expect(llm.getCircuitState()).toBe('closed');
      expect(failures).toMatchObject([{ usage: { completionTokens: 6 } }]);
    });
  });

  describe('a forced json_schema tool that was cut off', () => {
    it('is retried as truncated when part of its input came', async () => {
      const { llm, answered, failures } = await structured(
        [
          { body: message([toolUse({ headline: 'Half a' })], 'max_tokens') },
          { body: message([toolUse({ headline: 'Whole answer' })], 'tool_use') },
        ],
        { model: 'claude-test', maxRetries: 1 },
      );

      await expect(llm.call({ userContent: 'hi', jsonSchema: summarySchema })).resolves.toEqual({
        headline: 'Whole answer',
      });
      expect(answered).not.toHaveBeenCalled();
      expect(failures).toMatchObject([
        { usage: { completionTokens: 6 }, error: { type: 'parse', code: 'response_truncated' } },
      ]);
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
        [{ body: message([toolUse(input)], stopReason) }],
        { model: 'claude-test', maxRetries: 0, parseJson },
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
            raw: sseRaw([
              {
                event: 'message_start',
                data: { type: 'message_start', message: { usage: { input_tokens: 12 } } },
              },
              {
                event: 'content_block_start',
                data: { type: 'content_block_start', index: 0, content_block: toolUse({}) },
              },
              {
                event: 'content_block_delta',
                data: {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'input_json_delta', partial_json: '{"headline":"Half a"' },
                },
              },
              {
                event: 'message_delta',
                data: {
                  type: 'message_delta',
                  delta: { stop_reason: stopReason, stop_sequence: null },
                  usage: { output_tokens: 6 },
                },
              },
              { event: 'message_stop', data: { type: 'message_stop' } },
            ]),
          },
        ],
        { model: 'claude-test', maxRetries: 2, parseJson: lenient },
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
        [{ body: message([toolUse({ headline: 'Whole answer' })], 'tool_use') }],
        { model: 'claude-test', maxRetries: 0, parseJson: lenient },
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
    const { llm, failures } = await structured([{ body: message([toolUse(input)], stopReason) }], {
      model: 'claude-test',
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
        [{ body: message([toolUse(input)], 'max_tokens') }],
        {
          model: 'claude-test',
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
    /** A stream with one content block that got no deltas, such as a tool block with no JSON. */
    const openBlockStream = (block: unknown, stopReason: string) =>
      sseRaw([
        {
          event: 'message_start',
          data: { type: 'message_start', message: { usage: { input_tokens: 12 } } },
        },
        {
          event: 'content_block_start',
          data: { type: 'content_block_start', index: 0, content_block: block },
        },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: 6 },
          },
        },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);

    const thinking = { type: 'thinking', thinking: 'hm', signature: 'sig' };
    const forced = 'claude-test';
    const native = 'claude-opus-5-6';

    describe.each(['max_tokens', 'model_context_window_exceeded'])('at %s', (stopReason) => {
      it.each([
        ['no tool', forced, false, { body: message([], stopReason) }],
        ['no input', forced, false, { body: message([toolUse(undefined)], stopReason) }],
        ['only thinking', native, false, { body: message([thinking], stopReason) }],
        ['no tool block', forced, true, { raw: refusalStream(stopReason) }],
        [
          'a tool block with no JSON',
          forced,
          true,
          { raw: openBlockStream(toolUse({}), stopReason) },
        ],
        ['only thinking', native, true, { raw: openBlockStream(thinking, stopReason) }],
      ])(
        'retries, then goes to the fallback with %s on %s (stream %s)',
        async (_, model, stream, response) => {
          const { llm, answered, streamed, failures } = await structured([response], {
            model,
            maxRetries: 1,
            // Repairs anything into an object, which must never stand in for an answer.
            parseJson: (text) => (text.endsWith('}') ? JSON.parse(text) : {}),
          });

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
        [
          {
            body: message([toolUse(input)], 'model_context_window_exceeded'),
          },
        ],
        { model: 'claude-test', maxRetries: 2 },
      );

      const error = await llm
        .call({ userContent: 'hi', jsonSchema: summarySchema })
        .catch((thrown: unknown) => thrown);

      expect(error).toMatchObject({ type: 'parse', code: undefined });
      expect(server?.requests).toHaveLength(1);
      expect(answered).not.toHaveBeenCalled();
      expect(failures).toHaveLength(1);
    });

    it('returns text, with finishReason other', async () => {
      const { llm } = await structured(
        [{ body: message([{ type: 'text', text: 'Partial' }], 'model_context_window_exceeded') }],
        { model: 'claude-test', maxRetries: 2 },
      );
      const meta: { current?: CallMeta } = {};

      await expect(llm.call({ userContent: 'hi', meta })).resolves.toBe('Partial');
      expect(meta.current?.finishReason).toBe('other');
    });
  });

  it.each([
    ['schema_enforcement_failed', false],
    ['schema_enforcement_failed', true],
    ['max_tokens', false],
    ['max_tokens', true],
  ])('never caches an answer that stopped on %s (stream %s)', async (stopReason, stream) => {
    server = await startRealSdkServer([
      stream
        ? { raw: refusalStream(stopReason, '{"headline":"par') }
        : { body: message([toolUse({ headline: 'Half a' })], stopReason) },
    ]);
    const llm = new VernLLM({
      client: fromAnthropic(
        new Anthropic({ apiKey: 'test-key', baseURL: server.url, maxRetries: 0 }),
      ),
      model: 'claude-test',
      maxRetries: 0,
    });
    const run = async () => {
      const result = await llm.cachedCall({
        cacheKey: 'summary',
        ttl: 60_000,
        call: { userContent: 'hi', jsonSchema: summarySchema, stream },
      });
      if (typeof result === 'object' && result && 'finalResult' in result) {
        await result.finalResult;
      }
    };

    await expect(run()).rejects.toBeInstanceOf(Error);
    await expect(run()).rejects.toBeInstanceOf(Error);
    expect(server.requests).toHaveLength(2);
  });

  describe('a cutoff with native structured output, plain text or real tool calls', () => {
    type Block = { type: 'text'; text: string } | { type: 'tool_use' };
    const lookup = {
      name: 'lookup',
      description: 'Looks up',
      parameters: { type: 'object', properties: {} },
    };
    const toolBlock = { type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} };
    const events = (stopReason: string, content: Block[]) =>
      sseRaw(
        [
          { type: 'message_start', message: { usage: { input_tokens: 12 } } },
          ...content.flatMap((block, index) => [
            {
              type: 'content_block_start',
              index,
              content_block: block.type === 'text' ? { type: 'text', text: '' } : toolBlock,
            },
            {
              type: 'content_block_delta',
              index,
              delta:
                block.type === 'text'
                  ? { type: 'text_delta', text: block.text }
                  : { type: 'input_json_delta', partial_json: '{}' },
            },
            { type: 'content_block_stop', index },
          ]),
          {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: 6 },
          },
          { type: 'message_stop' },
        ].map((data) => ({ event: data.type, data })),
      );

    async function outcome(
      stream: boolean,
      stopReason: string,
      content: Block[],
      call: Record<string, unknown>,
    ) {
      server = await startRealSdkServer([
        stream
          ? { raw: events(stopReason, content) }
          : {
              body: message(
                content.map((block) => (block.type === 'text' ? block : toolBlock)),
                stopReason,
              ),
            },
      ]);
      const llm = new VernLLM({
        client: fromAnthropic(
          new Anthropic({ apiKey: 'test-key', baseURL: server.url, maxRetries: 0 }),
        ),
        model: 'claude-opus-5-6',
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

    const text = (value: string): Block => ({ type: 'text', text: value });
    const tool: Block = { type: 'tool_use' };
    const json = { jsonSchema: summarySchema };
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
      ['complete JSON', full, [text('{"a":1}')], json, partial],
      [
        'complete JSON',
        'max_tokens',
        [text('{"a":1}')],
        json,
        { error: { type: 'parse', code: 'response_truncated' }, state: 'closed' },
      ],
      ['nothing', full, [], json, truncated],
      ['nothing', full, [], {}, truncated],
      ['blank text', full, [text('  ')], {}, truncated],
      ['plain text', full, [text('Partial')], {}, { value: 'Partial', state: 'closed' }],
      ['a tool call', full, [tool], { tools: [lookup] }, calls],
      ['a tool call', full, [tool], { tools: [lookup], ...json }, calls],
      ['a tool call', 'max_tokens', [tool], { tools: [lookup], ...json }, calls],
    ])('treats %s at %s the same plain and streamed (%#)', async (...row) => {
      const [, stopReason, content, call, expected] = row;

      for (const stream of [false, true]) {
        expect(await outcome(stream, stopReason, content, call)).toEqual(expected);
      }
    });
  });
});
