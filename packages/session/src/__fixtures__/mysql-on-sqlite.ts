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
          ? async (query: { sql: string }, ...rest: unknown[]) => answer(query) ?? (Reflect.get(target, property, target) as (...args: unknown[]) => Promise<object>).call(target, query, ...rest)
          : bound(target, property),
    });
  return new Proxy(db as object, { get: (target, property) => (property === 'getExecutor' ? () => executor((target as { getExecutor(): object }).getExecutor()) : bound(target, property)) }) as Db;
}

/** SQLite has no information_schema: the store's check of the collations gets the answer of a table made by the stub migration. */
export const withBinaryColumns = (db: Db): Db =>
  intercept(db, (query) =>
    query.sql.includes('information_schema.columns')
      ? {
          rows: [
            { column_name: 'id', collation_name: 'utf8mb4_0900_bin', data_type: 'varchar' },
            { column_name: 'user_id', collation_name: 'utf8mb4_0900_bin', data_type: 'varchar' },
          ],
        }
      : undefined,
  );
