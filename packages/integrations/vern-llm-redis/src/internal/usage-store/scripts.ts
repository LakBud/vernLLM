/**
 * Time comes from Redis `TIME`. Keys share one `{prefix}` hash tag:
 * - `s:<scope>`: `su`, `st` spent and `ru`, `rt` reserved (nano dollars, tokens).
 * - `r:<id>`: `u`, `t` held, `n` scope count, `s1`..`sn` scope keys, `e1`..`en` when each scope
 *   key expires, `x` once expired, `p` scopes already settled, `l` once a live scope was found
 *   missing. Once settled it holds only `d`: `1` committed, `m` committed with a live scope
 *   missing, `0` released.
 * - `exp`: sorted set of hold ids by expiry, swept lazily by the next script.
 *
 * KEYS[1] of every script is `exp`. The other keys are named after it, since a client may put its own
 * prefix in front of KEYS, as ioredis does with `keyPrefix`, and never in front of ARGV.
 */
const SERVER_NOW = `
local expKey = KEYS[1]
local prefix = string.sub(expKey, 1, -4)
if redis.replicate_commands then redis.replicate_commands() end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

/**
 * Defines `whole(n)`: a whole number of at least 0 that Redis and a JavaScript caller both read
 * exactly. Redis keeps the writes of a script that fails partway, so amounts are checked first.
 *
 * Also defines `plain(v)`, kept noted here since a comment inside the string ships in the bundle:
 * a stored counter in exactly the form `HINCRBY` accepts, as `tonumber` also reads 1.0, 01 and 1e3.
 */
const WHOLE = `
local function whole(n) return n ~= nil and n >= 0 and n <= 9007199254740991 and n == math.floor(n) end
local function plain(v)
  return v == false or ((v == '0' or string.match(v, '^[1-9]%d*$') ~= nil) and whole(tonumber(v)))
end
`;

/** How long an expired hold is kept for a late settle. */
const LATE_MS = 60 * 60 * 1000;

/**
 * Frees every expired hold, 100 at a time, keeping each marked `x` for `LATE_MS`. Needs `prefix`,
 * `now`, `expKey`. Skips the scopes a settle already did, so each scope frees a hold once.
 */
const SWEEP = `
local function unhold(rkey)
  local held = redis.call('HMGET', rkey, 'u', 't', 'n', 'p')
  if not held[3] then return end
  local u, tk = tonumber(held[1]), tonumber(held[2])
  for i = (tonumber(held[4]) or 0) + 1, tonumber(held[3]) do
    local skey = redis.call('HGET', rkey, 's' .. i)
    if skey and redis.call('EXISTS', skey) == 1 then
      local r = redis.call('HMGET', skey, 'ru', 'rt')
      redis.call('HSET', skey, 'ru', math.max(0, (tonumber(r[1]) or 0) - u), 'rt', math.max(0, (tonumber(r[2]) or 0) - tk))
    end
  end
end

local function sweep()
  local ids
  repeat
    ids = redis.call('ZRANGEBYSCORE', expKey, '-inf', now, 'LIMIT', 0, 100)
    for _, id in ipairs(ids) do
      local rkey = prefix .. 'r:' .. id
      unhold(rkey)
      if redis.call('EXISTS', rkey) == 1 then
        redis.call('HSET', rkey, 'x', 1)
        redis.call('PEXPIRE', rkey, ${LATE_MS})
      end
      redis.call('ZREM', expKey, id)
    end
  until #ids < 100
end
`;

/**
 * Holds an amount on every scope or none. Before any write it refuses an amount it could not add
 * exactly, and a scope it could not add to, since Redis keeps the writes of a script that fails
 * partway, which would strand a hold no record frees. A hold that is already there is a repeat of the
 * same command, which ioredis sends again when it reconnects before the reply, so it is answered
 * and not held twice. KEYS: exp, hold, scopes... ARGV: ttlMs, graceMs, nanoUsd, tokens, then per
 * scope unit ('u'|'t'), limit, resetsAtMs.
 * Returns `{1, used1, used2, ...}`, each scope's spend plus holds after this hold, or
 * `{0, scopeIndex, remaining}` for the first scope without room.
 *
 * In the Lua, `held()` reads each scope's spend plus holds as they are now.
 */
export const RESERVE_SCRIPT = `${SERVER_NOW}
local rkey = KEYS[2]
local ttl, grace = tonumber(ARGV[1]), tonumber(ARGV[2])
local nanoUsd, tokens = tonumber(ARGV[3]), tonumber(ARGV[4])
local count = #KEYS - 2
${WHOLE}
if not (whole(nanoUsd) and whole(tokens)) then
  return redis.error_reply('usage store: reserve amounts must be whole numbers of at least 0')
end
${SWEEP}
sweep()

local function held()
  local reply = { 1 }
  for i = 1, count do
    local usd = ARGV[4 + (i - 1) * 3 + 1] == 'u'
    local v = redis.call('HMGET', KEYS[2 + i], usd and 'su' or 'st', usd and 'ru' or 'rt')
    reply[i + 1] = (tonumber(v[1]) or 0) + (tonumber(v[2]) or 0)
  end
  return reply
end

if redis.call('EXISTS', rkey) == 1 then return held() end

for i = 1, count do
  local skey = KEYS[2 + i]
  local base = 4 + (i - 1) * 3
  local unit, limit = ARGV[base + 1], tonumber(ARGV[base + 2])
  local v = redis.pcall('HMGET', skey, 'su', 'st', 'ru', 'rt')
  if v.err then
    return redis.error_reply('usage store: a scope of this reservation is not a usage scope')
  end
  if not (plain(v[1]) and plain(v[2]) and plain(v[3]) and plain(v[4])) then
    return redis.error_reply('usage store: a scope of this reservation has a value that is not a whole number')
  end
  if not (whole((tonumber(v[3]) or 0) + nanoUsd) and whole((tonumber(v[4]) or 0) + tokens)) then
    return redis.error_reply('usage store: a scope of this reservation would pass the safe integer range')
  end
  local used = unit == 'u' and (tonumber(v[1]) or 0) + (tonumber(v[3]) or 0)
    or (tonumber(v[2]) or 0) + (tonumber(v[4]) or 0)
  local amount = unit == 'u' and nanoUsd or tokens
  if used + amount > limit then
    return { 0, i, math.max(0, limit - used) }
  end
end

redis.call('HSET', rkey, 'u', nanoUsd, 't', tokens, 'n', count)
for i = 1, count do
  local skey = KEYS[2 + i]
  local resetsAt = tonumber(ARGV[4 + (i - 1) * 3 + 3])
  redis.call('HINCRBY', skey, 'ru', nanoUsd)
  redis.call('HINCRBY', skey, 'rt', tokens)
  redis.call('PEXPIREAT', skey, resetsAt + grace)
  redis.call('HSET', rkey, 's' .. i, skey, 'e' .. i, resetsAt + grace)
end
redis.call('PEXPIRE', rkey, ttl + grace)
redis.call('ZADD', expKey, now + ttl, string.sub(rkey, #prefix + 3))
return held()
`;

/**
 * Frees a hold and, for a commit, adds the real spend, even after the hold expired.
 * KEYS: exp, hold. ARGV: id, record ('1' to add spend), nanoUsd, tokens.
 * Returns 1 when it applied, 2 when this same settle already applied, 3 for a commit that found a
 * scope missing before its window ended, so a budget lost the spend, and 0 when it could not
 * apply: a hold the store no longer has, or a commit for a hold that was released. A release of an
 * id with no hold marks it released, since its reserve may still be on its way.
 *
 * Redis keeps the writes of a script that fails partway, so the checks come before any write:
 * the amounts and every scope it will write, each counter in the exact form `HINCRBY` accepts.
 * A failed check leaves the hold as it was, still live and still on the expiry list, ready for a
 * retry once the scope is repaired. Beyond the commands a reservation uses, it needs only `DEL`,
 * which Redis 7 and later let it check before any write too.
 * A failure after the checks, such as a command an ACL denies, can still stop it partway, so each
 * scope is marked done in `p` right after its writes, and the sweep skips done scopes. Each scope
 * then frees the hold once, and a retry finishes the rest, keeping any loss found in `l`. Only when every scope is done is the hold replaced by the settled mark `d`,
 * which a repeat answers from.
 *
 * Notes on the Lua, by branch:
 * - No hold, on a release: the reserve may still be on its way, and must find the mark `d` and hold
 *   nothing.
 * - `acl_check_cmd`: `DEL` is the only command a reserve never needs, and Redis 7 and later can
 *   check it here, before any write.
 * - Finding scopes: one whose key is gone before it was due to expire was lost, so its budget misses
 *   the spend. `l` keeps a loss an earlier run found, since its scope is already marked done.
 * - Checking scopes: `pcall`, so a key of the wrong type is refused there without needing `TYPE`.
 * - `if lost`: written after the checks, so a refused settle leaves the hold as it was.
 */
export const SETTLE_SCRIPT = `${SERVER_NOW}
local rkey = KEYS[2]
local id = ARGV[1]
local record = ARGV[2] == '1'
local nanoUsd, tokens = tonumber(ARGV[3]), tonumber(ARGV[4])
${WHOLE}
if record and not (whole(nanoUsd) and whole(tokens)) then
  return redis.error_reply('usage store: commit amounts must be whole numbers of at least 0')
end
${SWEEP}
sweep()

local held = redis.call('HMGET', rkey, 'u', 't', 'n', 'x', 'd', 'p', 'l')
if held[5] then
  if not record then return 2 end
  if held[5] == '1' then return 2 end
  return held[5] == 'm' and 3 or 0
end
if not held[3] then
  if not record then
    redis.call('HSET', rkey, 'd', 0)
    redis.call('PEXPIRE', rkey, ${LATE_MS})
  end
  return 0
end
if redis.acl_check_cmd and not redis.acl_check_cmd('DEL', rkey) then
  return redis.error_reply('usage store: settling needs the DEL command')
end
local n, done = tonumber(held[3]), tonumber(held[6]) or 0
local u, tk = tonumber(held[1]), tonumber(held[2])
local unholding = not held[4]

local skeys, lost = {}, held[7] == '1'
for i = done + 1, n do
  local skey = redis.call('HGET', rkey, 's' .. i)
  if skey and redis.call('EXISTS', skey) == 1 then
    skeys[i] = skey
  elseif skey then
    local ends = tonumber(redis.call('HGET', rkey, 'e' .. i))
    if ends and now < ends then lost = true end
  end
end

for i = done + 1, n do
  local skey = skeys[i]
  if skey then
    local v = redis.pcall('HMGET', skey, 'su', 'st', 'ru', 'rt')
    if v.err then
      return redis.error_reply('usage store: a scope of this hold is not a usage scope')
    end
    if not (plain(v[1]) and plain(v[2]) and plain(v[3]) and plain(v[4])) then
      return redis.error_reply('usage store: a scope of this hold has a value that is not a whole number')
    end
    if record and not (whole((tonumber(v[1]) or 0) + nanoUsd) and whole((tonumber(v[2]) or 0) + tokens)) then
      return redis.error_reply('usage store: a scope of this hold would pass the safe integer range')
    end
  end
end

if lost then redis.call('HSET', rkey, 'l', 1) end

for i = done + 1, n do
  local skey = skeys[i]
  if skey then
    if unholding then
      local r = redis.call('HMGET', skey, 'ru', 'rt')
      redis.call('HSET', skey, 'ru', math.max(0, (tonumber(r[1]) or 0) - u), 'rt', math.max(0, (tonumber(r[2]) or 0) - tk))
    end
    if record then
      redis.call('HINCRBY', skey, 'su', nanoUsd)
      redis.call('HINCRBY', skey, 'st', tokens)
    end
  end
  redis.call('HSET', rkey, 'p', i)
end

redis.call('ZREM', expKey, id)
redis.call('DEL', rkey)
redis.call('HSET', rkey, 'd', record and (lost and 'm' or 1) or 0)
redis.call('PEXPIRE', rkey, ${LATE_MS})
return (record and lost) and 3 or 1
`;

/** Whether a `SETTLE_SCRIPT` reply means the store has this hold's outcome, else a throw. */
export function parseSettle(reply: unknown): boolean {
  // Only a number, or the string a client may turn one into: `Number` also reads `[1]` and `null`.
  const n = typeof reply === 'number' || typeof reply === 'string' ? Number(reply) : Number.NaN;
  if (n === 1 || n === 2) return true;
  if (n === 0 || n === 3) return false;
  throw new Error(`Unexpected usage store script reply: ${JSON.stringify(reply)}`);
}

/** Reads a scope. KEYS: exp, scope. Returns spent and reserved, nano dollars then tokens. */
export const READ_SCRIPT = `${SERVER_NOW}
local skey = KEYS[2]
${SWEEP}
sweep()

local v = redis.call('HMGET', skey, 'su', 'st', 'ru', 'rt')
return { tonumber(v[1]) or 0, tonumber(v[2]) or 0, tonumber(v[3]) or 0, tonumber(v[4]) or 0 }
`;

/** A reply of four whole numbers, else a throw. */
export function parseFour(reply: unknown): [number, number, number, number] {
  if (Array.isArray(reply) && reply.length === 4) {
    const numbers = reply.map(Number);
    if (numbers.every((n) => Number.isSafeInteger(n) && n >= 0)) {
      return numbers as [number, number, number, number];
    }
  }
  throw new Error(`Unexpected usage store script reply: ${JSON.stringify(reply)}`);
}

/** The reply of `RESERVE_SCRIPT`. */
export type ReserveReply =
  | { ok: true; used?: number[] }
  | { ok: false; index: number; remaining: number };

/** Reads a `RESERVE_SCRIPT` reply, else a throw. */
export function parseReserve(reply: unknown): ReserveReply {
  if (Array.isArray(reply) && reply.length >= 1) {
    if (Number(reply[0]) === 1) {
      const used = reply.slice(1).map(Number);
      if (used.length === 0) return { ok: true };
      if (used.every((n) => Number.isSafeInteger(n) && n >= 0)) return { ok: true, used };
      throw new Error(`Unexpected usage store script reply: ${JSON.stringify(reply)}`);
    }
    const index = Number(reply[1]);
    const remaining = Number(reply[2]);
    if (
      Number(reply[0]) === 0 &&
      reply.length === 3 &&
      Number.isInteger(index) &&
      index >= 1 &&
      Number.isSafeInteger(remaining) &&
      remaining >= 0
    ) {
      return { ok: false, index, remaining };
    }
  }
  throw new Error(`Unexpected usage store script reply: ${JSON.stringify(reply)}`);
}
