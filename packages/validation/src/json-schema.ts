import type { JsonSchema, JsonValue } from '@marmeon/core';

/** Which side of a rule a JSON Schema describes: what it takes, or what a valid value becomes. */
export type JsonSchemaSide = 'input' | 'output';

/** The keyword that names the parts of a rule a schema leaves out. See `docs/validation.md#json-schema`. */
export const CHECKS_KEYWORD = 'x-marmeon-checks';

/** The `$schema` of each dialect a rule writes. */
export const DIALECTS: Readonly<Record<string, string>> = {
  'draft-2020-12': 'https://json-schema.org/draft/2020-12/schema',
  'draft-07': 'http://json-schema.org/draft-07/schema#',
};

type Keywords = Record<string, JsonValue>;

/** Bounds where the stricter of two wins: `min(3).min(5)` is `minLength: 5`. */
const LOWER = new Set(['minLength', 'minimum', 'minItems']);
const UPPER = new Set(['maxLength', 'maximum', 'maxItems']);

/**
 * A rule's JSON Schema while its base and steps describe themselves, in their order. A step that checks what the schema cannot say
 * names itself (`leaves`); a step that cleans the text before the checks (`trim()`) is named only when a check follows it, since the
 * check then judges the cleaned text, not the one sent.
 */
export class SchemaDraft {
  readonly side: JsonSchemaSide;
  /** The value may be missing from an object (input), or absent from it (output). */
  missing = false;
  #keywords: Keywords;
  readonly #checks: string[] = [];
  readonly #cleaned: string[] = [];

  constructor(side: JsonSchemaSide, keywords: Keywords = {}) {
    this.side = side;
    this.#keywords = { ...keywords };
  }

  /**
   * A draft that starts from a finished schema: its marks become the draft's, so a later step adds to them. `cleaned` are the
   * cleaning steps of the rules it wraps that no check followed yet: a check after the wrapper judges the cleaned text too.
   */
  static from(side: JsonSchemaSide, schema: JsonSchema, cleaned: readonly string[] = []): SchemaDraft {
    const { [CHECKS_KEYWORD]: checks, ...keywords } = schema;
    const draft = new SchemaDraft(side, keywords);

    if (Array.isArray(checks)) for (const check of checks) if (typeof check === 'string') draft.#mark(check);
    for (const step of cleaned) draft.cleans(step);

    return draft;
  }

  /** The cleaning steps no check has followed yet (input only). */
  get cleaned(): readonly string[] {
    return [...this.#cleaned];
  }

  /** Adds keywords the value must meet. A keyword already there with another value goes into `allOf`. */
  constrain(keywords: Keywords): this {
    this.#flush();

    for (const [key, value] of Object.entries(keywords)) {
      const current = Object.hasOwn(this.#keywords, key) ? this.#keywords[key] : undefined;

      if (current === undefined || key === 'type') this.#set(key, value);
      else if (LOWER.has(key) && typeof current === 'number' && typeof value === 'number')
        this.#set(key, Math.max(current, value));
      else if (UPPER.has(key) && typeof current === 'number' && typeof value === 'number')
        this.#set(key, Math.min(current, value));
      else if (!sameJson(current, value)) {
        const all = Object.hasOwn(this.#keywords, 'allOf') ? (this.#keywords.allOf as JsonValue[]) : [];

        if (!all.some((item) => sameJson(item, entry(key, value)))) this.#set('allOf', [...all, entry(key, value)]);
      }
    }

    return this;
  }

  /** A check the schema cannot say: a value the schema allows may still be refused. */
  leaves(check: string): this {
    this.#flush();
    this.#mark(check);

    return this;
  }

  /**
   * Cleans the text before the checks after it (`trim()`): on the input named once a check follows. On the output a check before it
   * no longer holds (`min(3).trim()` gives `''`): its keywords go, but the type, and the step is named.
   */
  cleans(step: string): this {
    if (this.side === 'input') {
      if (!this.#cleaned.includes(step)) this.#cleaned.push(step);
    } else if (Object.keys(this.#keywords).some((key) => key !== 'type')) {
      this.#keywords = Object.hasOwn(this.#keywords, 'type') ? { type: this.#keywords.type! } : {};
      this.#mark(step);
    }

    return this;
  }

  /** Turns the value into something else (`transform()`): the output can be anything from here on. */
  converts(step: string): this {
    if (this.side === 'output') {
      this.#keywords = {};
      this.#checks.length = 0;
      this.#mark(step);
    }

    return this;
  }

  /** The schema: its keywords, and the parts of the rule it leaves out under {@link CHECKS_KEYWORD}. */
  schema(): JsonSchema {
    return this.#checks.length === 0 ? { ...this.#keywords } : { ...this.#keywords, [CHECKS_KEYWORD]: [...this.#checks] };
  }

  #flush(): void {
    for (const step of this.#cleaned.splice(0)) this.#mark(step);
  }

  #mark(check: string): void {
    if (!this.#checks.includes(check)) this.#checks.push(check);
  }

  #set(key: string, value: JsonValue): void {
    // A defined property, never an assignment: a key named `__proto__` stays a key.
    Object.defineProperty(this.#keywords, key, { value, enumerable: true, writable: true, configurable: true });
  }
}

/** `{ [key]: value }` as an own property, whatever `key` is. */
function entry(key: string, value: JsonValue): JsonSchema {
  return Object.fromEntries([[key, value]]) as JsonSchema;
}

/** Whether two JSON values are the same (key order counts: both come from the same code). */
export function sameJson(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** `schemas` without repeats: one is that one, none is a schema no value meets, several are `anyOf`. */
export function anyOf(schemas: readonly JsonSchema[]): JsonSchema {
  const distinct = schemas.filter((schema, index) => schemas.findIndex((other) => sameJson(other, schema)) === index);

  if (distinct.length === 0) return { not: {} };

  return distinct.length === 1 ? distinct[0]! : { anyOf: distinct };
}

/** `schema`, and `null` besides. */
export function withNull(schema: JsonSchema): JsonSchema {
  const keys = Object.keys(schema).filter((key) => key !== CHECKS_KEYWORD);

  if (keys.length === 0) return schema; // `{}` takes null already
  if (keys.length === 1 && keys[0] === 'not' && sameJson(schema.not, {})) return { type: 'null' };
  if (Array.isArray(schema.enum)) return schema.enum.includes(null) ? schema : { ...schema, enum: [...schema.enum, null] };
  if (Object.hasOwn(schema, 'const')) {
    const { const: value, ...rest } = schema;

    return value === null ? schema : { ...rest, enum: [value!, null] };
  }

  if (!keys.some((key) => COMBINING.has(key))) {
    if (typeof schema.type === 'string') return schema.type === 'null' ? schema : { ...schema, type: [schema.type, 'null'] };
    if (Array.isArray(schema.type)) return schema.type.includes('null') ? schema : { ...schema, type: [...schema.type, 'null'] };
  }

  return { anyOf: [schema, { type: 'null' }] };
}

/** Keywords whose meaning `type: [T, 'null']` would change: they hold for null too. */
const COMBINING = new Set(['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'enum', 'const']);

/** Whether `value` is plain JSON: objects of `Object.prototype` (or none), arrays, finite numbers, no cycle, no `undefined`. */
export function isJsonValue(value: unknown, seen: Set<object> = new Set()): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) return false;

      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index) || !isJsonValue(value[index], seen)) return false;
      }

      return true;
    }

    const prototype = Object.getPrototypeOf(value);

    if (prototype !== Object.prototype && prototype !== null) return false;
    if (Object.getOwnPropertySymbols(value).length > 0) return false;

    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
      if (!descriptor.enumerable || !('value' in descriptor) || !isJsonValue(descriptor.value, seen)) return false;
    }

    return true;
  } finally {
    seen.delete(value);
  }
}
