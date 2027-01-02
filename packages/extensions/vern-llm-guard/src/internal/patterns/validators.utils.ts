/** Mod 97 over the digits of an IBAN, rearranged as the standard says. */
export function ibanValid(raw: string): boolean {
  const iban = raw.replaceAll(' ', '');
  if (iban.length < 15 || iban.length > 34) return false;

  let remainder = 0;
  for (const char of iban.slice(4) + iban.slice(0, 4)) {
    const code = char.charCodeAt(0);
    // Digits are themselves, letters are 10 to 35.
    const value = code >= 65 ? code - 55 : code - 48;
    remainder = (value < 10 ? remainder * 10 + value : remainder * 100 + value) % 97;
  }
  return remainder === 1;
}

/** How long an IBAN is in each country, from the IBAN registry. */
const IBAN_LENGTHS = new Map(
  (
    'ad24 ae23 al28 at20 az28 ba20 be16 bg22 bh22 bi27 br29 by28 ch21 cr22 cy28 cz24 de22 dj27 ' +
    'dk18 do28 ee20 eg29 es24 fi18 fk18 fo18 fr27 gb22 ge22 gi23 gl18 gr27 gt28 hn28 hr21 hu28 ' +
    'ie22 il23 iq23 is26 it27 jo30 kw30 kz20 lb28 lc32 li21 lt20 lu20 lv21 ly25 mc27 md24 me22 ' +
    'mk19 mn20 mr27 mt31 mu30 ni28 nl18 no15 om23 pk24 pl28 ps29 pt25 qa29 ro24 rs22 ru33 sa24 ' +
    'sc31 sd18 se24 si19 sk24 sm27 so23 st25 sv28 tl23 tn24 tr26 ua29 va22 vg24 xk20 ye30'
  )
    .split(' ')
    .map((entry) => [entry.slice(0, 2), Number(entry.slice(2))]),
);

/**
 * The lowercase IBAN a match starts with: as long as its country's are, ending where the match or a
 * group does, with a checksum that holds. Without the length, a hex id could pass by chance.
 */
export function ibanLower(raw: string): string | undefined {
  let left = IBAN_LENGTHS.get(raw.slice(0, 2));
  if (left === undefined) return undefined;

  let end = 0;
  for (; end < raw.length && left > 0; end++) if (raw[end] !== ' ') left--;
  if (left > 0 || (end < raw.length && raw[end] !== ' ')) return undefined;

  const iban = raw.slice(0, end);
  return ibanValid(iban.toUpperCase()) ? iban : undefined;
}

/**
 * A number written as cards are: a digit card networks start with, then one unbroken run, or groups
 * of 4-4-4-4 and maybe 3, or of 4-6-5 or 4-6-4, with the same separator throughout.
 */
const CARD_SHAPE = /^[2-6](?:\d+|\d{3}([ -])(?:\d{4}\1\d{4}\1\d{4}(?:\1\d{3})?|\d{6}\1\d{4,5}))$/;

/**
 * The card number a match starts with: all of it when the checksum holds, else the longest start
 * that ends where a group of digits ends, since an expiry date or a security code may follow. A
 * match holds thirteen to nineteen digits, and one pass keeps up the checksum of every start.
 *
 * A tenth of all numbers pass the checksum, so a guess, which is a start or a match from a `later`
 * group, also has to be written as a card is. Otherwise many rows of numbers would hold one.
 */
export function cardNumber(raw: string, later: boolean): string | undefined {
  // The Luhn sum with the last digit as it is, and with it doubled.
  let plain = 0;
  let doubled = 0;
  let digits = 0;
  let end = 0;
  for (let index = 0; index < raw.length; index++) {
    const digit = raw.charCodeAt(index) - 48;
    // A space or a hyphen.
    if (digit < 0) {
      if (digits >= 13 && plain % 10 === 0 && CARD_SHAPE.test(raw.slice(0, index))) end = index;
      continue;
    }
    const twice = digit > 4 ? digit * 2 - 9 : digit * 2;
    [plain, doubled] = [doubled + digit, plain + twice];
    digits++;
  }
  if (plain % 10 === 0 && (!later || CARD_SHAPE.test(raw))) return raw;
  return end === 0 ? undefined : raw.slice(0, end);
}

// A date, or a timestamp that starts with one.
const DATE_LIKE = /^(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})(?!\d)/;

export function phoneValid(raw: string): boolean {
  const digits = raw.replaceAll(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return false;
  // Plain digits are as likely to be an order number as a phone number.
  if (!raw.startsWith('+') && !/[ ().-]/.test(raw)) return false;
  return !DATE_LIKE.test(raw);
}
