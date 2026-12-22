/** `value` as JSON, or `loss`: what JSON would not restore. */
export function toExactJson(value: unknown): { json?: string; loss?: string } {
  try {
    const loss = findJsonLoss(value);
    return loss ? { loss } : { json: JSON.stringify(value) };
  } catch (error) {
    // Both walk the value recursively, so a deep enough one overflows the stack.
    if (!(error instanceof RangeError)) throw error;
    return { loss: ' is too large or nested too deeply' };
  }
}

/**
 * The first part of `value` JSON would not restore as it is, such as `.items.0 is an instance of
 * Date`, or undefined if all of it would. An object field set to undefined is let through: it comes
 * back absent, which reads the same, and schema output often has them.
 */
function findJsonLoss(value: unknown, open: object[] = []): string | undefined {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return undefined;

  if (typeof value === 'number') {
    if (Object.is(value, -0)) return ' is -0';
    return Number.isFinite(value) ? undefined : ` is ${value}`;
  }

  if (value === undefined) return ' is undefined';
  if (typeof value !== 'object') return ` is a ${typeof value}`;
  // The objects above this one. A list, searched in full, beats a Set at the depth answers have.
  if (open.includes(value)) return ' is a cycle';

  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== (array ? Array.prototype : Object.prototype) && (array || prototype !== null)) {
    return ` is an instance of ${prototype?.constructor?.name ?? 'an unknown class'}`;
  }

  open.push(value);
  const loss = array ? findArrayLoss(value, open) : findObjectLoss(value, open);
  open.pop();

  return loss;
}

// Both avoid `Reflect.ownKeys`, which is many times slower on a large answer.

function findArrayLoss(value: unknown[], open: object[]): string | undefined {
  // By index, so a hole is read as the undefined it is rather than skipped.
  for (let index = 0; index < value.length; index++) {
    const loss = findJsonLoss(value[index], open);
    if (loss) return `.${index}${loss}`;
  }

  let keys = 0;
  for (const _key in value) keys++;

  // A hidden `toJSON` would replace the whole array.
  return keys > value.length || 'toJSON' in value || Object.getOwnPropertySymbols(value).length > 0
    ? ' has properties JSON drops'
    : undefined;
}

function findObjectLoss(value: object, open: object[]): string | undefined {
  const keys = Object.keys(value);

  for (const key of keys) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) continue;

    const loss = findJsonLoss(item, open);
    if (loss) return `.${key}${loss}`;
  }

  // Symbol keys and hidden properties.
  return Object.getOwnPropertyNames(value).length > keys.length ||
    Object.getOwnPropertySymbols(value).length > 0
    ? ' has properties JSON drops'
    : undefined;
}
