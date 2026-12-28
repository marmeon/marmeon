/** The types of queries put together. `sets.ts` and `columns.ts` are what runs. */
import type {
  Columns,
  DerivedTable,
  Direction,
  HashCondition,
  JsonExpr,
  Marked,
  NullValue,
  OrderOptions,
  Reads,
  RelatedValue,
  SelectQuery,
  Sortable,
} from './types.ts';

/**
 * A query that knows its columns, so that another one's rows can be put together with its own. The other query selects the same names,
 * in any order. See `docs/query-builder.md#combining-queries`.
 */
export interface Selected<DB, Row, Sel = unknown> extends SelectQuery<Row, Sel> {
  /** The rows of both, each once. */
  union<R, S>(branch: (db: Reads<DB>) => SelectQuery<R, S> & Fits<Row, R, Sel, S, true>): Combined<DB, Both<Row, R>, Sel | S>;
  /** The rows of both, all of them: also one that is in both, or twice in one. */
  unionAll<R, S>(branch: (db: Reads<DB>) => SelectQuery<R, S> & Fits<Row, R, Sel, S, false>): Combined<DB, Both<Row, R>, Sel | S>;
  /** The rows that are in both, each once. */
  intersect<R, S>(
    branch: (db: Reads<DB>) => SelectQuery<R, S> & Fits<Row, R, Sel, S, true>,
  ): Combined<DB, Widen<Row, R>, Sel | S>;
  /** The rows of this query that the other one does not have, each once. */
  except<R, S>(branch: (db: Reads<DB>) => SelectQuery<R, S> & Fits<Row, R, Sel, S, true>): Combined<DB, Widen<Row, R>, Sel | S>;
}

/**
 * Queries put together. `orderBy()`, `limit()` and `offset()` are those of the whole; the next `union()` takes the whole as its first
 * query. See `docs/query-builder.md#combining-queries`.
 */
export interface Combined<DB, Row, Sel = unknown> extends Selected<DB, Row, Sel> {
  /** By the columns the queries give. */
  orderBy(by: (row: Columns<DerivedTable<Row, Sel>>) => Sortable, direction?: Direction, options?: OrderOptions): this;
  /** Every operator but `unionAll()` gives each row once already. */
  distinct(this: never): never;
  /** The rows are those of several queries. */
  forUpdate(this: never): never;
  /** The rows are those of several queries. */
  forShare(this: never): never;
}

/** The columns of `A` that hold a text of its own where the other query gives any: the database may write its values anew. */
type Narrow<A, B> = {
  [K in keyof A]-?: K extends keyof B
    ? string extends B[K]
      ? string extends A[K]
        ? never
        : [Extract<A[K], string>] extends [never]
          ? never
          : K
      : never
    : never;
}[keyof A];
type Widen<A, B> = [Narrow<A, B>] extends [never]
  ? A
  : { [K in keyof A]: K extends Narrow<A, B> ? string | Exclude<A[K], string> : A[K] };
type Both<A, B> = Either<Widen<A, B>, Widen<B, A>>;

/** `A | B`, or the one of them that covers the other, so that two queries of one shape give one row type. */
type Either<A, B> = [B] extends [A] ? A : [A] extends [B] ? B : A | B;

type Kind<T> = T extends null | undefined
  ? never
  : T extends string
    ? 'text'
    : T extends number
      ? 'number'
      : T extends boolean
        ? 'boolean'
        : T extends bigint
          ? 'bigint'
          : 'object';
/** A column that is only ever `null` meets every other. */
type Meets<A, B> = [Kind<A>] extends [Kind<B>] ? true : [Kind<B>] extends [Kind<A>] ? true : false;
export type Absent<R> = { [K in keyof R]-?: {} extends Pick<R, K> ? K : never }[keyof R];
type Other<A, B> = { [K in keyof A]-?: Meets<A[K], B[K & keyof B]> extends true ? never : K }[keyof A];
export type HeldBy<S, E> = unknown extends S
  ? never
  : S extends unknown
    ? { [K in keyof S]-?: [Extract<S[K], E>] extends [never] ? never : K }[keyof S]
    : never;
/**
 * `unknown` where the columns of the second query fit those of the first, otherwise the message the compiler shows. What the databases
 * tell apart and TypeScript does not, such as text and a UUID, is refused when the query runs, as is a column more in one of two
 * queries that a callback chooses between.
 */
type Fits<A, B, SA, SB, Compares> = string extends keyof A | keyof B
  ? unknown
  : [Exclude<keyof A, keyof B>] extends [never]
    ? [Exclude<keyof B, keyof A>] extends [never]
      ? [Absent<A> | Absent<B>] extends [never]
        ? [HeldBy<SA | SB, RelatedValue<any>>] extends [never]
          ? [Other<A, B>] extends [never]
            ? Compares extends true
              ? Comparable<SA | SB>
              : [OneJson<SA, SB>] extends [never]
                ? unknown
                : { readonly 'JSON is put together with JSON only': OneJson<SA, SB> }
            : { readonly 'these columns hold another type in the query before': Other<A, B> }
          : { readonly 'the rows of a relation cannot be a column here': HeldBy<SA | SB, RelatedValue<any>> }
        : { readonly 'a column that may be absent cannot be a column here': Absent<A> | Absent<B> }
      : { readonly 'the query before does not select': Exclude<keyof B, keyof A> }
    : { readonly 'this query does not select': Exclude<keyof A, keyof B> };
/** The columns that hold JSON in one query and a value of another kind in the other. */
type OneJson<SA, SB> = unknown extends SA | SB
  ? never
  : SA extends unknown
    ? {
        [K in keyof SA]-?: K extends keyof SB
          ? [JsonBeside<SA[K], SB[K]> | JsonBeside<SB[K], SA[K]>] extends [never]
            ? never
            : K
          : never;
      }[keyof SA]
    : never;
type JsonBeside<E, F> = [Extract<E, JsonExpr<any>>] extends [never]
  ? never
  : [Exclude<F, JsonExpr<any> | NullValue<null>>] extends [never]
    ? never
    : true;
type Comparable<S> = [HeldBy<S, Marked | HashCondition>] extends [never]
  ? [HeldBy<S, JsonExpr<any>>] extends [never]
    ? unknown
    : { readonly 'JSON is not compared: use unionAll()': HeldBy<S, JsonExpr<any>> }
  : { readonly 'a secret is not compared: use unionAll()': HeldBy<S, Marked | HashCondition> };
