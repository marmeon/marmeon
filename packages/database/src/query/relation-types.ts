/** The types of the relations of a query: which names there are, and what each gives. */
import type { Relations } from '../types.ts';
import type { NamedIn } from './cte-types.ts';
import type {
  Columns,
  Condition,
  Direction,
  NotAsked,
  OrderOptions,
  ReadableOf,
  RowOf,
  Selection,
  Sortable,
  Switch,
  Value,
  Whole,
} from './types.ts';

/** A relation that holds a list. */
export interface ListRelation {
  readonly kind: 'hasMany' | 'belongsToMany';
}

/** The names of `DB` that stand for tables: a query with a name is none, also where it is called like a table. */
type TablesIn<DB> = Exclude<keyof DB, NamedIn<DB>>;

/**
 * Whether `DB` has every table the relation reads: a module sees only its own and those exposed to it. SECURITY: a named query called like
 * another module's table does not open it, and one called like a table of the schema has none of its relations.
 */
export type Sees<DB, R, Of = never> = [Of] extends [TablesIn<DB>]
  ? R extends { readonly table: infer T; readonly pivot: infer P }
    ? [T | P] extends [TablesIn<DB>]
      ? true
      : false
    : R extends { readonly table: infer T }
      ? [T] extends [TablesIn<DB>]
        ? true
        : false
      : false
  : false;

/**
 * The relations of a table, by name: `db:types` writes them from the foreign keys. A query that is read like a table has the name
 * `never`, and without the brackets every relation.
 */
export type RelationsOf<Name> = [Name] extends [never] ? {} : Name extends keyof Relations ? Relations[Name] : {};

type RelationAt<Name, K> = Name extends keyof Relations ? (K extends keyof Relations[Name] ? Relations[Name][K] : never) : never;

/** The table a relation leads to. */
export type Target<DB, Name, K> = RelationAt<Name, K> extends { readonly table: infer T extends keyof DB } ? T : never;

/** A row with every column that can be read. */
export type RowIn<DB, Name extends keyof DB> = RowOf<ReadableOf<DB[Name], never>>;

/** A list, or one row: `null` where a join can leave out the row outside, or a condition the one inside. */
export type Loaded<Name, K, N, Row, Maybe> = K extends unknown
  ? RelationAt<Name, K> extends ListRelation
    ? Row[]
    : RelationAt<Name, K> extends { readonly nullable: false }
      ? Row | N | Maybe
      : Row | null
  : never;

/** What `Maybe` starts as: `null` unless the row outside always has one, so only there it says something. */
export type Unfiltered<Name, K> = RelationAt<Name, K> extends { readonly nullable: false } ? never : null;

/** The related rows a number or a condition asks for. */
export interface RelatedFilter<DB, Name extends keyof DB> {
  /** Conditions of several calls all hold. */
  where(condition: (table: Columns<DB[Name], never, DB, Name>) => Condition): RelatedFilter<DB, Name>;
  /** Adds the condition unless `value` is `undefined` or `null`, and hands it on. `false`, `0` and `''` add it. */
  whereIf<V, F extends (table: Columns<DB[Name], never, DB, Name>, value: NonNullable<V>) => Condition>(
    value: V,
    condition: F & Switch<V, F>,
  ): RelatedFilter<DB, Name>;
  /** Soft-deleted rows too, for this relation alone. */
  withTrashed(): RelatedFilter<DB, Name>;
}

declare const LOADED: unique symbol;

/** The related rows to load. `Maybe` is `null` once something can leave out the row a relation always has. */
export interface RelatedQuery<DB, Name extends keyof DB, Row, Maybe> {
  readonly [LOADED]?: { readonly row: Row; readonly maybe: Maybe };
  /** Conditions of several calls all hold. */
  where(condition: (table: Columns<DB[Name], never, DB, Name>) => Condition & NotAsked): RelatedQuery<DB, Name, Row, null>;
  /** Adds the condition unless `value` is `undefined` or `null`, and hands it on. `false`, `0` and `''` add it. */
  whereIf<V, F extends (table: Columns<DB[Name], never, DB, Name>, value: NonNullable<V>) => Condition & NotAsked>(
    value: V,
    condition: F & Switch<V, F>,
  ): RelatedQuery<DB, Name, Row, null>;
  /** Soft-deleted rows too, for this relation alone. */
  withTrashed(): RelatedQuery<DB, Name, Row, Maybe>;
  /** Rows that are equal in every order come by the primary key. */
  orderBy(
    by: (table: Columns<DB[Name], never, DB, Name>) => Sortable,
    direction?: Direction,
    options?: OrderOptions,
  ): RelatedQuery<DB, Name, Row, Maybe>;
  /** How many rows for each row outside. */
  limit(count: number): RelatedQuery<DB, Name, Row, null>;
  offset(count: number): RelatedQuery<DB, Name, Row, null>;
  select<Sel extends Selection & Whole<Sel> & Readonly<Record<string, (Value<unknown> & NotAsked) | undefined>>>(
    columns: (table: Columns<DB[Name], never, DB, Name>) => Sel,
  ): RelatedQuery<DB, Name, RowOf<Sel>, Maybe>;
}
