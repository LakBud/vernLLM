export const isName = (value: unknown): boolean => typeof value === 'string' && value !== '';

export const isAmount = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** A token count a store can add exactly. */
export const isCount = (value: unknown): boolean =>
  Number.isSafeInteger(value) && (value as number) >= 0;

export const COUNT_RULE = 'a whole number of at least 0 in the safe integer range';

/** Throws for a field that breaks its rule. The message names the field, never its value. */
export function fail(field: string, rule: string): never {
  throw new TypeError(`usage: ${field} must be ${rule}`);
}
