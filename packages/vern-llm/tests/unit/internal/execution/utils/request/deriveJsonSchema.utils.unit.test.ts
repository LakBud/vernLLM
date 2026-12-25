import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { deriveJsonSchema } from '../../../../../../src/internal/execution/utils/request/deriveJsonSchema.utils.js';

import type { SchemaLike } from '../../../../../../src/types/index.js';

/** A validator whose JSON Schema output is `input`, for shapes Zod does not produce. */
function source(input: () => unknown): SchemaLike<unknown> {
  return {
    safeParse: (data: unknown) => ({ success: true, data }),
    '~standard': { jsonSchema: { input } },
  } as SchemaLike<unknown>;
}

const property = (schema: unknown) =>
  source(() => ({ type: 'object', properties: { a: schema }, required: ['a'] }));

const made = (schema: SchemaLike<unknown>) => deriveJsonSchema(schema).jsonSchema?.schema;

describe('deriveJsonSchema, what it adjusts', () => {
  it('closes every object and lists required properties first', () => {
    const schema = made(
      z.object({ late: z.string().optional(), inner: z.object({ id: z.number() }) }),
    )!;

    expect(schema).toEqual({
      type: 'object',
      properties: {
        inner: {
          type: 'object',
          properties: { id: { type: 'number' } },
          required: ['id'],
          additionalProperties: false,
        },
        late: { type: 'string' },
      },
      required: ['inner'],
      additionalProperties: false,
    });
    expect(Object.keys(schema.properties as object)).toEqual(['inner', 'late']);
  });

  it('turns the `oneOf` of a discriminated union into `anyOf`', () => {
    const union = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a') }),
      z.object({ kind: z.literal('b') }),
    ]);

    const { properties } = made(z.object({ union })) as { properties: { union: object } };

    expect(properties.union).toMatchObject({ anyOf: [{ type: 'object' }, { type: 'object' }] });
    expect(properties.union).not.toHaveProperty('oneOf');
  });

  it('drops limits and unknown formats, and keeps names, descriptions and known formats', () => {
    const schema = z.object({
      code: z.string().min(1).max(5).regex(/^a/).describe('The code'),
      count: z.number().int().min(1),
      list: z.array(z.string()).min(2),
      mail: z.email(),
      id: z.cuid2(),
    });

    expect((made(schema) as { properties: object }).properties).toEqual({
      code: { type: 'string', description: 'The code' },
      count: { type: 'integer' },
      list: { type: 'array', items: { type: 'string' } },
      mail: { type: 'string', format: 'email' },
      id: { type: 'string' },
    });
  });

  it('closes a loose object that names its properties', () => {
    expect(made(z.looseObject({ a: z.string() }))).toMatchObject({ additionalProperties: false });
  });

  it('keeps shared definitions, each rewritten once', () => {
    const point = z.object({ x: z.number().min(0) }).meta({ id: 'Point' });

    expect(made(z.object({ from: point, to: point }))).toMatchObject({
      properties: { from: { $ref: '#/$defs/Point' }, to: { $ref: '#/$defs/Point' } },
      $defs: {
        Point: {
          type: 'object',
          properties: { x: { type: 'number' } },
          additionalProperties: false,
        },
      },
    });
  });
});

describe('deriveJsonSchema, type arrays', () => {
  const branches = (schema: unknown) =>
    (made(property(schema)) as { properties: { a: unknown } }).properties.a;

  it('closes the object of a nullable object, and keeps its fields', () => {
    expect(
      branches({
        type: ['object', 'null'],
        description: 'The owner',
        properties: { nick: { type: 'string' }, id: { type: 'string', minLength: 1 } },
        required: ['id'],
      }),
    ).toEqual({
      description: 'The owner',
      anyOf: [
        {
          type: 'object',
          properties: { id: { type: 'string' }, nick: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    });
  });

  it('gives each type of a mixed node only its own keywords', () => {
    expect(
      branches({
        type: ['array', 'object', 'string'],
        items: { type: 'number' },
        properties: { id: { type: 'string' } },
        format: 'email',
      }),
    ).toEqual({
      anyOf: [
        { type: 'array', items: { type: 'number' } },
        {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: [],
          additionalProperties: false,
        },
        { type: 'string', format: 'email' },
      ],
    });
  });

  it('leaves an array of plain types as it is', () => {
    expect(branches({ type: ['string', 'null'] })).toEqual({ type: ['string', 'null'] });
  });
});

describe('deriveJsonSchema, references', () => {
  const withDefs = ($ref: string, $defs: Record<string, unknown>) =>
    source(() => ({ type: 'object', properties: { a: { $ref } }, required: ['a'], $defs }));

  it.each([
    ['A/B', '#/$defs/A~1B'],
    ['A~B', '#/$defs/A~0B'],
    ['A~1B', '#/$defs/A~01B'],
  ])('resolves the definition "%s" by its JSON Pointer', (name, ref) => {
    expect(made(withDefs(ref, { [name]: { type: 'string', minLength: 1 } }))).toMatchObject({
      properties: { a: { $ref: ref } },
      $defs: { [name]: { type: 'string' } },
    });
  });

  it('escapes a reference its validator wrote without escaping', () => {
    const point = z.object({ x: z.number() }).meta({ id: 'geo/Point' });

    expect(made(z.object({ at: point }))).toMatchObject({
      properties: { at: { $ref: '#/$defs/geo~1Point' } },
      $defs: { 'geo/Point': { type: 'object' } },
    });
  });
});

describe('deriveJsonSchema, what it refuses', () => {
  const tree = z.object({
    get children() {
      return z.array(tree);
    },
  });

  it.each<[string, SchemaLike<unknown>, string]>([
    ['a record', z.object({ a: z.record(z.string(), z.number()) }), 'a is a record'],
    ['a catchall', z.object({ a: z.object({}).catchall(z.string()) }), 'a is a record'],
    ['a loose object with no properties', z.object({ a: z.looseObject({}) }), 'a is a record'],
    ['a tuple', z.object({ a: z.tuple([z.string()]) }), 'a is a tuple'],
    ['any value', z.object({ a: z.object({ b: z.any() }) }), 'a.b accepts any value'],
    ['an array of anything', property({ type: 'array' }), 'a is an array of any value'],
    ['an array of `true`', property({ type: 'array', items: true }), 'a[] accepts any value'],
    ['a nullable array of anything', property({ type: ['array', 'null'] }), 'array of any value'],
    [
      'a nullable record',
      property({ type: ['object', 'null'], additionalProperties: { type: 'string' } }),
      'a is a record',
    ],
    [
      'object keywords without a type',
      property({ anyOf: [{ type: 'object' }], properties: { id: { type: 'string' } } }),
      'a has `properties` without a type',
    ],
    ['a recursive root', z.object({ a: tree }), 'recursive'],
    ['a reference to the root', property({ $ref: '#' }), 'a is recursive'],
    ['a root that is no object', z.array(z.string()), 'root is not an object'],
    ['a keyword it does not know', property({ type: 'string', not: {} }), 'a uses `not`'],
    ['`anyOf` next to `type`', property({ type: 'string', anyOf: [{ type: 'string' }] }), 'mixes'],
    ['a type the validator cannot describe', z.object({ a: z.date() }), 'Date'],
    [
      'a validator with no JSON Schema',
      { safeParse: () => ({ success: true, data: 1 }) },
      'no JSON',
    ],
    [
      'a converter that throws no Error',
      source(() => {
        throw 'broken';
      }),
      'broken',
    ],
  ])('%s', (_label, schema, reason) => {
    const result = deriveJsonSchema(schema);

    expect(result.jsonSchema).toBeUndefined();
    expect(result.reason).toContain(reason);
  });
});

it('converts a schema once', () => {
  const input = vi.fn(() => ({ type: 'object' }));
  const schema = source(input);

  expect(deriveJsonSchema(schema)).toBe(deriveJsonSchema(schema));
  expect(input).toHaveBeenCalledExactlyOnceWith({ target: 'draft-2020-12' });
});

describe('deriveJsonSchema, a root that is a reference', () => {
  const object = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
  const closed = { ...object, additionalProperties: false };
  const from = (root: object) => made(source(() => root as Record<string, unknown>));

  it('takes the root from the schema a Zod `id` points at', () => {
    expect(made(z.object({ a: z.string() }).meta({ id: 'Answer' }))).toEqual(closed);
  });

  it.each(['$defs', 'definitions'])('follows a chain of references in `%s`', (key) => {
    const root = { $ref: `#/${key}/A`, [key]: { A: { $ref: `#/${key}/B` }, B: object } };

    expect(from(root)).toEqual(closed);
  });

  it.each([
    ['a slash', 'a/b', 'a~1b'],
    ['a tilde', 'a~b', 'a~0b'],
    ['a percent encoded space', 'a b', 'a%20b'],
    ['a name that holds `%20` as written', 'a%20b', 'a%20b'],
    ['a lone percent sign', '100%', '100%'],
    ['`__proto__`', '__proto__', '__proto__'],
    ['`constructor`', 'constructor', 'constructor'],
  ])('reads %s in the name', (_label, name, token) => {
    const $defs = Object.fromEntries([[name, object]]);

    expect(from({ $ref: `#/$defs/${token}`, $defs })).toEqual(closed);
  });

  it('keeps the definitions something still refers to, `__proto__` among them', () => {
    const inner = { type: 'string' };
    const $defs = Object.fromEntries<object>([
      ['Root', { type: 'object', properties: { a: { $ref: '#/definitions/__proto__' } } }],
    ]);
    const definitions = Object.fromEntries([['__proto__', inner]]);
    const schema = from({ $ref: '#/$defs/Root', $defs, definitions })!;

    expect(schema.properties).toEqual({ a: { $ref: '#/$defs/__proto__' } });
    expect(Object.entries(schema.$defs as object)).toEqual([['__proto__', inner]]);
  });

  it('keeps what stands next to the reference', () => {
    const root = {
      $ref: '#/$defs/A',
      type: 'object',
      description: 'outer',
      $defs: { A: { ...object, description: 'inner' } },
    };

    expect(from(root)).toEqual({ ...closed, description: 'outer' });
  });

  it.each([
    ['a name it does not define', { $ref: '#/$defs/B', $defs: { A: object } }, 'not define'],
    ['an inherited name', { $ref: '#/$defs/toString', $defs: {} }, 'not define'],
    ['no definitions at all', { $ref: '#/$defs/A' }, 'not define'],
    ['another document', { $ref: 'https://a.test/s.json' }, 'not define'],
    ['the root itself', { $ref: '#' }, 'recursive'],
    ['a chain that loops', { $ref: '#/$defs/A', $defs: { A: { $ref: '#/$defs/A' } } }, 'recursive'],
    ['a definition that is no object', { $ref: '#/$defs/A', $defs: { A: true } }, 'not an object'],
    [
      'two sets of properties',
      { $ref: '#/$defs/A', properties: { b: { type: 'string' } }, $defs: { A: object } },
      'two different `properties`',
    ],
    [
      'one name in both sets of definitions',
      {
        $ref: '#/$defs/A',
        $defs: { A: { type: 'object', properties: { x: { $ref: '#/definitions/A' } } } },
        definitions: { A: object },
      },
      'x has two `A`',
    ],
  ])('refuses %s', (_label, root, reason) => {
    const result = deriveJsonSchema(source(() => root as Record<string, unknown>));

    expect(result.jsonSchema).toBeUndefined();
    expect(result.reason).toContain(reason);
  });

  it('refuses a recursive schema that leads back to the root', () => {
    const node: z.ZodType = z
      .object({
        get next() {
          return node.optional();
        },
      })
      .meta({ id: 'RecursiveNode' });

    expect(deriveJsonSchema(node).reason).toContain('next is recursive');
  });
});

describe('deriveJsonSchema, a reference that reads two ways', () => {
  const object = (name: string) => ({
    type: 'object',
    properties: { [name]: { type: 'string' } },
    required: [name],
  });
  const from = (root: object) => deriveJsonSchema(source(() => root as Record<string, unknown>));

  it('takes the name as written over the percent decoded one', () => {
    const $defs = { 'a b': object('decoded'), 'a%20b': object('written') };

    expect(from({ $ref: '#/$defs/a%20b', $defs }).jsonSchema?.schema.required).toEqual(['written']);
  });

  it.each([false, true, null, 'text', []])(
    'refuses a root that points at %j, whatever stands next to it',
    (target) => {
      const root = { $ref: '#/$defs/A', ...object('a'), $defs: { A: target } };

      expect(from(root).reason).toContain('not an object');
    },
  );
});
