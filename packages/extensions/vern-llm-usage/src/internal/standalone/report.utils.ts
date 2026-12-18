import { isPlainObject } from '../options/validate.utils.js';
import { reportedNanoUsd } from '../pricing/charge.utils.js';
import { COUNT_RULE, fail, isCount, isName } from './checks.utils.js';

import type { UsageReport } from '../../types/index.js';
import type { UsagePricer } from '../pricing/usagePricer.utils.js';

const COUNTS = ['reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;

/** Rejects a report that would be counted as no spend, or that a store could not add exactly. */
function checkReport(usage: UsageReport): void {
  if (!isPlainObject(usage)) fail('usage', 'an object');
  if (!isName(usage.model)) fail('usage.model', 'a non empty string');
  if (usage.provider !== undefined && !isName(usage.provider)) {
    fail('usage.provider', 'a non empty string');
  }
  for (const field of ['promptTokens', 'completionTokens'] as const) {
    if (!isCount(usage[field])) fail(`usage.${field}`, COUNT_RULE);
  }
  // The pair is what a token budget adds, so it has to fit too.
  if (!Number.isSafeInteger(usage.promptTokens + usage.completionTokens)) {
    fail('usage.promptTokens plus usage.completionTokens', 'in the safe integer range');
  }
  for (const field of COUNTS) {
    if (usage[field] !== undefined && !isCount(usage[field])) fail(`usage.${field}`, COUNT_RULE);
  }
  const byTtl = usage.cacheWriteTokensByTtl;
  if (byTtl !== undefined && (!isPlainObject(byTtl) || !Object.values(byTtl).every(isCount))) {
    fail('usage.cacheWriteTokensByTtl', `an object of counts, each ${COUNT_RULE}`);
  }
  if (usage.costUsd !== undefined && reportedNanoUsd(usage.costUsd) === undefined) {
    fail('usage.costUsd', 'a finite USD amount of at least 0');
  }
}

/**
 * A copy with each field read once, inherited ones too, so a getter cannot change the report
 * between its check and its charge. Only a missing provider gets the default, so an explicit
 * `null` is still rejected.
 */
export function copyReport(usage: UsageReport, defaultProvider: string): UsageReport {
  const provider = usage.provider;
  return {
    model: usage.model,
    provider: provider === undefined ? defaultProvider : provider,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    reasoningTokens: usage.reasoningTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    cacheWriteTokensByTtl: usage.cacheWriteTokensByTtl,
    costUsd: usage.costUsd,
  };
}

/** The nano dollar charge of a readable report, never one a store could not add exactly. */
export function chargeOf(usage: UsageReport, priceUsage: UsagePricer): number | undefined {
  checkReport(usage);
  const nanoUsd = reportedNanoUsd(usage.costUsd) ?? priceUsage(usage);
  if (nanoUsd !== undefined && !Number.isSafeInteger(nanoUsd)) {
    fail('usage', 'counts small enough to price exactly');
  }
  return nanoUsd;
}
