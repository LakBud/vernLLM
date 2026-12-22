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
