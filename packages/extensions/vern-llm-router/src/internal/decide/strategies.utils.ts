import { hashUnit } from '../hash.utils.js';
import { rank } from './rank.utils.js';
import { HEALTHY, type Signals } from './signals.js';

import type { ResolvedStrategy } from '../../types/index.js';

export interface StrategyInput {
  /** One tier's targets, in the order they should win ties. */
  names: readonly string[];
  strategy: ResolvedStrategy;
  signals: ReadonlyMap<string, Signals>;
  rng: () => number;
  /** The call's `stickyBy` value, hashed in place of a random draw. */
  stickyKey?: string;
  /** The tier as the route names it, which a sticky draw is made over. */
  drawFrom: readonly string[];
  /** Whether no breaker or limit would move a target back. */
  staysPut: (name: string) => boolean;
  /** Whether a target may be picked to explore. Only `rank` explores. */
  usable: (name: string) => boolean;
}

export interface TierResult {
  order: string[];
  scores?: Map<string, number>;
  explored?: string;
}

const weightOf = (weights: ReadonlyMap<string, number> | undefined, name: string): number =>
  weights?.get(name) ?? 1;

/** Index of the weighted pick for a draw `u` in `[0, 1)`; the first index when all weights are 0. */
function pickIndex(weights: readonly number[], u: number): number {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) return 0;

  let threshold = u * total;
  for (const [index, weight] of weights.entries()) {
    if (threshold < weight) return index;
    threshold -= weight;
  }
  return weights.length - 1;
}

/**
 * Draws over every target the tier names, and takes a drawn one out until the draw lands on one
 * that is there. So a target that drops out moves only its own users, shared by weight. Returns
 * the first one the call has, then the first that will not be moved back, which may be the same.
 */
function stickyHeads(
  input: StrategyInput,
  key: string,
  weight: (name: string) => number,
): string[] {
  const left = [...input.drawFrom];
  const present = new Set(input.names);
  const heads: string[] = [];
  for (let round = 0; left.length > 0; round++) {
    const unit = hashUnit(round === 0 ? key : `${key}|${round}`);
    const [name] = left.splice(pickIndex(left.map(weight), unit), 1) as [string];
    if (!present.has(name)) continue;
    if (heads.length === 0) heads.push(name);
    if (input.staysPut(name)) return [...heads, name];
  }
  return heads;
}

function weighted(
  input: StrategyInput,
  strategy: ResolvedStrategy & { type: 'weighted' },
): string[] {
  const { names, stickyKey } = input;
  const weight = (name: string): number => weightOf(strategy.weights, name);
  const heads =
    stickyKey === undefined
      ? [names[pickIndex(names.map(weight), input.rng())] as string]
      : stickyHeads(input, stickyKey, weight);

  // The sort is stable, so equal weights keep their declared order.
  const byWeight = [...names].sort((a, b) => weight(b) - weight(a));
  return [...new Set([...heads, ...byWeight])];
}

function leastBusy(
  input: StrategyInput,
  strategy: ResolvedStrategy & { type: 'least-busy' },
): string[] {
  const { names, signals } = input;
  if (names.length < 2) return [...names];

  const weights = names.map((name) => weightOf(strategy.weights, name));
  const inFlight = (name: string): number => (signals.get(name) ?? HEALTHY).inFlight;

  // Two distinct samples, the second drawn from what the first left.
  const a = pickIndex(weights, input.rng());
  const others = names.map((_, index) => index).filter((index) => index !== a);
  const b = others[
    pickIndex(
      others.map((index) => weights[index] as number),
      input.rng(),
    )
  ] as number;

  // Load per unit of weight; a weight of 0 can only win when the other is also 0. Equal load goes
  // to the first draw, which was made by weight.
  const load = (index: number): number => {
    const weight = weights[index] as number;
    return weight > 0 ? inFlight(names[index] as string) / weight : Number.POSITIVE_INFINITY;
  };
  const winner = load(b) < load(a) ? b : a;

  const rest = names
    .map((name, index) => ({ name, index }))
    .filter((entry) => entry.index !== winner)
    .sort(
      (x, y) =>
        Number(weights[x.index] === 0) - Number(weights[y.index] === 0) ||
        inFlight(x.name) - inFlight(y.name) ||
        x.index - y.index,
    )
    .map((entry) => entry.name);
  return [names[winner] as string, ...rest];
}

/** Orders one tier. Pure: randomness comes in through `rng` and `stickyKey`. */
export function orderTier(input: StrategyInput): TierResult {
  const { strategy } = input;
  if (strategy.type === 'weighted') return { order: weighted(input, strategy) };
  if (strategy.type === 'least-busy') return { order: leastBusy(input, strategy) };
  if (strategy.type === 'rank') {
    return rank({
      names: input.names,
      strategy,
      signals: input.signals,
      rng: input.rng,
      usable: input.usable,
    });
  }
  return { order: [...input.names] };
}
