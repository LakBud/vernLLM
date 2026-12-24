/** What JSON would not restore. */
export class JsonLoss {
  constructor(
    /** Such as `is an instance of Date`. Never holds caller data. */
    readonly reason: string,
    /** Where in the value it is, such as `.items.0`, or '' for the value itself. */
    readonly path = '',
  ) {}

  under(key: string | number): JsonLoss {
    return new JsonLoss(this.reason, `.${key}${this.path}`);
  }
}

/** `value` as JSON, or the first part of it JSON would not restore as it is. */
export function toExactJson(value: unknown): string | JsonLoss {
  try {
    // Written from the copy that was checked: a getter could answer differently a second time.
    const copy = copyExact(value, []);
    return copy instanceof JsonLoss ? copy : JSON.stringify(copy);
  } catch (error) {
    // Both walk the value recursively, so a deep enough one overflows the stack.
    if (!(error instanceof RangeError)) throw error;
    return new JsonLoss('is too large or nested too deeply');
  }
}

/**
 * A plain copy of `value`, reading each part once, or the first loss. An object field set to
 * undefined is left out: it comes back absent, which reads the same, and schema output often has them.
 */
function copyExact(value: unknown, open: object[]): unknown {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return value;

  if (typeof value === 'number') {
    if (Object.is(value, -0)) return new JsonLoss('is -0');
    return Number.isFinite(value) ? value : new JsonLoss(`is ${value}`);
  }

  if (value === undefined) return new JsonLoss('is undefined');
  if (typeof value !== 'object') return new JsonLoss(`is a ${typeof value}`);
  // The objects above this one. A list, searched in full, beats a Set at the depth answers have.
  if (open.includes(value)) return new JsonLoss('is a cycle');

  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== (array ? Array.prototype : Object.prototype) && (array || prototype !== null)) {
    return new JsonLoss(`is an instance of ${prototype?.constructor?.name ?? 'an unknown class'}`);
  }

  open.push(value);
  const copy = array ? copyArray(value, open) : copyObject(value, open);
  open.pop();

  return copy;
}

// Both avoid `Reflect.ownKeys`, which is many times slower on a large answer.

function copyArray(value: unknown[], open: object[]): unknown[] | JsonLoss {
  const copy: unknown[] = [];

  // By index, so a hole is read as the undefined it is rather than skipped.
  for (let index = 0; index < value.length; index++) {
    const item = copyExact(value[index], open);
    if (item instanceof JsonLoss) return item.under(index);
    copy.push(item);
  }

  let keys = 0;
  for (const _key in value) keys++;

  // A hidden `toJSON` would replace the whole array.
  return keys > value.length || 'toJSON' in value || Object.getOwnPropertySymbols(value).length > 0
    ? new JsonLoss('has properties JSON drops')
    : copy;
}

function copyObject(value: object, open: object[]): object | JsonLoss {
  const keys = Object.keys(value);
  // No prototype, so a field named `__proto__` is copied like any other.
  const copy = Object.create(null) as Record<string, unknown>;

  for (const key of keys) {
    const field = (value as Record<string, unknown>)[key];
    if (field === undefined) continue;

    const item = copyExact(field, open);
    if (item instanceof JsonLoss) return item.under(key);
    copy[key] = item;
  }

  // Symbol keys and hidden properties.
  return Object.getOwnPropertyNames(value).length > keys.length ||
    Object.getOwnPropertySymbols(value).length > 0
    ? new JsonLoss('has properties JSON drops')
    : copy;
}
