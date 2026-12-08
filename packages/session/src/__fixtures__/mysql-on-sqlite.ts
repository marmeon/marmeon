import { SESSION_TABLE_SHAPES } from '../stores/database.ts';
import type { databaseConnections } from './stores.ts';

/** A connection of @marmeon/database, as the stores take it. */
export type Db = ReturnType<ReturnType<typeof databaseConnections>['get']>;

/** `db`, with `answer` first: what it returns for a statement stands for the database's own answer; `undefined` leaves the statement to the database. */
export function intercept(db: Db, answer: (query: { sql: string }) => object | undefined): Db {
  const bound = (target: object, property: string | symbol) => {
    const value: unknown = Reflect.get(target, property, target);

    return typeof value === 'function' ? value.bind(target) : value;
  };
  const executor = (real: object) =>
    new Proxy(real, {
      get: (target, property) =>
        property === 'executeQuery'
          ? async (query: { sql: string }, ...rest: unknown[]) =>
              answer(query) ??
              (Reflect.get(target, property, target) as (...args: unknown[]) => Promise<object>).call(target, query, ...rest)
          : bound(target, property),
    });

  return new Proxy(db as object, {
    get: (target, property) =>
      property === 'getExecutor' ? () => executor((target as { getExecutor(): object }).getExecutor()) : bound(target, property),
  }) as Db;
}

/** What `information_schema` answers for the tables of `SESSION_TABLE_SHAPES` when they are made by the stub migration. */
export function shapeRows(sql: string): { rows: object[] } | undefined {
  if (sql.includes('information_schema.triggers') || sql.includes('information_schema.referential_constraints'))
    return { rows: [] };
  if (sql.includes('information_schema.tables'))
    return { rows: SESSION_TABLE_SHAPES.map(({ table }) => ({ table_name: table, engine: 'InnoDB' })) };
  if (sql.includes('information_schema.columns')) {
    return {
      rows: SESSION_TABLE_SHAPES.flatMap(({ table, columns }) =>
        columns.map((column) => ({
          table_name: table,
          column_name: column.name,
          column_type: column.type,
          character_set_name: column.text ? 'utf8mb4' : null,
          collation_name: column.text ? 'utf8mb4_0900_bin' : null,
          is_nullable: column.nullable ? 'YES' : 'NO',
          extra: '',
          column_default: column.default ?? null,
        })),
      ),
    };
  }

  if (sql.includes('information_schema.statistics')) {
    return {
      rows: SESSION_TABLE_SHAPES.flatMap(({ table, unique, indexes }) => [
        ...unique.map((column, i) => ({
          table_name: table,
          index_name: 'PRIMARY',
          non_unique: 0,
          seq_in_index: i + 1,
          column_name: column,
          sub_part: null,
        })),
        ...indexes
          .map((index) =>
            Array.isArray(index) ? (index as readonly string[]) : (index as { columns: readonly string[] }).columns,
          )
          .flatMap((columns) =>
            columns.map((column, i) => ({
              table_name: table,
              index_name: `${table}_${columns.join('_')}_index`,
              non_unique: 1,
              seq_in_index: i + 1,
              column_name: column,
              sub_part: null,
            })),
          ),
      ]),
    };
  }

  return undefined;
}

/** SQLite has no information_schema: the store's check of the tables' shape gets the answer of tables made by the stub migration. */
export const withBinaryColumns = (db: Db): Db => intercept(db, (query) => shapeRows(query.sql));
