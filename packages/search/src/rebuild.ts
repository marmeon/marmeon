import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Clock, Resolver } from '@marmeon/core';
import { Database, isUniqueViolation, sql, type Connection, type Connections, type InfrastructureUsage } from '@marmeon/database';
import { isLockUnavailable, retryDeadlock } from '@marmeon/database/internal';
import { searchOptions } from './config.ts';
import type { SearchDriver, SearchKey } from './driver.ts';
import { DatabaseSearchDriver } from './drivers/database/index.ts';
import { DocumentsTooLongError } from './errors.ts';
import { WEIGHT_LEVELS, type IndexInfo, type SearchIndexes } from './registry.ts';
import {
  BATCH_SIZE,
  checkKey,
  keyId,
  lockDocuments,
  lockStyle,
  ownLevel,
  readsSnapshot,
  write,
  type IndexReader,
  type ReadResult,
} from './search.ts';
import { MAX_WRITES, reconcile } from './reconcile.ts';
import type { SearchIndex, SearchIndexClass } from './search-index.ts';

/** How long a lock holds without a heartbeat: a run that stopped without releasing it frees the index after this. */
export const LOCK_MILLISECONDS = 60_000;
/** The largest batch: a driver gets at most 500 documents per write. */
export const MAX_REBUILD_BATCH = BATCH_SIZE;

/** The state of an unfinished rebuild of one index, as `search_rebuilds` keeps it. */
interface RebuildRow {
  readonly run: string;
  /** `copy`: rows are copied, from the key in `after` on. `sweep`: the copy is done; the database driver sweeps from the id in `after`, a driver with `swap()` has started its swap. */
  readonly phase: 'copy' | 'sweep';
  readonly after: string | null;
  readonly target: string | null;
  readonly started: string;
  readonly fingerprint: string | null;
}

/**
 * What one rebuild did: it finished, another run holds the lock, or this run lost it to another one. `failed` names the keys whose
 * documents the driver could not write (too long for Postgres); the run went on without them.
 */
export type RebuildOutcome =
  | { readonly status: 'done'; readonly indexed: number; readonly removed: number; readonly failed?: readonly SearchKey[] }
  | { readonly status: 'held'; readonly until: string }
  | { readonly status: 'lost' };

/** How one rebuild runs: documents per batch, whether an unfinished run is discarded, and where its lines go. */
export interface RebuildOptions {
  readonly batch: number;
  readonly fresh: boolean;
  readonly report: (line: string) => void;
}

/** @internal Points the package's own tests stop or change a run at; nothing else sets them. */
export interface RebuildHooks {
  /** After each batch is written and its checkpoint saved. */
  readonly afterBatch?: (phase: 'copy' | 'sweep') => void | Promise<void>;
  /** In a batch of the sweep, after it read the documents and their rows, before it removes any. */
  readonly beforeSweepDelete?: () => void | Promise<void>;
  /** After a batch waited too long for a lock slot of its documents and rolled back, before it pauses and tries again. */
  readonly beforeRetry?: (attempt: number) => void | Promise<void>;
  /** How often a batch tries to take its lock slots; `LOCK_ATTEMPTS` without it. */
  readonly lockAttempts?: number;
}

/** How often a batch tries to take the lock slots of its documents, waiting longer each time, before the run stops (about half a minute in all). */
export const LOCK_ATTEMPTS = 30;

/** @internal What a `Rebuilder` is built from; the provider hands these over. */
export interface RebuilderParts {
  readonly indexes: SearchIndexes;
  readonly reader: IndexReader;
  readonly driver: () => SearchDriver;
  readonly connections: () => Connections;
  readonly container: Resolver;
  readonly clock: Clock;
  readonly hooks?: RebuildHooks | undefined;
}

/** Thrown inside a batch that waited too long for a lock slot: the batch rolls back and tries again. */
class SlotsBusy extends Error {
  override name = 'SlotsBusy';
}

/** Thrown inside a run when its heartbeat finds another holder: the batch's transaction rolls back, and the run stops. */
class LockLost extends Error {
  override name = 'LockLost';
}

/** A timestamp as the database returned it, as ISO text: Postgres drivers may hand out a `Date`. */
function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();

  return String(value);
}

/** The time a run took, for its last line. */
function duration(milliseconds: number): string {
  return milliseconds < 1000 ? `${milliseconds} ms` : `${(milliseconds / 1000).toFixed(1)} s`;
}

/** Who reads the state of a rebuild on the infrastructure connection, for the message when it cannot. */
const SEARCH_REBUILDS: InfrastructureUsage = {
  system: 'The search rebuild state (search_rebuilds)',
  remedy: 'Read it outside a transaction: do not wrap the job marmeon.search.sync or the inspect() of the search driver in one.',
};

/**
 * The connection that reads the state of a rebuild outside a run. On MySQL it is the infrastructure connection: a read inside an app's
 * transaction (REPEATABLE READ) would see the state of the transaction's first read, and miss a rebuild that started since.
 */
function stateConnection(connections: Connections): Connection<any> {
  return connections.options('default').driver === 'mysql'
    ? connections.infrastructure('default', SEARCH_REBUILDS)
    : connections.get('default');
}

/**
 * The target a running rebuild of an index fills, from `search_rebuilds`, or `undefined` when none does. Read by the job
 * `marmeon.search.sync` of a driver with `swap()`, which writes to the target too.
 */
export async function rebuildTarget(connections: Connections, index: string): Promise<string | undefined> {
  const { rows } = await sql<{ target: string | null }>`select target from search_rebuilds where index_name = ${index}`.execute(
    stateConnection(connections),
  );

  return rows[0]?.target ?? undefined;
}

/** @internal Whether the default database has the table `search_rebuilds`, looked up the way a statement finds it. */
export async function hasRebuildsTable(connections: Connections): Promise<boolean> {
  const driver = connections.options('default').driver as string;
  const query =
    driver === 'pgsql'
      ? sql<{ present: unknown }>`select 1 as present where pg_catalog.to_regclass('search_rebuilds') is not null`
      : driver === 'mysql'
        ? sql<{
            present: unknown;
          }>`select 1 as present from information_schema.tables where table_schema = database() and table_name = 'search_rebuilds'`
        : sql<{ present: unknown }>`select 1 as present from sqlite_master where type = 'table' and name = 'search_rebuilds'`;
  const { rows } = await query.execute(stateConnection(connections));

  return rows.length > 0;
}

/** The target a run of a driver with `swap()` fills: known from the run before the run records it. */
function targetOf(index: string, run: string): string {
  return `${index}__rebuild_${run.slice(0, 8)}`;
}

/**
 * @internal The target of every unfinished rebuild, by index name, from `search_rebuilds`; `undefined` when the database has no such
 * table, so no rebuild can run. A run creates its target before it records it, so a row without one names the target its run makes.
 * Read by `inspect()` of a driver with `swap()`, to tell a rebuild's target from a leftover.
 */
export async function rebuildTargets(connections: Connections): Promise<ReadonlyMap<string, string> | undefined> {
  if (!(await hasRebuildsTable(connections))) return undefined;
  const { rows } = await sql<{
    index_name: string;
    run: string;
    target: string | null;
  }>`select index_name, run, target from search_rebuilds`.execute(stateConnection(connections));

  return new Map(rows.map((row) => [row.index_name, row.target ?? targetOf(row.index_name, row.run)]));
}

/**
 * Rebuilds an index from its rows: keyset batches over `source()`, each written and checkpointed in `search_rebuilds`, under a lock that
 * one run holds at a time. The `database` driver then sweeps the documents whose rows are gone; a driver with `swap()` fills a target
 * of its own and swaps it in. An unfinished run resumes from its checkpoint. See `docs/full-text-search.md#rebuilding-and-flushing`.
 * @internal
 */
export class Rebuilder {
  readonly #parts: RebuilderParts;

  constructor(parts: RebuilderParts) {
    this.#parts = parts;
  }

  get #db() {
    return this.#parts.connections().get('default');
  }

  async rebuild(Index: SearchIndexClass, options: RebuildOptions): Promise<RebuildOutcome> {
    const info = this.#parts.indexes.info(Index);
    const { name } = info;
    const driver = this.#parts.driver();
    const started = this.#parts.clock.now();

    await this.#refuseTransaction();
    await this.#requireTable();
    const fingerprint = this.#fingerprint(info);
    const me = randomUUID();
    const claim = await this.#claim(name, me, fingerprint);

    if (claim.held !== undefined) return { status: 'held', until: claim.held };
    let row = claim.row;

    try {
      if (!claim.created) {
        // A swap that started may have happened: swapping again would put the old documents live, so that run cannot go on.
        const swapStarted = driver.swap !== undefined && row.phase === 'sweep';
        // The batches of a run under another definition or language map hold documents of the old one.
        const changed = row.fingerprint !== fingerprint;

        if (options.fresh || swapStarted || changed) {
          options.report(
            swapStarted
              ? `${name}: the unfinished run stopped during its swap and cannot go on; starting a new run.`
              : changed && !options.fresh
                ? `${name}: the index definition or the language map changed since the unfinished run started at ${row.started}; starting a new run.`
                : `${name}: --fresh discards the unfinished run started at ${row.started}.`,
          );
          const leftover = row.target === null ? undefined : await this.#discard(driver, info, row.target);

          if (leftover !== undefined) options.report(leftover);
          row = await this.#restart(name, me, fingerprint);
        } else {
          options.report(
            `${name}: resuming the unfinished run started at ${row.started}. It keeps the batches it wrote; after a change to the code of the index class, or to rows behind the back of search, run it with --fresh.`,
          );
        }
      }

      let target: string | undefined;

      if (driver.swap !== undefined) {
        // A resumed run keeps its target; prepare() runs again without harm.
        target = row.target ?? targetOf(name, row.run);
        // The index itself must exist too: a swap needs both, and a job that cannot write to it never reaches the target either,
        // so on a first rebuild every change made while it runs would be lost.
        await driver.prepare?.(info);
        await driver.prepare?.(info, target);
        if (row.target === null) await this.#beat(name, me, { target });
      } else {
        await driver.prepare?.(info);
      }

      const into: IndexInfo = target === undefined ? info : { ...info, name: target };
      const counts = { indexed: 0, removed: 0, failed: [] as SearchKey[] };

      if (row.phase === 'copy') await this.#copy(Index, info, into, driver, me, row, options, counts);
      if (target !== undefined) {
        // Saved before the swap: a run that stops from here on starts over rather than swap twice.
        await this.#beat(name, me, { phase: 'sweep', after: null });
        await driver.swap!(info, target);
      } else if (driver instanceof DatabaseSearchDriver) {
        const after = row.phase === 'sweep' && row.after !== null ? Number(row.after) : 0;

        await this.#sweep(Index, info, driver, me, after, options, counts);
      }

      await sql`delete from search_rebuilds where index_name = ${name} and holder = ${me}`.execute(this.#db);
      const failed = counts.failed.length === 0 ? '' : `, ${counts.failed.length} failed`;

      options.report(
        `${name}: done in ${duration(this.#parts.clock.now() - started)}, ${counts.indexed} indexed, ${counts.removed} removed${failed}.`,
      );

      return {
        status: 'done',
        indexed: counts.indexed,
        removed: counts.removed,
        ...(counts.failed.length === 0 ? {} : { failed: counts.failed }),
      };
    } catch (error) {
      if (error instanceof LockLost) return { status: 'lost' };
      // Released so that a resume need not wait for the lock to run out. A release that fails too leaves the lock to expire; the
      // error of the run is the one that matters.
      await sql`update search_rebuilds set holder = null, held_until = null where index_name = ${name} and holder = ${me}`
        .execute(this.#db)
        .catch(() => undefined);
      throw error;
    }
  }

  /**
   * On MySQL, the lock and its checkpoints are statements of their own: inside an app's transaction (REPEATABLE READ) a claim would
   * decide on an old snapshot and keep its lock invisible to other runs until the app commits. The same holds on Postgres inside a
   * transaction at REPEATABLE READ or SERIALIZABLE.
   */
  async #refuseTransaction(): Promise<void> {
    const connections = this.#parts.connections();

    if (connections.options('default').driver === 'mysql' && connections.inTransaction()) {
      throw new Error(
        'A rebuild or a flush of a search index keeps its lock in the table search_rebuilds, which must commit at once on MySQL: run it outside a transaction.',
      );
    }

    // On Postgres a transaction at REPEATABLE READ or SERIALIZABLE reads from the snapshot of its first statement: the claim and the batches would miss what committed since.
    if (await readsSnapshot(connections)) {
      throw new Error(
        'A rebuild or a flush of a search index must see every row that has committed, which a transaction at REPEATABLE READ or SERIALIZABLE does not: run it outside a transaction, or at READ COMMITTED.',
      );
    }
  }

  /** Refuses with the commands that make it when the database has no table `search_rebuilds`. */
  async #requireTable(): Promise<void> {
    if (!(await this.#hasTable())) {
      throw new Error(
        'A rebuild keeps its lock and checkpoint in the table search_rebuilds, which the database does not have yet. Run pnpm marmeon publish @marmeon/search, then pnpm marmeon migrate.',
      );
    }
  }

  /** Whether the database has the table `search_rebuilds`. */
  #hasTable(): Promise<boolean> {
    return hasRebuildsTable(this.#parts.connections());
  }

  /**
   * Takes the lock of an index: a first run inserts the row, a later one takes it over when no run holds it or its lock ran out.
   * Only exactly one changed row counts as taken. On MySQL the insert is a plain one and the duplicate key error says that the row
   * exists: the answer never rests on the affected rows of an upsert. The affected rows of the updates are the matched ones (the
   * connection sets `CLIENT_FOUND_ROWS`), and the key of the row is unique, so they are 0 or 1.
   */
  async #claim(
    name: string,
    me: string,
    fingerprint: string,
  ): Promise<{ readonly created: boolean; readonly row: RebuildRow; readonly held?: undefined } | { readonly held: string }> {
    const now = this.#parts.clock.now();
    const until = now + LOCK_MILLISECONDS;
    const run = randomUUID();
    const startedAt = new Date(now).toISOString();
    const mysql = this.#parts.connections().options('default').driver === 'mysql';
    const created = {
      created: true,
      row: { run, phase: 'copy', after: null, target: null, started: startedAt, fingerprint },
    } as const;

    if (mysql) {
      try {
        // Two inserts that wait on a third run's row (its insert or its final delete) deadlock when it goes, and InnoDB rolls one back
        // whole. The statement runs on its own (rebuild and flush refuse a transaction on MySQL), so running it again is safe.
        await retryDeadlock(() =>
          sql`insert into search_rebuilds (index_name, run, phase, after, target, holder, held_until, started_at, fingerprint)
            values (${name}, ${run}, 'copy', null, null, ${me}, ${until}, ${new Date(now)}, ${fingerprint})`.execute(this.#db),
        );

        return created;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    } else {
      const inserted =
        await sql`insert into search_rebuilds (index_name, run, phase, after, target, holder, held_until, started_at, fingerprint)
        values (${name}, ${run}, 'copy', null, null, ${me}, ${until}, ${startedAt}, ${fingerprint}) on conflict (index_name) do nothing`.execute(
          this.#db,
        );

      if (Number(inserted.numAffectedRows ?? 0n) === 1) return created;
    }

    const taken = await this.#take(name, me);
    const found = await this.#row(name);

    if (!taken || found === undefined) return { held: new Date(Number(found?.held_until ?? until)).toISOString() };

    return { created: false, row: found };
  }

  /** Takes over the lock of an existing row when no run holds it or its lock ran out; whether exactly one row changed. */
  async #take(name: string, me: string): Promise<boolean> {
    const now = this.#parts.clock.now();
    const taken = await sql`update search_rebuilds set holder = ${me}, held_until = ${now + LOCK_MILLISECONDS}
      where index_name = ${name} and (holder is null or held_until is null or held_until < ${now})`.execute(this.#db);

    return Number(taken.numAffectedRows ?? 0n) === 1;
  }

  /** The row of an index, if one. */
  async #row(name: string): Promise<(RebuildRow & { readonly held_until: string | number | null }) | undefined> {
    const { rows } = await sql<{
      run: string;
      phase: 'copy' | 'sweep';
      after: string | null;
      target: string | null;
      started_at: unknown;
      held_until: string | number | null;
      fingerprint: string | null;
    }>`select run, phase, after, target, started_at, held_until, fingerprint
      from search_rebuilds where index_name = ${name}`.execute(this.#db);
    const found = rows[0];

    if (found === undefined) return undefined;

    return {
      run: String(found.run),
      phase: found.phase,
      after: found.after,
      target: found.target,
      started: iso(found.started_at),
      fingerprint: found.fingerprint,
      held_until: found.held_until,
    };
  }

  /** SHA-256 of the index definition and the language map as canonical JSON: what the documents of a run were written with. */
  #fingerprint(info: IndexInfo): string {
    const languages = [...searchOptions(this.#parts.container).languages].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    // A weight by its tsvector letter: the level the documents were written with, not its public spelling.
    const definition = [
      info.name,
      info.key,
      info.fields.map((field) => [field.name, WEIGHT_LEVELS[field.weight]]),
      info.filters,
      languages,
    ];

    return createHash('sha256').update(JSON.stringify(definition), 'utf8').digest('hex');
  }

  /**
   * Flushes an index under its rebuild lock, so that no rebuild runs while it empties the index and no resume swaps flushed documents
   * back: takes the lock (a row of its own when there is none), deletes or empties the target of an unfinished run, flushes and
   * removes the row. Another run that holds the lock is `held`, and nothing is flushed; an app without the table has no rebuild.
   * @internal
   */
  async flush(
    info: IndexInfo,
  ): Promise<
    { readonly status: 'done'; readonly leftover?: string | undefined } | { readonly status: 'held'; readonly until: string }
  > {
    const driver = this.#parts.driver();

    await this.#refuseTransaction();
    if (!(await this.#hasTable())) {
      await driver.flush(info);

      return { status: 'done' };
    }

    const me = randomUUID();
    const claim = await this.#claim(info.name, me, this.#fingerprint(info));

    if (claim.held !== undefined) return { status: 'held', until: claim.held };
    let leftover: string | undefined;

    try {
      if (claim.row.target !== null) leftover = await this.#discard(driver, info, claim.row.target);
      await driver.flush(info);
      await sql`delete from search_rebuilds where index_name = ${info.name} and holder = ${me}`.execute(this.#db);
    } catch (error) {
      await sql`update search_rebuilds set holder = null, held_until = null where index_name = ${info.name} and holder = ${me}`
        .execute(this.#db)
        .catch(() => undefined);
      throw error;
    }

    return { status: 'done', leftover };
  }

  /** Starts a new run in the row this run holds: a new run id, the copy from the first key, no target. */
  async #restart(name: string, me: string, fingerprint: string): Promise<RebuildRow> {
    const run = randomUUID();
    const at = new Date(this.#parts.clock.now());
    const started = at.toISOString();
    const mysql = this.#parts.connections().options('default').driver === 'mysql';
    const result =
      await sql`update search_rebuilds set run = ${run}, phase = 'copy', after = null, target = null, started_at = ${mysql ? at : started}, fingerprint = ${fingerprint}
      where index_name = ${name} and holder = ${me}`.execute(this.#db);

    if (Number(result.numAffectedRows ?? 0n) !== 1) throw new LockLost();

    return { run, phase: 'copy', after: null, target: null, started, fingerprint };
  }

  /** The heartbeat after a batch: saves the checkpoint and holds the lock 60 seconds more; another holder stops the run. */
  async #beat(
    name: string,
    me: string,
    changes: { readonly phase?: 'copy' | 'sweep'; readonly after?: string | null; readonly target?: string },
  ): Promise<void> {
    const sets = [sql`held_until = ${this.#parts.clock.now() + LOCK_MILLISECONDS}`];

    if (changes.phase !== undefined) sets.push(sql`phase = ${changes.phase}`);
    if (changes.after !== undefined) sets.push(sql`after = ${changes.after}`);
    if (changes.target !== undefined) sets.push(sql`target = ${changes.target}`);
    const result = await sql`update search_rebuilds set ${sql.join(sets)} where index_name = ${name} and holder = ${me}`.execute(
      this.#db,
    );

    if (Number(result.numAffectedRows ?? 0n) !== 1) throw new LockLost();
  }

  /**
   * Extends the lock of this run when it still holds it and has not run out. Another holder makes the run lost; a lock that ran out with
   * this run still named as its holder is an error of the run, which the caller releases.
   */
  async #renew(name: string, me: string): Promise<void> {
    const now = this.#parts.clock.now();
    const result =
      await sql`update search_rebuilds set held_until = ${now + LOCK_MILLISECONDS} where index_name = ${name} and holder = ${me} and held_until > ${now}`.execute(
        this.#db,
      );

    if (Number(result.numAffectedRows ?? 0n) === 1) return;
    const { rows } = await sql<{ holder: string | null }>`select holder from search_rebuilds where index_name = ${name}`.execute(
      this.#db,
    );

    if (rows[0]?.holder !== me) throw new LockLost();
    throw new Error(
      `The lock of "${name}" ran out before the next try of a batch (on MySQL, innodb_lock_wait_timeout may be longer than the ${LOCK_MILLISECONDS / 1000} s of the lock); run marmeon search:rebuild ${name} again to resume.`,
    );
  }

  /** Deletes the target of a run that cannot go on, or empties it when the driver cannot delete one. */
  /** Deletes the target of a run that cannot go on, or empties it; returns a line to print when the target may still hold documents. */
  async #discard(driver: SearchDriver, info: IndexInfo, target: string): Promise<string | undefined> {
    if (driver.discard !== undefined) {
      await driver.discard(info, target);

      return undefined;
    }

    try {
      await driver.flush({ ...info, name: target });

      return undefined;
    } catch {
      // The target may be gone already, and a driver may throw for that. It is never swapped in again (a new run fills a target of
      // its own name), so a failed flush puts no document live; but the name is forgotten next, so it is printed.
      return `${info.name}: the target ${target} of the earlier run could not be emptied and may still hold its documents; delete it by hand.`;
    }
  }

  /** The keys of the next batch of rows after `after`, in the order of the key, read through the index's `source()`. */
  async #nextKeys(Index: SearchIndexClass, info: IndexInfo, after: SearchKey | undefined, batch: number): Promise<SearchKey[]> {
    const index = this.#parts.container.make(Index) as SearchIndex<object>;
    const source = (index as unknown as { source?: unknown }).source;

    if (typeof source !== 'function')
      throw new TypeError(`${Index.name} has no method source() on the instance the container built.`);
    type Select = {
      where(column: string, operator: '>', value: SearchKey): Select;
      orderBy(column: string): Select;
      clearOrderBy(): Select;
      limit(count: number): Select;
      execute(): Promise<unknown[]>;
    };
    const query = source.call(index, this.#parts.container.make(Database)) as Partial<Select> | null | undefined;

    if (typeof query?.where !== 'function' || typeof query.clearOrderBy !== 'function') {
      throw new TypeError(`${Index.name}.source() does not return a select of the query chain.`);
    }

    // An order of source() would come before the key and move the cursor past rows it never read: it is dropped.
    const select = (query as Select).clearOrderBy();
    const rows = await (after === undefined ? select : select.where(info.key, '>', after))
      .orderBy(info.key)
      .limit(batch)
      .execute();

    return rows.map((row) =>
      checkKey(
        typeof row === 'object' && row !== null ? (row as Record<string, unknown>)[info.key] : undefined,
        `The column "${info.key}" of a row of ${Index.name}.source()`,
      ),
    );
  }

  /** Copies the rows from the checkpoint on, one batch at a time, each with its checkpoint. */
  async #copy(
    Index: SearchIndexClass,
    info: IndexInfo,
    into: IndexInfo,
    driver: SearchDriver,
    me: string,
    row: RebuildRow,
    options: RebuildOptions,
    counts: { indexed: number; removed: number; failed: SearchKey[] },
  ): Promise<void> {
    const { reader } = this.#parts;
    let after = row.after === null ? undefined : (JSON.parse(row.after) as SearchKey);

    for (;;) {
      const keys = await this.#nextKeys(Index, info, after, options.batch);

      if (keys.length === 0) break;
      const last = keys[keys.length - 1]!;
      let found: ReadResult;
      let tooLong: DocumentsTooLongError | undefined;

      if (driver.writes === 'transaction') {
        ({ found, tooLong } = await this.#lockedBatch(info.name, me, keys, async () => {
          const read = await reader.read(Index, keys, { lock: lockStyle(this.#parts.connections()) === 'rows' });
          let failed: DocumentsTooLongError | undefined;

          try {
            await write(driver, into, read);
          } catch (error) {
            // The driver wrote the rest of the batch and removed these documents: the run goes on, and the command exits with 1.
            if (!(error instanceof DocumentsTooLongError)) throw error;
            failed = error;
          }

          await this.#beat(info.name, me, { after: keyId(last) });

          return { found: read, tooLong: failed };
        }));
      } else {
        // The rows are read again after each write, and written again while they changed: a job of the same rows that wrote between
        // this read and this write would otherwise be overwritten with the older state, which a swap would then put live.
        found = await reconcile(await reader.read(Index, keys), {
          subject: `a rebuild batch of "${info.name}"`,
          write: (read) => write(driver, into, read),
          read: () => reader.read(Index, keys),
          exhausted: () =>
            new Error(
              `The rows of a batch of "${info.name}" changed each of the ${MAX_WRITES} times the rebuild wrote them; run marmeon search:rebuild ${info.name} again to resume.`,
            ),
        });
        await this.#beat(info.name, me, { after: keyId(last) });
      }

      counts.indexed += found.documents.length - (tooLong?.keys.length ?? 0);
      counts.removed += found.removed.length;
      if (tooLong !== undefined) {
        counts.failed.push(...tooLong.keys);
        options.report(`${info.name}: ${tooLong.message}`);
      }

      options.report(`${info.name}: ${counts.indexed} indexed, ${counts.removed} removed`);
      after = last;
      await this.#parts.hooks?.afterBatch?.('copy');
      if (keys.length < options.batch) break;
    }
  }

  /**
   * Runs one batch in a transaction with its checkpoint, so a run that stops never skips or repeats a written batch. On Postgres it
   * first takes the lock slots of its documents (`lockDocuments`). It queues for each slot like any writer, so slots that app transactions hold briefly
   * are taken one after another, but it gives them all up before the deadlock detector could pick an app transaction (see
   * `lockDocuments` for the bound): the batch gives way. A wait that ran out rolls the batch back; it tries again after a pause that grows to a second, and stops the run after
   * `LOCK_ATTEMPTS` tries.
   *
   * On MySQL the batch runs at REPEATABLE READ, pinned, and `work` locks and reads each key with `for update nowait`, one at a time in
   * the order of the key (`IndexReader.read` with `lock`). The rows are the answers of those statements, the newest committed
   * versions, and a key with a row is record-locked and a key without one is gap-locked, so an app can neither commit a newer row nor
   * insert a missing key between the read and the write until the batch commits. A key that is held makes the batch give way as above,
   * at once, and so does a lock wait that ran out inside the batch (a write of the driver). A batch that InnoDB still picks as a
   * deadlock victim, through the writes of the driver, runs again, at most `DEADLOCK_ATTEMPTS` times in all: the batch owns its
   * transaction. Every try runs `work` again, so the app code in it, `source()`, `includes()` and `toDocument()`, must be free of
   * side effects (`docs/full-text-search.md#defining-an-index`). Before each new try, after giving way or after a deadlock, the run
   * renews its lock outside the batch: a failed try rolled its own heartbeat back, and a lock wait of the server can last as long as
   * the lock. When another run holds the lock the run is lost; when the lock ran out and nobody took it, the run stops with an error
   * and releases it.
   */
  async #lockedBatch<T>(index: string, me: string, keys: readonly SearchKey[], work: () => Promise<T>): Promise<T> {
    const connections = this.#parts.connections();
    const attempts = this.#parts.hooks?.lockAttempts ?? LOCK_ATTEMPTS;
    // Every try of the batch but the first, whether after giving way or after a deadlock, renews the lock first.
    let tries = 0;

    for (let attempt = 1; ; attempt++) {
      try {
        return await retryDeadlock(async () => {
          if (tries++ > 0) await this.#renew(index, me);

          return connections.transaction(
            async () => {
              if (!(await lockDocuments(connections, index, keys, { brief: true }))) throw new SlotsBusy();

              return work();
            },
            // The gap lock of a key without a row, which keeps an insert of it out, exists only at REPEATABLE READ: a server or session
            // that defaults to another level must not change that. On Postgres the read after the slots must see what committed while
            // they were awaited, which is READ COMMITTED; a batch inside a transaction of the app (at that level, see #refuseTransaction) is a savepoint.
            lockStyle(connections) === 'rows' ? { isolationLevel: 'repeatable read' } : ownLevel(connections),
          );
        });
      } catch (error) {
        if (!(error instanceof SlotsBusy) && !isLockUnavailable(error)) throw error;
        if (attempt >= attempts) {
          throw new Error(
            `Other writes of search held ${lockStyle(connections) === 'rows' ? 'rows' : 'documents'} of a batch of "${index}" at each of ${attempts} tries; run marmeon search:rebuild ${index} again to resume.`,
          );
        }

        await this.#parts.hooks?.beforeRetry?.(attempt);
        await sleep(Math.min(50 * attempt, 1000));
      }
    }
  }

  /**
   * Removes the documents of the `database` driver whose rows are gone or no longer belong, in batches by row id. A document is removed
   * only with the revision it was read with, so one the app wrote again meanwhile stays.
   */
  async #sweep(
    Index: SearchIndexClass,
    info: IndexInfo,
    driver: DatabaseSearchDriver,
    me: string,
    from: number,
    options: RebuildOptions,
    counts: { indexed: number; removed: number; failed: SearchKey[] },
  ): Promise<void> {
    let after = from;
    let checked = 0;

    for (;;) {
      const result = await this.#parts.connections().transaction(async () => {
        const documents = await driver.documentsAfter(info, after, options.batch);

        if (documents.length === 0) return { read: 0, last: after, removed: 0 };
        // Tolerant: a row whose document cannot be built loses its document rather than keep an old one.
        const found = await this.#parts.reader.read(
          Index,
          documents.map((document) => document.key),
          { tolerant: true },
        );
        // A key the read built a document for is never swept, whatever else the read lists for it: the sweep only removes, and a
        // document it removed by mistake would stay out of the index until the next write.
        const kept = new Set(found.documents.map((document) => keyId(document.key)));
        const gone = new Set(found.removed.map(keyId).filter((id) => !kept.has(id)));

        await this.#parts.hooks?.beforeSweepDelete?.();
        const removed = await driver.deleteUnchanged(
          info,
          documents.filter((document) => gone.has(keyId(document.key))),
        );
        const last = documents[documents.length - 1]!.id;

        await this.#beat(info.name, me, { phase: 'sweep', after: String(last) });

        return { read: documents.length, last, removed };
        // READ COMMITTED on Postgres: at another default, the delete of a document the app wrote again would raise a serialization failure.
      }, ownLevel(this.#parts.connections()));

      if (result.read === 0) break;
      checked += result.read;
      counts.removed += result.removed;
      after = result.last;
      options.report(`${info.name}: ${checked} checked, ${counts.removed} removed`);
      await this.#parts.hooks?.afterBatch?.('sweep');
      if (result.read < options.batch) break;
    }
  }
}
