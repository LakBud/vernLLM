import { LLMError } from '../../../../types/errors.js';
import { deriveJsonSchema } from './deriveJsonSchema.utils.js';

import type { CallParams, JsonSchemaSpec } from '../../../../types/index.js';

/** What one target is asked to answer with. */
export interface OutputMode {
  /** Whether to request and parse JSON. */
  useJson: boolean;
  /** The caller's `jsonSchema`, or the one made from `schema` for a target that needs it. */
  jsonSchema?: JsonSchemaSpec;
  /** Why the target cannot serve the call. `assertTargetsCanServe` turns it into an error. */
  unsupported?: string;
}

/**
 * The one place that decides between text and JSON. The answer depends on the call alone: text
 * unless `jsonMode`, `schema` or `jsonSchema` asks for JSON. Only how JSON is requested depends on
 * the target. Throws `invalid_params` for a `schema` that nothing would validate.
 */
export function resolveOutputMode(
  params: Pick<CallParams<unknown>, 'jsonMode' | 'jsonSchema' | 'schema' | 'tools'>,
  supportsJsonObjectMode: boolean,
): OutputMode {
  const { jsonMode, jsonSchema, schema, tools } = params;

  if (jsonSchema) return { useJson: true, jsonSchema };

  // Off with `tools`, since forcing JSON alongside tool calls is unreliable.
  const useJson = jsonMode ?? Boolean(schema && !tools);

  if (schema && !useJson) {
    throw new LLMError(
      '`schema` was provided but nothing would validate it, since ' +
        (jsonMode === false
          ? '`jsonMode: false` turns JSON parsing off. Remove `jsonMode: false`, '
          : 'a call with `tools` answers in text by default. Set `jsonMode: true`, ') +
        'set `jsonSchema`, or remove `schema`.',
      'invalid_params',
    );
  }

  if (!useJson || supportsJsonObjectMode) return { useJson };

  if (!schema || tools) {
    return {
      useJson,
      unsupported:
        '`jsonMode: true` needs a JSON mode, which it does not have. Set `jsonSchema`, which it ' +
        'enforces',
    };
  }

  const { jsonSchema: made, reason } = deriveJsonSchema(schema);
  if (made) return { useJson, jsonSchema: made };

  return {
    useJson,
    unsupported:
      'it needs a JSON Schema, and `schema` could not be converted into one because ' +
      `${reason}. Set \`jsonSchema\` as well`,
  };
}
