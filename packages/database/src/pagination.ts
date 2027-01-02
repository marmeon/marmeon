import { HttpError } from '@marmeon/router';
import { sql, type Expression, type ExpressionBuilder, type SqlBool } from 'kysely';
import type { Connection, SelectQuery } from './builder.ts';
import { rules as r } from '@marmeon/validation';

/** Where a page stands — the same shape `@marmeon/http/page` knows as `PaginationMeta` (for `<Pagination>`). */
export interface PageMeta {
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly lastPage: number;
  /** Position of the first and last row on this page (1-based), or null on an empty page. */
  readonly from: number | null;
  readonly to: number | null;
}

/** A page of rows by number: the rows in `data`, where the page stands in `meta`. See docs/pagination.md#pages-by-number. */
export interface Paginated<T> {
  readonly data: T[];
  readonly meta: PageMeta;
}

/**
 * A page of rows by cursor: `meta.nextCursor` opens the next page and is `null` on the last. See
 * docs/pagination.md#cursors.
 */
export interface CursorPaginated<T> {
  readonly data: T[];
  readonly meta: { readonly perPage: number; readonly nextCursor: string | null };
}

/** The page sizes `pageQuery({ perPage })` allows: one, or a list whose first is the default. */
type PageSizes<P extends number> = P | readonly [P, ...P[]];

/**
 * The page of a list as query fields, rules of @marmeon/validation — spread into a route's query schema: `?page=` (a whole
 * number ≥ 1, default 1) and `?per_page=` (one of `perPage`, default its first). Like every query field, an invalid value falls
 * back to its default (`?page=-1`, `?per_page=100000`), never a 422; the default is left out of URLs the browser builds.
 * See `docs/pagination.md#pages-by-number`.
 */
export function pageQuery<const P extends number = 15>({ perPage }: { perPage?: PageSizes<P> } = {}) {
  const sizes = (Array.isArray(perPage) ? perPage : [perPage ?? 15]) as unknown as readonly [P, ...P[]];

  if (sizes.length === 0 || !sizes.every((size) => Number.isSafeInteger(size) && size >= 1)) {
    throw new RangeError(`pageQuery({ perPage }) takes whole numbers ≥ 1, got ${JSON.stringify(perPage)}.`);
  }

  return {
    page: r.integer().min(1).default(1),
    per_page: r.in(sizes).default(sizes[0]),
  };
}

/**
 * Which page `paginate` loads: the parsed query of a route whose schema has {@link pageQuery} (`ctx.query`) — `page` and
 * `per_page` — or `{ page, perPage }` written out.
 */
export interface PageRequest {
  readonly page?: number;
  readonly per_page?: number;
  readonly perPage?: number;
}

/** `Q` when it says which page to load; otherwise the message the compiler shows as the expected type. */
export type CheckPageRequest<Q> = [keyof Q & keyof PageRequest] extends [never]
  ? "this query has no page — spread pageQuery() into the route's query schema: r.query({ ...pageQuery({ perPage: [25, 50] }), … }), or pass { page, perPage }"
  : Q extends PageRequest
    ? Q
    : PageRequest;

/**
 * One page of `query`, and how many rows there are in all (a second, counting query on the same
 * filter — ordering, selections and relations are left out of it; a `distinct()` query keeps its selection, relations
 * included, because its distinct rows depend on it). Which page: the route's parsed query
 * (`ctx.query`, with {@link pageQuery} in its schema), or `{ page, perPage }`.
 *
 * ```ts
 * const people = await paginate(db, db.selectFrom('users').select(['id', 'name']).orderBy('name').orderBy('id'), ctx.query);
 * ```
 */
export async function paginate<DB, TB extends keyof DB, O, const Q = PageRequest>(
  // Only `selectFrom` is needed — so a module's restricted `Database<'…'>` works too.
  db: Pick<Connection<any>, 'selectFrom'>,
  query: SelectQuery<DB, TB, O>,
  request?: CheckPageRequest<Q>,
): Promise<Paginated<O>> {
  const { page, perPage } = pageNumbers(request as PageRequest | undefined);
  // A `distinct()` query counts its distinct rows, so it keeps its selections; any other counts rows only.
  const node = query.toOperationNode();
  const distinct = node.frontModifiers?.some((modifier) => modifier.modifier === 'Distinct') === true;
  const counted: SelectQuery<DB, TB, unknown> = distinct
    ? query.clearOrderBy()
    : query
        .clearSelect()
        .clearOrderBy()
        .select(sql<number>`1`.as('row'));
  const counting = db.selectFrom(counted.as('paginated')).select(sql<number | string>`count(*)`.as('count'));
  // One after the other: on SQLite (one connection) and in a test's transaction they would queue anyway.
  const { count } = (await counting.executeTakeFirstOrThrow()) as { count: number | string };
  const data = await query
    .limit(perPage)
    .offset((page - 1) * perPage)
    .execute();

  return { data, meta: pageMeta(page, perPage, Number(count), data.length) };
}

/** @internal `page` and the page size of a {@link PageRequest}, checked: `per_page` (a parsed query's) before `perPage`. */
export function pageNumbers(request: PageRequest | undefined): { page: number; perPage: number } {
  // The defaults stand for `undefined`: `page: null` and `perPage: null` are refused, `per_page: null` leaves the size to `perPage`.
  const { page = 1, perPage = 15 } = { page: request?.page, perPage: request?.per_page ?? request?.perPage };

  if (!Number.isSafeInteger(page) || page < 1) throw new RangeError(`page must be a whole number ≥ 1, got ${page}.`);
  checkPerPage(perPage);

  return { page, perPage };
}

/** @internal */
export function checkPerPage(perPage: number): void {
  if (!Number.isSafeInteger(perPage) || perPage < 1) throw new RangeError(`perPage must be a whole number ≥ 1, got ${perPage}.`);
}

/** @internal Where a page of `rows` rows stands. */
export function pageMeta(page: number, perPage: number, total: number, rows: number): PageMeta {
  const from = rows ? (page - 1) * perPage + 1 : null;

  return {
    page,
    perPage,
    total,
    lastPage: Math.max(1, Math.ceil(total / perPage)),
    from,
    to: from === null ? null : from + rows - 1,
  };
}

/** What encrypts a cursor — the app's `Encrypter` (`@marmeon/encryption`), injected where the list is read. */
export interface CursorEncrypter {
  encrypt(plaintext: string, context: string): Promise<string>;
  decrypt(payload: string, context: string): Promise<string>;
}

/**
 * A cursor that is not one of this list's (tampered with, written by another list, or encrypted with a key that is gone):
 * answers 400 — never quietly the first page again, which would make "load more" start over forever.
 */
export class InvalidCursorError extends HttpError {
  override name = 'InvalidCursorError';

  constructor() {
    super(400);
  }
}

/** How `cursorPaginate` reads a list: its order, where it goes on, and what encrypts the cursor. */
export interface CursorOptions<C extends string> {
  /**
   * The column(s) to order by — names of selected columns that are columns of the query (usable in `where`).
   * `@marmeon/database/query` takes the name of any selected value that a cursor can hold, a computed one too.
   */
  readonly column: C | readonly [C, ...C[]];
  /**
   * The unique column that breaks ties, ordered by last — default `id`. Added after `column` unless it is there already: rows
   * with the same name (or the same `null`) still come in one order, and nobody shows twice.
   */
  readonly key?: C;
  /** The cursor of the page before (`meta.nextCursor`) — none for the first page. */
  readonly cursor?: string | null | undefined;
  readonly perPage?: number;
  readonly direction?: 'asc' | 'desc';
  /** Encrypts the cursor (inject `Encrypter`): a client can neither read the last row's values nor make one up. */
  readonly encrypter: CursorEncrypter;
  /**
   * The list's name — part of the cursor's context: a cursor of another list with the same order does not decrypt here (a
   * table's name, an inbox's recipient). Without it a cursor is bound to its order only — one of another list with the same order
   * is a position among this list's rows (its filters still apply).
   */
  readonly name?: string;
}

/**
 * Each order's own context: a cursor of other columns or the other direction does not decrypt here — nor one of another list,
 * when the list is named (`name`).
 */
const CURSOR_CONTEXT = 'marmeon:cursor';

/** The cursor context of a list: its name (escaped — no name reads as another's) and its order. */
function cursorContext(name: string | undefined, direction: 'asc' | 'desc', columns: readonly string[]): string {
  const order = `${direction}:${columns.join(',')}`;

  return name === undefined ? `${CURSOR_CONTEXT}:${order}` : `${CURSOR_CONTEXT}@${encodeURIComponent(name)}:${order}`;
}

/** @internal What a list is ordered by, the unique key last, and the context its cursors are encrypted with. */
export function cursorOrder({
  column,
  key,
  direction,
  name,
}: {
  column: string | readonly string[];
  key: string;
  direction: 'asc' | 'desc';
  name: string | undefined;
}): { columns: readonly string[]; context: string } {
  const sorted: readonly string[] = typeof column === 'string' ? [column] : column;
  const columns = sorted.at(-1) === key ? sorted : [...sorted.filter((name) => name !== key), key];

  return { columns, context: cursorContext(name, direction, columns) };
}

/** @internal */
export const keyNotSelected = (key: string): TypeError =>
  new TypeError(
    `cursorPaginate() orders by the unique key "${key}" last, but the query does not select it — select it, or name another: { key: 'uuid' }.`,
  );

/**
 * Keyset pagination for large tables and "load more": rows after the cursor, ordered by `column` and then the unique `key`
 * (NULLs last) — no count, no offset, stable while rows are added. An `orderBy` the query had is taken out. The cursor is the
 * last row's values, encrypted with the app key, so a hidden sort column's values never reach a URL and a cursor cannot be
 * made up; one that does not decrypt answers 400 ({@link InvalidCursorError}). See `docs/pagination.md#cursors`.
 */
export async function cursorPaginate<DB, TB extends keyof DB, O extends Record<string, unknown>>(
  query: SelectQuery<DB, TB, O>,
  {
    column,
    key = 'id' as keyof O & string,
    cursor,
    perPage = 15,
    direction = 'asc',
    encrypter,
    name,
  }: CursorOptions<keyof O & string>,
): Promise<CursorPaginated<O>> {
  const { columns, context } = cursorOrder({ column, key, direction, name });

  const { data, meta } = await readPage(query, uniformOrder(columns, direction), { cursor, perPage, encrypter, context });

  return { data, meta };
}

/** @internal One column of a keyset's order. The last one of an order is the unique key, which is never NULL. */
export interface KeysetItem {
  readonly name: string;
  readonly direction: 'asc' | 'desc';
  readonly nulls: 'first' | 'last';
  /** The row's property with the position, where the query selects it apart from `name` (as text, say). */
  readonly held?: string;
}

/** The order of `columns` in one direction, NULLs last. */
const uniformOrder = (columns: readonly string[], direction: 'asc' | 'desc'): KeysetItem[] =>
  columns.map((name) => ({ name, direction, nulls: 'last' }));

/** @internal One page of `query` along `order`, after the row a cursor of `context` holds. */
export async function keysetPage<DB, TB extends keyof DB, O extends Record<string, unknown>>(
  query: SelectQuery<DB, TB, O>,
  order: readonly KeysetItem[],
  options: PageAt & { readonly name: string },
): Promise<CursorPaginated<O>> {
  const { data, meta, stuck } = await readPage(query, order, options);

  // The position of the next page is that of this one: paging on would give the same rows again, without end.
  if (stuck) {
    throw new Error(
      `"${options.name}": paging does not move, the position after the rows read is the one they were read from. Order by columns that hold the same value on every run.`,
    );
  }

  return { data, meta };
}

/** Where a page starts, how big it is, and what reads and writes the cursor. */
interface PageAt {
  readonly cursor?: string | null | undefined;
  readonly perPage: number;
  readonly encrypter: CursorEncrypter;
  readonly context: string;
}

/** One page along `order`, and whether the next one would start where this one did. */
async function readPage<DB, TB extends keyof DB, O extends Record<string, unknown>>(
  query: SelectQuery<DB, TB, O>,
  order: readonly KeysetItem[],
  { cursor, perPage, encrypter, context }: PageAt,
): Promise<CursorPaginated<O> & { readonly stuck: boolean }> {
  checkPerPage(perPage);
  const after = cursor ? await cursorValues(encrypter, cursor, context, order.length) : undefined;
  const rows = await keysetQuery(query, order, after, perPage + 1).execute();
  const data = rows.slice(0, perPage);
  const last = data.at(-1);
  const key = order.at(-1)!;

  if (last && !Object.hasOwn(last, key.held ?? key.name)) throw keyNotSelected(key.name);

  const next = rows.length > perPage && last ? order.map((item) => cursorValue(last[item.held ?? item.name])) : undefined;

  return {
    data,
    meta: { perPage, nextCursor: next ? await encrypter.encrypt(JSON.stringify(next), context) : null },
    stuck: next !== undefined && JSON.stringify(next) === JSON.stringify(after),
  };
}

/**
 * @internal The context of cursors along an order a query brought itself, for the list `name`: each item's direction, NULL place
 * and label. It equals no context of a cursor by column, which goes on with a direction where this one says `own`.
 */
export function ownOrderContext(
  name: string,
  items: readonly { readonly label: string; readonly direction: 'asc' | 'desc'; readonly nulls: 'first' | 'last' }[],
): string {
  const order = items.map(({ label, direction, nulls }) => `${direction}:${nulls}:${encodeURIComponent(label)}`);

  return `${CURSOR_CONTEXT}@${encodeURIComponent(name)}:own:${order.join(',')}`;
}

/**
 * `query` in the order of `columns` (the last one a unique key), at most `limit` rows after the row whose values are `after` — the
 * step {@link cursorPaginate} and a repository's `chunk()` take: no offset, so rows added or removed meanwhile neither repeat nor shift.
 */
export function keyset<DB, TB extends keyof DB, O>(
  query: SelectQuery<DB, TB, O>,
  columns: readonly string[],
  after: readonly unknown[] | undefined,
  direction: 'asc' | 'desc',
  limit: number,
): SelectQuery<DB, TB, O> {
  return keysetQuery(query, uniformOrder(columns, direction), after, limit);
}

/** {@link keyset} along items that each have their own direction and NULL place. */
function keysetQuery<DB, TB extends keyof DB, O>(
  query: SelectQuery<DB, TB, O>,
  items: readonly KeysetItem[],
  after: readonly unknown[] | undefined,
  limit: number,
): SelectQuery<DB, TB, O> {
  let page = (query as SelectQuery<any, any, O>).clearOrderBy();

  for (const [index, { name, direction, nulls }] of items.entries()) {
    // The key is unique and never NULL, so it has no NULL place.
    page =
      index === items.length - 1
        ? page.orderBy(name, direction)
        : page.orderBy(name, (order) => {
            const directed = direction === 'asc' ? order.asc() : order.desc();

            return nulls === 'first' ? directed.nullsFirst() : directed.nullsLast();
          });
  }

  page = page.limit(limit);
  if (after) page = page.where((eb) => rowsAfter(eb, items, after));

  return page as SelectQuery<DB, TB, O>;
}

/**
 * The rows after `values` in the order of `items`: `c1 > v1 OR (c1 = v1 AND c2 > v2) OR …` — written out instead of a row value
 * `(c1, c2) > (v1, v2)`, which never matches a NULL. After a value come the greater (or, descending, smaller) ones, and the NULLs
 * where they come last; after a NULL come the values where NULLs come first, and in any case the rows with the same NULL and a
 * later value in the next column.
 */
function rowsAfter(
  eb: ExpressionBuilder<any, any>,
  items: readonly KeysetItem[],
  values: readonly unknown[],
): Expression<SqlBool> {
  const terms: Expression<SqlBool>[] = [];

  for (const [index, { name, direction, nulls }] of items.entries()) {
    const value = values[index];
    const same = items
      .slice(0, index)
      .map((before, at) => (values[at] === null ? eb(before.name, 'is', null) : eb(before.name, '=', values[at])));
    const isKey = index === items.length - 1;
    const operator = direction === 'asc' ? '>' : '<';
    let later: Expression<SqlBool>;

    if (value === null) {
      if (isKey) break;
      if (nulls === 'last') continue; // nothing is after a NULL in this column: only the next columns go on
      later = eb(name, 'is not', null);
    } else {
      later = isKey || nulls === 'first' ? eb(name, operator, value) : eb.or([eb(name, operator, value), eb(name, 'is', null)]);
    }

    terms.push(same.length === 0 ? later : eb.and([...same, later]));
  }

  // Nothing after it (a NULL in the only column before the key cannot be): no row.
  return terms.length === 0 ? sql<SqlBool>`1 = 0` : eb.or(terms);
}

/**
 * A row's value as the cursor keeps it: a date as its ISO string (what both drivers compare with), a bigint as its digits (JSON
 * has none; both drivers compare a number column with them), the rest — string, number, boolean, null — as JSON has it.
 */
function cursorValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();

  return typeof value === 'bigint' ? String(value) : value;
}

/** What a cursor holds for one column. */
export type CursorValue = string | number | boolean | null;

/**
 * @internal The values of a cursor of this list, one per column. Anything else (changed, made up, another list's or key's) is a
 * 400, never page 1 again.
 */
export async function cursorValues(
  encrypter: CursorEncrypter,
  cursor: string,
  context: string,
  columns: number,
): Promise<CursorValue[]> {
  let values: unknown;

  try {
    values = JSON.parse(await encrypter.decrypt(cursor, context));
  } catch {
    throw new InvalidCursorError();
  }

  if (!Array.isArray(values) || values.length !== columns || !values.every(isCursorValue)) throw new InvalidCursorError();

  return values;
}

const isCursorValue = (item: unknown): item is CursorValue =>
  item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean';
