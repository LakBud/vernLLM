import { reportedNanoUsd, tokenKinds, totalTokens } from '../pricing/charge.utils.js';
import { isCutOff, type CallRecorder } from './callRecorder.js';

import type { UsageReport } from '../../types/index.js';
import type { UsagePricer } from '../pricing/usagePricer.utils.js';
import type { VernLLMEvent } from 'vern-llm';

/** One usage report as a charge, the same for a VernLLM event and `settle()`. */
export function chargeUsage(
  recorder: CallRecorder,
  usage: UsageReport,
  price: UsagePricer,
  wasted: boolean,
  chain?: number,
): void {
  // What the provider billed beats a price computed from the token counts.
  const reported = reportedNanoUsd(usage.costUsd);
  recorder.charge(reported ?? price(usage), wasted, totalTokens(usage), {
    provider: usage.provider,
    model: usage.model,
    kinds: tokenKinds(usage),
    reported: reported !== undefined,
    ...(chain !== undefined && { chain }),
  });
}

/**
 * Whether the event carries the whole cost of its request. A request cut off reports only what
 * had arrived by then.
 */
export function isFinalUsage(event: VernLLMEvent): boolean {
  if (event.kind === 'usage') return true;
  return event.kind === 'usage_failure' && !isCutOff(event.error);
}

/** Maps one event to a charge on the recorder. Only the usage events carry one. */
export function applyEvent(recorder: CallRecorder, event: VernLLMEvent, price: UsagePricer): void {
  if (event.kind !== 'usage' && event.kind !== 'usage_failure') return;
  chargeUsage(recorder, event.usage, price, event.kind === 'usage_failure', event.chain);
}
