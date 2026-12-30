import type { DatabaseConnection, QueryExecutor } from 'kysely';

/** The option that asks a held connection for itself: see {@link tellsConnection}. One per process, as {@link GUARDS_KEY}. */
const TELL = Symbol.for('marmeon.database.tellConnection');

/** What the executors of one handle share. */
interface Guard {
  /** Resolves when the callback that was given the handle has settled. */
  readonly returned: Promise<void>;
  /** Whether the current call chain begins a `startTransaction()`, which holds the handle until it is committed or rolled back. */
  readonly beginsControlled: () => boolean;
  /** Set by {@link refuseAfterEnd}: the error that says the handle's transaction is over, or `undefined` while it is not. */
  refusal?: () => Error | undefined;
}

// The guard of every guarded executor, shared by those derived from it. One map per process, as the wrappers are installed once: a second
// evaluation of this module must find the guards of the first one.
const GUARDS_KEY = Symbol.for('marmeon.database.handleGuards');
const globals = globalThis as { [GUARDS_KEY]?: WeakMap<QueryExecutor, Guard> };
const guards = (globals[GUARDS_KEY] ??= new WeakMap<QueryExecutor, Guard>());

const METHODS = [
  'provideConnection',
  'executeQuery',
  'stream',
  'withConnectionProvider',
  'withPlugin',
  'withPlugins',
  'withPluginAtFront',
  'withoutPlugins',
] as const;

/**
 * Keeps a stream that is read no further, or a `startTransaction()` left open, from holding the handle of a callback after that callback
 * has settled: Kysely waits for both before it ends a transaction or gives a connection back, so the end would never come. The turns of
 * the connection are then the driver's to decide, as for any other stream. A statement that is running is always waited for, a stream until
 * its first rows have arrived; a begin, commit or rollback still under way is waited for by the driver when it releases the connection.
 *
 * @internal
 */
export function guardHandle(
  handle: { getExecutor(): QueryExecutor },
  returned: Promise<void>,
  beginsControlled: () => boolean,
): void {
  guardExecutor(handle.getExecutor(), { returned, beginsControlled });
}

/**
 * A statement or a stream of a {@link guardHandle}d handle that Kysely refuses before it gets the connection fails with the error of
 * `refusal` instead, when that returns one. One that got the connection keeps its own error.
 *
 * @internal
 */
export function refuseAfterEnd(handle: { getExecutor(): QueryExecutor }, refusal: () => Error | undefined): void {
  const guard = guards.get(handle.getExecutor());

  // Fail closed: the handle of a callback that Kysely ran without Marmeon's wrapper has no guard to carry the refusal.
  if (!guard)
    throw new Error(
      'This transaction was not begun by the copy of Kysely that @marmeon/database wraps, so a statement after its end cannot be refused. ' +
        'Install the Kysely version that @marmeon/database depends on, once.',
    );
  guard.refusal = refusal;
}

/** The connection, with `answered` called once the first next() of a stream of it has settled, however it did. */
function observed(connection: DatabaseConnection, answered: () => void): DatabaseConnection {
  return new Proxy(connection, {
    get(target, property) {
      const value = Reflect.get(target, property, target);

      if (property !== 'streamQuery') return typeof value === 'function' ? value.bind(target) : value;

      return (...args: Parameters<DatabaseConnection['streamQuery']>) => {
        const rows = target.streamQuery(...args);
        const next = rows.next.bind(rows);
        let first = true;

        rows.next = (...passed) => {
          const result = next(...passed);

          if (first) void result.then(answered, answered);
          first = false;

          return result;
        };

        return rows;
      };
    },
  });
}

/**
 * Gives `consumer` the connection of a transaction handle's executor. A handle that Kysely refuses fails with the error of the guard's
 * refusal (see {@link refuseAfterEnd}), when it has one and it says the transaction is over; else with Kysely's own.
 *
 * @internal
 */
export async function provideUnlessFinished<T>(
  executor: Pick<QueryExecutor, 'provideConnection'>,
  consumer: (connection: DatabaseConnection) => Promise<T>,
): Promise<T> {
  let reached = false;

  try {
    return await executor.provideConnection((connection) => {
      reached = true;

      return consumer(connection);
    });
  } catch (error) {
    throw (reached ? undefined : refusalOf(executor)) ?? error;
  }
}

/** The refusal of the handle `executor` belongs to, or `undefined` when it has none or its transaction is not over. */
export function refusalOf(executor: object): Error | undefined {
  return guards.get(executor as QueryExecutor)?.refusal?.();
}

/**
 * Makes every handle that Kysely makes of `executor` for one connection (a transaction, a `db.connection()`) tell its connection at once, to
 * {@link heldConnection}. Whatever Kysely derives from such a handle keeps the provider made here, and tells it too.
 *
 * The first consumer that runs on the handle notes the connection. While none has run, nothing holds its queue, so the queue answers at once.
 *
 * @internal
 */
export function tellsConnection(executor: QueryExecutor): void {
  const derive = executor.withConnectionProvider.bind(executor);

  executor.withConnectionProvider = (provider) => {
    let connection: DatabaseConnection | undefined;
    const noting =
      <T>(consumer: (connection: DatabaseConnection) => Promise<T>) =>
      (given: DatabaseConnection): Promise<T> => {
        connection = given;

        return consumer(given);
      };

    return derive({
      provideConnection: (consumer, options) => {
        const tell = (options as { [TELL]?: (connection: DatabaseConnection) => void } | undefined)?.[TELL];

        if (!tell) return provider.provideConnection(connection ? consumer : noting(consumer), options);
        if (!connection) provider.provideConnection(noting(async () => {})).catch(() => {});
        if (connection) tell(connection);

        return Promise.resolve(undefined as never);
      },
    });
  };
}

/**
 * The connection of the handle of a transaction or of a `db.connection()`, asked without waiting for what runs on it: no statement is sent and
 * nothing is queued. `undefined` for a handle that holds none, whose transaction has ended or is ending, or that no {@link tellsConnection}
 * executor made. Throws the refusal of {@link refuseAfterEnd} where there is one.
 *
 * @internal
 */
export function heldConnection(handle: {
  readonly isTransaction: boolean;
  getExecutor(): QueryExecutor;
}): DatabaseConnection | undefined {
  const executor = handle.getExecutor();

  // The executor of the app's connection itself would take one from the pool.
  if (!handle.isTransaction && !guards.has(executor)) return undefined;
  const refusal = refusalOf(executor);

  if (refusal) throw refusal;
  let held: DatabaseConnection | undefined;

  // Kysely throws here for a transaction that has ended, and rejects for one that is ending. Its error stays here: a CommittedTransactionError
  // that left the callback of another transaction would make Kysely take that one for committed, and leave it open.
  try {
    executor
      .provideConnection(async () => {}, { [TELL]: (given: DatabaseConnection) => void (held = given) } as object)
      .catch(() => {});
  } catch {
    return undefined;
  }

  return held;
}

function guardExecutor(executor: QueryExecutor, guard: Guard): QueryExecutor {
  // Fail closed: without one of these the handle would be held as before, and the end of its callback would hang.
  for (const method of METHODS)
    if (typeof executor[method] !== 'function')
      throw new Error(
        `The query executor of this Kysely has no ${method}(), which @marmeon/database needs to end a transaction or give a connection back. ` +
          'Install the Kysely version that @marmeon/database depends on.',
      );

  const provide = executor.provideConnection.bind(executor);
  const execute = executor.executeQuery.bind(executor);
  // The hold on the queue ends with `until`, the consumer runs on: nobody reads the value of the race.
  const held = <T>(
    consumer: (connection: DatabaseConnection) => Promise<T>,
    connection: DatabaseConnection,
    until: Promise<unknown>,
  ): Promise<T> => Promise.race([consumer(connection), until]) as Promise<T>;
  const derived =
    <A extends unknown[]>(derive: (...args: A) => QueryExecutor) =>
    (...args: A): QueryExecutor =>
      guardExecutor(derive(...args), guard);
  // The executor on a provider that tells when the statement got the connection. A stream also ends its hold on the queue: once the callback
  // has settled and the driver's stream has answered its first next(). Before that the statement may still be on its way (the schema it waits
  // for), and an end that went ahead of it would leave it to run outside the transaction. Kysely's own next() answers earlier when its signal
  // aborts, so it is the driver's iterator that counts.
  const through = (reached: () => void, streams = false): QueryExecutor =>
    executor.withConnectionProvider({
      provideConnection: (consumer, options) =>
        provide((connection) => {
          reached();
          if (!streams) return consumer(connection);
          const answered = Promise.withResolvers<void>();

          return held(consumer, observed(connection, answered.resolve), Promise.all([guard.returned, answered.promise]));
        }, options),
    });
  /** The refusal for an error of a statement that never got the connection, else the error itself. */
  const told = (reached: boolean, error: unknown): unknown => (reached ? undefined : guard.refusal?.()) ?? error;

  guards.set(executor, guard);

  Object.assign(executor, {
    provideConnection: ((consumer, options) =>
      provide(
        guard.beginsControlled() ? (connection) => held(consumer, connection, guard.returned) : consumer,
        options,
      )) satisfies QueryExecutor['provideConnection'],
    executeQuery: (async (query, options) => {
      if (!guard.refusal) return execute(query, options);
      let reached = false;

      try {
        return await through(() => (reached = true)).executeQuery(query, options);
      } catch (error) {
        throw told(reached, error);
      }
    }) satisfies QueryExecutor['executeQuery'],
    // Kysely's own stream code, on a provider that ends its hold with the callback. It covers a stream that gets its turn after that too.
    stream: async function* (query, chunkSize, options) {
      let reached = false;

      try {
        yield* through(() => (reached = true), true).stream(query, chunkSize, options);
      } catch (error) {
        throw told(reached, error);
      }
    } satisfies QueryExecutor['stream'],
    // `withConnectionProvider` stays Kysely's: it is called for every query of a transaction.
    withPlugin: derived(executor.withPlugin.bind(executor)),
    withPlugins: derived(executor.withPlugins.bind(executor)),
    withPluginAtFront: derived(executor.withPluginAtFront.bind(executor)),
    withoutPlugins: derived(executor.withoutPlugins.bind(executor)),
  });

  return executor;
}
