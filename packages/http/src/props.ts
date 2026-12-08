import { durationToMilliseconds, type Duration } from '@marmeon/core';

/**
 * Page props that are more than a value: left out of the first response, loaded after it, sent with every
 * partial reload, or merged into what the browser already has. A plain function is a prop too, called only when the response
 * includes it. See docs/responses.md#props-that-load-later.
 */
const PROP = Symbol.for('marmeon.page-prop');

/** Carries a prop's type (never set at runtime). */
declare const TYPE: unique symbol;

/**
 * How a response treats a page prop: `optional`, `defer`, `always`, `merge`, `deepMerge` or `once`.
 * See docs/deferred-props.md#props-that-load-later.
 */
export type PropKind = 'optional' | 'defer' | 'always' | 'merge' | 'deepMerge' | 'once';

interface PageProp<K extends PropKind, T> {
  readonly [PROP]: K;
  readonly [TYPE]?: T;
}

/** A value, or a function that computes it (evaluated only when the response includes the prop). */
type Lazy<T> = T | (() => T | PromiseLike<T>);

/** `() => R` → the awaited `R`; anything else stays. */
type Unlazy<V> = V extends () => infer R ? Awaited<R> : V;

/** Never in a full response — only when a partial reload names it (`only`). In the view: `T | undefined`. */
export interface OptionalProp<T> extends PageProp<'optional', T> {
  /** @internal */
  readonly resolve: () => unknown;
}

/** Not in the first response: the browser loads its `group` right after showing the page. In the view: `T | undefined`. */
export interface DeferredProp<T> extends PageProp<'defer', T> {
  /** @internal */
  readonly group: string;
  /** @internal */
  readonly resolve: () => unknown;
  /** Once loaded, a partial reload of it (a poll, "load more") is merged into what the browser has — see {@link merge}. */
  merge(): MergingDeferredProp<T, 'merge'>;
  /** As {@link DeferredProp.merge}, all the way down — see {@link deepMerge}. */
  deepMerge(): MergingDeferredProp<T, 'deepMerge'>;
}

/** In every response — also in partial reloads that ask for other props. */
export interface AlwaysProp<T> extends PageProp<'always', T> {
  /** @internal */
  readonly value: unknown;
}

/** How a partial reload merges a prop into the browser's: arrays appended, objects one level (`merge`) or all the way (`deepMerge`). */
export type MergeStrategy = 'merge' | 'deepMerge';

/** Merged into the value the browser has on a partial reload — arrays appended, objects shallowly merged. */
export interface MergeProp<T, S extends MergeStrategy = MergeStrategy> extends PageProp<S, T> {
  /** @internal */
  readonly value: unknown;
  /** Keys that identify an item of a merged array (`matchOn`). @internal */
  readonly match: readonly string[];
  /**
   * Items of the merged array with the same value of `key` replace each other instead of appearing twice — the
   * same page loaded again (a poll, a double click on "load more"): `merge(people).matchOn('id')`, for a paginator
   * `merge({ data, meta }).matchOn('data.id')`, or for a list deeper inside an object, `deepMerge(…).matchOn('a.b.id')`.
   */
  matchOn(...keys: MatchKey<T, S>[]): MergeProp<T, S>;
}

/**
 * Where a merged prop's array items carry their identity: a key of the items of an array prop (`merge`) — or a path into them
 * (`'user.id'`) —, of a paginator's items (`'data.id'` of `{ data: User[], meta }`, which `merge` appends by its `data`), or, for
 * `deepMerge`, the path to a key of the items of an array inside it.
 */
export type MatchKey<T, S extends MergeStrategy> = S extends 'deepMerge'
  ? DeepItemKey<T, []>
  : T extends { readonly data: readonly unknown[] }
    ? `data.${ItemKey<T['data']>}`
    : ItemKey<T>;

/** A key of the items of array `T`, or a path into them one object deep (`user.id`). */
type ItemKey<T> = T extends readonly (infer E)[] ? (E extends object ? ItemPath<E> : never) : never;

type ItemPath<E> = {
  [K in keyof E & string]: E[K] extends readonly unknown[] | Date | ((...args: never) => unknown)
    ? K
    : E[K] extends object
      ? K | `${K}.${keyof E[K] & string}`
      : K;
}[keyof E & string];

type DeepItemKey<T, Depth extends unknown[]> = Depth['length'] extends 4
  ? never
  : T extends readonly unknown[]
    ? ItemKey<T>
    : T extends Date | ((...args: never) => unknown)
      ? never
      : T extends object
        ? { [K in keyof T & string]: `${K}.${DeepItemKey<T[K], [...Depth, unknown]>}` }[keyof T & string]
        : never;

/**
 * Computed once per browser tab: sent with the first page that has it, then kept by the browser — the server skips it
 * while the browser says it holds it (under the same session). In the view: `T`.
 */
export interface OnceProp<T> extends PageProp<'once', T> {
  /** @internal */
  readonly resolve: () => unknown;
  /** Where the browser keeps it — undefined: the prop's name (a shared prop) or `<view>:<prop>` (a page's own). @internal */
  readonly key: string | undefined;
  /** How long the browser may keep it, in milliseconds — undefined: for the life of the document (until a full load). @internal */
  readonly expiresInMs: number | undefined;
}

/**
 * A prop the page gets only when it asks: `reload({ only: ['stats'] })`. Never computed for a full response —
 * for data that is expensive and rarely looked at.
 */
export function optional<R>(resolve: () => R): OptionalProp<Awaited<R>> {
  return { [PROP]: 'optional', resolve } as OptionalProp<Awaited<R>>;
}

/** A deferred prop that is merged into what the browser has when it is loaded again — `defer(fn).merge()`. */
export interface MergingDeferredProp<T, S extends MergeStrategy = MergeStrategy> extends PageProp<'defer', T> {
  /** @internal */
  readonly group: string;
  /** @internal */
  readonly resolve: () => unknown;
  /** @internal */
  readonly strategy: S;
  /** @internal */
  readonly match: readonly string[];
  /** As {@link MergeProp.matchOn}. */
  matchOn(...keys: MatchKey<T, S>[]): MergingDeferredProp<T, S>;
}

/**
 * A prop the page renders without: the first response leaves it out (and names it in `deferredProps`), the browser
 * fetches it right after showing the page — props of one `group` in one request, groups in parallel.
 * `defer(fn).merge()` / `.deepMerge()`: once loaded, partial reloads of it ("load more") merge into it.
 */
export function defer<R>(resolve: () => R, group = 'default'): DeferredProp<Awaited<R>> {
  const merging = (strategy: MergeStrategy, match: readonly string[]): MergingDeferredProp<Awaited<R>> =>
    ({
      [PROP]: 'defer',
      group,
      resolve,
      strategy,
      match,
      matchOn: (...keys: string[]) => merging(strategy, [...match, ...keys]),
    }) as MergingDeferredProp<Awaited<R>>;

  return {
    [PROP]: 'defer',
    group,
    resolve,
    merge: () => merging('merge', []),
    deepMerge: () => merging('deepMerge', []),
  } as unknown as DeferredProp<Awaited<R>>;
}

/** Where and how long the browser keeps a once prop. */
export interface OnceOptions {
  /**
   * The key the browser keeps it under — the same key on several views shares one value: `once(fn, { key: 'countries' })`.
   * Default: the prop's name for a shared prop (the app's: every page), `<view>:<prop>` for a page's own.
   */
  readonly key?: string;
  /** How long it may be kept (by the server's clock) — then sent again: `{ for: { days: 1 } }`. Default: as long as the document lives. */
  readonly for?: Duration;
}

/** Values JSON keeps as they are — what a once prop may hold (the browser keeps it as it arrived, and uses it for every page). */
type Unstorable =
  | undefined
  | symbol
  | bigint
  | ((...args: never[]) => unknown)
  | ReadonlyMap<unknown, unknown>
  | ReadonlySet<unknown>
  | WeakMap<object, unknown>
  | WeakSet<object>
  | Promise<unknown>;

/** The first part of `T` that JSON cannot carry, or `never` when it all can. */
type UnstorablePart<T, Depth extends unknown[] = []> = Depth['length'] extends 6
  ? never
  : T extends Unstorable
    ? T
    : T extends string | number | boolean | null | Date
      ? never
      : T extends readonly (infer E)[]
        ? UnstorablePart<E, [...Depth, 0]>
        : T extends object
          ? { [K in keyof T]-?: UnstorablePart<T[K], [...Depth, 0]> }[keyof T]
          : never;

/** `unknown` for a value a once prop may hold — else the message (the return of `once(() => …)` is checked against it). */
export type CheckOnceValue<T> = [UnstorablePart<T>] extends [never]
  ? unknown
  : 'a once prop is kept by the browser as JSON — its value must be plain data (no functions, Map, Set, bigint, undefined or promises inside)';

/**
 * A prop the browser keeps: computed for the first page that has it, then skipped while the tab holds it — for data that is
 * the same on every page, such as a country list. Held only by the document and only for the session and language it was sent to
 * (`PageObject.onceScope`). See docs/responses.md#once-props.
 *
 * ```ts
 * share('locales', once(() => this.#locales.supported));                 // the app's: one value for every page
 * countries: once(() => this.#countries.all(), { key: 'countries' }),    // shared by every view that names the key
 * ```
 */
export function once<R>(resolve: () => R & CheckOnceValue<Awaited<R>>, options: OnceOptions = {}): OnceProp<Awaited<R>> {
  if (Object.hasOwn(options, 'ttl')) {
    throw new TypeError(
      'once(): `ttl` (milliseconds) was renamed `for`, a Duration where a number is seconds — `{ ttl: 60_000 }` is `{ for: { minutes: 1 } }` (see docs/responses.md#once-props).',
    );
  }

  return {
    [PROP]: 'once',
    resolve,
    key: options.key,
    expiresInMs: options.for === undefined ? undefined : durationToMilliseconds(options.for),
  } as unknown as OnceProp<Awaited<R>>;
}

/** A prop sent with every response, partial reloads included (the shared `errors` are one). */
export function always<V>(value: V): AlwaysProp<Unlazy<V>> {
  return { [PROP]: 'always', value } as AlwaysProp<Unlazy<V>>;
}

function mergeProp(kind: MergeStrategy, value: unknown, match: readonly string[]): MergeProp<unknown> {
  return {
    [PROP]: kind,
    value,
    match,
    matchOn: (...keys: string[]) => mergeProp(kind, value, [...match, ...keys]),
  } as unknown as MergeProp<unknown>;
}

/**
 * A prop a partial reload merges into what the browser already shows — arrays are appended, objects merged one level deep,
 * a paginator's `data` appended: `people: merge(page).matchOn('data.id')` for "load more". A full response replaces it, and
 * so does a revalidation (an action's reload, a live hint's). See docs/deferred-props.md#merged-props.
 */
export function merge<V>(value: V): MergeProp<Unlazy<V>, 'merge'> {
  return mergeProp('merge', value, []) as MergeProp<Unlazy<V>, 'merge'>;
}

/** Like {@link merge}, but all the way down: nested objects are merged, nested arrays appended. */
export function deepMerge<V>(value: V): MergeProp<Unlazy<V>, 'deepMerge'> {
  return mergeProp('deepMerge', value, []) as MergeProp<Unlazy<V>, 'deepMerge'>;
}

/** How a sent prop is merged by the browser (and on which keys), or undefined when it replaces. */
export function mergeOf(value: unknown): { strategy: MergeStrategy; match: readonly string[] } | undefined {
  const kind = propKind(value);

  if (kind === 'merge' || kind === 'deepMerge') return { strategy: kind, match: (value as MergeProp<unknown>).match };
  if (kind === 'defer' && 'strategy' in (value as object)) {
    const { strategy, match } = value as MergingDeferredProp<unknown>;

    return { strategy, match };
  }

  return undefined;
}

/** What kind of wrapped prop `value` is — undefined for a plain value (or a function). */
export function propKind(value: unknown): PropKind | undefined {
  return typeof value === 'object' && value !== null && PROP in value ? (value as PageProp<PropKind, unknown>)[PROP] : undefined;
}

/** The value of a prop, computed now: wrappers unwrapped, functions called, promises awaited. */
export async function resolveProp(value: unknown): Promise<unknown> {
  switch (propKind(value)) {
    case 'optional':
    case 'defer':
    case 'once':
      return (value as OptionalProp<unknown>).resolve();
    case 'always':
    case 'merge':
    case 'deepMerge':
      return unlazy((value as AlwaysProp<unknown>).value);
    default:
      return unlazy(value);
  }
}

function unlazy(value: unknown): unknown {
  return typeof value === 'function' ? (value as () => unknown)() : value;
}

/** A prop as the view receives it (before serialization): wrappers unwrapped, `optional`/`defer` possibly missing. */
export type ResolvedProp<V> =
  V extends PageProp<infer K, infer T>
    ? K extends 'optional' | 'defer'
      ? T | undefined
      : T
    : V extends () => infer R
      ? Awaited<R>
      : V;

/** All props of a view, as the view receives them (before serialization). */
export type ResolvedProps<P> = { [K in keyof P]: ResolvedProp<P[K]> };

/** What `SharedData.share()` takes for a shared prop of type `T`. */
export type SharedValue<T> =
  | Lazy<T>
  | AlwaysProp<T>
  | MergeProp<T>
  | OnceProp<T>
  | (undefined extends T
      ? OptionalProp<Exclude<T, undefined>> | DeferredProp<Exclude<T, undefined>> | MergingDeferredProp<Exclude<T, undefined>>
      : NotOptional);

/** In place of `optional()`/`defer()` for a shared prop that is always there — the property name is the message. */
interface NotOptional {
  readonly [PROP]: 'optional' | 'defer';
  readonly 'optional() and defer() make a shared prop possibly missing: declare it as `T | undefined` in SharedProps': true;
}
