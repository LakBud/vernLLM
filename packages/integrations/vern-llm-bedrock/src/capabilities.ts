import { LLMError, type WireToolChoice } from 'vern-llm';

/** A list of model ids, or a predicate, naming models with a capability. */
export type ModelCapabilityOverride = string[] | ((model: string) => boolean);

/**
 * `LLMError('invalid_params')`, code `unsupported_capability`, for a request
 * the adapter or model can't serve. Thrown before dispatch, so it is never
 * retried, never counts toward the breaker, and fallback may still try
 * another target.
 */
export function unsupportedCapability(message: string, capability: string): LLMError {
  return new LLMError(message, 'invalid_params', {
    code: 'unsupported_capability',
    issues: { capability },
  });
}

/** Whether `model` is named by a caller supplied list or predicate. */
export function matchesCapability(model: string, override: ModelCapabilityOverride): boolean {
  return Array.isArray(override) ? override.includes(model) : override(model);
}

/**
 * Native structured output has no built in list: which models support it is
 * the provider's call and changes over time, and a wrong guess would trade a
 * clear local error for a confusing provider one.
 */
export function supportsNativeStructuredOutput(
  model: string,
  override?: ModelCapabilityOverride,
): boolean {
  return override ? matchesCapability(model, override) : false;
}

/**
 * A Claude model id's family and version, such as `claude-opus-5-5`, read as
 * family `opus`, major 5, minor 5. Not anchored, so a Bedrock id
 * (`anthropic.claude-...-v1:0`), a region prefixed inference profile
 * (`us.anthropic.claude-...`), or an ARN containing one all match. The older
 * `claude-3-5-sonnet` order has no family ahead of the version.
 *
 * A second segment of 8 digits or more is a snapshot date
 * (`claude-sonnet-5-20260101`), not a minor version, so it reads as `0`.
 */
function parseClaudeVersion(
  model: string,
): { family?: string; major: number; minor: number } | null {
  const named = /claude-([a-z]+)-(\d+)(?:[-.](\d+))?/i.exec(model);
  const match = named ?? /claude-(\d+)(?:[-.](\d+))?/i.exec(model);
  if (!match) return null;

  const [, first, second, third] = named ? match : [match[0], undefined, match[1], match[2]];
  const minor = third === undefined || third.length >= 8 ? 0 : Number(third);

  return { family: first?.toLowerCase(), major: Number(second), minor };
}

/** Whether `[major, minor]` is at least `[atLeastMajor, atLeastMinor]`. */
function versionAtLeast(major: number, minor: number, atLeastMajor: number, atLeastMinor: number) {
  return major > atLeastMajor || (major === atLeastMajor && minor >= atLeastMinor);
}

/** The first version of each Claude family that rejects a `tool_choice` forcing tool use. */
const FORCED_CHOICE_REJECTED_FROM: ReadonlyMap<string, readonly [number, number]> = new Map([
  ['fable', [5, 1]],
  ['mythos', [5, 1]],
  ['opus', [5, 5]],
  ['sonnet', [5, 5]],
]);

/**
 * Built in rule for Claude models that reject a `tool_choice` forcing tool use (`any` or a named
 * `tool`): the families above from their version on, and every major version from 6. Thresholds,
 * so later point releases are covered without a list entry each.
 */
function isDefaultForcedToolChoiceUnsupported(model: string): boolean {
  const version = parseClaudeVersion(model);
  if (!version) return false;

  const { family, major, minor } = version;
  if (major >= 6) return true;

  const from = family ? FORCED_CHOICE_REJECTED_FROM.get(family) : undefined;
  return from !== undefined && versionAtLeast(major, minor, ...from);
}

/**
 * Whether `model` rejects a forced `tool_choice`. `override`, when given,
 * replaces the built in rule entirely, so a caller can both add a model and
 * take one back out, for a model the rule gets wrong either way.
 */
export function rejectsForcedToolChoice(
  model: string,
  override?: ModelCapabilityOverride,
): boolean {
  return override
    ? matchesCapability(model, override)
    : isDefaultForcedToolChoiceUnsupported(model);
}

/**
 * Whether `model` rejects `temperature`. The built in rule is Claude 4.7 and
 * later, in any family. `override`, when given, replaces it entirely, as it
 * does for `rejectsForcedToolChoice`.
 */
export function rejectsTemperature(model: string, override?: ModelCapabilityOverride): boolean {
  if (override) return matchesCapability(model, override);

  const version = parseClaudeVersion(model);
  return version !== null && versionAtLeast(version.major, version.minor, 4, 7);
}

/**
 * Throws `unsupported_capability` when `toolChoice` forces tool use on a
 * model that rejects it. `'auto'`, `'none'` and an unset choice pass.
 */
export function assertForcedToolChoiceSupported(
  model: string,
  toolChoice: WireToolChoice | undefined,
  override?: ModelCapabilityOverride,
): void {
  if (!toolChoice || toolChoice === 'auto' || toolChoice === 'none') return;
  if (!rejectsForcedToolChoice(model, override)) return;

  const described =
    toolChoice === 'required'
      ? "toolChoice: 'required'"
      : `toolChoice: { name: '${toolChoice.function.name}' }`;

  throw unsupportedCapability(
    `Bedrock model "${model}" rejects a tool_choice that forces tool use, so ${described} ` +
      "can't be sent. Use toolChoice: 'auto' and ask for the tool in the prompt instead. If " +
      'this model does accept it, list the models that reject it in forcedToolChoiceUnsupportedModels.',
    'forced_tool_choice',
  );
}
