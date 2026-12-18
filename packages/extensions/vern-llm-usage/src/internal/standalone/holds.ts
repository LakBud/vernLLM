import { nanoToUsd } from '../pricing/charge.utils.js';
import { chargeUsage } from '../recorder/applyEvent.utils.js';
import { CallRecorder } from '../recorder/callRecorder.js';
import { endHold, NEVER_STORED, retryHold, type HoldState } from './holdState.utils.js';
import { chargeOf, copyReport } from './report.utils.js';
import { callInfoOf, checkReserve, holdSizeOf } from './reserve.utils.js';

import type { ReserveInput, UsageHold, UsageReport, UsageSettlement } from '../../types/index.js';
import type { BudgetGate } from '../budgets/gate.js';
import type { Guard } from '../guard.utils.js';
import type { CallFinisher } from '../middleware/callFinisher.utils.js';
import type { UsagePricer } from '../pricing/usagePricer.utils.js';

export interface StandaloneDeps {
  guard: Guard;
  gate: BudgetGate;
  finish: CallFinisher['finish'];
  priceUsage: UsagePricer;
}

/** `price`, `reserve`, `settle` and `release`, for calls made outside VernLLM. */
export function createStandalone({ guard, gate, finish, priceUsage }: StandaloneDeps) {
  // Per instance, so a hold only ever settles against the store and totals it was reserved in.
  const holds = new WeakMap<UsageHold, HoldState>();

  const price = (usage: UsageReport): number | undefined => {
    const nanoUsd = chargeOf(usage, priceUsage);
    return nanoUsd === undefined ? undefined : nanoToUsd(nanoUsd);
  };

  const reserve = async (input: ReserveInput): Promise<UsageHold> => {
    checkReserve(input);
    const { ctx, state } = callInfoOf(input, guard);
    const { request, fixed } = holdSizeOf(input, ctx.primaryModel);
    // Throws `budget_exceeded` like a call would, and then there is no hold to settle.
    const reservation = gate.active ? await gate.reserve(request, ctx, fixed) : undefined;

    const hold: UsageHold = Object.freeze({
      scopes: Object.freeze(reservation?.scopes.map((scope) => scope.label) ?? []),
    });
    const call = { recorder: new CallRecorder(), request, ctx, reservation };
    holds.set(hold, { call, state, done: false, stored: false });
    return hold;
  };

  /**
   * Charges the report to the call, as one guarded step, so nothing the report does can escape or
   * charge twice. `false` for a report that cannot be read.
   */
  const charge = (entry: HoldState, usage: UsageReport): boolean =>
    guard(
      'settle',
      () => {
        const report = copyReport(usage, entry.call.ctx.primaryProvider);
        const nanoUsd = chargeOf(report, priceUsage);
        chargeUsage(entry.call.recorder, report, () => nanoUsd, false);
        return true;
      },
      false,
    );

  /**
   * Ends the hold once, with `unknownSpend` worked out only then. A hold already ended retries its
   * failed write instead, and one from elsewhere is reported.
   */
  const close = async (
    hold: UsageHold,
    operation: 'settle' | 'release',
    unknownSpend: (entry: HoldState) => boolean,
  ): Promise<UsageSettlement> => {
    const entry = holds.get(hold);
    if (!entry) {
      guard.report(operation, new TypeError('usage: hold must come from this instance'));
      return NEVER_STORED;
    }
    return entry.done ? retryHold(entry) : endHold(entry, finish, unknownSpend(entry));
  };

  // No report means the spend is unknown, and so does one that cannot be read: the hold stays as
  // spend, like an aborted stream.
  const settle = (hold: UsageHold, usage?: UsageReport): Promise<UsageSettlement> =>
    close(hold, 'settle', (entry) => usage === undefined || !charge(entry, usage));

  const release = (hold: UsageHold): Promise<UsageSettlement> =>
    close(hold, 'release', () => false);

  return { price, reserve, settle, release };
}
