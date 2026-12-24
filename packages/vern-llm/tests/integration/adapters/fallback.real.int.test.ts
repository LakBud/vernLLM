import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { fromAnthropic } from '../../../src/adapters/claude/index.js';
import { fromGemini } from '../../../src/adapters/gemini/index.js';
import { fromOpenAICompatible } from '../../../src/adapters/openai/index.js';
import {
  defaultFallbackOn,
  FallbackExhaustedError,
  type LLMError,
  type VernLLMEvent,
} from '../../../src/types/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { drain } from '../../helpers.js';
import { sseRaw, startRealSdkServer, type RealSdkServer } from '../../realSdkServer.js';

/**
 * Exercises `VernLLMOptions.fallback` end to end against *real* SDK client
 * instances for every provider adapter VernLLM ships, each pointed at its
 * own local mock server instead of a real API. Unlike `fallback.unit.test.ts`
 * (hand-rolled `LLMClient` mocks proving the fallback *mechanism*), this
 * proves the mechanism actually composes with each real adapter's own
 * request serialization and response/error parsing, one provider target at
 * a time, exactly as a caller mixing real providers in `fallback` would.
 */
describe('VernLLM fallback, real SDK clients across providers', () => {
  const servers: RealSdkServer[] = [];

  afterEach(async () => {
    // Snapshot and clear before awaiting: if a close() rejects, the array is
    // already reset and `allSettled` (rather than `all`) means the rest of
    // the servers still get their close() called instead of one failure
    // aborting cleanup for the others.
    const toClose = servers.splice(0, servers.length);
    await Promise.allSettled(toClose.map((s) => s.close()));
  });

  async function mockServer(...responses: Parameters<typeof startRealSdkServer>[0]) {
    const server = await startRealSdkServer(responses);
    servers.push(server);
    return server;
  }

  it(
    'falls over OpenAI -> Anthropic -> Gemini, each a real SDK client, and ' +
      'answers from whichever target actually succeeds',
    async () => {
      // Primary: real OpenAI SDK client, fails.
      const openaiServer = await mockServer({
        status: 500,
        body: { error: { message: 'openai down', type: 'server_error' } },
      });
      const openai = new OpenAI({
        apiKey: 'test-key',
        baseURL: `${openaiServer.url}/v1`,
        maxRetries: 0,
      });

      // Fallback 1: real Anthropic SDK client, fails.
      const anthropicServer = await mockServer({
        status: 500,
        body: { type: 'error', error: { type: 'api_error', message: 'anthropic down' } },
      });
      const anthropic = new Anthropic({
        apiKey: 'test-key',
        baseURL: anthropicServer.url,
        maxRetries: 0,
      });

      // Fallback 2: real Google GenAI SDK client, succeeds.
      const geminiServer = await mockServer({
        body: {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'answer from Gemini' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
        },
      });
      const gemini = new GoogleGenAI({
        apiKey: 'test-key',
        httpOptions: { baseUrl: geminiServer.url },
      });

      const meta: { current?: import('../../../src/types/index.js').CallMeta } = {};

      const llm = new VernLLM({
        client: fromOpenAICompatible(openai),
        model: 'gpt-test',
        name: 'openai',
        maxRetries: 0,
        fallback: [
          { client: fromAnthropic(anthropic), model: 'claude-test', name: 'anthropic' },
          {
            client: fromGemini(gemini),
            model: 'gemini-test',
            name: 'gemini',
          },
        ],
      });

      const result = await llm.call({ userContent: "What's the answer?", jsonMode: false, meta });

      expect(result).toBe('answer from Gemini');

      // Every earlier target was actually tried, exactly once each, real
      // wire round-trip and all, before the chain reached Gemini.
      expect(openaiServer.requests).toHaveLength(1);
      expect(anthropicServer.requests).toHaveLength(1);
      expect(geminiServer.requests).toHaveLength(1);

      expect(meta.current).toMatchObject({
        provider: 'gemini',
        model: 'gemini-test',
        fallbackIndex: 1,
        usedFallback: true,
      });
    },
  );

  it('a real Anthropic SDK client as the sole primary answers directly, no fallback declared', async () => {
    const server = await mockServer({
      body: {
        id: 'msg_01',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'text', text: 'Paris is the capital of France.' }],
        usage: { input_tokens: 10, output_tokens: 6 },
      },
    });

    const anthropic = new Anthropic({ apiKey: 'test-key', baseURL: server.url });

    const llm = new VernLLM({ client: fromAnthropic(anthropic), model: 'claude-test' });

    const result = await llm.call({
      userContent: "What's the capital of France?",
      jsonMode: false,
    });

    expect(result).toBe('Paris is the capital of France.');
    expect(server.requests).toHaveLength(1);
  });

  it('a real OpenAI SDK client that succeeds skips a real Anthropic SDK client declared as fallback', async () => {
    const openaiServer = await mockServer({
      body: {
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: 'gpt-test',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok from primary' } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      },
    });
    const openai = new OpenAI({ apiKey: 'test-key', baseURL: `${openaiServer.url}/v1` });

    const anthropicServer = await mockServer({
      body: {
        id: 'msg_never',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'text', text: 'should never be reached' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    const anthropic = new Anthropic({ apiKey: 'test-key', baseURL: anthropicServer.url });

    const llm = new VernLLM({
      client: fromOpenAICompatible(openai),
      model: 'gpt-test',
      fallback: { client: fromAnthropic(anthropic), model: 'claude-test' },
    });

    const result = await llm.call({ userContent: 'hi', jsonMode: false });

    expect(result).toBe('ok from primary');
    expect(openaiServer.requests).toHaveLength(1);
    expect(anthropicServer.requests).toHaveLength(0);
  });

  it('a real OpenAI account with no credit falls over to Anthropic after one request', async () => {
    const openaiServer = await mockServer({
      status: 429,
      body: {
        error: {
          message: 'You exceeded your current quota.',
          type: 'insufficient_quota',
          param: null,
          code: 'insufficient_quota',
        },
      },
    });
    const openai = new OpenAI({
      apiKey: 'test-key',
      baseURL: `${openaiServer.url}/v1`,
      maxRetries: 0,
    });

    const anthropicServer = await mockServer({
      body: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'text', text: 'answer from Anthropic' }],
        usage: { input_tokens: 10, output_tokens: 4 },
      },
    });
    const anthropic = new Anthropic({ apiKey: 'test-key', baseURL: anthropicServer.url });
    const events: VernLLMEvent[] = [];

    const llm = new VernLLM({
      client: fromOpenAICompatible(openai),
      model: 'gpt-test',
      maxRetries: 3,
      baseDelayMs: 1,
      fallback: { client: fromAnthropic(anthropic), model: 'claude-test' },
      onEvent: (event) => events.push(event),
    });

    const result = await llm.call({ userContent: 'hi', jsonMode: false });

    expect(result).toBe('answer from Anthropic');
    // Not retried against the empty account, but still handed to the next target.
    expect(openaiServer.requests).toHaveLength(1);
    expect(events.find((event) => event.kind === 'fallback')).toMatchObject({
      error: { code: 'provider_quota_exhausted' },
    });
  });

  it('a `schema` call falls over from OpenAI to Anthropic with the same validated result', async () => {
    const openaiServer = await mockServer({
      status: 503,
      body: { error: { message: 'openai down', type: 'server_error' } },
    });
    const anthropicServer = await mockServer({
      body: {
        id: 'msg_01',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: '{"name":"Ada","skills":["math"]}' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    const llm = new VernLLM({
      client: fromOpenAICompatible(
        new OpenAI({ apiKey: 'k', baseURL: `${openaiServer.url}/v1`, maxRetries: 0 }),
      ),
      model: 'gpt-test',
      maxRetries: 0,
      fallback: {
        name: 'anthropic',
        client: fromAnthropic(
          new Anthropic({ apiKey: 'k', baseURL: anthropicServer.url, maxRetries: 0 }),
        ),
        model: 'claude-opus-5-5',
      },
    });

    const result = await llm.call({
      userContent: 'Extract the candidate.',
      schema: z.object({ name: z.string(), skills: z.array(z.string()).min(1) }),
    });

    expect(result).toEqual({ name: 'Ada', skills: ['math'] });
    expect(openaiServer.requests[0]!.body).toMatchObject({
      response_format: { type: 'json_object' },
    });
    expect(anthropicServer.requests[0]!.body).toMatchObject({
      messages: [{ role: 'user', content: 'Extract the candidate.' }],
      output_config: {
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              skills: { type: 'array', items: { type: 'string' } },
            },
            required: ['name', 'skills'],
            additionalProperties: false,
          },
        },
      },
    });
    expect(anthropicServer.requests[0]!.body).not.toHaveProperty('system');
  });

  it('a real OpenAI SDK stream-open failure falls over to a real Anthropic SDK stream', async () => {
    const openaiServer = await mockServer({
      status: 500,
      body: { error: { message: 'openai stream down', type: 'server_error' } },
    });
    const openai = new OpenAI({
      apiKey: 'test-key',
      baseURL: `${openaiServer.url}/v1`,
      maxRetries: 0,
    });

    const anthropicServer = await mockServer({
      raw: sseRaw([
        {
          event: 'message_start',
          data: { type: 'message_start', message: { usage: { input_tokens: 8 } } },
        },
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
            delta: { type: 'text_delta', text: 'streamed from Anthropic' },
          },
        },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 4 },
          },
        },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]),
    });
    const anthropic = new Anthropic({ apiKey: 'test-key', baseURL: anthropicServer.url });

    const llm = new VernLLM({
      client: fromOpenAICompatible(openai),
      model: 'gpt-test',
      maxRetries: 0,
      fallback: { client: fromAnthropic(anthropic), model: 'claude-test' },
    });

    const { chunks, finalResult } = await llm.call({
      userContent: 'hi',
      jsonMode: false,
      stream: true,
    });

    const collected = await drain(chunks);

    expect(
      collected.some((c) => c.type === 'text-delta' && c.delta === 'streamed from Anthropic'),
    ).toBe(true);
    await expect(finalResult).resolves.toBe('streamed from Anthropic');
    expect(openaiServer.requests).toHaveLength(1);
    expect(anthropicServer.requests).toHaveLength(1);
  });

  it('FallbackExhaustedError.attempts carries every real provider error, in order, when all three fail', async () => {
    const openaiServer = await mockServer({
      status: 500,
      body: { error: { message: 'openai down', type: 'server_error' } },
    });
    const openai = new OpenAI({
      apiKey: 'test-key',
      baseURL: `${openaiServer.url}/v1`,
      maxRetries: 0,
    });

    const anthropicServer = await mockServer({
      status: 500,
      body: { type: 'error', error: { type: 'api_error', message: 'anthropic down' } },
    });
    const anthropic = new Anthropic({
      apiKey: 'test-key',
      baseURL: anthropicServer.url,
      maxRetries: 0,
    });

    const geminiServer = await mockServer({
      status: 500,
      body: { error: { code: 500, message: 'gemini down', status: 'INTERNAL' } },
    });
    const gemini = new GoogleGenAI({
      apiKey: 'test-key',
      httpOptions: { baseUrl: geminiServer.url },
    });

    const llm = new VernLLM({
      client: fromOpenAICompatible(openai),
      model: 'gpt-test',
      name: 'openai',
      maxRetries: 0,
      fallback: [
        { client: fromAnthropic(anthropic), model: 'claude-test', name: 'anthropic' },
        {
          client: fromGemini(gemini),
          model: 'gemini-test',
          name: 'gemini',
        },
      ],
    });

    let caught: unknown;
    try {
      await llm.call({ userContent: 'hi', jsonMode: false });
    } catch (error) {
      caught = error;
    }

    const { FallbackExhaustedError } = await import('../../../src/types/index.js');
    expect(caught).toBeInstanceOf(FallbackExhaustedError);

    const exhausted = caught as InstanceType<typeof FallbackExhaustedError>;
    expect(exhausted.attempts.map((a) => a.provider)).toEqual(['openai', 'anthropic', 'gemini']);
    expect(exhausted.attempts.every((a) => a.error.type === 'api')).toBe(true);
  });

  describe('when the primary provider refuses', () => {
    const refusal = {
      id: 'chatcmpl-refusal',
      object: 'chat.completion',
      model: 'gpt-test',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: null, refusal: "I can't help with that." },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
    };

    async function refusingPrimary() {
      const openaiServer = await mockServer({ body: refusal });
      const anthropicServer = await mockServer({
        body: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          content: [{ type: 'text', text: 'answer from Anthropic' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 4 },
        },
      });

      return {
        openaiServer,
        anthropicServer,
        primary: {
          client: fromOpenAICompatible(
            new OpenAI({ apiKey: 'test-key', baseURL: `${openaiServer.url}/v1`, maxRetries: 0 }),
          ),
          model: 'gpt-test',
          name: 'openai',
        },
        secondary: {
          client: fromAnthropic(
            new Anthropic({ apiKey: 'test-key', baseURL: anthropicServer.url, maxRetries: 0 }),
          ),
          model: 'claude-test',
          name: 'anthropic',
        },
      };
    }

    it('stops after one request and never contacts the fallback target', async () => {
      const { openaiServer, anthropicServer, primary, secondary } = await refusingPrimary();

      const llm = new VernLLM({ ...primary, maxRetries: 3, fallback: [secondary] });

      await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toMatchObject({
        type: 'invalid_params',
        code: 'model_refused',
      });

      expect(openaiServer.requests).toHaveLength(1);
      expect(anthropicServer.requests).toHaveLength(0);
    });

    it('fails over once when fallbackOn asks for the next target on model_refused', async () => {
      const { openaiServer, anthropicServer, primary, secondary } = await refusingPrimary();

      const llm = new VernLLM({
        ...primary,
        maxRetries: 3,
        fallback: [secondary],
        fallbackOn: (error, context) =>
          error.code === 'model_refused' ? 'next' : defaultFallbackOn(error, context),
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: false })).resolves.toBe(
        'answer from Anthropic',
      );

      expect(openaiServer.requests).toHaveLength(1);
      expect(anthropicServer.requests).toHaveLength(1);
    });
  });

  describe('when the machine is offline', () => {
    const openaiAnswer = {
      body: {
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: 'gpt-test',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'back online' },
            finish_reason: 'stop',
          },
        ],
      },
    };

    /** A loopback URL nothing listens on, so every request fails to connect. */
    async function unreachableUrl() {
      const server = await startRealSdkServer([]);
      await server.close();
      return server.url;
    }

    const openaiTarget = (url: string) => ({
      client: fromOpenAICompatible(
        new OpenAI({ apiKey: 'test-key', baseURL: `${url}/v1`, maxRetries: 0 }),
      ),
      model: 'gpt-test',
      name: 'openai',
      circuitBreaker: { threshold: 1 },
    });

    const anthropicTarget = (url: string) => ({
      client: fromAnthropic(new Anthropic({ apiKey: 'test-key', baseURL: url, maxRetries: 0 })),
      model: 'claude-test',
      name: 'anthropic',
      circuitBreaker: { threshold: 1 },
    });

    function circuitOpens(events: VernLLMEvent[]) {
      return events
        .filter((event) => event.kind === 'circuit_state')
        .map((event) => event.provider);
    }

    it('fails as network_unavailable without opening any breaker, and answers once the network is back', async () => {
      const openaiUrl = await unreachableUrl();
      const events: VernLLMEvent[] = [];
      const llm = new VernLLM({
        ...openaiTarget(openaiUrl),
        maxRetries: 0,
        fallback: [anthropicTarget(await unreachableUrl())],
        onEvent: (event) => events.push(event),
      });

      for (let i = 0; i < 3; i++) {
        const error = await llm
          .call({ userContent: 'hi', jsonMode: false })
          .catch((err: unknown) => err);
        expect(error).toBeInstanceOf(FallbackExhaustedError);
        expect(error).toMatchObject({
          type: 'fallback_exhausted',
          code: 'network_unavailable',
          retryable: true,
        });
      }
      expect(circuitOpens(events)).toEqual([]);

      const back = await startRealSdkServer([openaiAnswer], Number(new URL(openaiUrl).port));
      servers.push(back);
      await expect(llm.call({ userContent: 'hi', jsonMode: false })).resolves.toBe('back online');
    });

    it('fails as network_unavailable when every stream fails to open', async () => {
      const llm = new VernLLM({
        ...openaiTarget(await unreachableUrl()),
        maxRetries: 0,
        fallback: [anthropicTarget(await unreachableUrl())],
      });

      await expect(
        llm.call({ userContent: 'hi', jsonMode: false, stream: true }),
      ).rejects.toMatchObject({ code: 'network_unavailable' });
    });

    it('counts the primary when only it is unreachable and the fallback answers', async () => {
      const anthropicServer = await mockServer({
        body: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          content: [{ type: 'text', text: 'answer from Anthropic' }],
          usage: { input_tokens: 10, output_tokens: 4 },
        },
      });
      const events: VernLLMEvent[] = [];
      const llm = new VernLLM({
        ...openaiTarget(await unreachableUrl()),
        maxRetries: 0,
        fallback: [anthropicTarget(anthropicServer.url)],
        onEvent: (event) => events.push(event),
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: false })).resolves.toBe(
        'answer from Anthropic',
      );
      expect(circuitOpens(events)).toEqual(['openai']);
    });

    it('counts both when the fallback answers with a server error', async () => {
      const anthropicServer = await mockServer({
        status: 500,
        body: { type: 'error', error: { type: 'api_error', message: 'anthropic down' } },
      });
      const events: VernLLMEvent[] = [];
      const llm = new VernLLM({
        ...openaiTarget(await unreachableUrl()),
        maxRetries: 0,
        fallback: [anthropicTarget(anthropicServer.url)],
        onEvent: (event) => events.push(event),
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toMatchObject({
        code: 'fallback_exhausted',
      });
      // The primary's deferred failure is recorded once the chain ends, so after the fallback's.
      expect(circuitOpens(events)).toEqual(['anthropic', 'openai']);
    });

    it('counts a lone target, since one failed connection cannot tell an outage apart', async () => {
      const events: VernLLMEvent[] = [];
      const llm = new VernLLM({
        ...openaiTarget(await unreachableUrl()),
        maxRetries: 0,
        onEvent: (event) => events.push(event),
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toMatchObject({
        type: 'network',
        code: 'connection_failed',
      });
      expect(circuitOpens(events)).toEqual(['openai']);
    });

    it('hands both half-open trials back uncounted, so each breaker admits a new probe', async () => {
      const serverError = {
        status: 500,
        body: { error: { message: 'down', type: 'server_error' } },
      };
      const openaiServer = await mockServer(serverError);
      const anthropicServer = await mockServer({
        status: 500,
        body: { type: 'error', error: { type: 'api_error', message: 'down' } },
      });
      const breaker = { threshold: 1, cooldownMs: 1 };
      const llm = new VernLLM({
        ...openaiTarget(openaiServer.url),
        circuitBreaker: breaker,
        maxRetries: 0,
        fallback: [{ ...anthropicTarget(anthropicServer.url), circuitBreaker: breaker }],
      });

      // The 500s open both breakers; the machine then goes offline before their cooldowns end.
      await llm.call({ userContent: 'hi', jsonMode: false }).catch(() => {});
      await Promise.all([openaiServer.close(), anthropicServer.close()]);
      await new Promise((resolve) => setTimeout(resolve, 5));

      for (let i = 0; i < 2; i++) {
        const error = (await llm
          .call({ userContent: 'hi', jsonMode: false })
          .catch((err: unknown) => err)) as FallbackExhaustedError;
        expect(error.code).toBe('network_unavailable');
        // Still probes, not `circuit_open`: both trials were released, neither recorded nor lost.
        expect(error.attempts.map((attempt) => attempt.error.type)).toEqual(['network', 'network']);
      }
    });

    it('settles every target and keeps the outcome when a breaker adapter throws', async () => {
      const throwingBreaker = {
        assertClosed: () => {},
        recordSuccess: () => {},
        recordFailure: () => {},
        onStateChange: () => {},
        releaseTrial: () => {
          throw new Error('adapter bug');
        },
      };
      const fallbackBreaker = { ...throwingBreaker, releaseTrial: vi.fn() };
      const error = vi.fn();
      const llm = new VernLLM({
        ...openaiTarget(await unreachableUrl()),
        circuitBreaker: throwingBreaker,
        maxRetries: 0,
        fallback: [{ ...anthropicTarget(await unreachableUrl()), circuitBreaker: fallbackBreaker }],
        logger: { debug: () => {}, warn: () => {}, error },
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toMatchObject({
        code: 'network_unavailable',
      });
      expect(fallbackBreaker.releaseTrial).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith(
        '[VernLLM] circuitBreaker.releaseTrial threw',
        expect.objectContaining({ message: 'adapter bug' }),
      );
    });

    it('is not network_unavailable when the call is aborted as the last target fails', async () => {
      const controller = new AbortController();
      let failures = 0;
      const events: VernLLMEvent[] = [];
      const llm = new VernLLM({
        ...openaiTarget(await unreachableUrl()),
        maxRetries: 0,
        fallback: [anthropicTarget(await unreachableUrl())],
        // The attempt loop logs each target's failure before the chain sees it, so aborting there
        // lands between the connection failure and the chain's verdict.
        logger: {
          debug: () => {
            if (++failures === 2) controller.abort();
          },
          warn: () => {},
          error: () => {},
        },
        onEvent: (event) => events.push(event),
      });

      const error = (await llm
        .call({ userContent: 'hi', jsonMode: false, signal: controller.signal })
        .catch((err: unknown) => err)) as LLMError;

      expect(error.type).toBe('aborted');
      // Not offline, so both connection failures are counted as before.
      expect(circuitOpens(events)).toEqual(['openai', 'anthropic']);
    });

    it('is not network_unavailable when a target answered on an earlier attempt', async () => {
      const connectionRefused = Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      });
      const create = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('server error'), { status: 500 }))
        .mockRejectedValueOnce(connectionRefused);
      const events: VernLLMEvent[] = [];
      const llm = new VernLLM({
        ...openaiTarget(await unreachableUrl()),
        client: fromOpenAICompatible({ chat: { completions: { create } } }),
        maxRetries: 1,
        baseDelayMs: 1,
        fallback: [{ ...anthropicTarget(await unreachableUrl()), maxRetries: 0 }],
        onEvent: (event) => events.push(event),
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toMatchObject({
        code: 'fallback_exhausted',
      });
      // One outcome per target: both deferred failures are counted once, in chain order.
      expect(circuitOpens(events)).toEqual(['openai', 'anthropic']);
    });
  });
});
