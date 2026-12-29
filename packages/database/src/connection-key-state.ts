/**
 * Per physical connection, for as long as a transaction has it: the opaque key of `transactionConnectionKey`. The caller never holds the connection
 * itself, so it cannot execute on it past the driver's seals. Kept apart from the key's module because the driver, which that module reads from,
 * forgets keys.
 */
export const tokens = new WeakMap<object, object>();

/**
 * Forgets the key of a connection the driver gives back for good: the next transaction the pool gives it to gets a key of its own, and with it a line of
 * its own, so that a write that never ended in the transaction before does not hold it up. A handle of the ended transaction is refused when it asks
 * for its key again, and Kysely refuses its statements.
 * @internal
 */
export function forgetConnectionKey(connection: object): void {
  tokens.delete(connection);
}

/**
 * The driver of a connection and the executor of its own handle, by what the connection knows of its schema: every handle of it, a
 * transaction's too, leads to that.
 */
export const drivers = new WeakMap<object, { readonly driver: object; readonly executor: object }>();
