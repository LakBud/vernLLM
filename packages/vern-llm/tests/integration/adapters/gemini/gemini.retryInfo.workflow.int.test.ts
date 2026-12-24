import { ApiError } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fromGemini,
  fromOpenAICompatible,
  type GeminiClient,
} from '../../../../src/adapters/index.js';
import { VernLLM } from '../../../../src/vernLLM.js';
import { drain } from '../../../helpers.js';

import type { LLMError, VernLLMEvent } from '../../../../src/types/index.js';

type GenerateContent = GeminiClient['models']['generateContent'];

const retryBody = (retryDelay = '30s') =>
  JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'rate limited',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }],
    },
  });

/** The error `@google/genai` throws for a 429 response: the body as its message, no headers. */
const httpError = (retryDelay?: string) =>
  new ApiError({ message: retryBody(retryDelay), status: 429 });
/** The error it throws for an error event inside a stream. */
const streamError = () =>
  new ApiError({ message: `got status: RESOURCE_EXHAUSTED. ${retryBody()}`, status: 429 });

const ok = { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };

function geminiStream(...steps: Array<unknown | Error>) {
  return (async function* () {
    for (const step of steps) {
      if (step instanceof Error) throw step;
      yield step as typeof ok;
    }
  })();
}

function retryEvents(events: VernLLMEvent[]) {
  return events.filter((event) => event.kind === 'retry');
}

describe('Gemini RetryInfo through VernLLM retries', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('dispatches the retry at 30,000 ms, not at 29,999 ms', async () => {
    const generateContent = vi
      .fn<GenerateContent>()
      .mockRejectedValueOnce(httpError())
      .mockResolvedValueOnce(ok);
    const events: VernLLMEvent[] = [];
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } }),
      model: 'gemini-test',
      maxRetries: 1,
      maxRetryAfterMs: 60_000,
      onEvent: (event) => events.push(event),
    });

    const result = llm.call({ userContent: 'hi', jsonMode: false });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(generateContent).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(generateContent).toHaveBeenCalledTimes(2);
    await expect(result).resolves.toBe('ok');
    expect(retryEvents(events)).toMatchObject([
      { delayMs: 30_000, retryAfterHonored: true, error: { retryAfterMs: 30_000 } },
    ]);
  });

  it('waits a delay past the setTimeout range in full under an Infinity cap', async () => {
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const generateContent = vi
      .fn<GenerateContent>()
      .mockRejectedValueOnce(httpError(`${thirtyDaysMs / 1000}s`))
      .mockResolvedValueOnce(ok);
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } }),
      model: 'gemini-test',
      maxRetries: 1,
      maxRetryAfterMs: Infinity,
    });

    const result = llm.call({ userContent: 'hi', jsonMode: false });

    // Past one full timer step (2^31 - 1 ms), the wait keeps going.
    await vi.advanceTimersByTimeAsync(2_147_483_647 + 1);
    expect(generateContent).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(thirtyDaysMs - 2_147_483_647 - 2);
    expect(generateContent).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(generateContent).toHaveBeenCalledTimes(2);
    await expect(result).resolves.toBe('ok');
  });

  it('applies the target cap once, and retries at once under a zero cap', async () => {
    const events: VernLLMEvent[] = [];
    const target = (maxRetryAfterMs?: number) => {
      const generateContent = vi
        .fn<GenerateContent>()
        .mockRejectedValueOnce(httpError())
        .mockResolvedValueOnce(ok);

      return new VernLLM({
        client: fromGemini({ models: { generateContent } }),
        model: 'gemini-test',
        maxRetries: 1,
        maxRetryAfterMs,
        onEvent: (event) => events.push(event),
      });
    };

    const capped = target().call({ userContent: 'hi', jsonMode: false });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(capped).resolves.toBe('ok');

    const uncapped = target(0).call({ userContent: 'hi', jsonMode: false });
    await vi.advanceTimersByTimeAsync(0);
    await expect(uncapped).resolves.toBe('ok');

    expect(retryEvents(events).map((event) => event.delayMs)).toEqual([10_000, 0]);
    expect(retryEvents(events).every((event) => event.retryAfterHonored)).toBe(true);
  });

  it('waits the delay for a stream error before any content', async () => {
    const generateContentStream = vi
      .fn()
      .mockResolvedValueOnce(geminiStream(streamError()))
      .mockResolvedValueOnce(geminiStream(ok));
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent: vi.fn(), generateContentStream } }),
      model: 'gemini-test',
      maxRetries: 1,
      maxRetryAfterMs: 60_000,
    });

    const opened = llm.call({ userContent: 'hi', jsonMode: false, stream: true });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    const { chunks, finalResult } = await opened;
    await drain(chunks);
    await expect(finalResult).resolves.toBe('ok');
    expect(generateContentStream).toHaveBeenCalledTimes(2);
  });

  it('never retries once stream content reached the caller, but still reports the delay', async () => {
    const generateContentStream = vi.fn().mockResolvedValue(geminiStream(ok, streamError()));
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent: vi.fn(), generateContentStream } }),
      model: 'gemini-test',
      maxRetries: 2,
      maxRetryAfterMs: 60_000,
    });

    const { chunks, finalResult } = await llm.call({
      userContent: 'hi',
      jsonMode: false,
      stream: true,
    });

    await expect(drain(chunks)).rejects.toMatchObject({ retryAfterMs: 30_000 });
    await expect(finalResult).rejects.toMatchObject({ status: 429, retryAfterMs: 30_000 });
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  });

  it('reports the delay on the terminal error when retries are disabled', async () => {
    const generateContent = vi.fn<GenerateContent>().mockRejectedValue(httpError());
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } }),
      model: 'gemini-test',
      maxRetries: 0,
      maxRetryAfterMs: 60_000,
    });

    const failed = (await llm
      .call({ userContent: 'hi', jsonMode: false })
      .catch((error: unknown) => error)) as LLMError;

    expect(failed).toMatchObject({ code: 'provider_rate_limited', retryAfterMs: 30_000 });
    // The provider's own error stays the cause, unchanged.
    expect(failed.cause).toBeInstanceOf(ApiError);
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('ignores the same error text from another provider, keeping its jittered backoff', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(httpError())
      .mockResolvedValueOnce({ choices: [{ message: { content: 'ok' } }] });
    const events: VernLLMEvent[] = [];
    const llm = new VernLLM({
      client: fromOpenAICompatible({ chat: { completions: { create } } }),
      model: 'gpt-test',
      maxRetries: 1,
      maxRetryAfterMs: 60_000,
      onEvent: (event) => events.push(event),
    });

    const result = llm.call({ userContent: 'hi', jsonMode: false });
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(result).resolves.toBe('ok');
    const [retry] = retryEvents(events);
    expect(retry).toMatchObject({ retryAfterHonored: false });
    expect(retry?.error.retryAfterMs).toBeUndefined();
  });
});
