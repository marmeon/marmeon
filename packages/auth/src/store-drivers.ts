import type { Connection, Connections } from '@marmeon/database';
import { FirstUseCheck } from '@marmeon/core/internal';
import { requireDriver, retryDeadlock, type MysqlStoreTable } from '@marmeon/database/internal';

import { onMysql } from './mysql.ts';

/** The database drivers the stores of authentication (sign-ins, tokens, resets, email changes, factors, passkeys) are written for. */
export const AUTH_STORE_DRIVERS = ['sqlite', 'pgsql', 'mysql'] as const;

/**
 * The default connection for a database store of this package, once its driver is one the stores run on: otherwise the store refuses
 * (`UnsupportedDriverError`) before the connection is opened. Package-internal.
 */
export function storeDatabase<Tables>(connections: Connections, what: string): Connection<Tables> {
  requireDriver(connections.options().driver, AUTH_STORE_DRIVERS, { what });

  return connections.get<Tables>();
}

/**
 * Runs `run`, one statement of a store, again when InnoDB picks it as a deadlock victim, at most three times in all. Outside a transaction the statement is its whole
 * transaction, so nothing of the failed run applied and the rerun's answer is the right one. Inside a transaction it runs once: InnoDB rolled that whole
 * transaction back, and the error goes to its owner. On the other drivers it runs once. One statement per call: a second one would repeat what the first committed. Package-internal.
 */
export function retryStatement<R>(connections: Connections, run: () => Promise<R>): Promise<R> {
  return onMysql(connections) && !connections.inTransaction() ? retryDeadlock(run) : run();
}

/**
 * @internal The check of the tables a database store reads and writes, made on MySQL on the store's first use, before the first statement that writes or decides (a boot check would block
 * `marmeon migrate`, which boots the app to create the table). `tables` may be a function when the tables depend on the database (it says whether the answer may be kept).
 * A passed check is kept, a refusal is made again on the next call; which calls share one is {@link FirstUseCheck}'s rule. On the other drivers it does nothing.
 */
export class StoreTableCheck {
  readonly #connections: Connections;
  readonly #what: string;
  readonly #tables: () => Promise<StoreTables> | StoreTables;
  readonly #checked = new FirstUseCheck();

  constructor(
    connections: Connections,
    what: string,
    tables: (() => Promise<StoreTables> | StoreTables) | readonly MysqlStoreTable[],
  ) {
    this.#connections = connections;
    this.#what = what;
    this.#tables = typeof tables === 'function' ? tables : () => ({ tables, keep: true });
  }

  /** Resolves when the tables fit, rejects with D6 when they do not. */
  async pass(): Promise<void> {
    if (!onMysql(this.#connections)) return;

    await this.#checked.run(
      async () => {
        const { requireMysqlStoreTables } = await import('@marmeon/database/internal');
        const { tables, keep } = await this.#tables();

        return { value: await requireMysqlStoreTables(this.#connections.get<any>(), tables, { what: this.#what }), keep };
      },
      () => this.#connections.inTransaction(),
    );
  }
}

/** @internal The tables a store checks, and whether the answer may be kept once it passed. */
export interface StoreTables {
  readonly tables: readonly MysqlStoreTable[];
  readonly keep: boolean;
}

/** @internal The phrase of a message for the table the starter kit's migration creates. */
export const KIT_MIGRATION = 'the migration of `marmeon make:auth`';

/** @internal The phrase of a message for a table under another name than the default: a guard's or a bound store's. */
export const CUSTOM_TABLE_MIGRATION =
  "the migration that creates it, for a package's table the one `marmeon publish` copies into the app";
