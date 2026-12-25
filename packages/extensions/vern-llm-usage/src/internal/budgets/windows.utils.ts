import type { BudgetWindow } from '../../types/index.js';

export interface WindowInfo {
  /** e.g. `day:2026-10-20`. A new window has a new id. */
  id: string;
  /** The next boundary, as epoch milliseconds. */
  resetsAtMs: number;
}

export const DEFAULT_TIME_ZONE = 'UTC';

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Whether `timeZone` is an IANA zone this runtime knows. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Every spelling of UTC, so all of them share one set of windows on any Node or ICU version. */
const UTC_SPELLING = /^((etc\/)?(utc|uct|gmt([+-]?0)?|greenwich|universal|zulu)|[+-]00(:?00)?)$/i;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The wall clock in `timeZone` at `ms`, as the UTC milliseconds that read the same. */
function wallClockMs(ms: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(ms)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
}

/** Milliseconds `timeZone` is ahead of UTC at `ms`. */
function offsetMs(ms: number, timeZone: string): number {
  return wallClockMs(ms, timeZone) - Math.floor(ms / 1000) * 1000;
}

/** The first instant in `(low, high]` that `passed` accepts, to the second. `high` must pass. */
function firstInstant(low: number, high: number, passed: (ms: number) => boolean): number {
  let before = Math.floor(low / 1000);
  let after = Math.floor(high / 1000);
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (passed(middle * 1000)) after = middle;
    else before = middle;
  }
  return after * 1000;
}

/**
 * The first instant the wall clock of `timeZone` reads `wallMs` or later. A time that happens twice
 * starts at the first, and a skipped one where the clock jumps past it.
 */
function startOf(wallMs: number, timeZone: string): number {
  // The offsets on both sides of a change near `wallMs`. No zone is a day or more from UTC.
  const a = offsetMs(wallMs - 2 * DAY_MS, timeZone);
  const b = offsetMs(wallMs + 2 * DAY_MS, timeZone);
  const early = wallMs - Math.max(a, b);
  if (wallClockMs(early, timeZone) === wallMs) return early;
  return firstInstant(early, wallMs - Math.min(a, b), (ms) => wallClockMs(ms, timeZone) >= wallMs);
}

/** The calendar window `nowMs` falls in, in `timeZone` (UTC by default). */
export function windowFor(
  per: BudgetWindow,
  nowMs: number,
  timeZone: string = DEFAULT_TIME_ZONE,
): WindowInfo {
  if (UTC_SPELLING.test(timeZone)) return utcWindowFor(per, nowMs);

  const wallMs = wallClockMs(nowMs, timeZone);

  if (per === 'hour') {
    // A repeated autumn hour is two windows, told apart by the offset.
    const offset = offsetMs(nowMs, timeZone);
    const msIntoHour = (((wallMs % HOUR_MS) + HOUR_MS) % HOUR_MS) + (nowMs % 1000);
    let resetsAtMs = nowMs - msIntoHour + HOUR_MS;
    // A clock change inside the hour ends the window there.
    if (offsetMs(resetsAtMs - 1000, timeZone) !== offset) {
      resetsAtMs = firstInstant(nowMs, resetsAtMs, (ms) => offsetMs(ms, timeZone) !== offset);
    }
    return {
      id: `hour:${new Date(wallMs).toISOString().slice(0, 13)}@${offset / 60_000}`,
      resetsAtMs,
    };
  }

  // A clock set back across midnight reads the old date again after the next one has started.
  let date = Math.floor(wallMs / DAY_MS) * DAY_MS;
  if (nowMs >= startOf(date + DAY_MS, timeZone)) date += DAY_MS;

  const day = new Date(date);
  const iso = day.toISOString();
  if (per === 'day') {
    return { id: `day:${iso.slice(0, 10)}`, resetsAtMs: startOf(date + DAY_MS, timeZone) };
  }
  return {
    id: `month:${iso.slice(0, 7)}`,
    resetsAtMs: startOf(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1), timeZone),
  };
}

function utcWindowFor(per: BudgetWindow, nowMs: number): WindowInfo {
  const date = new Date(nowMs);
  const iso = date.toISOString();
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const hour = date.getUTCHours();

  // `Date.UTC` carries overflow into the next unit.
  switch (per) {
    case 'hour':
      return { id: `hour:${iso.slice(0, 13)}`, resetsAtMs: Date.UTC(year, month, day, hour + 1) };
    case 'day':
      return { id: `day:${iso.slice(0, 10)}`, resetsAtMs: Date.UTC(year, month, day + 1) };
    case 'month':
      return { id: `month:${iso.slice(0, 7)}`, resetsAtMs: Date.UTC(year, month + 1, 1) };
  }
}
