/** The highest array index: a key every object keeps in a dictionary. */
const LAST_INDEX = '4294967294';

/**
 * `Object.fromEntries()` for keys from outside: the same object, without the room V8 reserves for the indexes below a numeric key
 * (about 12 KB for one key `1000`).
 */
export function objectFromEntries(entries: Iterable<readonly [unknown, unknown]>): Record<string, unknown> {
  // Read once: a map's own iterator may count or end.
  const list = Array.isArray(entries) ? (entries as (readonly [unknown, unknown])[]) : [...entries];

  // Every key, not only the first: a caller's list need not be in the order of `Object.entries()`.
  if (!list.some((entry) => mayBeIndex(entry[0]))) return Object.fromEntries(list) as Record<string, unknown>;

  // The placeholder goes in first, so the object keeps its indexes in a dictionary. `router/form-data.ts` holds the same trick:
  // the browser loads that file, and it may import nothing.
  const placeholder = {};
  const object = Object.fromEntries([[LAST_INDEX, placeholder], ...list]) as Record<string, unknown>;

  if (object[LAST_INDEX] === placeholder) delete object[LAST_INDEX];

  return object;
}

/** A key that is no text may become an index too. */
function mayBeIndex(key: unknown): boolean {
  if (typeof key !== 'string') return typeof key !== 'symbol';
  const code = key.charCodeAt(0);

  return code >= 48 && code <= 57;
}
