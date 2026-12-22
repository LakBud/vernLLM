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

/** Copied as they are. */
const KEPT = new Set(['type', 'enum', 'const', 'default', 'title', 'description']);

/** Limits and notes not every provider accepts. Without them a schema only allows more. */
const DROPPED = new Set([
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
]);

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

const isNode = (value: unknown): value is JsonNode =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Rewrites one JSON Schema into the subset every provider accepts. Anything it does not know is
 * refused rather than sent, so a schema never means less than the caller wrote without a word.
 */
class SchemaConformer {
  private readonly source: JsonNode;
  private readonly defs = new Map<string, JsonNode>();
  /** Definitions being rewritten, to spot one that leads back to itself. */
  private readonly open = new Set<string>();

  constructor(private readonly root: JsonNode) {
    this.source = isNode(root.$defs) ? root.$defs : {};
  }

  run(): JsonNode {
    const { $defs: _defs, ...root } = this.root;
    if (root.type !== 'object') throw new Error('its root is not an object');

    const schema = this.node(root, 'the root');
    return this.defs.size > 0 ? { ...schema, $defs: Object.fromEntries(this.defs) } : schema;
  }

  private node(value: unknown, path: string): JsonNode {
    if (
      !isNode(value) ||
      !['type', 'enum', 'const', 'anyOf', 'oneOf', '$ref'].some((k) => k in value)
    ) {
      throw new Error(`${path} accepts any value`);
    }

    const out: JsonNode = {};
    for (const [key, entry] of Object.entries(value)) {
      if (KEPT.has(key)) out[key] = entry;
      else if (key === 'format') {
        if (FORMATS.has(entry as string)) out.format = entry;
      } else if (key === 'anyOf' || key === 'oneOf') {
        // `oneOf` only adds that a single branch may match, which the caller's schema still checks.
        out.anyOf = (entry as unknown[]).map((branch) => this.node(branch, path));
      } else if (key === 'items' && isNode(entry)) out.items = this.node(entry, `${path}[]`);
      else if (key === '$ref') out.$ref = this.ref(entry as string, path);
      else if (key === 'propertyNames') throw new Error(`${path} is a record with free form keys`);
      else if (key === 'prefixItems') throw new Error(`${path} is a tuple`);
      else if (!OBJECT_KEYS.has(key) && !DROPPED.has(key)) {
        throw new Error(`${path} uses \`${key}\``);
      }
    }

    // Claude rejects the pair in one node.
    if (out.anyOf && out.type) throw new Error(`${path} mixes \`type\` and \`anyOf\``);
    if (value.type === 'array' && !out.items) throw new Error(`${path} is an array of any value`);
    return value.type === 'object' ? { ...out, ...this.object(value, path) } : out;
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

  private ref(ref: string, path: string): string {
    const name = ref.startsWith(DEFS_PREFIX) ? ref.slice(DEFS_PREFIX.length) : undefined;
    if (name === undefined || this.open.has(name)) throw new Error(`${path} is recursive`);

    if (!this.defs.has(name)) {
      this.open.add(name);
      this.defs.set(name, this.node(this.source[name], path));
      this.open.delete(name);
    }
    return ref;
  }
}

/** Handled by `object`, so the walk over the keys skips them. */
const OBJECT_KEYS = new Set(['properties', 'required', 'additionalProperties', 'items']);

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
