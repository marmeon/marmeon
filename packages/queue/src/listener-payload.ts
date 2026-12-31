import type { StandardIssue, StandardSchemaV1 } from '@marmeon/core';
import { sameValue, trialRead } from '@marmeon/core/internal';

/** The keys from the payload down to one of its values; empty for the whole payload. */
type Path = readonly string[];

/** The places taken from the event, as a tree of keys: `true` takes all that the checked payload names there. */
type Taken = Map<string, Taken | true>;

export const isObjectJson = (json: unknown): json is Record<string, unknown> =>
  typeof json === 'object' && json !== null && !Array.isArray(json);

/** Throws for what has no JSON form. */
export const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

/**
 * The event's own values, from before the schema, of what `checked` names and nothing else: a record's undescribed fields
 * never reach the job. Throws where there is no such value.
 */
function valuesBefore(given: unknown, checked: unknown): unknown {
  // A default the schema made is kept as made.
  if (given === undefined) return checked;

  if (Array.isArray(given)) {
    const counterparts = Array.isArray(checked) && checked.length === given.length ? checked : undefined;

    return given.map((member, index) => valuesBefore(member, counterparts?.[index]));
  }

  if (given === null || (typeof given !== 'object' && typeof given !== 'function')) return given;

  // By property access: an event shows its values through getters.
  if (isObjectJson(checked)) {
    return Object.fromEntries(
      Object.keys(checked).map((key) => [key, valuesBefore((given as Record<string, unknown>)[key], checked[key])]),
    );
  }

  // Only an object whose `toJSON()` gives a primitive (a `Date`, a `URL`, a `Temporal` value) has an input form: anything else
  // could carry what the payload does not name. A buffer is refused before `toJSON()` copies its bytes.
  const { toJSON } = given as { toJSON?: unknown };

  if (typeof toJSON === 'function' && !ArrayBuffer.isView(given)) {
    const json: unknown = toJSON.call(given);

    if (json === null || typeof json !== 'object') return json;
  }

  throw new TypeError('The event has no input form at this place.');
}

/** Where an issue is in the checked payload; `undefined` for a field the payload does not have. */
function issuePlace({ path }: StandardIssue, checked: unknown): Path | undefined {
  const place: string[] = [];
  let node = checked;

  for (const segment of path ?? []) {
    // Deeper than the payload goes: the value the path went into.
    if (typeof node !== 'object' || node === null) break;
    const key = String(typeof segment === 'object' ? segment.key : segment);

    if (!Object.prototype.propertyIsEnumerable.call(node, key)) return undefined;
    place.push(key);
    node = (node as Record<string, unknown>)[key];
  }

  return place;
}

/** Where what the schema read differs from the checked payload, as places of the payload. */
function differences(checked: unknown, read: unknown, place: Path = []): Path[] {
  if (sameValue(checked, read)) return [];
  const byMember =
    (Array.isArray(checked) && Array.isArray(read) && checked.length === read.length) ||
    (isObjectJson(checked) && isObjectJson(read));

  if (!byMember) return [place];
  const members = checked as Record<string, unknown>;
  const others = read as Record<string, unknown>;

  return Object.keys(members).flatMap((key) =>
    Object.hasOwn(others, key) ? differences(members[key], others[key], [...place, key]) : [[...place, key]],
  );
}

/** Adds a place; `false` where it, or one above it, is taken already. */
function take(tree: Taken, [key, ...rest]: Path): boolean {
  const below = tree.get(key!);

  if (below === true) return false;

  if (rest.length === 0) {
    tree.set(key!, true);

    return true;
  }

  const next: Taken = below ?? new Map();

  tree.set(key!, next);

  return take(next, rest);
}

/** The checked payload with the event's values at the taken places, each container copied and each property read once. */
function withTaken(taken: Taken | true, given: unknown, checked: unknown): unknown {
  // An index into the event's list means nothing where the schema filtered or cut the list: then the list is the place.
  if (taken === true || (Array.isArray(checked) && !(Array.isArray(given) && given.length === checked.length))) {
    return valuesBefore(given, checked);
  }

  // Own keys, `__proto__` included, stay own keys in both copies.
  const copy = (Array.isArray(checked) ? [...checked] : { ...(checked as object) }) as Record<string, unknown>;

  for (const [key, below] of taken) {
    copy[key] = withTaken(below, (given as Record<string, unknown> | undefined)?.[key], copy[key]);
  }

  return copy;
}

/**
 * What the job keeps of the checked payload, itself JSON. The checked payload where the schema reads it back with the same
 * JSON; else with the event's values of the named fields that the schema rejects or changes (all of a record's where it
 * rejects the record), where it then reads that back; else the checked payload.
 */
export async function storedPayload(schema: StandardSchemaV1, event: object, checked: unknown): Promise<unknown> {
  // A payload that is no object has no fields to take from the event, and the event's own `toJSON()` is not what the schema read.
  const fromEvent = isObjectJson(checked);
  // Under the key '', so that the whole payload is a place like any other.
  const taken: Taken = new Map();
  let candidate = checked;

  try {
    // After ten rounds the whole payload is the place, for a schema that names only a few places at a time.
    for (let round = 0; ; round++) {
      const read = await trialRead(schema, candidate);

      if (!read) break;
      let places: Path[];

      if (read.issues) {
        places = read.issues.map((issue) => issuePlace(issue, checked)).filter((place) => place !== undefined);
      } else {
        let json: unknown;

        try {
          json = asJson(read.value);
        } catch {
          // No JSON form: not the same, so the whole payload differs.
        }

        if (sameValue(checked, json)) return candidate;
        places = differences(checked, json);
      }

      if (!fromEvent) break;
      let more = false;

      for (const place of round === 10 ? [[]] : places) more = take(taken, ['', ...place]) || more;
      if (!more) break;
      candidate = asJson(withTaken(taken.get('')!, event, checked));
    }
  } catch {
    // No input form, or a getter that threw. The error is dropped, as its text may quote data: the checked payload is still there.
  }

  return checked;
}
