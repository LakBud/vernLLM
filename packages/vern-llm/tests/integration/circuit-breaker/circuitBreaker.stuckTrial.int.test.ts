import { afterEach, describe, expect, it, vi } from 'vitest';

import { CircuitBreaker, type VernLLMMiddleware } from '../../../src/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { createMockClient, FakeApiError, jsonResponse, textResponse } from '../../helpers.js';

/**
 * A half-open trial that ends in an error the breaker deliberately ignores
 * (quota, validation, local rate limit, ...) never reaches recordSuccess or
 * recordFailure. Before releaseTrial, that left the circuit half-open with
 * its only trial slot held forever.
 */
describe('half-open trial released when the call records no outcome', () => {
  afterEach(() => vi.useRealTimers());

  async function tripAndCool(llm: VernLLM) {
    await expect(llm.call({ userContent: 'x' })).rejects.toBeDefined();
    expect(llm.getCircuitStates()[0]?.state).toBe('open');
    vi.advanceTimersByTime(1500);
  }

  it('a trial failing with quota_exceeded does not wedge the circuit', async () => {
    vi.useFakeTimers();
    const { client } = createMockClient([new FakeApiError('down', 500), jsonResponse({ a: 1 })]);
    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 1, cooldownMs: 1000 },
    });

    await tripAndCool(llm);

    await expect(
      llm.call({
        userContent: 'x',
        reserveUsage: async () => {
          throw new Error('over quota');
        },
      }),
    ).rejects.toMatchObject({ type: 'quota_exceeded' });

    // The slot came back: this call is a fresh trial, not "no trial available".
    await expect(llm.call({ userContent: 'x' })).resolves.toBeDefined();
    expect(llm.getCircuitStates()[0]?.state).toBe('closed');
  });

  it('a trial ending in a parse error does not wedge the circuit', async () => {
    vi.useFakeTimers();
    const { client } = createMockClient([
      new FakeApiError('down', 500),
      { choices: [{ message: { content: 'not json' } }] } as never,
      jsonResponse({ a: 1 }),
    ]);
    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 1, cooldownMs: 1000 },
    });

    await tripAndCool(llm);
    await expect(llm.call({ userContent: 'x', jsonMode: true })).rejects.toBeDefined();

    const state = llm.getCircuitStates()[0]?.state;
    expect(state).toBe('half-open');
    await expect(llm.call({ userContent: 'x' })).resolves.toBeDefined();
    expect(llm.getCircuitStates()[0]?.state).toBe('closed');
  });

  it('an aborted trial does not wedge the circuit', async () => {
    vi.useFakeTimers();
    const { client } = createMockClient([new FakeApiError('down', 500), jsonResponse({ a: 1 })]);
    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 1, cooldownMs: 1000 },
    });

    await tripAndCool(llm);

    const controller = new AbortController();
    const pending = llm.call({
      userContent: 'x',
      signal: controller.signal,
      reserveUsage: async () => {
        controller.abort();
        await Promise.resolve();
      },
    });
    await expect(pending).rejects.toBeDefined();

    await expect(llm.call({ userContent: 'x' })).resolves.toBeDefined();
    expect(llm.getCircuitStates()[0]?.state).toBe('closed');
  });

  it('a real failure on the trial still reopens the circuit (release does not mask it)', async () => {
    vi.useFakeTimers();
    const { client } = createMockClient([
      new FakeApiError('down', 500),
      new FakeApiError('down', 500),
    ]);
    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 1, cooldownMs: 1000 },
    });

    await tripAndCool(llm);
    await expect(llm.call({ userContent: 'x' })).rejects.toBeDefined();

    expect(llm.getCircuitStates()[0]?.state).toBe('open');
  });
});

/** Two trials held inside one call must each settle on their own, never through each other's slot. */
describe('half-open trials held side by side in one call', () => {
  const refused = () => Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  const cooledDown = () => new Promise((resolve) => setTimeout(resolve, 5));

  /** A breaker whose cooldown has just passed, so the next calls are its trials. */
  async function halfOpenBreaker(halfOpenProbes: number) {
    const breaker = new CircuitBreaker({ threshold: 1, cooldownMs: 1, halfOpenProbes });
    breaker.open();
    await cooledDown();
    return breaker;
  }

  /** Runs two chains and waits for both, so each one reports its own outcome. */
  const bothChains: VernLLMMiddleware = {
    name: 'both',
    reruns: true,
    wrap: async (_request, next) => (await Promise.all([next(), next.again!()]))[0],
  };

  it('counts a refused primary when its fallback shares the breaker and finds no slot', async () => {
    const breaker = await halfOpenBreaker(1);
    const primary = createMockClient([refused()]);
    const fallback = createMockClient([textResponse('hi')]);
    const llm = new VernLLM({
      client: primary.client,
      model: 'm',
      maxRetries: 0,
      circuitBreaker: breaker,
      fallback: { client: fallback.client, model: 'm2', circuitBreaker: breaker },
    });

    await expect(llm.call({ userContent: 'x' })).rejects.toBeDefined();

    expect(breaker.getFailureBreakdown()).toEqual({ connection_failed: 1 });
    expect(primary.create).toHaveBeenCalledOnce();
    expect(fallback.create).not.toHaveBeenCalled();

    // The failed trial reopened the circuit, so after another cooldown the next call is a new one.
    await cooledDown();
    await expect(llm.call({ userContent: 'x' })).rejects.toBeDefined();
    expect(primary.create).toHaveBeenCalledTimes(2);
  });

  it('counts a refused primary and an answering fallback that hold a slot each', async () => {
    const breaker = await halfOpenBreaker(2);
    const llm = new VernLLM({
      client: createMockClient([refused()]).client,
      model: 'm',
      maxRetries: 0,
      circuitBreaker: breaker,
      fallback: {
        client: createMockClient([textResponse('hi')]).client,
        model: 'm2',
        circuitBreaker: breaker,
      },
    });

    await expect(llm.call({ userContent: 'x' })).resolves.toBe('hi');

    // One of two trials failed, under the default success ratio of 1.
    expect(breaker.getFailureBreakdown()).toEqual({ connection_failed: 1 });
    await cooledDown();
    breaker.assertClosed();
    breaker.assertClosed();
  });

  it('closes the circuit once both chains of a hedged call answer', async () => {
    const breaker = await halfOpenBreaker(2);
    const { client } = createMockClient([textResponse('hi')]);
    const llm = new VernLLM({
      client,
      model: 'm',
      circuitBreaker: breaker,
      middleware: [bothChains],
    });

    await expect(llm.call({ userContent: 'x' })).resolves.toBe('hi');
    expect(breaker.getState()).toBe('closed');
  });
});
