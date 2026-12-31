import type { StandardResult, StandardSchemaV1 } from './config/standard-schema.ts';

/**
 * Reads a copy of `json` through the schema: its result (`value` or `issues`), or `undefined` when it throws or its value is a
 * promise that rejects.
 */
export async function trialRead(schema: StandardSchemaV1, json: unknown): Promise<StandardResult<unknown> | undefined> {
  try {
    const result = await schema['~standard'].validate(structuredClone(json));

    if (result.issues) return result;

    // Awaited in here, so that a rejecting one is dropped with the trial and not left unhandled.
    return { value: await result.value };
  } catch {
    // Only a trial: the error is dropped, as its text may quote values.
    return undefined;
  }
}

/**
 * Whether two values are provably the same: primitives, `Date`s, `URL`s, `Temporal` values, arrays and plain objects without
 * anything JSON or this comparison would not see. `isDeepStrictEqual` does not do here: it cannot see private fields, so two instances that differ only there are equal to it.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isBareDate(a) && isBareDate(b)) return a.getTime() === b.getTime();
  const text = textOf(a);

  if (text !== undefined) return text === textOf(b) && Object.getPrototypeOf(a) === Object.getPrototypeOf(b);

  if (isBareArray(a) && isBareArray(b)) {
    return a.length === b.length && a.every((member, index) => sameValue(member, b[index]));
  }

  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);

    return [...keys].every((key) => sameValue(ownValue(a, key), ownValue(b, key)));
  }

  return false;
}

/** A `Date` of no subclass, with no properties of its own. */
function isBareDate(value: unknown): value is Date {
  return value instanceof Date && Object.getPrototypeOf(value) === Date.prototype && Reflect.ownKeys(value).length === 0;
}

/** All that a value says, as text: a `URL` or a `Temporal` value, of no subclass and with no properties of its own. */
function textOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Reflect.ownKeys(value).length > 0) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  // A runtime may lack the global.
  const temporal: object = (globalThis as { Temporal?: object }).Temporal ?? {};
  const known =
    prototype === URL.prototype ||
    Object.getOwnPropertyNames(temporal).some(
      (name) => prototype === (temporal as Record<string, { prototype?: unknown }>)[name]?.prototype,
    );

  if (!known) return undefined;

  // The text of a duration carries small units over: 90000 milliseconds read as 90 seconds.
  if ('Duration' in temporal && value instanceof Temporal.Duration) return durationUnits.map((unit) => value[unit]).join();

  return String(value);
}

const durationUnits = [
  'years',
  'months',
  'weeks',
  'days',
  'hours',
  'minutes',
  'seconds',
  'milliseconds',
  'microseconds',
  'nanoseconds',
] as const;

/** An array of no subclass, without holes and with nothing but its members. */
function isBareArray(value: unknown): value is unknown[] {
  return (
    Array.isArray(value) &&
    Object.getPrototypeOf(value) === Array.prototype &&
    // Its members and `length`.
    Reflect.ownKeys(value).length === value.length + 1 &&
    Array.from({ length: value.length }, (_, index) => index).every((index) => isDataProperty(value, index))
  );
}

/** A plain object whose properties are all enumerable values under string keys. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);

  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).every((key) => typeof key === 'string' && isDataProperty(value, key))
  );
}

function isDataProperty(object: object, key: PropertyKey): boolean {
  const property = Object.getOwnPropertyDescriptor(object, key);

  return property !== undefined && property.enumerable === true && 'value' in property;
}

function ownValue(object: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}
