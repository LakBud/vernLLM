import { getEventListeners } from 'node:events';
import { createMiddlewareStateBag, type AttemptContext, type PreDispatchContext } from 'vern-llm';
import { describe, expect, it } from 'vitest';

import { createAttemptTracker } from '../../../src/internal/middleware/attemptTracker.utils.js';
import { TargetState } from '../../../src/internal/targetState.js';

function setup() {
  const state = new TargetState(1000);
  const tracker = createAttemptTracker(state);
  const bag = createMiddlewareStateBag();
  const attempt = (signal?: AbortSignal) =>
    tracker.attempt({
      requestedProvider: 'a',
      streaming: true,
      state: bag,
      signal,
    } as AttemptContext);
  const follow = () => tracker.follow({ state: bag, streaming: true } as PreDispatchContext);
  const inFlight = () => state.read('a', 0).inFlight;
  return { state, tracker, bag, attempt, follow, inFlight };
}

describe('createAttemptTracker', () => {
  it('counts a stream out at once when no wrap is following the call', () => {
    const { attempt, inFlight } = setup();
    attempt().answered();
    expect(inFlight()).toBe(0);
  });

  it('keeps a stream with no signal until the last follower is done', () => {
    const { attempt, follow, inFlight } = setup();
    const first = follow();
    const second = follow();
    attempt().answered();

    first(undefined);
    expect(inFlight()).toBe(1);
    second(undefined);
    expect(inFlight()).toBe(0);
  });

  it("leaves another chain's stream counted when a chain moves on", () => {
    const { tracker, bag, attempt, follow, inFlight } = setup();
    follow();
    attempt().answered();

    tracker.movedOn(bag, 1);
    expect(inFlight()).toBe(1);
    tracker.movedOn(bag, 0);
    expect(inFlight()).toBe(0);
  });

  it('does not count out an attempt the target cap never counted in', () => {
    const { state, attempt } = setup();
    for (let i = 0; i < 256; i++) state.attemptStarted(`t${i}`);
    const late = attempt();
    state.attemptEnded('t0', 0);
    state.attemptStarted('a');

    late.failed(new Error('boom'));

    expect(state.read('a', 0).inFlight).toBe(1);
  });

  it('counts a stream out at once when its chain was already cancelled', () => {
    const { attempt, follow, inFlight } = setup();
    follow();
    attempt(AbortSignal.abort()).answered();
    expect(inFlight()).toBe(0);
  });

  it('leaves no listener on a signal that outlives the stream', () => {
    const { attempt, follow } = setup();
    const { signal } = new AbortController();
    const done = follow();
    attempt(signal).answered();
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);

    done(undefined);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });
});
