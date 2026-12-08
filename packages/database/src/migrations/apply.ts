/**
 * The steps of running one migration that `up` and `down` share: the marker of a migration MySQL cannot roll back,
 * the report of an interrupted one, the transaction or pinned connection it runs in, and the run of one migration with its record. They live outside `Migrator` and reach it
 * only through an `ApplyContext`.
 */
import { createMigrationsTable, INTERRUPTION_TABLE, MIGRATIONS_TABLE } from '../migration-state.ts';
import type { Kysely } from 'kysely';
import type { Driver } from '../schema/blueprint.ts';
import type { PlanStep } from '../schema/plan.ts';
import type { MigrationFile } from './files.ts';
import type { InterruptedMigration, MigrateOptions, MigrationRecord } from './migrator.ts';

/** What the helpers below need of the `Migrator` running them. Every member is read at the moment it is called. */
export interface ApplyContext {
  /** The driver of a connection. */
  driver(connection: string): Driver;
  /** The app's connection. */
  db(connection: string): Kysely<any>;
  /** The migrator's own connection: it reaches databases `db` refuses. */
  books(connection: string): Kysely<any>;
  /** The owner a marker is written with, read when the marker is written. */
  owner(): string;
  /** Throws when the lock is lost; on SQLite it also stamps the lock's row on `on`. Does nothing without a lock. */
  heartbeat(on?: Kysely<any>): Promise<void>;
}

/** The marker of one migration: see `markerOf`. */
export interface Marker {
  /** Inserts the row: on `on` for `default`, through the migrator's own connection for another database. Absent where no migration needs a marker. */
  write?: (on: Kysely<any>) => Promise<void>;
  /** Deletes the row inside the transaction that changes the record row; does nothing when no row was written. */
  clear(trx: Kysely<any>): Promise<void>;
  /** Whether the row is in the table now: a rolled-back transaction took it along, an implicit commit did not. Unknown (the read failed) counts as there. */
  stays(): Promise<boolean>;
}

/** Whether a plan only changes rows: it has no statement that commits as it runs on MySQL, so its steps can share a transaction with the record. */
export function dataOnly(plan: readonly PlanStep[]): boolean {
  return plan.every((step) => step.kind === 'data' || (step.kind === 'raw' && step.statements.mysql === null));
}

/**
 * The marker of a migration on MySQL, which commits DDL as it runs and so cannot be rolled back: `write` commits its row on the pinned
 * connection `on` (autocommit, outside any transaction) right before the first statement; a migration of rows alone writes it as the first
 * statement of its own transaction instead. `clear` deletes it inside the transaction that changes the record row, and a run never
 * deletes it any other way (`migrate:fresh` drops the table). On another driver, or for a plan that sends MySQL no statement, there
 * is no `write`, and unless `retry` left a row for the migration, `clear` returns before it touches the database and `stays` is false:
 * that migration rolls back whole.
 */
export function markerOf(
  context: ApplyContext,
  file: MigrationFile,
  connection: string,
  direction: 'up' | 'down',
  batch: number,
  plan: readonly PlanStep[],
  retrying?: MigrateOptions['retrying'],
): Marker {
  // The row `retry` left is replaced by the one this migration writes, and deleted with its record: also when it writes none of its own.
  const retried = direction === 'up' && retrying?.some((row) => row.name === file.name) === true;
  let written = retried;
  // A plan that sends MySQL no statement (raw steps with `mysql: null`, or none) changes nothing a marker could tell of.
  const mysql =
    context.driver(connection) === 'mysql' && !plan.every((step) => step.kind === 'raw' && step.statements.mysql === null);

  return {
    write: mysql
      ? async (on: Kysely<any>) => {
          // On `default` the pinned connection `on`; through the migrator's connection for another database, as the pool of `default` may have one connection only.
          const values = {
            name: file.name,
            module: file.module,
            connection_name: connection,
            direction,
            batch,
            started_at: new Date().toISOString(),
            owner: context.owner(),
          };
          const insert = (connection === 'default' ? on : context.books('default')).insertInto(INTERRUPTION_TABLE).values(values);

          // One statement: the old row is never gone while the new one is not there yet.
          await (retried ? insert.onDuplicateKeyUpdate(values) : insert).execute();
          written = true;
        }
      : undefined,
    clear: async (trx: Kysely<any>) => {
      if (written) await trx.deleteFrom(INTERRUPTION_TABLE).where('name', '=', file.name).execute();
    },
    stays: async () => {
      if (!written) return false;
      try {
        return (
          (await context
            .books('default')
            .selectFrom(INTERRUPTION_TABLE)
            .select('name')
            .where('name', '=', file.name)
            .executeTakeFirst()) !== undefined
        );
      } catch {
        return true;
      }
    },
  };
}

/** Tells `onInterrupted` of a migration that failed with its marker in the table. What the callback throws never replaces the error of the migration. */
export async function reportInterrupted(
  marker: Pick<Marker, 'stays'>,
  report: MigrateOptions['onInterrupted'],
  left: InterruptedMigration,
): Promise<void> {
  if (!report || !(await marker.stays())) return;
  try {
    await report(left);
  } catch {
    // The run's own error is the one to see.
  }
}

/**
 * Runs one migration on `connection`: in a transaction where the database rolls DDL back, on one pinned connection without one on
 * MySQL, which commits as it runs DDL and has nothing to roll back (the `data` steps each have a transaction of their own). The
 * pinned connection goes back to the pool when the migration ends, with whatever session state it made reset.
 */
export async function applying(
  context: ApplyContext,
  connection: string,
  work: (db: Kysely<any>) => Promise<void>,
): Promise<void> {
  const db = context.db(connection);

  if (context.driver(connection) === 'mysql') await db.connection().execute(work);
  else await db.transaction().execute(work);
}

/** One migration of a run, as `applyMigration` runs it: what the caller decided, in the direction it decided. */
export type ScheduledMigration = {
  readonly file: MigrationFile;
  readonly connection: string;
  readonly plan: readonly PlanStep[];
  readonly batch: number;
  /** Runs the plan on `on` and checks the database against the schema to be left; `beforeFirst`, when given, is called right before the first statement and writes the marker. */
  readonly execute: (on: Kysely<any>, beforeFirst?: (on: Kysely<any>) => Promise<void>) => Promise<void>;
  /** The name and module `onInterrupted` is told. */
  readonly reported: { readonly name: string; readonly module: string };
  readonly onInterrupted?: MigrateOptions['onInterrupted'];
} & (
  | {
      readonly direction: 'up';
      readonly checksum: string;
      /** Whether the record of migrations is made in the transaction that records this migration (it does not exist yet; never set on MySQL, where it is made before the first migration). */
      readonly createsRecord: boolean;
      readonly retrying?: MigrateOptions['retrying'];
    }
  | { readonly direction: 'down' }
);

/**
 * Runs one scheduled migration and its record, in the order every run keeps:
 *
 * 1. The marker comes first (`marker.write`, on MySQL), the marker's deletion last, and the marker is deleted inside the transaction that
 *    changes the record row, never anywhere else: a migration that stopped halfway is refused afterwards, one that finished leaves no row.
 * 2. The heartbeat comes right before the record row, and on the two-step path also after the plan, before its transaction commits: a lock
 *    lost meanwhile rolls the migration back with its transaction (on MySQL, where the schema steps cannot be rolled back, it stops the run
 *    with them left in place and the marker still there).
 * 3. The record of migrations is made in the transaction that records the first migration (`createsRecord`; on MySQL it exists already), so a run that fails leaves no empty
 *    record, which would turn "tables and no record" into "migrations pending".
 *
 * One transaction does all of it on `default` where the database rolls DDL back, and on MySQL for a plan of rows alone (the record exists
 * already, so no DDL ends the transaction; a statement a data step got past the guard that commits on its own commits the marker with
 * what ran). Otherwise two steps: the plan on its connection, then the record in a transaction of `default` (another connection means two
 * databases; MySQL commits DDL as it runs). A migration that failed is never recorded. An error goes through unchanged, after
 * `onInterrupted` was told of a marker left behind.
 *
 * It publishes nothing and touches no state of the run: the caller does that after this resolved.
 */
export async function applyMigration(context: ApplyContext, migration: ScheduledMigration): Promise<void> {
  const { file, connection, plan, batch, execute, reported, direction } = migration;

  if (migration.direction !== 'up' && migration.direction !== 'down') {
    const unknown: never = migration;

    throw new Error(`Unknown direction ${String((unknown as { direction: unknown }).direction)}`);
  }

  const marker = markerOf(
    context,
    file,
    connection,
    direction,
    batch,
    plan,
    migration.direction === 'up' ? migration.retrying : undefined,
  );
  // `Kysely<any>` does not pass as `Kysely<MigrationRecord>` unaided: the cast is what keeps a misspelt column of the record a compile error.
  const record = async (on: Kysely<any>): Promise<void> => {
    const trx = on as Kysely<MigrationRecord>;

    if (migration.direction === 'up')
      await trx
        .insertInto(MIGRATIONS_TABLE)
        .values({ name: file.name, module: file.module, batch, checksum: migration.checksum })
        .execute();
    else await trx.deleteFrom(MIGRATIONS_TABLE).where('name', '=', file.name).execute();
  };
  const makesRecord = migration.direction === 'up' && migration.createsRecord;
  const driver = context.driver('default');

  try {
    if (connection === 'default' && (driver !== 'mysql' || dataOnly(plan))) {
      await context
        .db('default')
        .transaction()
        .execute(async (trx) => {
          await marker.write?.(trx);
          if (makesRecord) await createMigrationsTable(trx, driver);
          await execute(trx);
          await context.heartbeat(trx);
          await record(trx);
          await marker.clear(trx);
        });
    } else {
      await applying(context, connection, async (on) => {
        await execute(on, marker.write);
        await context.heartbeat(); // with a transaction (not on MySQL) a lock lost here rolls the migration back
      });
      await context
        .db('default')
        .transaction()
        .execute(async (trx) => {
          if (makesRecord) await createMigrationsTable(trx, driver);
          await context.heartbeat(trx);
          await record(trx);
          await marker.clear(trx);
        });
    }
  } catch (error) {
    await reportInterrupted(marker, migration.onInterrupted, {
      name: reported.name,
      module: reported.module,
      connection,
      direction,
    });
    throw error;
  }
}
