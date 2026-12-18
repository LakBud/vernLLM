import { chargeNanoUsd } from './charge.utils.js';

import type { UsageReport } from '../../types/index.js';
import type { Guard } from '../guard.utils.js';
import type { PriceTable } from './priceTable.js';

/** The nano dollar charge for one usage report, or `undefined` when its model has no price. */
export type UsagePricer = (usage: UsageReport) => number | undefined;

/** How many unpriced model names are remembered, so any number of names keeps memory bounded. */
export const UNPRICED_MODELS_REMEMBERED = 256;

/** Prices usage from the table, warning once per model that has no price. */
export function createUsagePricer(table: PriceTable, guard: Guard): UsagePricer {
  // Oldest first, so the name forgotten first is the one warned about longest ago.
  const unpricedModels = new Set<string>();

  return (usage) => {
    const price = guard('price', () => table.lookup(usage.model, usage.provider), undefined);
    if (!price) {
      if (!unpricedModels.has(usage.model)) {
        if (unpricedModels.size >= UNPRICED_MODELS_REMEMBERED) {
          unpricedModels.delete(unpricedModels.values().next().value as string);
        }
        unpricedModels.add(usage.model);
        guard.warn(`no price for model "${usage.model}", its calls are counted as unpriced`);
      }
      return undefined;
    }
    return chargeNanoUsd(usage, price);
  };
}
