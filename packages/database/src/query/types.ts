/** The types of the read builder. A query says what a row of it holds; `builder.ts` is what runs. */
import type { Tables } from '../types.ts';
import type { CteName, FitsNext, FitsStart, MaxDepth, RecursionTable, StepTable, WithNamed } from './cte-types.ts';
import type { LockOptions, RunOptions } from './options.ts';
import type { Selected } from './set-types.ts';

declare const TYPE: unique symbol;
declare const ALSO: unique symbol;
declare const SECRET: unique symbol;
declare const COLUMNS: unique symbol;
declare const SOURCE: unique symbol;
declare const JSON_VALUE: unique symbol;
declare const REVEALED: unique symbol;
declare const HASHED: unique symbol;
declare const SQL: unique symbol;
declare const GROUPED: unique symbol;
declare const RELATED: unique symbol;
declare const NULLED: unique symbol;

/** Flattens an intersection, so an editor shows the columns and not how they were computed. */
type Flat<T> = { [K in keyof T]: T[K] } & {};
export type Present<T> = Exclude<T, null | undefined>;
export type SelectOf<C> = C extends { readonly __select__: infer S } ? S : C;
type HiddenKeys<T> = T extends unknown ? { [K in keyof T]-?: [SelectOf<T[K]>] extends [never] ? K : never }[keyof T] : never;
/** Of a union of tables, the columns that every one of them lets be read. */
type ReadableKeys<T> = Exclude<keyof T, HiddenKeys<T>>;

/** What a value of type `T` is compared with. Never `null`: `= null` matches no row, `isNull()` says it. */
export type Operand<T> = Present<T> | Big<T> | Expr<Present<T> | null>;
/** A whole number beyond 2^53 is given as a `bigint`. */
export type Big<T> = [Extract<T, number>] extends [never] ? never : bigint;

/** Anything a selection takes. */
export interface Value<out T> {
  readonly [TYPE]: T;
}

/** `A` is `Date` for a time: it reads as text and is compared with a `Date` too. `unknown`, the default, says nothing more is accepted. */
export interface Compared<out T, out A> extends Value<T> {
  readonly [ALSO]?: A;
}
/** What else a comparison takes: a `Date` for a time. */
export type Dates<A> = unknown extends A ? never : Extract<A, Date>;

/** A JSON column: it can be selected and tested for NULL. The databases compare JSON differently. */
export interface JsonExpr<out T> extends Value<T> {
  readonly [JSON_VALUE]: true;
  isNull(): Condition;
  isNotNull(): Condition;
}

/**
 * What `constant()` gives for `null`, or for a value that may be it: it is selected and tested for NULL, and neither compared,
 * computed with nor sorted by. See `docs/query-builder.md#combining-queries`.
 */
export interface NullValue<out T> extends Value<T> {
  readonly [NULLED]: true;
  isNull(): Condition;
  isNotNull(): Condition;
}
/** Such a column of a query that is read like a table, or of queries put together that hold nothing else. */
interface HeldNull<S> {
  readonly __select__: S;
  readonly [NULLED]: S;
}

/**
 * Anything a query computes. A comparison reads its type off `this`, so that a column whose type is a union can still be compared.
 * The databases do not compare everything alike: `docs/query-builder.md#database-differences`.
 */
export interface Expr<out T, out A = unknown> extends Compared<T, A> {
  eq<S, A>(this: Compared<S, A>, other: Operand<NoInfer<S>> | Dates<NoInfer<A>>): Condition;
  ne<S, A>(this: Compared<S, A>, other: Operand<NoInfer<S>> | Dates<NoInfer<A>>): Condition;
  lt<S, A>(this: Compared<S, A>, other: Operand<NoInfer<S>> | Dates<NoInfer<A>>): Condition;
  lte<S, A>(this: Compared<S, A>, other: Operand<NoInfer<S>> | Dates<NoInfer<A>>): Condition;
  gt<S, A>(this: Compared<S, A>, other: Operand<NoInfer<S>> | Dates<NoInfer<A>>): Condition;
  gte<S, A>(this: Compared<S, A>, other: Operand<NoInfer<S>> | Dates<NoInfer<A>>): Condition;
  /** On SQLite and MySQL a UUID with letters binds two or three values, so a very long list reaches the parameter limit sooner. */
  in<S, A>(this: Compared<S, A>, values: readonly (Present<NoInfer<S>> | Big<NoInfer<S>> | Dates<NoInfer<A>>)[]): Condition;
  /** The query selects one column. `docs/query-builder.md#subqueries` */
  in<S, A, R, Sel>(
    this: Compared<S, A>,
    query: SelectQuery<R, Sel> & OneColumnOf<R, Present<NoInfer<S>> | null> & NotOnlyNull<NoInfer<Sel>>,
  ): Condition;
  notIn<S, A>(this: Compared<S, A>, values: readonly (Present<NoInfer<S>> | Big<NoInfer<S>> | Dates<NoInfer<A>>)[]): Condition;
  /**
   * The text anywhere in the value, in any letter case for letters with one lower case; accents count. See
   * `docs/query-builder.md#database-differences`.
   */
  contains<A>(this: Compared<string | null, A>, text: [Dates<A>] extends [never] ? string : never): Condition;
  isNull(): Condition;
  isNotNull(): Condition;
}
/** A column that only `constant(null)` fills is compared with nothing, also as the list of `in()`. */
type NotOnlyNull<Sel> = unknown extends Sel
  ? unknown
  : [Exclude<Sel[keyof Sel], NullValue<any>>] extends [never]
    ? { readonly 'constant(null) is compared with nothing': never }
    : unknown;
/** A query of one column that holds `T`, or the message the compiler shows. */
type OneColumnOf<R, T> =
  IsUnion<keyof R> extends false
    ? [R[keyof R]] extends [T]
      ? unknown
      : { readonly 'the query selects another type than this column': never }
    : { readonly 'the query selects exactly one column': never };
/** What `where()` and `on` take. See `docs/query-builder.md#conditions`. */
export interface Condition extends Expr<boolean | null> {}

/**
 * What `related()`, `many()` and `one()` give: rows inside a row. They are selected, and neither compared nor computed with. See
 * `docs/query-builder.md#relations`.
 */
export interface RelatedValue<out T> extends Value<T> {
  readonly [RELATED]: true;
}
/** Rows inside a row are no value for what computes or for SQL of the app. */
interface NoRows {
  readonly [RELATED]?: never;
}

/** Marks what `reveal()` gave, so `orderBy()` does not take it. */
export interface Marked {
  readonly [REVEALED]: true;
}
/** Not what `reveal()` gave. */
export interface Unmarked {
  readonly [REVEALED]?: never;
}
/** What `reveal()` gives: the value of a secret column, which `orderBy()` does not take. */
export interface Revealed<out T, out A = unknown> extends Expr<T, A>, Marked {}
/** What `equalsHash()` gives: true or false, never `null`. Not in an order. */
export interface HashCondition extends Condition {
  readonly [TYPE]: boolean;
  readonly [HASHED]: true;
}
/**
 * What `orderBy()` takes: an order would tell what a secret holds, so neither what `reveal()` nor what `equalsHash()` gave. A
 * comparison of a revealed value is a plain condition to the types and is refused when the query runs.
 */
export type Sortable = Expr<unknown> & { readonly [REVEALED]?: never; readonly [HASHED]?: never };
/** Neither what `reveal()` nor what `equalsHash()` gave. */
export interface NotAsked {
  readonly [REVEALED]?: never;
  readonly [HASHED]?: never;
}
/** What an aggregate, `distinct()` and `groupBy()` take: they compare rows as an order does. JSON can only be counted. */
type Counted = Value<unknown> & NoRows & { readonly [REVEALED]?: never; readonly [HASHED]?: never };
type Aggregated<T, A> = Expr<T, A> & { readonly [REVEALED]?: never; readonly [HASHED]?: never };
/** What stands in for NULL in `coalesce()`: a value of the same type, or an expression of it. */
export type Fallback<T, A> = Present<T> | Big<T> | Dates<A> | Expr<Present<T> | null>;
/** A time reads as text, so only its mark tells it from a decimal. */
type NoTime<A> = [Dates<A>] extends [never] ? unknown : { readonly 'sum() adds numbers, not times': never };
type Summed<T> = T extends number ? number : T extends string ? string : T;
/**
 * Computed from many rows. Of a query without `groupBy()` it can be `null`, when there is no row; a group has at least one.
 * `docs/query-builder.md#groups-and-counts`.
 */
export interface Aggregates<Grouped extends boolean = false> {
  /** How many rows there are, or how many of them have a value. */
  count(): Expr<number>;
  count(of: Counted): Expr<number>;
  /** The least number, text, time or date. */
  min<T extends string | number | null, A>(of: Aggregated<T, A>): Expr<Grouped extends true ? T : T | null, A>;
  /** The largest number, text, time or date. */
  max<T extends string | number | null, A>(of: Aggregated<T, A>): Expr<Grouped extends true ? T : T | null, A>;
  /** Whole numbers give a number, or a `RangeError` where none can hold it; decimals give text. */
  sum<T extends string | number | null, A>(
    of: Aggregated<T, A> & NoTime<A>,
  ): Expr<Grouped extends true ? Summed<T> : Summed<T> | null>;
}
/**
 * What `sql` gives: an expression of the type you said, or a whole statement whose rows are of it. See
 * `docs/query-builder.md#your-own-sql`.
 */
export interface SqlExpr<out T> extends Expr<T> {
  readonly [SQL]: true;
}
/** Not what `sql` gives. */
export interface NotSql {
  readonly [SQL]?: never;
}
/** What stands between the texts of `sql`: an expression, a query, or a value, which is sent as a parameter. */
export type SqlPart =
  | (Value<unknown> & NoRows)
  | SelectQuery<any, any>
  | string
  | number
  | bigint
  | boolean
  | Date
  | Uint8Array
  | null;

/** What `reveal()` gives for a secret column that holds JSON. */
export interface RevealedJson<out T> extends JsonExpr<T>, Marked {}

/** A secret column. It is no expression, so it is neither selected nor compared by mistake. */
export interface SecretColumn<out R, in H> {
  readonly [SECRET]: 'ask for this column with reveal() or equalsHash()';
  /** Its value, for the one place that needs it, such as checking a password. Not in an order. */
  reveal(): R;
  /**
   * Whether it holds this hash of a random token, or this keyed MAC: at least 32 printable ASCII characters without a space, or
   * 16 bytes. Compared as the column compares, which on the tables of the migrations is letter for letter.
   */
  equalsHash(hash: H): HashCondition;
}
type UpdateOf<C> = C extends { readonly __update__: infer U } ? U : never;
/**
 * What `equalsHash()` takes for the type inside `Secret<…>`: nothing for JSON, times, decimals and numbers. A UUID secret is a
 * string to the types and is refused when the query runs.
 */
type HashOf<U> = true extends (
  U extends { readonly __select__: infer S; readonly __insert__: infer I; readonly __update__: infer W } ? IsJson<S, I, W> : never
)
  ? never
  : [Extract<UpdateOf<U>, Date | number>] extends [never]
    ? ([Extract<SelectOf<U>, string>] extends [never] ? never : string) | Extract<SelectOf<U>, Uint8Array>
    : never;
/** What `reveal()` gives for the type inside `Secret<…>`: what a column of that type is, marked. */
type RevealedOf<U, N> = true extends (
  U extends { readonly __select__: infer S; readonly __insert__: infer I; readonly __update__: infer W } ? IsJson<S, I, W> : never
)
  ? RevealedJson<SelectOf<U> | N>
  : [Extract<UpdateOf<U>, Date>] extends [never]
    ? Revealed<SelectOf<U> | N>
    : Revealed<SelectOf<U> | N, Date>;

/** A column that can be neither read nor compared: one that is only written, and a secret one of a table that is only read. */
export interface WithheldColumn {
  readonly [SECRET]: 'this column cannot be read';
}

/**
 * Of the column types only `JsonColumn` is written as text and read as something else. One that `JsonTypes` declares as text is told by its
 * insert: a text column is plain `string`, and only `JsonColumn` says beside it that an insert takes a `string`. With a default, as
 * `Generated<JsonColumn<'t.c'>>`, it cannot be told from `Generated<string>`, so a `set()` refuses to copy it into a JSON column
 * and back: write ``sql<string>`${t.c}` `` there.
 */
export type IsJson<S, I, U> = [U] extends [never]
  ? false
  : [U] extends [string]
    ? [S] extends [string | null]
      ? [I, string, string] extends [string, I, U]
        ? true
        : false
      : true
    : false;

/** What the `null` of a nullable column becomes: the same kind of expression as the column beside it. */
type NullOf<Whole, N> = true extends (
  Whole extends { readonly __select__: infer S; readonly __insert__: infer I; readonly __update__: infer U }
    ? IsJson<S, I, U>
    : never
)
  ? JsonExpr<SelectOf<Whole> | N>
  : Expr<SelectOf<Whole> | N, never>;

// It distributes over `C` on purpose, and the distribution stands in front: only so does TypeScript see through it in a function
// that is generic over the table, and refuse there what a column does not take.
type Column<C, N, Whole = C> = C extends unknown
  ? 0 extends 1 & C
    ? Expr<any>
    : C extends HeldRows<infer S>
      ? RelatedValue<S | N>
      : C extends HeldNull<infer S>
        ? NullValue<S | N>
        : C extends { readonly __select__: never; readonly __update__: infer U }
          ? [U] extends [never]
            ? WithheldColumn
            : SecretColumn<RevealedOf<U, N>, HashOf<U>>
          : C extends { readonly __select__: infer S; readonly __insert__: infer I; readonly __update__: infer U }
            ? [Extract<U, Date>] extends [never]
              ? [S] extends [null]
                ? NullOf<Whole, N>
                : IsJson<S, I, U> extends true
                  ? JsonExpr<S | N>
                  : Expr<S | N>
              : Expr<S | N, Date>
            : // The `null` of `Timestamp | null` must not hide the `Date` beside it.
              [C] extends [null]
              ? NullOf<Whole, N>
              : Expr<SelectOf<Whole> | N>
  : never;
/** The columns of a source; `N` is `null` where a join can leave the source out. */
export type Columns<T, N = never, DB = unknown, Name = never> = { readonly [C in keyof T]-?: Column<T[C], N> } & {
  readonly [SOURCE]?: QuerySource<T, N, DB, Name>;
};

/**
 * One table a query reads: its row type, `null` when a join can leave it out, the schema it is part of and its name there.
 * You do not write it: it is what the compiler names in the declaration of a method that returns a query.
 */
export interface QuerySource<T, N, DB = unknown, Name = never> {
  readonly table: T;
  readonly nullable: N;
  readonly db: DB;
  readonly name: Name;
}
/** The columns of a table `Name` of `DB`, for what is given a source: a query that is read like a table has no such name. */
export interface SourceOf<DB, Name, N, T = any> {
  readonly [SOURCE]?: QuerySource<T, N, DB, Name>;
}
/** The sources a query can name, by alias. */
export type Scope = Record<string, QuerySource<any, any, any, any>>;
/** What a callback gets: the columns of every source. */
export type View<S> = {
  readonly [A in keyof S]: S[A] extends QuerySource<infer T, infer N, infer DB, infer Name> ? Columns<T, N, DB, Name> : never;
};
type Nullable<S> = {
  [A in keyof S]: S[A] extends QuerySource<infer T, any, infer DB, infer Name> ? QuerySource<T, null, DB, Name> : never;
};
/** `{ alias: 'table' }` or `{ alias: query }`, as `from` and the joins take it. */
export type SourceArg<DB> = Readonly<Record<string, (keyof DB & string) | SelectQuery<any, any>>>;
type Added<DB, J, N> = {
  [A in keyof J]: J[A] extends SelectQuery<infer R, infer Sel>
    ? QuerySource<DerivedTable<R, Sel>, N, DB>
    : QuerySource<J[A] extends keyof DB ? DB[J[A]] : never, N, DB, J[A]>;
};
/**
 * The columns of a query that another one reads like a table. A time still compares with a `Date`, and what `reveal()` gave is
 * secret again. A comparison of a revealed value, and `sql` around a revealed column, are plain values to the types, but a query
 * that reads them from this one is refused when it runs: select the column itself with `reveal()` inside, ask with `reveal()` again
 * outside, and compare or compute there. You do not write it: it is what the compiler names in the declaration of a method that
 * returns a query.
 */
export type DerivedTable<R, Sel = unknown> = {
  [K in keyof R & string as {} extends Pick<R, K> ? never : K]: unknown extends Sel
    ? R[K]
    : DerivedColumn<R[K], Sel[K & keyof Sel]>;
};
type DerivedColumn<T, E> = [Extract<E, RelatedValue<any>>] extends [never]
  ? [Exclude<E, NullValue<any>>] extends [never]
    ? HeldNull<T>
    : DerivedValue<T, E>
  : HeldRows<T>;
type DerivedValue<T, E> = [Extract<E, Marked>] extends [never] ? DerivedPlain<T, E> : Held<never, DerivedPlain<T, E>>;
type DerivedPlain<T, E> = [Extract<E, JsonExpr<any>>] extends [never]
  ? [E extends Compared<any, infer A> ? Dates<A> : never] extends [never]
    ? T
    : Held<T, T | Date>
  : Held<T, string, string>;
/** A column that reads as `S`; `U`, what a table would take for it, tells a time, JSON and a secret apart. */
type Held<S, U, I = never> = { readonly __select__: S; readonly __insert__: I; readonly __update__: U };
/** Rows inside a row, of a query that is read like a table. */
interface HeldRows<S> {
  readonly __select__: S;
  readonly [RELATED]: S;
}
/** An alias that is taken cannot be joined again. */
type Free<S> = { readonly [A in keyof S]?: never };
export type IsUnion<T, U = T> = [T] extends [never] ? false : T extends unknown ? ([U] extends [T] ? false : true) : never;
/** `from` and a join take one source: two in one object would be a cross join nobody asked for. */
type One<J> = IsUnion<keyof J> extends true ? { readonly 'name one source': never } : unknown;

/** `from` takes one table name: the rows of a union would have the columns of either. A name that is generic is let through. */
export type OneName<T> = IsUnion<T> extends true ? { readonly 'name one table': never } : unknown;

/** What `select()` returns: the names of a row and what each holds. */
export type Selection = Readonly<Record<string, Value<unknown> | undefined>> & { readonly [SOURCE]?: never };
/**
 * What `select()` asks of the columns of `all()`: each of them is a key of the selection, if only as `undefined`. One that was taken
 * out of the object would be read all the same, because run time sees `all()` as one key. The key is a symbol every declaration can
 * name; one of our own could not be written into the declaration of a method that returns the query.
 */
export interface Whole<Sel> {
  readonly [Symbol.toStringTag]?: keyof Sel | (Sel extends unknown ? keyof Sel : never);
}
/** The names `all()` stands for. None where a table takes any name: a spread drops those. */
export type NamesOf<T> = string extends keyof T ? never : keyof T;
type ValueOf<E> = E extends Value<infer T> ? T : never;
/** A column whose expression may be `undefined` is not selected then, so its key is optional. */
export type RowOf<Sel> = Flat<
  { -readonly [K in keyof Sel as undefined extends Sel[K] ? never : Exclude<K, symbol>]: ValueOf<Sel[K]> } & {
    -readonly [K in keyof Sel as undefined extends Sel[K] ? Exclude<K, symbol> : never]?: ValueOf<Sel[K]>;
  }
>;
/** Every readable column of a table: what a query without a `select()` selects. */
type AllOf<T, N = never> = { [C in ReadableKeys<T>]: Extract<Column<T[C], N>, Value<unknown>> };
/** `AllOf` for `relations.ts`. Exported itself, every declaration of a query over a table would have to name it. */
export type ReadableOf<T, N> = AllOf<T, N>;

/** NULL counts as the largest value in both, unless {@link OrderOptions} places it. */
export type Direction = 'asc' | 'desc';
/** Where the rows go in which the value is NULL, whatever the direction: the same on every database. */
export interface OrderOptions {
  readonly nulls?: 'first' | 'last' | undefined;
}
/**
 * What `whereIf()` asks of its condition: nothing, unless the value can be `false` and the condition does not take it. `false` is a
 * value and adds the condition, so a condition that ignores a switch would hold with the switch off too.
 */
export type Switch<V, F> = 0 extends 1 & V
  ? unknown
  : false extends V
    ? F extends (...given: infer P) => unknown
      ? P['length'] extends 0 | 1
        ? readonly ['false adds the condition too: pass undefined to leave it out, or take the value as the second parameter']
        : unknown
      : unknown
    : unknown;
/** What `groupBy()` returns: one column, or a list of at least one. */
type Groups = Sortable | readonly [Sortable, ...Sortable[]];
/** A query over named sources before its `select()`. `Grouped` says that `groupBy()` was called. */
export interface QueryFrom<DB, S extends Scope, Grouped extends boolean = false> {
  /** Only a type: a grouped query stands where an ungrouped one does, not the other way round. */
  readonly [GROUPED]?: Grouped extends true ? true : boolean;
  /** A query is never awaited itself: with this signature `await query` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  innerJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): QueryFrom<DB, S & Added<DB, J, never>, Grouped>;
  leftJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): QueryFrom<DB, S & Added<DB, J, null>, Grouped>;
  rightJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): QueryFrom<DB, Nullable<S> & Added<DB, J, never>, Grouped>;
  fullJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): QueryFrom<DB, Nullable<S> & Added<DB, J, null>, Grouped>;
  /** Conditions of several calls all hold. Chain them, or join them with `and()` and `or()`: `a && b` in one callback is `b` alone. */
  where(condition: (sources: View<S>) => Condition): this;
  /** Adds the condition unless `value` is `undefined` or `null`, and hands it on. `false`, `0` and `''` add it. */
  whereIf<V, F extends (sources: View<S>, value: NonNullable<V>) => Condition>(value: V, condition: F & Switch<V, F>): this;
  /** One row for each group. What is selected beside an aggregate has to be named here. `docs/query-builder.md#groups-and-counts` */
  groupBy(by: (sources: View<S>) => Groups): QueryFrom<DB, S, true>;
  /** Chooses among the groups, as `where()` does among the rows. */
  having(condition: (sources: View<S>, fn: Aggregates<Grouped>) => Condition): this;
  orderBy(by: (sources: View<S>, fn: Aggregates<Grouped>) => Sortable, direction?: Direction, options?: OrderOptions): this;
  select<Sel extends Selection & Whole<Sel>>(
    columns: (sources: View<S>, fn: Aggregates<Grouped>) => Sel,
  ): Selected<DB, RowOf<Sel>, Sel>;
}

/**
 * A query that can run: `rows()`, `first()`. Take it in a helper as `SelectQuery<{ id: number }>`. `Sel` keeps the expressions of
 * the selection it was built with.
 */
export interface SelectQuery<Row, Sel = unknown> {
  readonly [COLUMNS]?: Sel;
  /** Each row once. It is sorted only by what it selects. */
  distinct(): this;
  /**
   * The query as a value of another one: one column of at most one row, so an aggregate or `limit(1)`. `null` when it finds no
   * row. `docs/query-builder.md#subqueries`
   */
  asValue<R, S>(this: SelectQuery<R, S> & OneColumn<R>): ValueOfQuery<R, S>;
  /** A query is never awaited itself: with this signature `await query` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  limit(count: number): this;
  offset(count: number): this;
  /**
   * Locks the rows it reads until the transaction ends, against a change and another lock: only tables, joined with `innerJoin()`.
   * SQLite takes no lock. See `docs/query-builder.md#locking-rows`.
   */
  forUpdate(options?: LockOptions): this;
  /**
   * As {@link forUpdate}, against a change alone: others may lock the rows so too. MySQL locks only the index it reads, so columns
   * outside it can still be changed.
   */
  forShare(options?: LockOptions): this;
  /** Runs the query. A builder is never awaited itself. */
  rows(options?: RunOptions): Promise<Row[]>;
  /** The first row, or `undefined`. */
  first(options?: RunOptions): Promise<Row | undefined>;
  /** The first row of a query that always finds one. Without a row it throws a plain `Error`: a defect of the app, not an answer. */
  firstOrThrow(options?: RunOptions): Promise<Row>;
  /**
   * The rows one by one, for `for await`: they are never all in memory. It keeps its connection until the loop ends. On Postgres it
   * throws. See `docs/query-builder.md#streaming`.
   */
  stream(options?: RunOptions): AsyncGenerator<Row, void, undefined>;
}
/** A row type that says nothing about its columns is let through. */
type OneColumn<R> = string extends keyof R
  ? unknown
  : IsUnion<keyof R> extends true
    ? { readonly 'a query used as a value selects exactly one column': never }
    : {} extends R
      ? unknown extends R[keyof R]
        ? { readonly 'the one column of a query used as a value is `any`: give it a type': never }
        : { readonly 'the one column of a query used as a value may not be absent': never }
      : unknown;
/** What the one column was: a time stays one, and a secret that was asked for stays marked. */
type ValueOfQuery<R, S> = unknown extends S ? Expr<R[keyof R] | null> : MaybeOf<S[keyof S], R[keyof R] | null>;
type MaybeOf<E, T> = [Extract<E, RelatedValue<any>>] extends [never]
  ? [Exclude<E, NullValue<any>>] extends [never]
    ? NullValue<T>
    : MaybeValue<E, T>
  : RelatedValue<T>;
type MaybeValue<E, T> = [Extract<E, JsonExpr<any>>] extends [never]
  ? [Extract<E, Marked>] extends [never]
    ? Expr<T, AlsoOf<E>>
    : Revealed<T, AlsoOf<E>>
  : [Extract<E, Marked>] extends [never]
    ? JsonExpr<T>
    : RevealedJson<T>;
type AlsoOf<E> = [E extends Compared<any, infer A> ? Dates<A> : never] extends [never] ? unknown : Date;
/** A query over one table: it can run at once, with every readable column. */
export interface TableSelectQuery<DB, Name extends keyof DB, Row, Sel = unknown> extends Selected<DB, Row, Sel> {
  /** Conditions of several calls all hold. Chain them, or join them with `and()` and `or()`: `a && b` in one callback is `b` alone. */
  where(condition: (table: Columns<DB[Name], never, DB, Name>) => Condition): this;
  /** Adds the condition unless `value` is `undefined` or `null`, and hands it on. `false`, `0` and `''` add it. */
  whereIf<V, F extends (table: Columns<DB[Name], never, DB, Name>, value: NonNullable<V>) => Condition>(
    value: V,
    condition: F & Switch<V, F>,
  ): this;
  orderBy(by: (table: Columns<DB[Name], never, DB, Name>) => Sortable, direction?: Direction, options?: OrderOptions): this;
  select<Sel extends Selection & Whole<Sel>>(
    columns: (table: Columns<DB[Name], never, DB, Name>, fn: Aggregates) => Sel,
  ): TableSelectQuery<DB, Name, RowOf<Sel>, Sel>;
}
/** A column that is neither inserted nor updated, as the tables a module only reads have them. */
type OnlyRead<S> = {
  readonly __select__: S;
  readonly __insert__: never;
  readonly __update__: never;
};
/** Secret columns stay out of a table that is only read. */
type WithoutSecret<C> = C extends { readonly __select__: infer S } ? ([S] extends [never] ? OnlyRead<never> : C) : C;
/**
 * `ModuleTables` keeps only what a column of another module's table reads as, and with that loses that it holds a time or JSON. So
 * such a column is taken from the app's `Tables` again when it reads the same there.
 */
type Restored<C, O> = [C] extends [OnlyRead<infer S>]
  ? [SelectOf<O>] extends [S]
    ? [S] extends [SelectOf<O>]
      ? WithoutSecret<O>
      : C
    : C
  : C;
type OriginalOf<All, T, C> = T extends keyof All ? (C extends keyof All[T] ? All[T][C] : unknown) : unknown;
/**
 * The tables of `DB` as a query reads them; `All` are the tables of the app. You do not write it: it is what the compiler names in
 * the declaration of a method that returns a query.
 */
export type ReadsOf<DB, All = Tables> = { [T in keyof DB]: { [C in keyof DB[T]]: Restored<DB[T][C], OriginalOf<All, T, C>> } };

/**
 * Where a query that reads starts: the tables of `DB`, and the queries that `cte()` and `recursiveCte()` gave a name. A function takes it to
 * read on any database that has these tables: `(db: Reads<Tables>) => …`. The compiler also names it in the declaration of a method
 * that returns one.
 */
export interface Reads<DB> {
  from<const T extends keyof DB & string>(table: T & OneName<T>): TableSelectQuery<DB, T, RowOf<AllOf<DB[T]>>, AllOf<DB[T]>>;
  from<const J extends SourceArg<DB>>(source: J & One<J>): QueryFrom<DB, Added<DB, J, never>>;
  /**
   * Gives a query a name, by which every query that starts on the result can read it like a table: `db.cte('recent', (db) => …).from('recent')`.
   * It sees the ones before it and nothing around it. See `docs/query-builder.md#naming-a-query`.
   */
  cte<const Name extends string, R, S>(
    name: Name & CteName<DB, Name>,
    build: (db: Reads<DB>) => SelectQuery<R, S>,
  ): Reads<WithNamed<DB, Name, DerivedTable<R, S>>>;
  /**
   * The rows of `start`, then those `next` finds for them, and so on until a step finds no new row: a tree or a chain, each row once. `next` reads
   * the rows of the step before by the name. It hands on columns; what it computes takes `maxDepth`, which leaves out the rows deeper than that and adds
   * the column `depth`, 0 for those of `start`. Write `start` before `next`: the compiler reads the columns from it. See
   * `docs/query-builder.md#trees`.
   */
  recursiveCte<const Name extends string, A, SA, B, SB, const D extends number | undefined = undefined, M = undefined>(
    name: Name & CteName<DB, Name>,
    recursion: {
      readonly start: (db: Reads<DB>) => SelectQuery<A, SA> & FitsStart<A, SA, D>;
      readonly next: (db: Reads<WithNamed<DB, Name, StepTable<A, SA, D>>>) => SelectQuery<B, SB> & FitsNext<A, B, SA, SB>;
    } & MaxDepth<D, M>,
  ): Reads<WithNamed<DB, Name, RecursionTable<A, SA, B, SB, D>>>;
}
