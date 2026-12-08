import { ok, type Application, type Resolver, type Result } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import { Connections, SchemaRequirements } from '@marmeon/database';
import { declareDerivedSchema, type DerivedSchemaEntry } from '@marmeon/database/internal';
import type {
  DriverPage,
  DriverQuery,
  SearchDriver,
  SearchDriverFactory,
  SearchFailure,
  SearchKey,
  SearchProblem,
  StoredDocument,
} from '../../driver.ts';
import { DocumentsTooLongError, SearchSetupError } from '../../errors.ts';
import type { IndexInfo } from '../../registry.ts';
import { searchOptions } from '../../config.ts';
import { configFor } from '../../languages.ts';
import { hasCode, keyId } from '../../search.ts';
import {
  checkConfigurations,
  missingConfigurations,
  missingConfigurationsMessage,
  pgsqlSchemaGaps,
  queryPgsql,
} from './pgsql.ts';
import { querySqlite, sqliteSchemaGaps } from './sqlite.ts';
import {
  deleteDocuments,
  deleteUnchanged,
  documentsAfter,
  DOCUMENTS_COLUMNS,
  DOCUMENTS_TABLE,
  flushDocuments,
  TEXT_COLUMNS,
  UNIQUE_INDEX,
  upsertDocuments,
  type StoredRevision,
} from './statements.ts';

/**
 * What the stub migration makes with raw SQL: the FTS5 table on SQLite (its shadow tables with it) and the `vector` column on
 * Postgres. `migrate` does not name them; `db:query` and the database MCP still withhold them.
 */
const DERIVED_SCHEMA: DerivedSchemaEntry = { tables: ['search_documents_fts'], columns: { search_documents: ['vector'] } };

/** The commands that copy the migration of the package into the app and run it. */
const MIGRATE = 'marmeon publish @marmeon/search && marmeon migrate';
/** What a schema object that is missing or wrong once the migration ran needs. */
const RESTORE =
  'The migration of @marmeon/search creates it, so it was changed or dropped after that migration ran: create it again in a migration of your app, with the statement of that migration.';

/** One gap of the schema as a finding of `marmeon check`. */
function schemaProblem(gap: {
  readonly name: string;
  readonly problem: 'missing' | 'not-fts5' | 'other-type' | 'other-definition';
}): SearchProblem {
  const { name, problem } = gap;

  if (name === 'search_documents' || name === 'search_rebuilds')
    return { message: `The default database has no table ${name}, which SEARCH_DRIVER=database needs.`, fix: MIGRATE };
  if (name === UNIQUE_INDEX) {
    return problem === 'missing'
      ? { message: `The table search_documents has no unique index ${name}, so every write of a document fails. ${RESTORE}` }
      : {
          message: `The index ${name} is not the unique index on (index_name, key) the search migration makes, or a build of it failed and left it invalid. ${RESTORE}`,
        };
  }

  if (problem === 'not-fts5') return { message: `The table ${name} is no FTS5 table. ${RESTORE}` };
  if (problem === 'other-type') return { message: `The column ${name} is no tsvector. ${RESTORE}` };
  if (problem === 'other-definition')
    return {
      message: `The index ${name} is not the GIN index the search migration makes, or a build of it failed and left it invalid. ${RESTORE}`,
    };
  if (name === 'search_documents.vector')
    return { message: `The table search_documents has no column vector (tsvector). ${RESTORE}` };
  if (name.endsWith('_index'))
    return { message: `The table search_documents has no GIN index ${name}, so a search reads every row. ${RESTORE}` };
  if (name === 'search_documents_fts')
    return { message: `The default database has no FTS5 table search_documents_fts, which every search reads. ${RESTORE}` };

  return { message: `The default database has no trigger ${name}, which keeps search_documents_fts current. ${RESTORE}` };
}

function setup(message: string): SearchSetupError {
  return new SearchSetupError(withCode('Q9', message));
}

/** Documents per statement and savepoint on Postgres. */
const PGSQL_CHUNK = 100;

/** @internal Whether an error, or one it was caused by, is SQLSTATE 54000 (program limit exceeded): a `tsvector` over its limit. */
export function overLimit(error: unknown): boolean {
  return hasCode(error, '54000');
}

/**
 * The `database` driver: every index in the table `search_documents` of the default connection, written in the caller's transaction.
 * SQLite searches with FTS5; Postgres with `tsvector`s written by the configuration of each document's locale. A rebuild knows it by
 * its class and sweeps it: it removes the documents whose rows are gone.
 * @internal
 */
export class DatabaseSearchDriver implements SearchDriver {
  readonly writes = 'transaction';
  readonly #connections: Connections;
  readonly #container: Resolver;
  /** The language map of the app, read at the first use on Postgres. */
  #languages: ReadonlyMap<string, string> | undefined;
  /** Whether the database has every configuration of the map: checked once, at the first write or search on Postgres. */
  #checked = false;

  constructor(connections: Connections, container: Resolver) {
    this.#connections = connections;
    this.#container = container;
  }

  /** The default connection: inside a transaction of the caller, its statements join it. */
  get #db() {
    return this.#connections.get('default');
  }

  get #postgres(): boolean {
    return (this.#connections.options('default').driver as string) === 'pgsql';
  }

  /** The language map, after the database confirmed it has each of its configurations (Q9 with the missing names otherwise). */
  async #map(): Promise<ReadonlyMap<string, string>> {
    this.#languages ??= searchOptions(this.#container).languages;
    if (!this.#checked) {
      await checkConfigurations(this.#db, this.#languages);
      this.#checked = true;
    }

    return this.#languages;
  }

  /**
   * On Postgres each statement runs in a savepoint: a document whose `tsvector` would pass the limit of Postgres (SQLSTATE 54000)
   * fails only itself. Every other document is written, the old documents of the keys that failed are removed, and then a
   * `DocumentsTooLongError` names them. The 200 000 characters a document keeps cannot rule that out, since the limit counts bytes
   * and positions of the words.
   */
  async upsert(index: IndexInfo, documents: readonly StoredDocument[]): Promise<void> {
    if (!this.#postgres) return upsertDocuments(this.#db, index, documents);
    const map = await this.#map();
    const configuration = (locale: string | null) => configFor(locale, map);
    const write = (list: readonly StoredDocument[]) =>
      this.#connections.transaction(() => upsertDocuments(this.#db, index, list, configuration));
    const tooLong: SearchKey[] = [];
    let cause: unknown;

    for (let at = 0; at < documents.length; at += PGSQL_CHUNK) {
      const chunk = documents.slice(at, at + PGSQL_CHUNK);

      try {
        await write(chunk);
      } catch (error) {
        if (!overLimit(error)) throw error;
        // One document at a time, to find the ones over the limit.
        for (const document of chunk) {
          try {
            await write([document]);
          } catch (single) {
            if (!overLimit(single)) throw single;
            cause ??= single;
            tooLong.push(document.key);
          }
        }
      }
    }

    if (tooLong.length === 0) return;
    // A row whose document cannot be written must not stay searchable with its old one.
    await deleteDocuments(this.#db, index, tooLong);
    throw new DocumentsTooLongError(index.name, [...new Map(tooLong.map((key) => [keyId(key), key])).values()], cause);
  }

  async delete(index: IndexInfo, keys: readonly SearchKey[]): Promise<void> {
    await deleteDocuments(this.#db, index, keys);
  }

  /** Never an `err`: an error of the app's own database throws like any other query of the app (`unavailable` is for external services). */
  async query(request: DriverQuery): Promise<Result<DriverPage, SearchFailure>> {
    if (!this.#postgres) return ok(await querySqlite(this.#db, request));

    return ok(await queryPgsql(this.#db, request, await this.#map()));
  }

  async flush(index: IndexInfo): Promise<void> {
    await flushDocuments(this.#db, index);
  }

  /** @internal The next documents of an index after the row id `after`, for the sweep of a rebuild. */
  documentsAfter(index: IndexInfo, after: number, limit: number): Promise<StoredRevision[]> {
    return documentsAfter(this.#db, index, after, limit);
  }

  /** @internal Removes these documents unless the app wrote them again since the sweep read them; returns how many it removed. */
  deleteUnchanged(index: IndexInfo, documents: readonly StoredRevision[]): Promise<number> {
    return deleteUnchanged(this.#db, index, documents);
  }

  /**
   * What `marmeon check` reports: a table, the FTS5 table and its triggers (SQLite), the column `vector`, a GIN index or a text search
   * configuration of the language map (Postgres) that the default database lacks, read from its catalog. The same for every index.
   */
  async inspect(): Promise<readonly SearchProblem[]> {
    const gaps = this.#postgres ? await pgsqlSchemaGaps(this.#db) : await sqliteSchemaGaps(this.#db);
    const tables = gaps.filter((gap) => gap.name === 'search_documents' || gap.name === 'search_rebuilds');
    // Without its table nothing that hangs on search_documents can exist, and the migration that makes the table makes the rest.
    const problems: SearchProblem[] =
      tables.length === 2
        ? [
            {
              message:
                'The default database has neither search_documents nor search_rebuilds: the migration of @marmeon/search has not run.',
              fix: MIGRATE,
            },
          ]
        : (tables.some((gap) => gap.name === 'search_documents') ? tables : gaps).map(schemaProblem);

    if (this.#postgres) {
      this.#languages ??= searchOptions(this.#container).languages;
      const missing = await missingConfigurations(this.#db, this.#languages);

      if (missing.length > 0) problems.push({ message: missingConfigurationsMessage(missing) });
    }

    return problems;
  }

  /**
   * Refuses a database the driver has no SQL for, keeps the language map on Postgres, and makes `/up/ready` red until the table has
   * every column it uses. Connects to nothing: the configurations are checked at the first use.
   */
  async boot(app: Application): Promise<void> {
    const driver = this.#connections.options('default').driver as string;

    if (driver === 'mysql') {
      throw setup('SEARCH_DRIVER=database does not run on MySQL, and the default database connection is a MySQL one.');
    }

    if (driver !== 'sqlite' && driver !== 'pgsql')
      throw setup(
        `SEARCH_DRIVER=database has no SQL for the database driver ${JSON.stringify(driver)}. Use SQLite or Postgres, or select another driver.`,
      );
    if (driver === 'pgsql') this.#languages = searchOptions(app.container).languages;
    app.container
      .make(SchemaRequirements)
      .require({ connection: 'default', table: DOCUMENTS_TABLE, columns: DOCUMENTS_COLUMNS, secrets: TEXT_COLUMNS });
  }
}

/** The `database` driver: the index lives in a table of the app's database. See `docs/full-text-search.md#the-database-driver`. */
export const databaseDriver: SearchDriverFactory = ({ container }) =>
  new DatabaseSearchDriver(container.make(Connections), container);

/**
 * Tells the migrator which schema objects the search table derives; called at every start, whatever the driver. It also reads the
 * app's search options, so a second `defineSearch()` stops every start, not only one on Postgres.
 */
export function declareSearchSchema(app: Application): void {
  declareDerivedSchema(app, '@marmeon/search', DERIVED_SCHEMA);
  searchOptions(app.container);
}
