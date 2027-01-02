import {
  ANY_TARGET,
  type ExcludedTarget,
  type ResolvedRoute,
  type TargetCapabilities,
} from '../../types/index.js';

import type { RequestFacts } from '../match/requestFacts.utils.js';

/** Whether `target` cannot serve this request, going only by what was declared. */
function lacksCapability(
  capability: TargetCapabilities | undefined,
  facts: RequestFacts,
  jsonSchema: boolean,
): boolean {
  if (!capability) return false;
  if (capability.tools === false && facts.hasTools) return true;
  if (capability.jsonSchema === false && jsonSchema) return true;
  if (capability.images === false && facts.images) return true;
  if (
    capability.contextWindow !== undefined &&
    facts.inputTokens + facts.maxTokens > capability.contextWindow
  ) {
    return true;
  }
  return false;
}

/**
 * The route's tiers as it names them, with `*` standing for every target of the call the route
 * does not name. Names the call lacks stay.
 */
export function namedTiers(targets: readonly string[], route: ResolvedRoute): string[][] {
  if (route.tiers === undefined) return [[...targets]];

  const named = new Set(route.tiers.flat());
  const expand = (name: string): string[] =>
    name === ANY_TARGET ? targets.filter((target) => !named.has(target)) : [name];
  return route.tiers.map((tier) => tier.flatMap(expand));
}

/**
 * Applies a route's tiers and `exclude`: the kept names of each tier, in route order, with `*`
 * standing for every target the route does not name. Empty tiers are dropped.
 */
export function applyRoute(
  targets: readonly string[],
  route: ResolvedRoute,
  excluded: ExcludedTarget[],
): string[][] {
  const available = new Set(targets);
  const kept = namedTiers(targets, route).map((tier) =>
    tier.filter((name) => available.has(name) && !route.exclude.has(name)),
  );
  const keptSet = new Set(kept.flat());
  // Whatever did not make it, whether excluded or never named, is out by the route's choice.
  for (const target of targets) {
    if (!keptSet.has(target)) excluded.push({ target, reason: 'route' });
  }
  return kept.filter((tier) => tier.length > 0);
}

/**
 * Drops targets that declared they cannot serve this request, tier by tier. Never empties the
 * list on its own: when nothing is known to be capable, every routed target stays.
 *
 * `jsonSchemaByTarget` says which targets would be sent a JSON schema, since the core picks the
 * format per target. One without an entry goes by the request.
 */
export function applyCapabilities(
  routed: string[][],
  capabilities: ReadonlyMap<string, TargetCapabilities>,
  facts: RequestFacts,
  excluded: ExcludedTarget[],
  jsonSchemaByTarget?: ReadonlyMap<string, boolean>,
): string[][] {
  const lacks = (name: string) =>
    lacksCapability(
      capabilities.get(name),
      facts,
      jsonSchemaByTarget?.get(name) ?? facts.jsonSchema,
    );
  const capable = routed
    .map((tier) => tier.filter((name) => !lacks(name)))
    .filter((tier) => tier.length > 0);
  const tiers = capable.length > 0 || routed.length === 0 ? capable : routed;
  if (tiers !== routed) {
    const kept = new Set(tiers.flat());
    for (const name of routed.flat()) {
      if (!kept.has(name)) excluded.push({ target: name, reason: 'capability' });
    }
  }
  return tiers;
}
