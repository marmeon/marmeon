import { withCode } from '@marmeon/core/internal';

/** The range of a counter: its stored value and every result stay within ±this. */
export const COUNT_LIMIT = Number.MAX_SAFE_INTEGER;

const KEY_SHOWN = 200;

function named(key: string): string {
  return JSON.stringify(key.length > KEY_SHOWN ? `${key.slice(0, KEY_SHOWN)}…` : key);
}

/** What a value of this kind is called in a message — never its content. */
function describe(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'symbol') return 'a symbol';
  return 'an object whose toJSON() returned nothing';
}

/**
 * The JSON text a store keeps for `value`. A value without a JSON form (a function, a symbol, a `BigInt`, an object that refers
 * to itself, a `toJSON()` that throws or returns nothing) is refused here, before any store does I/O, so nothing is written.
 */
export function encodeValue(value: unknown, key: string): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(
      withCode('S11', `The cache cannot store the value for ${named(key)}: JSON.stringify() fails on it (a BigInt, a cycle, or a toJSON() or getter that throws). Cache values must survive JSON.stringify(). See docs/cache.md#values.`),
      { cause: error },
    );
  }
  if (text === undefined) {
    throw new TypeError(withCode('S11', `The cache cannot store the value for ${named(key)}: it is ${describe(value)}, which has no JSON form. See docs/cache.md#values.`));
  }
  return text;
}

/** The value a stored JSON text holds. */
export function decodeValue(text: string): unknown {
  return JSON.parse(text);
}

/** `add()` of `undefined` has no meaning: a "write if free" without a value. */
export function refuseUndefined(key: string): never {
  throw new TypeError(withCode('S11', `cache.add() needs a value for ${named(key)}, got undefined. To remove a key, use forget(). See docs/cache.md#values.`));
}

/** `increment()` would take the count of `key` past ±{@link COUNT_LIMIT}: refused. */
export function countRefused(key: string, by: number): RangeError {
  return new RangeError(withCode('S11', `cache.increment() of ${named(key)} by ${by} would take the count past ±${COUNT_LIMIT} (Number.MAX_SAFE_INTEGER): refused. See docs/cache.md#counters.`));
}
