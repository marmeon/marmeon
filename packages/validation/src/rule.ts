import type {
  InferInput,
  InferOutput,
  JsonSchema,
  JsonValue,
  StandardJSONSchemaConverter,
  StandardJSONSchemaOptions,
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from '@marmeon/core';
import type { ValidationContext } from '@marmeon/router';
import * as engine from './engine.ts';
import type { BuildContext, CheckAnswer, ConditionalFields, Confirmation, Engine, RuleMessage } from './engine.ts';
import { anyOf, DIALECTS, isJsonValue, SchemaDraft, withNull, type JsonSchemaSide } from './json-schema.ts';
import { HOLDS_VALUE, type HoldsValue } from './holds-value.ts';
import type { TextKey } from './texts.ts';

/** One part of a rule's pipe — built per validation (it may depend on the request), or left out (`undefined`). */
export interface RuleStep {
  readonly build: (context: BuildContext) => Engine | undefined;
  /** It awaits something (the database): the rule validates asynchronously. */
  readonly async: boolean;
  /** It depends on the validation's request or on whether it is live: never built once for all. */
  readonly contextual: boolean;
  /** An async `transform()`: a live validation leaves it and every step after it out, unless the rule says `.live()`. */
  readonly looksUp?: boolean;
  /** It only cleans the text (`trim()`, `lowercase()`, `normalize()`): `normalize()` may still follow it, never a check. */
  readonly cleans?: boolean;
  /** What it adds to the rule's JSON Schema — or the name it leaves there when a schema cannot say what it checks. */
  readonly json: (draft: SchemaDraft) => void;
}

/** A list's size rule, and what it adds to the list's JSON Schema. */
export interface ListSize extends engine.SizeGate {
  readonly json: (draft: SchemaDraft) => void;
}

/** How a rule is built (internal — the shape of a rule, not its API). */
export interface RuleDefinition {
  readonly base: (context: BuildContext, sizes: readonly engine.SizeGate[]) => Engine;
  /** The JSON Schema of the base, for one side; the steps and sizes add theirs to it. */
  readonly json: (side: JsonSchemaSide) => SchemaDraft;
  readonly steps: readonly RuleStep[];
  /** A list's size rules: checked before its items, so the base (the list engine) takes them along. */
  readonly sizes: readonly ListSize[];
  readonly async: boolean;
  readonly contextual: boolean;
  /** `.live()`: its rules run in a live validation too. */
  readonly live: boolean;
  /** An object, a list or a union: its rules are other rules — `.live()` belongs on them, never on it. */
  readonly container: boolean;
  /**
   * `''` is a value of the rule: a string's, an `r.in()`'s that lists it — `optional()`/`nullable()`/`default()` keep it. Where
   * it never can be one (numbers, booleans, e-mail addresses, URLs, dates, lists, objects …) a form's empty field counts as missing.
   */
  readonly keepsEmpty: boolean;
  /** What a package marks its rule with (`r.value(…, { meta })`) — kept by every rule made from it; {@link metaOf} reads it. */
  readonly meta: Readonly<Record<symbol, unknown>>;
}

/** What a rule's `transform`, `custom` and database rules may be: a function, sync or async. */
type MaybePromise<T> = T | Promise<T>;

/** By `Symbol.toStringTag`, which an async function of another realm (`node:vm`) carries too; its constructor differs there. */
const isAsyncFunction = (fn: unknown): boolean =>
  typeof fn === 'function' && Object.prototype.toString.call(fn) === '[object AsyncFunction]';

/**
 * A rule — a Standard Schema object: `defineRequest`, `defineConfig`, jobs and query schemas take it like any other.
 * Immutable: every method returns a new rule. `Output` is what a valid value becomes, `Input` what may be sent.
 *
 * `optional()`, `nullable()` and `default()` come last (after the rules of the type): `r.string().max(255).optional()`.
 */
export class Rule<Output = unknown, Input = Output>
  implements StandardSchemaV1<Input, Output>, StandardJSONSchemaV1<Input, Output>
{
  /**
   * Standard Schema, and Standard JSON Schema: `jsonSchema.input({ target: 'draft-2020-12' })` describes what the rule takes,
   * `output` what a valid value becomes (`draft-07` too; another target throws). See `docs/validation.md#json-schema`.
   */
  readonly '~standard': StandardSchemaV1<Input, Output>['~standard'] & { readonly jsonSchema: StandardJSONSchemaConverter };
  /** @internal — how the rule is built. */
  readonly '~rule': RuleDefinition;
  readonly #built: [Engine | undefined, Engine | undefined] = [undefined, undefined];

  /** @internal — built by `r`; an app writes `r.string()`, not `new Rule(…)`. */
  constructor(definition: RuleDefinition) {
    this['~rule'] = definition;
    this['~standard'] = {
      version: 1,
      vendor: 'marmeon',
      validate: (value, options) =>
        engine.validate((context) => this['~engine'](context), definition.async, value, options) as never,
      jsonSchema: {
        input: (options) => jsonSchemaOf(this, 'input', options),
        output: (options) => jsonSchemaOf(this, 'output', options),
      },
    };
  }

  /** @internal — the engine's schema for one validation, built once unless it depends on the request. */
  '~engine'(context: BuildContext): Engine {
    const definition = this['~rule'];
    const own = definition.live && !context.liveOptIn ? { ...context, liveOptIn: true } : context;

    if (!definition.contextual) {
      const slot = context.live ? 1 : 0;

      return (this.#built[slot] ??= build(definition, own));
    }

    return build(definition, own);
  }

  /** @internal — the same rule plus `step`, of the same class, so a string's rules stay at hand. */
  protected with(step: RuleStep, change: Partial<RuleDefinition> = {}): this {
    const definition = this['~rule'];
    const Class = this.constructor as new (definition: RuleDefinition) => this;

    return new Class({
      ...definition,
      ...change,
      steps: [...definition.steps, step],
      async: definition.async || step.async,
      contextual: definition.contextual || step.contextual,
    });
  }

  /**
   * The value may be missing (`undefined`): `{ bio?: string }`. An empty string stays one where the rule takes it — `r.string()`'s
   * `''` is a value (a subtitle cleared on purpose) — and is missing where it never is one (`r.integer()`, `r.email()` …).
   */
  optional(): Rule<Output | undefined, Input | undefined> {
    return this.#modified({ optional: true, nullable: false });
  }

  /** The value may be `null`: `website: string | null` — an empty string becomes `null` where the rule never takes it (`r.url()`). */
  nullable(): Rule<Output | null, Input | null> {
    return this.#modified({ optional: false, nullable: true });
  }

  /**
   * What a missing value becomes — the field is then always there: `page: r.integer().min(1).default(1)` (an empty string
   * too where the rule never takes it: `?page=`; `r.string()` keeps `''`). A list or an object is copied for every validation
   * (nobody shares it). In `r.query()` it is what an invalid value falls back to.
   */
  default(value: Exclude<Output, undefined>): Rule<Exclude<Output, undefined>, Input | undefined> {
    return this.#modified({ optional: true, nullable: false, fallback: { value } });
  }

  /**
   * What the valid value becomes: `r.string().transform((tags) => tags.split(' '))`. An async function makes the rule async.
   * One that returns a promise (or any object with a `then` method) without being declared `async` is a `TypeError` when it runs.
   * An `async` one does not run in a live validation, nor does any step after it, unless the rule says `.live()`; a synchronous
   * one does.
   * Await a promise inside the result here too: a value that is refused never reaches your code, and a rejection in it ends the process.
   * See `docs/validation.md#cleaning-a-string-before-its-checks`.
   */
  transform<To>(convert: (value: Output) => MaybePromise<To>): Rule<Awaited<To>, Input> {
    const async = isAsyncFunction(convert);
    const definition = this['~rule'];

    return new Rule({
      ...definition,
      steps: [
        ...definition.steps,
        {
          build: () => engine.transform(convert, async),
          async,
          contextual: async,
          looksUp: async,
          json: (draft) => draft.converts('transform'),
        },
      ],
      async: definition.async || async,
      contextual: definition.contextual || async,
    });
  }

  /**
   * A check of your own: return `false` (its message: `message`, else "The … field is invalid."),
   * a message (a translation key or a text), or nothing when the value is valid. `context.request` is the request's `resolve`,
   * `ctx` and whether it is live. An `async` check makes the rule async, and — like the database rules — it does not run in a live
   * validation unless the rule says `.live()`. To report inside the value, answer `{ path, message }` (or a list of them): `path` is typed
   * against the value, and the message lands at that place below the field (`docs/validation.md#custom`).
   *
   * ```ts
   * code: r.string().custom(async (code, { request }) => (await request!.resolve(Invites).valid(code)) || 'invites.validation.unknown')
   * ```
   */
  custom(check: CustomCheck<Output> | { readonly validate: CustomCheck<Output> }, message?: RuleMessage): this {
    return this.with(customStep(check, message));
  }

  /**
   * The value is in no row of `Repository`'s table yet (soft-deleted rows count) — a friendly message before the insert; the
   * unique index stays the truth. A rule of a request only (it gets the repository from the request). Not live: a live
   * validation never asks the database, so free and taken values get the same answer there — `.live()` turns that on. See
   * `docs/validation.md#database-rules-and-why-they-never-run-live`.
   */
  unique<R extends RepositoryLike, Ctx = any>(
    Repository: new (...args: any[]) => R,
    column: RepositoryColumnOf<R>,
    options: UniqueOptions<Ctx, QueryOfRepository<R>> = {},
  ): this {
    return this.with(databaseStep('unique', Repository, column, options));
  }

  /** The value is in a row of `Repository`'s table (not soft-deleted). Not live, like {@link unique}. */
  exists<R extends RepositoryLike, Ctx = any>(
    Repository: new (...args: any[]) => R,
    column: RepositoryColumnOf<R>,
    options: ExistsOptions<Ctx, QueryOfRepository<R>> = {},
  ): this {
    return this.with(databaseStep('exists', Repository, column, options));
  }

  /**
   * Runs this rule's database rules, async checks and async `transform()`s in a live validation too — for values whose being taken is no secret (a team's
   * slug in its own settings). Never for anything that tells whether an account exists. A rule of one value only: on an
   * object, a list or a union it throws — it would open every rule inside, the account's address too; put it on the field.
   */
  live(): this {
    if (this['~rule'].container) throw new TypeError(LIVE_ON_CONTAINER);
    const Class = this.constructor as new (definition: RuleDefinition) => this;

    return new Class({ ...this['~rule'], live: true });
  }

  #modified(modifier: Omit<engine.Modifier, 'keepsEmpty'>): Rule<any, any> {
    const definition = this['~rule'];
    const base = (context: BuildContext) =>
      engine.modifiedEngine(this['~engine'](context), { ...modifier, keepsEmpty: definition.keepsEmpty }, definition.async);

    CONTENTS.set(base, { kind: 'modified', rule: this });

    return new Rule({
      base,
      json: (side) => {
        const inner = describeRule(this, side);
        let schema = inner.schema();

        if (modifier.nullable) schema = withNull(schema);
        const fallback = modifier.fallback;
        const json = fallback !== undefined && isJsonValue(fallback.value);

        // A copy: the schema is the caller's to change, the default stays the rule's.
        if (json && side === 'input') schema = { ...schema, default: structuredClone(fallback.value) };
        // The rule never checks its default (`r.integer().min(1).default(0)` gives 0): the output is either.
        if (json && side === 'output' && !(Array.isArray(schema.enum) && schema.enum.includes(fallback.value as JsonValue))) {
          schema = anyOf([schema, { const: structuredClone(fallback.value) }]);
        }

        const draft = SchemaDraft.from(side, schema, inner.cleaned);

        if (fallback !== undefined && !json && side === 'output') draft.leaves('default');

        // What an object asks of the field: an optional one may be left out; one with a default is always in the output.
        draft.missing = side === 'input' ? modifier.optional : modifier.optional && modifier.fallback === undefined;

        return draft;
      },
      steps: [],
      sizes: [],
      async: definition.async,
      contextual: definition.contextual,
      live: false,
      container: definition.container,
      keepsEmpty: definition.keepsEmpty,
      meta: definition.meta,
    });
  }
}

/** What `.live()` on an object, a list or a union says — at run time, and as the type `ObjectRule#live`'s `this` must have. */
export const LIVE_ON_CONTAINER =
  ".live() goes on the field whose being taken is no secret — r.object({ slug: r.string().unique(Teams, 'slug').live() }) — never on an object, a list or a union: it would open every rule inside.";

function build(definition: RuleDefinition, context: BuildContext): Engine {
  const items: Engine[] = [];
  let own = context;

  for (const step of definition.steps) {
    if (step.looksUp && !context.liveOptIn) {
      // SECURITY: a check after it, or a rule around it, would tell what the lookup found — while the value is being typed.
      if (context.live) {
        items.push(engine.notRun());
        break;
      }

      own = { ...context, judgesLookup: true };
    }

    const item = step.build(own);

    if (item !== undefined) items.push(item);
  }

  return engine.pipeEngine(definition.base(context, definition.sizes), items, definition.async);
}

/** A rule's base on its own, and its JSON Schema. */
export function definition(
  base: (context: BuildContext, sizes: readonly engine.SizeGate[]) => Engine,
  json: (side: JsonSchemaSide) => SchemaDraft,
  parts: Partial<RuleDefinition> = {},
): RuleDefinition {
  return {
    base,
    json,
    steps: [],
    sizes: [],
    async: false,
    contextual: false,
    live: false,
    container: false,
    keepsEmpty: false,
    meta: {},
    ...parts,
  };
}

/** A step that never depends on the request; `json` is what it adds to the rule's JSON Schema. */
export function step(item: () => Engine, json: (draft: SchemaDraft) => void): RuleStep {
  let built: Engine | undefined;

  return { build: () => (built ??= item()), async: false, contextual: false, json };
}

/** A step that only cleans the text — the one kind `normalize()` may follow. */
function cleaning(item: RuleStep): RuleStep {
  return { ...item, cleans: true };
}

/** What `.custom()` hands a check besides the value. */
export interface CustomContext {
  /** The request's `resolve`, `ctx` and whether it is live — undefined outside a request (a config, a job), and in a request's `query`. */
  readonly request: ValidationContext | undefined;
}

/** How deep {@link CheckPath} looks into a value (a recursive type would never end). */
type PathDepth = [0, 0, 0, 0, 0, 0, 0, 0];

type PathBelow<T, Seen extends 0[]> = Seen['length'] extends PathDepth['length']
  ? readonly (string | number)[]
  : T extends readonly (infer Item)[]
    ? readonly [number, ...PathOf<Item, [...Seen, 0]>]
    : T extends object
      ? { [K in keyof T & string]-?: readonly [K, ...PathOf<NonNullable<T[K]>, [...Seen, 0]>] }[keyof T & string]
      : never;

type PathOf<T, Seen extends 0[]> = readonly [] | PathBelow<T, Seen>;

/**
 * The paths into a value of type `T` that a check may report at: `[]` is the value itself, `['content', 1]` the second item of its
 * `content` (eight levels deep; below that, any path). A value of type `unknown` or `any` takes any path.
 */
export type CheckPath<T> =
  Unmeasured<T> extends infer _ ? (unknown extends T ? readonly (string | number)[] : PathOf<NonNullable<T>, []>) : never;

// Why: a mapped type of `T` tells the compiler that how `Rule<Output>` relates to `Rule<Wider>` cannot be read off `CheckPath<Output>`;
// without it a rule of a narrower output would stop being assignable to one of a wider output (`Rule<number>` to `Rule<string | number>`).
type Unmeasured<T> = { [K in keyof T]: T[K] };

export type CustomCheck<T> = (value: T, context: CustomContext) => MaybePromise<CheckAnswer<CheckPath<T>>>;

/** What `unique` and `exists` need of a repository (`Repository` of @marmeon/database): its query. */
export interface RepositoryLike {
  query(): unknown;
  /** @internal A repository of @marmeon/database: how a value is compared with a column where the server compares loosely (MySQL). */
  exactComparison?(column: string, value: unknown): Promise<ExactComparison | undefined>;
}

/** The value to ask the server for, and how to tell whether a row stores the value asked for: `none` when no stored value can be it, `unsupported` (the column's type) when the type cannot be compared exactly. */
interface ExactComparison {
  /** The name a row's column comes back under (`id` for `users.id`). */
  readonly column: string;
  readonly value: unknown;
  readonly matches?: (stored: unknown) => boolean;
  readonly none?: true;
  readonly unsupported?: string;
}

/** The columns of a repository's rows (from its `find()`), or any name for another class. */
export type RepositoryColumnOf<R> = R extends { find(id: never): Promise<infer Row> }
  ? Extract<keyof NonNullable<Row>, string>
  : string;

/** The query a repository's `query()` returns — what `where` of `unique` and `exists` receives and returns. */
export type QueryOfRepository<R> = R extends { query(): infer Q } ? Q : never;

export interface ExistsOptions<Ctx = any, Q = any> {
  /**
   * Narrows the rows that count — a tenant, say: `(query, ctx) => query.where('team_id', '=', ctx.user.team_id)`. `query` is the
   * repository's, so a wrong column is a compile error; annotate `ctx` with the context the request has. See
   * `docs/validation.md#database-rules-and-why-they-never-run-live`. Synchronous: a promise is a `TypeError`.
   */
  readonly where?: (query: Q, ctx: Ctx) => Q;
  /** Own message — a translation key, a text or `translatable()`'s (default: `marmeon.validation.exists`/`unique`). */
  readonly message?: RuleMessage;
}

export interface UniqueOptions<Ctx = any, Q = any> extends ExistsOptions<Ctx, Q> {
  /** A row that does not count — the one being edited: `(ctx) => ctx.user.id`. */
  readonly ignore?: (ctx: Ctx) => unknown;
  /** The column `ignore` names (default `id`). */
  readonly ignoreColumn?: string;
}

/** The step of `custom()`; `field` reports an object's check at one of its fields (undefined: at the rule itself). */
function customStep(
  check: CustomCheck<any> | { readonly validate: CustomCheck<any> },
  message: RuleMessage | undefined,
  field?: string,
): RuleStep {
  const test = typeof check === 'function' ? check : check.validate.bind(check);
  const async = isAsyncFunction(test);
  const describe = message === undefined ? engine.message('custom') : engine.ownMessage(message);

  return {
    async,
    contextual: true,
    json: (draft) => draft.leaves('custom'),
    build: (context) => {
      if (async && context.live && !context.liveOptIn) return context.marksLeftOut ? engine.notRun() : undefined;
      const answer = (value: unknown) => test(value, { request: context.request });

      const offline = (async || context.judgesLookup === true) && !context.liveOptIn;

      return engine.customCheck(answer, describe, async, offline, field);
    },
  };
}

function databaseStep(
  kind: 'unique' | 'exists',
  Repository: new (...args: any[]) => RepositoryLike,
  column: string,
  options: UniqueOptions,
): RuleStep {
  const describe = options.message === undefined ? engine.message(kind) : engine.ownMessage(options.message);

  return {
    async: true,
    contextual: true,
    json: (draft) => draft.leaves(kind),
    build: (context) => {
      // Never in a live validation unless the rule says .live() — free and taken values get the same answer.
      if (context.live && !context.liveOptIn) return context.marksLeftOut ? engine.notRun() : undefined;

      return engine.checkAsync(
        async (value) => {
          const request = context.request;

          if (!request) {
            throw new Error(
              `r.…${kind}() asks the database — it validates in a request (defineRequest), where it gets the app's resolve, or with validate(schema, value, { resolve }); this validation has none.`,
            );
          }

          const repository = request.resolve(Repository) as RepositoryLike & Partial<HoldsValue>;

          if (engine.takeRejection(repository)) {
            throw new TypeError(
              `The resolve that r.…${kind}() was given returned a Promise — it is synchronous: resolve: (Repository) => container.make(Repository).`,
            );
          }

          // Before its `query()` is called: the query of another builder takes none of the calls below.
          if (typeof repository[HOLDS_VALUE] === 'function') {
            const ignored = kind === 'unique' ? await options.ignore?.(request.ctx) : undefined;

            return repository[HOLDS_VALUE]({
              kind,
              column,
              value,
              ...(ignored === undefined || ignored === null
                ? {}
                : { except: { column: options.ignoreColumn ?? 'id', value: ignored } }),
              ...(options.where ? { narrow: (query) => narrowed(kind, options, query, request.ctx) } : {}),
            });
          }

          let query = repository.query() as any;

          engine.takeRejection(query);

          // Soft-deleted rows hold the unique index too: they count for unique (not for exists).
          if (kind === 'unique' && typeof query.withTrashed === 'function') query = query.withTrashed();
          // Where the server compares loosely (MySQL), the value goes in the column's form and what it finds is checked here.
          const exact = await repository.exactComparison?.(column, value);

          if (exact !== undefined) return exactStep(kind, repository, query, column, value, exact, options, request.ctx);
          query = query.select(column).where(column, '=', value);
          if (options.where) query = narrowed(kind, options, query, request.ctx);
          if (kind === 'unique' && options.ignore) {
            const ignored = await options.ignore(request.ctx);

            if (ignored !== undefined && ignored !== null) query = query.where(options.ignoreColumn ?? 'id', '<>', ignored);
          }

          const row = await query.limit(1).executeTakeFirst();

          return kind === 'unique' ? row === undefined : row !== undefined;
        },
        context.liveOptIn ? describe : engine.notLive(describe),
      );
    },
  };
}

/** The query `where` narrowed: called once, on the options; a promise instead of the query is a mistake of the app. */
function narrowed(kind: 'unique' | 'exists', options: ExistsOptions, query: any, ctx: unknown): any {
  const given = options.where!(query, ctx);

  if (engine.takeRejection(given)) {
    throw new TypeError(
      `The where of ${kind}() returned a Promise — it must return the query it was given: where: (query, ctx) => query.where(…).`,
    );
  }

  return given;
}

/** `exists` on MySQL reads at most this many rows for one value: past it with no exact match, the value does not exist. */
const EXISTS_ROWS = 50;

/** `unique` with an `ignore` reads at most this many rows: the ignored column may name several rows. A read that fills it with every row left out counts the value as taken. */
const UNIQUE_ROWS = 50;

/**
 * `unique` and `exists` where the server compares loosely (MySQL). `unique` counts every row the server finds for the value as taken
 * (what the unique index would refuse), the row being edited (`ignore`) left out by its exact stored value, not by a `<>` the server
 * would compare loosely too. `exists` checks each row it finds here, and fails closed for a value no stored value can be.
 */
async function exactStep(
  kind: 'unique' | 'exists',
  repository: RepositoryLike,
  base: any,
  column: string,
  value: unknown,
  exact: ExactComparison,
  options: UniqueOptions,
  ctx: unknown,
): Promise<boolean> {
  if (kind === 'exists') {
    if (exact.unsupported !== undefined) {
      throw new Error(
        `r.…exists() cannot compare the ${exact.unsupported || 'type of'} column "${column}" exactly on MySQL — check it with r.custom() and a query of your own.`,
      );
    }

    if (exact.matches === undefined) return false;
    let query = base.select(column).where(column, '=', exact.value);

    if (options.where) query = narrowed(kind, options, query, ctx);
    const rows = (await query.limit(EXISTS_ROWS).execute()) as Record<string, unknown>[];

    return rows.some((row) => exact.matches!(row[exact.column]));
  }

  const ignoreColumn = options.ignoreColumn ?? 'id';
  let skip: { readonly matches: (stored: unknown) => boolean; readonly column: string } | undefined;

  if (options.ignore) {
    const ignored = await options.ignore(ctx);

    // No exact form (or none can be stored): no row is left out.
    if (ignored !== undefined && ignored !== null) {
      const left = await repository.exactComparison?.(ignoreColumn, ignored);

      if (left?.matches !== undefined) skip = { matches: left.matches, column: left.column };
    }
  }

  // A form of the value that differs from the given one (a UUID in lower case) is asked for next to it: a row may store either.
  let query = base.select(column);

  query = exact.value === value ? query.where(column, '=', value) : query.where(column, 'in', [value, exact.value]);
  if (skip && skip.column !== exact.column) query = query.select(ignoreColumn);
  if (options.where) query = narrowed(kind, options, query, ctx);
  if (!skip) return ((await query.limit(1).execute()) as unknown[]).length === 0;
  const rows = (await query.limit(UNIQUE_ROWS).execute()) as Record<string, unknown>[];

  // A full read of rows that are all left out may hide a row that counts: taken.
  return rows.length < UNIQUE_ROWS && !rows.some((row) => !skip.matches(row[skip.column]));
}

// ——— Sizes ———

type Sized = 'string' | 'number' | 'array';

const sizeOf = (kind: Sized, value: any): number =>
  kind === 'string' ? [...(value as string)].length : kind === 'array' ? (value as unknown[]).length : (value as number);

function sizeMessage(
  kind: Sized,
  rule: 'min' | 'max' | 'between',
  min: number | undefined,
  max: number | undefined,
): engine.Message {
  for (const bound of [min, max]) {
    if (bound !== undefined && !Number.isFinite(bound)) throw new RangeError(`${rule}() takes finite numbers, got ${bound}.`);
  }

  const params = rule === 'min' ? { min } : rule === 'max' ? { max } : { min, max };

  return engine.message(`${rule}.${kind}` as TextKey, params);
}

function sizeStep(kind: Sized, rule: 'min' | 'max' | 'between', min: number | undefined, max: number | undefined): RuleStep {
  const message = sizeMessage(kind, rule, min, max);
  const keywords = sizeKeywords(kind, min, max);

  return step(
    () =>
      engine.check(
        (value) => (min === undefined || sizeOf(kind, value) >= min) && (max === undefined || sizeOf(kind, value) <= max),
        message,
      ),
    (draft) => draft.constrain(keywords),
  );
}

/** A list's size rule: its items count, and it runs before the first of them. */
function sizeGate(rule: 'min' | 'max' | 'between', min: number | undefined, max: number | undefined): ListSize {
  const message = sizeMessage('array', rule, min, max);
  const keywords = sizeKeywords('array', min, max);

  return {
    test: (size) => (min === undefined || size >= min) && (max === undefined || size <= max),
    message,
    json: (draft) => draft.constrain(keywords),
  };
}

/**
 * A size rule's keywords. A length or a count is whole, so a bound between two is the whole number inside it (`max(2.5)` is
 * `maxLength: 2`); a negative maximum leaves no value.
 */
function sizeKeywords(kind: Sized, min: number | undefined, max: number | undefined): Record<string, JsonValue> {
  if (kind === 'number')
    return { ...(min === undefined ? {} : { minimum: min }), ...(max === undefined ? {} : { maximum: max }) };
  const [lower, upper] = kind === 'string' ? ['minLength', 'maxLength'] : ['minItems', 'maxItems'];
  const keywords: Record<string, JsonValue> = {};

  if (min !== undefined && min > 0) keywords[lower] = Math.ceil(min);
  if (max !== undefined) {
    if (max < 0) keywords.not = {};
    else keywords[upper] = Math.floor(max);
  }

  return keywords;
}

/**
 * A string — the type of form fields. `''` is a string: `.optional()`, `.nullable()` and `.default()` keep it, `.required()`
 * (or `.min(1)`) asks for some text. The formats `email()`, `url()`, `uuid()`, `date()` and `isoTimestamp()` never take `''`: there it
 * is a form's empty field and counts as missing. Lengths count characters (code points).
 */
export class StringRule extends Rule<string, string> {
  /** Takes the whitespace off both ends first — before the checks after it. */
  trim(): this {
    return this.with(cleaning(step(engine.trim, (draft) => draft.cleans('trim'))));
  }

  /**
   * Cleans the text with `clean` (a synchronous function, string in and string out) before the checks after it: they, the output
   * and the database rules see the cleaned text. `r.string().normalize(clean).trim().required().max(120)`. Unlike `transform()`, the rule
   * stays a string rule. It is refused after a check (a `TypeError`; `r.email()` and `r.url()` carry one): only `trim()`, `lowercase()`
   * and another `normalize()` may come before it, so no check, `unique()` and `exists()` included, ever judges text that is
   * not the text stored. A result with a NUL character is refused like one that came in. A function that returns no string is a
   * `TypeError` of the app. A name of a normalization form (`'NFC'`) is no function: `normalize((value) => value.normalize('NFC'))`.
   * An `async` function belongs in `transform()`. See `docs/validation.md#cleaning-a-string-before-its-checks`.
   */
  normalize(clean: (value: string) => string): this {
    if (typeof clean !== 'function') {
      throw new TypeError(
        `normalize() takes a function (value: string) => string, got ${typeof clean === 'string' ? `the string '${clean}'` : typeof clean}. For a Unicode form: normalize((value) => value.normalize('NFC')).`,
      );
    }

    if (isAsyncFunction(clean))
      throw new TypeError('normalize() takes a synchronous function; an async one belongs in transform().');
    if (this['~rule'].steps.some((item) => item.cleans !== true)) {
      throw new TypeError(
        'normalize() goes before the checks, since they must see the cleaned text: r.string().normalize(fn).email(), not r.email().normalize(fn). Only trim(), lowercase() and another normalize() may come before it.',
      );
    }

    return this.with(
      cleaning(
        step(
          () => engine.normalize(clean),
          (draft) => draft.cleans('normalize'),
        ),
      ),
    ).with(
      // No string of a rule holds NUL: the schema leaves that to the rule, as it does for `r.string()`.
      cleaning(step(engine.withoutNul, () => {})),
    );
  }

  /** Lower case — for what is compared case-insensitively, like an e-mail address. */
  lowercase(): this {
    return this.with(cleaning(step(engine.toLowerCase, (draft) => draft.cleans('lowercase'))));
  }

  /** Not empty (put it after `.trim()`: whitespace is no text). */
  required(): this {
    return this.with(
      step(
        () => engine.check((value: string) => value !== '', engine.message('required')),
        (draft) => draft.constrain({ minLength: 1 }),
      ),
    );
  }

  /** At least `min` characters. */
  min(min: number): this {
    return this.with(sizeStep('string', 'min', min, undefined));
  }

  /** At most `max` characters. */
  max(max: number): this {
    return this.with(sizeStep('string', 'max', undefined, max));
  }

  /** From `min` to `max` characters. */
  between(min: number, max: number): this {
    return this.with(sizeStep('string', 'between', min, max));
  }

  /** An e-mail address (the practical pattern: `name@domain.tld`). */
  email(): this {
    const pattern = engine.EMAIL_PATTERN;

    return this.with(
      step(engine.email, (draft) =>
        pattern === undefined
          ? draft.constrain({ format: 'email' }).leaves('email')
          : draft.constrain({ format: 'email', pattern }),
      ),
      FORMAT,
    );
  }

  /**
   * An absolute URL — **http or https** unless `protocols` names others: a `javascript:` URL in an `href` would run in every
   * visitor's browser.
   */
  url({ protocols = ['http', 'https'] }: { readonly protocols?: readonly string[] } = {}): this {
    const allowed = new Set(protocols.map((protocol) => `${protocol.replace(/:$/, '').toLowerCase()}:`));

    return this.with(
      step(
        () => engine.check((value: string) => isUrl(value, allowed), engine.message('url')),
        // The protocols, and what the WHATWG parser takes, are the rule's: `format: 'uri'` follows RFC 3986.
        (draft) => draft.constrain({ format: 'uri' }).leaves('url'),
      ),
      FORMAT,
    );
  }

  /**
   * Refuses a lone surrogate (half of a UTF-16 pair) and repairs nothing. Put it after normalize(), whose result it then
   * judges: a normalize() after it is a TypeError.
   * `message`: a translation key or a text — default "The … field must be a string." See `docs/validation.md#lone-surrogates`.
   */
  wellFormed(message?: RuleMessage): this {
    return this.with(
      step(
        () =>
          engine.check(
            (value: string) => value.isWellFormed(),
            message === undefined ? engine.message('string') : engine.ownMessage(message),
          ),
        (draft) => draft.leaves('wellFormed'),
      ),
    );
  }

  /** A UUID (any version). */
  uuid(): this {
    return this.with(
      step(engine.uuid, (draft) => draft.constrain({ format: 'uuid', pattern: UUID_PATTERN })),
      FORMAT,
    );
  }

  /** Matches `pattern` (its `g`/`y` flags are dropped). `message`: a translation key or a text — default "The … field format is invalid." */
  regex(pattern: RegExp, message?: RuleMessage): this {
    const source = portablePattern(pattern);

    return this.with(
      step(
        () => engine.regex(pattern, message === undefined ? engine.message('regex') : engine.ownMessage(message)),
        (draft) => {
          if (source === undefined) draft.leaves('regex');
          // Without `u` the rule reads some sources otherwise (`.`, `\u{…}`, astral characters): the pattern is a hint, the rule decides.
          else if (!pattern.flags.includes('u')) draft.constrain({ pattern: source }).leaves('regex');
          else draft.constrain({ pattern: source });
        },
      ),
    );
  }

  /** A calendar date as `<input type="date">` sends it: `2026-10-07` (a day that exists). Stays a string. */
  date(): this {
    return this.with(
      step(
        () => engine.check(isDate, engine.message('date')),
        // The shape is the pattern's; whether the day exists is the rule's (`format` is only checked where a validator is told to).
        (draft) => draft.constrain({ format: 'date', pattern: DATE_PATTERN }).leaves('date'),
      ),
      FORMAT,
    );
  }

  /** A named time zone (`Europe/Berlin`, `UTC`), never an offset (`+02:00`); the letter case is IANA's (`europe/berlin` → `Europe/Berlin`). Stays a string. */
  timeZone(): this {
    return this.with(
      step(
        () => engine.check((value: string) => engine.namedTimeZone(value) !== undefined, engine.message('time_zone')),
        (draft) => draft.leaves('timeZone'),
      ),
      FORMAT,
    ).with(
      step(
        () => engine.transform((value: string) => engine.namedTimeZone(value), false),
        // The zone as IANA spells it: still a string.
        () => {},
      ),
    );
  }

  /** A date and time in ISO 8601 (`2026-10-07T14:30:00Z`, with an offset or `Z`). Stays a string. */
  isoTimestamp(): this {
    const pattern = engine.ISO_TIMESTAMP_PATTERN;

    return this.with(
      step(engine.isoTimestamp, (draft) =>
        pattern === undefined
          ? draft.constrain({ format: 'date-time' }).leaves('isoTimestamp')
          : draft.constrain({ format: 'date-time', pattern }),
      ),
      FORMAT,
    );
  }
}

/** A format `''` never matches: an empty field is a missing one there. */
const FORMAT = { keepsEmpty: false } as const;

/** What `uuid()` takes (Valibot's pattern, its `i` flag written out). */
const UUID_PATTERN = '^[\\da-fA-F]{8}(?:-[\\da-fA-F]{4}){3}-[\\da-fA-F]{12}$';
/** The shape `date()` takes, before it asks whether the day exists. */
const DATE_PATTERN = '^\\d{4}-\\d{2}-\\d{2}$';

/**
 * `pattern`'s source where a JSON Schema `pattern` means the same: no flag but `g`, `y` (the rule drops them), `d` and `u`, and a
 * source that compiles with `u` (what JSON Schema validators use). Undefined otherwise: the schema leaves the pattern to the rule.
 */
function portablePattern(pattern: RegExp): string | undefined {
  if (pattern.flags.replace(/[gydu]/g, '') !== '') return undefined;
  try {
    new RegExp(pattern.source, 'u');

    return pattern.source;
  } catch {
    return undefined;
  }
}

function isUrl(value: string, protocols: ReadonlySet<string>): boolean {
  if (/\s/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);

  if (!protocols.has(url.protocol)) return false;

  return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname !== '' : true;
}

function isDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);

  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));

  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A number, or a string that spells one (a form, a URL) — becomes a number. */
export class NumberRule extends Rule<number, number | `${number}`> {
  /** A whole number (a safe integer). */
  integer(): this {
    return this.with(
      step(
        () => engine.check((value: number) => Number.isSafeInteger(value), engine.message('integer')),
        (draft) => draft.constrain({ type: 'integer' }),
      ),
    );
  }

  /** At least `min`. */
  min(min: number): this {
    return this.with(sizeStep('number', 'min', min, undefined));
  }

  /** At most `max`. */
  max(max: number): this {
    return this.with(sizeStep('number', 'max', undefined, max));
  }

  /** From `min` to `max`. */
  between(min: number, max: number): this {
    return this.with(sizeStep('number', 'between', min, max));
  }
}

/** A list, each item checked by its rule (`r.array(r.string().max(30))`). Sizes count items. */
export class ArrayRule<Item, ItemInput, In = ItemInput[]> extends Rule<Item[], In> {
  /** Not on a list: put `.live()` on its item rule — `r.array(r.string().exists(Tags, 'slug').live())`; it throws here. */
  override live(this: typeof LIVE_ON_CONTAINER): never {
    throw new TypeError(LIVE_ON_CONTAINER);
  }

  /** Not empty. */
  required(): this {
    return this.with(
      step(
        () => engine.check((value: unknown[]) => value.length > 0, engine.message('required')),
        (draft) => draft.constrain({ minItems: 1 }),
      ),
    );
  }

  /** At least `min` items. */
  min(min: number): this {
    return this.#sized(sizeGate('min', min, undefined));
  }

  /** At most `max` items. */
  max(max: number): this {
    return this.#sized(sizeGate('max', undefined, max));
  }

  /** From `min` to `max` items. */
  between(min: number, max: number): this {
    return this.#sized(sizeGate('between', min, max));
  }

  #sized(gate: ListSize): this {
    const definition = this['~rule'];
    const Class = this.constructor as new (definition: RuleDefinition) => this;

    return new Class({ ...definition, sizes: [...definition.sizes, gate] });
  }
}

// ——— Objects ———

/** The fields of an object: a rule each. */
export type Shape = { readonly [field: string]: Rule<any, any> };

type Simplify<T> = { [K in keyof T]: T[K] } & {};
type MissingKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];
/** Keys whose value may be undefined are optional — what a form may leave out, what a handler may not find. */
type Fields<T> = Simplify<{ [K in Exclude<keyof T, MissingKeys<T>>]: T[K] } & { [K in MissingKeys<T>]?: T[K] }>;

/** What an object of `S` becomes once valid. */
export type ShapeOutput<S extends Shape> = Fields<{
  [K in keyof S]: InferOutput<NonNullable<S[K]>> | (undefined extends S[K] ? undefined : never);
}>;
/** What an object of `S` takes. */
export type ShapeInput<S extends Shape> = Fields<{
  [K in keyof S]: InferInput<NonNullable<S[K]>> | (undefined extends S[K] ? undefined : never);
}>;

/** An object's output with the fields of its `.when()`s, optional. A block that repeats a field may replace its value, so the field is either type. */
type WithWhens<Own, Conditional> = Simplify<
  { [K in keyof Own]: K extends keyof Conditional ? Own[K] | Conditional[K] : Own[K] } & Partial<Omit<Conditional, keyof Own>>
>;
/** The same for the input: the object's own rule always runs on the raw value, so a repeated field keeps its type. */
type WithWhensInput<Own, Conditional> = Simplify<Own & Partial<Omit<Conditional, keyof Own>>>;
/** The fields of two `.when()` blocks; a field in both is either rule's, since either block may be skipped. */
type MergeWhens<A extends Shape, B extends Shape> = Simplify<
  Omit<A, keyof B> &
    Omit<B, keyof A> & {
      [K in keyof A & keyof B]: Rule<
        InferOutput<NonNullable<A[K]>> | InferOutput<NonNullable<B[K]>>,
        InferInput<NonNullable<A[K]>> | InferInput<NonNullable<B[K]>>
      >;
    }
>;

interface ObjectParts {
  readonly shape: Shape;
  readonly whens: readonly { readonly condition: (data: any) => boolean; readonly shape: Shape }[];
  readonly confirmations: readonly Confirmation[];
}

/**
 * An object of fields — a form's body, a query. Fields the shape does not name are left out. `When` holds the fields of
 * `.when()`: there only when their condition holds.
 */
export class ObjectRule<S extends Shape, When extends Shape = {}> extends Rule<
  WithWhens<ShapeOutput<S>, ShapeOutput<When>>,
  WithWhensInput<ShapeInput<S>, ShapeInput<When>>
> {
  /**
   * The object's fields, a rule each (not those of `.when()`) — spread them into another object:
   * `r.query({ ...MembersTable.query.entries, tab: r.in(['all', 'mine']).default('all') })`.
   */
  get entries(): S {
    return objectParts(this).shape as S;
  }

  /**
   * `custom()` of an object: the check gets the object once all its fields are valid. Its message goes under the key `_` of the
   * errors; `{ field }` reports it at one of the fields instead, where a form shows it. See `docs/validation.md#objects`.
   *
   * ```ts
   * r.object({ starts_at: r.string(), ends_at: r.string() }).custom((event) => event.ends_at > event.starts_at, { message: 'The end is before the start.', field: 'ends_at' })
   * ```
   */
  override custom(
    check:
      | CustomCheck<WithWhens<ShapeOutput<S>, ShapeOutput<When>>>
      | { readonly validate: CustomCheck<WithWhens<ShapeOutput<S>, ShapeOutput<When>>> },
    options?: RuleMessage | { readonly message?: RuleMessage; readonly field?: (keyof S | keyof When) & string },
  ): this {
    const { message, field } = typeof options === 'object' ? options : { message: options, field: undefined };

    return this.with(customStep(check, message, field));
  }

  /** Not on an object: put `.live()` on the field whose being taken is no secret — it throws here. */
  override live(this: typeof LIVE_ON_CONTAINER): never {
    throw new TypeError(LIVE_ON_CONTAINER);
  }

  /**
   * Fields checked only when `condition` holds for the fields the object always has and those of the `.when()`s before it, else
   * left out. Synchronous: a promise is a `TypeError`, and so is a truthy answer that is not `true` once the fields before it are
   * valid (the live validation of a body with an async field rule skips the block instead). An error it throws over valid fields passes on,
   * except in a live validation. See `docs/validation.md#objects`:
   *
   * ```ts
   * r.object({ kind: r.in(['person', 'company']) }).when((data) => data.kind === 'company', { vat: r.string().trim().required() })
   * ```
   */
  when<const W extends Shape>(
    condition: (data: WithWhens<ShapeOutput<S>, ShapeOutput<When>>) => boolean,
    fields: W,
  ): ObjectRule<S, MergeWhens<When, W>> {
    const parts = objectParts(this);

    return new ObjectRule(
      objectDefinition({ ...parts, whens: [...parts.whens, { condition, shape: fields }] }, this['~rule']),
    ) as never;
  }

  /**
   * `confirmation` (default `<field>_confirmation`) repeats `field` — reported on the confirmation field (where a form shows
   * it) once `field` itself is valid. In a live validation, a field whose async `transform()` did not run is compared too.
   */
  confirmed(field: keyof S & string, confirmation: string = `${field}_confirmation`): this {
    const parts = objectParts(this);

    return new ObjectRule(
      objectDefinition({ ...parts, confirmations: [...parts.confirmations, { field, confirmation }] }, this['~rule']),
    ) as this;
  }
}

/** Marks `r.localDateTime({ field })`: the object converts the field once the zone field is valid — `meta` is `{ zone }`. */
export const ZONE_FIELD = Symbol('marmeon.validation.zoneField');

const PARTS = new WeakMap<RuleDefinition, ObjectParts>();

/**
 * What a rule is marked with under `key` (`r.value(…, { meta: { [key]: … } })`) — through every rule made from it: `.nullable()`,
 * `.custom()`, `.transform()` … Undefined for anything else (another library's schema too).
 */
export function metaOf(rule: unknown, key: symbol): unknown {
  const definition = (rule as { readonly '~rule'?: RuleDefinition } | null | undefined)?.['~rule'];

  return definition?.meta?.[key];
}

/** What a rule holds besides its own checks — the rules inside it. */
export type RuleContents =
  | { readonly kind: 'object'; readonly fields: Shape; readonly conditional: readonly Shape[] }
  /** `separated`: `r.list()`, which also takes a comma-separated string and splits it while it validates. */
  | { readonly kind: 'list'; readonly item: Rule<any, any>; readonly separated?: true }
  | { readonly kind: 'union'; readonly options: readonly Rule<any, any>[] }
  /** `.optional()`, `.nullable()` or `.default()` of `rule`. */
  | { readonly kind: 'modified'; readonly rule: Rule<any, any> };

/** The contents of the rules that hold others, by their base (a rule made from it by `.custom()` or `.transform()` keeps the base). */
const CONTENTS = new WeakMap<object, RuleContents>();

/** Records what the rule of `base` holds — {@link contentsOf} reads it back. */
export function holding<T extends RuleDefinition>(definition: T, contents: RuleContents): T {
  CONTENTS.set(definition.base, contents);

  return definition;
}

/**
 * The rules inside `rule` — an object's fields, a list's item, a union's options, what `.optional()`/`.nullable()`/`.default()`
 * wrap — or undefined for a rule that holds none (and for another library's schema).
 */
export function contentsOf(rule: unknown): RuleContents | undefined {
  const base = (rule as { readonly '~rule'?: RuleDefinition } | null | undefined)?.['~rule']?.base;

  return base === undefined ? undefined : CONTENTS.get(base);
}

/** The size rules of a list (`.min()`, `.max()`, `.between()`): each tests a length. None for a rule that is no list. */
export function listSizesOf(rule: unknown): readonly engine.SizeGate[] {
  return (rule as { readonly '~rule'?: RuleDefinition } | null | undefined)?.['~rule']?.sizes ?? [];
}

function objectParts(rule: Rule<any, any>): ObjectParts {
  // The object's parts belong to its base; steps added later (`.custom()`) keep the base.
  const parts = PARTS.get(rule['~rule'].base as never);

  if (!parts) throw new TypeError('An object rule without its fields.');

  return parts;
}

/** An object's definition: its base builds the fields' rules; `previous` lends its steps (an object that had `.custom()` keeps it). */
export function objectDefinition(parts: ObjectParts, previous?: RuleDefinition): RuleDefinition {
  const rules = [...Object.values(parts.shape), ...parts.whens.flatMap((when) => Object.values(when.shape))];
  const async = rules.some((rule) => rule['~rule'].async);

  for (const when of parts.whens) {
    for (const rule of Object.values(when.shape)) {
      if (metaOf(rule, ZONE_FIELD) !== undefined)
        throw new TypeError(
          'r.localDateTime({ field }) reads the zone of another field — put it directly in an r.object({ … }) next to that field, not in .when(…).',
        );
    }
  }

  const zoned: engine.ZonedField[] = Object.entries(parts.shape).flatMap(([field, rule]) => {
    const zone = (metaOf(rule, ZONE_FIELD) as { readonly zone: string } | undefined)?.zone;

    if (zone === undefined) return [];
    if (!Object.hasOwn(parts.shape, zone))
      throw new TypeError(
        `r.localDateTime({ field: '${zone}' }) at '${field}': the object has no field '${zone}' — the zone is read from a field of the same object.`,
      );

    return [{ field, zone }];
  });
  const base = (context: BuildContext): Engine => {
    const entries = (shape: Shape, direct = false) =>
      Object.fromEntries(
        Object.entries(shape).map(([key, rule]) => [
          key,
          rule['~engine'](direct && zoned.some((item) => item.field === key) ? { ...context, zoneSibling: true } : context),
        ]),
      );
    const whens: ConditionalFields[] = parts.whens.map((when) => ({ condition: when.condition, entries: entries(when.shape) }));

    // Only a rule with an async part leaves a step out of a live validation, and a query's leaves an issue.
    const leavesOut = async && context.live && context.marksLeftOut !== true;

    return engine.objectEngine(entries(parts.shape, true), whens, parts.confirmations, async, zoned, {
      live: context.live,
      leavesOut,
    });
  };

  PARTS.set(base as never, parts);
  CONTENTS.set(base, { kind: 'object', fields: parts.shape, conditional: parts.whens.map((when) => when.shape) });
  const steps = previous?.steps ?? [];

  return {
    base,
    json: (side) => objectSchema(parts, side),
    steps,
    sizes: [],
    async: async || steps.some((s) => s.async),
    contextual: rules.some((rule) => rule['~rule'].contextual) || steps.some((s) => s.contextual),
    live: previous?.live ?? false,
    container: true,
    keepsEmpty: false,
    meta: previous?.meta ?? {},
  };
}

/**
 * An object's JSON Schema: its fields, those it requires, and no other key (the rule leaves other keys out). A field of a `.when()` is
 * never required, and a confirmation field (`.confirmed()`) is one the input has: whether the condition holds, and whether the two
 * fields match, is the rule's.
 */
function objectSchema(parts: ObjectParts, side: JsonSchemaSide): SchemaDraft {
  const properties: [string, JsonSchema][] = [];
  const required: string[] = [];
  const add = (key: string, schema: JsonSchema, merge: boolean): void => {
    const index = properties.findIndex(([name]) => name === key);

    if (index === -1) properties.push([key, schema]);
    else if (merge) properties[index] = [key, anyOf([properties[index]![1], schema])];
  };

  for (const [key, rule] of Object.entries(parts.shape)) {
    const field = describeRule(rule, side);

    add(key, field.schema(), false);
    if (!field.missing) required.push(key);
  }

  // A field both in the object and in a `.when()` passes the object's rule in any case; its output is either rule's.
  for (const when of parts.whens) {
    for (const [key, rule] of Object.entries(when.shape)) {
      add(key, describeRule(rule, side).schema(), side === 'output' || !Object.hasOwn(parts.shape, key));
    }
  }

  if (side === 'input') {
    for (const { field, confirmation } of parts.confirmations) {
      if (properties.some(([name]) => name === confirmation)) continue;
      add(confirmation, properties.find(([name]) => name === field)?.[1] ?? {}, false);
      if (required.includes(field)) required.push(confirmation);
    }
  }

  const draft = new SchemaDraft(side, {
    type: 'object',
    // From entries, never by assignment: a field named `__proto__` stays a field.
    properties: Object.fromEntries(properties) as JsonSchema,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  });

  if (parts.whens.length > 0) draft.leaves('when');
  if (side === 'input' && parts.confirmations.length > 0) draft.leaves('confirmed');

  return draft;
}

export function objectRule<S extends Shape>(shape: S): ObjectRule<S> {
  for (const [key, rule] of Object.entries(shape)) {
    if (!(rule instanceof Rule))
      throw new TypeError(
        `Field '${key}' is no rule of @marmeon/validation — r.object() takes rules (r.string(), r.integer() …).`,
      );
  }

  return new ObjectRule(objectDefinition({ shape, whens: [], confirmations: [] }));
}

// ——— JSON Schema ———

/** The JSON Schema of `rule` for one side, before the dialect: its base, then its sizes and steps in their order. */
export function describeRule(rule: unknown, side: JsonSchemaSide): SchemaDraft {
  if (!(rule instanceof Rule)) {
    throw new TypeError(
      'A JSON Schema is written from rules of @marmeon/validation: an object field or a list item is no such rule.',
    );
  }

  const definition = rule['~rule'];
  const draft = definition.json(side);

  for (const size of definition.sizes) size.json(draft);
  for (const item of definition.steps) item.json(draft);

  return draft;
}

function jsonSchemaOf(rule: Rule<any, any>, side: JsonSchemaSide, options: StandardJSONSchemaOptions | undefined): JsonSchema {
  const target: unknown = options?.target;
  const dialect = typeof target === 'string' && Object.hasOwn(DIALECTS, target) ? DIALECTS[target] : undefined;

  if (dialect === undefined) {
    const named = typeof target === 'string' ? JSON.stringify(target.slice(0, 64)) : String(typeof target);

    throw new RangeError(
      `A rule of @marmeon/validation writes JSON Schema for 'draft-2020-12' and 'draft-07', not for ${named}.`,
    );
  }

  // A copy through JSON: nothing of it is shared with the rule or another call (an `enum`, a confirmation's field), and a key named
  // `__proto__` stays a key.
  return JSON.parse(JSON.stringify({ $schema: dialect, ...describeRule(rule, side).schema() })) as JsonSchema;
}

/** What {@link toJsonSchema} gives for `R`: an object rule's schema always describes an object. */
export type JsonSchemaOf<R> = R extends ObjectRule<any, any> ? JsonSchema & { readonly type: 'object' } : JsonSchema;

/** The options of {@link toJsonSchema}. */
export interface ToJsonSchemaOptions {
  /** `'input'` (the default): what the rule takes. `'output'`: what a valid value becomes. */
  readonly io?: 'input' | 'output';
}

/**
 * The JSON Schema (draft 2020-12) of `rule`: what it takes (`io` defaults to `'input'`), or with `{ io: 'output' }` what a valid
 * value becomes. The schema describes, the rule decides: where it cannot say what the rule checks (`custom()`, `unique()` …), the
 * node names it under `x-marmeon-checks`. A copy every call, shared with nothing. Throws a `TypeError` for anything but a rule of
 * @marmeon/validation and for an option it does not know. See `docs/validation.md#json-schema`.
 *
 * ```ts
 * inputSchema: toJsonSchema(r.object({ number: r.integer().min(1) })),
 * ```
 */
export function toJsonSchema<R extends Rule<any, any>>(rule: R, options?: ToJsonSchemaOptions): JsonSchemaOf<R>;
export function toJsonSchema(rule: Rule<any, any>, options?: ToJsonSchemaOptions): JsonSchema {
  if (!(rule instanceof Rule)) {
    throw new TypeError(
      "toJsonSchema() takes a rule of @marmeon/validation (r.object({ … }), r.string() …). Another library's schema writes its own: ~standard.jsonSchema, where it has one.",
    );
  }

  if (options !== undefined) {
    const unknown =
      typeof options === 'object' && options !== null && !Array.isArray(options)
        ? Reflect.ownKeys(options).filter((key) => key !== 'io')
        : undefined;

    if (unknown === undefined || unknown.length > 0) {
      const named = unknown === undefined ? 'no options object' : `the option ${JSON.stringify(String(unknown[0]).slice(0, 64))}`;

      throw new TypeError(`toJsonSchema() takes { io: 'input' } or { io: 'output' }, got ${named}.`);
    }
  }

  const io = options?.io ?? 'input';

  if (io !== 'input' && io !== 'output') {
    throw new TypeError(
      `toJsonSchema() takes { io: 'input' } or { io: 'output' }, got ${JSON.stringify(String(io).slice(0, 64))}.`,
    );
  }

  return jsonSchemaOf(rule, io, { target: 'draft-2020-12' });
}
