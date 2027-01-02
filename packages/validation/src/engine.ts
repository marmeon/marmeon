// The engine under the rules: Valibot — inside this package only. Nothing here is public: no exported type names a
// Valibot type (an app's `.d.ts` would need `valibot` then — TS2742), so schemas leave this module as the opaque `Engine`.
import type { StandardIssue, StandardOptions, StandardResult } from '@marmeon/core';
import { translatable, type ValidationContext } from '@marmeon/router';
import { messageOf, NOT_LIVE } from '@marmeon/router/internal';
import * as v from 'valibot';
import { englishText, type TextKey } from './texts.ts';

/** A schema of the engine — opaque outside this module. */
export interface Engine {
  readonly '~engine': true;
}

/** What one validation builds its schema for. */
export interface BuildContext {
  /** The request's, when the router validates (`libraryOptions.marmeon`) — none for a config, a job or a schema on its own. */
  readonly request: ValidationContext | undefined;
  /** A live validation: rules that are not live (`unique`, `exists`, async `custom()`s and `transform()`s) do not run. */
  readonly live: boolean;
  /** `.live()` on this rule or one around it: its rules run in a live validation too. */
  readonly liveOptIn: boolean;
  /** The rule is a direct field of an object that converts it once the field named by its zone is valid (`r.localDateTime({ field })`). */
  readonly zoneSibling?: boolean;
  /** An async `transform()` without `.live()` ran before this step: what a check finds is not live. */
  readonly judgesLookup?: boolean;
  /** A live validation of a query: every step it leaves out leaves an issue, so the router knows that the query was not checked in full. */
  readonly marksLeftOut?: boolean;
}

/** A message for the engine: called with the issue it describes (`translatable()` leaves its key there). */
export type Message = (issue: object) => string;

// What the engine's objects are, loosely — Valibot's own types stay out of every signature.
type Schema = any;
type Dataset = { value: unknown; typed?: boolean; issues?: any[] };

/** The `marmeon.validation.<key>` message of a rule, with its parameters — English without a translator. */
export function message(key: TextKey, params?: Readonly<Record<string, unknown>>): Message {
  return translatable(`marmeon.validation.${key}`, params, englishText(key));
}

/** A type check's message: "required" for a missing value (undefined, null, a form's empty field), else `key` ("must be a number"). */
export function typeMessage(key: TextKey): Message {
  const required = message('required');
  const wrong = message(key);

  return (issue) => {
    const { input } = issue as { input?: unknown };

    return input == null || input === '' ? required(issue) : wrong(issue);
  };
}

/**
 * A message a rule is given: a translation key the request's translator knows, a text — or a message function, what
 * `translatable(key, params, english)` of @marmeon/router makes (a key with parameters: `{min}`).
 */
export type RuleMessage = string | Message;

/**
 * A message of the app: a translation key the request's translator knows, or a text — or a message function, whose answer stays as it is.
 * A promise it returns has its rejection taken.
 */
export function ownMessage(text: RuleMessage): Message {
  if (typeof text !== 'function') return translatable(text, undefined, text);

  return (issue) => {
    const own = text(issue);

    takeRejection(own);

    return own;
  };
}

/** A promise, of another realm (`node:vm`) too. Not every object with a `then`: a lazy query is a value, and calling its `then` runs it. */
function isPromise(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;

  try {
    return value instanceof Promise || Object.prototype.toString.call(value) === '[object Promise]';
  } catch {
    return false; // a proxy's trap or a `Symbol.toStringTag` getter that throws
  }
}

/**
 * Whether `value` is a promise; its rejection is taken. SECURITY: for a promise of an app's function that nobody awaits. Its rejection would
 * end the process and print the error, whose text may quote the value. The handler goes on through `Promise.prototype.then`, since a promise's own `then`
 * may be replaced. A class that keeps the real request in an inner promise behind its own `then` cannot be reached.
 */
export function takeRejection(value: unknown): boolean {
  if (!isPromise(value)) return false;
  const promise = value as object;
  const own = Object.getOwnPropertyDescriptor(promise, 'constructor');
  let shadowed = false;

  // `then` builds its answer with the `constructor`: a subclass's would run again and start its work a second time.
  try {
    Object.defineProperty(promise, 'constructor', { value: Promise, configurable: true });
    shadowed = true;
  } catch {
    // Frozen.
  }

  try {
    Promise.prototype.then.call(promise, undefined, () => {});
  } catch {
    // Only calls itself a promise.
  } finally {
    if (shadowed) {
      if (own) Object.defineProperty(promise, 'constructor', own);
      else delete (promise as { constructor?: unknown }).constructor;
    }
  }

  return true;
}

/** Whether `await` would wait for `value`; a promise's rejection is taken. `then` is read, never called; a getter's error goes to the caller. */
function isAwaitable(value: unknown): boolean {
  return takeRejection(value) || typeof (value as { then?: unknown } | null | undefined)?.then === 'function';
}

/** `message`, and the issue says its rule is not live — a live validation drops it even if the rule ran. */
export function notLive(message: Message): Message {
  return (issue) => {
    Object.defineProperty(issue, NOT_LIVE, { value: true, configurable: true });

    return message(issue);
  };
}

// The issues that stand for a value that was not computed: a transform that did not run, a list that was not read to its
// end. SECURITY: not told by NOT_LIVE, which a failed `unique()` carries on a submit too — a union must take that one for a refusal.
const NOT_RUN = new WeakSet<object>();

/** In the place of an async `transform()` a live validation leaves out, and of what follows it: an issue the router drops. */
export function notRun(): Engine {
  const describe = notLive(message('custom'));

  return v.rawCheck(({ addIssue }) => {
    addIssue({
      message: (issue: object) => {
        NOT_RUN.add(issue);

        return describe(issue);
      },
    } as never);
  }) as unknown as Engine;
}

// What a `.when()` block wrote: the app's own object, maybe (a constant its transform() returned, shared between requests).
const FROM_BLOCK = new WeakSet<object>();

// What reading a hidden value throws, told by identity from an error of the app's condition.
const NOT_COMPUTED = new Error('The value was not computed in this live validation.');

/** Reading `holder[key]` throws from now on. */
function hide(holder: object, key: PropertyKey): void {
  Object.defineProperty(holder, key, {
    configurable: true,
    enumerable: true,
    get() {
      throw NOT_COMPUTED;
    },
  });
}

/**
 * The value `issue` stands for is not there: reading it in `output` throws, so a condition over it does not hold. SECURITY:
 * the raw value left in its place would answer a condition, differently from what the lookup would have. The walk goes only
 * into containers the engine built: a getter must never land on an app's object. A block's value may have replaced the one
 * the issue's path leads into, so the walk hides that value as a whole.
 */
function hideNotRun(output: object, issue: any): void {
  if (!NOT_RUN.has(issue)) return;
  const path: readonly { key: PropertyKey }[] = issue.path ?? [];
  let holder = output;

  for (const [index, { key }] of path.entries()) {
    // Never a plain read: a getter may be there already.
    const next: unknown = Object.getOwnPropertyDescriptor(holder, key)?.value;

    if (index < path.length - 1 && typeof next === 'object' && next !== null && !FROM_BLOCK.has(next)) {
      holder = next;
      continue;
    }

    hide(holder, key);

    return;
  }
}

/**
 * How the rules validate: the first problem of a field only — what a form shows next to the field. `abortEarly` is said, because an
 * app's `setGlobalConfig()` on the same copy of Valibot would count here otherwise: one wrong field would leave the others unread.
 */
const CONFIG = { abortEarly: false, abortPipeEarly: true } as const;

/**
 * One validation of a rule (its `~standard.validate`): builds the engine's schema for this call — with the request the router
 * hands over in `libraryOptions.marmeon` — and answers with plain Standard Schema issues: paths as keys, messages with the
 * field's name. Synchronous unless the rule has an async part (a `.unique()`, an async `.custom()`).
 */
export function validate(
  build: (context: BuildContext) => Engine,
  async: boolean,
  value: unknown,
  options: StandardOptions | undefined,
): StandardResult<unknown> | Promise<StandardResult<unknown>> {
  const request = requestOf(options);
  const live = (options?.libraryOptions?.marmeon as { live?: unknown } | null | undefined)?.live === true;
  // Only the router's query says live without a request.
  const schema: Schema = build({ request, live, liveOptIn: false, marksLeftOut: live && request === undefined });

  if (async) return v.safeParseAsync(schema, value, CONFIG).then((result) => standardResult(result, live));

  return standardResult(v.safeParse(schema, value, CONFIG), live);
}

function requestOf(options: StandardOptions | undefined): ValidationContext | undefined {
  const marmeon = options?.libraryOptions?.marmeon;

  return typeof marmeon === 'object' && marmeon !== null && typeof (marmeon as ValidationContext).resolve === 'function'
    ? (marmeon as ValidationContext)
    : undefined;
}

function standardResult(
  result: { success: boolean; output: unknown; issues?: readonly any[] },
  live: boolean,
): StandardResult<unknown> {
  if (result.success) return { value: result.output };
  const issues = result.issues ?? [];
  // On a submit, what stands for an unread list is not told (a live validation drops it by NOT_LIVE). The fallback is defensive,
  // no input reaches it: a refusal must never become an empty list.
  const told = live ? issues : issues.filter((issue) => !NOT_RUN.has(issue));

  return { issues: (told.length > 0 ? told : issues).map(standardIssue) };
}

/** A plain issue: `path` as keys (`['links', 0, 'url']`), what the rule left on it (its key, "not live"), the field named. */
function standardIssue(issue: any): StandardIssue {
  const path: PropertyKey[] | undefined = issue.path?.map((item: { key: PropertyKey }) => item.key);
  const plain: { message: string; path?: PropertyKey[] } = path ? { message: issue.message, path } : { message: issue.message };

  for (const symbol of Object.getOwnPropertySymbols(issue))
    Object.defineProperty(plain, symbol, { value: issue[symbol], configurable: true });
  // A field reads as words (password_confirmation → "password confirmation").
  plain.message = messageOf(plain);

  return plain;
}

// ——— Types ———

const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** A number, or a string that spells one in decimal (what a form or a URL sends) — finite. */
export function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && NUMBER.test(value)) {
    const number = Number(value);

    return Number.isFinite(number) ? number : undefined;
  }

  return undefined;
}

const TRUE = new Set<unknown>([true, 1, '1', 'true', 'on', 'yes']);
const FALSE = new Set<unknown>([false, 0, '0', 'false', 'off', 'no']);

/** true/false, and what forms and URLs say for them (`1`, `on`, `yes` …). */
export function toBoolean(value: unknown): boolean | undefined {
  return TRUE.has(value) ? true : FALSE.has(value) ? false : undefined;
}

/** A type, and its transformation: `check` says whether the value is one, `convert` makes it the rule's output. */
export function typed(
  key: TextKey,
  check: (value: unknown) => boolean,
  convert?: (value: any) => unknown,
  describe: Message = typeMessage(key),
): Engine {
  const base = v.custom(check, describe);

  return (convert ? v.pipe(base, v.transform(convert)) : base) as unknown as Engine;
}

/**
 * `engine`, run for a field an object does not get too (with `undefined`) — so its own message says what is missing, not the
 * object's "required" (`accepted`: an unticked checkbox sends nothing).
 */
export function runsWhenMissing(engine: Engine): Engine {
  return { ...(engine as Schema), type: 'optional', default: () => undefined } as unknown as Engine;
}

/**
 * A value of a type of the caller's own (`r.value()`): `check` answers what is wrong with it — a message — or nothing. It runs for a
 * missing value too (`undefined`), so the check says what missing means. The value is the output as it is.
 */
export function valueEngine(test: (value: unknown) => RuleMessage | undefined | void): Engine {
  return runsWhenMissing(
    v.pipe(
      v.unknown(),
      v.rawCheck(({ dataset, addIssue }) => {
        const answer = test(dataset.value);

        if (isAwaitable(answer)) {
          throw new TypeError(
            'An r.value() check returned a Promise — it is synchronous: check the value, or add an async .custom() after it.',
          );
        }

        if (answer !== undefined) addIssue({ message: ownMessage(answer as RuleMessage) } as never);
      }),
    ) as unknown as Engine,
  );
}

/** A string — never one with a NUL character (Postgres refuses it: a 500 instead of a 422). */
export function stringEngine(): Engine {
  return typed('string', (value) => typeof value === 'string' && !value.includes('\0'));
}

/** How many items of a list are checked at once when their rules are asynchronous (a database rule asks one query per item). */
export const ITEM_CONCURRENCY = 8;

/** A check on a list's size, run before any item. */
export interface SizeGate {
  readonly test: (size: number) => boolean;
  readonly message: Message;
}

/**
 * A list takes no further entry once this many problems are found: those in the entries of all lists of the input together, and
 * those a `custom()` answers as a list, also outside a list. A running asynchronous list still finishes at most
 * {@link ITEM_CONCURRENCY} entries. A union's option counts its own, and stops at its first problem once the options that lost
 * have used up the count too.
 */
export const MAX_LIST_ISSUES = 1000;

// Valibot creates the config anew for every parse and hands it unchanged to every schema of it (a union's options get a copy, see
// `unionEngine`), so what is kept on it, or keyed by it, belongs to one validation.
interface Config {
  /** The config of the whole validation, on the copy a union's options run with. */
  whole?: Config;
  /** The config around a union, on that copy. */
  outer?: Config;
  /** The problems found so far. A set: an outer list sees those of an inner one again, and asynchronous entries interleave. */
  found?: Set<object> | undefined;
  /** On the whole validation's config: the problems found anywhere, in options that lost too, up to the limit. */
  spent?: Set<object>;
  /** On a union's copy: the option running has a problem of its own, so it does not fit whatever else it holds. */
  lost?: boolean;
}

// The validations whose item check rejected: no list of them takes another item (each would be one more query nobody awaits).
const rejected = new WeakSet<object>();

const wholeOf = (config: Config): Config => config.whole ?? config;

const isSpent = (config: Config): boolean => (wholeOf(config).spent?.size ?? 0) >= MAX_LIST_ISSUES;

/**
 * Whether the count is full here or around a union this is in — or it is spent and this is in an option that is lost already,
 * where reading on cannot change what is valid. Without the second, every option of every union collects up to the limit again,
 * and unions in unions multiply it.
 */
function isFull(config: Config): boolean {
  const spent = isSpent(config);

  for (let at: Config | undefined = config; at; at = at.outer) {
    if (at.found && at.found.size >= MAX_LIST_ISSUES) return true;
    if (spent && at.outer && at.lost) return true;
  }

  return false;
}

function count(config: Config, issues: readonly object[] | undefined): void {
  if (!issues) return;
  const found = (config.found ??= new Set());
  const spent = (wholeOf(config).spent ??= new Set());

  for (const issue of issues) {
    found.add(issue);
    if (NOT_RUN.has(issue)) continue;
    config.lost = true;
    if (spent.size < MAX_LIST_ISSUES) spent.add(issue);
  }
}

/**
 * `entry`, a field of an object: inside a union, its problem marks the option lost, so the lists after it (and in a condition's
 * block) need not be read once the count is spent. Seen there: the fields of an object and what lists and `custom()` lists find;
 * not a check on an object or list as a whole, nor a single value's `custom()` outside an object.
 */
function markingField(entry: Schema): Schema {
  return {
    ...entry,
    '~run'(dataset: Dataset, config: Config) {
      const result = entry['~run'](dataset, config);

      if (config.outer === undefined) return result;

      return result instanceof Promise ? result.then((settled) => mark(settled, config)) : mark(result, config);
    },
  };
}

function mark(result: Dataset, config: Config): Dataset {
  if (result.issues?.some((issue) => !NOT_RUN.has(issue))) config.lost = true;

  return result;
}

const describeUnread = notLive(message('custom'));

/**
 * SECURITY: a list that was not read to its end carries a problem of its own. Without it, a list that starts when the count is
 * full would come back short and without a problem, and its `custom()`, `transform()` or `.default()` would take it for complete.
 * The problem is in `NOT_RUN`, so a condition that reads the list does not hold.
 */
function leaveUnread(dataset: Dataset): void {
  const issue = { kind: 'validation', type: 'unread', input: undefined, expected: null, received: 'unknown', message: '' };

  issue.message = describeUnread(issue);
  NOT_RUN.add(issue);
  (dataset.issues ??= []).push(issue);
}

/**
 * The items of a list, until the input is full of problems; asynchronous ones at most {@link ITEM_CONCURRENCY} at a time — issues
 * and paths as Valibot's own `array` and `arrayAsync` give them.
 */
function itemsEngine(item: Schema, async: boolean): Schema {
  const base = v.array(item, typeMessage('array'));
  const take = (dataset: Dataset, input: unknown[], key: number, result: Dataset): void => {
    if (result.issues) {
      const pathItem = { type: 'array', origin: 'value', input, key, value: input[key] };

      for (const issue of result.issues) {
        if (issue.path) issue.path.unshift(pathItem);
        else issue.path = [pathItem];
        dataset.issues?.push(issue);
      }

      if (!dataset.issues) dataset.issues = result.issues;
    }

    if (!result.typed) dataset.typed = false;
    (dataset.value as unknown[]).push(result.value);
  };

  return {
    ...base,
    async,
    '~run'(dataset: Dataset, config: Config) {
      const input = dataset.value;

      if (!Array.isArray(input)) return base['~run'](dataset as never, config as never);
      dataset.typed = true;
      dataset.value = [];
      let next = 0;

      if (!async) {
        while (next < input.length && !isFull(config)) {
          const key = next++;
          const result: Dataset = item['~run']({ value: input[key] }, config);

          count(config, result.issues);
          take(dataset, input, key, result);
        }

        if (next < input.length) leaveUnread(dataset);

        return dataset;
      }

      // One slot per started item, so a long list that is not read costs nothing.
      const results: Dataset[] = [];
      const more = () => next < input.length && !isFull(config) && !rejected.has(wholeOf(config));
      const step = async () => {
        const key = next++;

        try {
          results[key] = await item['~run']({ value: input[key] }, config);
        } catch (error) {
          rejected.add(wholeOf(config));
          throw error;
        }

        count(config, results[key]!.issues);
      };
      const worker = async () => {
        while (more()) await step();
      };

      return (async () => {
        // In a union with the count spent, one entry first: if it is wrong, the option is lost and seven more are not started.
        if (config.outer !== undefined && isSpent(config) && more()) await step();
        await Promise.all(Array.from({ length: Math.min(ITEM_CONCURRENCY, input.length - next) }, worker));
        for (const [key, result] of results.entries()) take(dataset, input, key, result);
        if (next < input.length) leaveUnread(dataset);

        return dataset;
      })();
    },
  };
}

/**
 * A list of `item`s. `sizes` run on the list before its first item does — a rule that asks the database per item must not run
 * for a list that is too long anyway. Asynchronous items are checked {@link ITEM_CONCURRENCY} at a time, and no item starts once
 * the count of {@link MAX_LIST_ISSUES} is full.
 */
export function arrayEngine(item: Engine, async: boolean, sizes: readonly SizeGate[] = []): Engine {
  const items = itemsEngine(item, async);

  if (sizes.length === 0) return items as unknown as Engine;
  const gates = sizes.map(({ test, message }) => v.check((value: unknown[]) => test(value.length), message));
  const head = v.custom((value) => Array.isArray(value), typeMessage('array'));

  return (async ? v.pipeAsync(head, ...gates, items) : v.pipe(head, ...gates, items)) as unknown as Engine;
}

export function unionEngine(options: readonly Engine[], async: boolean): Engine {
  // Each option counts from zero on a config of the union's own: the problems of an option that did not fit are no problems of
  // the input.
  // An option whose only problems are values that were not computed decides the union, as a valid one would: no later option
  // is asked. It passes for typed there, and gets its issues back afterwards.
  const undecided = (result: Dataset) =>
    result.issues?.every((issue) => NOT_RUN.has(issue)) ? { value: result.value, typed: true, notRun: result.issues } : result;
  const counted = (options as readonly Schema[]).map((option) => ({
    ...option,
    '~run'(dataset: Dataset, config: Config) {
      config.found = undefined;
      config.lost = false;
      const result = option['~run'](dataset, config);

      return async ? (async () => undecided(await result))() : undecided(result);
    },
  }));
  const union: Schema = async ? v.unionAsync(counted, typeMessage('union')) : v.union(counted, typeMessage('union'));
  const decide = ({ notRun: left, ...result }: any, config: Config) => {
    const decided = left ? { ...result, issues: left } : result;

    // A union's issue holds every issue of every option, which nobody reads: too much to keep for a long list.
    for (const issue of decided.issues ?? []) issue.issues = undefined;
    count(config, decided.issues);

    return decided;
  };

  return {
    ...union,
    '~run'(dataset: Dataset, config: Config) {
      const result = union['~run'](dataset, { ...config, whole: wholeOf(config), outer: config, found: undefined });

      return async ? (async () => decide(await result, config))() : decide(result, config);
    },
  } as unknown as Engine;
}

/** A comma-separated list (`a@x.io, b@x.io`) or a list — each item checked by `item`. */
export function listEngine(item: Engine, async: boolean, sizes: readonly SizeGate[] = []): Engine {
  const split = (value: string | unknown[]) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part !== '')
      : value;
  const base = v.custom((value) => typeof value === 'string' || Array.isArray(value), typeMessage('array'));

  return (async
    ? v.pipeAsync(base, v.transform(split), arrayEngine(item, true, sizes) as Schema)
    : v.pipe(base, v.transform(split), arrayEngine(item, false, sizes) as Schema)) as unknown as Engine;
}

// ——— Objects ———

export interface ConditionalFields {
  readonly condition: (data: any) => boolean;
  readonly entries: Readonly<Record<string, Engine>>;
}

/** A field holding a local date and time, and the field that names its zone: converted once both are valid. */
export interface ZonedField {
  readonly field: string;
  readonly zone: string;
}

export interface Confirmation {
  readonly field: string;
  readonly confirmation: string;
}

/** What of the validation decides how a `.when()` condition is judged. */
interface ConditionMode {
  /** A live validation: a condition that throws only leaves its block out. */
  readonly live: boolean;
  /** A live validation that leaves async checks out without an issue: so does a truthy answer that is not `true`. */
  readonly leavesOut: boolean;
}

/**
 * An object of fields: keys the shape does not name are left out. Conditional fields (`when`) are checked when their condition
 * holds for the fields the object always has and those of the `when`s before it, confirmations (`confirmed`) once their field is valid (in a live validation, a field whose async `transform()` did not run is compared too) — both alongside the other fields'
 * problems, not after them.
 */
export function objectEngine(
  entries: Readonly<Record<string, Engine>>,
  whens: readonly ConditionalFields[],
  confirmations: readonly Confirmation[],
  async: boolean,
  zoned: readonly ZonedField[],
  mode: ConditionMode,
): Engine {
  const fields = Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, markingField(entry as Schema)]));
  // Valibot's object lets an array through (an array is an object in JavaScript); a JSON array is not the object a form or body means.
  const shape: Schema = async ? v.objectAsync(fields, typeMessage('object')) : v.object(fields, typeMessage('object'));
  const notArray = v.custom((value) => !Array.isArray(value), typeMessage('object'));
  const base: Schema = async ? v.pipeAsync(notArray, shape) : v.pipe(notArray, shape);

  if (whens.length === 0 && confirmations.length === 0 && zoned.length === 0) return base as unknown as Engine;

  return {
    ...base,
    '~run'(dataset: Dataset, config: unknown) {
      const input = dataset.value;
      const result = base['~run'](dataset, config);

      if (!async) return afterObject(result, input, whens, confirmations, zoned, config, false, mode);

      return (async () => afterObject(await result, input, whens, confirmations, zoned, config, true, mode))();
    },
  } as unknown as Engine;
}

function afterObject(
  dataset: Dataset,
  input: unknown,
  whens: readonly ConditionalFields[],
  confirmations: readonly Confirmation[],
  zoned: readonly ZonedField[],
  config: unknown,
  async: boolean,
  mode: ConditionMode,
): Dataset | Promise<Dataset> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return dataset; // the type's issue is there already
  const fields = input as Record<string, unknown>;
  const output = dataset.value as Record<string, unknown>;
  // The fields of the blocks whose condition read a value that was not computed: whether they apply is not known.
  const unknown = new Set<string>();
  const holds = ({ condition, entries }: ConditionalFields): boolean => {
    let answer: unknown;

    try {
      answer = condition(output);
    } catch (error) {
      if (error === NOT_COMPUTED) {
        for (const key of Object.keys(entries)) {
          // SECURITY: or a later condition would read the block's fields as left out, which the lookup may contradict.
          hide(output, key);
          unknown.add(key);
        }
      } else if (!mode.live && dataset.issues === undefined) {
        // Nothing was refused, so "does not hold" would pass the input without the block's fields.
        throw error;
      }

      // Over a value that may be unchecked (a field with an issue, a live validation): it does not hold.
      return false;
    }

    // Taken for "does not hold", it would switch the block's required fields off in silence.
    if (isAwaitable(answer))
      throw new TypeError('The condition of .when() returned a Promise — it is synchronous: return true or false from the data.');

    // A correct condition may answer with what the visitor sent, and throwing would let any visitor cause a 500: a field with an
    // issue keeps its raw value (the validation fails anyway), and the live validation of a body leaves async checks out without one.
    if (answer && answer !== true && !mode.leavesOut && dataset.issues === undefined) {
      // The type only: the value may be the visitor's input.
      throw new TypeError(
        `The condition of .when() returned a value of type ${typeof answer} — only true and false count: return a comparison or Boolean(…).`,
      );
    }

    return answer === true;
  };
  const take = (results: { key: string; result: Dataset }[]): void => {
    for (const { key, result } of results) {
      if (result.issues) {
        for (const issue of result.issues) {
          const item = { type: 'object', origin: 'value', input, key, value: fields[key] };

          if (issue.path) issue.path.unshift(item);
          else issue.path = [item];
          (dataset.issues ??= []).push(issue);
          if (!NOT_RUN.has(issue)) (config as Config).lost = true;
          // SECURITY: never below the block's own key. What is there is the object's own rule's, which an app may hold.
          if (NOT_RUN.has(issue)) hide(output, key);
        }

        // A value that was only not computed is no wrong type: a union around the object still takes its other issues.
        if (result.issues.some((issue) => !NOT_RUN.has(issue))) dataset.typed = false;
      } else if (result.value !== undefined) {
        if (typeof result.value === 'object' && result.value !== null) FROM_BLOCK.add(result.value);
        // At once: the condition of the next block reads it. Defined, not assigned: a block may repeat a hidden field.
        Object.defineProperty(output, key, { value: result.value, writable: true, enumerable: true, configurable: true });
      }
    }
  };

  if (whens.length > 0) for (const issue of dataset.issues ?? []) hideNotRun(output, issue);
  const run = (key: string, schema: Engine) => (schema as Schema)['~run']({ value: fields[key] }, config);
  const finish = (): Dataset => {
    const unconverted: string[] = [];

    for (const { field, zone } of zoned) {
      const failed = (key: string) => unknown.has(key) || dataset.issues?.some((issue) => issue.path?.[0]?.key === key) === true;

      if (unknown.has(field)) {
        unconverted.push(field); // a later block may have written the text over the hidden field
        continue;
      }

      if (failed(field) || typeof output[field] !== 'string') continue; // not valid yet, or left out
      const zoneNotComputed =
        unknown.has(zone) || dataset.issues?.some((issue) => issue.path?.[0]?.key === zone && NOT_RUN.has(issue)) === true;

      if (zoneNotComputed) {
        unconverted.push(field);
        continue;
      }

      if (failed(zone)) continue;
      const zoneValue = output[zone];

      if (zoneValue === undefined || zoneValue === null) {
        addIssue(dataset, input, zone, message('required'), 'required'); // an optional zone left empty while the time is filled
        continue;
      }

      const instant = zonedInstant(output[field], zoneValue);

      if (instant !== undefined) output[field] = instant;
      else if (!isTimeZone(zoneValue)) addIssue(dataset, input, zone, message('time_zone'), 'time_zone');
      else addIssue(dataset, input, field, message('local_date_time'), 'local_date_time'); // a time beyond years 1–9999 in that zone
    }

    // Or an object around would read the text as sent, which no submit hands it. After the loop: a date may be another one's zone.
    for (const field of unconverted) hide(output, field);

    for (const { field, confirmation } of confirmations) {
      // The field itself is not valid yet. One that was only not computed is still compared: confirmed() reads what was sent.
      if (unknown.has(field)) continue; // a skipped block repeats it: whether it is valid is not known
      if (dataset.issues?.some((issue) => issue.path?.[0]?.key === field && !NOT_RUN.has(issue))) continue;
      if (fields[confirmation] !== fields[field]) addIssue(dataset, input, confirmation, message('confirmed'));
    }

    return dataset;
  };

  if (!async) {
    for (const when of whens) {
      if (holds(when)) take(Object.entries(when.entries).map(([key, schema]) => ({ key, result: run(key, schema) })));
    }

    return finish();
  }

  return (async () => {
    for (const when of whens) {
      // Each field starts inside its own async function: one that throws at once must not leave the promises of the others without a handler.
      if (holds(when))
        take(
          await Promise.all(Object.entries(when.entries).map(async ([key, schema]) => ({ key, result: await run(key, schema) }))),
        );
    }

    return finish();
  })();
}

/** An issue of the object at `key` — what the engine's own issues look like. */
function addIssue(dataset: Dataset, input: unknown, key: string, describe: Message, type = 'confirmed'): void {
  const value = (input as Record<string, unknown>)[key];
  const issue: Record<string, unknown> = {
    kind: 'validation',
    type,
    input: value,
    expected: null,
    received: typeof value,
    message: '',
    path: [{ type: 'object', origin: 'value', input, key, value }],
  };

  issue.message = describe(issue);
  dataset.typed = false;
  (dataset.issues ??= []).push(issue);
}

// ——— Modifiers ———

export interface Modifier {
  /** A missing value is fine — `undefined`, or the default when there is one (`default()` is optional too). */
  readonly optional: boolean;
  readonly nullable: boolean;
  /** `.default(value)`: what a missing value becomes (a copy of it, for an object or a list). */
  readonly fallback?: { readonly value: unknown } | undefined;
  /** `''` is a value of the rule (a string's, an `r.in()` that lists it) — never "missing". */
  readonly keepsEmpty: boolean;
}

/**
 * `.optional()`, `.nullable()`, `.default()`: what a missing value is. An empty string ("by type"): a value where the rule
 * takes it — a string (a page builder's subtitle somebody cleared on purpose is `''`, not missing), an `r.in()` that lists `''` —;
 * where it never can be one (a number, a boolean, an e-mail address, a date, a list …) it is a form's empty field and counts as
 * missing: `null` where the rule is nullable and has no default, else undefined (the default).
 */
export function modifiedEngine(inner: Engine, { optional, nullable, fallback, keepsEmpty }: Modifier, async: boolean): Engine {
  const schema = inner as Schema;

  return {
    kind: 'schema',
    // What an object asks of a field it does not get: an optional one may be left out (and a default is filled in).
    type: optional ? (nullable ? 'nullish' : 'optional') : 'nullable',
    reference: modifiedEngine,
    expects: schema.expects,
    async,
    default: fallback !== undefined ? () => undefined : undefined,
    '~run'(dataset: Dataset, config: unknown) {
      let value = dataset.value;

      if (value === '' && !keepsEmpty) {
        value = nullable && fallback === undefined ? null : undefined;
      }

      if (value === undefined && optional) {
        dataset.typed = true;
        dataset.value = fallback === undefined ? undefined : copy(fallback.value);

        return dataset;
      }

      if (value === null && nullable) {
        dataset.typed = true;
        dataset.value = null;

        return dataset;
      }

      dataset.value = value;

      return schema['~run'](dataset, config);
    },
  } as unknown as Engine;
}

function copy<T>(value: T): T {
  return typeof value === 'object' && value !== null ? structuredClone(value) : value;
}

// ——— Steps ———

export function pipeEngine(base: Engine, items: readonly Engine[], async: boolean): Engine {
  if (items.length === 0) return base;

  return (async
    ? v.pipeAsync(base as Schema, ...(items as Schema[]))
    : v.pipe(base as Schema, ...(items as Schema[]))) as unknown as Engine;
}

export function check(test: (value: any) => boolean, describe: Message): Engine {
  return v.check(test, describe) as unknown as Engine;
}

export function checkAsync(test: (value: any) => Promise<boolean>, describe: Message): Engine {
  return v.checkAsync(test, describe) as unknown as Engine;
}

export function transform(convert: (value: any) => unknown, async: boolean): Engine {
  if (async) return v.transformAsync(async (value) => convert(value)) as unknown as Engine;

  return v.transform((value) => {
    const converted = convert(value);

    // A check after it would judge the promise, not the value.
    if (isAwaitable(converted)) {
      throw new TypeError(
        'A .transform() function returned a Promise — write it as an async function (async (value) => …), then the rule validates asynchronously.',
      );
    }

    return converted;
  }) as unknown as Engine;
}

/** A string cleaned by the app's `convert` — a program error (`TypeError`) when it answers anything else. */
export function normalize(convert: (value: string) => string): Engine {
  return v.transform((value: string) => {
    const cleaned: unknown = convert(value);

    if (typeof cleaned !== 'string') {
      const got = takeRejection(cleaned)
        ? 'a Promise — a function that waits belongs in transform(), written as async'
        : cleaned === null
          ? 'null'
          : typeof cleaned;

      throw new TypeError(`normalize() takes a function that returns a string, got ${got}.`);
    }

    return cleaned;
  }) as unknown as Engine;
}

/** What `normalize()` made of a string is still no string with a NUL character: the result goes to the same checks and to the database. */
export const withoutNul = (): Engine =>
  v.check((value: string) => !value.includes('\0'), typeMessage('string')) as unknown as Engine;

/**
 * The pattern of a Valibot format as a JSON Schema writes it (`pattern`, no flags): undefined where the format needs a flag other than
 * `u`, which a schema has no way to say.
 */
function patternOf(requirement: RegExp): string | undefined {
  return requirement.flags.replace('u', '') === '' ? requirement.source : undefined;
}

/** The patterns `email()` and `isoTimestamp()` check, read from Valibot's own formats so the schema cannot drift from them. */
export const EMAIL_PATTERN = patternOf(v.email('').requirement);
export const ISO_TIMESTAMP_PATTERN = patternOf(v.isoTimestamp('').requirement);

export const trim = (): Engine => v.trim() as unknown as Engine;
export const toLowerCase = (): Engine => v.toLowerCase() as unknown as Engine;
export const email = (): Engine => v.email(message('email')) as unknown as Engine;
export const uuid = (): Engine => v.uuid(message('uuid')) as unknown as Engine;
export const isoTimestamp = (): Engine => v.isoTimestamp(message('iso_timestamp')) as unknown as Engine;

/** A pattern the value must match — never a stateful one (`g`/`y` would make `test()` remember where it stopped). */
export function regex(pattern: RegExp, describe: Message): Engine {
  return v.regex(new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')), describe) as unknown as Engine;
}

/** A segment of a {@link CheckIssue} path: an index of a list or a key of an object. */
export type PathSegment = string | number;

/**
 * An error of a `.custom()` check below the rule's value: `path` leads from the value to the part that is wrong (`['content', 1]`),
 * `[]` is the value itself. See `docs/validation.md#custom`.
 */
export interface CheckIssue<Path extends readonly PathSegment[] = readonly []> {
  readonly path: Path;
  readonly message: RuleMessage;
}

/**
 * What a `.custom()` check answers: `false` — its message; a string — that message (a key or a text); a {@link CheckIssue} or a list
 * of them — a message at a path below the value; else valid.
 */
export type CheckAnswer<Path extends readonly PathSegment[] = readonly []> =
  | boolean
  | string
  | void
  | undefined
  | CheckIssue<Path>
  | readonly CheckIssue<Path>[];

/** The most segments of a check's path that count (more are cut off: the answer is a message, not a data structure). */
const MAX_PATH = 32;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function allowedSegment(segment: unknown): segment is PathSegment {
  if (typeof segment === 'number') return Number.isSafeInteger(segment) && segment >= 0;

  return typeof segment === 'string' && segment !== '' && !segment.includes('.') && !FORBIDDEN_KEYS.has(segment);
}

type PathItem = { type: 'object' | 'array'; origin: 'value'; input: unknown; key: PathSegment; value: unknown };

/**
 * The Valibot path items of `path` below `value`. Cut off at the first segment that is not allowed (the message stays at the longest
 * allowed prefix — an answer built from a client's input must not become an error), at the 32nd, and where the value has no such part.
 */
function pathItems(value: unknown, path: unknown): PathItem[] {
  const items: PathItem[] = [];

  if (!Array.isArray(path)) return items;
  let current = value;
  const segments = path.slice(0, MAX_PATH);

  for (const [index, segment] of segments.entries()) {
    if (!allowedSegment(segment) || typeof current !== 'object' || current === null) break;
    const list = Array.isArray(current);
    // The last key of an object may be a missing one (an optional field that is absent), as the `field` option reports it — never one the
    // object inherits (`toString`): an error map would find a function there.
    const missingOk = !list && index === segments.length - 1 && typeof segment === 'string';

    if (
      list
        ? typeof segment !== 'number' || segment >= (current as unknown[]).length
        : !Object.hasOwn(current, segment) && !(missingOk && !(segment in current))
    )
      break;
    const next = Object.hasOwn(current, segment) ? (current as Record<PathSegment, unknown>)[segment] : undefined;

    items.push({ type: list ? 'array' : 'object', origin: 'value', input: current, key: segment, value: next });
    current = next;
  }

  return items;
}

/**
 * `.custom()`: a check of the value that may name its own message; an async one awaits. `offline`: its issues say the rule is not
 * live (an async check without `.live()`).
 */
export function customCheck(
  test: (value: any) => CheckAnswer<readonly PathSegment[]> | Promise<CheckAnswer<readonly PathSegment[]>>,
  describe: Message,
  async: boolean,
  offline: boolean,
  field?: string,
): Engine {
  type Info = { message: Message; path?: unknown[] };
  const report = (
    answer: CheckAnswer<readonly PathSegment[]>,
    dataset: Dataset,
    config: Config,
    addIssue: (info: Info) => void,
  ) => {
    const { value } = dataset;
    const own = (text: Message) => (offline ? notLive(text) : text);
    // `field`: an object's check reports at one of its fields, as the engine's own issues for a field do — whether or not it is there.
    const fieldPath =
      field === undefined
        ? {}
        : {
            path: [
              { type: 'object', origin: 'value', input: value, key: field, value: (value as Record<string, unknown>)[field] },
            ],
          };

    if (answer === false) addIssue({ message: own(describe), ...fieldPath });
    else if (typeof answer === 'string') addIssue({ message: own(ownMessage(answer)), ...fieldPath });
    else if (typeof answer === 'object' && answer !== null) {
      // `Array.from` visits the holes of a list, so each gets the check's message.
      const list = Array.isArray(answer) ? Array.from(answer as readonly unknown[]) : [answer];

      // Every answer that is a promise first, then each answer is read once, and all of them before the first issue: a message function
      // that throws leaves no promise behind. A getter that throws may: the `message` and `path` not read yet are not covered.
      for (const issue of list) takeRejection(issue);
      const issues = list.map((issue) => {
        const { path, message } = (typeof issue === 'object' && issue !== null ? issue : {}) as Partial<
          CheckIssue<readonly PathSegment[]>
        >;

        takeRejection(message);
        takeRejection(path);
        // As many segments as `pathItems` reads: more would cost each issue the whole path.
        if (Array.isArray(path)) for (const segment of path.slice(0, MAX_PATH)) takeRejection(segment);

        return { path, message };
      });

      // Whatever is not an issue with a message (a client's data may have made it) counts as the check's own message at the value.
      for (const { path, message } of issues) {
        const usable = typeof message === 'string' || typeof message === 'function';
        const items = usable ? pathItems(value, path) : [];

        addIssue({ message: own(usable ? ownMessage(message) : describe), ...(items.length > 0 ? { path: items } : {}) });
        count(config, dataset.issues!.slice(-1));
        if (isFull(config)) break;
      }
    }
  };

  if (async)
    return v.rawCheckAsync(async ({ dataset, config, addIssue }) =>
      report(await test(dataset.value), dataset as never, config as never, addIssue as never),
    ) as unknown as Engine;

  return v.rawCheck(({ dataset, config, addIssue }) => {
    const answer = test(dataset.value);

    if (isAwaitable(answer)) {
      // Never skipped in silence (a Promise is no answer): an async check has to say so.
      throw new TypeError(
        'A .custom() check returned a Promise — write it as an async function (async (value) => …), then the rule validates asynchronously.',
      );
    }

    report(answer as CheckAnswer<readonly PathSegment[]>, dataset as never, config as never, addIssue as never);
  }) as unknown as Engine;
}

// ——— Local date and time ———

const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const ZONE_OFFSET = /^[+-]\d{2}:\d{2}$/;

/** A time zone `Temporal` knows — an IANA name (`Europe/Berlin`, `UTC`) or an offset (`+02:00`); never a date and time that carries one. */
export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !(ZONE_NAME.test(zone) || ZONE_OFFSET.test(zone))) return false;
  try {
    Temporal.Now.zonedDateTimeISO(zone);

    return true;
  } catch {
    return false;
  }
}

/**
 * `zone` spelled as IANA does (`europe/berlin` → `Europe/Berlin`) when it is a named zone; undefined for an offset (`+02:00`), an
 * `Etc/GMT±N` zone and anything `Temporal` does not know. Link names (`Asia/Calcutta` and `Asia/Kolkata` both) stay as typed.
 */
export function namedTimeZone(zone: unknown): string | undefined {
  if (typeof zone !== 'string' || !ZONE_NAME.test(zone)) return undefined;
  try {
    const id = Temporal.Now.zonedDateTimeISO(zone).timeZoneId;

    return /^Etc\/GMT[+-][1-9]\d*$/i.test(id) ? undefined : id;
  } catch {
    return undefined;
  }
}

/** The shape of {@link isLocalDateTime} as a JSON Schema `pattern`. */
export const LOCAL_DATE_TIME_PATTERN = LOCAL_DATE_TIME.source;

/** The shape `<input type="datetime-local">` sends: `2026-10-07T14:30`, with seconds when the field has them. */
export const isLocalDateTime = (value: unknown): value is string => typeof value === 'string' && LOCAL_DATE_TIME.test(value);

/** `value` as a date and time when it has the shape of {@link isLocalDateTime} and exists on the calendar. */
function plainDateTime(value: string): Temporal.PlainDateTime | undefined {
  if (!LOCAL_DATE_TIME.test(value)) return undefined;
  try {
    const plain = Temporal.PlainDateTime.from(value, { overflow: 'reject' });

    return plain.year >= 1 ? plain : undefined; // year 0000 would be written as an extended year
  } catch {
    return undefined;
  }
}

/**
 * The instant of a local date and time in `zone`, as `2026-10-07T12:30:00.000Z` (what `Date#toISOString` writes); undefined for a
 * value that is no date and time or a zone `Temporal` does not know. A time the clock skips (spring forward) is read with the
 * offset from before the change — 02:30 becomes 03:30 — and one it shows twice (fall back) as the first of the two.
 */
export function zonedInstant(value: unknown, zone: unknown): string | undefined {
  if (typeof value !== 'string' || !isTimeZone(zone)) return undefined;
  const plain = plainDateTime(value);

  if (plain === undefined) return undefined;
  const instant = plain
    .toZonedDateTime(zone, { disambiguation: 'compatible' })
    .toInstant()
    .toString({ fractionalSecondDigits: 3 });

  return /^\d{4}-/.test(instant) && !instant.startsWith('0000-') ? instant : undefined; // the zone's offset can carry the instant out of years 1–9999
}

/** A date and time of a form, read in `zone`: invalid text says "date and time", an unknown zone "time zone". */
export function localDateTimeEngine(zone: string | undefined): Engine {
  return v.pipe(
    v.custom(isLocalDateTime, typeMessage('local_date_time')),
    v.rawTransform(({ dataset, addIssue, NEVER }) => {
      const instant = zonedInstant(dataset.value, zone);

      if (instant !== undefined) return instant;
      addIssue({ message: isTimeZone(zone) ? message('local_date_time') : message('time_zone') } as never);

      return NEVER;
    }),
  ) as unknown as Engine;
}

/** A date and time of a form whose zone is another field's: checked here, converted by the object once that field is valid. */
export function pendingLocalDateTimeEngine(): Engine {
  return v.pipe(
    v.custom(isLocalDateTime, typeMessage('local_date_time')),
    v.check((value) => plainDateTime(value as string) !== undefined, message('local_date_time')),
  ) as unknown as Engine;
}

/** `instant` as the `datetime-local` field shows it in `zone`: `2026-10-07T14:30` (seconds when it has any). */
export function localOf(instant: string | Date, zone: string): string {
  if (!isTimeZone(zone))
    throw new RangeError(`toLocalDateTime() needs a time zone like 'Europe/Berlin', got ${JSON.stringify(zone)}.`);
  let epoch: Temporal.Instant;

  try {
    epoch = instant instanceof Date ? Temporal.Instant.fromEpochMilliseconds(instant.getTime()) : Temporal.Instant.from(instant);
  } catch {
    throw new RangeError(
      `toLocalDateTime() needs a point in time (a Date or a string like '2026-10-07T12:30:00Z'), got ${String(instant)}.`,
    );
  }

  const plain = epoch.toZonedDateTimeISO(zone).toPlainDateTime();
  const whole = plain.second === 0 && plain.millisecond === 0 && plain.microsecond === 0 && plain.nanosecond === 0;

  return plain.toString({ smallestUnit: whole ? 'minute' : 'second' });
}
