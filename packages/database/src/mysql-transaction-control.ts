import type { CompiledQuery, DatabaseConnection } from 'kysely';

/** What a statement of the driver's own transaction is, as the guarded pool of MySQL reads it. */
export type Control = 'begin' | 'commit' | 'rollback';

/** The mark on the parameters of such a statement. Private to this module: SQL, a plugin or a caller cannot write it, only {@link transactionControls} does. */
const CONTROL = Symbol('marmeon.mysql.transaction-control');
/** The mark that carries the caller's report of a transaction the server had ended before the `rollback` ran. */
const ENDED = Symbol('marmeon.mysql.transaction-ended');
const CONTROLS: ReadonlySet<string> = new Set<Control>(['begin', 'commit', 'rollback']);

/** The control a query was marked with, from the parameters it was sent with. */
export function controlOf(parameters: unknown): Control | undefined {
  return (parameters as { [CONTROL]?: Control } | undefined)?.[CONTROL];
}

/** Whether the caller of a marked `rollback` wants to hear that the server had ended the transaction (see {@link transactionControls}). */
export function asksEnded(parameters: unknown): boolean {
  return (parameters as { [ENDED]?: () => void } | undefined)?.[ENDED] !== undefined;
}

/** Tells the caller of a marked `rollback` that the server had ended the transaction it undoes (see {@link transactionControls}). */
export function reportEnded(parameters: unknown): void {
  (parameters as { [ENDED]?: () => void } | undefined)?.[ENDED]?.();
}

/**
 * The connection with the statements `begin`, `commit` and `rollback` that Kysely's driver sends marked as the driver's own: the lease of the guarded
 * pool opens and closes its record of the transaction by them, never by what the app's SQL says. Used for the calls of the driver only. Anything
 * else sent through it, but `set transaction …` (the isolation level and access mode, which Kysely sends first), throws: if Kysely ever sends another
 * statement, the tracking would be off, and that must show at once. `onEnded` is called when a `rollback` goes out for a transaction the
 * server had ended already (a schema change, `commit` or `begin` written as SQL, a deadlock or a lock timeout, or a statement whose effect
 * the probe found to have ended it); the `rollback` then goes out after a probe when the transaction's state is unknown.
 */
export function transactionControls(connection: DatabaseConnection, onEnded?: () => void): DatabaseConnection {
  const marked = (query: CompiledQuery): CompiledQuery => {
    if (query.query.kind === 'RawNode' && query.parameters.length === 0) {
      if (CONTROLS.has(query.sql))
        return {
          ...query,
          parameters: Object.assign([], {
            [CONTROL]: query.sql as Control,
            [ENDED]: query.sql === 'rollback' ? onEnded : undefined,
          }),
        };
      if (query.sql.startsWith('set transaction ')) return query;
    }

    throw new Error(
      `The transaction of a MySQL connection sent ${JSON.stringify(query.sql)}, which Marmeon does not track: it expects begin, commit, rollback and set transaction.`,
    );
  };

  return new Proxy(connection, {
    get(target, property) {
      if (property === 'executeQuery') return async (query: CompiledQuery) => target.executeQuery(marked(query));
      const value = Reflect.get(target, property, target);

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
