/** The types of the read builder. A query says what a row of it holds; `builder.ts` is what runs. */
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
 *
 * A UUID that SQLite or MySQL keep as text is found by `eq` and `in` in capitals and in lower case; one stored in mixed case
 * only in that very form. On SQLite a comparison of times goes by the instant, while order takes the stored text, so a
 * column whose rows are stored in several forms sorts by its text there. Only a stored text that starts with a date
 * (`YYYY-MM-DD`) is a time there, anything else matches nothing, and fractions finer than milliseconds are cut: rows of
 * one millisecond are equal to a comparison and still sort by the rest, so a page by time and key needs times stored in
 * milliseconds. On a `managed: false` Postgres or MySQL connection a column that keeps microseconds is read in
 * milliseconds, so a value just read may not equal its row. On a `managed: false` MySQL connection all comparisons of
 * text follow the collation of the column.
 *
 * The types know text, numbers and times apart, not every column type: what does not fit the column (a text column against a
 * time, a fraction for an integer column, `contains()` on a decimal) is refused when the query runs, before it is sent.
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
   * The text anywhere in the value, in any letter case for letters with one lower case; accents count. An empty text adds no
   * condition. MySQL also finds `İ` and the Kelvin sign for `i` and `k`, and MySQL 8.4 cuts a text off at U+023A or U+023E
   * before it searches, so what follows is not found there. At most 64 different letters outside ASCII
   * that have a capital.
   */
  contains<A>(this: Compared<string | null, A>, text: [Dates<A>] extends [never] ? string : never): Condition;
  isNull(): Condition;
  isNotNull(): Condition;
}
/** What `where()` and `on` take. */
export interface Condition extends Expr<boolean | null> {}

/** Marks what `reveal()` gave, so `orderBy()` does not take it. */
interface Marked {
  readonly [REVEALED]: true;
}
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
export type Columns<T, N = never> = { readonly [C in keyof T]-?: Column<T[C], N> } & { readonly [SOURCE]?: Source<T, N> };

/** One table a query reads: its row type, and `null` when a join can leave it out. */
export interface Source<T, N> {
  readonly table: T;
  readonly nullable: N;
}
/** The sources a query can name, by alias. */
export type Scope = Record<string, Source<any, any>>;
/** What a callback gets: the columns of every source. */
export type View<S> = { readonly [A in keyof S]: S[A] extends Source<infer T, infer N> ? Columns<T, N> : never };
type Nullable<S> = { [A in keyof S]: S[A] extends Source<infer T, any> ? Source<T, null> : never };
/** `{ alias: 'table' }`, as `from` and the joins take it. */
export type SourceArg<DB> = Readonly<Record<string, keyof DB & string>>;
type Added<DB, J, N> = { [A in keyof J]: Source<J[A] extends keyof DB ? DB[J[A]] : never, N> };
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
export type AllOf<T> = { [C in ReadableKeys<T>]: Extract<Column<T[C], never>, Value<unknown>> };

/** NULL counts as the largest value in both. */
export type Direction = 'asc' | 'desc';
/** A query over named sources before its `select()`. */
export interface From<DB, S extends Scope> {
  /** A query is never awaited itself: with this signature `await query` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  innerJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): From<DB, S & Added<DB, J, never>>;
  leftJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): From<DB, S & Added<DB, J, null>>;
  rightJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): From<DB, Nullable<S> & Added<DB, J, never>>;
  fullJoin<const J extends SourceArg<DB>>(
    source: J & Free<S> & One<J>,
    on: (sources: View<S & Added<DB, J, never>>) => Condition,
  ): From<DB, Nullable<S> & Added<DB, J, null>>;
  /** Conditions of several calls all hold. Chain them: `a && b` in one callback is `b` alone. */
  where(condition: (sources: View<S>) => Condition): this;
  whereIf<V>(value: V, condition: (sources: View<S>, value: NonNullable<V>) => Condition): this;
  orderBy(by: (sources: View<S>) => Sortable, direction?: Direction): this;
  select<Sel extends Selection>(columns: (sources: View<S>) => Sel): Query<RowOf<Sel>, Sel>;
}

/** `Sel` keeps the expressions of the selection a query was built with. */
export interface Query<Row, Sel = unknown> {
  readonly [COLUMNS]?: Sel;
  /** A query is never awaited itself: with this signature `await query` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  limit(count: number): this;
  offset(count: number): this;
  /** Runs the query. A builder is never awaited itself. */
  rows(): Promise<Row[]>;
  first(): Promise<Row | undefined>;
  firstOrThrow(): Promise<Row>;
}
/** A query over one table: it can run at once, with every readable column. */
export interface TableQuery<T, Row, Sel = unknown> extends Query<Row, Sel> {
  /** Conditions of several calls all hold. Chain them: `a && b` in one callback is `b` alone. */
  where(condition: (table: Columns<T>) => Condition): this;
  whereIf<V>(value: V, condition: (table: Columns<T>, value: NonNullable<V>) => Condition): this;
  orderBy(by: (table: Columns<T>) => Sortable, direction?: Direction): this;
  select<Sel extends Selection>(columns: (table: Columns<T>) => Sel): TableQuery<T, RowOf<Sel>, Sel>;
}
/** The entry of the read builder for the tables of `DB`. */
export interface Reads<DB> {
  from<const T extends keyof DB & string>(table: T & OneName<T>): TableQuery<DB[T], RowOf<AllOf<DB[T]>>, AllOf<DB[T]>>;
  from<const J extends SourceArg<DB>>(source: J & One<J>): From<DB, Added<DB, J, never>>;
}
