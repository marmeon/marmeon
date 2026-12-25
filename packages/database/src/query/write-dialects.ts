/** What differs between the databases in an insert, update or delete. What a write shares with a read is in `dialects.ts`. */
import type { Driver } from '../schema/blueprint.ts';
import { unknownDriver } from '../supported-driver.ts';

/** What these take and return is SQL text; a name is quoted already. */
export interface WriteDialect {
  readonly returning: boolean;
  /** `default` stands among the values of a row for what the column gets by itself. */
  readonly defaultWord: boolean;
  /** Behind the table: rows that get every column by themselves. `column` is any one of them. */
  onlyDefaults(rows: number, column: string): string;
  /** An assignment reads what the one before it in the text has written. */
  readonly setsInOrder: boolean;
  /** Later rows of an insert read the ones before them. */
  readonly rowsInOrder: boolean;
  /**
   * The parts of an update or a delete in which a query on the written table needs a copy of it: SQLite reads the rows it has changed
   * already, MySQL refuses the statement.
   */
  readonly copied: { readonly set: boolean; readonly where: boolean };
  /** A query of an insert on the written table, for a database that refuses the table itself. */
  readonly copiedInRow: ((table: string) => string) | undefined;
  /**
   * A delete that finds all of its rows before it deletes the first: `keys` are the columns of the primary key. Only for a database
   * that carries out `cascade` and `set null` for one row before it judges the next, by data that is changed then. An update has none:
   * the blueprint writes no `on update`, and for a key with one (`schema.raw()`, `managed: false`), docs/query-builder.md#which-rows names the limit.
   */
  readonly chosenFirst: ((keys: readonly string[], name: string, table: string, where: string) => string) | undefined;
  /** The copy, in front of the statement. It is filled when the statement first reads it: see `Rendering.#change`. */
  copy(name: string, table: string): string;
}

// A query with a limit is never merged into the statement around it, where it would read the table that is written. 8.4 materializes
// these without it too; the limit keeps that from resting on a choice of the optimizer.
const EVERY_ROW = 'limit 18446744073709551615';
const MYSQL_ROWS = (table: string) => `select * from ${table} ${EVERY_ROW}`;

const DIALECTS: Readonly<Record<Driver, WriteDialect>> = {
  sqlite: {
    returning: true,
    defaultWord: false,
    onlyDefaults: () => 'default values',
    setsInOrder: false,
    rowsInOrder: false,
    // The rows of a `where` are all found before the first one is changed.
    copied: { set: true, where: false },
    copiedInRow: undefined,
    chosenFirst: undefined,
    copy: (name, table) => `with ${name} as materialized (select * from ${table}) `,
  },
  pgsql: {
    returning: true,
    defaultWord: true,
    onlyDefaults: (rows, column) =>
      rows === 1 ? 'default values' : `(${column}) values ${Array<string>(rows).fill('(default)').join(', ')}`,
    setsInOrder: false,
    rowsInOrder: false,
    copied: { set: false, where: false },
    copiedInRow: undefined,
    chosenFirst: undefined,
    copy: () => '',
  },
  mysql: {
    returning: false,
    defaultWord: true,
    onlyDefaults: (rows) => `() values ${Array<string>(rows).fill('()').join(', ')}`,
    setsInOrder: true,
    rowsInOrder: true,
    copied: { set: true, where: true },
    // Without `for update`: an account that may only read and insert is refused that.
    copiedInRow: (table) => `(${MYSQL_ROWS(table)})`,
    // The inner query, and with it the copy it reads, is done before the first row is deleted. `for update` takes the locks of a plain
    // delete: shared ones that become exclusive later end in deadlocks. `straight_join` keeps the rows from being looked up the other way.
    chosenFirst: (keys, name, table, where) => {
      const of = keys.map((key) => `${table}.${key}`);
      const same = keys.map((key, index) => `${of[index]} = ${name}.${key}`);

      return `delete ${table} from (select ${of.join(', ')} from ${table} where ${where} ${EVERY_ROW} for update) as ${name} straight_join ${table} on ${same.join(' and ')}`;
    },
    // The statement writes rows of this table: `for update` as above.
    copy: (name, table) => `with ${name} as (${MYSQL_ROWS(table)} for update) `,
  },
};

export const writeDialectOf = (driver: Driver): WriteDialect =>
  Object.hasOwn(DIALECTS, driver) ? DIALECTS[driver] : unknownDriver(driver as never);
