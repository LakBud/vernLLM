import { freeNames } from './freeNames.utils.js';
import { isImage } from './isImage.utils.js';
import { replaceSpans } from './replaceSpans.utils.js';

import type { Extracted, InputSegment, Path, Replacement } from './types.js';

/** What changes in one array or object: values by step, and new names of properties. */
interface Edit {
  values: Map<PropertyKey, string>;
  names: Map<PropertyKey, string>;
}

type Properties = Record<PropertyKey, PropertyDescriptor>;
type Collection = Map<unknown, unknown> | Set<unknown>;

/** Past any depth a segment is cut from. */
const MAX_DEPTH = 256;

/** Objects that a copy would break, or that hold nothing a path leads into. */
const SEALED = [Date, URL, Error, String, RegExp, ArrayBuffer, Promise];

const isCollection = (node: unknown): node is Collection =>
  node instanceof Map || node instanceof Set;

/**
 * Makes a copy of a value with its edits. Each object is copied once, so two ways to one object
 * lead to one copy, and an object with nothing changed in or below it is kept.
 */
class Rewrite {
  readonly edits = new Map<object, Edit>();
  private readonly copies = new Map<object, unknown>();
  private readonly entries = new Map<Collection, unknown[]>();

  constructor(private readonly verbatim: ReadonlySet<object> = new Set()) {}

  private entriesOf(node: Collection): unknown[] {
    let entries = this.entries.get(node);
    if (entries === undefined) this.entries.set(node, (entries = [...node]));
    return entries;
  }

  /** What holds `step` of `node`: for a number of a `Map` or `Set`, its entries. */
  private holder(node: unknown, step: PropertyKey): object {
    return isCollection(node) && typeof step === 'number' ? this.entriesOf(node) : (node as object);
  }

  /** The edit for the object that holds the end of `path`. */
  edit(root: unknown, path: Path): Edit {
    let owner = this.holder(root, path[0]!);
    for (let at = 1; at < path.length; at++) {
      owner = this.holder((owner as Record<PropertyKey, unknown>)[path[at - 1]!], path[at]!);
    }
    let edit = this.edits.get(owner);
    if (edit === undefined) {
      this.edits.set(owner, (edit = { values: new Map(), names: new Map() }));
    }
    return edit;
  }

  of(node: unknown, depth = 0): unknown {
    if (typeof node !== 'object' || node === null || depth > MAX_DEPTH) return node;
    const known = this.copies.get(node);
    if (known !== undefined) return known;
    // Met again while it is being copied, it stays as it is.
    this.copies.set(node, node);

    let copy: unknown = node;
    if (Array.isArray(node)) copy = this.array(node, depth);
    else if (isCollection(node)) copy = this.collection(node, depth);
    else if (!ArrayBuffer.isView(node) && !SEALED.some((type) => node instanceof type)) {
      copy = this.object(node, depth);
    }
    this.copies.set(node, copy);
    return copy;
  }

  private array(node: unknown[], depth: number): unknown[] {
    const edit = this.edits.get(node);
    let copy: unknown[] | undefined;
    node.forEach((item, index) => {
      const next = edit?.values.get(index) ?? this.of(item, depth + 1);
      if (next !== item) (copy ??= node.slice())[index] = next;
    });
    return copy ?? node;
  }

  /** The properties of `node` as they should be, or `undefined` when none changes. */
  private properties(node: object, depth: number): Properties | undefined {
    const edit = this.edits.get(node);
    const prototype: unknown = Object.getPrototypeOf(node);
    const plain = prototype === Object.prototype || prototype === null;
    const properties = Object.getOwnPropertyDescriptors(node) as Properties;
    let changed = (edit?.names.size ?? 0) > 0;

    for (const key of Reflect.ownKeys(properties)) {
      if (key === 'thinking' && this.verbatim.has(node)) continue;
      const { enumerable, get } = properties[key as string]!;
      // Only a plain object is read through its getters.
      if (get !== undefined && !(plain && enumerable)) continue;
      const old = (node as Record<PropertyKey, unknown>)[key];
      const value = edit?.values.get(key) ?? this.of(old, depth + 1);
      if (value === old) continue;
      properties[key as string] = { value, enumerable, writable: true, configurable: true };
      changed = true;
    }
    if (!changed) return undefined;
    if (edit === undefined || edit.names.size === 0) return properties;

    // In the same order. `__proto__` is a name like any other.
    const keys = Reflect.ownKeys(properties);
    const free = freeNames(new Set(keys.filter((key) => !edit.names.has(key))));
    return Object.fromEntries(
      keys.map((key) => {
        const name = edit.names.get(key);
        return [name === undefined ? key : free(name), properties[key as string]!];
      }),
    );
  }

  private object(node: object, depth: number): object {
    const properties = this.properties(node, depth);
    if (properties === undefined) return node;
    const copy = Object.create(Object.getPrototypeOf(node), properties) as object;
    return Object.isFrozen(node) ? Object.freeze(copy) : copy;
  }

  /**
   * A `Map` or `Set` of the same class. Changed text that repeats is numbered, so no entry is lost
   * and what did not change is still found by its own key.
   */
  private collection(node: Collection, depth: number): object {
    const before = this.entriesOf(node);
    const after = this.of(before, depth + 1) as unknown[];
    const properties = this.properties(node, depth);
    if (after === before && properties === undefined) return node;

    const keyOf = (entry: unknown) => (node instanceof Map ? (entry as unknown[])[0] : entry);
    const old = before.map(keyOf);
    const kept = (item: unknown, index: number) => typeof item !== 'string' || item === old[index];
    const now = after.map(keyOf);
    const free = freeNames(new Set(now.filter(kept)));
    const keys = now.map((item, index) => (kept(item, index) ? item : free(item as string)));
    const copy =
      node instanceof Map
        ? new Map(keys.map((key, index) => [key, (after[index] as unknown[])[1]]))
        : new Set(keys);
    Object.setPrototypeOf(copy, Object.getPrototypeOf(node) as object);
    Object.defineProperties(copy, properties ?? Object.getOwnPropertyDescriptors(node));
    return Object.isFrozen(node) ? Object.freeze(copy) : copy;
  }
}

/**
 * Applies replacements to a copy of `root`, the value the segments were extracted from. Only what
 * is on the way to a changed string is copied; `root` is never mutated. A replacement that overlaps
 * an earlier one in the same segment widens it, as in `replaceSpans`. Offsets outside the segment
 * throw.
 */
export function applyReplacements<T>(
  root: T,
  extracted: Extracted<InputSegment>,
  replacements: readonly Replacement[],
): T {
  const bySegment = new Map<number, Replacement[]>();
  for (const replacement of replacements) {
    const segment = extracted.segments[replacement.segment];
    // An image has no text to replace in.
    if (
      segment === undefined ||
      isImage(segment) ||
      !Number.isInteger(replacement.start) ||
      !Number.isInteger(replacement.end) ||
      replacement.start < 0 ||
      replacement.end <= replacement.start ||
      replacement.end > segment.text.length
    ) {
      throw new RangeError('a replacement lies outside its segment');
    }
    const list = bySegment.get(replacement.segment);
    if (list) list.push(replacement);
    else bySegment.set(replacement.segment, [replacement]);
  }

  const rewrite = new Rewrite(extracted.verbatim);
  for (const [index, list] of bySegment) {
    const original = (extracted.segments[index] as { text: string }).text;
    const text = replaceSpans(original, list);
    const path = extracted.paths[index]!;
    // The whole answer is this one string.
    if (path.length === 0) return text as T;

    const edit = rewrite.edit(root, path);
    const edits = extracted.keys?.has(index) === true ? edit.names : edit.values;
    edits.set(path.at(-1)!, text);
  }
  return rewrite.of(root) as T;
}
