/**
 * Whether `structuredClone` copies `value` faithfully all the way down. A class instance would lose
 * its methods, and functions or symbols can't be cloned.
 */
export function isFaithfullyCloneable(value: unknown, seen = new Set<object>()): boolean {
  if (value === null) return true;

  const type = typeof value;
  if (type === 'function' || type === 'symbol') return false;
  if (type !== 'object') return true;

  const object = value as object;
  if (seen.has(object)) return true;
  seen.add(object);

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
      if (!isFaithfullyCloneable(key, seen) || !isFaithfullyCloneable(item, seen)) return false;
    }
    return true;
  }

  if (object instanceof Set) {
    for (const item of object) {
      if (!isFaithfullyCloneable(item, seen)) return false;
    }
    return true;
  }

  const prototype = Object.getPrototypeOf(object);
  if (!Array.isArray(object) && prototype !== Object.prototype && prototype !== null) return false;

  // Symbol keys and accessors are dropped or flattened by structuredClone.
  if (Object.getOwnPropertySymbols(object).length > 0) return false;

  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(object))) {
    if (!('value' in descriptor)) return false;
    if (!isFaithfullyCloneable(descriptor.value, seen)) return false;
  }

  return true;
}

/** A faithful copy of `value`, or `undefined` when it has none. */
export function snapshot(value: unknown): { value: unknown } | undefined {
  try {
    return isFaithfullyCloneable(value) ? { value: structuredClone(value) } : undefined;
  } catch {
    // A proxy passes for a plain object and still can't be cloned.
    return undefined;
  }
}
