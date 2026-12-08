import { CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import { describe, expect, it } from 'vitest';
import { isRetryableDeadlock } from './deadlock.ts';
import { MarmeonDriver } from './driver.ts';

const deadlock = () =>
  Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), {
    errno: 1213,
    sqlState: '40001',
  });

/** An inner driver whose statement `update …` waits until the test settles it; nothing here needs a server. */
function waitingDriver() {
  const pending: { resolve(result: QueryResult<unknown>): void; reject(error: unknown): void }[] = [];
  const connection = {
    executeQuery: (query: CompiledQuery) =>
      query.sql.startsWith('update')
        ? new Promise<QueryResult<unknown>>((resolve, reject) => pending.push({ resolve, reject }))
        : Promise.resolve({ rows: [] }),
    streamQuery: async function* () {},
  } as unknown as DatabaseConnection;
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };

  return { driver, pending };
}

describe('a deadlock on the connection of an isolation (mysql)', () => {
  const open = () => {
    const { driver, pending } = waitingDriver();

    return { marmeon: new MarmeonDriver(driver, { name: 'default', driver: 'mysql', target: 'stub' }), pending };
  };
  const run = (connection: DatabaseConnection) =>
    connection.executeQuery(CompiledQuery.raw('update lockers set v = 1')).catch((error: unknown) => error);

  it('is not retryable, also when it arrives after rollback() cleared the pinned connection', async () => {
    const { marmeon, pending } = open();
    const isolation = await marmeon.isolate();
    const outcome = run(await marmeon.acquireConnection());

    expect(pending).toHaveLength(1);
    // The rollback waits behind the running statement; the pinned connection is gone already.
    const rolledBack = isolation.rollback();
    const error = deadlock();

    pending[0]!.reject(error);
    expect(await outcome).toBe(error);
    await rolledBack;
    expect(isRetryableDeadlock(error)).toBe(false);
  });

  it('is not retryable while the isolation is in place', async () => {
    const { marmeon, pending } = open();
    const isolation = await marmeon.isolate();
    const outcome = run(await marmeon.acquireConnection());
    const error = deadlock();

    pending[0]!.reject(error);
    expect(await outcome).toBe(error);
    expect(isRetryableDeadlock(error)).toBe(false);
    await isolation.rollback();
  });

  it('stays retryable on a pooled connection that is no isolation', async () => {
    const { marmeon, pending } = open();
    const outcome = run(await marmeon.acquireConnection());
    const error = deadlock();

    pending[0]!.reject(error);
    expect(await outcome).toBe(error);
    expect(isRetryableDeadlock(error)).toBe(true);
  });
});
