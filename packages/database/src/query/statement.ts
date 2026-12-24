import {
  CompiledQuery,
  RawNode,
  SelectQueryNode,
  TableNode,
  type Kysely,
  type QueryResult,
  type RootOperationNode,
} from 'kysely';
import type { DeferredQueries } from '../driver.ts';
import type { SchemaMetadata } from '../metadata.ts';
import { UNWRITTEN } from '../placeholders.ts';
import { RelationsPlugin } from '../relations.ts';
import { metadataOf, SchemaResolver } from '../schema-resolver.ts';
import { OWN_DECODED } from '../sqlite.ts';

type Row = Record<string, unknown>;

/** A statement of our own as it is sent. */
export interface Written {
  sql: string;
  parameters: readonly unknown[];
  /**
   * What a row of the result becomes; runs once per row. It gets a column of {@link decoded} as the driver returns it (on SQLite
   * the stored value), the others converted as for every query (on SQLite by their declared type, and by the JSON guess where
   * they have none). It uses only what the writer captured, never the metadata itself.
   */
  readonly decode: (row: Row) => Row;
  /**
   * The output names whose values {@link decode} converts itself. Only SQLite's adapter reads it: it leaves these columns alone,
   * by declared type and by the JSON guess. SQLite reports a set operation's column with the first branch's declared type only,
   * which would round a wider value of another branch.
   */
  readonly decoded: ReadonlySet<string>;
  /**
   * Every table the statement names, without a schema: the secret mark of the query log goes by them. A table left out of a
   * select is not marked secret there.
   */
  tables: readonly string[];
  /** A select holds a fragment the app wrote, so the secret mark searches its text too; the text of a write is always searched. */
  appText: boolean;
  /**
   * A value was asked for by name, with `reveal()` or `equalsHash()`: the query log marks the statement secret, whatever the
   * schema knows of its tables.
   */
  askedSecret: boolean;
}

/**
 * Writes the text of a statement with what the connection knows about its schema. It runs again when the schema is replaced
 * before the statement got its connection, so it gives the same statement for the same schema and consumes nothing.
 *
 * The text it writes passes neither a Kysely compiler nor Marmeon's plugins, so the writer owns what they do for a query: the
 * check for secret columns and a select-all without them, soft deletes and the `updated_at` stamp, what `compiler-text.ts` refuses
 * and repairs (a line comment that a fragment leaves open, `--` out of two minus signs) and, on MySQL, the refusals of
 * `mysql-compiler.ts` and the rewrite of `…Z` times.
 */
export type Writer = (metadata: SchemaMetadata) => Written;

export type StatementKind = 'select' | 'write';

interface Statement {
  kind: StatementKind;
  write: Writer;
  signal: AbortSignal | undefined;
}

/** The statements written with a value that was asked for by name: by the object that is run and logged, never by its text. */
const askingForSecrets = new WeakSet<CompiledQuery>();

/** @internal — whether the statement was written with a value that was asked for by name. */
export const asksForSecrets = (query: CompiledQuery): boolean => askingForSecrets.has(query);

/** By the query object, never by its text: only what {@link prepare} made is written on the connection. */
const unwritten = new WeakMap<CompiledQuery, Statement>();
/** Texts written before their connection was there, each with the view of the schema it was written from. */
const early = new WeakMap<CompiledQuery, Statement & { view: SchemaMetadata['columns'] }>();
const decoders = new WeakMap<CompiledQuery, Written['decode']>();

/**
 * Sends a statement whose text `write` produces, on the connection `db` runs on. While the schema is known the text is
 * written at once, so statements that are not awaited keep their order; else it is written on the connection, after the
 * schema was loaded there.
 *
 * On a connection that another tool manages (`managed: false`), a schema change that is not awaited may still be ahead of the
 * statement in the queue, and the text then comes from the schema before it: await the change first.
 *
 * @internal
 */
export async function runStatement(
  db: Kysely<any>,
  kind: StatementKind,
  write: Writer,
  options?: { signal?: AbortSignal },
): Promise<QueryResult<Row>> {
  return db.executeQuery<Row>(prepare(db, kind, write, options?.signal), options);
}

/**
 * {@link runStatement} for a select that is read in chunks. The text is written when the first chunk is read; Postgres has no
 * streams, so that first read fails there.
 *
 * @internal
 */
export async function* streamStatement(
  db: Kysely<any>,
  write: Writer,
  chunkSize: number,
  options?: { signal?: AbortSignal },
): AsyncIterableIterator<QueryResult<Row>> {
  yield* db.getExecutor().stream<Row>(prepare(db, 'select', write, options?.signal), chunkSize, options);
}

/**
 * The hooks of a connection, extended to write and decode the statements of {@link runStatement}; every other query goes to
 * `resolver` and `results` as before.
 *
 * @internal
 */
export function withStatements(
  resolver: DeferredQueries & { readonly metadata: SchemaMetadata },
  results: { convert(query: CompiledQuery, result: QueryResult<unknown>): void },
): { deferred: DeferredQueries; results: { convert(query: CompiledQuery, result: QueryResult<unknown>): void } } {
  return {
    deferred: {
      // While the view tells whether a text holds, a text written early is checked here, once: it leaves `early`, so that the
      // pass inside the query log runs what the log names. One written again is written without waiting, so statements that are
      // not awaited keep their order. Another view since: a migration published its schema, or the catalog was read again.
      // It tells while the schema is fresh, and on a managed connection that is ready: nothing invalidates its schema there,
      // and every one that is published or loaded is a new view.
      anew: (query) => {
        const { fresh, managed, ready } = resolver.metadata;
        const statement = fresh || (managed && ready) ? early.get(query) : undefined;

        if (!statement) return undefined;
        early.delete(query);
        if (statement.view === resolver.metadata.columns) return undefined;

        return written(query, statement.kind, statement.write(resolver.metadata));
      },
      // Still in `early`: the view alone does not say the text holds. A change of the catalog, or a schema that was forgotten,
      // leaves it in place until the next load, which `resolve` waits for.
      deferred: (query) => unwritten.has(query) || early.has(query) || resolver.deferred(query),
      resolve: (query) => {
        const statement = unwritten.get(query) ?? early.get(query);

        if (!statement) return resolver.resolve(query);
        // Kysely rejects an aborted query at once, while this one still waits for the schema: it must not be sent then.
        statement.signal?.throwIfAborted();

        return written(query, statement.kind, statement.write(resolver.metadata));
      },
    },
    results: {
      convert: (query, result) => {
        const decode = decoders.get(query);

        if (!decode) return results.convert(query, result);
        const rows = result.rows as Row[];

        for (let index = 0; index < rows.length; index++) rows[index] = decode(rows[index]!);
      },
    },
  };
}

/**
 * What the handle knows about its schema. Throws for a handle no statement of our own runs on.
 *
 * @internal
 */
export function usableMetadata(db: Pick<Kysely<any>, 'getExecutor'>): SchemaMetadata {
  const metadata = metadataOf(db);

  if (!metadata)
    throw new TypeError(
      "This database handle has no Marmeon plugins (infrastructure(), withoutPlugins() or a Kysely of your own), which read the schema, so `@marmeon/database/query` sends nothing on it. Use the app's connection (connections.get() or Database).",
    );
  // SECURITY: no plugin sees a text that is written here, so one that guards or scopes the handle would be skipped without a word.
  // Marmeon's own two are let through only because the writer does their work: see `Writer`.
  if (!db.getExecutor().plugins.every((plugin) => plugin instanceof SchemaResolver || plugin instanceof RelationsPlugin))
    throw new TypeError(
      "This database handle carries a plugin that would not be applied (withSchema(), withPlugin(), the db of a schema.data() step), so `@marmeon/database/query` sends nothing on it. Use the app's connection (connections.get(), its transaction handle or Database); in a schema.data() step, write the query with the step's db through Kysely instead.",
    );

  return metadata;
}

/** A new query for every run, so each has its own query id: the driver tells the statements of a transaction apart by it. */
function prepare(db: Kysely<any>, kind: StatementKind, write: Writer, signal: AbortSignal | undefined): CompiledQuery<Row> {
  const metadata = usableMetadata(db);
  const blank = CompiledQuery.raw(UNWRITTEN);
  const statement = { kind, write, signal };

  if (metadata.fresh) return writtenNow(metadata, blank, statement);
  const query = Object.freeze({ ...blank, query: standIn(kind, [], false) }) as CompiledQuery<Row>;

  unwritten.set(query, statement);

  return query;
}

/** The text written outside the connection, remembered with its view of the schema. */
function writtenNow(metadata: SchemaMetadata, query: CompiledQuery, statement: Statement): CompiledQuery<Row> {
  const view = metadata.columns;
  const compiled = written(query, statement.kind, statement.write(metadata));

  early.set(compiled, { ...statement, view });

  return compiled;
}

function written(query: CompiledQuery, kind: StatementKind, statement: Written): CompiledQuery<Row> {
  const parameters = [...statement.parameters];
  const compiled = Object.freeze({
    ...query,
    query: standIn(kind, statement.tables, statement.appText),
    sql: statement.sql,
    parameters,
  }) as CompiledQuery<Row>;

  if (statement.askedSecret) askingForSecrets.add(compiled);
  OWN_DECODED.set(parameters, new Set(statement.decoded));
  decoders.set(compiled, (row) => statement.decode(row));

  return compiled;
}

/**
 * The node the driver and the query log read instead of a tree of the statement: its kind and its tables. A write is a raw
 * node, so its text is always searched for the secret mark; a select gets a raw part only for text of the app. SQLite
 * streams a select node only.
 */
function standIn(kind: StatementKind, tables: readonly string[], appText: boolean): RootOperationNode {
  const nodes = tables.map((table) => TableNode.create(table));

  // Anything but a select is taken as a write, whose text is searched.
  if (kind !== 'select') return RawNode.create(Array<string>(nodes.length + 1).fill(''), nodes);

  return SelectQueryNode.createFrom(appText ? [...nodes, RawNode.createWithSql('')] : nodes);
}
