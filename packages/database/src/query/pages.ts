/** Pages of a query by number and by cursor, for the queries of this entry point. */
import type { Kysely } from 'kysely';
import {
  checkPerPage,
  cursorOrder,
  cursorValues,
  InvalidCursorError,
  pageMeta,
  pageNumbers,
  type CheckPageRequest,
  type CursorOptions,
  type CursorPaginated,
  type CursorValue,
  type PageRequest,
  type Paginated,
} from '../pagination.ts';
import type { SchemaMetadata } from '../metadata.ts';
import { connectionOf, isQuery, refuseForeign, returned, Root, rootConnection, selecting } from './builder.ts';
import { aggregate, derived, holdsAggregate, holdsSql, output, select, type SelectNode } from './nodes.ts';
import { quotedName } from './names.ts';
import { render, renderPage } from './render.ts';
import { cursorOptionsOf } from './options.ts';
import { cursorValueOf, placed, type SeekColumn } from './seek.ts';
import { runStatement, usableMetadata } from './statement.ts';
import type { Expr, HashCondition, JsonExpr, NullValue, Revealed, SelectQuery, SqlExpr } from './types.ts';
import type { QueryRoot } from './database.ts';

/**
 * One page of the query, and how many rows it has in all: `paginate(db, query, ctx.query)`. Two statements, both where the query was
 * built. A query with a limit, an offset or a lock is refused. See `docs/query-builder.md#pages`.
 */
export async function paginate<Row, const Q = PageRequest>(
  db: Pick<QueryRoot<any, any>, 'from'>,
  query: SelectQuery<Row, any>,
  request?: CheckPageRequest<Q>,
): Promise<Paginated<Row>> {
  const { page, perPage } = pageNumbers(request as PageRequest | undefined);
  const { node, handle } = listed(query, 'paginate()');

  if (!(db instanceof Root)) {
    refuseForeign(db);
    throw new TypeError(
      'paginate() of `@marmeon/database/query` takes the `Database` of that entry point first: databaseOf(connection) makes one. The query was not sent.',
    );
  }

  if (usableMetadata(rootConnection(db)()) !== usableMetadata(handle))
    throw new TypeError(
      'paginate() got a query of another connection than its database: give it the database the query was built on. The query was not sent.',
    );
  const offset = (page - 1) * perPage;
  // Beyond it no number is exact, and MySQL takes none: no table has that many rows.
  const reachable = Number.isSafeInteger(offset);
  const rowsOfPage = select({ ...node, limit: perPage, offset: reachable ? offset : 0 });
  const counting = countOf(node);
  const { rows: counted } = await runStatement(handle, 'select', (metadata) => {
    // First, so that a page that is refused sends no count.
    render(rowsOfPage, metadata);

    return render(counting, metadata);
  });
  const rows = reachable ? (await runStatement(handle, 'select', (metadata) => render(rowsOfPage, metadata))).rows : [];

  return { data: rows as Row[], meta: pageMeta(page, perPage, Number(counted[0]!.count), rows.length) };
}

/**
 * How many rows a query has. Its order and what it selects are left out, where they decide nothing: distinct rows are counted as they
 * are selected, and an aggregate or SQL of the app can change how many rows there are.
 */
function countOf(node: SelectNode): SelectNode {
  const { origin, from, joins, where, columns, distinct, group, having } = node;
  const all = [output('count', aggregate('count'))];
  const deciding = columns === 'all' ? [] : columns.filter(({ of }) => holdsAggregate(of) || holdsSql(of));

  if (!distinct && !group.length && !deciding.length) return select({ origin, from, joins, where, columns: all });
  // The names of `all()` are not known yet.
  const named = columns !== 'all' && !columns.some(({ of }) => of.kind === 'all');
  const kept = distinct ? columns : deciding.length ? deciding : [output('c', aggregate('count'))];
  const inner = select({
    origin,
    from,
    joins,
    where,
    group,
    having,
    distinct,
    columns: named && kept !== 'all' ? kept.map(({ of }, index) => output(`c${index}`, of)) : kept,
  });

  return select({ origin, from: derived(inner, '__marmeon_n'), columns: all });
}

/**
 * The names a list can be ordered by: not JSON, bytes, rows, SQL of the app or what `reveal()` or `equalsHash()` gave, nor a value
 * that may be absent or may be one of these. A row nobody knows takes any name.
 */
export type CursorNames<Row, Sel> = unknown extends Row
  ? string
  : string extends keyof Row
    ? string
    : unknown extends Sel
      ? keyof Row & string
      : {
          [K in keyof Row & string]-?: {} extends Pick<Row, K> ? never : K extends keyof Sel ? CursorName<K, Sel[K]> : never;
        }[keyof Row & string];
// A part of a union is enough: which of them is selected is known only when the query runs.
type CursorName<K, E> = [Extract<E, JsonExpr<any> | Revealed<any> | SqlExpr<any> | HashCondition>] extends [never]
  ? Held<K, Exclude<E, NullValue<any>>>
  : never;
// A column that only `constant(null)` fills orders nothing.
type Held<K, E> = [E] extends [never]
  ? never
  : [E] extends [Expr<infer T>]
    ? [Extract<T, Uint8Array>] extends [never]
      ? K
      : never
    : never;

/** Where `id` is not among the names, the unique key is named: there is no default to fall back on. */
type KeyNeeded<C> = 'id' extends C ? unknown : { readonly key: C };

/**
 * Rows after a cursor, for "load more": `cursorPaginate(query, { column: 'created_at', cursor, encrypter })`. The names are those of
 * selected values, an `orderBy()` of the query is left out, and rows follow with NULL last. The unique key is `id` where the rows
 * have one, and is named where they do not: also by a helper that is generic over its row, as in `key: 'id'`. A cursor that is not one of this list's
 * is an `InvalidCursorError`. A query with a limit, an offset or a lock is refused. See `docs/query-builder.md#pages`.
 */
export async function cursorPaginate<Row, Sel>(
  query: SelectQuery<Row, Sel>,
  options: CursorOptions<CursorNames<NoInfer<Row>, NoInfer<Sel>>> & KeyNeeded<CursorNames<NoInfer<Row>, NoInfer<Sel>>>,
): Promise<CursorPaginated<Row>> {
  const checked = cursorOptionsOf(options) as unknown as CursorOptions<string>;
  const { column, cursor, perPage = 15, direction = 'asc', encrypter, name } = checked;
  const key: string = checked.key ?? 'id';

  checkPerPage(perPage);
  // It becomes text of the statement.
  if (direction !== 'asc' && direction !== 'desc') throw new TypeError("cursorPaginate() takes the direction 'asc' or 'desc'.");
  const { node, handle } = listed(query, 'cursorPaginate()');
  const { columns: names, context } = cursorOrder({ column, key, direction, name });
  const after = cursor ? await cursorValues(encrypter, cursor, context, names.length) : undefined;
  // One more than the page, to see whether there is a next one.
  const wanted = select({ ...node, limit: Math.min(perPage + 1, Number.MAX_SAFE_INTEGER) });
  let columns: readonly SeekColumn[] = [];
  let driver: SchemaMetadata['driver'] = 'sqlite';
  let sent: PageStatement | undefined;
  const read = await runStatement(handle, 'select', (metadata) => {
    sent = renderPage(wanted, { columns: names, direction, after }, metadata);
    ({ columns } = sent);
    ({ driver } = metadata);

    return sent;
  }).catch((error: unknown) => {
    // A text the column's character set cannot hold is one no row has: the cursor was made up.
    throw sent && isUnheldText(error, sent, driver) ? new InvalidCursorError() : error;
  });
  const { rows } = read;

  // A strict comparison never gives the row of the cursor again, unless a column compares otherwise than it was read.
  if (
    after &&
    rows.some((row) =>
      columns.every(({ name, type, exact }, index) => cursorValueOf(row[exact ?? name], type, driver) === after[index]),
    )
  )
    throw new TypeError(
      'cursorPaginate() found the last row of the page before again: a column it orders by holds its values in another way than the schema says, so the pages would not end. Has the type of a column been changed?',
    );
  const beyond = rows.length > perPage;
  const values = beyond ? valuesOf(rows[perPage - 1]!, columns, driver) : undefined;

  if (values && JSON.stringify(values) === JSON.stringify(valuesOf(rows[perPage]!, columns, driver)))
    throw new TypeError(
      `cursorPaginate() found two rows, one on each side of the end of a page, that are equal in all it orders by, the key ${quotedName(names.at(-1)!)} among it: the next page would leave one out. Name a key that no two rows of this query share: { key: 'uuid' }.`,
    );
  const data = beyond ? rows.slice(0, perPage) : rows;

  for (const row of data) for (const { exact } of columns) if (exact !== undefined) delete row[exact];

  return {
    data: data as Row[],
    meta: { perPage, nextCursor: values ? await encrypter.encrypt(JSON.stringify(values), context) : null },
  };
}

type PageStatement = ReturnType<typeof renderPage>;

const beyondAscii = (value: unknown) => typeof value === 'string' && /[\u0080-\uffff]/.test(value);

/**
 * Whether the database refused a text of the cursor that the character set of its column cannot hold, by the number of the
 * error. Another such text in the statement raises the same: then nobody can tell whose it was.
 */
function isUnheldText(error: unknown, { parameters, cursorBound }: PageStatement, driver: SchemaMetadata['driver']): boolean {
  const { code, errno } = error as { code?: unknown; errno?: unknown };

  if (!(driver === 'pgsql' ? code === '22P05' : driver === 'mysql' && errno === 3988)) return false;
  const ofCursor = cursorBound.filter(beyondAscii).length;

  return ofCursor > 0 && parameters.filter(beyondAscii).length === ofCursor;
}

/** What a cursor after this row holds. */
function valuesOf(row: Record<string, unknown>, columns: readonly SeekColumn[], driver: SchemaMetadata['driver']): CursorValue[] {
  return columns.map(({ name, type, nullable, exact }) => {
    const value = cursorValueOf(row[exact ?? name], type, driver);

    if (value === undefined || (value === null ? !nullable : !placed(value, type, driver)))
      throw new TypeError(
        `cursorPaginate() found a value at the end of a page that no cursor can hold, in ${quotedName(name)}: it is not of the type the schema names for it. Order by another column.`,
      );

    return value;
  });
}

/** A query that can be read in pages, and the handle it runs on. */
function listed(query: unknown, method: string): { node: SelectNode; handle: Kysely<any> } {
  if (!isQuery(query)) {
    refuseForeign(query);
    throw new TypeError(`${method} takes a query, not ${returned(query)}.`);
  }

  const node = selecting(query, method);

  if (node.limit !== undefined || node.offset !== undefined)
    throw new TypeError(
      `${method} sets the limit of a page itself, and this query has ${node.limit === undefined ? 'an offset' : 'a limit'}: leave it out, or read the query with from() to page through the rows it gives. The query was not sent.`,
    );
  if (node.lock)
    throw new TypeError(
      `${method} does not take a query with forUpdate() or forShare(): lock the rows a transaction changes with a query of their own. The query was not sent.`,
    );

  return { node, handle: connectionOf(query)() };
}
