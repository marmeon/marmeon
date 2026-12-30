/** The types of an insert, an update and a delete: what a column takes, and what is given back. */
import type { RunOptions } from './options.ts';
import type {
  Big,
  Columns,
  Condition,
  Expr,
  IsJson,
  JsonExpr,
  NotAsked,
  NotSql,
  OneName,
  Present,
  RowOf,
  SecretColumn,
  Selection,
  SelectOf,
  SqlExpr,
  Unmarked,
  Whole,
} from './types.ts';

type InsertOf<C> = C extends { readonly __insert__: infer I } ? InsertOf<I> : C;
/** As the column type says it: a plain `string` has none. */
type DirectInsertOf<C> = C extends { readonly __insert__: infer I } ? I : never;
type UpdatedOf<C> = C extends { readonly __update__: infer U } ? UpdatedOf<U> : C;
/** A secret column reads as nothing; the type inside `Secret<…>` says what it holds. */
type IsSecret<C> = [SelectOf<C>] extends [never] ? true : false;
type Inner<C> = C extends { readonly __update__: infer U } ? U : C;

/**
 * What an expression has to give for a column that reads as `S` and takes `U`. A time and a JSON column ask for their marks. The other
 * way round a time also goes where text is taken: that is refused when the query runs.
 */
type Computed<S, I, U> =
  IsJson<S, I, Present<U>> extends true
    ? JsonExpr<S> | SqlExpr<S>
    : [Extract<U, Date>] extends [never]
      ? Expr<S>
      : Expr<S, Date> | SqlExpr<S>;
/** Only a secret column takes what `reveal()` gave. */
type Expression<C> =
  IsSecret<C> extends true
    ? Computed<SelectOf<Inner<C>>, DirectInsertOf<Inner<C>>, UpdatedOf<C>>
    : Computed<SelectOf<C>, DirectInsertOf<C>, UpdatedOf<C>> & Unmarked;
/** What `NewRow` and `RowUpdate` say for a secret column of a time or JSON: the type inside `Secret<…>` as it is. */
type AsDeclared<C> = IsSecret<C> extends true ? Inner<C> : never;
/** `undefined` leaves the column out. */
type Given<C, V> = V | Big<V> | AsDeclared<C> | Expression<C> | undefined;

/** The columns an insert may leave out: those with a default, and those that take NULL. */
type Optional<T> = { [C in keyof T]-?: undefined extends InsertOf<T[C]> ? C : null extends InsertOf<T[C]> ? C : never }[keyof T];
type Closed<T, V extends 'insert' | 'update'> = {
  [C in keyof T]-?: [V extends 'insert' ? InsertOf<T[C]> : UpdatedOf<T[C]>] extends [never] ? C : never;
}[keyof T];
type InsertParts<T> = {
  readonly [C in Exclude<keyof T, Optional<T> | Closed<T, 'insert'>>]: Exclude<Given<T[C], InsertOf<T[C]>>, undefined>;
} & { readonly [C in Exclude<Optional<T>, Closed<T, 'insert'>>]?: Given<T[C], InsertOf<T[C]>> } & {
  readonly [C in Closed<T, 'insert'>]?: never;
};
// One type: only then does TypeScript refuse text or a promise for a table whose columns are all optional.
type InsertRow<T> = { [C in keyof InsertParts<T>]: InsertParts<T>[C] };
type UpdateRow<T> = {
  readonly [C in keyof T]?: [UpdatedOf<T[C]>] extends [never] ? never : Given<T[C], UpdatedOf<T[C]>>;
};
type KeyOf<V> = V extends unknown ? keyof V : never;
/**
 * Of what a callback or a variable gives, the columns the table has not: by itself TypeScript lets them pass there. Of a list, the
 * columns of every row.
 */
type NoOther<V, T> = string extends keyof T
  ? unknown
  : [Exclude<KeyOf<V>, keyof T>] extends [never]
    ? unknown
    : { readonly [C in Exclude<KeyOf<V>, keyof T>]: never };

/** `insertInto()` before its `values()`. */
export interface InsertInto<DB, Name extends keyof DB> {
  /** A write is never awaited itself: with this signature `await` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  /**
   * One row or many. A column that a row leaves out, or gives as `undefined`, gets its default; `null` is NULL. An empty list writes
   * nothing. See `docs/query-builder.md#writing`.
   */
  values<V extends InsertRow<DB[Name]>>(
    rows: (V & NoOther<V, DB[Name]>) | readonly (V & NoOther<V, DB[Name]>)[],
  ): InsertQuery<DB, Name>;
}
/** `update()` before its `set()`. */
export interface UpdateTable<DB, Name extends keyof DB> {
  /** A write is never awaited itself: with this signature `await` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  /**
   * The columns to change and their values, or a callback that computes them from the row as it was. A column given as `undefined` is
   * left as it is, and without any column with a value it throws a `TypeError`. See `docs/query-builder.md#writing`.
   */
  set<const A extends UpdateRow<DB[Name]> | ((table: Columns<DB[Name], never, DB, Name>) => UpdateRow<DB[Name]>)>(
    // Told apart by what was inferred, not by a union of the two forms: a variable of one of several values is taken as values.
    values: A &
      (A extends (...given: never) => infer V
        ? (table: Columns<DB[Name], never, DB, Name>) => NoOther<V, DB[Name]>
        : NoOther<A, DB[Name]>),
  ): WriteQuery<DB, Name>;
}
declare const UPSERT: unique symbol;

/** What `onConflict()` takes: a column as its callback gets it, also a secret one, which is only compared. What `sql` gives is none. */
type ConflictColumn = (Expr<unknown> & NotAsked & NotSql) | SecretColumn<unknown, never>;

/** An insert that can run. */
export interface InsertQuery<DB, Name extends keyof DB> {
  /** A write is never awaited itself: with this signature `await` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  /**
   * What happens to a row whose values in these columns are there already. They are all columns of the primary key or of one unique
   * index, and every row gives each a value. It throws a `TypeError` itself for an empty list, a column named twice and what is no
   * column: a condition or `coalesce()` has the type of one. Columns that are no key, and a row without a value for one, are refused by
   * `run()`, before anything is sent. See `docs/query-builder.md#insert-or-update`.
   */
  onConflict(
    columns: (table: Columns<DB[Name], never, DB, Name>) => ConflictColumn | readonly [ConflictColumn, ...ConflictColumn[]],
  ): OnConflict<DB, Name>;
  /** Gives columns of the written rows. Refused on MySQL. */
  returning<Sel extends Selection & Whole<Sel>>(
    columns: (table: Columns<DB[Name], never, DB, Name>) => Sel,
  ): WrittenRows<RowOf<Sel>>;
  /** Runs the insert and says how many rows it wrote. A value a unique index holds already is the driver's error. */
  run(options?: RunOptions): Promise<number>;
}
/** `onConflict()` before it says what happens. */
export interface OnConflict<DB, Name extends keyof DB> {
  /** A write is never awaited itself: with this signature `await` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  /**
   * Changes the row that is there. The callback gets that row, and `excluded`, the row that was to be inserted. It throws a `TypeError`
   * itself for a callback that gives no column or a value that is no value of a column. `run()` refuses the rest, such as two rows of one
   * insert with the same key or a changed key column. `run()` also throws where another unique index holds a value of the new row and the
   * key finds no row, or where a value written here is taken: then nothing is changed. See `docs/query-builder.md#insert-or-update`.
   */
  doUpdate<V extends UpdateRow<DB[Name]>>(
    values: (table: Columns<DB[Name], never, DB, Name>, excluded: Columns<DB[Name], never, DB, Name>) => V & NoOther<V, DB[Name]>,
  ): UpsertQuery<DB, Name>;
  /** Leaves the row that is there as it is. Refused on MySQL, where `insertMissing()` of a repository does it. */
  doNothing(): UpsertQuery<DB, Name>;
}
/** An insert that says what it does with a row that is there already. */
export interface UpsertQuery<DB, Name extends keyof DB> {
  /** A plain insert, update or delete is no upsert to the types. */
  readonly [UPSERT]: true;
  /** A write is never awaited itself: with this signature `await` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  /** Gives columns of the rows it wrote: with `doNothing()` only the new ones. Refused on MySQL. */
  returning<Sel extends Selection & Whole<Sel>>(
    columns: (table: Columns<DB[Name], never, DB, Name>) => Sel,
  ): WrittenRows<RowOf<Sel>>;
  /** Runs it and says how many rows it wrote: with `doUpdate()` every row given, also one that changed nothing; with `doNothing()` the new ones. */
  run(options?: RunOptions): Promise<number>;
}
/** An update or a delete. It runs only with a condition that can leave out a row, or with `all()`. */
export interface WriteQuery<DB, Name extends keyof DB> {
  /** A write is never awaited itself: with this signature `await` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  /**
   * Conditions of several calls all hold. At least one of them has to be able to leave out a row, or the write is refused. See
   * `docs/query-builder.md#which-rows`.
   */
  where(condition: (table: Columns<DB[Name], never, DB, Name>) => Condition): this;
  /** Every row of the table is meant. Not beside `where()`. */
  all(): this;
  /** Gives columns of the written rows: after an update as they are now, after a delete as they were. Refused on MySQL. */
  returning<Sel extends Selection & Whole<Sel>>(
    columns: (table: Columns<DB[Name], never, DB, Name>) => Sel,
  ): WrittenRows<RowOf<Sel>>;
  /**
   * Runs it and says how many rows the condition chose, also those an update left as they were. A value a unique index holds already is
   * the driver's error.
   */
  run(options?: RunOptions): Promise<number>;
}
/** A write with `returning()`. Each of its methods runs the whole write. */
export interface WrittenRows<Row> {
  /** A write is never awaited itself: with this signature `await` does not compile, and at run time it throws. */
  then(notAwaited: never): void;
  /** Runs the write and gives a row for each row it wrote, in no order. */
  rows(options?: RunOptions): Promise<Row[]>;
  /** Runs the write and gives one of its rows, or `undefined` where it wrote none. */
  first(options?: RunOptions): Promise<Row | undefined>;
  /** {@link first} for a write that always writes a row. Without one it throws a plain `Error`. */
  firstOrThrow(options?: RunOptions): Promise<Row>;
}

/** What an insert or an update puts into a column of `C`, a union of columns: `never` where none of them is written. */
type Written<C> = C extends { readonly __insert__: infer I; readonly __update__: infer U } ? I | U : C;
/**
 * The tables of `DB` a write may touch: those with a column that is written at all, which a table of another module has not. You do
 * not write it: it is what the compiler names in the declaration of a method that returns a database.
 */
export type WritesOf<DB> = { [T in keyof DB as [Written<DB[T][keyof DB[T]]>] extends [never] ? never : T]: DB[T] };

/** The writes of a `Database` for the tables of `DB`. */
export interface Writes<DB> {
  /** Starts an insert: `db.insertInto('posts').values({ title }).run()`. See `docs/query-builder.md#writing`. */
  insertInto<const T extends keyof DB & string>(table: T & OneName<T>): InsertInto<DB, T>;
  /** Starts an update: `db.update('posts').set({ title }).where((p) => p.id.eq(id)).run()`. */
  update<const T extends keyof DB & string>(table: T & OneName<T>): UpdateTable<DB, T>;
  /** Starts a delete. The rows are gone, also of a table with soft deletes. */
  deleteFrom<const T extends keyof DB & string>(table: T & OneName<T>): WriteQuery<DB, T>;
}
