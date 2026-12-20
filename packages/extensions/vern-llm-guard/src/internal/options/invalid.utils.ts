/** A caller's mistake: in the options when the guard is built, or in what a method is given. */
export function invalid(message: string): never {
  throw new TypeError(`guardMiddleware: ${message}`);
}
