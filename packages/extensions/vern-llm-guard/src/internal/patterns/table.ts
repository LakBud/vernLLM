import { isIPv4, isIPv6 } from 'node:net';

import { cardNumber, ibanLower, ibanValid, phoneValid } from './validators.utils.js';

// Letters of the scripts that put spaces between words, and the marks a decomposed one ends in.
// Others, such as Japanese, are written right against an address, so they are not part of one.
const LETTERS = String.raw`\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\u0300-\u036f`;
const LOCAL = `[${LETTERS}0-9_.%+-]`;
const LABEL = `[${LETTERS}0-9-]`;

// A date, with a year of two digits or four.
const DATE = String.raw`(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})(?!\d)`;
// Further in, only a year of four digits counts: `1.42.68` is part of a French number.
const DATE_INSIDE = String.raw`(?<!\d)(?:(?:19|20)\d\d[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./](?:19|20)\d\d)(?!\d)`;

/** The kinds `patterns` knows how to find. */
export type PatternKind = 'email' | 'phone' | 'card' | 'iban' | 'ip' | 'secrets';

export interface Pattern {
  regex: RegExp;
  /** Cuts false positives: the match is kept only if this returns `true`. */
  valid?: (match: string) => boolean;
  /**
   * For numbers written in groups: the start of a match that is the value, if any. Such a pattern
   * is also tried from each later group, with `later` set.
   */
  leading?: (match: string, later: boolean) => string | undefined;
}

/**
 * Checked in this order, and a match overlapping an earlier kind's is dropped. A card number is
 * never also a phone number, and a key is never also anything else.
 */
export const ORDER: readonly PatternKind[] = ['secrets', 'email', 'iban', 'card', 'ip', 'phone'];

export const PATTERNS: Record<PatternKind, readonly Pattern[]> = {
  secrets: [
    {
      // The body is bounded, so text full of headers with no end costs a fixed amount for each.
      regex:
        /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]{0,8192}?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----)?/g,
    },
    {
      // Each part is read once and kept (the lookahead and its back reference), and is bounded,
      // so a long run of look alike text cannot make the scan quadratic.
      regex: /\b(?=(eyJ[\w-]{8,4096}))\1\.(?=(eyJ[\w-]{8,4096}))\2\.(?=([\w-]{8,4096}))\3/g,
    },
    { regex: /\bsk-(?:ant-|proj-)?[\w-]{20,}/g },
    { regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,})/g },
    { regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
    { regex: /\bAIza[\w-]{35}\b/g },
    { regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
    { regex: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g },
    { regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  ],
  email: [
    {
      // Starts only where a run of address characters starts, so a long run is read once.
      regex: new RegExp(
        String.raw`(?<!${LOCAL})${LOCAL}+@${LABEL}+(?:\.${LABEL}+)*\.[${LETTERS}]{2,}`,
        'gu',
      ),
    },
  ],
  iban: [
    {
      regex: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g,
      valid: ibanValid,
    },
    {
      // Words in lowercase look like more groups, so the match is cut to its country's length.
      regex: /\b[a-z]{2}\d{2}(?: ?[a-z0-9]{4}){2,7}(?: ?[a-z0-9]{1,3})?\b/g,
      leading: ibanLower,
    },
  ],
  card: [{ regex: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, leading: cardNumber }],
  ip: [
    {
      regex: /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d]|\.\d)/g,
      valid: isIPv4,
    },
    {
      regex: /(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])/g,
      // A bare `::` is the empty address, and far more often punctuation.
      valid: (match) => match.length > 2 && isIPv6(match),
    },
  ],
  phone: [
    { regex: /(?<![\w.+-])[+(]?\d[\d ().-]{6,18}\d(?!\w)/g, valid: phoneValid },
    {
      // A number beside a date, which the match above reads as one with it and then rejects.
      regex: new RegExp(
        String.raw`(?<![\w.+-])(?!${DATE})[+(]?\d(?:(?!${DATE_INSIDE})[\d ().-]){6,18}\d(?!\w)`,
        'g',
      ),
      valid: phoneValid,
    },
  ],
};
