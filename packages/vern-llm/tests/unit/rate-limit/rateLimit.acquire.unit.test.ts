import { afterEach, describe, expect, it, vi } from 'vitest';

import { RateLimiter } from '../../../src/rateLimit.js';

describe('RateLimiter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('acquires immediately with waitedMs 0 when under every limit', async () => {
    const limiter = new RateLimiter({ requestsPerMinute: 10, maxConcurrent: 5 });
    const result = await limiter.acquire(10);
    expect(result.waitedMs).toBe(0);
    result.release();
  });

  it('rejects immediately with "aborted" when the signal is already aborted before acquire is even called', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1 });
    const controller = new AbortController();
    controller.abort();

    await expect(limiter.acquire(1, controller.signal)).rejects.toMatchObject({
      type: 'aborted',
    });
  });

  it('maxConcurrent blocks a second call until the first releases', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1, maxQueueMs: 0 });

    const first = await limiter.acquire(1);

    let secondSettled = false;
    const secondPromise = limiter.acquire(1).then((r) => {
      secondSettled = true;
      return r;
    });

    // Give the microtask queue a chance to run; the second acquire should
    // still be pending since the only slot is held by `first`.
    await Promise.resolve();
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    first.release();

    const second = await secondPromise;
    expect(secondSettled).toBe(true);
    expect(second.waitedMs).toBeGreaterThanOrEqual(0);
    second.release();
  });

  it('requestsPerMinute admits up to capacity then blocks, and refills over time', async () => {
    vi.useFakeTimers();
    const limiter = new RateLimiter({ requestsPerMinute: 60, maxQueueMs: 0 });

    // 60 requests/min = 1 request/sec worth of refill; capacity starts full at 60.
    for (let i = 0; i < 60; i++) {
      const r = await limiter.acquire(1);
      expect(r.waitedMs).toBe(0);
    }

    // Bucket is now empty; queueing is disabled (maxQueueMs: 0 means
    // "wait indefinitely" per the option's contract, not "reject", so
    // instead we assert the call does NOT resolve yet).
    let resolved = false;
    const pending = limiter.acquire(1).then((r) => {
      resolved = true;
      return r;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);

    // Advance past the refill window for one token (60/min => 1 per 1000ms).
    await vi.advanceTimersByTimeAsync(1100);

    const result = await pending;
    expect(resolved).toBe(true);
    expect(result.waitedMs).toBeGreaterThan(0);
    result.release();
  });

  it('tokensPerMinute blocks on the pre-flight estimate and reconciles on release', async () => {
    const limiter = new RateLimiter({ tokensPerMinute: 100, maxQueueMs: 0 });

    const first = await limiter.acquire(80);
    expect(first.waitedMs).toBe(0);

    // Only 20 tokens left; a 30-token request should block.
    let secondSettled = false;
    const secondPromise = limiter.acquire(30).then(() => {
      secondSettled = true;
    });

    await Promise.resolve();
    expect(secondSettled).toBe(false);

    // Release the first, reporting actual usage of only 10 tokens (lower
    // than the 80 estimated), freeing capacity beyond what a naive full
    // refund would.
    first.release(10);

    await secondPromise;
    expect(secondSettled).toBe(true);
  });

  it('rolls back an earlier bucket already taken in the same attempt when a later bucket in the chain fails', async () => {
    // Precedence order is concurrency, rpm, tpm, so concurrency is
    // checked and taken before tpm; when tpm then fails, the
    // just-taken concurrency slot must be given back rather than
    // leaked. concurrency is used as the earlier bucket here (rather
    // than rpm) specifically because it never refills from the clock
    // (its TokenBucket is constructed with refillPerMs: 0), so its
    // exact remaining count can't drift from real wall-clock time the
    // way rpm's or tpm's would, keeping this assertion flake-free.
    const limiter = new RateLimiter({
      maxConcurrent: 2,
      tokensPerMinute: 5,
      maxQueueMs: 0,
    });

    const first = await limiter.acquire(5); // exhausts all 5 tpm tokens, holds 1 concurrency slot
    expect(first.waitedMs).toBe(0);
    expect(limiter.getState().concurrentInFlight).toBe(1);

    // concurrency has room (1/2 used), but tpm has none left, so this
    // attempt fails on tpm after already taking a concurrency slot;
    // that slot must be rolled back rather than leaked.
    void limiter.acquire(3); // queues (maxQueueMs: 0 never times it out)
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(limiter.getState().concurrentInFlight).toBe(1); // unchanged, not 2

    first.release();
  });

  it('maxQueueMs throws a rate_limit_queue_timeout-coded rate_limited error', async () => {
    vi.useFakeTimers();
    const limiter = new RateLimiter({ maxConcurrent: 1, maxQueueMs: 1000 });

    const held = await limiter.acquire(1);

    const pending = limiter.acquire(1);
    const assertion = expect(pending).rejects.toMatchObject({
      type: 'rate_limited',
      code: 'rate_limit_queue_timeout',
    });

    await vi.advanceTimersByTimeAsync(1000);
    await assertion;

    held.release();
  });

  it('does not lose refilled capacity when the system clock jumps backward mid-window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const limiter = new RateLimiter({ requestsPerMinute: 60, maxQueueMs: 0 });

    // Drain the bucket to empty (60/min capacity, starts full). Each of
    // these calls refill() at t=0, so `lastRefill` ends at 0.
    for (let i = 0; i < 60; i++) {
      const r = await limiter.acquire(1);
      r.release();
    }

    // t=300: this acquire call synchronously calls refill() (60/min =>
    // 1/1000ms, so 300ms => 0.3 tokens refilled, still short of the 1
    // needed) before queueing. `lastRefill` is now pinned at 300.
    vi.setSystemTime(300);
    const first = limiter.acquire(1);

    // Clock jumps backward to before the last refill (NTP correction, VM
    // migration, etc.). This second acquire enqueues behind the first and
    // triggers `drain()`, which re-checks the head waiter and so calls
    // refill() again, this time with a negative elapsed time relative to
    // the `lastRefill` pinned above.
    vi.setSystemTime(0);
    void limiter.acquire(1).catch(() => {});

    // Without the fix, the negative elapsed time gets multiplied into
    // `available`, erasing the 0.3 tokens already refilled (0.3 + (-300 *
    // 1/1000) = 0), so reaching 1 full token needs another 1000ms from
    // here. With the fix, `available` is untouched by the backward jump
    // (stays 0.3), so only ~700ms more is needed. Advancing to 850ms
    // distinguishes the two: the fixed bucket has already woken by then,
    // the buggy one has not.
    let resolved = false;
    void first.then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(850);

    expect(resolved).toBe(true);
  });

  it('maxQueueSize rejects immediately once the queue is already full', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1, maxQueueSize: 1, maxQueueMs: 0 });

    const held = await limiter.acquire(1);
    const queued = limiter.acquire(1); // fills the one queue slot

    await expect(limiter.acquire(1)).rejects.toMatchObject({
      type: 'rate_limited',
      code: 'rate_limit_queue_full',
    });

    held.release();
    (await queued).release();
  });

  it('a queued waiter that aborts rejects with "aborted" and frees the queue slot', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1, maxQueueMs: 0 });
    const controller = new AbortController();

    const held = await limiter.acquire(1);

    const pending = limiter.acquire(1, controller.signal);
    const assertion = expect(pending).rejects.toMatchObject({ type: 'aborted' });

    controller.abort();
    await assertion;

    // The queue slot from the aborted waiter should be gone, so a fresh
    // acquire (still contending for the single concurrency slot) queues
    // cleanly instead of being blocked by a stale, already-rejected entry.
    held.release();
    const after = await limiter.acquire(1);
    expect(after.waitedMs).toBeGreaterThanOrEqual(0);
    after.release();
  });

  it('is FIFO: an earlier, larger waiter is not starved by a later, smaller one', async () => {
    vi.useFakeTimers();
    // 600 tokens/min => 10 tokens/sec refill.
    const limiter = new RateLimiter({ tokensPerMinute: 600, maxQueueMs: 0 });

    const held = await limiter.acquire(600); // drains the bucket completely
    expect(held.waitedMs).toBe(0);

    const order: string[] = [];
    const big = limiter.acquire(80).then((r) => {
      order.push('big');
      r.release(80);
    });
    const small = limiter.acquire(20).then((r) => {
      order.push('small');
      r.release(20);
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(order).toEqual([]);

    // Refill alone would supply the small waiter's 20 tokens well before
    // the big waiter's 80, but FIFO must still serve big first.
    await vi.advanceTimersByTimeAsync(3_000); // ~30 tokens refilled, enough for small but not big
    expect(order).toEqual([]);

    await vi.advanceTimersByTimeAsync(6_000); // ~90 tokens refilled total, enough for big
    await big;
    expect(order).toEqual(['big']);

    await vi.advanceTimersByTimeAsync(2_000); // small's remaining 20 tokens refill
    await small;
    expect(order).toEqual(['big', 'small']);
  });

  it('release is safe to call more than once (idempotent)', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1 });
    const result = await limiter.acquire(1);
    result.release();
    expect(() => result.release()).not.toThrow();
  });

  it('with no options configured, every call is admitted immediately', async () => {
    const limiter = new RateLimiter({});
    for (let i = 0; i < 1000; i++) {
      const r = await limiter.acquire(1_000_000);
      expect(r.waitedMs).toBe(0);
      r.release();
    }
  });

  it('rejects a request whose estimate exceeds tokensPerMinute capacity instead of queueing it forever', async () => {
    const limiter = new RateLimiter({ tokensPerMinute: 100 });

    await expect(limiter.acquire(150)).rejects.toMatchObject({
      type: 'rate_limited',
      code: 'rate_limit_capacity_exceeded',
    });
  });

  it('an unsatisfiable request does not block a smaller waiter already queued behind capacity', async () => {
    vi.useFakeTimers();
    // 100 tokens/min => 1 token per 600ms.
    const limiter = new RateLimiter({ tokensPerMinute: 100, maxQueueMs: 0 });

    const held = await limiter.acquire(100); // drains the bucket
    held.release(100); // matches actual usage: no net change, bucket stays drained

    // Queues behind the drained bucket, not rejected outright (fits within capacity).
    let smallSettled = false;
    const small = limiter.acquire(10).then((r) => {
      smallSettled = true;
      r.release(10);
    });

    await Promise.resolve();
    expect(smallSettled).toBe(false);

    // A separate, unsatisfiable request must fail fast without disturbing the queue.
    await expect(limiter.acquire(1000)).rejects.toMatchObject({
      code: 'rate_limit_capacity_exceeded',
    });

    await vi.advanceTimersByTimeAsync(6_100); // 10 tokens at 1/600ms
    await small;
    expect(smallSettled).toBe(true);
  });

  it('rejects a non-finite or negative estimatedTokens instead of poisoning a bucket', async () => {
    vi.useFakeTimers();
    // 100 tokens/min => 1 token per 600ms.
    const limiter = new RateLimiter({ tokensPerMinute: 100, maxQueueMs: 0 });

    await expect(limiter.acquire(Number.NaN)).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(limiter.acquire(-1)).rejects.toMatchObject({ type: 'invalid_params' });

    // The bucket must still be enforcing capacity afterward, i.e. not poisoned.
    const held = await limiter.acquire(100);
    held.release(100); // no net change: matches actual usage
    let secondSettled = false;
    const pending = limiter.acquire(1).then(() => {
      secondSettled = true;
    });
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(700); // 1 token at 1/600ms
    await pending;
    expect(secondSettled).toBe(true);
  });

  it('ignores a non-finite actualTokens on release instead of poisoning the tokens bucket', async () => {
    vi.useFakeTimers();
    // 100 tokens/min => 1 token per 600ms.
    const limiter = new RateLimiter({ tokensPerMinute: 100, maxQueueMs: 0 });

    const held = await limiter.acquire(100);
    held.release(Number.NaN); // malformed usage report; must not corrupt the bucket

    // The bucket should behave as if nothing was given back (estimated
    // debit retained, the safe direction), so it's still fully drained.
    let secondSettled = false;
    const pending = limiter.acquire(1).then(() => {
      secondSettled = true;
    });
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    // And critically, the bucket must still be capable of correctly
    // recovering via its normal refill, not permanently stuck (either
    // wedged shut or, worse, silently open) from the NaN it was given.
    await vi.advanceTimersByTimeAsync(700); // 1 token at 1/600ms
    await pending;
    expect(secondSettled).toBe(true);
  });

  it('removing a waiter via abort immediately reschedules the wake around the new head, instead of a stale timer sized for the removed one', async () => {
    vi.useFakeTimers();
    // 60 tokens/min => 1 token/sec refill.
    const limiter = new RateLimiter({ tokensPerMinute: 60, maxQueueMs: 0 });

    const held = await limiter.acquire(60); // drains the bucket completely

    const bigController = new AbortController();
    // Needs 50 tokens: if left ungoverned, the wake this schedules would
    // be ~50s away.
    const big = limiter.acquire(50, bigController.signal);
    const bigAssertion = expect(big).rejects.toMatchObject({ type: 'aborted' });

    // Queues behind `big`. Needs only 2 tokens (~2s away), but before the
    // fix, removing `big` left the stale ~50s wake in place, so `small`
    // would stay stuck for tens of seconds it didn't actually need to wait.
    let smallSettled = false;
    const small = limiter.acquire(2).then((r) => {
      smallSettled = true;
      r.release(2);
    });

    bigController.abort();
    await bigAssertion;

    await vi.advanceTimersByTimeAsync(2_100); // just over `small`'s own ~2s need
    await small;
    expect(smallSettled).toBe(true);

    held.release(60);
  });
});

describe('RateLimiter, wake timer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** An empty bucket refilling 1000 tokens a second. */
  async function drained(maxQueueMs = 0) {
    vi.useFakeTimers();
    const limiter = new RateLimiter({ tokensPerMinute: 60_000, maxQueueMs });
    const first = await limiter.acquire(60_000);
    return { limiter, first };
  }

  const served = (acquired: Promise<{ waitedMs: number }>) => acquired.then((r) => r.waitedMs);

  it('wakes the next waiter on its own schedule once a refund serves the head', async () => {
    const { limiter, first } = await drained(3000);
    const head = served(limiter.acquire(8000));
    const next = served(limiter.acquire(500));

    first.release(52_000);
    await vi.advanceTimersByTimeAsync(500);

    await expect(head).resolves.toBe(0);
    await expect(next).resolves.toBe(500);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wakes the head sooner when a refund covers part of what it needs', async () => {
    const { limiter, first } = await drained();
    const head = served(limiter.acquire(8000));

    first.release(54_000);
    await vi.advanceTimersByTimeAsync(2000);

    await expect(head).resolves.toBe(2000);
  });

  it('keeps one timer for the queue, and none once a refund empties it', async () => {
    const { limiter, first } = await drained();
    const waiting = [limiter.acquire(1000), limiter.acquire(1000), limiter.acquire(1000)];

    expect(vi.getTimerCount()).toBe(1);

    first.release(57_000);
    await Promise.all(waiting);

    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['aborted', 'timed out'])(
    'reschedules for the next waiter once the head is %s',
    async (way) => {
      const { limiter } = await drained(3000);
      const controller = new AbortController();
      const head = limiter.acquire(8000, controller.signal).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(2600);
      const next = served(limiter.acquire(3000));

      if (way === 'aborted') controller.abort();
      await vi.advanceTimersByTimeAsync(400);

      await expect(head).resolves.toMatchObject({
        type: way === 'aborted' ? 'aborted' : 'rate_limited',
      });
      await expect(next).resolves.toBe(400);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
