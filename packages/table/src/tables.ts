import { AsyncLocalStorage } from 'node:async_hooks';
import type { Gate, PolicyClass } from '@marmeon/auth';
import {
  cursorPaginate,
  outsideTransaction,
  paginate,
  sql,
  type Connection,
  type CursorEncrypter,
  type SelectQuery,
} from '@marmeon/database';
import {
  driverOf,
  leaveOutSelections,
  rowBoundsOf,
  selectedExpression,
  selectionsOf,
  unknownDriver,
} from '@marmeon/database/internal';
import { SystemClock, type Clock, type Translator } from '@marmeon/core';
import { json, RedirectResult, type JsonResult } from '@marmeon/http';
import { ACTION_HEADER, isConflictResult, isJsonResult, isRedirectResult, PAGE_HEADER } from '@marmeon/http/internal';
import {
  addVary,
  contentDisposition,
  expectsJson,
  EXPECTS_JSON_VARY,
  HttpError,
  ValidationError,
  type ClassResolver,
  type HttpContext,
  type RouteDefinition,
} from '@marmeon/router';
import { fillPath, isResponse, matchParams, withoutLocale } from '@marmeon/router/internal';
import * as v from 'valibot';
import type { TableActionResult, TableColumn, TableData, TableExportEntry, TableFilter } from './client/index.ts';
import { csvLine, CSV_BOM, isCsvDelimiter } from './csv.ts';
import { isSchema, normalizeOptions } from './helpers.ts';
import type {
  ActionInputSource,
  AnyBulkAction,
  AnyColumn,
  AnyFilter,
  AnyRowAction,
  KeyType,
  AnyExport,
  DataTable,
  TableDefinition,
  TableExportInfo,
  TableProps,
  TableVisibility,
} from './define.ts';
import { isText, parseState, queryKeys, stateQuery, TableQueryError, type TableState } from './state.ts';

/** The request context a table's query needs. */
export type ContextOfTable<T> = T extends DataTable<any, infer Ctx> ? Ctx : never;

/** Rows a CSV export reads per query. */
const EXPORT_BATCH = 500;

/** The kinds of endpoint a table has. */
export type TableEndpointKind = 'action' | 'bulk' | 'export';

const ENDPOINTS = new WeakMap<RouteDefinition, { readonly definition: TableDefinition; readonly kind: TableEndpointKind }>();

/** @internal — `endpoints()` records the routes it registers. */
export function recordEndpoint(route: RouteDefinition, definition: TableDefinition, kind: TableEndpointKind): void {
  ENDPOINTS.set(route, { definition, kind });
}

/** The endpoints of each table on each page it was attached to — what `resolve()` links. */
const PAGES = new WeakMap<RouteDefinition, Map<TableDefinition, Partial<Record<TableEndpointKind, RouteDefinition>>>>();

/** @internal — `endpoints()` records the page a table is attached to, with the endpoints it made (none for a table without actions and exports). */
export function recordPage(
  page: RouteDefinition,
  definition: TableDefinition,
  routes: Partial<Record<TableEndpointKind, RouteDefinition>>,
): void {
  const tables = PAGES.get(page) ?? new Map();

  tables.set(definition, routes);
  PAGES.set(page, tables);
}

/** @internal — the tables already attached to a page. */
export function tablesOn(page: RouteDefinition): readonly TableDefinition[] {
  return [...(PAGES.get(page)?.keys() ?? [])];
}

/** @internal — the table an endpoint route serves. */
export function endpointOf(route: RouteDefinition): { readonly definition: TableDefinition; readonly kind: TableEndpointKind } {
  const found = ENDPOINTS.get(route);

  if (!found)
    throw new Error(
      `${route.path} is no route of a table — a table's endpoints are registered by Route.get(…).attach(Table.endpoints()).`,
    );

  return found;
}

/** What one request may see of a table. */
interface View {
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
}

/** A filter's options for one request: as they are shown, and the values the URL may carry. */
interface ResolvedOptions {
  readonly values: readonly string[];
  readonly labels: readonly string[];
  readonly allowed: ReadonlySet<string>;
}

/** What `DataTables` reads of the schema's metadata to check a relation filter: the relations and the columns (without the secret ones) of each table. */
export interface RelationMetadata {
  readonly fresh: boolean;
  readonly relations: { get(table: string): ReadonlyMap<string, { readonly table: string }> | undefined };
  readonly columns: { get(table: string): readonly string[] | undefined };
}

/** The related-table column each `has` filter of a definition compares with, qualified (`profile_links.label`) — once the definition was checked against the schema. */
const CHECKED = new WeakMap<TableDefinition, ReadonlyMap<string, string>>();

type Row = Record<string, unknown>;

const RowKey = v.union([
  v.pipe(v.number(), v.safeInteger()),
  v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.check(isText, 'No NUL character or half of a surrogate pair.')),
]);

/** The body of a row action: the key of the row, and the action's input (checked against its schema, not here). */
const ActionBody = v.object({ key: RowKey, input: v.optional(v.unknown()) });

/**
 * Resolves tables per request: the page's prop (`resolve`), and the work of the endpoints `endpoints()` registers — row actions,
 * bulk actions, exports. Built per request (the policies are the request user's).
 *
 * The order is the security model: **who may see the table** (`authorize`) → **what they may see** (column, filter, action and
 * export visibility by policy) → **the state**, strictly parsed and checked against what is visible (a hidden column cannot be sorted,
 * searched or filtered by: 400) → **the projection** (only the visible columns and the key are selected) → the props (only those,
 * picked by name). Every endpoint starts again at the top — nothing the browser sends is trusted: an action's row is looked up in the
 * base query, its policy asked again.
 */
export class DataTables {
  readonly #db: Connection<any>;
  readonly #gate: () => Gate;
  readonly #resolve: ClassResolver;
  readonly #encrypter: () => CursorEncrypter;
  readonly #metadata: (() => RelationMetadata) | undefined;
  readonly #translator: () => Translator | undefined;
  readonly #clock: () => Clock;

  /** @internal — the container builds it (`TableServiceProvider`); an app injects `DataTables`. */
  constructor(
    db: Connection<any>,
    gate: () => Gate,
    resolve: ClassResolver,
    encrypter: () => CursorEncrypter,
    metadata?: () => RelationMetadata,
    translator: () => Translator | undefined = () => undefined,
    clock: () => Clock = () => new SystemClock(),
  ) {
    this.#db = db;
    this.#gate = gate;
    this.#resolve = resolve;
    this.#encrypter = encrypter;
    this.#metadata = metadata;
    this.#translator = translator;
    this.#clock = clock;
  }

  /**
   * The page's prop for `table`: the visible columns, this page of rows (only their visible columns and key), the state, and what
   * the user may do — as a lazy prop it runs only when the response includes it: `members: () => this.#tables.resolve(MembersTable, ctx)`.
   */
  async resolve<T extends DataTable>(table: T, ctx: ContextOfTable<T>): Promise<TableProps<T>> {
    const definition = table.definition;
    const context = ctx as unknown as HttpContext;
    const routes = this.#attached(definition, context);

    await this.#authorizeTable(definition, context);
    await this.#verify(definition, context);
    assertQuerySchema(definition, context);
    const view = await this.#view(definition, context);
    const state = parseState(definition, new URL(context.request.url).searchParams);

    await checkState(definition, state, view);
    const filtered = this.#filtered(definition, context, state, view);
    const projected = project(definition, filtered, view.columns);
    const keyName = keyNameOf(definition);
    let rows: Row[];
    let page: TableData['page'];

    if (definition.cursor) {
      const sort = state.sort!;
      const result = await cursorPaginate(
        this.#db.selectFrom(projected.as('table_rows')).selectAll() as SelectQuery<any, any, Row>,
        {
          column: sort.column,
          key: keyName,
          cursor: state.cursor,
          perPage: state.perPage,
          direction: sort.direction,
          encrypter: this.#encrypter(),
          // The table's own cursors only: another table's with the same order does not decrypt here.
          name: `table:${definition.name}`,
        },
      );

      rows = result.data;
      page = { type: 'cursor', perPage: state.perPage, perPageOptions: definition.perPage, nextCursor: result.meta.nextCursor };
    } else {
      const result = await paginate(this.#db, ordered(definition, projected, state, driverOf(this.#db)), {
        page: state.page,
        perPage: state.perPage,
      });

      rows = result.data as Row[];
      page = { type: 'offset', perPageOptions: definition.perPage, ...result.meta };
    }

    const picked = rows.map((row) => pick(row, view, keyName));
    const can = await this.#abilities(view.actions, picked);
    const keys = queryKeys(definition);
    const query = stateQuery(definition, state);
    const urls = this.#endpoints(definition, context, routes);
    const data: TableData = {
      name: definition.name,
      key: keyName,
      columns: view.columns.map(([name, col]): TableColumn => ({
        name,
        label: view.label(col),
        sortable: col.isSortable,
        searchable: col.isSearchable,
        sort: state.sort?.column === name ? state.sort.direction : null,
      })),
      rows: picked.map((row, index) => ({ ...row, can: can[index]! })),
      sort: state.sort ? { column: state.sort.column, direction: state.sort.direction } : null,
      search: view.columns.some(([, col]) => col.isSearchable) ? { value: state.search } : null,
      filters: await Promise.all(
        view.filters.map(async ([name, entry]): Promise<TableFilter> => {
          const value = state.filters[name] ?? null;

          if (entry.type === 'dateRange') return { name, type: 'dateRange', key: keys.filter(name), value };
          const { values, labels } = (await view.options(name))!;

          return { name, type: entry.type, key: keys.filter(name), options: values, labels, value };
        }),
      ),
      page,
      query: { sort: keys.sort, page: keys.page, perPage: keys.perPage, cursor: keys.cursor, search: keys.search },
      state: query,
      actions: view.actions.map(([name, entry]) => ({ name, url: urls.action(name), confirm: entry.confirms })),
      bulk: view.bulk.map(([name, entry]) => ({ name, url: urls.bulk(name), confirm: entry.confirms, max: entry.limit })),
      exports: view.exports.map(([name, entry]) => ({
        name,
        format: 'csv' as const,
        url: urls.export(name, query),
        max: entry.limit,
      })),
    };

    return data as unknown as TableProps<T>;
  }

  /**
   * The exports of `table` the user may download, without the table's rows: for a page that links a file and shows no table — the
   * same `{ name, format, url, max }` entries as the `exports` of the table's props, with the table's default state in the URL (no
   * sort, search or filter). A table the user may not see answers `[]` (not a 403: the page is not the table's), and an export they
   * may not use is left out — the checks are the download's, which asks them again. Runs no query on the table. Middleware given to
   * `endpoints()` runs only on the download, so an access check belongs in `authorize`, where the list asks it too.
   * The table must be attached to the route of the page, as for `resolve()`. See [exports](docs/tables.md#a-table-only-for-its-export).
   */
  async exports<T extends DataTable>(table: T, ctx: ContextOfTable<T>): Promise<TableProps<T>['exports']> {
    const definition = table.definition;
    const context = ctx as unknown as HttpContext;
    const routes = this.#attached(definition, context);

    try {
      await this.#authorizeTable(definition, context);
    } catch (error) {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404))
        return [] as unknown as TableProps<T>['exports'];
      throw error;
    }

    const urls = this.#endpoints(definition, context, routes);
    const entries: TableExportEntry[] = [];

    // One after another, as `#view()` does: a policy that queries must not open a connection per export at once.
    for (const [name, entry] of Object.entries(definition.exports)) {
      if ((await this.#visible(entry.visibility, context)) && (await this.#namesAny(definition, entry, context)))
        entries.push({ name, format: 'csv', url: urls.export(name, {}), max: entry.limit });
    }

    return entries as unknown as TableProps<T>['exports'];
  }

  /**
   * A row action, from its endpoint: the table, the action, its visibility and the row's policy — all checked again.
   * @internal
   */
  async runAction(definition: TableDefinition, name: string, ctx: HttpContext): Promise<unknown> {
    await this.#authorizeTable(definition, ctx);
    const entry = Object.hasOwn(definition.actions, name) ? definition.actions[name]! : undefined;

    if (!entry) throw new HttpError(404);
    if (!(await this.#visible(entry.visibility, ctx))) throw forbidden(); // a hidden action: refused when called directly too
    const body = await parseBody(ActionBody, ctx);
    const input = await this.#input(entry.inputSource, body.input, ctx);
    const view = await this.#view(definition, ctx);
    // Parsed by the key's type first: a key that is none (text for an integer key) is no row — it never reaches the database.
    const key = parseKey(definition.keyType, body.key);

    if (key === undefined) throw new HttpError(404);
    const keyName = keyNameOf(definition);
    const found = await this.#rowWithKey(definition, ctx, view, key).executeTakeFirst();

    // Not a row of this table for this user — another tenant's, gone, made up: the same 404 either way.
    if (!found) throw new HttpError(404);
    const row = pick(found as Row, view, keyName);

    if (entry.authorization) {
      const allowed = await this.#gate().allows(
        entry.authorization.policy as PolicyClass<any>,
        entry.authorization.ability as never,
        row as never,
      );

      if (!allowed) throw forbidden();
    }

    const result = await (this.#resolve(entry.handler) as { handle(row: unknown, ctx: unknown, input: unknown): unknown }).handle(
      row,
      ctx,
      input,
    );

    return answer(ctx, result, { done: 1, skipped: 0, missing: 0 });
  }

  /**
   * A bulk action, from its endpoint: chosen keys (`{ keys }`) ∩ the base query ∩ the policy per row — or "all matching"
   * (`{ all: true, query }`: the table's state, parsed again here, never a list the browser made up). More rows than the action's
   * `max` is a 422; rows the policy refuses are left out and counted (`skipped`), keys that are no rows of the table too (`missing`).
   * A chosen key with a NUL character or half of a surrogate pair refuses the whole request (422): it is neither left out nor counted.
   * @internal
   */
  async runBulk(definition: TableDefinition, name: string, ctx: HttpContext): Promise<unknown> {
    await this.#authorizeTable(definition, ctx);
    await this.#verify(definition, ctx);
    const entry = Object.hasOwn(definition.bulk, name) ? definition.bulk[name]! : undefined;

    if (!entry) throw new HttpError(404);
    if (!(await this.#visible(entry.visibility, ctx))) throw forbidden(); // a hidden bulk action: refused when called directly too
    const body = await parseBody(bulkBody(entry.limit), ctx);
    // Before any row is read: values the schema refuses never reach the database, whichever rows were chosen.
    const input = await this.#input(entry.inputSource, body.input, ctx);
    const view = await this.#view(definition, ctx);
    const keyName = keyNameOf(definition);
    let rows: Row[];
    let missing = 0;

    if (!('all' in body)) {
      const keys = [...new Set(body.keys.map(String))];
      // Keys that do not parse by the key's type are no rows of the table: counted as missing, never sent to the database.
      const usable = [...new Set(keys.map((key) => parseKey(definition.keyType, key)).filter((key) => key !== undefined))];
      const found = usable.length === 0 ? [] : await this.#rowsWithKeys(definition, ctx, view, usable).execute();

      rows = (found as Row[]).map((row) => pick(row, view, keyName));
      missing = keys.length - rows.length;
    } else {
      // A form without JavaScript sends `all=1` and posts to the bulk URL with the table's query; an action sends `{ all: true, query }`.
      const state = parseState(definition, body.query ? Object.entries(body.query) : new URL(ctx.request.url).searchParams);

      await checkState(definition, state, view);
      const filtered = this.#filtered(definition, ctx, state, view);
      // At most max + 1: one more than allowed says "too many" without counting them all.
      const found = await ordered(definition, project(definition, filtered, view.columns), state, driverOf(this.#db))
        .limit(entry.limit + 1)
        .execute();

      if (found.length > entry.limit) {
        throw new ValidationError({
          all: [`More than ${entry.limit} rows match — narrow the filter (this action takes at most ${entry.limit}).`],
        });
      }

      rows = (found as Row[]).map((row) => pick(row, view, keyName));
    }

    let allowed = rows;

    if (entry.authorization) {
      // the policy per row: refused rows are left out and counted
      const { policy, ability } = entry.authorization;
      const answers = (await this.#gate().withAbilities(
        rows as never[],
        policy as PolicyClass<any>,
        [ability] as never,
      )) as unknown as { can: Record<string, boolean> }[];

      allowed = rows.filter((_, index) => answers[index]!.can[ability] === true);
    }

    const skipped = rows.length - allowed.length;
    const result =
      allowed.length > 0
        ? await (this.#resolve(entry.handler) as { handle(rows: unknown, ctx: unknown, input: unknown): unknown }).handle(
            allowed,
            ctx,
            input,
          )
        : undefined;

    return answer(ctx, result, { done: allowed.length, skipped, missing });
  }

  /**
   * What an action's `.input()` schema makes of the body's `input` (a 422 under `input.<field>` when it refuses) — and a 422 for an input
   * the action does not take, so a field that does nothing is never taken for one that is checked.
   */
  async #input(source: ActionInputSource | undefined, given: unknown, ctx: HttpContext): Promise<unknown> {
    if (source === undefined) {
      if (given !== undefined) throw new ValidationError({ input: ['This action takes no input.'] });

      return undefined;
    }

    const schema = isSchema(source) ? source : await source(this.#resolve, ctx);
    const result = await schema['~standard'].validate(given, {
      libraryOptions: { marmeon: { resolve: this.#resolve, ctx, live: false } },
    });

    if (result.issues) {
      throw ValidationError.fromIssues(
        result.issues.map((issue) => ({ ...issue, path: ['input', ...(issue.path ?? [])] })),
        {},
      );
    }

    return result.value;
  }

  /**
   * An export, from its endpoint: its own authorization, the visible columns only, filtered and sorted as the URL says (parsed
   * strictly) — streamed in batches, every cell escaped against formula injection, `no-store`.
   * @internal
   */
  async export(definition: TableDefinition, name: string, ctx: HttpContext): Promise<Response> {
    // Before every refusal of its own: a CDN that keeps one user's 403 would answer another user's export with it.
    ctx.cookies.markNeverStored();
    await this.#authorizeTable(definition, ctx);
    await this.#verify(definition, ctx);
    const entry = Object.hasOwn(definition.exports, name) ? definition.exports[name]! : undefined;

    if (!entry) throw new HttpError(404);
    if (!(await this.#visible(entry.visibility, ctx))) throw forbidden(); // the export's own authorization
    const view = await this.#view(definition, ctx);
    const fileColumns = fileColumnsOf(entry, view.fileColumns);

    // An export whose named columns are all hidden from this user is refused first: before the URL's state (whose options may query)
    // and before the count and the record.
    if (entry.chosen !== undefined && fileColumns.length === 0) throw forbidden();
    const state = parseState(definition, new URL(ctx.request.url).searchParams);

    await checkState(definition, state, view);
    // The file's columns: those of its definition (or all) that this request may see; the sort column too when the file has none of it —
    // the keyset needs it — selected and never written.
    const names = fileColumns.map(([alias]) => alias);
    const selecting =
      state.sort && !names.includes(state.sort.column)
        ? [...fileColumns, [state.sort.column, definition.columns[state.sort.column]!] as const]
        : fileColumns;
    const exported = project(definition, this.#filtered(definition, ctx, state, view, selecting), selecting);
    // Before the count and the record: an answer that is no delimiter fails the export with nothing written down.
    const delimiter = await this.#delimiter(entry, ctx);
    const filename = await this.#filename(definition, name, entry, ctx);
    // Its limit first (one count): an export over it is refused before a byte is streamed — never a file cut short.
    // The file's own query is counted, not the filtered one with other columns: which rows `distinct()` leaves depends on what is selected.
    const { count } = (await this.#db
      .selectFrom(exported.as('exported'))
      .select(sql<number | string>`count(*)`.as('count'))
      .executeTakeFirstOrThrow()) as { count: number | string };

    if (Number(count) > entry.limit) {
      throw new HttpError(
        422,
        `More than ${entry.limit} rows match — narrow the filter (an export takes at most ${entry.limit}).`,
      );
    }

    // The record before the first batch, from the count of the query the file is read from: a throw is an error page, no file.
    if (entry.recorder) {
      const info: TableExportInfo = {
        table: definition.name,
        export: name,
        rows: Number(count),
        columns: names,
        state: { sort: state.sort && { ...state.sort }, search: state.search, filters: { ...state.filters } },
      };

      await (this.#resolve(entry.recorder) as { handle(info: TableExportInfo, ctx: unknown): unknown }).handle(info, ctx);
    }

    const header = csvLine(
      fileColumns.map(([alias, col]) => view.label(col) ?? alias),
      delimiter,
    );
    // Batch after batch by the key (keyset), never by OFFSET: each goes on after the last row written — in the table's order, then
    // the key — so a row deleted or added meanwhile shifts no later row out of the file or into it twice.
    const keyName = keyNameOf(definition);
    const rows = this.#db.selectFrom(exported.as('table_rows')).selectAll() as SelectQuery<any, any, Row>;
    const encrypter = this.#encrypter();
    const batch = (cursor: string | null) =>
      cursorPaginate(rows, {
        column: state.sort?.column ?? keyName,
        key: keyName,
        cursor,
        perPage: EXPORT_BATCH,
        direction: state.sort?.direction ?? 'asc',
        encrypter,
        // The position never leaves the server; its own context all the same.
        name: `table-export:${definition.name}`,
      });
    const encoder = new TextEncoder();
    const lines = (batchRows: readonly Row[]) =>
      batchRows
        .map((row) =>
          csvLine(
            names.map((alias) => row[alias]),
            delimiter,
          ),
        )
        .join('');
    // The first batch before the answer: a failing query is an error page, not a cut-off file.
    const first = await batch(null);
    // Later batches run once the handler has answered — a framework boundary: in the request's context (its log context, its
    // request id) but outside any transaction that was open around the handler (it may have finished by then).
    const inRequest = AsyncLocalStorage.snapshot();
    let next = first.meta.nextCursor;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(CSV_BOM + header + lines(first.data)));
        if (next === null) controller.close();
      },
      async pull(controller) {
        if (next === null) return;
        const page = await inRequest(() => outsideTransaction(() => batch(next)));

        next = page.meta.nextCursor;
        if (page.data.length > 0) controller.enqueue(encoder.encode(lines(page.data)));
        if (next === null) controller.close();
      },
    });

    return new Response(body, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': contentDisposition('attachment', filename),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  // --- the parts ----------------------------------------------------------------------------------------------------------

  async #authorizeTable(definition: TableDefinition, ctx: HttpContext): Promise<void> {
    if (definition.authorize && (await definition.authorize(ctx, this.#resolve)) !== true) throw forbidden();
  }

  async #visible(visibility: TableVisibility | undefined, ctx: HttpContext): Promise<boolean> {
    if (!visibility) return true;
    if (visibility.kind === 'policy')
      return this.#gate().allows(visibility.policy as PolicyClass<any>, visibility.ability as never);
    try {
      return (await visibility.check(ctx, this.#resolve)) === true;
    } catch (error) {
      // `can(…)` throws its denial: hidden, not an error page.
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  }

  /** Whether the export has a column this request may see — one that names its columns and none of them is visible is refused. Asks the columns' visibility only, no query. */
  async #namesAny(definition: TableDefinition, entry: AnyExport, ctx: HttpContext): Promise<boolean> {
    if (entry.chosen === undefined) return true;
    for (const name of entry.chosen) if (await this.#visible(definition.columns[name]!.visibility, ctx)) return true;

    return false;
  }

  /** The separator of this request's file: the export's own, or the answer of its function — checked, a refusal is an error before any byte. */
  async #delimiter(entry: AnyExport, ctx: HttpContext) {
    const chosen =
      typeof entry.separator === 'function' ? await entry.separator(ctx, this.#resolve, this.#translator()) : entry.separator;

    if (!isCsvDelimiter(chosen))
      throw new TypeError(`exportCsv().delimiter(…) answered ${JSON.stringify(chosen)}: "," ";" or a tab.`);

    return chosen;
  }

  /**
   * The file's name for this request, `.csv` included: the export's `filename(…)` cleaned, or `<table>-<day>`. Decided before the
   * count, like the delimiter: a function that throws sends no file. Whatever the app answers is cleaned — it may be the title of a
   * record someone else named.
   */
  async #filename(definition: TableDefinition, name: string, entry: AnyExport, ctx: HttpContext): Promise<string> {
    // Only an export without `filename()` takes the default: a function that answers `undefined` is a mistake, not "no name".
    const chosen = typeof entry.stem === 'function' ? await entry.stem(ctx, this.#resolve, this.#translator()) : entry.stem;

    if (entry.stem !== undefined && typeof chosen !== 'string') {
      throw new TypeError(
        `Table "${definition.name}", export '${name}': filename(…) answered ${JSON.stringify(chosen) ?? String(chosen)}, not a string.`,
      );
    }

    // The app's clock (so `app.freeze()` fixes the name), as the UTC day: the app has no display zone.
    const day = new Date(this.#clock().now()).toISOString().slice(0, 10);

    return `${cleanStem(chosen ?? '') || `${definition.name}-${day}`}.csv`;
  }

  /** What this request may see — each visibility asked once. */
  async #view(definition: TableDefinition, ctx: HttpContext): Promise<View> {
    const answers = new Map<TableVisibility, Promise<boolean>>();
    const ask = (visibility: TableVisibility | undefined) => {
      if (!visibility) return Promise.resolve(true);
      let answer = answers.get(visibility);

      if (!answer) answers.set(visibility, (answer = this.#visible(visibility, ctx)));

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
        const translator = this.#translator();

        labels.set(
          col,
          col.text((key, params) => translator?.text(key, params) ?? key),
        );
      }

      return labels.get(col)!;
    };

    return {
      label,
      columns,
      fileColumns,
      filters,
      options: (name) => {
        let found = options.get(name);

        if (!found) options.set(name, (found = this.#optionsOf(definition, name, ctx)));

        return found;
      },
      actions: await keep(definition.actions),
      bulk: await keep(definition.bulk),
      exports: (await keep(definition.exports)).filter(
        ([, entry]) => entry.chosen === undefined || fileColumnsOf(entry, fileColumns).length > 0,
      ),
    };
  }

  /**
   * Checks the table's `has` filters against the schema, once per definition: the relation must belong to a table of the base query
   * and the column to the related table (a secret column is none). A misdeclared filter is a developer error on the table's first
   * request, whatever the URL carries.
   */
  async #verify(definition: TableDefinition, ctx: HttpContext): Promise<void> {
    if (CHECKED.has(definition)) return;
    const filters = Object.entries(definition.filters).filter(([, entry]) => entry.type === 'has');
    const qualified = new Map<string, string>();

    if (filters.length > 0) {
      const metadata = this.#metadata?.();

      if (!metadata)
        throw new Error(
          `Table "${definition.name}": filter.has() needs the schema's metadata, which this DataTables was built without.`,
        );
      if (!metadata.fresh) await sql`select 1`.execute(this.#db);
      const node = (definition.query(this.#db, ctx, this.#resolve) as unknown as { toOperationNode(): any }).toOperationNode();
      const tables = [...(node.from?.froms ?? []), ...(node.joins ?? []).map((join: any) => join.table)].flatMap(
        (item: any): string[] => {
          const table = item?.table ?? item?.node?.table;

          return typeof table?.identifier?.name === 'string' ? [table.identifier.name] : [];
        },
      );

      for (const [name, entry] of filters) {
        const where = `Table "${definition.name}": the filter '${name}' (filter.has('${entry.ref}'))`;
        const found = tables.flatMap((table) => metadata.relations.get(table)?.get(entry.ref) ?? []);

        if (found.length !== 1) {
          throw new Error(
            `${where} needs ${found.length === 0 ? `a relation '${entry.ref}' of ${tables.join(', ') || 'the query'}, which has none` : `exactly one table of the query with a relation '${entry.ref}', but ${found.length} have it`}.`,
          );
        }

        const related = found[0]!.table;
        const column = entry.column ?? 'id';

        if (!metadata.columns.get(related)?.includes(column)) {
          throw new Error(
            `${where} compares with ${related}.${column}, which is no column of ${related} (or a secret one) — name one: filter.has('${entry.ref}', options, { column: … }).`,
          );
        }

        qualified.set(name, `${related}.${column}`);
      }
    }

    CHECKED.set(definition, qualified);
  }

  /** The options of one filter for this request: a function is called here, with the request's `ctx`, and its list checked. */
  async #optionsOf(definition: TableDefinition, name: string, ctx: HttpContext): Promise<ResolvedOptions | undefined> {
    const entry = Object.hasOwn(definition.filters, name) ? definition.filters[name] : undefined;

    if (!entry || entry.type === 'dateRange') return undefined;
    // Rebuilt from the named fields, whichever way they came: nothing else an option carries reaches the props.
    const { values, labels } = entry.source
      ? normalizeOptions(
          `Table "${definition.name}": the options of the filter '${name}'`,
          await entry.source(this.#resolve, ctx),
        )
      : { values: [...entry.options], labels: [...entry.labels] };

    return { values, labels, allowed: new Set(values) };
  }

  /** The base query — without the values it selects for a column this request may not see (`withCount(…)` of a hidden column) or does not use. */
  #base(definition: TableDefinition, ctx: HttpContext, used: View['columns']): SelectQuery<any, any, any> {
    const query = definition.query(this.#db, ctx, this.#resolve);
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

  /** The row with this (parsed) key in the base query. */
  #rowWithKey(definition: TableDefinition, ctx: HttpContext, view: View, key: string | number) {
    return project(definition, this.#narrowable(definition, ctx, view), view.columns)
      .where(definition.key, '=', key)
      .limit(1);
  }

  /** The rows with these (parsed) keys in the base query. */
  #rowsWithKeys(definition: TableDefinition, ctx: HttpContext, view: View, keys: readonly (string | number)[]) {
    return project(definition, this.#narrowable(definition, ctx, view), view.columns).where(definition.key, 'in', keys);
  }

  /** The base query, for a caller that adds a condition of its own. */
  #narrowable(definition: TableDefinition, ctx: HttpContext, view: View): SelectQuery<any, any, any> {
    const query = this.#base(definition, ctx, view.columns);

    assertNarrowable(definition, query);

    return query;
  }

  /** The base query with the state's filters and search — on visible columns and filters only (checked before). */
  #filtered(
    definition: TableDefinition,
    ctx: HttpContext,
    state: TableState,
    view: View,
    used: View['columns'] = view.columns,
  ): SelectQuery<any, any, any> {
    const base = this.#base(definition, ctx, used);
    let query = base;
    const selected = selectedBy(query);

    for (const [name, value] of Object.entries(state.filters)) {
      const entry = definition.filters[name]!;

      if (entry.type === 'has') {
        // A bound value on the related table's column, and only ever one more AND on the base query: the filter narrows, never widens.
        // The column is qualified with the related table: an unqualified name the related table lacks would resolve to the outer row's.
        const column = CHECKED.get(definition)?.get(name);

        if (column === undefined)
          throw new Error(`Table "${definition.name}": the filter '${name}' was not checked against the schema.`);
        query = query.whereHas(entry.ref as never, ((related: any) => related.where(column, '=', value)) as never);
        continue;
      }

      if (selected.has(entry.ref)) {
        throw new Error(
          `Table "${definition.name}": the filter '${name}' reads ${entry.ref}, a value its query selects — a filter runs in the query's WHERE, which cannot see it. Or select from the query as a derived table, db.selectFrom(query.as('rows')), whose columns can be filtered by.`,
        );
      }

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
        throw new Error(
          `Table "${definition.name}": the column '${value[0]}' is a value its query selects — it can be shown and sorted by, not searched: the search runs in the query's WHERE, which cannot see it. Or select from the query as a derived table, db.selectFrom(query.as('rows')), whose columns can be searched.`,
        );
      }

      // Cast to text: a number column is searched as its digits (Postgres has no `lower(integer)`). `!` escapes, not a backslash:
      // a backslash is MySQL's own escape in text, so a one-character `escape` of it is no portable literal.
      const pattern = `%${state.search.toLowerCase().replace(/[!%_]/g, (c) => `!${c}`)}%`;
      const text = textType(driverOf(this.#db));

      query = query.where((eb) =>
        eb.or(searched.map(([, col]) => sql<boolean>`lower(cast(${sql.ref(col.ref)} as ${text})) like ${pattern} escape '!'`)),
      );
    }

    // Only when a filter or the search added a condition: without one, a cursor page or a file reads exactly the base query's rows.
    if (query !== base) assertNarrowable(definition, base);

    return query;
  }

  /** Each row's `can`: per row action, whether its policy allows it for that row — one projection per policy (`gate.withAbilities`). */
  async #abilities(actions: View['actions'], rows: readonly Row[]): Promise<Record<string, boolean>[]> {
    const can: Record<string, boolean>[] = rows.map(() => ({}));
    const byPolicy = new Map<PolicyClass, { abilities: Set<string>; names: [string, string][] }>();

    for (const [name, entry] of actions) {
      if (!entry.authorization) {
        for (const answer of can) answer[name] = true;
        continue;
      }

      const group = byPolicy.get(entry.authorization.policy) ?? { abilities: new Set(), names: [] };

      group.abilities.add(entry.authorization.ability);
      group.names.push([name, entry.authorization.ability]);
      byPolicy.set(entry.authorization.policy, group);
    }

    if (rows.length === 0) return can;
    for (const [policy, { abilities, names }] of byPolicy) {
      const answers = (await this.#gate().withAbilities(
        rows as never[],
        policy as PolicyClass<any>,
        [...abilities] as never,
      )) as unknown as { can: Record<string, boolean> }[];

      answers.forEach((answer, index) => {
        for (const [name, ability] of names) can[index]![name] = answer.can[ability] === true;
      });
    }

    return can;
  }

  /**
   * The endpoints `endpoints()` made for the table on this page. A table nobody attached to the page has none, and the page refuses
   * before it reads a row: a programming error, in every environment.
   */
  #attached(definition: TableDefinition, ctx: HttpContext): Partial<Record<TableEndpointKind, RouteDefinition>> {
    const found = ctx.route ? PAGES.get(ctx.route)?.get(definition) : undefined;

    if (found) return found;
    throw new Error(
      `Table "${definition.name}" is not attached to ${ctx.route ? `${ctx.route.methods.join('|')} ${ctx.route.path}` : "this request's route"} — hang it on the page that shows it: ` +
        `Route.get('…', Page).attach(${definition.name}Table.endpoints()). See docs/tables.md#the-controller-and-the-routes.`,
    );
  }

  /** The URLs of the table's endpoints for this page — of the routes attached to it, with the page's own parameters. */
  #endpoints(definition: TableDefinition, ctx: HttpContext, routes: Partial<Record<TableEndpointKind, RouteDefinition>>) {
    const { params, prefixed } = pageParams(ctx);
    // The endpoints lie under the page's own address: without the prefix where the page answered without one.
    const url = (kind: TableEndpointKind, param: string, name: string) =>
      fillPath(definition.name, prefixed ? routes[kind]!.path : withoutLocale(routes[kind]!.path), { ...params, [param]: name })
        .path;

    return {
      action: (name: string) => url('action', 'tableAction', name),
      bulk: (name: string) => url('bulk', 'tableBulk', name),
      export: (name: string, query: Readonly<Record<string, string>>) => {
        const search = new URLSearchParams(query).toString();

        return `${url('export', 'tableExport', name)}${search ? `?${search}` : ''}`;
      },
    };
  }
}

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

function twice(definition: TableDefinition, first: string, second: string): Error {
  return new Error(
    `Table "${definition.name}": its endpoints are attached to two pages with the same URLs (${first}, ${second}) — the router serves the first alone.`,
  );
}

/** The path of a registration: an endpoint's path without its `/_tables/<name>/…` tail. */
function prefixOf(definition: TableDefinition, route: RouteDefinition, kind: TableEndpointKind): string {
  return route.path.slice(0, route.path.length - endpointSuffix(definition, kind).length);
}

/** A path with its parameter names erased, their patterns kept — `/teams/:team` and `/teams/:id` are the same URLs, `/:id{[0-9]+}` and `/:slug{[a-z]+}` are not. */
function shapeOf(path: string): string {
  return path.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':');
}

/**
 * @internal — a route check for the router: two pages of one table under the same URLs stop the start. The router would serve
 * the first route of a path and never run the second's middleware, `authorize` or bindings.
 */
export function distinctRegistrations(): (route: RouteDefinition) => void {
  const seen = new Map<TableDefinition, Map<string, string>>();

  return (route) => {
    const entry = ENDPOINTS.get(route);

    if (!entry) return;
    const known = seen.get(entry.definition) ?? new Map<string, string>();

    seen.set(entry.definition, known);
    const key = `${entry.kind} ${shapeOf(prefixOf(entry.definition, route, entry.kind))}`;
    const first = known.get(key);

    if (first !== undefined) throw twice(entry.definition, first, route.path);
    known.set(key, route.path);
  };
}

/** The path every endpoint of `kind` ends with, after the registration's prefix. */
function endpointSuffix(definition: TableDefinition, kind: TableEndpointKind): string {
  const base = `/_tables/${definition.name}`;

  return kind === 'action'
    ? `${base}/actions/:tableAction`
    : kind === 'bulk'
      ? `${base}/bulk/:tableBulk`
      : `${base}/export/:tableExport`;
}

// --- helpers --------------------------------------------------------------------------------------------------------------

/** Control characters (C0, DEL, C1) and the ones that reorder or hide text (zero-width and tag characters, direction marks, embeddings, isolates, line and paragraph separators). */
const UNSAFE_IN_NAME =
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what it removes
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/** The most code points a file's name keeps, before its extension. */
const NAME_MAX = 100;

/**
 * A file name's stem the app gave, made harmless: no control or direction-changing character, no path separator, no dots or spaces
 * at the ends (no hidden file, no `..`), at most {@link NAME_MAX} code points. Empty when nothing is left.
 */
function cleanStem(stem: string): string {
  // Index loops, not `/^[. ]+|[. ]+$/g`: the unanchored `[. ]+$` restarts at every position of a run of dots or spaces that does
  // not reach the end, so a long run inside the stem (text the app took from a user) costs quadratic time.
  const trim = (text: string) => {
    let start = 0;
    let end = text.length;

    while (start < end && (text[start] === '.' || text[start] === ' ')) start++;
    while (end > start && (text[end - 1] === '.' || text[end - 1] === ' ')) end--;

    return text.slice(start, end);
  };
  const cleaned = trim(stem.toWellFormed().replace(UNSAFE_IN_NAME, '').replace(/[/\\]/g, '-'));
  // Stops after NAME_MAX code points instead of splitting the whole stem into an array first.
  let cut = '';
  let count = 0;

  for (const point of cleaned) {
    if (count++ === NAME_MAX) break;
    cut += point;
  }

  return trim(cut);
}

function forbidden(): HttpError {
  return new HttpError(403, 'This action is unauthorized.', {}, { key: 'marmeon.errors.unauthorized' });
}

/** The name the key has in a row: `users.id` → `id`. */
export function keyNameOf(definition: TableDefinition): string {
  return definition.key.slice(definition.key.lastIndexOf('.') + 1);
}

/**
 * The query with the columns `used` (the visible ones, by name) and the key selected — nothing else: a hidden column never reaches the SQL. A value the
 * base query selects itself (`withCount(…, { as })`) is in its rows already, under its name ({@link DataTables.#base} left out the hidden ones).
 */
function project(
  definition: TableDefinition,
  query: SelectQuery<any, any, any>,
  used: View['columns'],
): SelectQuery<any, any, Row> {
  const keyName = keyNameOf(definition);
  const keyCovered = used.some(
    ([alias, col]) => alias === keyName && (col.ref === definition.key || col.ref.endsWith(`.${keyName}`) || col.ref === keyName),
  );
  const selected = selectedBy(query);
  const columns = used.filter(([, col]) => !selected.has(col.ref));

  return query.select((eb) => [
    ...columns.map(([alias, col]) => eb.ref(col.ref).as(alias)),
    ...(keyCovered ? [] : [eb.ref(definition.key).as(keyName)]),
  ]);
}

function selectedBy(query: SelectQuery<any, any, any>): ReadonlySet<string> {
  return selectionsOf(query).selected;
}

/**
 * The columns a file holds: the ones its definition names, or all the request sees (the page's and the `exportOnly()` ones), in either
 * case only those the request may see — `seen` holds nothing else, so a named column that is hidden for the user is not in the file.
 */
function fileColumnsOf(entry: AnyExport, seen: View['columns']): View['columns'] {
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
      `Table "${definition.name}": its query has ${parts.join(' and ')}, and the table's filters, keys and pages would run before or instead of it: rows the query leaves out would show and could be acted on. Select from it as a derived table, db.selectFrom(query.as('rows')), and name the key and the columns 'rows.<column>'.`,
    );
  }
}

/** Only the visible columns and the key, by name — whatever else a row carries (a select of the base query) stays on the server. */
function pick(row: Row, view: View, keyName: string): Row {
  const out: Row = {};

  for (const [alias] of view.columns) out[alias] = row[alias];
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
async function checkState(definition: TableDefinition, state: TableState, view: View): Promise<void> {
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

/** The page's route must parse the table's state (its query schema): the browser gets the state from the page object. */
function assertQuerySchema(definition: TableDefinition, ctx: HttpContext): void {
  const query = (ctx as { query?: unknown }).query;
  const key = queryKeys(definition).perPage;

  if (query instanceof URLSearchParams || typeof query !== 'object' || query === null || !Object.hasOwn(query, key)) {
    throw new Error(
      `Table "${definition.name}": the page's route does not parse the table's query — give its request the table's schema: ` +
        `defineRequest({ query: ${definition.name}Table.query }) or r.query({ ...${definition.name}Table.query.entries, … }) (the table's constant in place of ${definition.name}Table).`,
    );
  }
}

/** The day after `YYYY-MM-DD`. */
function nextDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);

  date.setUTCDate(date.getUTCDate() + 1);

  return date.toISOString().slice(0, 10);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT8_MAX = 9223372036854775807n;

/**
 * A key from the browser, parsed by the table's key type — `undefined` when it is none: an integer key takes a safe integer (or its
 * digits), a `bigint` key digits within Postgres' `bigint`, a `uuid` key a UUID, a `string` key text up to 200 characters.
 */
export function parseKey(type: KeyType, value: unknown): string | number | undefined {
  const text =
    typeof value === 'number'
      ? Number.isSafeInteger(value)
        ? String(value)
        : undefined
      : typeof value === 'string'
        ? value
        : undefined;

  if (text === undefined || text.length === 0 || text.length > 200) return undefined;
  switch (type) {
    case 'integer': {
      if (!/^-?\d{1,16}$/.test(text)) return undefined;
      const number = Number(text);

      return Number.isSafeInteger(number) ? number : undefined;
    }

    case 'bigint':
      return /^-?\d{1,19}$/.test(text) && BigInt(text) <= INT8_MAX && BigInt(text) >= -INT8_MAX - 1n
        ? String(BigInt(text))
        : undefined;
    case 'uuid':
      return UUID.test(text) ? text.toLowerCase() : undefined;
    case 'string':
      return text;
  }
}

function bulkBody(max: number) {
  // "All matching" first: a form without JavaScript posts its checked keys along with `all=1` — all means all.
  return v.union([
    v.object({
      all: v.union([v.literal(true), v.literal('1'), v.literal('true')]),
      query: v.optional(v.record(v.pipe(v.string(), v.maxLength(200)), v.pipe(v.string(), v.maxLength(2048)))),
      input: v.optional(v.unknown()),
    }),
    v.object({
      keys: v.pipe(v.array(RowKey), v.minLength(1), v.maxLength(max, `At most ${max} rows at once.`)),
      input: v.optional(v.unknown()),
    }),
  ]);
}

async function parseBody<S extends v.GenericSchema>(schema: S, ctx: HttpContext): Promise<v.InferOutput<S>> {
  const input = await ctx.input();
  const result = v.safeParse(schema, input);

  if (!result.success) throw ValidationError.fromIssues(result.issues as never, {});

  return result.output;
}

/**
 * The handler's own answer (data, a redirect, a response) — or the counts: as JSON for an action (`x-marmeon-action`, what `useAction`
 * and `useTable` send) and an API client; for a form posted without JavaScript or a page visit, back to the page (303) — it shows the
 * table as it is now.
 */
function answer(ctx: HttpContext, result: unknown, counts: Omit<TableActionResult, 'data'>): unknown {
  if (isResponse(result) || isRedirectResult(result) || isJsonResult(result)) return result;
  // Its data would go out as a 200 with counts: a stale save reported as a success.
  if (isConflictResult(result))
    throw new TypeError(
      "A table action's handler returned conflict(…): a table's endpoint answers its counts, so a stale save would read as a success. Answer with data, or throw.",
    );
  const headers = ctx.request.headers;
  const wantsJson = headers.get(ACTION_HEADER) !== null || (expectsJson(ctx.request) && headers.get(PAGE_HEADER) === null);
  // Redirect or JSON depends on these request headers: a shared cache must not hand one variant to the other client.
  const vary = addVary(undefined, [...EXPECTS_JSON_VARY, ACTION_HEADER, PAGE_HEADER]);

  if (!wantsJson) return new RedirectResult().back('/').header('vary', vary.vary);
  const payload: TableActionResult = result === undefined ? counts : { ...counts, data: result };

  // About this user's rows: never cached, also when it is no action request (an API client, a test).
  ctx.cookies.markNeverStored();

  return json(payload, { headers: { 'cache-control': 'no-store', ...vary } }) satisfies JsonResult<TableActionResult>;
}

/**
 * The raw path parameters of the page a request is for, and whether its address carries the locale's prefix. A localized page
 * answered at its default locale's address without a prefix (`/members` for `/:locale/members`) has the locale in `ctx.params`, not in
 * its path: the prefix is there when the path's first segment is that locale.
 */
function pageParams(ctx: HttpContext): { params: Record<string, string>; prefixed: boolean } {
  const pathname = new URL(ctx.request.url).pathname;
  const pattern = ctx.route?.path ?? '/';
  const locale = ctx.route?.localized === true ? (ctx.params as Record<string, unknown> | undefined)?.locale : undefined;

  if (typeof locale !== 'string') return { params: rawParams(pattern, pathname), prefixed: true };
  let first: string | undefined;

  try {
    first = decodeURIComponent(pathname.split('/')[1] ?? '');
  } catch {
    first = undefined;
  }

  if (first === locale) return { params: rawParams(pattern, pathname), prefixed: true };

  return { params: { ...rawParams(withoutLocale(pattern), pathname), locale }, prefixed: false };
}

/** The raw path parameters of a request: its route's pattern laid over its path (`/teams/:team` + `/teams/7` → `{ team: '7' }`). */
function rawParams(pattern: string, pathname: string): Record<string, string> {
  const params: Record<string, string> = {};

  for (const [name, value] of Object.entries(matchParams(pattern, pathname) ?? {})) params[name] = decodeURIComponent(value);

  return params;
}
