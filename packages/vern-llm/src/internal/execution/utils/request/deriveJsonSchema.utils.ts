import type { JsonSchemaSpec, SchemaLike } from '../../../../types/index.js';

type JsonNode = Record<string, unknown>;

/** The part of the Standard JSON Schema interface read here, which Zod 4.2 and later implement. */
interface StandardJsonSchemaSource {
  '~standard'?: { jsonSchema?: { input?: (options: { target: string }) => JsonNode } };
}

/** The wire schema for a `schema`, or why it has none. */
export type DerivedJsonSchema =
  | { jsonSchema: JsonSchemaSpec; reason?: never }
  | { jsonSchema?: never; reason: string };

/** Rewrites one keyword into what is sent for it, or throws when it can't be. */
type KeywordRule = (entry: unknown, path: string) => JsonNode;

/** Copied as they are. */
const KEPT = ['type', 'enum', 'const', 'default', 'title', 'description'];

/** Limits and notes not every provider accepts. Without them a schema only allows more. */
const DROPPED = [
  '$schema',
  '$id',
  'id',
  'minLength',
  'maxLength',
  'pattern',
  'contentEncoding',
  'contentMediaType',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
];

const FORMATS = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'uri',
  'ipv4',
  'ipv6',
  'uuid',
]);

const DEFS_PREFIX = '#/$defs/';
/** Where a schema keeps what it refers to. The second is the older spelling. */
const DEFS_KEYS = ['$defs', 'definitions'];

// `~1` is `/` and `~0` is `~`, in that order both ways. See RFC 6901.
const unescapePointer = (token: string) => token.replaceAll('~1', '/').replaceAll('~0', '~');
const escapePointer = (name: string) => name.replaceAll('~', '~0').replaceAll('/', '~1');

function percentDecode(token: string): string {
  try {
    return decodeURIComponent(token);
  } catch {
    return token;
  }
}

const OBJECT_ONLY = ['properties', 'required', 'additionalProperties', 'propertyNames'];
const ARRAY_ONLY = ['items', 'prefixItems'];

/** Written by `object`, which needs them together. */
const OBJECT_KEYS = ['properties', 'required', 'additionalProperties'];

/** Describe the whole node, so they stay next to the `anyOf` a type array becomes. */
const SHARED = ['title', 'description', 'default'];

const refuse = (reason: string): never => {
  throw new Error(reason);
};

const isNode = (value: unknown): value is JsonNode =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * One `anyOf` branch per type, each with only the keywords that apply to it, so an object or array
 * inside a type array gets the same checks as one on its own.
 */
function splitTypes({ type: _type, ...node }: JsonNode, types: unknown[]): JsonNode {
  const pick = (keep: (key: string) => boolean) =>
    Object.fromEntries(Object.entries(node).filter(([key]) => keep(key)));
  const applies = (key: string, type: unknown) => {
    if (OBJECT_ONLY.includes(key)) return type === 'object';
    if (ARRAY_ONLY.includes(key)) return type === 'array';
    if (key === 'format') return type === 'string';
    return !SHARED.includes(key);
  };

  return {
    ...pick((key) => SHARED.includes(key)),
    anyOf: types.map((type) => ({ ...pick((key) => applies(key, type)), type })),
  };
}

/**
 * Rewrites one JSON Schema into the subset every provider accepts. Anything it does not know is
 * refused rather than sent, so a schema never means less than the caller wrote without a word.
 */
class SchemaConformer {
  private readonly defs = new Map<string, JsonNode>();
  /** Definitions being rewritten, to spot one that leads back to itself. */
  private readonly open = new Set<string>();
  /** Which of `DEFS_KEYS` each name was taken from. */
  private readonly origins = new Map<string, string>();

  /** What happens to each keyword. One that is missing here is refused. */
  private readonly rules = new Map<string, KeywordRule>([
    ...KEPT.map((key): [string, KeywordRule] => [key, (entry) => ({ [key]: entry })]),
    ...[...DROPPED, ...OBJECT_KEYS].map((key): [string, KeywordRule] => [key, () => ({})]),
    ['format', (entry) => (FORMATS.has(entry as string) ? { format: entry } : {})],
    ['anyOf', (entry, path) => this.branches(entry, path)],
    // `oneOf` only adds that a single branch may match, which the caller's schema still checks.
    ['oneOf', (entry, path) => this.branches(entry, path)],
    ['items', (entry, path) => ({ items: this.node(entry, `${path}[]`) })],
    ['$ref', (entry, path) => ({ $ref: this.ref(entry as string, path) })],
    ['propertyNames', (_, path) => refuse(`${path} is a record with free form keys`)],
    ['prefixItems', (_, path) => refuse(`${path} is a tuple`)],
  ]);

  constructor(private readonly source: JsonNode) {}

  run(): JsonNode {
    const root = this.resolveRoot();
    if (root.type !== 'object') throw new Error('its root is not an object');

    const schema = this.node(root, 'the root');
    return this.defs.size > 0 ? { ...schema, $defs: Object.fromEntries(this.defs) } : schema;
  }

  /**
   * The root with its `$ref` followed, since a root has to be an object itself. Zod writes one for
   * a schema with an `id`. The names followed stay open, so a way back to the root is recursion.
   */
  private resolveRoot(): JsonNode {
    let { $defs: _defs, definitions: _definitions, ...root } = this.source;

    while (typeof root.$ref === 'string') {
      const { $ref, ...beside } = root;
      const { name, target } = this.lookup($ref as string, 'the root');
      if (!isNode(target)) return refuse('its root refers to a schema that is not an object');
      if (this.open.has(name)) return refuse('its root is recursive');
      this.open.add(name);

      // Both apply, and only the annotations can differ without one of them being lost.
      const clash = Object.keys(beside).find(
        (key) =>
          !SHARED.includes(key) &&
          Object.hasOwn(target, key) &&
          JSON.stringify(beside[key]) !== JSON.stringify(target[key]),
      );
      if (clash !== undefined) return refuse(`its root has two different \`${clash}\``);

      root = { ...target, ...beside };
    }
    return root;
  }

  private node(value: unknown, path: string): JsonNode {
    if (
      !isNode(value) ||
      !['type', 'enum', 'const', 'anyOf', 'oneOf', '$ref'].some((k) => k in value)
    ) {
      throw new Error(`${path} accepts any value`);
    }

    const { type } = value;
    if (Array.isArray(type) && (type.includes('object') || type.includes('array'))) {
      return this.node(splitTypes(value, type), path);
    }

    const stray = [...OBJECT_ONLY, ...ARRAY_ONLY].find((key) => key in value);
    if (type === undefined && stray) throw new Error(`${path} has \`${stray}\` without a type`);

    const out: JsonNode = {};
    for (const [key, entry] of Object.entries(value)) {
      const rule = this.rules.get(key) ?? (() => refuse(`${path} uses \`${key}\``));
      Object.assign(out, rule(entry, path));
    }

    // Claude rejects the pair in one node.
    if (out.anyOf && out.type) throw new Error(`${path} mixes \`type\` and \`anyOf\``);
    if (type === 'array' && !out.items) throw new Error(`${path} is an array of any value`);
    return type === 'object' ? { ...out, ...this.object(value, path) } : out;
  }

  private branches(entry: unknown, path: string): JsonNode {
    return { anyOf: (entry as unknown[]).map((branch) => this.node(branch, path)) };
  }

  /** Closes the object, and lists required properties first: some models skip a late optional one. */
  private object(value: JsonNode, path: string): JsonNode {
    const properties = isNode(value.properties) ? value.properties : {};
    const extra = value.additionalProperties;
    const names = Object.keys(properties);
    const isLoose = extra === true || (isNode(extra) && Object.keys(extra).length === 0);

    if (extra !== undefined && extra !== false && !(isLoose && names.length > 0)) {
      throw new Error(`${path} is a record with free form keys`);
    }

    const required = (value.required as string[] | undefined) ?? [];
    const ordered = [
      ...names.filter((name) => required.includes(name)),
      ...names.filter((name) => !required.includes(name)),
    ];

    return {
      properties: Object.fromEntries(
        ordered.map((name) => [
          name,
          this.node(properties[name], path === 'the root' ? name : `${path}.${name}`),
        ]),
      ),
      required,
      additionalProperties: false,
    };
  }

  /** The definition a `$ref` points at. */
  private lookup(ref: string, path: string): { name: string; target: unknown } {
    // A pointer at the root itself.
    if (ref === '#') return refuse(`${path} is recursive`);

    const key = DEFS_KEYS.find((candidate) => ref.startsWith(`#/${candidate}/`));
    const container = key === undefined ? undefined : this.source[key];

    if (key !== undefined && isNode(container)) {
      const token = ref.slice(`#/${key}/`.length);
      // As written first, since some validators don't percent encode the name.
      const name = [token, percentDecode(token)]
        .map(unescapePointer)
        .find((candidate) => Object.hasOwn(container, candidate));

      if (name !== undefined) {
        // Both spellings are sent as `$defs`, where one name holds one schema.
        if ((this.origins.get(name) ?? key) !== key) refuse(`${path} has two \`${name}\``);
        this.origins.set(name, key);
        return { name, target: container[name] };
      }
    }
    return refuse(`${path} refers to \`${ref}\`, which it does not define`);
  }

  private ref(ref: string, path: string): string {
    const { name, target } = this.lookup(ref, path);
    if (this.open.has(name)) throw new Error(`${path} is recursive`);

    if (!this.defs.has(name)) {
      this.open.add(name);
      this.defs.set(name, this.node(target, path));
      this.open.delete(name);
    }
    // Escaped here, since some validators write the name as it is.
    return DEFS_PREFIX + escapePointer(name);
  }
}

function derive(schema: SchemaLike<unknown>): DerivedJsonSchema {
  const toInput = (schema as StandardJsonSchemaSource)['~standard']?.jsonSchema;
  if (!toInput?.input) return { reason: 'its validator has no JSON Schema output' };

  try {
    // The input side: what the model has to write, before the caller's transforms run.
    const source = toInput.input({ target: 'draft-2020-12' });

    // Not strict: the caller's `schema` checks the answer, and strict mode limits how many
    // optional fields a request may have.
    return {
      jsonSchema: { name: 'response', schema: new SchemaConformer(source).run(), strict: false },
    };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

const derived = new WeakMap<object, DerivedJsonSchema>();

/** The wire schema for the caller's `schema`, worked out once per schema. Never throws. */
export function deriveJsonSchema(schema: SchemaLike<unknown>): DerivedJsonSchema {
  let result = derived.get(schema);

  if (!result) {
    result = derive(schema);
    derived.set(schema, result);
  }
  return result;
}
