import { describe, expect, it } from 'vitest';

import { windowFor } from '../../../../src/internal/budgets/windows.utils.js';

const at = (iso: string) => Date.parse(iso);

describe('windowFor', () => {
  it('names the UTC hour, day and month a time falls in', () => {
    const now = at('2026-10-20T13:45:10Z');

    expect(windowFor('hour', now)).toEqual({
      id: 'hour:2026-10-20T13',
      resetsAtMs: at('2026-10-20T14:00:00Z'),
    });
    expect(windowFor('day', now)).toEqual({
      id: 'day:2026-10-20',
      resetsAtMs: at('2026-10-21T00:00:00Z'),
    });
    expect(windowFor('month', now)).toEqual({
      id: 'month:2026-10',
      resetsAtMs: at('2026-11-01T00:00:00Z'),
    });
  });

  it('rolls over into the next day, month and year', () => {
    expect(windowFor('hour', at('2026-10-31T23:30:00Z')).resetsAtMs).toBe(
      at('2026-11-01T00:00:00Z'),
    );
    expect(windowFor('day', at('2026-02-28T12:00:00Z')).resetsAtMs).toBe(
      at('2026-03-01T00:00:00Z'),
    );
    expect(windowFor('day', at('2028-02-28T12:00:00Z')).resetsAtMs).toBe(
      at('2028-02-29T00:00:00Z'),
    );
    expect(windowFor('month', at('2026-12-15T00:00:00Z')).resetsAtMs).toBe(
      at('2027-01-01T00:00:00Z'),
    );
  });

  it('gives a new id at the boundary and the same id just before it', () => {
    expect(windowFor('day', at('2026-10-20T23:59:59.999Z')).id).toBe('day:2026-10-20');
    expect(windowFor('day', at('2026-10-21T00:00:00Z')).id).toBe('day:2026-10-21');
  });

  describe('in a time zone', () => {
    const ny = 'America/New_York';

    it("starts the day on that zone's midnight", () => {
      // 02:30 UTC on 21 Oct is 22:30 on 20 Oct in New York (UTC-4).
      expect(windowFor('day', at('2026-10-21T02:30:00Z'), ny)).toEqual({
        id: 'day:2026-10-20',
        resetsAtMs: at('2026-10-21T04:00:00Z'),
      });
      expect(windowFor('month', at('2026-11-01T02:00:00Z'), ny)).toEqual({
        id: 'month:2026-10',
        // 1 Nov 00:00 is still daylight time, then the clocks fall back that night.
        resetsAtMs: at('2026-11-01T04:00:00Z'),
      });
    });

    it('follows the offset through the autumn change, when a day is 25 hours', () => {
      // Clocks fall back at 06:00 UTC on 1 Nov 2026. That day runs 04:00Z to 05:00Z the next day.
      const info = windowFor('day', at('2026-11-01T12:00:00Z'), ny);
      expect(info).toEqual({ id: 'day:2026-11-01', resetsAtMs: at('2026-11-02T05:00:00Z') });
    });

    it('follows the offset through the spring change, when a day is 23 hours', () => {
      // Clocks spring forward at 07:00 UTC on 8 Mar 2026. That day runs 05:00Z to 04:00Z.
      const info = windowFor('day', at('2026-03-08T12:00:00Z'), ny);
      expect(info).toEqual({ id: 'day:2026-03-08', resetsAtMs: at('2026-03-09T04:00:00Z') });
    });

    it('keeps a repeated autumn hour as two windows', () => {
      const first = windowFor('hour', at('2026-11-01T05:30:00Z'), ny);
      const second = windowFor('hour', at('2026-11-01T06:30:00Z'), ny);

      expect(first.id).not.toBe(second.id);
      expect(first.resetsAtMs).toBe(at('2026-11-01T06:00:00Z'));
      expect(second.resetsAtMs).toBe(at('2026-11-01T07:00:00Z'));
    });

    it('handles a zone with a half hour offset', () => {
      // Kolkata is UTC+5:30, so 19:00Z is 00:30 the next day there.
      expect(windowFor('hour', at('2026-10-20T19:10:00Z'), 'Asia/Kolkata')).toMatchObject({
        id: 'hour:2026-10-21T00@330',
        resetsAtMs: at('2026-10-20T19:30:00Z'),
      });
      expect(windowFor('day', at('2026-10-20T19:10:00Z'), 'Asia/Kolkata').resetsAtMs).toBe(
        at('2026-10-21T18:30:00Z'),
      );
    });

    it('is the same as UTC for UTC and for a zone at zero offset', () => {
      const now = at('2026-10-20T13:45:10Z');
      expect(windowFor('day', now, 'UTC')).toEqual(windowFor('day', now));
      expect(windowFor('day', now, 'Etc/GMT').resetsAtMs).toBe(windowFor('day', now).resetsAtMs);
    });
  });
});

describe('windowFor around clock changes', () => {
  /** Every 1,801 seconds across `from` to `to`, a step that lands on no boundary by habit. */
  function walk(per: 'hour' | 'day' | 'month', zone: string, from: string, to: string) {
    const left = new Set<string>();
    let current = windowFor(per, at(from), zone);
    // Never past the end of the window, so one shorter than the step is still seen.
    for (let now = at(from); now < at(to); now = Math.min(now + 1_801_000, current.resetsAtMs)) {
      const window = windowFor(per, now, zone);
      expect(window.resetsAtMs).toBeGreaterThan(now);
      if (window.id === current.id) {
        expect(window.resetsAtMs).toBe(current.resetsAtMs);
        continue;
      }
      // The last window ended exactly where this one starts, and never comes back.
      const end = current.resetsAtMs;
      expect(windowFor(per, end - 1000, zone).id).toBe(current.id);
      expect(windowFor(per, end, zone).id).toBe(window.id);
      left.add(current.id);
      expect(left.has(window.id)).toBe(false);
      current = window;
    }
  }

  it.each([
    ['America/Havana', '2026-03-05T00:00:00Z', '2026-03-11T00:00:00Z'],
    ['America/Havana', '2026-10-29T00:00:00Z', '2026-11-04T00:00:00Z'],
    ['America/Santiago', '2026-04-02T00:00:00Z', '2026-04-08T00:00:00Z'],
    ['America/Santiago', '2026-09-03T00:00:00Z', '2026-09-09T00:00:00Z'],
    ['Asia/Beirut', '2026-03-26T00:00:00Z', '2026-04-01T00:00:00Z'],
    ['America/New_York', '2026-10-29T00:00:00Z', '2026-11-04T00:00:00Z'],
    ['Australia/Lord_Howe', '2026-04-02T00:00:00Z', '2026-04-08T00:00:00Z'],
    ['Australia/Lord_Howe', '2026-10-01T00:00:00Z', '2026-10-07T00:00:00Z'],
    ['America/Goose_Bay', '2010-11-04T00:00:00Z', '2010-11-10T00:00:00Z'],
    ['Pacific/Apia', '2011-12-27T00:00:00Z', '2012-01-03T00:00:00Z'],
  ])('splits time in %s from %s into windows without gaps or overlaps', (zone, from, to) => {
    for (const per of ['hour', 'day', 'month'] as const) walk(per, zone, from, to);
  });

  it('starts a day with no midnight where the clock jumps to', () => {
    // Havana goes from 23:59 to 01:00.
    expect(windowFor('day', at('2026-03-07T20:00:00Z'), 'America/Havana')).toEqual({
      id: 'day:2026-03-07',
      resetsAtMs: at('2026-03-08T05:00:00Z'),
    });
  });

  it('starts a day with two midnights at the first', () => {
    // Havana goes from 00:59 back to 00:00.
    expect(windowFor('day', at('2026-10-31T20:00:00Z'), 'America/Havana').resetsAtMs).toBe(
      at('2026-11-01T04:00:00Z'),
    );
  });

  it('skips a day the zone never had', () => {
    // Samoa went from 29 to 31 December 2011.
    const last = windowFor('day', at('2011-12-30T09:00:00Z'), 'Pacific/Apia');
    expect(last).toEqual({ id: 'day:2011-12-29', resetsAtMs: at('2011-12-30T10:00:00Z') });
    expect(windowFor('day', last.resetsAtMs, 'Pacific/Apia').id).toBe('day:2011-12-31');
  });

  it('ends an hour at a half hour clock change', () => {
    // Lord Howe goes back 30 minutes at 02:00, so the 01:00 hour at +11 ends there.
    expect(windowFor('hour', at('2026-04-04T14:10:00Z'), 'Australia/Lord_Howe')).toEqual({
      id: 'hour:2026-04-05T01@660',
      resetsAtMs: at('2026-04-04T15:00:00Z'),
    });
    // Goose Bay changed at 00:01, so one window there lasted a minute.
    expect(windowFor('hour', at('2010-11-07T03:00:00Z'), 'America/Goose_Bay').resetsAtMs).toBe(
      at('2010-11-07T03:01:00Z'),
    );
  });

  it.each([
    'Etc/UTC',
    'utc',
    'UCT',
    'Etc/UCT',
    'GMT',
    'Etc/GMT',
    'Etc/GMT0',
    'Etc/GMT+0',
    'Etc/GMT-0',
    'GMT0',
    'Universal',
    'Etc/Universal',
    'Zulu',
    'Etc/Zulu',
    'Greenwich',
    'Etc/Greenwich',
    '+00:00',
  ])('gives %s the same windows as UTC', (zone) => {
    const now = at('2026-10-20T13:45:10Z');
    for (const per of ['hour', 'day', 'month'] as const) {
      expect(windowFor(per, now, zone)).toEqual(windowFor(per, now));
    }
  });

  it.each([
    ['Europe/Kiev', 'Europe/Kyiv'],
    ['Asia/Calcutta', 'Asia/Kolkata'],
    ['asia/kolkata', 'Asia/Kolkata'],
  ])('gives %s the same windows as %s', (old, current) => {
    const now = at('2026-10-25T00:30:00Z');
    for (const per of ['hour', 'day', 'month'] as const) {
      expect(windowFor(per, now, old)).toEqual(windowFor(per, now, current));
    }
  });
});
