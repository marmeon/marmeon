import { afterCommit, err, inTransaction, ok, type Resolver, type Result } from '@marmeon/core';
import { addAfterCommitOf, messageOf, withCode } from '@marmeon/core/internal';
import { Connections, Database, sql, type PageMeta, type Paginated } from '@marmeon/database';
import type { DriverQuery, SearchDriver, SearchFailure, SearchKey, StoredDocument } from './driver.ts';
import { DocumentsTooLongError, SearchSetupError } from './errors.ts';
import { keyId } from './key.ts';
import { MAX_WRITES, reconcile } from './reconcile.ts';
import { WEIGHTS, type IndexInfo, type SearchIndexes } from './registry.ts';
import type { FiltersOf, IndexRowOf, KeyOf, SearchIndex, SearchIndexClass } from './search-index.ts';
import { normalizedText, searchText, tokens, type ExcerptSegment, type FilterScalar } from './terms.ts';

/** The most keys one batch reads, writes or queues. */
export const BATCH_SIZE = 500;
/** The most hits a search reaches: `page * perPage` may not pass it, and `total` is capped at it. */
export const MAX_REACHABLE_HITS = 1000;
/** The page size of a search that names none. */
export const DEFAULT_PER_PAGE = 20;
/** The largest page size. */
export const MAX_PER_PAGE = 100;
/** The most characters of field text one document keeps; the rest is cut in the order of the weights. */
export const MAX_DOCUMENT_LENGTH = 200_000;
/** The most characters of a string filter value. */
export const MAX_FILTER_VALUE_LENGTH = 255;
/** The most characters of a string key. */
export const MAX_KEY_LENGTH = 253;
/** The most characters of a locale in its canonical form. */
export const MAX_LOCALE_LENGTH = 35;

const REQUEST_OPTIONS: readonly string[] = ['in', 'term', 'filters', 'locale', 'prefix', 'excerpts', 'page', 'perPage'];
const FAILURE_KINDS: readonly unknown[] = ['unavailable', 'missing-index'];
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

/**
 * One search: the index or indexes to look in, the words the user typed, the filters that decide what this user may see, the locale
 * and the page. `filters` takes only names every index declares. See `docs/full-text-search.md#searching`.
 */
export interface SearchRequest<I extends SearchIndexClass> {
  readonly in: I | readonly I[];
  readonly term: string;
  readonly filters?: FiltersOf<I> | undefined;
  /** Narrows to documents of this locale and to documents without one. */
  readonly locale?: string | undefined;
  /** Whether the last word matches as the start of a word (search as you type). Default `false`. */
  readonly prefix?: boolean | undefined;
  /** Whether each hit carries an excerpt of its text with the matches marked. Default `false`. */
  readonly excerpts?: boolean | undefined;
  /** The page, from 1. Default 1. */
  readonly page?: number | undefined;
  /** Hits per page, 1 to 100. Default 20. `page * perPage` is at most 1000. */
  readonly perPage?: number | undefined;
}

/**
 * One hit of a search over the indexes `I`, a union by index: its name, the key of its row, its score (higher is better) and, when
 * asked for, the excerpt as segments of plain text, never HTML.
 */
export type SearchHit<I extends SearchIndexClass> = I extends SearchIndexClass
  ? { readonly index: I['index']; readonly key: KeyOf<I>; readonly score: number; readonly excerpt?: readonly ExcerptSegment[] }
  : never;

/** What `Search.index()` takes for the index `I`: one row or key, or a list of only rows or only keys. */
export type IndexInput<I extends SearchIndexClass> = IndexRowOf<I> | KeyOf<I> | readonly IndexRowOf<I>[] | readonly KeyOf<I>[];

/** The payload of the job `marmeon.search.sync`: the index by name and the keys of the rows to bring over. */
export interface SyncPayload {
  index: string;
  keys: SearchKey[];
}

function setup(message: string): SearchSetupError {
  return new SearchSetupError(withCode('Q9', message));
}

/** A class's name for a message. */
function nameOf(Index: SearchIndexClass): string {
  const { name } = Index as { readonly name?: unknown };

  return typeof name === 'string' && name !== '' ? name : '(unnamed class)';
}

/** What a value is, for a message: never its content beyond a short string. */
function shown(value: unknown): string {
  if (typeof value === 'string') return value.length <= 80 ? JSON.stringify(value) : `${JSON.stringify(value.slice(0, 80))}…`;
  if (typeof value === 'number' || typeof value === 'boolean' || value === undefined || value === null) return String(value);
  if (Array.isArray(value)) return 'an array';

  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether a driver can store the string: well-formed Unicode (no lone surrogate) without NUL, which Postgres cannot keep. */
const storable = (text: string): boolean => text.isWellFormed() && !text.includes('\u0000');

export { keyId } from './key.ts';

/** Checks one key: a string of 1 to 253 characters or a safe integer. */
export function checkKey(value: unknown, where: string): SearchKey {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && value.length >= 1 && value.length <= MAX_KEY_LENGTH && storable(value)) return value;
  throw new TypeError(
    `${where} is ${shown(value)}, but a search key is a string of 1 to ${MAX_KEY_LENGTH} characters (well-formed, without NUL) or a safe integer.`,
  );
}

/**
 * A locale in its canonical form (`pt-br` → `pt-BR`); a tag that is no language tag, or whose canonical form is longer than 35
 * characters (the width of the stored locale), is a `TypeError`.
 */
export function canonicalLocale(value: unknown, where: string): string {
  if (typeof value === 'string' && LOCALE.test(value)) {
    try {
      const [canonical] = Intl.getCanonicalLocales(value);

      if (canonical !== undefined && canonical.length <= MAX_LOCALE_LENGTH) return canonical;
    } catch {
      // falls through to the refusal below
    }
  }

  throw new TypeError(
    `${where} is ${shown(value)}, but a locale is a language tag such as "en" or "pt-BR", at most ${MAX_LOCALE_LENGTH} characters in its canonical form.`,
  );
}

/** Checks one filter value: a string of at most 255 characters, a finite number or a boolean. */
function checkFilterScalar(value: unknown, where: string): FilterScalar {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length <= MAX_FILTER_VALUE_LENGTH && storable(value)) return value;
  throw new TypeError(
    `${where} is ${shown(value)}, but a filter value is a string of at most ${MAX_FILTER_VALUE_LENGTH} characters (well-formed, without NUL), a finite number or a boolean.`,
  );
}

/** The first `max` code points of `text`, and how many code points that is. */
function cutText(text: string, max: number): { readonly text: string; readonly length: number } {
  let end = 0;
  let count = 0;

  for (const char of text) {
    if (count === max) return { text: text.slice(0, end), length: count };
    end += char.length;
    count += 1;
  }

  return { text, length: count };
}

/**
 * Checks what `toDocument()` returned and turns it into what a driver stores: only declared fields and filters, texts in the form
 * of a search term (`normalizedText()`), cut to 200 000 characters in all in the order of the weights, the locale canonical.
 */
export function storedDocument(info: IndexInfo, label: string, key: SearchKey, document: unknown): StoredDocument {
  const where = `${label}.toDocument() for the key ${keyId(key)}`;

  if (!isRecord(document)) throw new TypeError(`${where} returned ${shown(document)}, but a document is an object with fields.`);
  for (const name of Object.keys(document)) {
    if (name !== 'locale' && name !== 'fields' && name !== 'filters')
      throw new TypeError(`${where} returned the property ${shown(name)}; a document has only locale, fields and filters.`);
  }

  const locale =
    document['locale'] === undefined || document['locale'] === null
      ? null
      : canonicalLocale(document['locale'], `${where}: locale`);

  const fields = document['fields'];

  if (!isRecord(fields))
    throw new TypeError(`${where} returned fields = ${shown(fields)}, but fields are an object of texts by field name.`);
  const declared = new Map(info.fields.map((field) => [field.name, field.weight]));

  for (const [name, value] of Object.entries(fields)) {
    if (!declared.has(name))
      throw new TypeError(`${where} returned the field ${shown(name)}, which ${label} does not declare in static fields.`);
    if (value !== undefined && value !== null && typeof value !== 'string')
      throw new TypeError(`${where} returned ${shown(value)} for the field "${name}", but a field holds a string or null.`);
  }

  const texts: Record<string, string> = {};
  let budget = MAX_DOCUMENT_LENGTH;

  for (const weight of WEIGHTS) {
    for (const field of info.fields) {
      if (field.weight !== weight) continue;
      const value = fields[field.name];

      if (typeof value !== 'string') continue;
      const cut = cutText(normalizedText(value, budget), budget);

      budget -= cut.length;
      if (cut.text !== '') texts[field.name] = cut.text;
    }
  }

  const given = document['filters'];
  const filters: Record<string, FilterScalar> = {};

  if (given !== undefined) {
    if (!isRecord(given))
      throw new TypeError(`${where} returned filters = ${shown(given)}, but filters are an object of values by filter name.`);
    for (const [name, value] of Object.entries(given)) {
      if (!info.filters.includes(name))
        throw new TypeError(`${where} returned the filter ${shown(name)}, which ${label} does not declare in static filters.`);
      // Left out (undefined): the document carries no value and matches no filter on it.
      if (value === undefined) continue;
      filters[name] = checkFilterScalar(value, `${where}: the filter "${name}"`);
    }
  }

  return { key, locale, fields: texts, filters };
}

/** What a read found: documents to store, keys to remove, and with `tolerant` the keys whose rows broke a check. */
export interface ReadResult {
  readonly documents: StoredDocument[];
  readonly removed: SearchKey[];
  readonly failed: readonly { readonly key: SearchKey; readonly error: unknown }[];
}

/**
 * The documents of the given keys, read through the index's `source()`: a key whose row is gone, or whose row `includes()` refuses,
 * is to be removed; every other becomes a checked document. The index class is built by the container for each read.
 */
export class IndexReader {
  readonly #indexes: SearchIndexes;
  readonly #container: Resolver;

  constructor(indexes: SearchIndexes, container: Resolver) {
    this.#indexes = indexes;
    this.#container = container;
  }

  /**
   * Reads the keys. A key whose row breaks a check throws, before anything is written — unless `tolerant` (the queued job, which no
   * caller watches): then its old document is removed rather than kept, and the key is reported in `failed`. With `lock`, each key is
   * locked and read by its own `select … where key = ? for update nowait` through `source()`, in the order of `keys`, and the rows are
   * those statements' answers: a locking read returns the newest committed version of the rows it locks, and the locks last until the
   * transaction ends. A key that is held fails the call with the database's error at once instead of waiting. Under REPEATABLE READ, a
   * key without a row is gap-locked, so no one inserts it before the transaction ends. A subquery or relation in the select list is
   * not locked and is read from the snapshot of the transaction.
   */
  async read(
    Index: SearchIndexClass,
    keys: readonly SearchKey[],
    options: { readonly tolerant?: boolean; readonly lock?: boolean } = {},
  ): Promise<ReadResult> {
    const info = this.#indexes.info(Index);
    const label = nameOf(Index);
    const index = this.#container.make(Index) as SearchIndex<object>;
    const { source, toDocument, includes } = index as unknown as Record<'source' | 'toDocument' | 'includes', unknown>;

    if (typeof source !== 'function' || typeof toDocument !== 'function')
      throw setup(`${label} has no method source() or toDocument() on the instance the container built.`);
    // Read from the instance, not the class: an instance property that is no function would otherwise read as "every row belongs".
    if (includes !== undefined && typeof includes !== 'function')
      throw setup(
        `${label} has an includes that is no method on the instance the container built: define includes(row) as a method, or leave it out.`,
      );

    const query = source.call(index, this.#container.make(Database)) as { where?: unknown } | null | undefined;

    if (typeof query?.where !== 'function')
      throw new TypeError(`${label}.source() returned ${shown(query)}, but source() returns a select of the query chain.`);
    let rows: unknown[];

    if (options.lock === true) {
      type Locked = { noWait?: unknown; execute(): Promise<unknown[]> };
      type Lockable = { where(column: string, operator: '=', value: SearchKey): Lockable; forUpdate?: unknown };
      rows = [];
      // One statement per key, by equality on the key column: a statement over a list can scan the table and lock rows of no batch. The
      // rows come from these statements: a locking read returns the newest committed version of each row it locks, where a plain read
      // after them could still return an older one.
      for (const key of keys) {
        const one = (source.call(index, this.#container.make(Database)) as Lockable).where(info.key, '=', key);
        // A select that cannot lock would read a row that a write is changing, and the write that follows would overwrite a newer document.
        const update =
          typeof one.forUpdate === 'function'
            ? ((one as unknown as { forUpdate(): Locked }).forUpdate() as Locked | undefined)
            : undefined;

        if (typeof update?.noWait !== 'function') {
          throw new TypeError(
            `${label}.source() returns a select that cannot lock its rows (forUpdate() or noWait() is missing), which a rebuild on MySQL needs: return a select of the query chain from the Database it receives, and do not add forUpdate() or noWait() yourself, the rebuild adds them.`,
          );
        }

        rows.push(...(await (update as unknown as { noWait(): Locked }).noWait().execute()));
      }
    } else {
      rows = (await (
        query as { where(column: string, operator: 'in', values: readonly SearchKey[]): { execute(): Promise<unknown[]> } }
      )
        .where(info.key, 'in', keys)
        .execute()) as unknown[];
    }

    const asked = new Set(keys.map(keyId));
    const mismatched = new Set<string>();
    const byKey = new Map<string, Record<string, unknown>>();
    const documents: StoredDocument[] = [];
    const removed: SearchKey[] = [];
    const failed: { readonly key: SearchKey; readonly error: unknown }[] = [];

    for (const row of rows) {
      if (!isRecord(row)) throw new TypeError(`${label}.source() returned a row that is ${shown(row)}, not an object.`);
      const key = checkKey(row[info.key], `The column "${info.key}" of a row of ${label}.source()`);
      const id = keyId(key);

      if (asked.has(id)) {
        if (!byKey.has(id)) byKey.set(id, row);
        continue;
      }

      // The database matched a key in another spelling ("42" or "042" to 42, "About" to "about" under a case-insensitive collation):
      // indexing or removing that key would leave the document of this row as it was.
      const error = new TypeError(
        `${label}.source() returned the row with the key ${id} for none of the keys asked for: the database matched a key of another type or spelling. Pass keys exactly as the column "${info.key}" holds them.`,
      );

      if (!options.tolerant) throw error;
      // Fail closed: the row the database matched loses its document too, rather than keep an old one.
      if (!mismatched.has(id)) {
        mismatched.add(id);
        removed.push(key);
        failed.push({ key, error });
      }
    }

    for (const key of keys) {
      const row = byKey.get(keyId(key));

      try {
        // Only `true` keeps a row: a forgotten return (undefined) or a truthy value never puts a row into the index by accident.
        if (row === undefined || (typeof includes === 'function' && includes.call(index, row) !== true)) removed.push(key);
        else documents.push(storedDocument(info, label, key, toDocument.call(index, row)));
      } catch (error) {
        if (!options.tolerant) throw error;
        // A row whose document cannot be built must not stay searchable with its old one.
        removed.push(key);
        failed.push({ key, error });
      }
    }

    return { documents, removed, failed };
  }
}

/** Writes what a read found: the removals first, so a failing upsert never keeps a row searchable that no longer belongs. */
export async function write(
  driver: SearchDriver,
  info: IndexInfo,
  found: { readonly documents: readonly StoredDocument[]; readonly removed: readonly SearchKey[] },
): Promise<void> {
  if (found.removed.length > 0) await driver.delete(info, found.removed);
  if (found.documents.length > 0) await driver.upsert(info, found.documents);
}

/** @internal The class of search's advisory locks on Postgres ("SRCH" in ASCII), the first `int4` of the two-key form. */
export const LOCK_CLASS = 0x53524348;
/** @internal How many lock slots the documents of one index share: the most advisory locks one transaction of search holds per index. */
export const LOCK_SLOTS = 128;

/** @internal Whether an error, or one it was caused by, has this SQLSTATE. */
export function hasCode(error: unknown, code: string): boolean {
  for (
    let current = error, depth = 0;
    typeof current === 'object' && current !== null && depth < 5;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    if ((current as { code?: unknown }).code === code) return true;
  }

  return false;
}

/** What earlier batches of a call left behind, for the message of the error that ends it: the keys that failed a check and the documents too long. */
function earlierText(failed: readonly { readonly key: SearchKey }[], tooLong: readonly SearchKey[], cleared = true): string {
  const parts: string[] = [];

  if (failed.length > 0)
    parts.push(
      `${failed.length === 1 ? 'the key' : 'the keys'} ${failed.map((entry) => JSON.stringify(entry.key)).join(', ')} failed a check${cleared ? ` and ${failed.length === 1 ? 'has' : 'have'} no document` : ''}`,
    );
  if (tooLong.length > 0)
    parts.push(
      `the documents of ${tooLong.length === 1 ? 'the key' : 'the keys'} ${tooLong.map((key) => JSON.stringify(key)).join(', ')} are too long for Postgres and ${tooLong.length === 1 ? 'was' : 'were'} removed`,
    );

  return parts.length === 0 ? '' : `Also: ${parts.join('; ')}. `;
}

/**
 * @internal Whether the current transaction reads from a snapshot older than its statements: on Postgres, inside a transaction at
 * REPEATABLE READ or SERIALIZABLE. There a read after the slot locks can miss a row that another transaction committed after the
 * transaction's first statement, whatever shape `source()` has, so search writes after the commit instead. `read uncommitted` behaves as
 * READ COMMITTED on Postgres; a level this does not know counts as raised. Outside a transaction, and on the other drivers, nothing is asked.
 */
export async function readsSnapshot(connections: Connections): Promise<boolean> {
  if (lockStyle(connections) !== 'slots' || !connections.inTransaction()) return false;
  const { rows } = await sql<{ level: string }>`select pg_catalog.current_setting('transaction_isolation') as level`.execute(
    connections.get('default'),
  );
  const level = rows[0]?.level;

  return level !== 'read committed' && level !== 'read uncommitted';
}

/**
 * @internal The options of a transaction that search opens itself: on Postgres, outside any transaction, READ COMMITTED whatever the
 * server, role or database defaults to, so the read after the slot locks sees what committed during the wait and no write meets a
 * serialization failure. Inside a transaction, and on the other drivers, the options stay empty.
 */
export function ownLevel(connections: Connections): { readonly isolationLevel?: 'read committed' } {
  return lockStyle(connections) === 'slots' && !connections.inTransaction() ? { isolationLevel: 'read committed' } : {};
}

/**
 * @internal Hands `work` to the commit of the app's transaction on the default connection when `readsSnapshot` says search must write
 * after it, and tells whether it did; otherwise nothing is done and the caller writes at once. The work attaches to the innermost
 * transaction of that connection, so a savepoint that rolls back drops it (a nested `transaction()`, or a write of a repository that runs in a savepoint, such as `tryInsert()`) and one that commits hands it up, and a transaction of
 * another connection inside neither drops nor delays it. A transaction of another connection around it would drop the work
 * without an error when it rolls back: that is a `TypeError`. A transaction on the default connection that has already ended refuses the
 * work with `TransactionFinishedError`, also when a transaction of another connection is around it: the `TypeError` is for one that is still open.
 */
async function afterCommitOfApp(connections: Connections, work: () => Promise<void>): Promise<boolean> {
  if (!(await readsSnapshot(connections))) return false;
  const frame = connections.openTransactionFrame('default');

  if (frame === undefined) return false;
  for (let parent = frame.parent; parent !== undefined; parent = parent.parent) {
    if (parent.owner !== frame.owner) {
      throw new TypeError(
        `search.index() and search.remove() cannot write after the commit of a transaction on the default connection that runs inside a transaction of another connection ("${parent.label}"): if that one rolls back, the write would be dropped without an error. Open the transaction on the default connection first, or call search outside the other one.`,
      );
    }
  }

  addAfterCommitOf(frame, work);

  return true;
}

/**
 * @internal How a write of search on this connection keeps two writes of one document apart: `slots` are advisory locks of
 * `lockDocuments` (Postgres), `rows` are the row locks of a rebuild batch (MySQL, `IndexReader.read` with `lock`), `none` is SQLite,
 * whose transactions begin immediate so one writer runs at a time. An unknown driver throws.
 */
export function lockStyle(connections: Connections): 'slots' | 'rows' | 'none' {
  const driver = connections.options('default').driver as string;

  if (driver === 'pgsql') return 'slots';
  if (driver === 'mysql') return 'rows';
  if (driver === 'sqlite') return 'none';
  throw new Error(`Search does not know how to lock documents on a "${driver}" connection.`);
}

/**
 * @internal Locks the documents of these keys until the current transaction ends, on Postgres; call it in a transaction at READ COMMITTED,
 * before the rows are read: at a higher level the read would still see the snapshot of the first statement, not what committed during
 * the wait. Under READ COMMITTED an `on conflict do update` waits for a newer committed write of the same document and then
 * overwrites it with the state its own older read found: a rebuild batch would put the filters of a row live again after the app
 * changed them and indexed the row. With the lock, the read and the write of one document never interleave with another's.
 *
 * A document locks one of the 128 slots of its index, by a hash of the index name and the key, so a transaction holds at most 128
 * advisory locks per index however many keys it writes: one lock per key would fill the shared lock table of Postgres in a large
 * import. Two documents in one slot wait for each other. The locks use the two-`int4` form with the class `LOCK_CLASS`, a key space
 * of its own (`objsubid` 2 in `pg_locks`, 1 for a `bigint` key), so no key can meet a `bigint` lock such as the one of the migrations.
 * One batch of up to 500 keys takes its slots in sorted order, so two calls of up to 500 keys never deadlock. Several calls in one
 * transaction can deadlock with another transaction that holds a slot they need, even one that writes none of their documents.
 *
 * With `brief`, each wait for a slot ends after `min(200 ms, deadlock_timeout / 2)` and the whole statement after
 * `deadlock_timeout / 2` (each at least 1 ms, and no longer than a limit the transaction already has); then it returns `false` (the transaction is aborted: the caller rolls back). Both stay below
 * `deadlock_timeout` on purpose: an app transaction can only start to wait for a slot of this statement after the statement took
 * it, so it has waited less than `deadlock_timeout` when the statement gives its slots up. Postgres checks a wait for a deadlock only
 * after `deadlock_timeout`, so in a cycle with a rebuild an app transaction is never the 40P01 victim, while `deadlock_timeout` stays
 * well above the round trip to the database. The `lock_timeout` and
 * `statement_timeout` the transaction had are restored after the statement. SQLite needs no lock: its transactions begin
 * immediate, so one writer runs at a time. MySQL takes no lock here, and so `index()` and `remove()` there take none: only a rebuild
 * batch locks the rows it reads (`IndexReader.read` with `lock`). Why: `docs/full-text-search.md#keeping-writes-apart-on-mysql`.
 */
export async function lockDocuments(
  connections: Connections,
  index: string,
  keys: readonly SearchKey[],
  options: { readonly brief?: boolean } = {},
): Promise<boolean> {
  if (lockStyle(connections) !== 'slots' || keys.length === 0) return true;
  const ids = keys.map(keyId);
  // The high bits come from the index name, the low 7 from the key: each index has 128 slots of its own, and two indexes meet only
  // when the high bits of their names' hashes are equal.
  const slots = sql`select distinct (pg_catalog.hashtext(${index}) & ${~(LOCK_SLOTS - 1)}) | (pg_catalog.hashtext(${index} || pg_catalog.chr(1) || k) & ${LOCK_SLOTS - 1}) as slot from pg_catalog.unnest(${ids}::text[]) as k`;
  // A volatile function of the select list runs after the sort, so the slots are locked in their order.
  const lock = sql`select pg_catalog.pg_advisory_xact_lock(${LOCK_CLASS}, slot) from (${slots}) as slots order by slot`;
  const db = connections.get('default');

  if (!options.brief) {
    await lock.execute(db);

    return true;
  }

  const { rows } = await sql<{
    lock: string;
    statement: string;
    deadlock: number | string;
    lockMs: number | string;
    statementMs: number | string;
  }>`select
    pg_catalog.current_setting('lock_timeout') as lock, pg_catalog.current_setting('statement_timeout') as statement,
    extract(epoch from pg_catalog.current_setting('deadlock_timeout')::interval) * 1000 as deadlock,
    extract(epoch from pg_catalog.current_setting('lock_timeout')::interval) * 1000 as "lockMs",
    extract(epoch from pg_catalog.current_setting('statement_timeout')::interval) * 1000 as "statementMs"`.execute(db);
  const previous = rows[0]!;
  const half = Math.max(1, Math.floor(Number(previous.deadlock) / 2));
  // A shorter limit the database or the role sets stays in force; 0 means none.
  const shorter = (configured: number | string, limit: number) =>
    Number(configured) > 0 ? Math.max(1, Math.min(limit, Math.floor(Number(configured)))) : limit;

  await sql`select pg_catalog.set_config('lock_timeout', ${`${shorter(previous.lockMs, Math.min(200, half))}ms`}, true),
    pg_catalog.set_config('statement_timeout', ${`${shorter(previous.statementMs, half)}ms`}, true)`.execute(db);
  try {
    await lock.execute(db);
  } catch (error) {
    // 55P03: a wait ran out; 57014: the statement ran out. It failed, so the transaction is aborted and nothing else may run in it.
    if (hasCode(error, '55P03') || hasCode(error, '57014')) return false;
    throw error;
  }

  await sql`select pg_catalog.set_config('lock_timeout', ${previous.lock}, true), pg_catalog.set_config('statement_timeout', ${previous.statement}, true)`.execute(
    db,
  );

  return true;
}

/** `list` in slices of at most `size`. */
export function batches<T>(list: readonly T[], size = BATCH_SIZE): T[][] {
  const result: T[][] = [];

  for (let start = 0; start < list.length; start += size) result.push(list.slice(start, start + size));

  return result;
}

/** @internal What `Search` is built from; the provider hands these over. */
export interface SearchParts {
  readonly indexes: SearchIndexes;
  readonly reader: IndexReader;
  readonly driver: () => SearchDriver;
  readonly connections: () => Connections;
  /** Queues `marmeon.search.sync`; set only when the app has @marmeon/queue. */
  readonly dispatch: ((payload: SyncPayload) => Promise<unknown>) | undefined;
}

/** The page meta of a search, as `paginate` builds it. */
function pageMeta(page: number, perPage: number, total: number, count: number): PageMeta {
  const from = count > 0 ? (page - 1) * perPage + 1 : null;

  return {
    page,
    perPage,
    total,
    lastPage: Math.max(1, Math.ceil(total / perPage)),
    from,
    to: from === null ? null : from + count - 1,
  };
}

function checkFlag(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new TypeError(`search.query({ ${name} }) is ${shown(value)}, but it is true or false.`);

  return value;
}

function checkWhole(value: unknown, name: string, fallback: number, max?: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    throw new TypeError(
      `search.query({ ${name} }) is ${shown(value)}, but it is a whole number from 1${max === undefined ? '' : ` to ${max}`}.`,
    );
  }

  return value;
}

/**
 * Keeps the indexes current and searches them. `index()` brings the documents of rows into an index, `remove()` takes them out, and
 * `query()` returns a page of hits. Writes follow the driver: in the caller's transaction, through a queued job, or after the
 * commit. Injected like any service. See `docs/full-text-search.md#keeping-the-index-current`.
 */
export class Search {
  readonly #parts: SearchParts;

  /** @internal Built by `SearchServiceProvider`; resolve `Search` from the container. */
  constructor(parts: SearchParts) {
    this.#parts = parts;
  }

  /**
   * Brings rows into the index: one row or key, or a list of only rows or only keys. Each row is read again through `source()`;
   * a row that is gone, or that `includes()` refuses, is removed. An unregistered index, rows and keys in one list, an invalid key, a
   * key the database matched in another spelling or a document `toDocument()` returns broken is a `TypeError`. A document too long for
   * Postgres (`docs/full-text-search.md#postgres`) and rows that change at each of three writes after the commit throw an `Error`.
   * Rows that change at each of the three writes first lose the documents the last read found gone, refused by `includes()`
   * or changed, so such a row is missing until the next `index()`; if that delete fails too, the call throws an `AggregateError` of
   * both errors. A read again that throws after a write, once the transaction has committed, first deletes the documents of that write, then throws its
   * error, so the row is missing until the next `index()`, a valid row too when the database only failed for a moment. A write after the
   * commit that fails may have landed. If it or the write before it holds a document, the call reads the rows once more and deletes
   * the documents of those writes that the rows no longer vouch for; if that read throws too, it deletes all of them. A write with no
   * document to check, or for whose keys the rows still vouch for the documents of both writes, throws its error as it is. When the read or a delete fails too,
   * the call throws an `AggregateError` of the errors. Outside a transaction, with a driver that writes after the commit, every
   * batch is tried first, then one failure is
   * thrown as it is and several as an `AggregateError`.
   * In a transaction at REPEATABLE READ or SERIALIZABLE on Postgres, a driver that writes in the transaction is called after the commit,
   * in a transaction of search's own. What fails then, the errors of the read included, is thrown by the `transaction()` call that
   * committed, as an `Error` of search without `code` whose `cause` is the failure; the documents of the keys not written are removed
   * first (an `AggregateError` when several calls failed). A `DocumentsTooLongError` is thrown as it is. A transaction on the default connection
   * inside a transaction of another connection is a `TypeError` there. See
   * `docs/full-text-search.md#keeping-the-index-current`.
   */
  async index<I extends SearchIndexClass>(Index: I, rowsOrKeys: IndexInput<I>): Promise<void> {
    const info = this.#parts.indexes.info(Index);
    const keys = this.#keys(Index, info, rowsOrKeys, true);
    const driver = this.#parts.driver();

    if (driver.writes === 'transaction') {
      // In a transaction at REPEATABLE READ or SERIALIZABLE the read would come from the snapshot of the first statement, so the write
      // waits for the commit and reads in a transaction of its own (docs/full-text-search.md#postgres). Asked once, inside the transaction.
      if (!(await afterCommitOfApp(this.#parts.connections(), () => this.#indexBatches(Index, info, driver, keys, 'index')))) {
        await this.#indexBatches(Index, info, driver, keys);
      }

      return;
    }

    // Asked once: after a failure the frame may be finished, and asking again would throw in place of the error.
    const inside = inTransaction();
    // Outside a transaction a batch that fails must not keep the later batches from being written, as in remove(); in one, the error
    // of a read is thrown at once and the writes come after the commit.
    const failures: unknown[] = [];

    for (const batch of batches(keys)) {
      if (driver.writes === 'queue') await this.#queue(info, batch);
      else {
        try {
          const first = await this.#parts.reader.read(Index, batch);

          // Read again after the write, and written again while the rows changed, as the job does: a slower write of an older read
          // that lands after this one would otherwise leave the older state in the index.
          await afterCommit(async () => {
            await reconcile(first, {
              subject: `search.index() of "${info.name}"`,
              write: (found) => write(driver, info, found),
              read: () => this.#parts.reader.read(Index, batch),
              exhausted: () =>
                new Error(
                  `The rows of "${info.name}" changed each of the ${MAX_WRITES} times search.index() wrote them after the commit; call it again.`,
                ),
            });
          });
        } catch (error) {
          // In the transaction of the app the read of a batch runs now: its error ends the call, as it always did.
          if (inside) throw error;
          failures.push(error);
        }
      }
    }

    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, `${failures.length} batches of search.index() failed; the others are written.`);
  }

  /**
   * Writes the documents of the keys in the transaction of the caller, or in one of search's own at READ COMMITTED. Documents too long for the database fail only
   * themselves: every batch is written, the error comes after the last one. In a transaction of its own, each batch commits the rest
   * and the removal of their old documents first; a rollback would leave the old documents searchable. With `committed` (the work of
   * a transaction that has committed), another failure clears the documents of the keys not written yet and throws what `#clearAfterFailure`
   * builds; `committed` names the call only for that error's message.
   */
  async #indexBatches(
    Index: SearchIndexClass,
    info: IndexInfo,
    driver: SearchDriver,
    keys: readonly SearchKey[],
    committed?: 'index',
  ): Promise<void> {
    const tooLong: { keys: SearchKey[]; cause?: DocumentsTooLongError } = { keys: [] };
    // After the commit the read is tolerant, as the job's is: a key the database matched in another spelling, or a row that breaks a
    // check, removes its document in the spelling the table stores (`removed`) and is reported at the end, not thrown first.
    const failed: { readonly key: SearchKey; readonly error: unknown }[] = [];
    const all = batches(keys);

    for (const [at, batch] of all.entries()) {
      let batchFailed: readonly { readonly key: SearchKey; readonly error: unknown }[] = [];
      // The keys the read found in the spelling the table stores, when the batch asked for another one.
      let stored: SearchKey[] = [];
      let committedBatch = false;

      try {
        await this.#inTransaction(async () => {
          await lockDocuments(this.#parts.connections(), info.name, batch);
          const found = await this.#parts.reader.read(Index, batch, committed === undefined ? {} : { tolerant: true });

          batchFailed = found.failed;
          const asked = new Set(batch.map(keyId));

          stored = found.removed.filter((key) => !asked.has(keyId(key)));
          try {
            // The stored spellings are left to the delete under their own slots below.
            await write(
              driver,
              info,
              stored.length === 0 ? found : { ...found, removed: found.removed.filter((key) => asked.has(keyId(key))) },
            );
          } catch (error) {
            if (!(error instanceof DocumentsTooLongError)) throw error;
            tooLong.keys.push(...error.keys);
            tooLong.cause ??= error;
          }
        });
        failed.push(...batchFailed);
        committedBatch = true;
        // The writers of a stored spelling lock another slot than the batch's: its document is removed again under its own slots, in a
        // transaction after the batch, so the slots of one transaction stay in one sorted call and cannot deadlock with another.
        if (stored.length > 0) await this.#removeStored(info, driver, stored);
      } catch (error) {
        if (committed === undefined) throw error;

        // A batch that rolled back removed none of its stored spellings; one that committed may not have removed them under their slots:
        // both are removed again with the rest of the call.
        return this.#clearAfterFailure(
          info,
          driver,
          all.slice(committedBatch ? at + 1 : at),
          error,
          committed,
          failed,
          tooLong,
          stored,
        );
      }
    }

    if (failed.length > 0) {
      const [first] = failed;

      throw new Error(
        `search.index() could not build the documents of ${failed.length} of the keys of "${info.name}" after your transaction committed (keys ${failed.map((entry) => JSON.stringify(entry.key)).join(', ')}): ${messageOf(first!.error)} ${earlierText([], tooLong.keys)}Your transaction is committed: do not run it again. The index holds no document for those keys; fix the cause and call search.index() for them again, or run marmeon search:rebuild ${info.name}.`,
        {
          cause:
            tooLong.cause === undefined
              ? first!.error
              : new AggregateError([...failed.map((entry) => entry.error), tooLong.cause], 'The documents of these keys failed.'),
        },
      );
    }

    if (tooLong.cause !== undefined)
      throw tooLong.keys.length === tooLong.cause.keys.length
        ? tooLong.cause
        : new DocumentsTooLongError(info.name, tooLong.keys, tooLong.cause.cause);
  }

  /** Deletes documents of keys in the spelling the table stores, in a transaction of search's own under their slots. */
  async #removeStored(info: IndexInfo, driver: SearchDriver, keys: readonly SearchKey[]): Promise<void> {
    await this.#inTransaction(async () => {
      await lockDocuments(this.#parts.connections(), info.name, keys);
      await driver.delete(info, keys);
    });
  }

  /**
   * The write after a commit failed: removes the documents of the batches not written, in a transaction of search's own (missing beats
   * stale; a failure of its own is reported, not thrown first), then throws an error of search's own. It has no `code`, so a retry
   * wrapper of the app never mistakes it for a failure of its own transaction, which is committed.
   */
  async #clearAfterFailure(
    info: IndexInfo,
    driver: SearchDriver,
    rest: readonly (readonly SearchKey[])[],
    cause: unknown,
    call: 'index' | 'remove',
    failed: readonly { readonly key: SearchKey; readonly error: unknown }[] = [],
    tooLong?: { readonly keys: readonly SearchKey[]; readonly cause?: DocumentsTooLongError },
    stored: readonly SearchKey[] = [],
  ): Promise<never> {
    let cleanup: unknown;

    try {
      for (const batch of rest) {
        await this.#inTransaction(async () => {
          await lockDocuments(this.#parts.connections(), info.name, batch);
          await driver.delete(info, batch);
        });
      }

      if (stored.length > 0) await this.#removeStored(info, driver, stored);
    } catch (error) {
      // A rejection with `undefined` is a failure too: `undefined` means the removal worked.
      cleanup = error ?? new Error('The delete failed.');
    }

    const count = rest.reduce((sum, batch) => sum + batch.length, 0) + stored.length;
    const outcome =
      cleanup === undefined
        ? `The documents of ${count === 1 ? '1 key was' : `${count} keys were`} removed from the index${call === 'index' ? '; call search.index() for them again, or run marmeon search:rebuild ' + info.name : ''}.`
        : `Removing them failed too (${messageOf(cleanup)}), so the index may still hold their old documents: run marmeon search:rebuild ${info.name}.`;
    const earlier = failed.length > 0 || (tooLong?.keys.length ?? 0) > 0;

    throw new Error(
      `search.${call}() could not write "${info.name}" after your transaction committed (the cause is the first error). ${earlierText(failed, tooLong?.keys ?? [], cleanup === undefined)}Your transaction is committed: do not run it again. ${outcome}`,
      {
        cause: earlier
          ? new AggregateError(
              [cause, ...failed.map((entry) => entry.error), ...(tooLong?.cause === undefined ? [] : [tooLong.cause])],
              'The write failed, and earlier batches of the call failed for some keys.',
            )
          : cause,
      },
    );
  }

  /**
   * Takes the documents of these keys out of the index. With a driver that writes through the queue, the job reads the rows when it
   * runs, so a row that still exists and belongs comes back. With a driver that writes after the commit, `remove()` reads the rows
   * again after its delete and writes such a row back too. That read throws what `index()` throws, for example a `TypeError` for a
   * key in another spelling or a broken `toDocument()`, or the error of `source()` or the database; the delete is written by then.
   * Rows that change at each of three writes throw an `Error`, after the delete of the documents the last read found gone, refused or changed; if that delete fails too, the batch throws an `AggregateError` of both errors.
   * When the read after a write-back throws, the call deletes the document it wrote back, so a row that still exists and belongs is missing until the next `index()`.
   * A write-back that fails is handled as in `index()`: its document stays only when the rows still vouch for it and for the document written before it, if any.
   * If a delete or the read fails too, the batch throws an `AggregateError` of the errors. Outside a transaction every batch is tried first, then one failure
   * is thrown as it is and several as an `AggregateError`. Pass each key exactly as the key column holds it: on a driver that
   * writes in the transaction, and once the row is deleted on any driver, `"42"` for `42` or `"About"` for `"about"` removes
   * nothing. An unregistered index or an invalid key is a `TypeError`. In a transaction at REPEATABLE READ or SERIALIZABLE on Postgres, a
   * driver that writes in the transaction deletes in the transaction and again after the commit, which fails as `index()` does. See
   * `docs/full-text-search.md#keeping-the-index-current`.
   */
  async remove<I extends SearchIndexClass>(Index: I, keys: KeyOf<I> | readonly KeyOf<I>[]): Promise<void> {
    const info = this.#parts.indexes.info(Index);
    const list = this.#keys(Index, info, keys, false);
    const driver = this.#parts.driver();

    if (driver.writes === 'transaction') {
      // At REPEATABLE READ a delete cannot see a document another transaction committed after the snapshot, so it runs again after the
      // commit; the delete in the transaction stays, so a process that stops between the commit and the second delete leaves no row
      // findable that this transaction removed.
      await afterCommitOfApp(this.#parts.connections(), () => this.#removeBatches(info, driver, list, 'remove'));
      await this.#removeBatches(info, driver, list);

      return;
    }

    // Outside a transaction a batch that fails must not keep the deletes of the later batches from running.
    const failures: unknown[] = [];

    for (const batch of batches(list)) {
      if (driver.writes === 'queue') await this.#queue(info, batch);
      else {
        // Read again after the delete, as index() does: a slower delete landing after a newer index() would otherwise take out the
        // document of a row that exists.
        try {
          await afterCommit(async () => {
            await reconcile(
              { documents: [], removed: batch, failed: [] },
              {
                subject: `search.remove() of "${info.name}"`,
                write: (found) => write(driver, info, found),
                read: () => this.#parts.reader.read(Index, batch),
                exhausted: () =>
                  new Error(
                    `The rows of "${info.name}" changed each of the ${MAX_WRITES} times search.remove() wrote them after the commit; call it again.`,
                  ),
              },
            );
          });
        } catch (error) {
          failures.push(error);
        }
      }
    }

    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        `${failures.length} batches of search.remove() failed after the commit; the deletes of the others are written.`,
      );
  }

  /** Deletes the documents of the keys, batch by batch; `committed` as in `#indexBatches`. */
  async #removeBatches(info: IndexInfo, driver: SearchDriver, list: readonly SearchKey[], committed?: 'remove'): Promise<void> {
    const all = batches(list);

    for (const [at, batch] of all.entries()) {
      try {
        await this.#inTransaction(async () => {
          // On Postgres locked like index(): a write of an older read that waits for this delete would otherwise put the document back.
          await lockDocuments(this.#parts.connections(), info.name, batch);
          await driver.delete(info, batch);
        });
      } catch (error) {
        if (committed === undefined) throw error;

        return this.#clearAfterFailure(info, driver, all.slice(at), error, committed);
      }
    }
  }

  /**
   * Searches one or more indexes and returns a page of hits, best first. A filter must be declared by every index searched; a
   * filter of `undefined`, `null` or `[]` is a `TypeError`, never "no filter". A term without words finds nothing. An outage or a
   * missing index is an `err`. See `docs/full-text-search.md#searching`.
   */
  async query<const I extends SearchIndexClass>(
    request: SearchRequest<I>,
  ): Promise<Result<Paginated<SearchHit<I>>, SearchFailure>> {
    // A plain object whose options are all its own and enumerable: a misspelt option on a class or a prototype must be seen too.
    const prototype = isRecord(request) ? Object.getPrototypeOf(request) : undefined;

    if (
      !isRecord(request) ||
      (prototype !== Object.prototype && prototype !== null) ||
      Reflect.ownKeys(request).length !== Object.keys(request).length
    ) {
      throw new TypeError(`search.query() takes a plain request object, got ${shown(request)}.`);
    }

    for (const option of Object.keys(request)) {
      // A misspelt `filter` must never run the search without its filters.
      if (!REQUEST_OPTIONS.includes(option))
        throw new TypeError(`search.query() got the option ${shown(option)}; a search takes ${REQUEST_OPTIONS.join(', ')}.`);
    }

    const given = request.in;
    const list: readonly unknown[] = Array.isArray(given) ? given : [given];

    if (list.length === 0) throw new TypeError('search.query({ in }) names no index: give an index class or a list of them.');
    const infos: IndexInfo[] = [];

    for (const Index of new Set(list)) infos.push(this.#parts.indexes.info(Index as SearchIndexClass));
    if (typeof request.term !== 'string')
      throw new TypeError(`search.query({ term }) is ${shown(request.term)}, but the term is a string.`);
    const filters = this.#filters(infos, request.filters);
    const locale = request.locale === undefined ? undefined : canonicalLocale(request.locale, 'search.query({ locale })');
    const prefix = checkFlag(request.prefix, 'prefix');
    const excerpts = checkFlag(request.excerpts, 'excerpts');
    const page = checkWhole(request.page, 'page', 1);
    const perPage = checkWhole(request.perPage, 'perPage', DEFAULT_PER_PAGE, MAX_PER_PAGE);

    if (page * perPage > MAX_REACHABLE_HITS) {
      throw new TypeError(
        `search.query({ page: ${page}, perPage: ${perPage} }) reaches past hit ${MAX_REACHABLE_HITS}; a search reaches at most the first ${MAX_REACHABLE_HITS} hits.`,
      );
    }

    const found = tokens(request.term);

    if (found.length === 0) return ok({ data: [], meta: pageMeta(page, perPage, 0, 0) });
    const query: DriverQuery = {
      indexes: infos,
      tokens: found,
      term: searchText(request.term),
      filters,
      locale,
      prefix,
      excerpts,
      offset: (page - 1) * perPage,
      limit: perPage,
    };
    const result = await this.#parts.driver().query(query);

    if (!result.ok) {
      if (!isRecord(result.error) || !FAILURE_KINDS.includes(result.error.kind))
        throw new TypeError(
          `The search driver returned a failure of the kind ${shown((result.error as { kind?: unknown } | undefined)?.kind)}; a failure is unavailable or missing-index.`,
        );

      return err(result.error);
    }

    const names = new Set(infos.map((info) => info.name));
    // A hit of an index that was not asked for never reaches the app, whatever the driver returned.
    const data = result.value.hits
      .filter((hit) => names.has(hit.index))
      .slice(0, perPage)
      .map((hit) => {
        if (typeof hit.score !== 'number' || !Number.isFinite(hit.score))
          throw new TypeError(
            `The search driver returned a hit of "${hit.index}" with the score ${shown(hit.score)}; a score is a finite number.`,
          );
        const key = checkKey(hit.key, `The key of a hit of "${hit.index}" the search driver returned`);

        return {
          index: hit.index,
          key,
          score: hit.score,
          ...(hit.excerpt === undefined ? {} : { excerpt: hit.excerpt }),
        } as SearchHit<I>;
      });
    const reported: unknown = result.value.total;

    if (typeof reported !== 'number' || !Number.isSafeInteger(reported) || reported < 0)
      throw new TypeError(`The search driver returned the total ${shown(reported)}; a total is a whole number of 0 or more.`);
    const total = Math.min(reported, MAX_REACHABLE_HITS);

    return ok({ data, meta: pageMeta(page, perPage, total, data.length) });
  }

  /** The filters of a search: declared by every index, each a checked value or a non-empty list of them. */
  #filters(infos: readonly IndexInfo[], given: unknown): Record<string, FilterScalar | readonly FilterScalar[]> {
    const filters: Record<string, FilterScalar | readonly FilterScalar[]> = {};

    if (given === undefined) return filters;
    // Only a plain object whose keys are all its own and enumerable: a getter on a prototype, an inherited or a hidden key would be
    // dropped by Object.entries, and the search would run without that filter.
    const prototype = isRecord(given) ? Object.getPrototypeOf(given) : undefined;

    if (
      !isRecord(given) ||
      (prototype !== Object.prototype && prototype !== null) ||
      Reflect.ownKeys(given).length !== Object.keys(given).length
    ) {
      throw new TypeError(
        `search.query({ filters }) is ${shown(given)}, but filters are a plain object of values by filter name.`,
      );
    }

    for (const [name, value] of Object.entries(given)) {
      const lacking = infos.find((info) => !info.filters.includes(name));

      if (lacking !== undefined)
        throw new TypeError(
          `search.query() filters by ${shown(name)}, which the index "${lacking.name}" does not declare in static filters.`,
        );
      const where = `search.query({ filters: { ${name} } })`;

      if (value === undefined || value === null) {
        // Fail closed: `{ tenant: user.tenantId }` with no tenant must never mean "every tenant".
        throw new TypeError(
          `${where} is ${String(value)}. A filter always has a value; leave the filter out to search without it.`,
        );
      }

      if (Array.isArray(value)) {
        if (value.length === 0)
          throw new TypeError(`${where} is an empty list, which no document matches. Give at least one value.`);
        // Array.from, not map: a hole in the list is an entry (undefined) and is refused.
        filters[name] = Object.freeze(
          Array.from(value as unknown[], (entry, position) => checkFilterScalar(entry, `${where}[${position}]`)),
        );
      } else {
        filters[name] = checkFilterScalar(value, where);
      }
    }

    return filters;
  }

  /** The keys of `index()` or `remove()`, checked, once each; rows only where `rows` allows them, never mixed with keys. */
  #keys(Index: SearchIndexClass, info: IndexInfo, input: unknown, rows: boolean): SearchKey[] {
    const list: readonly unknown[] = Array.isArray(input) ? input : [input];
    const method = rows ? 'index' : 'remove';
    let kind: 'row' | 'key' | undefined;
    const keys = new Map<string, SearchKey>();
    let position = 0;

    for (const item of list) {
      const itemKind = typeof item === 'string' || typeof item === 'number' ? 'key' : rows && isRecord(item) ? 'row' : undefined;

      if (itemKind === undefined) {
        throw new TypeError(
          `search.${method}(${nameOf(Index)}, …) got ${shown(item)} at position ${position}, but it takes ${rows ? 'rows or keys' : 'keys'}.`,
        );
      }

      if (kind !== undefined && kind !== itemKind)
        throw new TypeError(`search.${method}(${nameOf(Index)}, …) got rows and keys in one list; give only rows or only keys.`);
      kind = itemKind;
      const key = checkKey(
        itemKind === 'row' ? (item as Record<string, unknown>)[info.key] : item,
        itemKind === 'row' ? `The column "${info.key}" of the row at position ${position}` : `The key at position ${position}`,
      );

      keys.set(keyId(key), key);
      position++;
    }

    return [...keys.values()];
  }

  async #queue(info: IndexInfo, keys: SearchKey[]): Promise<void> {
    const dispatch = this.#parts.dispatch;

    // The start refuses a queue driver without @marmeon/queue; this is only reached when something resolved Search before it.
    if (dispatch === undefined)
      throw setup(`The search driver writes through the queue, but @marmeon/queue is not set up (marmeon add queue).`);
    await dispatch({ index: info.name, keys });
  }

  /** Runs `work` in the caller's transaction of the default connection, or in one of its own. */
  async #inTransaction(work: () => Promise<void>): Promise<void> {
    const connections = this.#parts.connections();

    if (connections.inTransaction()) await work();
    // The server, role or database may default to REPEATABLE READ: the read after the slot must see what committed while it waited.
    else await connections.transaction(work, ownLevel(connections));
  }
}
