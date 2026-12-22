import { collector, type Collector } from './collector.utils.js';

import type { Extracted, Path } from './types.js';

const MAX_DEPTH = 64;

/** The parts of a tool call that name it and are not text. */
const CALL_IDENTITY: ReadonlySet<string> = new Set(['id', 'name']);

/** Property names the core gives a wrapper, a tool call and a thinking block. Not the model's. */
const WRAPPER_KEYS: ReadonlySet<string> = new Set(['type', 'content', 'toolCalls', 'thinking']);
const CALL_KEYS: ReadonlySet<string> = new Set(['id', 'name', 'arguments', 'providerMetadata']);
const THINKING_KEYS: ReadonlySet<string> = new Set(['type', 'thinking', 'signature', 'data']);

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The collector, and the objects the walk has been to and is inside of. */
interface Walk extends Collector {
  /** The least depth each object was read at, apart for text that is fixed and text that is not. */
  readonly visited: Record<'fixed' | 'open', Map<object, number>>;
  readonly ancestors: Set<object>;
}

function opaque({ extracted }: Walk): void {
  extracted.opaque = (extracted.opaque ?? 0) + 1;
}

/** Objects whose content is not in their properties. */
const UNREADABLE = [String, Number, Boolean, RegExp, ArrayBuffer, Promise, WeakMap, WeakSet];

/** Whether the class of `node` gives it anything that could hand out a hidden value. */
function hasMembers(node: object): boolean {
  for (
    let prototype = Object.getPrototypeOf(node) as object | null;
    prototype !== null && prototype !== Object.prototype;
    prototype = Object.getPrototypeOf(prototype) as object | null
  ) {
    if (Reflect.ownKeys(prototype).some((key) => key !== 'constructor')) return true;
  }
  return false;
}

/** Marks what `read` finds as something that can't be rewritten. */
function readOnly(parts: Walk, read: () => void): void {
  const { segments } = parts.extracted;
  const from = segments.length;
  read();
  for (let index = from; index < segments.length; index++) {
    (parts.extracted.readonly ??= new Set()).add(index);
  }
}

/** The properties of an instance that are its own. */
function walkProperties(
  parts: Walk,
  node: object,
  path: Path,
  depth: number,
  fixed: boolean,
  names: readonly string[],
): void {
  const record = node as Record<string, unknown>;
  for (const name of names) {
    const { get, set, enumerable } = Object.getOwnPropertyDescriptor(node, name)!;
    if (get !== undefined || set !== undefined) {
      opaque(parts);
      continue;
    }
    if (enumerable === true) parts.addKey('output', name, [...path, name], fixed);
    walkNode(parts, record[name], [...path, name], depth + 1, fixed);
  }
}

/** What an error says, and what else it carries. A copy of it would not be an error. */
function walkError(parts: Walk, error: Error, path: Path, depth: number, fixed: boolean): void {
  const told = ['name', 'message', 'stack'] as const;
  readOnly(parts, () => {
    for (const name of told) walkNode(parts, error[name], [...path, name], depth + 1, fixed);
    const rest = Object.getOwnPropertyNames(error).filter(
      (name) => !(told as readonly string[]).includes(name),
    );
    walkProperties(parts, error, path, depth, fixed, rest);
  });
}

/**
 * An object made by a class, such as what a schema transform returns. A `Map` and a `Set` are read
 * entry by entry, a `URL` as its address, an `Error` as what it says, and all by their own
 * properties. What a getter on the prototype or a private field gives is not seen. Bytes, a getter
 * of its own, a `Date` with properties and an object with no property but with members that could
 * hand one out cannot be checked, and are counted as such.
 */
function walkInstance(parts: Walk, node: object, path: Path, depth: number, fixed: boolean): void {
  const names = Object.getOwnPropertyNames(node);
  const symbols = Object.getOwnPropertySymbols(node);
  const bare = names.length === 0 && symbols.length === 0;

  if (ArrayBuffer.isView(node) || UNREADABLE.some((type) => node instanceof type)) {
    return opaque(parts);
  }
  // A `Date` holds no text, and a copy of one with properties would not be a date.
  if (node instanceof Date) return bare ? undefined : opaque(parts);
  // A symbol has no place in a path, so what it holds could not be rewritten.
  if (symbols.some((symbol) => mayHoldText(Object.getOwnPropertyDescriptor(node, symbol)!))) {
    return opaque(parts);
  }
  if (node instanceof Error) return walkError(parts, node, path, depth, fixed);
  if (node instanceof URL) {
    readOnly(parts, () => walkNode(parts, node.href, [...path, 'href'], depth + 1, fixed));
  } else if (node instanceof Map || node instanceof Set) {
    // A `Map` gives a pair for each entry, so its keys are walked like its values.
    const entries: unknown[] = [...node];
    (parts.extracted.collections ??= new Map()).set(node, entries);
    entries.forEach((entry, index) => walkNode(parts, entry, [...path, index], depth + 1, fixed));
  } else if (bare && hasMembers(node)) {
    return opaque(parts);
  }
  walkProperties(parts, node, path, depth, fixed, names);
}

function mayHoldText({ value, get }: PropertyDescriptor): boolean {
  return get !== undefined || typeof value === 'string' || typeof value === 'object';
}

/** Tool calls: everything but their ids and names is text. */
function walkCalls(parts: Walk, calls: unknown[], path: Path, depth: number, fixed: boolean): void {
  calls.forEach((call, index) => {
    const at = [...path, index];
    if (!isPlain(call)) return walkNode(parts, call, at, depth + 2, fixed);
    for (const field of Object.keys(call)) {
      if (!CALL_KEYS.has(field)) parts.addKey('output', field, [...at, field], fixed);
      if (!CALL_IDENTITY.has(field)) walkNode(parts, call[field], [...at, field], depth + 2, fixed);
    }
  });
}

/** One key of an object: what a wrapper keeps apart from its text is handled here. */
function walkEntry(
  parts: Walk,
  node: Record<string, unknown>,
  key: string,
  path: Path,
  depth: number,
  fixed: boolean,
): void {
  const child = node[key];
  const at = [...path, key];
  const wrapper = node.type === 'content' || node.type === 'tool_calls';

  if (wrapper && key === 'type') return;
  const structural = (wrapper && WRAPPER_KEYS.has(key)) || (fixed && THINKING_KEYS.has(key));
  if (!structural) parts.addKey('output', key, at, fixed);
  if (wrapper && key === 'thinking') {
    (parts.extracted.verbatim ??= new Set()).add(node);
    return walkNode(parts, child, at, depth + 1, true);
  }
  if (node.type === 'tool_calls' && key === 'toolCalls' && Array.isArray(child)) {
    return walkCalls(parts, child, at, depth, fixed);
  }
  walkNode(parts, child, at, depth + 1, fixed);
}

function walkNode(parts: Walk, node: unknown, path: Path, depth: number, fixed: boolean): void {
  const { add, extracted } = parts;
  if (typeof node === 'string') return add('output', node, path, fixed);
  if (typeof node !== 'object' || node === null) return;
  if (depth >= MAX_DEPTH) {
    extracted.unscanned++;
    return;
  }
  if (parts.ancestors.has(node)) parts.extracted.cyclic = true;
  // Each is read once, but where something was too deep to read, a shorter way may get further.
  // One in a `thinking` block has to be read again where it can be rewritten.
  const visited = parts.visited[fixed ? 'fixed' : 'open'];
  const before = visited.get(node);
  if (before !== undefined && (extracted.unscanned === 0 || depth >= before)) return;

  visited.set(node, depth);
  parts.ancestors.add(node);
  if (Array.isArray(node)) {
    node.forEach((item, index) => walkNode(parts, item, [...path, index], depth + 1, fixed));
  } else if (isPlain(node)) {
    for (const key of Object.keys(node)) walkEntry(parts, node, key, path, depth, fixed);
  } else {
    walkInstance(parts, node, path, depth, fixed);
  }
  parts.ancestors.delete(node);
}

/** Whether a `Map` or `Set` no longer has the entries that were read from it. */
export function hasMoved({ collections = new Map() }: Extracted): boolean {
  return [...collections].some(([node, entries]) => {
    const now: unknown[] = [...node];
    // A `Map` gives a new pair each time.
    const parts = (entry: unknown) => (node instanceof Map ? (entry as unknown[]) : [entry]);
    return (
      now.length !== entries.length ||
      now.some((entry, index) => {
        const read = parts(entries[index]);
        return parts(entry).some((part, at) => !Object.is(part, read[at]));
      })
    );
  });
}

/**
 * Cuts a call's answer into segments: its text, and every string and property name inside JSON or
 * tool call arguments. Nothing is skipped because of its shape: in JSON mode the model writes the whole
 * object, so a key that looks like one of the core's wrappers must not hide anything. Only the
 * `type` of a wrapper, the ids and names of tool calls and the core's own property names are left
 * out, since they are not the model's text.
 * A wrapper's `thinking` blocks are scanned but marked fixed, so they are never rewritten.
 */
export function outputSegments(value: unknown): Extracted {
  const parts: Walk = {
    ...collector(),
    visited: { fixed: new Map(), open: new Map() },
    ancestors: new Set(),
  };
  walkNode(parts, value, [], 0, false);
  // Nothing of an answer is an image.
  return parts.extracted as Extracted;
}
