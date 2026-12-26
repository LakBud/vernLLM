/**
 * The version a call was admitted at. Redis can run its check long after the call was admitted, for
 * example once a lost connection is back, and the circuit may have opened in between. So the reply's
 * version is lowered to the newest one the call is known to follow: `heard`, which this process knew
 * of or caused before the call, or Redis's time when the check was sent. That time is the reply's,
 * less how long the reply took, so no process's clock is compared with Redis's.
 */
export function admittedVersion(
  reply: { version: number; serverNow: number },
  heard: number,
  waitedMs: number,
): number {
  return Math.min(reply.version, Math.max(heard, Math.floor(reply.serverNow - waitedMs)));
}
