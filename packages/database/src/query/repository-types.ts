/** The types of a repository's query. A file of its own: `types.ts` describes the queries of a `Database`. */
import type { Aggregates, Columns, RowOf, Selection, TableSelectQuery, Whole } from './types.ts';

/**
 * What `query()` of a repository gives: its table without the soft-deleted rows. You do not write it: it is what the compiler names
 * in the declaration of a method that returns a repository's query. See `docs/query-builder.md#in-a-repository`.
 */
export interface RepositoryQuery<DB, Name extends keyof DB, Row, Sel = unknown> extends TableSelectQuery<DB, Name, Row, Sel> {
  /** The soft-deleted rows too. */
  withTrashed(): this;
  select<S extends Selection & Whole<S>>(
    columns: (table: Columns<DB[Name], never, DB, Name>, fn: Aggregates) => S,
  ): RepositoryQuery<DB, Name, RowOf<S>, S>;
}
