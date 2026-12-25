import { afterEach, describe, expect, it, vi } from 'vitest';

import { GIVE_LEASE_SCRIPT, STATE_SCRIPT } from '../../../src/internal/rate-limit/scripts.js';
import { redisRateLimit } from '../../../src/rateLimit.js';
import { fakeRedisClient } from '../../helpers.js';

const take = (avail: number, cap: number, ranAt = 0) => [
  1,
  String(avail),
  String(cap),
  '-1',
  ranAt,
];

describe('redisRateLimit getState (synchronous)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports every configured bucket as untouched before this process has made a call', () => {
    const limiter = redisRateLimit(fakeRedisClient(), {
      fairQueue: false,
      requestsPerMinute: 60,
      tokensPerMinute: 1000,
      maxConcurrent: 4,
    });

    expect(limiter.getState?.()).toEqual({
      requestsRemaining: 60,
      tokensRemaining: 1000,
      concurrentInFlight: 0,
    });
  });

  it('omits buckets that are not configured', () => {
    const limiter = redisRateLimit(fakeRedisClient(), { fairQueue: false, maxConcurrent: 2 });

    expect(limiter.getState?.()).toEqual({ concurrentInFlight: 0 });
  });

  it("reflects the levels Redis reported on this process's last takes", async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const redis = fakeRedisClient();
    redis.eval
      .mockResolvedValueOnce(take(2, 4)) // concurrency: 2 free of 4, so 2 in flight
      .mockResolvedValueOnce(take(41, 60)) // rpm
      .mockResolvedValueOnce(take(900, 1000)); // tpm
    const limiter = redisRateLimit(redis, {
      fairQueue: false,
      requestsPerMinute: 60,
      tokensPerMinute: 1000,
      maxConcurrent: 4,
    });

    await limiter.acquire(100);

    expect(limiter.getState?.()).toEqual({
      requestsRemaining: 41,
      tokensRemaining: 900,
      concurrentInFlight: 2,
    });
  });

  it('refills the per minute buckets forward by the time since that observation', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(take(0, 60)); // rpm empty
    const limiter = redisRateLimit(redis, { fairQueue: false, requestsPerMinute: 60 });
    await limiter.acquire(1);

    now.mockReturnValue(10_000); // 10s at 60/min is 10 requests
    expect(limiter.getState?.().requestsRemaining).toBeCloseTo(10, 5);

    now.mockReturnValue(120_000); // far past full, capped at the ceiling
    expect(limiter.getState?.().requestsRemaining).toBe(60);
  });

  it('gives a concurrency slot back locally the moment it is released, without waiting for Redis', async () => {
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(take(0, 1)); // the one slot, now taken
    const limiter = redisRateLimit(redis, { fairQueue: false, maxConcurrent: 1 });
    const held = await limiter.acquire(1);
    expect(limiter.getState?.().concurrentInFlight).toBe(1);

    redis.eval.mockReturnValue(new Promise(() => {})); // Redis never answers the release
    held.release();

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
  });

  it('applies a token refund locally too', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(take(500, 1000));
    const limiter = redisRateLimit(redis, { fairQueue: false, tokensPerMinute: 1000 });
    const held = await limiter.acquire(500);

    redis.eval.mockResolvedValue(10);
    held.release(100); // used 100 of the 500 reserved, 400 back

    expect(limiter.getState?.().tokensRemaining).toBe(900);
  });

  it('readState refreshes what getState reports', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(['7', '60']);
    const limiter = redisRateLimit(redis, { fairQueue: false, requestsPerMinute: 60 });

    await limiter.readState();

    expect(limiter.getState?.().requestsRemaining).toBe(7);
  });

  it('readState reports how many slots are in flight for a concurrency bucket', async () => {
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(['1', '3']);
    const limiter = redisRateLimit(redis, { fairQueue: false, maxConcurrent: 3 });

    const state = await limiter.readState();

    expect(state.concurrentInFlight).toBe(2);
  });

  it('readState reports tokens remaining for a tokensPerMinute bucket', async () => {
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(['400', '1000']);
    const limiter = redisRateLimit(redis, { fairQueue: false, tokensPerMinute: 1000 });

    const state = await limiter.readState();

    expect(state.tokensRemaining).toBe(400);
  });

  /** A reply the test sends when it likes. */
  function later() {
    let send!: (reply: unknown) => void;
    const reply = new Promise<unknown>((resolve) => {
      send = resolve;
    });
    return { reply, send };
  }

  const oneSlot = { fairQueue: false, maxConcurrent: 2, logger: 'silent' as const };

  it.each([
    ['after it', 10],
    ['in the same microsecond', 5],
  ])('a release Redis runs %s survives an older readState reply', async (_, releasedAt) => {
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(take(1, 2));
    const limiter = redisRateLimit(redis, oneSlot);
    const held = await limiter.acquire(1);
    const read = later();
    redis.eval.mockReturnValueOnce(read.reply).mockResolvedValue(releasedAt);

    const reading = limiter.readState();
    held.release();
    read.send(['1', '2', 5]); // read while the call still held its slot
    await reading;

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
  });

  it('a take reply older than a release counts its own slot, not the released one', async () => {
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(take(1, 2));
    const limiter = redisRateLimit(redis, oneSlot);
    const first = await limiter.acquire(1);
    const second = later();
    redis.eval.mockReturnValueOnce(second.reply).mockResolvedValue(10);

    const pending = limiter.acquire(1);
    first.release();
    second.send(take(0, 2, 5)); // taken while the first call still held its slot
    await pending;

    expect(limiter.getState?.().concurrentInFlight).toBe(1);
  });

  it('a reply Redis ran before the one already applied is dropped', async () => {
    const redis = fakeRedisClient();
    const older = later();
    redis.eval.mockReturnValueOnce(older.reply).mockResolvedValueOnce(['2', '2', 2]);
    const limiter = redisRateLimit(redis, oneSlot);

    const first = limiter.readState();
    await limiter.readState();
    older.send(['0', '2', 1]);
    await first;

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
  });

  it('a later call is applied even after the server clock is set back', async () => {
    const redis = fakeRedisClient();
    redis.eval.mockResolvedValueOnce(['2', '2', 2000]).mockResolvedValueOnce(['0', '2', 1000]);
    const limiter = redisRateLimit(redis, oneSlot);

    await limiter.readState();
    await limiter.readState(); // issued after the first reply, so it ran later

    expect(limiter.getState?.().concurrentInFlight).toBe(2);
  });

  it.each([
    ['a later bucket is full', () => Promise.resolve([0, '0', '1', '60000'])],
    ['a later take fails', () => Promise.reject(new Error('reset'))],
    ['a later reply never comes', () => new Promise<unknown>(() => {})],
  ])('counts no call in flight when %s, even with Redis gone', async (_, rpm) => {
    const redis = fakeRedisClient();
    redis.eval
      .mockResolvedValueOnce(take(4, 5))
      .mockImplementationOnce(rpm)
      .mockRejectedValue(new Error('down'));
    const limiter = redisRateLimit(redis, {
      fairQueue: false,
      maxConcurrent: 5,
      requestsPerMinute: 1,
      maxQueueMs: 5,
      logger: 'silent',
    });
    const controller = new AbortController();

    const pending = limiter.acquire(1, controller.signal).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await pending;

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
    limiter.dispose();
  });

  it('hands a slot back once when the call is aborted during its own rollback', async () => {
    const redis = fakeRedisClient();
    redis.eval
      .mockResolvedValueOnce(take(3, 5)) // this attempt's slot and another process's
      .mockResolvedValueOnce([0, '0', '1', '60000'])
      .mockReturnValue(new Promise(() => {}));
    const limiter = redisRateLimit(redis, {
      fairQueue: false,
      maxConcurrent: 5,
      requestsPerMinute: 1,
      logger: 'silent',
    });
    const controller = new AbortController();

    const pending = limiter.acquire(1, controller.signal).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await pending;

    expect(limiter.getState?.().concurrentInFlight).toBe(1);
    limiter.dispose();
  });

  it('a grant that lands after the rollback is not counted, and other holds still are', async () => {
    const redis = fakeRedisClient();
    const grant = later();
    redis.eval.mockReturnValueOnce(grant.reply).mockResolvedValue(0);
    const limiter = redisRateLimit(redis, oneSlot);
    const controller = new AbortController();

    const pending = limiter.acquire(1, controller.signal).catch((error: unknown) => error);
    controller.abort();
    await pending;
    grant.send(take(0, 2)); // this attempt's slot and another process's
    await new Promise((resolve) => setImmediate(resolve));

    expect(limiter.getState?.().concurrentInFlight).toBe(1);
  });

  it.each([
    ['the caller aborts', 'aborted'],
    ['the reply is lost', 'lost'],
  ])('reads a bucket again when %s on a take another reply counted', async (_, how) => {
    const redis = fakeRedisClient();
    const grant = later();
    redis.eval
      .mockReturnValueOnce(
        how === 'lost' ? grant.reply.then(() => Promise.reject(new Error('reset'))) : grant.reply,
      )
      .mockResolvedValueOnce(['1', '2']) // counts the unanswered take
      .mockResolvedValueOnce(0) // the rollback
      .mockResolvedValue(['2', '2']); // the read after it
    const limiter = redisRateLimit(redis, oneSlot);
    const controller = new AbortController();

    const pending = limiter.acquire(1, controller.signal).catch((error: unknown) => error);
    await limiter.readState();
    expect(limiter.getState?.().concurrentInFlight).toBe(1);
    if (how === 'aborted') controller.abort();
    else grant.send(undefined);
    await pending;
    await new Promise((resolve) => setImmediate(resolve));

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
    limiter.dispose();
  });

  it('reads a bucket again once a take applied after its rollback is undone', async () => {
    const redis = fakeRedisClient();
    const grant = later();
    redis.eval
      .mockReturnValueOnce(grant.reply)
      .mockResolvedValueOnce(0) // the rollback, ahead of the take it undoes
      .mockResolvedValueOnce(['2', '2'])
      .mockResolvedValueOnce(['1', '2', 2]) // readState counts the take, applied since
      .mockResolvedValueOnce(0) // the second rollback
      .mockResolvedValue(['2', '2']);
    const limiter = redisRateLimit(redis, oneSlot);
    const controller = new AbortController();

    const pending = limiter.acquire(1, controller.signal).catch((error: unknown) => error);
    controller.abort();
    await pending;
    await limiter.readState();
    grant.send(take(1, 2, 1)); // ran before that read, so dropped
    await new Promise((resolve) => setImmediate(resolve));

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
  });

  it('reads a bucket again after a rollback that only a retry got through', async () => {
    vi.useFakeTimers();
    const redis = fakeRedisClient();
    redis.eval
      .mockResolvedValueOnce(take(1, 2)) // this attempt's slot
      .mockResolvedValueOnce([0, '0', '1', '60000'])
      .mockRejectedValueOnce(new Error('down')) // the rollback
      .mockResolvedValueOnce(['1', '2']) // readState counts the orphan
      .mockResolvedValueOnce(['0', '1']) // and reads rpm
      .mockResolvedValueOnce(0) // the retry
      .mockResolvedValue(['2', '2']);
    const limiter = redisRateLimit(redis, {
      ...oneSlot,
      requestsPerMinute: 1,
      maxQueueMs: 100,
    });
    const controller = new AbortController();

    const pending = limiter.acquire(1, controller.signal).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await pending;
    await limiter.readState();
    expect(limiter.getState?.().concurrentInFlight).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
    limiter.dispose();
    vi.useRealTimers();
  });

  it('keeps a rollback over a read issued after it that Redis ran first', async () => {
    const redis = fakeRedisClient();
    const rollback = later();
    redis.eval
      .mockResolvedValueOnce(take(1, 2, 1)) // this attempt's slot
      .mockReturnValueOnce(new Promise(() => {})) // the request take never answers
      .mockImplementation(async (script: string, _keys: number, ...args: unknown[]) => {
        if (script === GIVE_LEASE_SCRIPT) return rollback.reply;
        // The slot's bucket, still counting it.
        return script === STATE_SCRIPT && args.includes('lease') ? ['1', '2', 2] : ['1', '1', 2];
      });
    const limiter = redisRateLimit(redis, { ...oneSlot, requestsPerMinute: 1 });
    const controller = new AbortController();

    const pending = limiter.acquire(1, controller.signal).catch((error: unknown) => error);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await pending;
    await limiter.readState();
    expect(limiter.getState?.().concurrentInFlight).toBe(0);

    rollback.send(3);
    await new Promise((resolve) => setImmediate(resolve));

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
    limiter.dispose();
  });

  it('does not count a release twice when its reply is handled after a later read', async () => {
    const redis = fakeRedisClient();
    const release = later();
    redis.eval
      .mockResolvedValueOnce(take(0, 2, 1)) // this slot and another process's
      .mockReturnValueOnce(release.reply)
      .mockResolvedValueOnce(['1', '2', 3]); // already without this slot
    const limiter = redisRateLimit(redis, oneSlot);
    const held = await limiter.acquire(1);

    held.release();
    await limiter.readState();
    release.send(2);
    await new Promise((resolve) => setImmediate(resolve));

    expect(limiter.getState?.().concurrentInFlight).toBe(1);
  });

  it('a release that fails is not counted over replies to later calls', async () => {
    const redis = fakeRedisClient();
    redis.eval
      .mockResolvedValueOnce(take(1, 2, 1))
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(['1', '2', 2]); // Redis still holds the slot
    const limiter = redisRateLimit(redis, oneSlot);
    const held = await limiter.acquire(1);

    held.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(limiter.getState?.().concurrentInFlight).toBe(0);
    await limiter.readState();

    expect(limiter.getState?.().concurrentInFlight).toBe(1);
  });
});
