import type { DatabaseConnection } from 'kysely';

/** The method of a connection view that runs a group of statements in one turn: set by `serialQueries` on its leases and its unlogged view, and by a view that wraps one. */
export const EXCLUSIVE = Symbol('exclusive');

export type Exclusive = <T>(work: (connection: DatabaseConnection) => Promise<T>) => Promise<T>;

/**
 * Runs `work` as one turn of `connection`: no other statement of the connection runs between its statements, and what queues meanwhile (the end of the
 * transaction too) runs after it. `work` sends through the connection it is given only: a statement it sent through `connection` would wait for the turn
 * `work` itself holds, forever. On a connection without turns (a bare one of the dialect) `work` runs on it as it is.
 */
export function exclusively<T>(connection: DatabaseConnection, work: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
  const exclusive = (connection as unknown as Record<symbol, Exclusive | undefined>)[EXCLUSIVE];

  return exclusive ? exclusive(work) : work(connection);
}
