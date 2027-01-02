/** Scripts read time from Redis (`TIME`), so one process's skewed clock can't distort a shared bucket. */
const SERVER_NOW = `
if redis.replicate_commands then redis.replicate_commands() end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

/**
 * When Redis ran the script, in microseconds. Every script that reports or returns capacity replies
 * with it, since commands need not run in the order they were issued.
 */
const RAN_AT = 'tonumber(t[1]) * 1000000 + tonumber(t[2])';

/**
 * A per minute bucket's ceiling: KEYS[2] with AIMD, else `initCap`. A stored ceiling is held inside
 * this process's `minCapacity` and `maxCapacity`, the last two ARGV, since the key never expires and
 * another config may have written it.
 */
const READ_CAP = `
local cap = initCap
local minCap, maxCap = tonumber(ARGV[#ARGV - 1]), tonumber(ARGV[#ARGV])
if KEYS[2] then
  cap = math.min(math.max(tonumber(redis.call('HGET', KEYS[2], 'cap')) or initCap, minCap), maxCap)
end
`;

/**
 * How long a per minute bucket's key lives: until it has refilled whole, so a debt is not forgotten,
 * and at least two minutes for the take records. At most a day: a debt that takes longer to repay is
 * a wrong usage report, and would keep an idle bucket locked for years.
 */
const KEEP_FOR = 'math.min(86400000, math.max(120000, math.ceil((cap - avail) * 60000 / cap)))';

/** How long a per minute bucket remembers a take, so it can be undone, in ms. A minute refills it whole. */
export const TAKE_RECORD_MS = 60_000;

/**
 * Takes `amount` from a per minute bucket, and records it in the bucket under `takeId`. KEYS: bucket,
 * ceiling key if any. ARGV: initialCapacity, amount, takeId, then the bounds with a ceiling key.
 *
 * A take already recorded is a command the client resent after its reply was lost, so it is not
 * charged again. A full bucket has repaid every take so far, so undoing one would add capacity.
 * Each call forgets a few old takes, more than the one it adds, so none stalls Redis. The balance is
 * clamped to the ceiling even with no time passed, since the ceiling may have been lowered.
 */
export const TAKE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local initCap = tonumber(ARGV[1])
local amount = tonumber(ARGV[2])
local takeId = ARGV[3]
${READ_CAP}

if redis.call('HEXISTS', key, 't:' .. takeId) == 1 then
  return { 1, redis.call('HGET', key, 'avail'), tostring(cap), '-1', ${RAN_AT} }
end

local ratePerMs = cap / 60000

local last = tonumber(redis.call('HGET', key, 'last')) or now
local avail = tonumber(redis.call('HGET', key, 'avail')) or cap

avail = math.min(cap, avail + math.max(0, now - last) * ratePerMs)
last = math.max(last, now)

local h = redis.call('HMGET', key, 'seq', 'repaid', 'oldest')
local seq = tonumber(h[1] or '0')
local repaid = tonumber(h[2] or '0')
local oldest = tonumber(h[3] or '1')

if avail >= cap then repaid = seq end

for _ = 1, 10 do
  if oldest > seq then break end
  local id = redis.call('HGET', key, 'n:' .. oldest)
  local record = redis.call('HGET', key, 't:' .. id)
  if record and oldest > repaid then
    local takenAt = tonumber(string.match(record, ':(%d+):'))
    if now - takenAt < ${TAKE_RECORD_MS} then break end
  end
  redis.call('HDEL', key, 'n:' .. oldest, 't:' .. id)
  oldest = oldest + 1
end

local ok = 0
local waitMs = -1
if avail >= amount then
  avail = avail - amount
  ok = 1
  seq = seq + 1
  redis.call('HSET', key, 'n:' .. seq, takeId, 't:' .. takeId, seq .. ':' .. now .. ':' .. ARGV[2])
elseif ratePerMs > 0 then
  waitMs = (amount - avail) / ratePerMs
end

redis.call('HSET', key,
  'avail', avail, 'last', last, 'seq', seq, 'repaid', repaid, 'oldest', oldest)
redis.call('PEXPIRE', key, ${KEEP_FOR})

return { ok, tostring(avail), tostring(cap), tostring(waitMs), ${RAN_AT} }
`;

/**
 * Gives `amount` back, capped at the ceiling. KEYS as TAKE_SCRIPT. ARGV: initialCapacity, amount,
 * then any bounds. Returns when it ran.
 */
export const GIVE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local initCap = tonumber(ARGV[1])
local amount = tonumber(ARGV[2])
${READ_CAP}

local avail = math.min(cap, (tonumber(redis.call('HGET', key, 'avail')) or cap) + amount)
redis.call('HSET', key, 'avail', avail)
-- A debt on an expired bucket repays from now, not from the next take.
redis.call('HSETNX', key, 'last', now)
redis.call('PEXPIRE', key, ${KEEP_FOR})

return ${RAN_AT}
`;

/**
 * Undoes one take, whether or not its reply ever arrived. Changes nothing when this bucket has no
 * record of it: never applied, already undone, or the bucket has expired or refilled since. Returns
 * when it ran. KEYS as
 * TAKE_SCRIPT. ARGV: initialCapacity, takeId, then any bounds.
 */
export const UNDO_TAKE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local initCap = tonumber(ARGV[1])
local field = 't:' .. ARGV[2]

local record = redis.call('HGET', key, field)
if not record then return ${RAN_AT} end
redis.call('HDEL', key, field)

local seq, amount = string.match(record, '^(%d+):%d+:(.+)$')
if tonumber(seq) <= tonumber(redis.call('HGET', key, 'repaid')) then return ${RAN_AT} end
${READ_CAP}

local avail = tonumber(redis.call('HGET', key, 'avail'))
redis.call('HSET', key, 'avail', math.min(cap, avail + tonumber(amount)))
redis.call('PEXPIRE', key, ${KEEP_FOR})

return ${RAN_AT}
`;

/**
 * Takes a concurrency lease, a sorted set member that lapses unless renewed. ARGV: capacity, leaseId,
 * leaseMs. A lease already held was resent after its reply was lost, so it succeeds even with no slot
 * left. The newest lease has the latest expiry, so the key can expire with it.
 */
export const TAKE_LEASE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local cap = tonumber(ARGV[1])
local leaseId = ARGV[2]
local leaseMs = tonumber(ARGV[3])

redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local used = redis.call('ZCARD', key)

if redis.call('ZSCORE', key, leaseId) then
  return { 1, tostring(cap - used), tostring(cap), '-1', ${RAN_AT} }
end

if used >= cap then
  return { 0, tostring(cap - used), tostring(cap), '-1', ${RAN_AT} }
end

redis.call('ZADD', key, now + leaseMs, leaseId)
redis.call('PEXPIRE', key, leaseMs)

return { 1, tostring(cap - used - 1), tostring(cap), '-1', ${RAN_AT} }
`;

/** Renews a live lease. Returns 1, or 0 if it was gone. ARGV: leaseId, leaseMs. */
export const RENEW_LEASE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local leaseId = ARGV[1]
local leaseMs = tonumber(ARGV[2])

if not redis.call('ZSCORE', key, leaseId) then return 0 end

redis.call('ZADD', key, now + leaseMs, leaseId)
redis.call('PEXPIRE', key, leaseMs)
return 1
`;

/** Ends a lease and wakes waiters. ARGV: leaseId, channel. Returns when it ran. */
export const GIVE_LEASE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local leaseId = ARGV[1]
local channel = ARGV[2]

redis.call('ZREM', key, leaseId)
redis.call('PUBLISH', channel, key)

return ${RAN_AT}
`;

/**
 * The shared FIFO line: one hash of leased tickets. ARGV: op, id, leaseMs,
 * channel, maxSize. Ops: peek, enter (refused when full), check (renews,
 * rejoins if lapsed, so an admitted waiter is never refused), leave. Lapsed
 * waiters are pruned, which wakes the line since the head may have left, and
 * the hash is deleted once only its counter is left. Returns { isHead, depth,
 * full }.
 */
export const QUEUE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local op = ARGV[1]
local id = ARGV[2]
local leaseMs = tonumber(ARGV[3])
local channel = ARGV[4]
local maxSize = tonumber(ARGV[5] or '0')
local mine = 'w:' .. id
local full = 0

local live = {}
local pruned = false
local fields = redis.call('HGETALL', key)
for i = 1, #fields, 2 do
  local field = fields[i]
  if string.sub(field, 1, 2) == 'w:' then
    local sep = string.find(fields[i + 1], ':', 1, true)
    local ticket = tonumber(string.sub(fields[i + 1], 1, sep - 1))
    local expiry = tonumber(string.sub(fields[i + 1], sep + 1))
    if expiry <= now then
      redis.call('HDEL', key, field)
      pruned = true
    else
      live[#live + 1] = { field, ticket }
    end
  end
end

local function isLive(field)
  for _, entry in ipairs(live) do if entry[1] == field then return true end end
  return false
end

local function head()
  local best = nil
  for _, entry in ipairs(live) do
    if best == nil or entry[2] < best[2] then best = entry end
  end
  return best
end

local existed = isLive(mine)

if op == 'leave' then
  if existed then
    redis.call('HDEL', key, mine)
    pruned = true
  end
elseif op == 'enter' and not existed and maxSize > 0 and #live >= maxSize then
  full = 1
elseif op == 'enter' or op == 'check' then
  if not existed then
    local ticket = redis.call('HINCRBY', key, 'next', 1)
    redis.call('HSET', key, mine, ticket .. ':' .. (now + leaseMs))
    live[#live + 1] = { mine, ticket }
  elseif op == 'check' then
    for _, entry in ipairs(live) do
      if entry[1] == mine then
        redis.call('HSET', key, mine, entry[2] .. ':' .. (now + leaseMs))
      end
    end
  end
end

if redis.call('HLEN', key) <= 1 then
  redis.call('DEL', key)
else
  redis.call('PEXPIRE', key, leaseMs * 2)
end

if pruned then redis.call('PUBLISH', channel, key) end

local first = head()
local depth = #live
if op == 'leave' then
  depth = math.max(0, depth - (existed and 1 or 0))
  first = nil
end
return { (first ~= nil and first[1] == mine) and 1 or 0, depth, full }
`;

/** Parses QUEUE_SCRIPT's `{ isHead, depth, full }` reply. */
export function parseQueueResult(raw: unknown): { isHead: boolean; depth: number; full: boolean } {
  const [isHead, depth, full] = raw as [number, number, number | undefined];
  return { isHead: isHead === 1, depth: Number(depth), full: full === 1 };
}

/**
 * AIMD resize: add amount / ceiling on 'grow', as core does, multiply on 'shrink', at most one shrink per
 * shrinkWindowMs across processes. KEYS: bucket, ceiling key. ARGV: op,
 * amount, initialCapacity, shrinkWindowMs, minCapacity, maxCapacity.
 */
export const RESIZE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local op = ARGV[1]
local amount = tonumber(ARGV[2])
local initCap = tonumber(ARGV[3])
local shrinkWindowMs = tonumber(ARGV[4])
${READ_CAP}

if op == 'grow' then
  cap = math.min(cap + amount / cap, maxCap)
else
  local shrunkAt = tonumber(redis.call('HGET', KEYS[2], 'shrunkAt'))
  if shrunkAt and now >= shrunkAt and now - shrunkAt < shrinkWindowMs then
    return tostring(cap)
  end
  redis.call('HSET', KEYS[2], 'shrunkAt', now)
  cap = math.max(cap * amount, minCap)
end

local avail = math.min(tonumber(redis.call('HGET', key, 'avail')) or cap, cap)

redis.call('HSET', KEYS[2], 'cap', cap)
redis.call('HSET', key, 'avail', avail)
redis.call('PEXPIRE', key, 120000)

return tostring(cap)
`;

/** Reads one bucket without writing. ARGV: mode, initialCapacity, any bounds. Returns { avail, cap, ranAt }. */
export const STATE_SCRIPT = `${SERVER_NOW}
local key = KEYS[1]
local mode = ARGV[1]
local initCap = tonumber(ARGV[2])

if mode == 'lease' then
  local live = redis.call('ZCOUNT', key, '(' .. now, '+inf')
  return { tostring(math.max(0, initCap - live)), tostring(initCap), ${RAN_AT} }
end

${READ_CAP}
local last = tonumber(redis.call('HGET', key, 'last')) or now
local avail = tonumber(redis.call('HGET', key, 'avail')) or cap
avail = math.min(cap, avail + math.max(0, now - last) * (cap / 60000))

return { tostring(avail), tostring(cap), ${RAN_AT} }
`;

export interface TakeResult {
  ok: boolean;
  avail: number;
  cap: number;
  /** Ms until the amount is available, or -1 for a concurrency bucket. */
  waitMs: number;
  ranAt: number;
}

/** Parses a TAKE_SCRIPT or TAKE_LEASE_SCRIPT reply. */
export function parseTakeResult(raw: unknown): TakeResult {
  const [ok, avail, cap, waitMs, ranAt] = raw as [number, string, string, string, number];
  return {
    ok: ok === 1,
    avail: Number(avail),
    cap: Number(cap),
    waitMs: Number(waitMs),
    ranAt: Number(ranAt),
  };
}

/** Parses STATE_SCRIPT's `{ avail, cap, ranAt }` reply. */
export function parseStateResult(raw: unknown): { avail: number; cap: number; ranAt: number } {
  const [avail, cap, ranAt] = raw as [string, string, number];
  return { avail: Number(avail), cap: Number(cap), ranAt: Number(ranAt) };
}
