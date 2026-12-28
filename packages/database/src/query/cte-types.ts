/** The types of queries with a name. `ctes.ts` is what runs. */
import type { Absent, HeldBy } from './set-types.ts';
import type { DerivedTable, HashCondition, IsUnion, JsonExpr, Marked, NullValue, RelatedValue } from './types.ts';

declare const NAMED: unique symbol;

/** `DB` with the rows of a query under its name. It also records the name: a named query is never a table that is seen. */
export type WithNamed<DB, Name extends string, T> = DB & { readonly [K in Name]: T } & (string extends Name
    ? unknown
    : { readonly [NAMED]?: { readonly [K in Name]: true } });

/** The names of the queries `DB` has. */
export type NamedIn<DB> = DB extends { readonly [NAMED]?: infer N } ? keyof N : never;

/** `unknown` for a name that a query can have, otherwise the message the compiler shows. */
export type CteName<DB, Name extends string> = string extends Name
  ? { readonly 'write the name itself here: its type has to be known': never }
  : IsUnion<Name> extends true
    ? { readonly 'give one name': never }
    : string extends keyof DB
      ? unknown
      : [Extract<keyof DB, Name>] extends [never]
        ? unknown
        : { readonly 'a table or an earlier query has this name': Name };

/**
 * `maxDepth`, or the message the compiler shows: whether there is a column `depth` has to be known. Of an optional property alone the compiler
 * forgets that it may be `undefined`, so it is read from one that is not. `M` is what was passed: of `any`, `D` learns nothing.
 */
export type MaxDepth<D, M> = { readonly maxDepth?: M } & (0 extends 1 & M
  ? Undecided
  : | { readonly maxDepth?: undefined }
    | {
        readonly maxDepth: [undefined] extends [D] ? D & Undecided : D;
      });
interface Undecided {
  readonly 'maxDepth adds a column, so it is given or left out: write the query twice, or pass a number always': never;
}

/** A text, a number or a truth value of its own that `constant()` gives in `start` is one of many in the rows after it. */
type Wide<T> = [Exclude<T, null>] extends [boolean]
  ? T extends boolean
    ? boolean
    : T
  : IsUnion<Exclude<T, null>> extends true
    ? T
    : T extends string
      ? string
      : T extends number
        ? number
        : T;
type OnlyNull<E> = unknown extends E ? false : [Exclude<E, NullValue<any>>] extends [never] ? true : false;
type SelOf<S, K> = unknown extends S ? unknown : S[K & keyof S];
type WideRow<A> = { [K in keyof A]: Wide<A[K]> };
type WithDepth<T, D> = [D] extends [undefined] ? T : T & { readonly depth: number };

/** What `next` reads: the columns of `start`. */
export type StepTable<A, SA, D> = WithDepth<DerivedTable<WideRow<A>, SA>, D>;
/** The columns that are only NULL in `start`. */
type NullInStart<A, SA> = { [K in keyof A]-?: OnlyNull<SelOf<SA, K>> extends true ? K : never }[keyof A];
/**
 * The columns of `next` that a column which is only NULL in `start` can hold. Where its own is only NULL too, it may hand on another such
 * column, which got a value from `next`: then any of them.
 */
type Fill<A, SA, SB, K> = OnlyNull<SelOf<SB, K>> extends true ? NullInStart<A, SA> : K;

/** What a recursion gives: a column that is only NULL in `start` holds what `next` gives. */
export type RecursionTable<A, SA, B, SB, D> = WithDepth<
  DerivedTable<
    { [K in keyof A]: OnlyNull<SelOf<SA, K>> extends true ? A[K] | B[Fill<A, SA, SB, K> & keyof B] : Wide<A[K]> },
    unknown extends SA
      ? unknown
      : { [K in keyof SA]: OnlyNull<SA[K]> extends true ? SA[K] | SelOf<SB, Fill<A, SA, SB, K>> : SA[K] }
  >,
  D
>;

type Bytes<A> = { [K in keyof A]-?: [Extract<A[K], Uint8Array>] extends [never] ? never : K }[keyof A];
/** `unknown` where a recursion can give the columns, otherwise the message the compiler shows. */
type Given<A, SA> = [Absent<A>] extends [never]
  ? [HeldBy<SA, RelatedValue<any>>] extends [never]
    ? [HeldBy<SA, Marked | HashCondition>] extends [never]
      ? [HeldBy<SA, JsonExpr<any>>] extends [never]
        ? [Bytes<A>] extends [never]
          ? unknown
          : { readonly 'a recursion gives no bytes: join them outside by the key': Bytes<A> }
        : { readonly 'a recursion gives no JSON: join it outside by the key': HeldBy<SA, JsonExpr<any>> }
      : { readonly 'a recursion never gives a secret': HeldBy<SA, Marked | HashCondition> }
    : { readonly 'a recursion gives no rows of a relation: load them outside': HeldBy<SA, RelatedValue<any>> }
  : { readonly 'a column that may be absent cannot be a column here': Absent<A> };

/** What `start` has to give. */
export type FitsStart<A, SA, D> = string extends keyof A
  ? unknown
  : [D] extends [undefined]
    ? Given<A, SA>
    : 'depth' extends keyof A
      ? { readonly 'maxDepth adds the column depth by itself': never }
      : Given<A, SA>;

type Unfit<A, B, SA> = {
  [K in keyof A]-?: OnlyNull<SelOf<SA, K>> extends true ? never : [B[K & keyof B]] extends [Wide<A[K]>] ? never : K;
}[keyof A];
/** What `next` has to give: the columns of `start`, `null` only where that can. */
export type FitsNext<A, B, SA, SB> = unknown extends B
  ? unknown
  : string extends keyof A | keyof B
    ? unknown
    : [Exclude<keyof A, keyof B>] extends [never]
      ? [Exclude<keyof B, keyof A>] extends [never]
        ? unknown extends Given<B, SB>
          ? [Unfit<A, B, SA>] extends [never]
            ? unknown
            : { readonly 'these columns hold another type in start, or are never null there': Unfit<A, B, SA> }
          : Given<B, SB>
        : { readonly 'start does not select': Exclude<keyof B, keyof A> }
      : { readonly 'next does not select': Exclude<keyof A, keyof B> };
