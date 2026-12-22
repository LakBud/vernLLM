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
