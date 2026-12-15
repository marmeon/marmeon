/** A JSON value as the protocol carries it: what a handler returns and a schema holds. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
/** An object of JSON values. */
export type JsonObject = { readonly [key: string]: JsonValue };
/** A JSON Schema, advertised exactly as given (2020-12 unless it names a `$schema`); the server never evaluates it. */
export type JsonSchema = JsonObject;

/**
 * Whether `value` is a JSON value the protocol can carry: plain objects and arrays, finite numbers, no cycle, nesting up to `maxDepth`.
 * An own property whose value is `undefined` is refused, unless `absentUndefined` counts it as absent, as `JSON.stringify` does.
 */
export function isJson(value: unknown, maxDepth = 64, absentUndefined = false): value is JsonValue {
  return check(value, maxDepth, new Set(), absentUndefined);
}

function check(value: unknown, depthLeft: number, ancestors: Set<object>, absentUndefined: boolean): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || depthLeft < 1 || ancestors.has(value)) return false;

  ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) return false;

      const elements = Object.getOwnPropertyDescriptors(value);

      for (let index = 0; index < value.length; index++) {
        const element = elements[index];

        if (element === undefined || !('value' in element) || !check(element.value, depthLeft - 1, ancestors, absentUndefined))
          return false;
      }

      return Reflect.ownKeys(value).length === value.length + 1;
    }

    const prototype = Object.getPrototypeOf(value);

    if (prototype !== Object.prototype && prototype !== null) return false;

    const descriptors = Object.getOwnPropertyDescriptors(value);

    for (const key of Reflect.ownKeys(descriptors)) {
      const descriptor = descriptors[key as string]!;

      if (typeof key === 'symbol' || !('value' in descriptor)) return false;
      if (absentUndefined && descriptor.value === undefined) continue;
      if (!check(descriptor.value, depthLeft - 1, ancestors, absentUndefined)) return false;
    }

    return true;
  } finally {
    ancestors.delete(value);
  }
}

/** The length of `value` as JSON text, in characters. */
export function jsonCharacters(value: JsonValue): number {
  return JSON.stringify(value).length;
}

/**
 * Compile-time check that a handler's result is JSON: `T` itself when it is, else a type that nothing satisfies. It lets an
 * `interface` through, which `JsonValue`'s index signature would refuse, and stops a `Date`, a function or a `bigint`.
 */
export type JsonCompatible<T> = T extends string | number | boolean | null
  ? T
  : T extends (...parameters: never[]) => unknown
    ? never
    : T extends readonly (infer E)[]
      ? readonly JsonCompatible<E>[]
      : T extends object
        ? { readonly [K in keyof T]: JsonCompatible<T[K]> }
        : never;
