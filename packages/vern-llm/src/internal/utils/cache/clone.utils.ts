/** What `exact` accepts. A subclass of one comes back as its base, so it is not listed. */
const EXACT = new Set<unknown>([Object, Array, Map, Set, Date].map((type) => type.prototype));

/**
 * Whether `structuredClone` would leave out a field of `object`. It copies the enumerable ones of
 * plain objects and arrays, and none that were added to a `Date`, `Map` or `Set`.
 */
function losesFields(object: object): boolean {
  const plain = Array.isArray(object) || Object.getPrototypeOf(object) === Object.prototype;
  const kept = plain ? Object.keys(object).length : 0;
  // Every array has its own `length`, which is not enumerable.
  return Reflect.ownKeys(object).length > kept + (Array.isArray(object) ? 1 : 0);
}

/**
 * Whether `structuredClone` copies `value` faithfully all the way down. A class instance would lose
 * its methods, and functions or symbols can't be cloned. `exact` accepts only the prototypes
 * above, so a subclass of `Array` or a `Buffer` is refused, and only values that keep every field.
 */
export function isFaithfullyCloneable(
  value: unknown,
  exact = false,
  seen = new Set<object>(),
): boolean {
  if (value === null) return true;

  const type = typeof value;
  if (type === 'function' || type === 'symbol') return false;
  if (type !== 'object') return true;

  const object = value as object;
  if (seen.has(object)) return true;
  seen.add(object);

  if (exact && (!EXACT.has(Object.getPrototypeOf(object)) || losesFields(object))) return false;

  if (
    object instanceof Date ||
    object instanceof RegExp ||
    object instanceof ArrayBuffer ||
    ArrayBuffer.isView(object)
  ) {
    return true;
  }

  if (object instanceof Map) {
    for (const [key, item] of object) {
      if (!isFaithfullyCloneable(key, exact, seen) || !isFaithfullyCloneable(item, exact, seen)) {
        return false;
      }
    }
    return true;
  }

  if (object instanceof Set) {
    for (const item of object) {
      if (!isFaithfullyCloneable(item, exact, seen)) return false;
    }
    return true;
  }

  const prototype = Object.getPrototypeOf(object);
  if (!Array.isArray(object) && prototype !== Object.prototype && prototype !== null) return false;

  // Symbol keys and accessors are dropped or flattened by structuredClone.
  if (Object.getOwnPropertySymbols(object).length > 0) return false;

  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(object))) {
    if (!('value' in descriptor)) return false;
    if (!isFaithfullyCloneable(descriptor.value, exact, seen)) return false;
  }

  return true;
}

/** A faithful copy of `value`, or `undefined` when it has none. */
export function snapshot(value: unknown, exact = false): { value: unknown } | undefined {
  try {
    return isFaithfullyCloneable(value, exact) ? { value: structuredClone(value) } : undefined;
  } catch {
    // A proxy passes for a plain object and still can't be cloned.
    return undefined;
  }
}
