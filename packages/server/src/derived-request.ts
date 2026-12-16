/**
 * A `Request` made from another one follows the other's `signal` only weakly: once the derived request is collected, an abort of
 * the source no longer reaches what the app listens with. Each derived request is therefore kept for as long as its source lives.
 */
const DERIVED = new WeakMap<Request, Request>();

/** Returns `derived`, and keeps it alive with `source`, whose `signal` it follows. */
export function derivedFrom(source: Request, derived: Request): Request {
  DERIVED.set(source, derived);

  return derived;
}
