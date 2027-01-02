import {
  ANY_TARGET,
  type Decision,
  type ExcludedTarget,
  type ResolvedRoute,
  type ResolvedStrategy,
  type TargetCapabilities,
} from '../../types/index.js';
import { demote } from './demote.utils.js';
import { applyCapabilities, applyRoute, namedTiers } from './filter.utils.js';
import { overLimits } from './limits.utils.js';
import { HEALTHY, type Signals } from './signals.js';
import { orderTier } from './strategies.utils.js';

import type { RequestFacts } from '../match/requestFacts.utils.js';

export interface DecideInput {
  /** Target names in the order so far, as the core hands them over. */
  targets: readonly string[];
  /** The matched route, if any. */
  route: ResolvedRoute | undefined;
  capabilities: ReadonlyMap<string, TargetCapabilities>;
  facts: RequestFacts;
  /** Whether each target would be sent a JSON schema, where the core says so. */
  jsonSchemaByTarget?: ReadonlyMap<string, boolean>;
  /** What is known per target name. A target without an entry is assumed healthy. */
  signals?: ReadonlyMap<string, Signals>;
  /** Random draws, for warming and the strategies. */
  rng?: () => number;
  /** The call's `stickyBy` value, hashed in place of a random draw. */
  stickyKey?: string;
  /** The time of the decision, in epoch ms, for the deadline. */
  now?: number;
  /** When the call's deadline runs out, in epoch ms. */
  deadlineAt?: number;
}

/**
 * Pure and synchronous: the order for one call from facts already in hand.
 *
 * A route that leaves nothing returns an empty order, which the core rejects with
 * `no_eligible_targets`: an honest configuration error. The capability filter never empties the
 * list on its own; when nothing is known to be capable, every routed target stays.
 */
export function decide(input: DecideInput): Decision {
  const { targets, route, capabilities, facts } = input;
  const signals = input.signals ?? new Map<string, Signals>();
  const rng = input.rng ?? Math.random;
  const excluded: ExcludedTarget[] = [];

  const routed = route ? applyRoute(targets, route, excluded) : [[...targets]];
  const tiers = applyCapabilities(routed, capabilities, facts, excluded, input.jsonSchemaByTarget);

  const strategy = route?.strategy ?? { type: 'ordered' as const };
  const over = overLimits(tiers.flat(), signals, route?.limits, input.now, input.deadlineAt);
  const usable = (name: string): boolean => {
    const signal = signals.get(name) ?? HEALTHY;
    return signal.circuit !== 'open' && !signal.limited && !over.has(name);
  };

  const staysPut = (name: string): boolean =>
    usable(name) || (route?.health === false && !over.has(name));
  const named = route ? namedTiers(targets, route) : [targets];

  const explored = new Set<string>();
  const scores: Record<string, number> = {};
  const ordered = tiers.flatMap((names) => {
    const result = orderTier({
      names,
      strategy,
      signals,
      rng,
      stickyKey: input.stickyKey,
      // `exclude` is configuration, not a target that dropped out, so it is never drawn.
      drawFrom: (named.find((tier) => tier.includes(names[0] as string)) as string[]).filter(
        (name) => !route?.exclude.has(name),
      ),
      staysPut,
      usable,
    });
    if (result.explored !== undefined) explored.add(result.explored);
    for (const [name, score] of result.scores ?? []) scores[name] = Math.round(score * 100) / 100;
    return result.order;
  });

  const { order, demoted } = demote({
    order: ordered,
    signals,
    over,
    health: route?.health ?? true,
    unweighted: unweightedOf(strategy),
    rng,
  });

  return {
    ...(route ? { route: route.name } : {}),
    strategy: strategy.type,
    order,
    excluded,
    demoted,
    ...(Object.keys(scores).length > 0 ? { scores } : {}),
    explored: order[0] !== undefined && explored.has(order[0]),
  };
}

/** Names a strategy gives a weight of 0. */
function unweightedOf(strategy: ResolvedStrategy): ReadonlySet<string> {
  const weights =
    strategy.type === 'weighted' || strategy.type === 'least-busy' ? strategy.weights : undefined;
  return new Set([...(weights ?? [])].filter(([, weight]) => weight === 0).map(([name]) => name));
}

/** The decision for a call whose caller chose the order by hand: left exactly as given. */
export function pinnedDecision(targets: readonly string[]): Decision {
  return { strategy: 'pinned', order: [...targets], excluded: [], demoted: [], explored: false };
}

/** Names a route lists that the call does not have, for a one time warning. */
export function unknownTargetsOf(route: ResolvedRoute, targets: readonly string[]): string[] {
  const known = new Set(targets);
  return [...(route.tiers?.flat() ?? []), ...route.exclude].filter(
    (name) => name !== ANY_TARGET && !known.has(name),
  );
}
