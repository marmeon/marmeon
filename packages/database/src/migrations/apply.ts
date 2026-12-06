/**
 * The steps of running one migration that `up` and `down` share: the marker of a migration MySQL cannot roll back,
 * the report of an interrupted one, and the transaction or pinned connection it runs in. They live outside `Migrator` and reach it
 * only through an `ApplyContext`.
 */
import { INTERRUPTION_TABLE } from '../migration-state.ts';
import type { Kysely } from 'kysely';
import type { Driver } from '../schema/blueprint.ts';
import type { PlanStep } from '../schema/plan.ts';
import type { MigrationFile } from './files.ts';
import type { InterruptedMigration, MigrateOptions } from './migrator.ts';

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
export function markerOf(context: ApplyContext, file: MigrationFile, connection: string, direction: 'up' | 'down', batch: number, plan: readonly PlanStep[], retrying?: MigrateOptions['retrying']): Marker {
  // The row `retry` left is replaced by the one this migration writes, and deleted with its record: also when it writes none of its own.
  const retried = direction === 'up' && retrying?.some((row) => row.name === file.name) === true;
  let written = retried;
  // A plan that sends MySQL no statement (raw steps with `mysql: null`, or none) changes nothing a marker could tell of.
  const mysql = context.driver(connection) === 'mysql' && !plan.every((step) => step.kind === 'raw' && step.statements.mysql === null);
  return {
    write: mysql
      ? async (on: Kysely<any>) => {
          // On `default` the pinned connection `on`; through the migrator's connection for another database, as the pool of `default` may have one connection only.
          const values = { name: file.name, module: file.module, connection_name: connection, direction, batch, started_at: new Date().toISOString(), owner: context.owner() };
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
        return (await context.books('default').selectFrom(INTERRUPTION_TABLE).select('name').where('name', '=', file.name).executeTakeFirst()) !== undefined;
      } catch {
        return true;
      }
    },
  };
}

/** Tells `onInterrupted` of a migration that failed with its marker in the table. What the callback throws never replaces the error of the migration. */
export async function reportInterrupted(marker: Pick<Marker, 'stays'>, report: MigrateOptions['onInterrupted'], left: InterruptedMigration): Promise<void> {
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
export async function applying(context: ApplyContext, connection: string, work: (db: Kysely<any>) => Promise<void>): Promise<void> {
  const db = context.db(connection);
  if (context.driver(connection) === 'mysql') await db.connection().execute(work);
  else await db.transaction().execute(work);
}
