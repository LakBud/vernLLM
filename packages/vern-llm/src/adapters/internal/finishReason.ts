import type { FinishReason } from '../../types/index.js';

/** What an adapter puts on the wire: a `FinishReason`, or the one stop that core turns into an error. */
export type WireFinishReason = FinishReason | 'schema_enforcement_failed';

/** A provider's stop reason mapped onto the wire, or `'other'` when it has no entry. */
export function mapFinishReason(
  reason: string | null | undefined,
  map: Readonly<Record<string, WireFinishReason>>,
): WireFinishReason | undefined {
  return reason ? (map[reason] ?? 'other') : undefined;
}

/** The wire `finish_reason` for a provider's stop reason. */
export function finishReason(
  reason: string | null | undefined,
  map: Readonly<Record<string, WireFinishReason>>,
): { finish_reason?: WireFinishReason } {
  const mapped = mapFinishReason(reason, map);

  return mapped ? { finish_reason: mapped } : {};
}
