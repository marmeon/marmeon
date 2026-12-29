import { AsyncLocalStorage } from 'node:async_hooks';
import { HOLDS_VALUE, type ValueQuestion } from '@marmeon/validation/internal';
import { withCode } from '@marmeon/core/internal';
import { sql as ksql, type Kysely, type SqlBool } from 'kysely';
import type { Connections } from '../connections.ts';
import type { RowOf } from '../builder.ts';
import type { ColumnKind } from '../metadata.ts';
import type { CheckPageRequest, CursorValue, PageRequest, Paginated } from '../pagination.ts';
import { runsWith } from '../connection-key.ts';
import {
  COLUMN_KIND,
  COMPARED,
  CONDITIONS,
  CONNECTION,
  KEY_ALIAS,
  KEY_COLUMN,
  OPENED,
  ORIGINAL,
  READ_ROWS,
  REJUDGE,
  RepositoryBase,
  SCOPE,
  AT_CALL,
  staticsOf,
  type RowReader,
  type Scope,
} from '../repository-base.ts';
import type { Tables } from '../types.ts';
import { repositoryQuery, trashedToo, withTree } from './builder.ts';
import type { QueryRoot } from './database.ts';
import { isColumnValue, type Lookup, type LookupCondition } from './lookup.ts';
import {
  aggregate,
  allOf,
  column as columnNode,
  output,
  relatedSource,
  relation,
  select,
  type OutputNode,
  type SelectNode,
} from './nodes.ts';
import { NOT_SENT } from './guard.ts';
import { quotedName } from './names.ts';
import { listed, paginate } from './pages.ts';
import { conditionCount, conditionsOnly, descendant, ownNode, withConditionsOf } from './repository-query.ts';
import type { RepositoryQuery } from './repository-types.ts';
import { renderLookup, renderPage, renderScope } from './render.ts';
import { cursorValueOf, placed } from './seek.ts';
import { markAsked, runStatement, usableMetadata } from './statement.ts';
import type { ReadableOf, ReadsOf, RowOf as SelectedRow, SelectQuery } from './types.ts';
import type { WritesOf } from './write-types.ts';
import { databaseOn } from './writes.ts';

type Values = Record<string, unknown>;
/** Every column that can be read. Not exported: a declaration an app emits then writes the columns out and needs no name for them. */
type Shown<Table> = { [C in keyof ReadableOf<Table, never>]: ReadableOf<Table, never>[C] };
/** The query of `T` as `query()` starts it. */
type Start<DB, T extends keyof DB & string> = RepositoryQuery<
  ReadsOf<DB>,
  T,
  SelectedRow<Shown<ReadsOf<DB>[T]>>,
  Shown<ReadsOf<DB>[T]>
>;

/** What `query()` of one repository had when a call was made that runs code of the app first, such as an overridden `update()`. */
interface Held {
  readonly of: object;
  readonly node: () => SelectNode;
  readonly next: Held | undefined;
}

const HELD = new AsyncLocalStorage<Held>();

/**
 * Optional base for a table's repository, with the query builder of this entry point: rows in, rows out, and the same methods as the
 * `Repository` of `@marmeon/database`. Declare the table again as a value (`static table = 'posts' as const`). An overridden `query()`
 * also holds for `update()`, `delete()`, `forceDelete()` and `restore()`. See `docs/query-builder.md#in-a-repository`.
 */
export abstract class Repository<T extends keyof DB & string, DB = Tables> extends RepositoryBase<T, DB> {
  readonly #root: QueryRoot<ReadsOf<DB>, WritesOf<DB>>;

  constructor(connections: Connections) {
    super(connections);
    const handle = this[CONNECTION];

    // Bound with `using()`: a handle this builder sends nothing on is told now, not by the first query.
    if (typeof (connections as Partial<Connections>).transaction !== 'function') usableMetadata(handle);
    this.#root = databaseOn(() => handle) as unknown as QueryRoot<ReadsOf<DB>, WritesOf<DB>>;
  }

  /** The database on the connection or the transaction this instance works in: for other tables, and for whole statements in `sql`. */
  protected get db(): QueryRoot<ReadsOf<DB>, WritesOf<DB>> {
    return this.#root;
  }

  /**
   * A query of the table, without soft-deleted rows when its migration called `softDeletes()`; `query().withTrashed()` keeps them.
   * Override it to say which rows the repository has: `return super.query().where((post) => post.team_id.eq(…))`. It takes conditions
   * and an order, and every method that reads or writes a row by its key keeps to them. With anything more, such as `limit()`,
   * `offset()`, `distinct()` or a join, those methods throw a `TypeError`.
   */
  query(): Start<DB, T> {
    return repositoryQuery(() => this[CONNECTION], staticsOf(this).table) as unknown as ReturnType<this['query']>;
  }

  /**
   * One page of a query on this repository's connection: the route's parsed query (`ctx.query`, with `pageQuery()` in its schema) or
   * `{ page, perPage }` says which. `this.paginate(this.query().orderBy((post) => post.id), ctx.query)`. A query with
   * `limit()`, `offset()` or a lock is refused with a `TypeError`.
   */
  paginate<Row, const Q = PageRequest>(query: SelectQuery<Row, any>, request?: CheckPageRequest<Q>): Promise<Paginated<Row>> {
    return this.#paginate(query, request);
  }

  async #paginate<Row, Q>(query: SelectQuery<Row, any>, request: CheckPageRequest<Q> | undefined): Promise<Paginated<Row>> {
    const { handle } = listed(query, 'paginate()');
    const own = this[CONNECTION];

    // SECURITY: the statement runs on the query's handle, which is not asked about the transaction of this repository.
    if (handle !== own && (handle.isTransaction || own.isTransaction) && !runsBeside(own, handle))
      throw new TypeError(
        'paginate() of a repository got a query that runs outside of its transaction: start from this.query(). The query was not sent.',
      );

    return paginate<Row, Q>(query, request);
  }

  /**
   * The rows in batches of `size`, by their primary key and without an offset: a row removed meanwhile does not make it skip others. One
   * query per batch; `query` says which rows, and what is read of them. A size that is no whole number ≥ 1 is a `RangeError`; an order,
   * `limit()`, `offset()`, `distinct()`, or `union()` or a sibling in `query` is a `TypeError`. See `docs/query-builder.md#in-a-repository`.
   *
   * ```ts
   * for await (const posts of this.chunk(500, (query) => query.where((post) => post.published_at.isNotNull()))) …
   * ```
   */
  chunk(size: number): AsyncGenerator<RowOf<DB[T]>[], void, undefined>;
  chunk<Row>(
    size: number,
    query: (query: Start<DB, T>) => RepositoryQuery<ReadsOf<DB>, T, Row, any>,
  ): AsyncGenerator<Row[], void, undefined>;
  async *chunk(
    size: number,
    query?: (query: Start<DB, T>) => RepositoryQuery<ReadsOf<DB>, T, any, any>,
  ): AsyncGenerator<any[], void, undefined> {
    if (!Number.isSafeInteger(size) || size < 1)
      throw new RangeError(`chunk() takes a size that is a whole number ≥ 1, got ${size}.`);
    const { given, node: own } = this.#start();
    const node = query ? this.#batches(query(given), own) : own;
    const column = await this[KEY_COLUMN]();

    if (usableMetadata(this[CONNECTION]).secrets.get(this.table)?.has(column))
      throw new TypeError(
        withCode(
          'D9',
          `chunk() reads the rows in the order of their primary key, and ${quotedName(column)} of ${quotedName(this.table)} is a secret column. Read the rows with query(), ordered by another unique column. ${NOT_SENT}`,
        ),
      );
    const { from, columns } = node;
    const key = output(KEY_ALIAS, columnNode(from, column));
    const wanted = select({
      ...node,
      order: [],
      columns: [...(columns === 'all' ? [output('\0all', allOf(from, []))] : columns), key],
      limit: size,
    });
    const handle = this[CONNECTION];
    let after: readonly (CursorValue | Uint8Array)[] | undefined;

    for (;;) {
      let sent: ReturnType<typeof renderPage> | undefined;
      const { rows } = await runStatement(
        handle,
        'select',
        (metadata) => {
          sent = renderPage(wanted, { columns: [KEY_ALIAS], direction: 'asc', after, inProcess: true }, metadata);

          return sent;
        },
        { of: wanted },
      );
      const { exact, type } = sent!.columns[0]!;
      const { driver } = usableMetadata(handle);
      const keys = rows.map((row) => {
        const stored = row[exact ?? KEY_ALIAS];

        delete row[KEY_ALIAS];
        if (exact !== undefined) delete row[exact];

        return stored instanceof Uint8Array ? stored : cursorValueOf(stored, type, driver);
      });
      const last = keys.at(-1);

      if (rows.length === size) {
        // Judged before the rows are handed out: the callback of the caller must not run on a batch that cannot be followed.
        if (last === undefined || last === null || !placed(last, type, driver))
          throw new TypeError(
            `chunk() found a row of ${quotedName(this.table)} whose key ${quotedName(column)} is ${last === null ? 'NULL' : 'not of the type the schema names for it'}, so it does not know where the next batch starts.`,
          );
        if (after !== undefined && same(after[0], last))
          throw new TypeError(
            `chunk() found the last row of the batch before again: ${quotedName(this.table)}.${quotedName(column)} holds its values in another way than the schema says, so the batches would not end.`,
          );
      }

      if (rows.length > 0) yield rows;
      if (rows.length < size) return;
      after = [last!];
    }
  }

  /** The callback's query, which has to leave the order and the number of the rows to `chunk()`. A lock is one of each batch. */
  #batches(given: unknown, own: SelectNode): SelectNode {
    const node = descendant(given, own.from, 'chunk()');

    conditionsOnly(select({ ...node, lock: undefined }), 'chunk() reads the rows in batches by their key');
    if (node.order.length !== own.order.length)
      throw new TypeError('chunk() reads the rows in the order of their primary key: leave orderBy() out of its callback.');

    return node;
  }

  /** The tree of what `query()` gave. */
  #own(given: unknown): SelectNode {
    return ownNode(given, { name: `${this.constructor.name}.query()`, table: staticsOf(this).table, handle: this[CONNECTION] });
  }

  /**
   * `query()` of this repository. On a copy that code of the app holds, it has the conditions of the original's `query()` too: the
   * original's object may hold what the copy does not, and the code may have told the copy more.
   */
  #start(): { readonly given: Start<DB, T>; readonly node: SelectNode } {
    const link = this[ORIGINAL]();
    const of = link?.of as this | undefined;

    (of ?? this)[REJUDGE]();
    const given = this.query();
    const node = this.#own(given);

    if (!of) return { given, node };
    const both = withConditionsOf(node, of.#own(of.query()));

    return { given: withTree(given, both), node: both };
  }

  /** The tree a read and a write of the base class go by. Where no code of the app holds the copy, the original's `query()` alone. */
  #scoped(): SelectNode {
    const link = this[ORIGINAL]();

    if (!link || link.app) return this.#start().node;
    const of = link.of as this;

    of[REJUDGE]();

    return of.#own(of.query());
  }

  /** @internal The larger count of the two, never their sum: a copy built from this one has to leave out what either does. */
  protected override [CONDITIONS](): number {
    const link = this[ORIGINAL]();
    const count = (repository: this) => conditionCount(repository.#own(repository.query()));

    if (!link) return count(this);

    return Math.max(count(link.of as this), link.app ? count(this) : 0);
  }

  /** @internal */
  protected override [AT_CALL](): <R>(run: () => R) => R {
    let node: SelectNode | undefined;
    let failed: { readonly error: unknown } | undefined;

    try {
      node = this.#scoped();
    } catch (error) {
      failed = { error };
    }

    const held: Held = {
      of: this,
      node: () => {
        if (failed) throw failed.error;

        return node!;
      },
      next: HELD.getStore(),
    };

    return (run) => HELD.run(held, run);
  }

  /** What {@link AT_CALL} took of this repository, or of one it is a copy of, around this call: the latest one first. */
  #held(): Held[] {
    const chain = new Set<unknown>();
    const found: Held[] = [];

    for (let one: this | undefined = this; one; one = one[ORIGINAL]()?.of as this | undefined) chain.add(one);

    for (let held = HELD.getStore(); held; held = held.next) if (chain.has(held.of)) found.push(held);

    return found;
  }

  /**
   * The tree a write goes by. SECURITY: what {@link AT_CALL} took holds too. For a copy it stands in place of the original's `query()`,
   * which reads what was assigned to the original since the call.
   */
  #written(): SelectNode {
    const [first, ...rest] = this.#held();

    if (!first) return this.#scoped();
    const link = this[ORIGINAL]();
    let node: SelectNode;

    if (!link) node = withConditionsOf(this.#scoped(), first.node());
    else {
      (link.of as this)[REJUDGE]();
      node = link.app ? withConditionsOf(this.#own(this.query()), first.node()) : first.node();
    }

    for (const held of rest) node = withConditionsOf(node, held.node());

    return node;
  }

  /** @internal */
  protected override [SCOPE](): Scope | undefined {
    const node = this.#written();

    if (conditionCount(node) === 0) return undefined;

    return {
      read: this.#reader(node),
      condition: (metadata, trashed) => {
        const { texts, parameters, readsItself, askedSecret } = renderScope(trashed ? trashedToo(node) : node, metadata);

        return {
          // The text of this builder between Kysely's own placeholders, so that it numbers the values of the whole statement.
          condition: ksql<SqlBool>(texts as unknown as TemplateStringsArray, ...parameters.map((value) => ksql.val(value))),
          readsItself,
          ...(askedSecret ? { mark: markAsked } : {}),
        };
      },
    };
  }

  /** @internal */
  protected override [OPENED](): RowReader {
    return this[READ_ROWS]();
  }

  /** @internal */
  protected override [READ_ROWS](): RowReader {
    return this.#reader(this.#scoped());
  }

  #reader(node: SelectNode): RowReader {
    return async (read) => {
      const { columns, where, relations, keys, limit, trashed, lock, first, on, ...rest } = read;

      // A field of `RowRead` that is not taken above is a compile error: every one is binding.
      rest satisfies Record<string, never>;
      // The rows are counted in the base: a second one is what it refuses.
      void first;
      const { from } = node;
      const chosen: OutputNode[] =
        columns === 'all'
          ? [output('\0all', allOf(from, []))]
          : columns === 'count'
            ? [output('count', aggregate('count'))]
            : columns === 'none'
              ? []
              : columns.map((name) => output(name, columnNode(from, name)));

      // The names come from the code's types and are looked up in the schema when the text is written.
      for (const name of relations ?? [])
        chosen.push(output(name, relation('related', from, name, false, select({ from: relatedSource(name) }))));

      return this.#read(
        select({
          ...(trashed ? trashedToo(node) : node),
          columns: chosen,
          ...(columns === 'count' ? { order: [] } : {}),
          limit,
          ...(lock ? { lock: { strength: 'update', wait: 'wait' } } : {}),
        }),
        { where, keys },
        on as Kysely<any> | undefined,
      );
    };
  }

  async #read(node: SelectNode, lookup: Lookup, on: Kysely<any> = this[CONNECTION]): Promise<Values[]> {
    return (await runStatement(on, 'select', (metadata) => renderLookup(node, lookup, metadata), { of: node })).rows;
  }

  /**
   * @internal What `unique()` and `exists()` of `@marmeon/validation` ask: whether the rule holds. The answer is all that leaves the
   * repository. A name an app cannot take: a method of its class would otherwise answer for its rows.
   */
  protected async [HOLDS_VALUE]({ kind, column: given, value, except, narrow }: ValueQuestion): Promise<boolean> {
    const { given: base } = this.#start();
    const unique = kind === 'unique';
    // Soft-deleted rows hold the unique index too.
    const start = unique ? base.withTrashed() : base;
    const { from } = this.#own(base);
    const node = narrow
      ? conditionsOnly(
          descendant(narrow(start as never), from, `r.…${kind}()`),
          `The where of r.…${kind}() says which rows count`,
        )
      : this.#own(start);
    const { column, kind: of } = await this.#compared(given, `r.…${kind}`);
    const skipped = except && { column: (await this.#compared(except.column, `r.…${kind}`)).column, value: except.value };

    // What no column holds is refused, not bound.
    if (except && (!isColumnValue(except.value) || (typeof except.value === 'number' && !Number.isFinite(except.value))))
      throw new TypeError(`The ignore of r.…${kind}() is no value of a column, so the query was not sent.`);

    // No unique index refuses a second NULL, and none is a row to refer to.
    if (value === null || value === undefined) return unique;
    // A list or an object of a request is no value of a column.
    if (!isColumnValue(value)) return false;
    const ask = (where: readonly LookupCondition[], limit: number, keys: Lookup['keys'] = []) =>
      this.#read(select({ ...node, columns: [], order: [], limit }), { where, keys });
    const exact = await this[COMPARED](column, value);

    if (exact === undefined) {
      // SQLite stores a UUID in lower case: the index refuses the row whatever the spelling of the request.
      const sqlite = usableMetadata(this[CONNECTION]).driver === 'sqlite';
      const folded = sqlite && of === 'uuid' && typeof value === 'string' ? value.toLowerCase() : value;
      const found = await ask(
        [
          unique && folded !== value ? { column, forms: [{ value }, { value: folded }] } : { column, equals: value },
          ...(skipped ? [{ column: skipped.column, except: skipped.value }] : []),
        ],
        1,
      );

      return unique ? found.length === 0 : found.length > 0;
    }

    const { value: form, decimal, matches, unsupported } = exact;

    if (!unique) {
      if (unsupported !== undefined)
        throw new Error(
          `r.…exists() cannot compare the ${unsupported || 'type of'} column "${column}" exactly on MySQL — check it with r.custom() and a query of your own.`,
        );
      if (!matches) return false;
      const rows = await ask([{ column, equals: form, ...(decimal ? { decimal } : {}) }], ROWS, [{ column, alias: KEY_ALIAS }]);

      return rows.some((row) => matches(row[KEY_ALIAS]));
    }

    const skip = skipped && (await this[COMPARED](skipped.column, skipped.value))?.matches;
    // What the server compares loosely counts as taken too, as the index would refuse it.
    const forms = matches && (decimal || form !== value) ? [{ value }, { value: form, decimal }] : [{ value }];
    const rows = await ask([{ column, forms }], skip ? ROWS : 1, skip ? [{ column: skipped!.column, alias: KEY_ALIAS }] : []);

    // The row being edited is left out by the key it stores. A full read of such rows may hide one that counts: taken.
    return skip ? rows.length < ROWS && rows.every((row) => skip(row[KEY_ALIAS])) : rows.length === 0;
  }

  /** A column a rule may name: of this table (`email`, `users.email`), and not secret. */
  async #compared(name: string, rule: string): Promise<{ readonly column: string; readonly kind: ColumnKind | undefined }> {
    const { table } = staticsOf(this);
    const column = name.startsWith(`${table}.`) ? name.slice(table.length + 1) : name;

    return { column, kind: await this[COLUMN_KIND](rule, column) };
  }
}

/** `unique` and `exists` read at most this many rows of MySQL for one value, to compare them here. */
const ROWS = 50;

const same = (a: CursorValue | Uint8Array | undefined, b: CursorValue | Uint8Array): boolean =>
  a instanceof Uint8Array && b instanceof Uint8Array ? a.length === b.length && a.every((byte, at) => byte === b[at]) : a === b;

/** Whether the handles of a repository and of a query run in one transaction, whichever of the two is one. */
const runsBeside = (own: Kysely<any>, handle: Kysely<any>): boolean =>
  own.isTransaction ? runsWith(handle, usableMetadata(handle), [own]) : runsWith(own, usableMetadata(own), [handle]);
