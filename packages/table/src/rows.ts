import type { Gate, PolicyClass } from '@marmeon/auth';
import { sql, type Connection, type SelectQuery } from '@marmeon/database';
import {
  driverOf,
  groupWhere,
  leaveOutSelections,
  partNamesOf,
  rowBoundsOf,
  selectedExpression,
  selectionsOf,
  unknownDriver,
} from '@marmeon/database/internal';
import type { Translator } from '@marmeon/core';
import { HttpError, type ClassResolver, type HttpContext } from '@marmeon/router';
import type { AnyBulkAction, AnyColumn, AnyExport, AnyFilter, AnyRowAction, TableDefinition, TableVisibility } from './define.ts';
import { normalizeOptions } from './helpers.ts';
import { parseState, queryKeys, TableQueryError, type TableState } from './state.ts';

/*
 * A table's rows and their checks: `openTable` (authorization), then `view()` (what the request may see), then a key or
 * `matching()` (the relation check and the checked state). The classes leave this module as types alone.
 */

export type Row = Record<string, unknown>;

/** Columns by name, as a view holds them. */
type Columns = readonly (readonly [string, AnyColumn])[];

/** What reading a table needs of the request's container. */
export interface RowServices {
  readonly db: Connection<any>;
  readonly gate: () => Gate;
  readonly resolve: ClassResolver;
  readonly metadata: (() => RelationMetadata) | undefined;
  readonly translator: () => Translator | undefined;
}

/** One table for one request. */
interface Scope {
  readonly services: RowServices;
  readonly definition: TableDefinition;
  readonly ctx: HttpContext;
}

/** A filter's options for one request: as they are shown, and the values the URL may carry. */
interface ResolvedOptions {
  readonly values: readonly string[];
  readonly labels: readonly string[];
  readonly allowed: ReadonlySet<string>;
}

/** What `DataTables` reads of the schema's metadata: the relations, the columns (without the secret ones) and the primary key of each table. */
export interface RelationMetadata {
  readonly fresh: boolean;
  readonly relations: {
    get(table: string): ReadonlyMap<string, { readonly table: string; readonly localKey: string }> | undefined;
  };
  readonly columns: { get(table: string): readonly string[] | undefined };
  readonly primaryKeys: { get(table: string): readonly string[] | undefined };
}

/** A column a condition reads: its name, and the name the query gives its table — `undefined` when the reference names none. */
interface ColumnRead {
  readonly table: string | undefined;
  readonly column: string;
}

/**
 * Per `has` filter of a definition, once it was checked against the schema: the related-table column it compares with, qualified
 * (`profile_links.label`), and the column of the query's own table the relation matches on.
 */
const CHECKED = new WeakMap<TableDefinition, ReadonlyMap<string, { readonly column: string; readonly own: ColumnRead }>>();

/** The way out every refusal of a query's shape names. */
const DERIVED = "db.selectFrom(query.select([…]).as('rows'))";

/** The table for a request its `authorize` lets in — a 403 otherwise. The only way to a table's rows. */
export async function openTable(services: RowServices, definition: TableDefinition, ctx: HttpContext): Promise<OpenTable> {
  if (definition.authorize && (await definition.authorize(ctx, services.resolve)) !== true) throw forbidden();

  return new OpenTable({ services, definition, ctx });
}

/** A table its `authorize` let this request into. */
class OpenTable {
  readonly #scope: Scope;

  constructor(scope: Scope) {
    this.#scope = scope;
  }

  /** Whether this request may see what `visibility` guards — asked anew each time. */
  async visible(visibility: TableVisibility | undefined): Promise<boolean> {
    const { services, ctx } = this.#scope;

    if (!visibility) return true;
    if (visibility.kind === 'policy')
      return services.gate().allows(visibility.policy as PolicyClass<any>, visibility.ability as never);
    try {
      return (await visibility.check(ctx, services.resolve)) === true;
    } catch (error) {
      // `can(…)` throws its denial: hidden, not an error page.
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  }

  /**
   * Checks the table's `has` filters against the schema, once per definition: the relation must belong to a table of the base query
   * and the column to the related table (a secret column is none). A misdeclared filter is a developer error on the table's first
   * request, whatever the URL carries.
   */
  async verify(): Promise<void> {
    const { services, definition, ctx } = this.#scope;

    if (CHECKED.has(definition)) return;
    const filters = Object.entries(definition.filters).filter(([, entry]) => entry.type === 'has');
    const qualified = new Map<string, { column: string; own: ColumnRead }>();

    if (filters.length > 0) {
      const metadata = await schemaOf(services);

      if (!metadata)
        throw new Error(
          `Table "${definition.name}": filter.has() needs the schema's metadata, which this DataTables was built without.`,
        );
      const node = (
        definition.query(services.db, ctx, services.resolve) as unknown as { toOperationNode(): any }
      ).toOperationNode();
      const tables = tablesOf(node);

      for (const [name, entry] of filters) {
        const where = `Table "${definition.name}": the filter '${name}' (filter.has('${entry.ref}'))`;
        const found = tables.flatMap(({ table, as }) => {
          const relation = metadata.relations.get(table)?.get(entry.ref);

          return relation ? [{ table: relation.table, own: { table: as, column: relation.localKey } }] : [];
        });

        if (found.length !== 1) {
          throw new Error(
            `${where} needs ${found.length === 0 ? `a relation '${entry.ref}' of ${tables.map(({ table }) => table).join(', ') || 'the query'}, which has none` : `exactly one table of the query with a relation '${entry.ref}', but ${found.length} have it`}.`,
          );
        }

        const related = found[0]!.table;
        const column = entry.column ?? 'id';

        if (!metadata.columns.get(related)?.includes(column)) {
          throw new Error(
            `${where} compares with ${related}.${column}, which is no column of ${related} (or a secret one) — name one: filter.has('${entry.ref}', options, { column: … }).`,
          );
        }

        qualified.set(name, { column: `${related}.${column}`, own: found[0]!.own });
      }
    }

    CHECKED.set(definition, qualified);
  }

  /** What this request may see — each visibility asked once. */
  async view(): Promise<TableView> {
    const { services, definition } = this.#scope;
    const answers = new Map<TableVisibility, Promise<boolean>>();
    const ask = (visibility: TableVisibility | undefined) => {
      if (!visibility) return Promise.resolve(true);
      let answer = answers.get(visibility);

      if (!answer) answers.set(visibility, (answer = this.visible(visibility)));

      return answer;
    };
    const keep = async <E extends { readonly visibility: TableVisibility | undefined }>(record: Readonly<Record<string, E>>) => {
      const out: (readonly [string, E])[] = [];

      // One after another: a policy that queries must not open a connection per entry at once.
      for (const [name, entry] of Object.entries(record)) if (await ask(entry.visibility)) out.push([name, entry]);

      return out;
    };
    const seen = await keep(definition.columns);
    const columns = seen.filter(([, col]) => !col.isExportOnly);
    const fileColumns = [...columns, ...seen.filter(([, col]) => col.isExportOnly)];
    // A filter reads its column: on a column this request may not see it is hidden too — whatever its own visibility says (a filter
    // on a hidden column would answer, by its counts, what the column hides).
    const shown = new Set(fileColumns.map(([, col]) => col));
    const hidden = Object.values(definition.columns).filter((col) => !shown.has(col));
    // (`has` reads a related row's column, not one of the table's.)
    const filters = (await keep(definition.filters)).filter(
      ([, filter]) => filter.type === 'has' || !hidden.some((col) => sameColumn(col.ref, filter.ref)),
    );
    const options = new Map<string, Promise<ResolvedOptions | undefined>>();
    // A label function asks the translator at its first use, after the locale middleware ran; once per column.
    const labels = new Map<AnyColumn, string | null>();
    const label = (col: AnyColumn): string | null => {
      if (typeof col.text !== 'function') return col.text;
      if (!labels.has(col)) {
        const translator = services.translator();

        labels.set(
          col,
          col.text((key, params) => translator?.text(key, params) ?? key),
        );
      }

      return labels.get(col)!;
    };

    return new TableView(this, this.#scope, {
      label,
      columns,
      fileColumns,
      filters,
      options: (name) => {
        let found = options.get(name);

        if (!found) options.set(name, (found = this.#optionsOf(name)));

        return found;
      },
      actions: await keep(definition.actions),
      bulk: await keep(definition.bulk),
      exports: (await keep(definition.exports)).filter(
        ([, entry]) => entry.chosen === undefined || fileColumnsOf(entry, fileColumns).length > 0,
      ),
    });
  }

  /** The options of one filter for this request: a function is called here, with the request's `ctx`, and its list checked. */
  async #optionsOf(name: string): Promise<ResolvedOptions | undefined> {
    const { services, definition, ctx } = this.#scope;
    const entry = Object.hasOwn(definition.filters, name) ? definition.filters[name] : undefined;

    if (!entry || entry.type === 'dateRange') return undefined;
    // Rebuilt from the named fields, whichever way they came: nothing else an option carries reaches the props.
    const { values, labels } = entry.source
      ? normalizeOptions(
          `Table "${definition.name}": the options of the filter '${name}'`,
          await entry.source(services.resolve, ctx),
        )
      : { values: [...entry.options], labels: [...entry.labels] };

    return { values, labels, allowed: new Set(values) };
  }
}

/** What one request may see of a table, and the rows it may name by key. */
class TableView {
  /** The columns of the page the request may see — not the ones only the files have. */
  readonly columns: readonly (readonly [string, AnyColumn])[];
  /** Every column the request may see, the `exportOnly()` ones too (the page's first, then the file-only ones, each in the definition's order) — what a file draws its columns from. */
  readonly fileColumns: readonly (readonly [string, AnyColumn])[];
  readonly filters: readonly (readonly [string, AnyFilter])[];
  readonly actions: readonly (readonly [string, AnyRowAction])[];
  readonly bulk: readonly (readonly [string, AnyBulkAction])[];
  readonly exports: readonly (readonly [string, AnyExport])[];
  /** A column's label for this request: its text, or its function asked once with the request's translator; `null` without one. */
  readonly label: (column: AnyColumn) => string | null;
  /** The options a select or `has` filter allows for this request — computed once, on first ask; `undefined` for a filter without options. */
  readonly options: (name: string) => Promise<ResolvedOptions | undefined>;
  readonly #opened: OpenTable;
  readonly #scope: Scope;

  constructor(
    opened: OpenTable,
    scope: Scope,
    seen: Pick<TableView, 'label' | 'columns' | 'fileColumns' | 'filters' | 'options' | 'actions' | 'bulk' | 'exports'>,
  ) {
    this.#opened = opened;
    this.#scope = scope;
    this.label = seen.label;
    this.columns = seen.columns;
    this.fileColumns = seen.fileColumns;
    this.filters = seen.filters;
    this.options = seen.options;
    this.actions = seen.actions;
    this.bulk = seen.bulk;
    this.exports = seen.exports;
  }

  /** Only the visible columns and the key of a row, by name. */
  pick(row: Row): Row {
    return pick(row, this.columns, keyNameOf(this.#scope.definition));
  }

  /** The row with this (parsed) key in the base query — no filter state. */
  async rowWithKey(key: string | number): Promise<SelectQuery<any, any, Row>> {
    const { definition } = this.#scope;
    const query = await narrowableQuery(this.#scope, this.columns);

    return project(definition, query, this.columns).where(definition.key, '=', key).limit(1);
  }

  /** The rows with these (parsed) keys in the base query — no filter state. */
  async rowsWithKeys(keys: readonly (string | number)[]): Promise<SelectQuery<any, any, Row>> {
    const { definition } = this.#scope;
    const query = await narrowableQuery(this.#scope, this.columns);

    return project(definition, query, this.columns).where(definition.key, 'in', keys);
  }

  /** Verifies the relations, parses the state strictly and checks it against this view (400) — then its rows. */
  async matching(query: Iterable<[string, unknown]>): Promise<MatchingRows> {
    await this.#opened.verify();
    const state = parseState(this.#scope.definition, query);

    await checkState(this.#scope.definition, state, this);

    return new MatchingRows(this.#scope, this, state);
  }
}

/** The rows of a checked state. */
class MatchingRows {
  readonly state: TableState;
  readonly #scope: Scope;
  readonly #view: TableView;

  constructor(scope: Scope, view: TableView, state: TableState) {
    this.#scope = scope;
    this.#view = view;
    this.state = state;
  }

  /**
   * Filtered and projected to these columns (the page's by default), in no order. The sort column is selected too when `names` lacks
   * it: a keyset needs it. A name the request may not see throws.
   *
   * A limit of the base query is still in this query, and a caller's `limit()` would replace it: this one is for a caller that
   * wraps it, `inOrder()` for one that limits.
   */
  async rows(names?: readonly string[]): Promise<SelectQuery<any, any, Row>> {
    const { definition } = this.#scope;
    let used = this.#view.columns;

    if (names !== undefined) {
      const visible = new Map(this.#view.fileColumns);
      const sort = this.state.sort?.column;
      const all = sort !== undefined && !names.includes(sort) ? [...names, sort] : names;

      used = all.map((name) => {
        const column = visible.get(name);

        if (!column) throw new Error(`Table "${definition.name}": the column '${name}' is not visible to this request.`);

        return [name, column] as const;
      });
    }

    return project(definition, await filteredQuery(this.#scope, this.state, this.#view, used), used);
  }

  /** `rows()` in the state's order, then the key. */
  async inOrder(): Promise<SelectQuery<any, any, Row>> {
    return ordered(this.#scope.definition, await this.rows(), this.state, driverOf(this.#scope.services.db));
  }
}

export type { MatchingRows, OpenTable, TableView };

// --- the query ------------------------------------------------------------------------------------------------------------

/** The base query — without the values it selects for a column this request may not see (`withCount(…)` of a hidden column) or does not use. */
async function baseQuery({ services, definition, ctx }: Scope, used: Columns): Promise<SelectQuery<any, any, any>> {
  let query = definition.query(services.db, ctx, services.resolve);

  // `selectAll()` is spelled out only with the schema loaded: without it a part of a set operation names nothing to compare.
  if (services.metadata?.()?.fresh === false && partNamesOf(query).some((names) => names.includes(undefined))) {
    await schemaOf(services);
    query = definition.query(services.db, ctx, services.resolve);
  }

  const { selected, secret } = selectionsOf(query);
  const asked = Object.entries(definition.columns).find(([, col]) => secret.has(col.ref));

  if (asked) {
    throw new Error(
      `Table "${definition.name}": the column '${asked[0]}' reads ${asked[1].ref}, a secret column its query asks for with secret() — a table never shows one.`,
    );
  }

  // Under its own name: the projection cannot rename a value the query selects (SQL has no alias of an alias in one select).
  const renamed = Object.entries(definition.columns).find(([alias, col]) => selected.has(col.ref) && alias !== col.ref);

  if (renamed) {
    const [alias, { ref }] = renamed;

    throw new Error(
      `Table "${definition.name}": the column '${alias}' reads ${ref}, a value its query selects — name the column ${ref}: ${ref}: column('${ref}').`,
    );
  }

  const shown = new Set(used.map(([, col]) => col));
  const hidden = new Set(
    Object.values(definition.columns).flatMap((col) => (selected.has(col.ref) && !shown.has(col) ? [col.ref] : [])),
  );

  return leaveOutSelections(query, hidden);
}

/** The base query, for a caller that adds a condition of its own. */
async function narrowableQuery(scope: Scope, used: Columns): Promise<SelectQuery<any, any, any>> {
  const query = await baseQuery(scope, used);

  assertNarrowable(scope.definition, query);
  await assertGroupNarrowable(scope, query, []);

  return groupWhere(query);
}

/** The base query with the state's filters and search — on visible columns and filters only (checked before). */
async function filteredQuery(
  scope: Scope,
  state: TableState,
  view: TableView,
  used: Columns,
): Promise<SelectQuery<any, any, any>> {
  const { services, definition } = scope;
  const base = await baseQuery(scope, used);
  // What a condition is added to: the base query's own `where()` stays one operand.
  const whole = groupWhere(base);
  let query = whole;
  const selected = selectedBy(query);
  const read: ColumnRead[] = [];

  for (const [name, value] of Object.entries(state.filters)) {
    const entry = definition.filters[name]!;

    if (entry.type === 'has') {
      // A bound value on the related table's column, and only ever one more AND on the base query: the filter narrows, never widens.
      // The column is qualified with the related table: an unqualified name the related table lacks would resolve to the outer row's.
      const checked = CHECKED.get(definition)?.get(name);

      if (checked === undefined)
        throw new Error(`Table "${definition.name}": the filter '${name}' was not checked against the schema.`);
      read.push(checked.own);
      query = query.whereHas(entry.ref as never, ((related: any) => related.where(checked.column, '=', value)) as never);
      continue;
    }

    if (selected.has(entry.ref)) {
      // Over a set operation the advice below does not work: the narrowing check speaks first.
      assertNarrowable(definition, base);
      throw new Error(
        `Table "${definition.name}": the filter '${name}' reads ${entry.ref}, a value its query selects — a filter runs in the query's WHERE, which cannot see it. Or select from the query as a derived table, ${DERIVED}, with every column the table uses: those can be filtered by.`,
      );
    }

    read.push(columnOf(entry.ref));

    if (entry.type === 'select') {
      query = query.where(entry.ref, '=', value);
    } else {
      const [from = '', to = ''] = value.split('..');

      if (from) query = query.where(entry.ref, '>=', from);
      if (to) query = query.where(entry.ref, '<', nextDay(to));
    }
  }

  const searched = view.columns.filter(([, col]) => col.isSearchable);

  if (state.search && searched.length > 0) {
    const value = searched.find(([, col]) => selected.has(col.ref));

    if (value) {
      assertNarrowable(definition, base);
      throw new Error(
        `Table "${definition.name}": the column '${value[0]}' is a value its query selects — it can be shown and sorted by, not searched: the search runs in the query's WHERE, which cannot see it. Or select from the query as a derived table, ${DERIVED}, with every column the table uses: those can be searched.`,
      );
    }

    // Cast to text: a number column is searched as its digits (Postgres has no `lower(integer)`). `!` escapes, not a backslash:
    // a backslash is MySQL's own escape in text, so a one-character `escape` of it is no portable literal.
    const pattern = `%${state.search.toLowerCase().replace(/[!%_]/g, (c) => `!${c}`)}%`;
    const text = textType(driverOf(services.db));

    read.push(...searched.map(([, col]) => columnOf(col.ref)));

    query = query.where((eb) =>
      eb.or(searched.map(([, col]) => sql<boolean>`lower(cast(${sql.ref(col.ref)} as ${text})) like ${pattern} escape '!'`)),
    );
  }

  // Only when a filter or the search added a condition: without one, a cursor page or a file reads exactly the base query's rows.
  if (query === whole) return base;
  assertNarrowable(definition, base);
  await assertGroupNarrowable(scope, base, read);

  return query;
}

// --- helpers --------------------------------------------------------------------------------------------------------------

/** The type a search casts a value to: MySQL has no `cast(… as text)`. */
function textType(driver: 'sqlite' | 'pgsql' | 'mysql' | undefined) {
  switch (driver) {
    case 'mysql':
      return sql.raw('char');
    case 'sqlite':
    case 'pgsql':
    case undefined:
      return sql.raw('text');
    default:
      return unknownDriver(driver);
  }
}

/** The one answer to whoever may not: the table, an action, an export or a row. */
export function forbidden(): HttpError {
  return new HttpError(403, 'This action is unauthorized.', {}, { key: 'marmeon.errors.unauthorized' });
}

/** The name the key has in a row: `users.id` → `id`. */
export function keyNameOf(definition: TableDefinition): string {
  return definition.key.slice(definition.key.lastIndexOf('.') + 1);
}

/**
 * The query with the columns `used` (the visible ones, by name) and the key selected — nothing else: a hidden column never reaches the SQL. A value the
 * base query selects itself (`withCount(…, { as })`) is in its rows already, under its name ({@link baseQuery} left out the hidden ones).
 */
function project(definition: TableDefinition, query: SelectQuery<any, any, any>, used: Columns): SelectQuery<any, any, Row> {
  const keyName = keyNameOf(definition);
  const keyCovered = used.some(
    ([alias, col]) => alias === keyName && (col.ref === definition.key || col.ref.endsWith(`.${keyName}`) || col.ref === keyName),
  );
  const selected = selectedBy(query);
  const columns = used.filter(([, col]) => !selected.has(col.ref));

  const projected = query.select((eb) => [
    ...columns.map(([alias, col]) => eb.ref(col.ref).as(alias)),
    ...(keyCovered ? [] : [eb.ref(definition.key).as(keyName)]),
  ]);

  assertPartsMatch(definition, projected);

  return projected;
}

function selectedBy(query: SelectQuery<any, any, any>): ReadonlySet<string> {
  return selectionsOf(query).selected;
}

/**
 * The columns a file holds: the ones its definition names, or all the request sees (the page's and the `exportOnly()` ones), in either
 * case only those the request may see — `seen` holds nothing else, so a named column that is hidden for the user is not in the file.
 */
export function fileColumnsOf(entry: AnyExport, seen: Columns): Columns {
  if (entry.chosen === undefined) return seen;
  const visible = new Map(seen);

  return entry.chosen.flatMap((name) => (visible.has(name) ? [[name, visible.get(name)!] as const] : []));
}

/**
 * Ordered by the state's sort (NULLs last, either way — the same on SQLite and Postgres), then by the key. On MySQL, a value the base query
 * computes under a name (`withCount(…, { as })`) is ordered by its own expression: MySQL may read a column of that name instead of the name
 * inside the test for NULL that stands for `NULLS LAST`, and refuses the statement otherwise. The rows come in the same order.
 *
 * For a caller that sets a limit of its own (an offset page, "all matching"): a query with its own limit is refused, not overwritten.
 */
function ordered(
  definition: TableDefinition,
  query: SelectQuery<any, any, Row>,
  state: TableState,
  driver: 'sqlite' | 'pgsql' | 'mysql' | undefined,
): SelectQuery<any, any, Row> {
  refuseBounds(definition, rowBoundsOf(query).limits);
  const direction = state.sort?.direction ?? 'asc';
  let out = query;

  if (state.sort) {
    const ref = definition.columns[state.sort.column]!.ref;
    const computed = driver === 'mysql' && selectionsOf(query).selected.has(ref) ? selectedExpression(query, ref) : undefined;

    out = out.orderBy(
      (eb) => computed ?? eb.ref(ref),
      (order) => (direction === 'asc' ? order.asc() : order.desc()).nullsLast(),
    );
  }

  return out.orderBy((eb) => eb.ref(definition.key), direction);
}

/** Refuses a query that a condition added to it would not narrow: it would run before the query's limit, or past a part of it. */
function assertNarrowable(definition: TableDefinition, query: SelectQuery<any, any, any>): void {
  const { limits, shapes } = rowBoundsOf(query);

  refuseBounds(definition, [...shapes, ...limits]);
}

function refuseBounds(definition: TableDefinition, parts: readonly string[]): void {
  if (parts.length > 0) {
    throw new Error(
      `Table "${definition.name}": its query has ${parts.join(' and ')}, and the table's filters, keys and pages would run before or instead of it: rows the query leaves out would show and could be acted on. ${derivedAdvice(/union|intersect|except/.test(parts.join()))}`,
    );
  }
}

/** The way out: the query as a derived table — the parts of a set operation have to select the columns themselves. */
function derivedAdvice(set: boolean): string {
  const rows = "and name the key and the columns 'rows.<column>'.";

  return set
    ? `Let every part select all columns itself, under the same names in the same order, then select from it as a derived table, db.selectFrom(query.as('rows')), ${rows}`
    : `Select from it as a derived table, ${DERIVED}, with every column the table uses, ${rows}`;
}

/** The tables of a query's `from` and joins, each with the name the query gives it. */
function tablesOf(node: any): { table: string; schema: string | undefined; as: string }[] {
  return [...(node.from?.froms ?? []), ...(node.joins ?? []).map((join: any) => join.table)].flatMap((item: any) => {
    const named = item?.table ?? item?.node?.table;
    const table: unknown = named?.identifier?.name;

    return typeof table === 'string'
      ? [{ table, schema: named.schema?.name as string | undefined, as: (item.alias?.name ?? table) as string }]
      : [];
  });
}

/** The schema's metadata, loaded if it is not fresh; `undefined` for a `DataTables` built without it. */
async function schemaOf({ db, metadata }: RowServices): Promise<RelationMetadata | undefined> {
  const schema = metadata?.();

  if (schema && !schema.fresh) await sql`select 1`.execute(db);

  return schema;
}

/**
 * Refuses on a grouped query what cannot be shown to keep or drop whole groups. A column is safe when `groupBy()` names it, or names
 * the whole primary key of its table: then a group holds one value of it.
 *
 * - With `having()`, a filter or the search reads safe columns only: a condition runs first and would change what a group counts.
 * - The key is checked on SQLite and an unknown driver, which answer for any row of a group. Postgres and MySQL refuse a key the
 *   group does not determine themselves: it reaches them as a bound parameter (MySQL accepts a literal in its place). MySQL does so
 *   by `ONLY_FULL_GROUP_BY`, which every session is set up and checked with (`SQL_MODE` in mysql-lease.ts).
 */
async function assertGroupNarrowable(
  { services, definition }: Scope,
  query: SelectQuery<any, any, any>,
  read: readonly ColumnRead[],
): Promise<void> {
  const node = query.toOperationNode() as any;

  if (!node.groupBy && !node.having) return;
  const driver = driverOf(services.db);
  const key = driver === 'pgsql' || driver === 'mysql' ? [] : [columnOf(definition.key)];
  // A name without a table is that of the only table, where there is one.
  const [first] = node.from?.froms ?? [];
  const only: string | undefined =
    node.from?.froms.length === 1 && !node.joins?.length ? (first.alias?.name ?? first.table?.identifier.name) : undefined;
  const grouped: ColumnRead[] = (node.groupBy?.items ?? []).flatMap(({ groupBy: item }: any) =>
    item.kind === 'ReferenceNode' && item.column.kind === 'ColumnNode'
      ? [{ table: item.table?.table.identifier.name ?? only, column: item.column.column.name }]
      : [],
  );
  const named = (table: string | undefined, column: string) =>
    grouped.some((item) => item.table === table && item.column === column);
  const unnamed = [...key, ...(node.having && node.groupBy ? read : [])].filter(
    ({ table, column }) => !named(table ?? only, column),
  );

  if (unnamed.length === 0) return;
  const schema = await schemaOf(services);
  // A `with()` of a table's name is not that table, and neither is a table of another schema.
  const ctes = new Set((node.with?.expressions ?? []).map((cte: any) => cte.name.table.table.identifier.name));
  const tables = tablesOf(node).filter(({ table, schema }) => schema === undefined && !ctes.has(table));
  const pinned = (name: string | undefined) => {
    const table = tables.find((item) => item.as === name)?.table;
    const primary = table === undefined ? undefined : schema?.primaryKeys.get(table);

    return primary !== undefined && primary.every((column) => named(name, column));
  };
  const loose = unnamed.find(({ table }) => !pinned(table ?? only));

  if (!loose) return;
  const column = loose.table === undefined ? loose.column : `${loose.table}.${loose.column}`;
  const why = key.some((item) => item.column === loose.column && item.table === loose.table)
    ? `${node.groupBy ? 'groupBy()' : 'having() without groupBy()'}, which does not give one row per '${column}': a key, a filter or the search would pick rows inside a group. Add the key to groupBy() when each group has one value of it; in a query with a join, the key, the columns and groupBy() name their table.`
    : `having(), and a filter or the search reads ${column}, which may differ within a group: it would run before having() and change what the group counts. Add it to groupBy() when each group has one value of it.`;

  throw new Error(
    `Table "${definition.name}": its query has ${why} Or else: ${derivedAdvice(false)} A grouped query can hand on only grouped columns and aggregates.`,
  );
}

/** Refuses a set operation whose parts do not name the same columns in the same order: they match by position. */
function assertPartsMatch(definition: TableDefinition, query: SelectQuery<any, any, any>): void {
  const [first, ...others] = partNamesOf(query);
  const matches = others.every(
    (names) => names.length === first!.length && names.every((name, at) => name !== undefined && name === first![at]),
  );

  if (!matches) {
    throw new Error(
      `Table "${definition.name}": the names that its query and the other parts of its set operation select differ or cannot be read, and columns match by position: a value would show under another column's name. ${derivedAdvice(true)}`,
    );
  }
}

/** The table a reference names: `members.id` → `members`, nothing for `id`. */
function qualifierOf(ref: string): string | undefined {
  return ref.includes('.') ? ref.slice(0, ref.lastIndexOf('.')) : undefined;
}

function columnOf(ref: string): ColumnRead {
  return { table: qualifierOf(ref), column: ref.slice(ref.lastIndexOf('.') + 1) };
}

/** Only the visible columns and the key, by name — whatever else a row carries (a select of the base query) stays on the server. */
function pick(row: Row, columns: Columns, keyName: string): Row {
  const out: Row = {};

  for (const [alias] of columns) out[alias] = row[alias];
  out[keyName] = row[keyName];

  return out;
}

/** Whether two references name the same column: equal, or the same name where one of them leaves the table out. */
function sameColumn(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.includes('.') && b.includes('.')) return false;

  return a.slice(a.lastIndexOf('.') + 1) === b.slice(b.lastIndexOf('.') + 1);
}

/** The state may use only what is visible: a hidden column cannot be sorted by, a hidden filter not used, a filter value only from the request's options (400). */
async function checkState(definition: TableDefinition, state: TableState, view: TableView): Promise<void> {
  const keys = queryKeys(definition);
  const visible = new Set(view.columns.map(([alias]) => alias));

  if (state.sort && !visible.has(state.sort.column))
    throw new HttpError(400, `${keys.sort}: the table "${definition.name}" does not sort by that.`);
  const filters = new Set(view.filters.map(([name]) => name));

  for (const name of Object.keys(state.filters))
    if (!filters.has(name)) throw new HttpError(400, `${keys.filter(name)}: the table "${definition.name}" has no such filter.`);
  if (state.search && !view.columns.some(([, col]) => col.isSearchable))
    throw new HttpError(400, `${keys.search}: the table "${definition.name}" has no such field.`);
  // Last, because options computed for the request may ask the database: only a value this request's list holds goes on (the
  // message names the key, never the value).
  for (const [name, value] of Object.entries(state.filters)) {
    const options = await view.options(name);

    if (options && !options.allowed.has(value)) throw new TableQueryError(`${keys.filter(name)}: one of its options.`);
  }
}

/** The day after `YYYY-MM-DD`. */
function nextDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);

  date.setUTCDate(date.getUTCDate() + 1);

  return date.toISOString().slice(0, 10);
}
