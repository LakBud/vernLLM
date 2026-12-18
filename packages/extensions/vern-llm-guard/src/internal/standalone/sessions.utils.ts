import { invalid } from '../options/invalid.utils.js';
import { createTokenMap, type TokenMap } from '../tokens/tokens.js';

import type { RedactSession } from '../../types/index.js';

export interface SessionState {
  readonly tokens: TokenMap;
  /** Every spotlight marker used on this session's messages, across updates. */
  readonly markers: Set<string>;
}

export interface Sessions {
  create(): { session: RedactSession; state: SessionState };
  /** The state of a session from this guard, or a `TypeError`. */
  stateOf(session: unknown): SessionState;
}

/** One per guard instance, so no other instance can read its values. */
export function createSessions(): Sessions {
  const states = new WeakMap<object, SessionState>();
  return {
    create: () => {
      const state: SessionState = { tokens: createTokenMap(), markers: new Set() };
      const session: RedactSession = Object.freeze({
        get tokens() {
          return state.tokens.entries.size;
        },
      });
      states.set(session, state);
      return { session, state };
    },
    stateOf: (session) => {
      // A primitive is never a key, and `get` gives `undefined` for it.
      const state = states.get(session as object);
      if (state === undefined) invalid('session must come from redact on this guard');
      return state;
    },
  };
}
