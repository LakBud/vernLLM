import { describe, expect, it } from 'vitest';

import { keywords, patterns, type Finding, type Segment } from '../../../src/index.js';

const signal = new AbortController().signal;
const user = (text: string): Segment => ({ text, source: 'user' });

// Secret shaped values are put together here, so no file holds a whole one for a scanner to flag.
const stripeKey = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');
const jwt = (signature: string): string =>
  ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', signature].join('.');
const pem = (kind: string, body: string): string => {
  const fence = '-'.repeat(5);
  return `${fence}BEGIN ${kind}PRIVATE KEY${fence}\n${body}\n${fence}END ${kind}PRIVATE KEY${fence}`;
};

/** The matched texts of one segment, by kind. */
function found(detector: ReturnType<typeof patterns>, text: string): [string, string][] {
  const findings = detector([user(text)], signal) as Finding[];
  return findings.map((finding) => [finding.label!, text.slice(finding.start, finding.end)]);
}

describe('patterns', () => {
  describe('email', () => {
    const detect = patterns(['email']);

    it('finds an address, and only the address', () => {
      expect(found(detect, 'Write to jane.doe+x@mail.acme.co.uk, please')).toEqual([
        ['email', 'jane.doe+x@mail.acme.co.uk'],
      ]);
    });

    it('does not read a sentence ending as part of the domain', () => {
      expect(found(detect, 'it is jane@acme.com.')).toEqual([['email', 'jane@acme.com']]);
    });

    it('finds addresses with Latin, Greek and Cyrillic letters, however they are composed', () => {
      for (const address of [
        'josé@example.com',
        'jose\u0301@example.com',
        'user@müller.de',
        'иван@почта.рф',
        'νίκος@παράδειγμα.ελ',
      ]) {
        expect(found(detect, `to ${address}, today`)).toEqual([['email', address]]);
      }
    });

    it('leaves text in other scripts beside an address out of it', () => {
      for (const text of ['メールはjane@acme.comです', '邮箱jane@acme.com。', '✉️jane@acme.com']) {
        expect(found(detect, text)).toEqual([['email', 'jane@acme.com']]);
      }
    });

    it('leaves an at sign without an address alone', () => {
      expect(found(detect, 'meet @ noon, user@, @home, a@b')).toEqual([]);
    });
  });

  describe('card', () => {
    const detect = patterns(['card']);

    it('finds a number that passes the Luhn check, with or without separators', () => {
      expect(found(detect, 'pay 4111 1111 1111 1111 now')).toEqual([
        ['card', '4111 1111 1111 1111'],
      ]);
      expect(found(detect, '4111-1111-1111-1111')).toEqual([['card', '4111-1111-1111-1111']]);
      expect(found(detect, '4111111111111111')).toEqual([['card', '4111111111111111']]);
    });

    it('leaves a number that fails it alone', () => {
      expect(found(detect, '4111 1111 1111 1112')).toEqual([]);
    });

    it('leaves a longer run of digits alone', () => {
      expect(found(detect, '4111111111111111999999')).toEqual([]);
    });
  });

  describe('iban', () => {
    const detect = patterns(['iban']);

    it('finds a valid one, spaced or not', () => {
      expect(found(detect, 'to NO93 8601 1117 947 today')).toEqual([
        ['iban', 'NO93 8601 1117 947'],
      ]);
      expect(found(detect, 'GB82WEST12345698765432')).toEqual([['iban', 'GB82WEST12345698765432']]);
      expect(found(detect, 'GB82 WEST 1234 5698 7654 32')).toHaveLength(1);
    });

    it('leaves one with a wrong check digit alone', () => {
      expect(found(detect, 'GB83 WEST 1234 5698 7654 32')).toEqual([]);
      expect(found(detect, 'gb83 west 1234 5698 7654 32')).toEqual([]);
    });

    it('finds a lowercase one, and only it, when words follow', () => {
      for (const iban of [
        'de89370400440532013000',
        'de89 3704 0044 0532 0130 00',
        'no93 8601 1117 947',
        'gb82 west 1234 5698 7654 32',
      ]) {
        expect(found(detect, `to ${iban} this week ok`)).toEqual([['iban', iban]]);
      }
      expect(found(detect, 'ab12 then de89 3704 0044 0532 0130 00 more')).toEqual([
        ['iban', 'de89 3704 0044 0532 0130 00'],
      ]);
    });

    it('takes a lowercase one only at the length its country has', () => {
      // The checksum holds for both, and a hex id can pass it by chance.
      expect(found(detect, 'ab12cdef0123456789abcdef01234516')).toEqual([]);
      expect(found(detect, 'zz68370400440532013000')).toEqual([]);
      expect(found(detect, 'de89370400440532013000abc')).toEqual([]);
    });

    it('leaves a mixed case one alone', () => {
      expect(found(detect, 'De89370400440532013000')).toEqual([]);
    });
  });

  describe('phone', () => {
    const detect = patterns(['phone']);

    it('finds international and local numbers', () => {
      expect(found(detect, 'call +47 912 34 567.')).toEqual([['phone', '+47 912 34 567']]);
      expect(found(detect, 'or 912 34 567')).toEqual([['phone', '912 34 567']]);
      expect(found(detect, '(415) 555-0132')).toEqual([['phone', '(415) 555-0132']]);
    });

    it.each([
      '+1 415 555 2671',
      '+1-555-12-12-2024',
      '+1.415.555.2671',
      '(415) 555-2671',
      '415-555-2671',
      '415.555.2671',
      '1-800-555-0199',
      '+44 20 7946 0958',
      '+33 1 42 68 53 00',
      '+33 1.42.68.53.00',
      '+49 30 901820',
      '+49-89-12-2034',
      '+39 06 6982',
      '+34 912 34 56 78',
      '+31 20 624 1111',
      '+46 8-123 456 78',
      '+47 22 12 34 56',
      '+45 33 12 34 56',
      '+358 9 1234567',
      '+41 44 668 18 00',
      '+43-1-74-1916-03',
      '+48 22 123-45-67',
      '+7 (495) 123-45-67',
      '+81 3-1234-5678',
      '+86 10 6552 9988',
      '+91 98765-43210',
      '+82 2-312-3456',
      '+61 2 9374 4000',
      '+55 (11) 91234-5678',
      '+54 9 11 2345-6789',
      '+90 (212) 123 45 67',
      '+380 44 123-45-67',
      '+420 123 456 789',
    ])('finds %s, alone and beside a date', (number) => {
      for (const text of [
        `call ${number} now`,
        `2026-12-22 ${number} now`,
        `22.12.2026 - ${number}`,
        `call ${number} 2026-12-22`,
      ]) {
        const covered = found(detect, text).some(([, value]) => value.includes(number));
        expect([text, covered]).toEqual([text, true]);
      }
    });

    it('finds a number whose end reads as a date, though not after one', () => {
      expect(found(detect, 'call 8-800-12-12-2000 now')).toHaveLength(1);
      expect(found(detect, 'call 8-800-12-12-2000 2026-12-22')).toHaveLength(1);
    });

    it.each(['020 7946 0958', '(02) 9374 4000'])('finds %s, alone and before a date', (number) => {
      for (const text of [`call ${number} now`, `call ${number} 2026-12-22`]) {
        expect(found(detect, text)).toEqual([['phone', expect.stringContaining(number)]]);
      }
    });

    it('reads a number after one date or two', () => {
      for (const text of [
        '2026-12-22 415-555-2671',
        '2026-12-22 2026-12-23 415-555-2671',
        '22/12/2026: 415-555-2671',
      ]) {
        expect(found(detect, text)).toEqual([['phone', '415-555-2671']]);
      }
    });

    it('leaves dates, timestamps and bare digits alone', () => {
      expect(found(detect, 'on 2026-10-24')).toEqual([]);
      expect(found(detect, 'at 2026-10-24 10')).toEqual([]);
      expect(found(detect, '24.10.2026')).toEqual([]);
      expect(found(detect, 'order 12345678')).toEqual([]);
      expect(found(detect, 'v1.2.3.4')).toEqual([]);
    });
  });

  describe('ip', () => {
    const detect = patterns(['ip']);

    it('finds IPv4 and IPv6 addresses', () => {
      expect(found(detect, 'from 192.168.1.20 and 2001:db8::1 ok')).toEqual([
        ['ip', '192.168.1.20'],
        ['ip', '2001:db8::1'],
      ]);
    });

    it('leaves what is not an address alone', () => {
      expect(found(detect, '256.1.1.1 and 01.02.03.04 and 10:30:00 and a :: b')).toEqual([]);
    });
  });

  describe('secrets', () => {
    const detect = patterns(['secrets']);

    it.each([
      ['an AWS access key', 'AKIAIOSFODNN7EXAMPLE'],
      ['an Anthropic key', 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345'],
      ['an OpenAI key', 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz012345'],
      ['a GitHub token', `ghp_${'a1B2'.repeat(9)}`],
      ['a Slack token', 'xoxb-1234567890-abcdefghij'],
      ['a Stripe key', stripeKey],
      ['a JWT', jwt('dBjftJeZ4CVPmB92K27uhbUJU1p1r')],
      ['a private key block', pem('RSA ', 'MIIEowIBAAKCAQEA\nabc')],
    ])('finds %s', (_name, secret) => {
      expect(found(detect, `here: ${secret} done`)).toEqual([['secrets', secret]]);
    });

    it('leaves ordinary words and short tokens alone', () => {
      expect(found(detect, 'a task-oriented sk-short and AKIA123')).toEqual([]);
    });
  });

  it('finds a phone number right after an IBAN, whatever the case of the IBAN', () => {
    const detect = patterns(['iban', 'phone']);
    for (const iban of ['de89 3704 0044 0532 0130 00', 'DE89 3704 0044 0532 0130 00']) {
      for (const between of [' ', '-']) {
        expect(found(detect, `${iban}${between}415-555-2671`)).toEqual([
          ['iban', iban],
          ['phone', '415-555-2671'],
        ]);
      }
      // What is left of a match after the IBAN has to be a number by itself.
      expect(found(detect, `${iban} 42`)).toEqual([['iban', iban]]);
    }
  });

  it('reads the whole number after an IBAN whose end reads as part of it', () => {
    const detect = patterns(['iban', 'phone']);
    for (const iban of ['be68 5390 0754 7034', 'no93 8601 1117 947']) {
      expect(found(detect, `${iban} 415-555-2671`)).toEqual([
        ['iban', iban],
        ['phone', '415-555-2671'],
      ]);
    }
  });

  it('joins a number read again with the match after it', () => {
    const iban = 'de89 3704 0044 0532 0130 00';
    expect(found(patterns(['iban', 'phone']), `${iban} 415 555 2671  - 912 345 678`)).toEqual([
      ['iban', iban],
      ['phone', '415 555 2671  - 912 345 678'],
    ]);
  });

  it('keeps the first kind when matches overlap, so a card is not also a phone number', () => {
    const detect = patterns(['phone', 'card']);
    expect(found(detect, '4111 1111 1111 1111')).toEqual([['card', '4111 1111 1111 1111']]);
  });

  it('reports findings in the order of the text, against the segment they are in', () => {
    const detect = patterns(['email', 'ip']);
    const findings = detect([user('none here'), user('a@b.co then 10.0.0.1')], signal) as Finding[];
    expect(findings).toEqual([
      { segment: 1, label: 'email', start: 0, end: 6 },
      { segment: 1, label: 'ip', start: 12, end: 20 },
    ]);
  });

  it('takes your own patterns, and finds every match even without the g flag', () => {
    const detect = patterns({ ticket: /TCK-\d+/, code: /X\d/i });
    expect(found(detect, 'TCK-1 and TCK-22, x9')).toEqual([
      ['ticket', 'TCK-1'],
      ['ticket', 'TCK-22'],
      ['code', 'x9'],
    ]);
  });

  it('is a pure function: the same text always gives the same answer', () => {
    const detect = patterns(['email', 'phone']);
    const text = 'jane@acme.com +47 912 34 567';
    const first = found(detect, text);
    expect(found(detect, text)).toEqual(first);
    expect(first).toHaveLength(2);
  });

  it('rejects a mistake when it is built, not when it runs', () => {
    expect(() => patterns([])).toThrow(/at least one kind/);
    expect(() => patterns(['passport' as 'email'])).toThrow(/unknown kind "passport"/);
    expect(() => patterns({})).toThrow(/at least one pattern/);
    expect(() => patterns({ x: 'x' as unknown as RegExp })).toThrow(/"x" must be a RegExp/);
  });

  it('reads a long text without a match in linear time', () => {
    const detect = patterns(['email', 'phone', 'card', 'iban', 'ip', 'secrets']);
    const hostile = [
      'a.'.repeat(50_000),
      '1 '.repeat(50_000),
      `${'a'.repeat(100_000)}@`,
      `${'1.'.repeat(30_000)}x`,
      `AB12${' ABCD'.repeat(50_000)}`,
      'ab12 '.repeat(20_000),
      'a@'.repeat(50_000),
      '2026-12-22 '.repeat(10_000),
    ];
    const started = performance.now();
    for (const text of hostile) detect([user(text)], signal);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('keywords', () => {
  const run = (detect: ReturnType<typeof keywords>, text: string) =>
    (detect([user(text)], signal) as Finding[]).map((finding) =>
      text.slice(finding.start, finding.end),
    );

  it('matches whole words only, whatever the case', () => {
    const detect = keywords(['project-x', 'cat']);
    expect(run(detect, 'Project-X is a cat, not a concatenation or CATS')).toEqual([
      'Project-X',
      'cat',
    ]);
  });

  it('can be case sensitive', () => {
    expect(run(keywords(['Acme'], { caseSensitive: true }), 'Acme, acme, ACME')).toEqual(['Acme']);
  });

  it('prefers the longer phrase and escapes what it is given', () => {
    expect(run(keywords(['top', 'top secret (v2)']), 'a top secret (v2) memo, top.')).toEqual([
      'top secret (v2)',
      'top',
    ]);
  });

  it('reports the kind keyword, never the word itself', () => {
    const findings = keywords(['hunter2'])([user('my hunter2')], signal) as Finding[];
    expect(findings.map((finding) => finding.label)).toEqual(['keyword']);
  });

  it('rejects an empty list or an empty word', () => {
    expect(() => keywords([])).toThrow(/at least one word/);
    expect(() => keywords(['ok', ''])).toThrow(/non empty string/);
  });
});

describe('patterns on hostile input', () => {
  // Generous on purpose: backtracking blow-up takes seconds or more, and a busy machine can add
  // a few hundred milliseconds to a run that is normally far below this.
  const BOUND_MS = 1500;

  const time = (detect: ReturnType<typeof patterns>, text: string) => {
    const started = performance.now();
    const hits = detect([user(text)], signal) as Finding[];
    return { ms: performance.now() - started, hits };
  };

  it('reads a long run of JWT lookalikes in bounded time', () => {
    const { ms, hits } = time(patterns(['secrets']), 'eyJ'.repeat(30000));
    expect(hits).toEqual([]);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it('reads repeated private key headers without a closing line in bounded time', () => {
    const header = `${pem('RSA ', 'x').split('\n')[0]}\n`;
    const { ms } = time(patterns(['secrets']), header.repeat(3000));
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it('still finds a real token and a real key', () => {
    const token = jwt('abcdefghijk_lmn');
    const key = pem('', 'MIIEvQIBADANBg');
    expect(found(patterns(['secrets']), `t ${token} t`)).toEqual([['secrets', token]]);
    expect(found(patterns(['secrets']), `k ${key} k`)).toEqual([['secrets', key]]);
  });
});

describe('patterns, edges', () => {
  it('finds a card whose doubled digits carry', () => {
    expect(found(patterns(['card']), 'card 4012 8888 8888 1881.')).toEqual([
      ['card', '4012 8888 8888 1881'],
    ]);
  });

  it('rejects an IBAN-like text that is too short or too long, or has a bad checksum', () => {
    const detect = patterns(['iban']);
    expect(found(detect, 'DE89 3704 0044')).toEqual([]);
    expect(found(detect, 'DE89 1111 1111 1111 1111 1111 1111 1111 123')).toEqual([]);
    expect(found(detect, 'DE89 3704 0044 0532 0130 01')).toEqual([]);
    expect(found(detect, 'DE89 3704 0044 0532 0130 00')).toEqual([
      ['iban', 'DE89 3704 0044 0532 0130 00'],
    ]);
  });

  it('leaves phone-like digits that are too few or too many alone', () => {
    const detect = patterns(['phone']);
    expect(found(detect, 'a 1------2 b')).toEqual([]);
    expect(found(detect, 'a 1234-5678-9012-3456-7 b')).toEqual([]);
  });

  it('takes your own patterns, with or without the g flag, and skips empty matches', () => {
    expect(found(patterns({ ticket: /TCK-\d+/ }), 'see TCK-12')).toEqual([['ticket', 'TCK-12']]);
    expect(found(patterns({ ticket: /TCK-\d+/g }), 'see TCK-12')).toEqual([['ticket', 'TCK-12']]);
    expect(found(patterns({ any: /x*/g }), 'axb')).toEqual([['any', 'x']]);
    expect(found(patterns({ a: /abc/, b: /bcd/ }), 'abcd')).toEqual([['a', 'abc']]);
  });

  it('rejects a bad list of kinds or patterns', () => {
    expect(() => patterns([])).toThrow(/at least one kind/);
    expect(() => patterns(['nope' as never])).toThrow(/unknown kind/);
    expect(() => patterns({})).toThrow(/at least one pattern/);
    expect(() => patterns({ a: 'x' as unknown as RegExp })).toThrow(/must be a RegExp/);
  });
});
