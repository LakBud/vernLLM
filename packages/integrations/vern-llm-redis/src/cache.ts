import { ConsoleLogger, type CacheAdapter } from 'vern-llm';

import { JsonLoss, toExactJson } from './internal/cache/jsonLoss.utils.js';
import { resolveKeyPrefix } from './internal/shared/errors/validate.utils.js';
import { ttlToPx } from './internal/ttl.utils.js';

import type { AdapterLoggerOption } from './internal/shared/logger.utils.js';
import type { RedisClient } from './types.js';

export interface RedisCacheOptions {
  /** Prefix for every key. Default "vernllm:cache". */
  keyPrefix?: string;
  /**
   * Where a value left uncached is reported, naming its key and field. Without one the console says
   * only why, since keys and field names may identify someone. `'silent'` discards it.
   */
  logger?: AdapterLoggerOption;
}

/**
 * A CacheAdapter backed by Redis, shared by every process. A value JSON can't restore as it is,
 * such as a `Date` or a `Map`, is not stored and drops any existing entry, so a hit matches the miss.
 */
export function redisCache<T = unknown>(
  redis: RedisClient,
  options: RedisCacheOptions = {},
): CacheAdapter<T> {
  const keyPrefix = resolveKeyPrefix(options.keyPrefix, 'vernllm:cache');

  const logger =
    options.logger === 'silent' ? undefined : (options.logger ?? new ConsoleLogger(false));
  let warned = false;

  function warnOnce(key: string, { path, reason }: JsonLoss): void {
    if (warned) return;
    warned = true;

    const what = options.logger
      ? `the value for key "${key}" was not cached, since JSON cannot restore it: value${path} ${reason}.`
      : `a value was not cached, since JSON cannot restore it: part of it ${reason}. Set \`logger\` to see its key and field.`;
    logger?.warn(
      `[VernLLM] redisCache: ${what} ` +
        'Cache plain JSON data, or use InMemoryCacheAdapter. Later skipped values are not logged.',
    );
  }

  function fullKey(key: string): string {
    return `${keyPrefix}:${key}`;
  }

  return {
    async get(key) {
      const raw = await redis.get(fullKey(key));
      if (raw === null) return { hit: false, value: null };

      try {
        return { hit: true, value: JSON.parse(raw) as T };
      } catch {
        // A corrupt entry is a miss, never an error.
        return { hit: false, value: null };
      }
    },

    async set(key, value, ttl) {
      // A spent TTL expires on arrival, as in InMemoryCacheAdapter.
      const px = ttlToPx(ttl);
      const json = px === undefined ? undefined : toExactJson(value);

      if (typeof json === 'string') {
        await redis.set(fullKey(key), json, 'PX', px!);
        return;
      }

      // The caller asked to replace this key, so an older value must not survive. Before the
      // warning, so a logger that throws can't prevent it.
      await redis.del(fullKey(key));
      if (json) warnOnce(key, json);
    },

    async delete(key) {
      await redis.del(fullKey(key));
    },
  };
}
