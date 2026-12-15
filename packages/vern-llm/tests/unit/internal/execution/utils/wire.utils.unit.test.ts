import { describe, it, expect } from 'vitest';

import {
  toWireTools,
  toWireToolCalls,
  parseWireToolCalls,
  withoutReplayMetadata,
} from '../../../../../src/internal/execution/utils/wire.utils.js';
import { LLMError } from '../../../../../src/types/errors.js';

import type { WireToolCall } from '../../../../../src/types/client.js';
import type { ToolCall, ToolDefinition } from '../../../../../src/types/tools.js';

describe('toWireTools', () => {
  it('translates a ToolDefinition into the OpenAI-shaped function wrapper', () => {
    const tools: ToolDefinition[] = [
      {
        name: 'get_weather',
        description: 'Gets the weather',
        parameters: { type: 'object', properties: {} },
      },
    ];

    expect(toWireTools(tools)).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Gets the weather',
          parameters: { type: 'object', properties: {} },
        },
      },
    ]);
  });

  it('maps each tool independently, preserving order', () => {
    const tools: ToolDefinition[] = [
      { name: 'a', description: 'A', parameters: {} },
      { name: 'b', description: 'B', parameters: {} },
    ];

    const result = toWireTools(tools);

    expect(result.map((t) => t.function.name)).toEqual(['a', 'b']);
  });

  it('returns an empty array for an empty tools list', () => {
    expect(toWireTools([])).toEqual([]);
  });
});

describe('toWireToolCalls', () => {
  it('JSON-stringifies arguments and tags the wire shape as type "function"', () => {
    const calls: ToolCall[] = [{ id: 'call_1', name: 'get_weather', arguments: { city: 'sf' } }];

    expect(toWireToolCalls(calls)).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'get_weather', arguments: JSON.stringify({ city: 'sf' }) },
      },
    ]);
  });

  it('defaults missing arguments to an empty object literal', () => {
    const calls: ToolCall[] = [
      { id: 'call_1', name: 'ping', arguments: undefined as unknown as Record<string, unknown> },
    ];

    const result = toWireToolCalls(calls);

    expect(result[0]?.function.arguments).toBe('{}');
  });

  it('maps multiple tool calls independently, preserving order', () => {
    const calls: ToolCall[] = [
      { id: 'call_1', name: 'a', arguments: { x: 1 } },
      { id: 'call_2', name: 'b', arguments: { y: 2 } },
    ];

    const result = toWireToolCalls(calls);

    expect(result.map((c) => c.id)).toEqual(['call_1', 'call_2']);
    expect(result.map((c) => c.function.name)).toEqual(['a', 'b']);
  });
});

describe('parseWireToolCalls', () => {
  function wireCall(id: string, name: string, args: string): WireToolCall {
    return { id, type: 'function', function: { name, arguments: args } };
  }

  it('parses valid JSON arguments back into an object', () => {
    const result = parseWireToolCalls([wireCall('call_1', 'get_weather', '{"city":"sf"}')]);

    expect(result).toEqual([{ id: 'call_1', name: 'get_weather', arguments: { city: 'sf' } }]);
  });

  it('treats an empty arguments string as an empty object, without attempting to JSON.parse it', () => {
    const result = parseWireToolCalls([wireCall('call_1', 'ping', '')]);

    expect(result).toEqual([{ id: 'call_1', name: 'ping', arguments: {} }]);
  });

  it('treats a whitespace-only arguments string the same as empty', () => {
    const result = parseWireToolCalls([wireCall('call_1', 'ping', '   ')]);

    expect(result).toEqual([{ id: 'call_1', name: 'ping', arguments: {} }]);
  });

  it('throws a coded parse LLMError on malformed JSON arguments', () => {
    expect(() =>
      parseWireToolCalls([wireCall('call_1', 'get_weather', '{not valid json')]),
    ).toThrow(LLMError);

    try {
      parseWireToolCalls([wireCall('call_1', 'get_weather', '{not valid json')]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(LLMError);
      if (!(error instanceof LLMError)) throw error;
      expect(error.type).toBe('parse');
      expect(error.code).toBe('tool_arguments_parse_failed');
      expect(error.message).toContain('get_weather');
    }
  });

  it('parses non-object JSON args (e.g. a bare array) through unchanged, no type restriction enforced', () => {
    const result = parseWireToolCalls([wireCall('call_1', 'ping', '[1,2,3]')]);

    expect(result).toEqual([{ id: 'call_1', name: 'ping', arguments: [1, 2, 3] }]);
  });

  it('maps multiple tool calls independently, preserving order and ids', () => {
    const result = parseWireToolCalls([
      wireCall('call_1', 'a', '{"x":1}'),
      wireCall('call_2', 'b', '{"y":2}'),
    ]);

    expect(result).toEqual([
      { id: 'call_1', name: 'a', arguments: { x: 1 } },
      { id: 'call_2', name: 'b', arguments: { y: 2 } },
    ]);
  });

  it('throws on the first malformed entry even when later entries are well-formed', () => {
    expect(() =>
      parseWireToolCalls([wireCall('call_1', 'bad', '{oops'), wireCall('call_2', 'good', '{}')]),
    ).toThrow(LLMError);
  });
});

describe('tool call replay metadata', () => {
  const metadata = { gemini: { thoughtSignature: 'sig' } };
  const call: ToolCall = { id: 'a', name: 'weather', arguments: {}, providerMetadata: metadata };

  it("keeps only the called adapter's namespace, as a copy", () => {
    const [wire] = toWireToolCalls([call], 'gemini');

    expect(wire?.providerMetadata).toEqual(metadata);
    expect(wire?.providerMetadata?.gemini).not.toBe(metadata.gemini);
  });

  it('leaves it out for any other adapter, a custom client or no adapter name', () => {
    for (const adapterName of ['openai-compatible', 'custom', 'toString', undefined]) {
      expect(toWireToolCalls([call], adapterName)[0]).not.toHaveProperty('providerMetadata');
    }
  });

  it('leaves it out when the namespace is missing or not an object', () => {
    const malformed = {
      ...call,
      providerMetadata: { gemini: 'sig' },
    } as unknown as ToolCall;

    expect(toWireToolCalls([{ ...call, providerMetadata: {} }], 'gemini')[0]).not.toHaveProperty(
      'providerMetadata',
    );
    expect(toWireToolCalls([malformed], 'gemini')[0]).not.toHaveProperty('providerMetadata');
  });

  it('carries it from a wire call onto the parsed ToolCall, and omits it when absent', () => {
    const [signed, unsigned] = parseWireToolCalls([
      {
        id: 'a',
        type: 'function',
        function: { name: 'weather', arguments: '{}' },
        providerMetadata: metadata,
      },
      { id: 'b', type: 'function', function: { name: 'weather', arguments: '{}' } },
    ]);

    expect(signed?.providerMetadata).toBe(metadata);
    expect(unsigned).not.toHaveProperty('providerMetadata');
  });
});

describe('withoutReplayMetadata', () => {
  it('returns the request itself when nothing carries metadata', () => {
    const plain = {
      messages: [
        { role: 'user', content: 'hi' },
        null,
        { role: 'assistant', tool_calls: [{ id: 'a' }, null] },
      ],
    };

    expect(withoutReplayMetadata(plain)).toBe(plain);
    expect(withoutReplayMetadata(null)).toBeNull();
    const noMessages = { messages: 'not an array' };
    expect(withoutReplayMetadata(noMessages)).toBe(noMessages);
  });

  it('strips it from a copy, leaving the original request and other entries untouched', () => {
    const user = { role: 'user', content: 'hi' };
    const unsigned = { id: 'b', type: 'function' };
    const request = {
      model: 'm',
      messages: [
        user,
        {
          role: 'assistant',
          tool_calls: [
            { id: 'a', type: 'function', providerMetadata: { gemini: { thoughtSignature: 's' } } },
            unsigned,
          ],
        },
      ],
    };
    const original = structuredClone(request);

    const copy = withoutReplayMetadata(request);

    expect(copy).toEqual({
      model: 'm',
      messages: [
        user,
        { role: 'assistant', tool_calls: [{ id: 'a', type: 'function' }, unsigned] },
      ],
    });
    expect(copy.messages[0]).toBe(user);
    expect((copy.messages[1] as { tool_calls: unknown[] }).tool_calls[1]).toBe(unsigned);
    expect(request).toEqual(original);
  });
});
