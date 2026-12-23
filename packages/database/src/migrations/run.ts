import type { Connection, Transaction } from '../builder.ts';
import type { Connections } from '../connections.ts';
import { executePlan, planOf } from '../schema/plan.ts';
import { applyPlan, listCheckOf, tablesAtOf } from '../schema/projection.ts';
import type { Migration } from './migration.ts';

/**
 * Runs one migration's `up()` (or `down()`) on a connection, in a transaction (on MySQL, without one), without the record of migrations — for tests that need
 * a table without an app, a migrator or a migrations directory. The connections learn the tables it made (their keys, secret columns
 * and marks) as a migrator would hand them over. On MySQL a failed run leaves the connections' schema out of date: the plan commits as
 * it goes, so the database holds the tables of the part that ran, and the connections do not know them. A helper for tests only.
 * @internal
 */
export async function runMigration(
  connections: Connections,
  migration: Pick<Migration, 'up' | 'down'>,
  options: { readonly connection?: string; readonly direction?: 'up' | 'down' } = {},
): Promise<void> {
  const name = options.connection ?? 'default';
  const plan = planOf(migration, options.direction ?? 'up');
  const before = connections.projection();
  const file = { name: 'test', module: 'test' };
  const run = (db: Connection<any> | Transaction<any>) =>
    executePlan(
      db,
      connections.options(name).driver,
      plan,
      undefined,
      listCheckOf(before, plan, file),
      tablesAtOf(before, plan, file),
    );

  // MySQL commits at every schema change: a transaction would not hold the plan together, and the connection refuses it.
  if (connections.options(name).driver === 'mysql') await run(connections.get(name));
  else await connections.get(name).transaction().execute(run);
  connections.publish({ ...applyPlan(before, plan, file), migrations: before.migrations });
}
