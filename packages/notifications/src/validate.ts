import type { StandardIssue as Issue, StandardSchemaV1 } from '@marmeon/core';
import { thrownName } from '@marmeon/core/internal';
import type { NotificationClass } from './notification.ts';

/**
 * The fields of issues as one line, without the values their text quotes — for data that is encrypted in the queue.
 * A key of a record is data too: only what looks like a declared field name stays.
 */
export function describeFields(issues: readonly Issue[]): string {
  const segment = (key: unknown) =>
    typeof key === 'number' ? String(key) : /^[A-Za-z_$][\w$]{0,31}$/.test(String(key)) ? String(key) : '*';
  const paths = [
    ...new Set(
      issues.map(
        (issue) => (issue.path ?? []).map((part) => segment(typeof part === 'object' ? part.key : part)).join('.') || '(root)',
      ),
    ),
  ];

  return paths.join(', ');
}

/** A notification's data does not match its schema (when it is sent, or — after a deploy — when it is delivered). */
export class NotificationDataError extends Error {
  override name = 'NotificationDataError';
  declare readonly issues: readonly Issue[];

  constructor(message: string, issues: readonly Issue[] = []) {
    super(message);
    // Not enumerable: `describeError` writes an error's own properties into `failed_jobs`, and an issue carries the value it rejected.
    Object.defineProperty(this, 'issues', { value: issues, enumerable: false });
  }
}

/** Validates against a schema — its output, or a {@link NotificationDataError} saying `what`. */
export async function validate(schema: StandardSchemaV1, value: unknown, what: string): Promise<unknown> {
  let refused: NotificationDataError;

  // The answer is read inside too: a getter or a path key of it can throw with the data in its text.
  try {
    const result = await schema['~standard'].validate(value);
    const { issues } = result;

    // Awaited in here: a promise or a `then` that the answer carries would else reject after the guard, with its own text.
    if (!issues) return await (result as { value: unknown }).value;
    // The data is encrypted in the queue: the message names the fields, the issues (with the values) stay on `.issues`.
    refused = new NotificationDataError(`${what} (fields: ${describeFields(issues)}).`, issues);
  } catch (error) {
    // No `cause`: what the schema threw may quote the data.
    refused = new NotificationDataError(`${what} (the schema threw: ${thrownName(error)}).`);
  }

  throw refused;
}

/** The value as JSON makes it (what the queue keeps) — or an error saying why it cannot be. */
export function toJson(value: unknown, what: string): unknown {
  let json: string | undefined;

  try {
    json = JSON.stringify(value);
  } catch (error) {
    // Neither its text nor a `cause`: what a `toJSON()` or a getter threw may quote the data.
    throw new NotificationDataError(`${what} cannot be stored as JSON (${thrownName(error)}).`);
  }

  if (json === undefined) throw new NotificationDataError(`${what} cannot be stored as JSON (it is ${typeof value}).`);

  return JSON.parse(json);
}

/**
 * What the queue keeps of a notification's data, always JSON its schema reads. In this order: the checked value where the schema
 * reads it back as the same value; else the data as sent where its JSON holds all of it; else the checked value's JSON where the
 * schema reads that back with the same JSON. `label` names the notification in errors.
 */
export async function storedData(schema: StandardSchemaV1, data: unknown, label: string): Promise<unknown> {
  let sent: unknown;
  let plain = false;
  let unstorable: unknown;

  // Before the schema runs, which may change its input in place. The error waits: data that is not JSON can still have a checked form that is.
  try {
    sent = toJson(data, `The data of ${label}`);
    plain = sameValue(data, sent);
  } catch (error) {
    unstorable = error;
  }

  const value = await validate(schema, data, `${label} cannot be sent: its static schema rejects the data`);
  const read = await readBack(schema, value);

  if (read?.asValue) return read.json;

  if (plain) {
    await validate(
      schema,
      structuredClone(sent),
      `${label} cannot be sent: its static schema rejects the data as the queue keeps it, in JSON`,
    );

    return sent;
  }

  if (read?.asJson) return read.json;
  if (unstorable) throw unstorable;

  throw new NotificationDataError(
    `${label} cannot be sent: the data is not plain JSON, and its static schema does not read it back the same from JSON. Send plain objects, arrays, strings, finite numbers, booleans and null, and make values such as a time or a random ID before the send.`,
  );
}

/** The JSON of a checked value and how the schema reads it back: as that value, or at least with the same JSON. */
async function readBack(
  schema: StandardSchemaV1,
  value: unknown,
): Promise<{ readonly json: unknown; readonly asValue: boolean; readonly asJson: boolean } | undefined> {
  try {
    const json = toJson(value, 'The checked data');
    const result = await schema['~standard'].validate(structuredClone(json));

    if (result.issues) return undefined;
    // Awaited in here, so that a rejecting one is dropped with the trial and not left unhandled.
    const read: unknown = await result.value;
    const asValue = sameValue(value, read);

    return { json, asValue, asJson: asValue || sameValue(json, toJson(read, 'The data read back')) };
  } catch {
    // Only a trial: no JSON form, or a schema that throws on its own output, means "not the same". The error is dropped, as its text may quote values.
    return undefined;
  }
}

/**
 * Whether two values are provably the same: primitives, `Date`s, `URL`s, `Temporal` values, arrays and plain objects without
 * anything JSON or this comparison would not see. `isDeepStrictEqual` does not do here: it cannot see private fields, so two instances that differ only there are equal to it.
 */
function sameValue(a: unknown, b: unknown): boolean {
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

/** The read a delivery does: the stored data through the notification's `static schema`, a fresh value each call. */
export function readData(notification: NotificationClass, stored: unknown): Promise<unknown> {
  return validate(notification.schema, structuredClone(stored), `${notification.name} (${notification.notification})`);
}
