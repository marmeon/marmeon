import { sql, type ExpressionBuilder } from 'kysely';
import type { Connection, RowOf, SelectQuery } from './builder.ts';
import { castDecimal } from './mysql-decimal.ts';
import { keyset, paginate, type CheckPageRequest, type Paginated, type PageRequest } from './pagination.ts';
import { CONNECTION, KEY_COLUMN, READ_ROWS, RepositoryBase, staticsOf, type RowRead, type RowReader } from './repository-base.ts';
import { softDeleteFilter } from './schema-resolver.ts';
import { readAs } from './secrets.ts';
import type { Tables } from './types.ts';

export { compareKeys, parameterLimit, RecordNotFoundError } from './repository-base.ts';
export type { DuplicateError, Exact, PrimaryKeyOf, RepositoryBindingWith } from './repository-base.ts';

/**
 * Optional base for a table's repository — rows in, rows out: no identity map, no lazy loading, no dirty tracking. Declare
 * the table again as a value (`static table = 'users' as const`); the only dependency is the connection, which is what lets
 * {@link using} bind one to a transaction. Soft deletes and timestamps follow the table's migration (`softDeletes()`,
 * `timestamps()`). See `docs/queries.md#repositories`.
 */
export abstract class Repository<T extends keyof DB & string, DB = Tables> extends RepositoryBase<T, DB> {
  /** The connection or the transaction this instance works in. */
  protected get db(): Connection<DB> {
    return super[CONNECTION];
  }

  /**
   * @internal `db`, which a class may override: {@link transaction} and {@link insertMissing} ask whether it is a transaction. `transaction()`
   * runs on it only when it is one, or when the repository is bound with `using()`.
   */
  protected override get [CONNECTION](): Connection<DB> {
    return this.db;
  }

  get #name(): string {
    return staticsOf(this).table;
  }

  /**
   * A select on the table — without soft-deleted rows when its migration called `softDeletes()`; `query().withTrashed()` keeps
   * them.
   */
  query(): SelectQuery<DB, T, {}> {
    return (super[CONNECTION] as Connection<any>)
      .selectFrom(this.#name)
      .where(softDeleteFilter(this.#name)) as unknown as SelectQuery<DB, T, {}>;
  }

  /**
   * One page of a query on this repository's connection — which page: the route's parsed query (`ctx.query`, with `pageQuery()` in
   * its schema) or `{ page, perPage }`: `this.paginate(this.query().selectAll().orderBy('id'), ctx.query)`.
   */
  paginate<TB extends keyof DB, O, const Q = PageRequest>(
    query: SelectQuery<DB, TB, O>,
    request?: CheckPageRequest<Q>,
  ): Promise<Paginated<O>> {
    return paginate(this.db, query, request as PageRequest | undefined);
  }

  /**
   * The rows in batches of `size`, by their primary key — no offset: rows removed meanwhile do not make it skip others. A row added
   * meanwhile comes at the end — or, when another transaction commits it later with a smaller key, not at all. One query per batch; `query` narrows what is read (conditions, relations). See `docs/queries.md#reading`.
   *
   * ```ts
   * for await (const users of this.chunk(500, (query) => query.where('email_verified_at', 'is', null))) …
   * ```
   */
  async *chunk<O = RowOf<DB[T]>>(
    size: number,
    query?: (query: SelectQuery<DB, T, RowOf<DB[T]>>) => SelectQuery<DB, T, O>,
  ): AsyncGenerator<O[], void, undefined> {
    if (!Number.isSafeInteger(size) || size < 1)
      throw new RangeError(`chunk() takes a size that is a whole number ≥ 1, got ${size}.`);
    const all = this.query().selectAll() as unknown as SelectQuery<DB, T, RowOf<DB[T]>>;
    const base = query ? query(all) : (all as unknown as SelectQuery<DB, T, O>);
    const column = await this[KEY_COLUMN]();

    // The batches go by key: another order would be dropped without a word.
    if (base.toOperationNode().orderBy)
      throw new TypeError('chunk() reads the rows in the order of their primary key — leave orderBy() out of its callback.');
    let after: unknown[] | undefined;

    for (;;) {
      const rows = await keyset(base, [`${this.#name}.${column}`], after, 'asc', size).execute();
      const last = rows.at(-1) as Record<string, unknown> | undefined;

      if (last && !Object.hasOwn(last, column))
        throw new TypeError(
          `chunk() reads the rows by their key "${column}", but the query does not select it — keep it in the selection.`,
        );
      if (rows.length > 0) yield rows;
      if (!last || rows.length < size) return;
      after = [last[column]];
    }
  }

  /** @internal */
  protected override [READ_ROWS](): RowReader {
    const query = this.query() as unknown as SelectQuery<any, any, any>;

    return (read) => this.#read(query, read);
  }

  /** `read` on `query`, which the class's `query()` gave. */
  #read(query: SelectQuery<any, any, any>, read: RowRead): Promise<Record<string, unknown>[]> {
    const { columns, where, relations, keys, limit, trashed, lock, first, on, ...rest } = read;
    let rows = trashed ? query.withTrashed() : query;

    // A field of `RowRead` that is not taken above is a compile error: every one is binding.
    rest satisfies Record<string, never>;
    // Only a class with a scope is asked to read on another connection, and this one has none.
    if (on !== undefined) throw new TypeError('This repository reads on its own connection alone, so the query was not sent.');

    if (columns === 'all') rows = rows.selectAll();
    else if (columns === 'count') rows = rows.select(sql<number | string>`count(*)`.as('count'));
    // By its name, not as a list of one: an overridden `query()` may look at what is selected.
    else if (columns !== 'none' && columns.length === 1) rows = rows.select(columns[0]!);
    else if (columns !== 'none') rows = rows.select(columns);
    // A statement selects something: the keys, or a constant.
    else if (!keys?.length) rows = rows.select(sql<number>`1`.as('found'));
    // The names come from the code's types and are checked against the metadata when the query runs.
    for (const name of relations ?? []) rows = rows.with(name as never);
    for (const condition of where ?? []) {
      const { column, isNull, equals, decimal, bytes, json, ...other } = condition;

      other satisfies Record<string, never>;
      // Kysely compares a JSON column as the database does it.
      void json;

      if (isNull === true) {
        rows = rows.where(column, 'is', null);
        continue;
      }

      rows = rows.where(column, '=', decimal ? castDecimal(equals, decimal) : equals);
      // The plain comparison stays for the index; the one on bytes (the column as utf8mb4, whatever its character set) makes it exact.
      if (bytes)
        rows = rows.where(
          sql<boolean>`cast(convert(${sql.ref(`${this.#name}.${column}`)} using utf8mb4) as binary) = cast(${equals} as binary)`,
        );
    }

    if (lock) rows = rows.forUpdate();
    // Through the mark of `secret()`, so a key that is a secret column can be compared too.
    for (const { column, alias } of keys ?? [])
      rows = rows.select((eb: ExpressionBuilder<any, any>) => readAs(eb, column, alias));
    if (limit !== undefined) rows = rows.limit(limit);
    // An aggregate always has its row, unless an overridden `query()` leaves it none.
    if (columns === 'count') return rows.executeTakeFirstOrThrow().then((row) => [row]);
    if (first) return rows.executeTakeFirst().then((row) => (row === undefined ? [] : [row]));

    return rows.execute();
  }
}
