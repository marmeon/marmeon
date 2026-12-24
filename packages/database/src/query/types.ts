/** The types of the read builder. A query says what a row of it holds; `builder.ts` is what runs. */
import type { Tables } from '../types.ts';

declare const TYPE: unique symbol;
declare const ALSO: unique symbol;
declare const SECRET: unique symbol;
declare const COLUMNS: unique symbol;
declare const SOURCE: unique symbol;
declare const JSON_VALUE: unique symbol;
declare const REVEALED: unique symbol;
declare const HASHED: unique symbol;

/** Flattens an intersection, so an editor shows the columns and not how they were computed. */
type Flat<T> = { [K in keyof T]: T[K] } & {};
type Present<T> = Exclude<T, null | undefined>;
type SelectOf<C> = C extends { readonly __select__: infer S } ? S : C;
type HiddenKeys<T> = T extends unknown ? { [K in keyof T]-?: [SelectOf<T[K]>] extends [never] ? K : never }[keyof T] : never;
/** Of a union of tables, the columns that every one of them lets be read. */
type ReadableKeys<T> = Exclude<keyof T, HiddenKeys<T>>;

/** What a value of type `T` is compared with. Never `null`: `= null` matches no row, `isNull()` says it. */
export type Operand<T> = Present<T> | Big<T> | Expr<Present<T> | null>;
/** A whole number beyond 2^53 is given as a `bigint`. */
type Big<T> = [Extract<T, number>] extends [never] ? never : bigint;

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
  notIn<S, A>(this: Compared<S, A>, values: readonly (Present<NoInfer<S>> | Big<NoInfer<S>> | Dates<NoInfer<A>>)[]): Condition;
  /**
   * The text anywhere in the value, in any letter case for letters with one lower case; accents count. See
   * `docs/query-builder.md#database-differences`.
   */
  contains<A>(this: Compared<string | null, A>, text: [Dates<A>] extends [never] ? string : never): Condition;
  isNull(): Condition;
  isNotNull(): Condition;
}
/** What `where()` and `on` take. See `docs/query-builder.md#conditions`. */
export interface Condition extends Expr<boolean | null> {}

/** Marks what `reveal()` gave, so `orderBy()` does not take it. */
interface Marked {
  readonly [REVEALED]: true;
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
type HashOf<U> = true extends (U extends { readonly __select__: infer S; readonly __update__: infer W } ? IsJson<S, W> : never)
  ? never
  : [Extract<UpdateOf<U>, Date | number>] extends [never]
    ? ([Extract<SelectOf<U>, string>] extends [never] ? never : string) | Extract<SelectOf<U>, Uint8Array>
    : never;
/** What `reveal()` gives for the type inside `Secret<…>`: what a column of that type is, marked. */
type RevealedOf<U, N> = true extends (
  U extends { readonly __select__: infer S; readonly __update__: infer W } ? IsJson<S, W> : never
)
  ? RevealedJson<SelectOf<U> | N>
  : [Extract<UpdateOf<U>, Date>] extends [never]
    ? Revealed<SelectOf<U> | N>
    : Revealed<SelectOf<U> | N, Date>;

/** A column that can be neither read nor compared: one that is only written, and a secret one of a table that is only read. */
export interface WithheldColumn {
  readonly [SECRET]: 'this column cannot be read';
}

/** Of the column types only `JsonColumn` is written as text and read as something else. */
type IsJson<S, U> = [U] extends [never] ? false : [U] extends [string] ? ([S] extends [string | null] ? false : true) : false;

/** What the `null` of a nullable column becomes: the same kind of expression as the column beside it. */
type NullOf<Whole, N> = true extends (
  Whole extends { readonly __select__: infer S; readonly __update__: infer U } ? IsJson<S, U> : never
)
  ? JsonExpr<SelectOf<Whole> | N>
  : Expr<SelectOf<Whole> | N, never>;

// It distributes over `C` on purpose: only then does TypeScript see through it in a function that is generic over the table.
type Column<C, N, Whole = C> = C extends { readonly __select__: never; readonly __update__: infer U }
  ? [U] extends [never]
    ? WithheldColumn
    : SecretColumn<RevealedOf<U, N>, HashOf<U>>
  : C extends { readonly __select__: infer S; readonly __update__: infer U }
    ? [Extract<U, Date>] extends [never]
      ? [S] extends [null]
        ? NullOf<Whole, N>
        : IsJson<S, U> extends true
          ? JsonExpr<S | N>
          : Expr<S | N>
      : Expr<S | N, Date>
    : // The `null` of `Timestamp | null` must not hide the `Date` beside it.
      [C] extends [null]
      ? NullOf<Whole, N>
      : Expr<SelectOf<Whole> | N>;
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
/** The sources a query can name, by alias. */
export type Scope = Record<string, QuerySource<any, any, any, any>>;
/** What a callback gets: the columns of every source. */
export type View<S> = {
  readonly [A in keyof S]: S[A] extends QuerySource<infer T, infer N, infer DB, infer Name> ? Columns<T, N, DB, Name> : never;
};
type Nullable<S> = {
  [A in keyof S]: S[A] extends QuerySource<infer T, any, infer DB, infer Name> ? QuerySource<T, null, DB, Name> : never;
};
/** `{ alias: 'table' }`, as `from` and the joins take it. */
export type SourceArg<DB> = Readonly<Record<string, keyof DB & string>>;
type Added<DB, J, N> = { [A in keyof J]: QuerySource<J[A] extends keyof DB ? DB[J[A]] : never, N, DB, J[A]> };
/** An alias that is taken cannot be joined again. */
type Free<S> = { readonly [A in keyof S]?: never };
type IsUnion<T, U = T> = [T] extends [never] ? false : T extends unknown ? ([U] extends [T] ? false : true) : never;
/** `from` and a join take one source: two in one object would be a cross join nobody asked for. */
type One<J> = IsUnion<keyof J> extends true ? { readonly 'name one source': never } : unknown;

/** `from` takes one table name: the rows of a union would have the columns of either. A name that is generic is let through. */
type OneName<T> = IsUnion<T> extends true ? { readonly 'name one table': never } : unknown;

/** What `select()` returns: the names of a row and what each holds. */
export type Selection = Readonly<Record<string, Value<unknown> | undefined>> & { readonly [SOURCE]?: never };
type ValueOf<E> = E extends Value<infer T> ? T : never;
/** A column whose expression may be `undefined` is not selected then, so its key is optional. */
export type RowOf<Sel> = Flat<
  { -readonly [K in keyof Sel as undefined extends Sel[K] ? never : Exclude<K, symbol>]: ValueOf<Sel[K]> } & {
    -readonly [K in keyof Sel as undefined extends Sel[K] ? Exclude<K, symbol> : never]?: ValueOf<Sel[K]>;
  }
>;
/** Every readable column of a table: what a query without a `select()` selects. */
type AllOf<T> = { [C in ReadableKeys<T>]: Extract<Column<T[C], never>, Value<unknown>> };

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
/** A query over named sources before its `select()`. */
export interface QueryFrom<DB, S extends Scope> {
  /** A query is never awaited itself: with this signature `await query` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  innerJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): QueryFrom<DB, S & Added<DB, J, never>>;
  leftJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): QueryFrom<DB, S & Added<DB, J, null>>;
  rightJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): QueryFrom<DB, Nullable<S> & Added<DB, J, never>>;
  fullJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): QueryFrom<DB, Nullable<S> & Added<DB, J, null>>;
  /** Conditions of several calls all hold. Chain them: `a && b` in one callback is `b` alone. */
  where(condition: (sources: View<S>) => Condition): this;
  /** Adds the condition unless `value` is `undefined` or `null`, and hands it on. `false`, `0` and `''` add it. */
  whereIf<V, F extends (sources: View<S>, value: NonNullable<V>) => Condition>(value: V, condition: F & Switch<V, F>): this;
  orderBy(by: (sources: View<S>) => Sortable, direction?: Direction, options?: OrderOptions): this;
  select<Sel extends Selection>(columns: (sources: View<S>) => Sel): SelectQuery<RowOf<Sel>, Sel>;
}

/**
 * A query that can run: `rows()`, `first()`. Take it in a helper as `SelectQuery<{ id: number }>`. `Sel` keeps the expressions of
 * the selection it was built with.
 */
export interface SelectQuery<Row, Sel = unknown> {
  readonly [COLUMNS]?: Sel;
  /** A query is never awaited itself: with this signature `await query` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  limit(count: number): this;
  offset(count: number): this;
  /** Runs the query. A builder is never awaited itself. */
  rows(): Promise<Row[]>;
  /** The first row, or `undefined`. */
  first(): Promise<Row | undefined>;
  /** The first row of a query that always finds one. Without a row it throws a plain `Error`: a defect of the app, not an answer. */
  firstOrThrow(): Promise<Row>;
}
/** A query over one table: it can run at once, with every readable column. */
export interface TableSelectQuery<DB, Name extends keyof DB, Row, Sel = unknown> extends SelectQuery<Row, Sel> {
  /** Conditions of several calls all hold. Chain them: `a && b` in one callback is `b` alone. */
  where(condition: (table: Columns<DB[Name], never, DB, Name>) => Condition): this;
  /** Adds the condition unless `value` is `undefined` or `null`, and hands it on. `false`, `0` and `''` add it. */
  whereIf<V, F extends (table: Columns<DB[Name], never, DB, Name>, value: NonNullable<V>) => Condition>(
    value: V,
    condition: F & Switch<V, F>,
  ): this;
  orderBy(by: (table: Columns<DB[Name], never, DB, Name>) => Sortable, direction?: Direction, options?: OrderOptions): this;
  select<Sel extends Selection>(
    columns: (table: Columns<DB[Name], never, DB, Name>) => Sel,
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

/** The entry of the read builder for the tables of `DB`. */
export interface Reads<DB> {
  from<const T extends keyof DB & string>(table: T & OneName<T>): TableSelectQuery<DB, T, RowOf<AllOf<DB[T]>>, AllOf<DB[T]>>;
  from<const J extends SourceArg<DB>>(source: J & One<J>): QueryFrom<DB, Added<DB, J, never>>;
}
