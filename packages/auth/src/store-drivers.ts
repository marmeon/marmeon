import type { Connection, Connections } from '@marmeon/database';
import { errorCodeOf } from '@marmeon/core';
import { requireDriver, type MysqlStoreTable } from '@marmeon/database/internal';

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
 * @internal The check of the tables a database store reads and writes, made on MySQL on the store's first use, before the first statement that writes or decides (a boot check would block
 * `marmeon migrate`, which boots the app to create the table). `tables` may be a function when the tables depend on the database (it says whether the answer may be kept).
 * A passed check is kept, a refusal is made again on the next call, and calls outside a transaction that arrive while one runs share it; a call inside one runs its own on the connection it holds (see `pass()`). On the other drivers it does nothing.
 */
export class StoreTableCheck {
  readonly #connections: Connections;
  readonly #what: string;
  readonly #tables: () => Promise<StoreTables> | StoreTables;
  #checked: Promise<void> | undefined;
  /** The check passed and its answer is kept. */
  #passed = false;

  constructor(
    connections: Connections,
    what: string,
    tables: (() => Promise<StoreTables> | StoreTables) | readonly MysqlStoreTable[],
  ) {
    this.#connections = connections;
    this.#what = what;
    this.#tables = typeof tables === 'function' ? tables : () => ({ tables, keep: true });
  }

  /**
   * Resolves when the tables fit, rejects with D6 when they do not. A caller that joined a check another call started, and saw it fail with anything but the D6 refusal,
   * runs its own: the failure may be that of the first caller's transaction, which has ended, and says nothing of this caller's tables.
   * A caller inside a transaction never waits for a check another call started: that call may need a pool connection which the waiting transactions hold. It runs its own on the
   * connection it holds, and its answer is kept only when it passes.
   */
  pass(): Promise<void> {
    if (!onMysql(this.#connections)) return Promise.resolve();
    if (this.#passed) return Promise.resolve();

    if (this.#connections.inTransaction()) {
      return this.#run(true);
    }

    const joined = this.#checked !== undefined;

    this.#checked ??= this.#run();
    if (!joined) return this.#checked;

    return this.#checked.catch((error: unknown) => {
      if (errorCodeOf(error) === 'D6') throw error;
      const own = this.#run();

      this.#checked ??= own;

      return own;
    });
  }

  /** `inTransaction`: the caller's own run, which keeps its answer only on success and only when no other run holds the slot. */
  #run(inTransaction = false): Promise<void> {
    let keep = true;
    const checked: Promise<void> = import('@marmeon/database/internal')
      .then(async ({ requireMysqlStoreTables }) => {
        const found = await this.#tables();

        keep = found.keep;
        await requireMysqlStoreTables(this.#connections.get<any>(), found.tables, { what: this.#what });
      })
      .then(
        () => {
          if (inTransaction && keep) this.#checked ??= checked;
          if (!keep && this.#checked === checked) this.#checked = undefined;
          if (keep && this.#checked === checked) this.#passed = true;
        },
        (error: unknown) => {
          if (this.#checked === checked) this.#checked = undefined;
          throw error;
        },
      );

    return checked;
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
