import { describe, expect, it } from 'vitest';

import { createSessions } from '../../../../src/internal/standalone/sessions.utils.js';
import { tokenFor } from '../../../../src/internal/tokens/tokens.js';

const key = new Uint8Array(32);
const refusal = new TypeError('guardMiddleware: session must come from redact on this guard');

describe('createSessions', () => {
  it('makes a frozen session whose only field counts the tokens its state holds', () => {
    const { session, state } = createSessions().create();

    expect(Object.isFrozen(session)).toBe(true);
    expect(Object.keys(session)).toEqual(['tokens']);
    expect(session.tokens).toBe(0);

    tokenFor(state.tokens, key, 'email', 'jane@acme.com');
    tokenFor(state.tokens, key, 'email', 'jane@acme.com');
    tokenFor(state.tokens, key, 'phone', '+1 415 555 2671', '[PHONE]');
    // One value under two labels has two tokens, and it counts tokens.
    tokenFor(state.tokens, key, 'contact', 'jane@acme.com');

    expect(session.tokens).toBe(3);
    expect(() => {
      (session as { tokens: number }).tokens = 0;
    }).toThrow(TypeError);
  });

  it('starts each session with a token map and markers of its own', () => {
    const sessions = createSessions();
    const a = sessions.create();
    const b = sessions.create();

    tokenFor(a.state.tokens, key, 'email', 'jane@acme.com');
    a.state.markers.add('ab');

    expect(b.session.tokens).toBe(0);
    expect(b.state.markers.size).toBe(0);
    expect(b.state.tokens).not.toBe(a.state.tokens);
  });
});

describe('stateOf', () => {
  it('gives the state a session was made with', () => {
    const sessions = createSessions();
    const { session, state } = sessions.create();

    expect(sessions.stateOf(session)).toBe(state);
  });

  it('refuses a session from another guard, and any other value', () => {
    const sessions = createSessions();
    const { session: foreign } = createSessions().create();
    const lookalike = Object.freeze({ tokens: 0 });

    for (const value of [foreign, lookalike, {}, 'session', 42, null, undefined]) {
      expect(() => sessions.stateOf(value)).toThrow(refusal);
    }
  });
});
