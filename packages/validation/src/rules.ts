import type { InferInput, InferOutput, JsonValue } from '@marmeon/core';
import * as engine from './engine.ts';
import type { RuleMessage } from './engine.ts';
import type { ValidationContext } from '@marmeon/router';
import { anyOf, SchemaDraft, type JsonSchemaSide } from './json-schema.ts';
import {
  ArrayRule,
  definition,
  describeRule,
  holding,
  NumberRule,
  objectRule,
  Rule,
  StringRule,
  ZONE_FIELD,
  type ObjectRule,
  type Shape,
} from './rule.ts';

/** A number option of `r.in()` as a form or a URL sends it: `25` → `'25'`. */
type Spelled<T> = T extends number ? `${T}` : never;

/** What `r.boolean()` takes: true/false, and what forms and URLs say for them. */
export type BooleanInput = boolean | 0 | 1 | '0' | '1' | 'true' | 'false' | 'on' | 'off' | 'yes' | 'no';

/** What `r.accepted()` takes — what a checkbox may send (a form's state starts at `false`); only a yes passes. */
export type AcceptedInput = BooleanInput;

type InputOf<R> = R extends Rule<any, any> ? InferInput<R> : never;
type OutputOf<R> = R extends Rule<any, any> ? InferOutput<R> : never;

/**
 * `S` when every field can be read from a URL — the message the compiler shows otherwise: a query is parsed field by field,
 * an invalid field falls back to its default, and a URL never answers 422.
 */
export type CheckQueryFields<S extends Shape> = {
  [K in keyof S]: undefined extends InputOf<S[K]>
    ? [Extract<Exclude<InputOf<S[K]>, undefined>, string | readonly string[]>] extends [never]
      ? `Query field '${K & string}' is read from the URL as text — give it a rule that takes a string: r.string(), r.integer(), r.boolean(), r.in([…]), r.array(…)`
      : S[K]
    : `Query field '${K & string}' needs .default(…) — a query is parsed field by field and never answers 422; .optional() leaves it undefined`;
};

/**
 * The zone of `r.localDateTime()`: a name (`'Europe/Berlin'`, checked when the rule is defined), `{ field }` — the zone another
 * field of the object holds (the object reads it once that field is valid) — or a function of the request's context, for a zone
 * the request knows (the signed-in user's).
 */
export type LocalDateTimeZone =
  | string
  | { readonly field: string }
  | ((request: ValidationContext | undefined) => string | undefined);

/**
 * `r.localDateTime()`'s JSON Schema: it takes the shape of a `datetime-local` field (whether the day exists, and the zone, are the
 * rule's) and gives back the instant.
 */
function localDateTimeSchema(side: JsonSchemaSide): SchemaDraft {
  return side === 'input'
    ? new SchemaDraft(side, { type: 'string', pattern: engine.LOCAL_DATE_TIME_PATTERN }).leaves('localDateTime')
    : new SchemaDraft(side, { type: 'string', format: 'date-time' });
}

function localDateTime(zone: LocalDateTimeZone): Rule<string, string> {
  if (typeof zone === 'string') {
    if (!engine.isTimeZone(zone))
      throw new RangeError(`r.localDateTime() needs a time zone like 'Europe/Berlin', got ${JSON.stringify(zone)}.`);

    return new Rule(definition(() => engine.localDateTimeEngine(zone), localDateTimeSchema));
  }

  if (typeof zone === 'function') {
    return new Rule(
      definition(
        (context) => {
          const name = zone(context.request);

          engine.takeRejection(name);

          return engine.localDateTimeEngine(name);
        },
        localDateTimeSchema,
        { contextual: true },
      ),
    );
  }

  const { field } = zone;

  if (typeof field !== 'string' || field === '')
    throw new TypeError('r.localDateTime({ field }) needs the name of the field that holds the zone.');

  return new Rule(
    definition(
      (context) => {
        if (context.zoneSibling !== true) {
          throw new TypeError(
            `r.localDateTime({ field: '${field}' }) reads the zone of another field — put it directly in an r.object({ … }) next to that field.`,
          );
        }

        return engine.pendingLocalDateTimeEngine();
      },
      localDateTimeSchema,
      // Built per object (it asks for the flag), never once for all.
      { contextual: true, meta: { [ZONE_FIELD]: { zone: field } } },
    ),
  );
}

const numberEngine = () => engine.typed('number', (value) => engine.toNumber(value) !== undefined, engine.toNumber);

/** A base whose JSON Schema is the same on both sides. */
const fixed =
  (keywords: ConstructorParameters<typeof SchemaDraft>[1]) =>
  (side: JsonSchemaSide): SchemaDraft =>
    new SchemaDraft(side, keywords);

function numberRule(): NumberRule {
  // The spelling a form sends (`'42'`) is the rule's too: the schema says what JSON sends.
  return new NumberRule(definition(numberEngine, fixed({ type: 'number' })));
}

function stringRule(): StringRule {
  // `''` is a string: a modifier keeps it — the formats (email(), url() …) say otherwise.
  return new StringRule(definition(engine.stringEngine, fixed({ type: 'string' }), { keepsEmpty: true }));
}

function choice<const T extends readonly (string | number)[]>(
  values: T,
  key: 'in',
): Rule<T[number], T[number] | Spelled<T[number]>> {
  if (values.length === 0) throw new RangeError('r.in() needs at least one value.');
  const spelled = new Map<unknown, T[number]>();

  for (const value of values) {
    spelled.set(value, value);
    if (typeof value === 'number') spelled.set(String(value), value);
  }

  // What JSON can carry, once each (a number spelled as a string is the rule's too); none left is a schema no value meets.
  const options = [...new Set(values)].filter((value) => typeof value === 'string' || Number.isFinite(value));
  const keywords: Record<string, JsonValue> =
    options.length === 1 ? { const: options[0]! } : options.length === 0 ? { not: {} } : { enum: options };

  // `''` is a value only where it is one of the options; else it is a form's empty field — missing (a `<select>`'s placeholder).
  return new Rule(
    definition(
      () =>
        engine.typed(
          key,
          (value) => spelled.has(value),
          (value) => spelled.get(value),
        ),
      fixed(keywords),
      { keepsEmpty: spelled.has('') },
    ),
  );
}

/** A list's JSON Schema: its items each meet `item`'s. */
function listSchema(item: Rule<any, any>): (side: JsonSchemaSide) => SchemaDraft {
  return (side) => new SchemaDraft(side, { type: 'array', items: describeRule(item, side).schema() });
}

/**
 * The rules, typed: each builds a Standard Schema object that `defineRequest`, a job's `static schema` and `parseQuery` take.
 * Messages come in the request's language (`marmeon.validation.*`; English without @marmeon/i18n), the first problem of a field
 * only. See `docs/validation.md#available-rules`.
 */
export const rules = {
  /** A string (`''` too, also with `.optional()`/`.nullable()`/`.default()` — `.required()` asks for some text). */
  string: stringRule,

  /** A number — or a string that spells one (`'42'`, what a form or a URL sends): becomes a number. */
  number: numberRule,

  /** A whole number — or a string that spells one. */
  integer: (): NumberRule => numberRule().integer(),

  /** true or false — and `1`/`0`, `'on'`/`'off'`, `'yes'`/`'no'`, `'true'`/`'false'` (forms, URLs). */
  boolean: (): Rule<boolean, BooleanInput> =>
    new Rule(
      definition(
        () => engine.typed('boolean', (value) => engine.toBoolean(value) !== undefined, engine.toBoolean),
        fixed({ type: 'boolean' }),
      ),
    ),

  /** Accepted — a ticked checkbox (`on`), `yes`, `1`, `true` (terms of service). Becomes `true`. */
  accepted: (): Rule<true, AcceptedInput> =>
    // Missing is "must be accepted" too (an unticked checkbox sends nothing), not "required".
    new Rule(
      definition(
        () =>
          engine.runsWhenMissing(
            engine.typed(
              'accepted',
              (value) => engine.toBoolean(value) === true,
              () => true,
              engine.message('accepted'),
            ),
          ),
        fixed({ const: true }),
      ),
    ),

  /**
   * One of `values`. Numbers are taken as a form or a URL spells them too (`'25'` for `25`). `''` is a value only
   * when it is one of them; else an empty field (a `<select>`'s placeholder) counts as missing for `.optional()`/`.default()`.
   */
  in: <const T extends readonly [string | number, ...(string | number)[]]>(
    values: T,
  ): Rule<T[number], T[number] | Spelled<T[number]>> => choice(values, 'in'),

  /** Exactly `value`. */
  literal: <const T extends string | number>(value: T): Rule<T, T | Spelled<T>> => choice([value] as const, 'in') as never,

  /** One of the rules — the first that takes the value. */
  union: <const R extends readonly [Rule<any, any>, ...Rule<any, any>[]]>(
    options: R,
  ): Rule<OutputOf<R[number]>, InputOf<R[number]>> => {
    const async = options.some((option) => option['~rule'].async);

    return new Rule(
      holding(
        definition(
          (context) =>
            engine.unionEngine(
              options.map((option) => option['~engine'](context)),
              async,
            ),
          // The first option that takes the value decides; a value any of them takes is valid. A union is never left out of an object.
          (side) => {
            const drafts = options.map((option) => describeRule(option, side));

            return SchemaDraft.from(
              side,
              anyOf(drafts.map((draft) => draft.schema())),
              drafts.flatMap((draft) => draft.cleaned),
            );
          },
          {
            async,
            contextual: options.some((option) => option['~rule'].contextual),
            container: true,
            // `''` is a value when one of the rules takes it.
            keepsEmpty: options.some((option) => option['~rule'].keepsEmpty),
          },
        ),
        { kind: 'union', options },
      ),
    );
  },

  /**
   * A value of a type of your own — what a package brings (an upload of @marmeon/storage) or a value only a check can describe:
   * `check` gets the value — a missing one too (`undefined`) — and answers what is wrong with it (a translation key, a text or
   * `translatable()`'s message) or nothing; the value is taken as it is. Synchronous (an async check: `.custom()` after it).
   * `meta` marks the rule and every rule made from it (`.nullable()`, `.custom()` …) — `metaOf(rule, key)` reads it.
   *
   * ```ts
   * const slug = r.value<string>((value) => (typeof value === 'string' && /^[a-z0-9-]{1,40}$/.test(value) ? undefined : 'teams.validation.slug'));
   * ```
   */
  value: <Output, Input = Output>(
    check: (value: unknown) => RuleMessage | undefined | void,
    options: { readonly meta?: Readonly<Record<symbol, unknown>> } = {},
  ): Rule<Output, Input> =>
    new Rule(
      definition(
        () => engine.valueEngine(check),
        (side) => {
          // The check alone knows the value, and whether it may be missing.
          const draft = new SchemaDraft(side).leaves('value');

          draft.missing = true;

          return draft;
        },
        { meta: options.meta ?? {} },
      ),
    ),

  /** An object of fields — a form's body. Fields the shape does not name are left out. */
  object: <const S extends Shape>(shape: S): ObjectRule<S> => objectRule(shape),

  /** A list, each item checked by `item`. */
  array: <Item extends Rule<any, any>>(item: Item): ArrayRule<InferOutput<Item>, InferInput<Item>> =>
    new ArrayRule(
      holding(
        definition(
          (context, sizes) => engine.arrayEngine(item['~engine'](context), item['~rule'].async, sizes),
          listSchema(item),
          {
            async: item['~rule'].async,
            contextual: item['~rule'].contextual,
            container: true,
          },
        ),
        { kind: 'list', item },
      ),
    ),

  /** An e-mail address — `r.string().email()`. */
  email: (): StringRule => stringRule().email(),

  /** An absolute http(s) URL — `r.string().url()` (other protocols: `r.string().url({ protocols: [...] })`). */
  url: (options?: { readonly protocols?: readonly string[] }): StringRule => stringRule().url(options),

  /** A UUID — `r.string().uuid()`. */
  uuid: (): StringRule => stringRule().uuid(),

  /** A calendar date, `2026-10-07` — `r.string().date()`. */
  date: (): StringRule => stringRule().date(),

  /** A date and time in ISO 8601 — `r.string().isoTimestamp()`. */
  isoTimestamp: (): StringRule => stringRule().isoTimestamp(),

  /**
   * What `<input type="datetime-local">` sends (`2026-10-07T14:30`, seconds optional) read in `zone`: becomes the instant, as
   * `2026-10-07T12:30:00.000Z`. A time the clock skips on the way to summer time (02:30) is read with the offset from before the
   * change (it becomes 03:30); a time it shows twice on the way back is the first of the two. `toLocalDateTime()` goes back for an
   * edit form. See `docs/time.md#a-time-typed-in-a-zone`.
   *
   * ```ts
   * r.object({ time_zone: r.timeZone(), starts_at: r.localDateTime({ field: 'time_zone' }) })
   * ```
   */
  localDateTime,

  /** A named time zone (`Europe/Berlin`, `UTC`; no offset), spelled as IANA does — `r.string().timeZone()`. */
  timeZone: (): StringRule => stringRule().timeZone(),

  /**
   * A query: an object of fields read from the URL — strings, so `r.integer()`, `r.boolean()` and `r.in([10, 25])` take
   * their spelling — where **every field has a default** (or is optional): `parseQuery` lets an invalid field fall back to it, so
   * a URL never answers 422. The compiler names a field without one.
   *
   * ```ts
   * query: r.query({ q: r.string().trim().max(60).default(''), sort: r.in(['name', '-name']).default('name'), page: r.integer().min(1).default(1) }),
   * ```
   */
  query: <const S extends Shape>(fields: S & CheckQueryFields<S>): ObjectRule<S> => objectRule(fields as S),

  /** A port number, 1–65535. */
  port: (): Rule<number, number | `${number}`> =>
    new Rule(
      definition(
        () =>
          engine.pipeEngine(
            numberEngine(),
            [
              engine.check(
                (value: number) => Number.isSafeInteger(value) && value >= 1 && value <= 65535,
                engine.message('port'),
              ),
            ],
            false,
          ),
        fixed({ type: 'integer', minimum: 1, maximum: 65535 }),
      ),
    ),

  /** A comma-separated list (`ada@example.com, alan@example.com`) or a list — each item checked by `item`. */
  list: <Item extends Rule<any, any>>(item: Item): ArrayRule<InferOutput<Item>, InferInput<Item>, string | InferInput<Item>[]> =>
    new ArrayRule(
      holding(
        // A comma-separated string is the rule's too: the schema says what JSON sends, a list.
        definition(
          (context, sizes) => engine.listEngine(item['~engine'](context), item['~rule'].async, sizes),
          listSchema(item),
          {
            async: item['~rule'].async,
            contextual: item['~rule'].contextual,
            container: true,
          },
        ),
        { kind: 'list', item, separated: true },
      ),
    ),
};

/**
 * A point in time as a `datetime-local` field shows it in `zone` — `2026-10-07T14:30` (with seconds when it has any): what an edit
 * form needs to fill the field `r.localDateTime()` reads. Throws a `RangeError` for a time zone or a point in time it does not know.
 */
export function toLocalDateTime(instant: string | Date, zone: string): string {
  return engine.localOf(instant, zone);
}
