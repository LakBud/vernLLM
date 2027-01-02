import type { CallContext, WireCallRequest } from 'vern-llm';

/** What `router.preview()` needs to decide as a call would. */
export interface PreviewInput {
  /**
   * The request to route. Its `model` is what the call would send the primary: the call's own
   * `model`, or else the primary's. Every other target is priced and scored with the model `health`
   * reports for it, and with this one when it reports none.
   */
  request: Readonly<WireCallRequest>;
  /** The call's `context`, for routes that match on it. */
  context?: CallContext;
  /** Whether the call would stream. Default `false`. */
  streaming?: boolean;
  /** The call's `deadlineMs`, counted from now. */
  deadlineMs?: number;
  /** Force a route by name, like `routerRouteKey`. */
  route?: string;
  /** The call's own `targets`: the answer is then `pinned`. */
  targets?: readonly string[];
}
